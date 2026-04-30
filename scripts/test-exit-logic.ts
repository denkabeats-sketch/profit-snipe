// Pure-function port of the locked position-management rules.
// Mirrors the live monitor in server/routes.ts and simulateIntradayExit.
// Run with:  npx tsx scripts/test-exit-logic.ts

const HIGH_TRIGGER = 25;   // %
const TRAIL_PCT = 5;       // pp
const STOP_LOSS_PCT = -50; // %

type State = {
  trailingActive: boolean;
  peakPnlPct: number;
};

type Decision =
  | { exit: false; state: State }
  | { exit: true; reason: "STOP_LOSS" | "TRAIL"; pnlPct: number; state: State };

// Epsilon-tolerant comparisons. Without EPS, e.g. (1.42-1.00)*100 = 41.999...
// instead of 42, and exact-equality boundary checks miss by 1 ULP.
const EPS = 1e-9;
const lte = (a: number, b: number) => a <= b + EPS;
const gte = (a: number, b: number) => a + EPS >= b;

function step(state: State, currentPnlPct: number): Decision {
  // Hard stop loss is always active.
  if (lte(currentPnlPct, STOP_LOSS_PCT)) {
    return { exit: true, reason: "STOP_LOSS", pnlPct: STOP_LOSS_PCT, state };
  }

  // Activate trailing once we hit +25%.
  let { trailingActive, peakPnlPct } = state;
  if (!trailingActive && gte(currentPnlPct, HIGH_TRIGGER)) {
    trailingActive = true;
    peakPnlPct = currentPnlPct;
  }

  // While active, continuously update peak.
  if (trailingActive && currentPnlPct > peakPnlPct) {
    peakPnlPct = currentPnlPct;
  }

  // Exit when current pnl retraces 5pp from peak.
  if (trailingActive && lte(currentPnlPct, peakPnlPct - TRAIL_PCT)) {
    return { exit: true, reason: "TRAIL", pnlPct: currentPnlPct, state: { trailingActive, peakPnlPct } };
  }

  return { exit: false, state: { trailingActive, peakPnlPct } };
}

function runScenario(name: string, entry: number, prices: number[]): {
  name: string;
  exitReason: string | null;
  exitPnlPct: number | null;
  exitPrice: number | null;
  peakPnlPct: number;
} {
  let state: State = { trailingActive: false, peakPnlPct: 0 };
  for (const price of prices) {
    const pnl = ((price - entry) / entry) * 100;
    const dec = step(state, pnl);
    state = dec.state;
    if (dec.exit) {
      return {
        name,
        exitReason: dec.reason,
        exitPnlPct: Math.round(pnl * 100) / 100,
        exitPrice: Math.round(price * 100) / 100,
        peakPnlPct: Math.round(state.peakPnlPct * 100) / 100,
      };
    }
  }
  return {
    name,
    exitReason: null,
    exitPnlPct: null,
    exitPrice: null,
    peakPnlPct: Math.round(state.peakPnlPct * 100) / 100,
  };
}

type Expect = {
  name: string;
  entry: number;
  prices: number[];
  expectExit: boolean;
  expectReason?: "STOP_LOSS" | "TRAIL";
  expectExitPnlPct?: number;
};

const tests: Expect[] = [
  // User Case 1: rises to $1.25 (+25%), trail activates, falls to $1.20 (+20%) -> close
  { name: "User Case 1 — +25% then back to +20%",
    entry: 1.00, prices: [1.10, 1.25, 1.20],
    expectExit: true, expectReason: "TRAIL", expectExitPnlPct: 20 },

  // User Case 2: rises to $1.30 (+30%), peak=+30, falls to $1.25 (+25%) -> close
  { name: "User Case 2 — peak +30%, retrace to +25%",
    entry: 1.00, prices: [1.10, 1.30, 1.25],
    expectExit: true, expectReason: "TRAIL", expectExitPnlPct: 25 },

  // User Case 3: rises to $1.42 (+42%), peak=+42, falls to $1.37 (+37%) -> close
  { name: "User Case 3 — peak +42%, retrace to +37%",
    entry: 1.00, prices: [1.10, 1.42, 1.37],
    expectExit: true, expectReason: "TRAIL", expectExitPnlPct: 37 },

  // Stop loss: entry $1, falls to $0.50 (-50%)
  { name: "Stop loss — drops to $0.50 (-50%)",
    entry: 1.00, prices: [0.80, 0.60, 0.50],
    expectExit: true, expectReason: "STOP_LOSS", expectExitPnlPct: -50 },

  // Stop loss not breached: lowest dip is -45%, no exit
  { name: "Drawdown to -45% — should NOT stop out",
    entry: 1.00, prices: [0.80, 0.55, 0.70],
    expectExit: false },

  // Winner runs: peak climbs from +30% to +55%, no retrace yet
  { name: "Winner running — peak climbs without retrace",
    entry: 1.00, prices: [1.10, 1.30, 1.45, 1.50, 1.55],
    expectExit: false },

  // Winner pulls back from new high: peak +55%, retrace to +50% (= peak-5) -> close
  { name: "Pullback from new high +55% to +50%",
    entry: 1.00, prices: [1.30, 1.55, 1.50],
    expectExit: true, expectReason: "TRAIL", expectExitPnlPct: 50 },

  // No trail before +25%: rises to +20% then back to +5%, no exit
  { name: "Below activation — rises to +20% then +5%, no exit",
    entry: 1.00, prices: [1.10, 1.20, 1.05],
    expectExit: false },

  // Big single-bar drop from +30% to +10% (skips +25% floor on the way down)
  { name: "Big drop — peak +30% to current +10% triggers trail",
    entry: 1.00, prices: [1.30, 1.10],
    expectExit: true, expectReason: "TRAIL", expectExitPnlPct: 10 },
];

let passed = 0;
let failed = 0;
const failures: string[] = [];

for (const t of tests) {
  const r = runScenario(t.name, t.entry, t.prices);
  let ok = true;
  const reasons: string[] = [];

  if (t.expectExit && !r.exitReason) { ok = false; reasons.push("expected exit, got none"); }
  if (!t.expectExit && r.exitReason) { ok = false; reasons.push(`expected no exit, got ${r.exitReason} at ${r.exitPnlPct}%`); }
  if (t.expectExit && t.expectReason && r.exitReason !== t.expectReason) {
    ok = false; reasons.push(`expected reason ${t.expectReason}, got ${r.exitReason}`);
  }
  if (t.expectExit && typeof t.expectExitPnlPct === "number" && r.exitPnlPct !== null) {
    if (Math.abs(r.exitPnlPct - t.expectExitPnlPct) > 0.01) {
      ok = false; reasons.push(`expected exit pnl ${t.expectExitPnlPct}%, got ${r.exitPnlPct}%`);
    }
  }

  const tag = ok ? "PASS" : "FAIL";
  const summary = r.exitReason
    ? `exit=${r.exitReason} pnl=${r.exitPnlPct}% peak=${r.peakPnlPct}%`
    : `no exit, peak=${r.peakPnlPct}%`;
  // eslint-disable-next-line no-console
  console.log(`[${tag}] ${t.name}\n        ${summary}${reasons.length ? "  -- " + reasons.join("; ") : ""}`);
  if (ok) passed++;
  else { failed++; failures.push(t.name); }
}

// eslint-disable-next-line no-console
console.log(`\n${passed}/${passed + failed} passed`);
if (failed > 0) {
  // eslint-disable-next-line no-console
  console.error(`Failures: ${failures.join(", ")}`);
  process.exit(1);
}
