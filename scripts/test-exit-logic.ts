/**
 * Exercises decideLivePositionExit — the same decision the live debit-spread monitor uses.
 * Run with: npx tsx scripts/test-exit-logic.ts
 */
import { decideLivePositionExit, resolvePositionExitConfig } from "../shared/position-exit-config";

const cfg = resolvePositionExitConfig({});

type Action = "hold" | "stop" | "trail";

function runPnl(pnls: number[]): { action: Action; pnl: number; peak: number } {
  let peak = 0;
  let action: Action = "hold";
  let pnl = pnls[0] ?? 0;
  for (const current of pnls) {
    pnl = current;
    peak = Math.max(peak, current);
    action = decideLivePositionExit({
      pnlPct: current,
      peakPct: peak,
      isDebitSpread: true,
      cfg,
    });
    if (action !== "hold") break;
  }
  return { action, pnl, peak };
}

type Expect = {
  name: string;
  pnls: number[];
  action: Action;
};

const tests: Expect[] = [
  { name: "+20%: no exit", pnls: [20], action: "hold" },
  { name: "+24%: no exit", pnls: [24], action: "hold" },
  { name: "+25%: trail arms, no immediate exit", pnls: [25], action: "hold" },
  { name: "+30% peak followed by +25%: trailing exit", pnls: [30, 25], action: "trail" },
  { name: "+35% peak followed by +30%: trailing exit", pnls: [35, 30], action: "trail" },
  { name: "+35% peak followed by +32%: position remains open", pnls: [35, 32], action: "hold" },
  { name: "Before +25% activation, -50% hard stop still works", pnls: [20, -50], action: "stop" },
  { name: "Repeated +20% and +24% ticks never exit", pnls: [20, 20, 24, 24, 22, 20], action: "hold" },

  { name: "Rises to +20% then back to +5%, no exit", pnls: [10, 20, 5], action: "hold" },
  { name: "+25% then back to +20% trails", pnls: [10, 25, 20], action: "trail" },
  { name: "Peak +42% retrace to +37% trails", pnls: [10, 42, 37], action: "trail" },
  { name: "Winner running without a 5-point giveback stays open", pnls: [10, 30, 45, 50, 55], action: "hold" },
  { name: "Pullback from +55% to +50% trails", pnls: [30, 55, 50], action: "trail" },
  { name: "Drawdown to -45% does not stop out", pnls: [-20, -45, -30], action: "hold" },
];

let passed = 0;
let failed = 0;
const failures: string[] = [];

for (const t of tests) {
  const r = runPnl(t.pnls);
  const ok = r.action === t.action;
  const summary = `action=${r.action} pnl=${r.pnl} peak=${r.peak}`;
  console.log(`[${ok ? "PASS" : "FAIL"}] ${t.name}\n        ${summary}`);
  if (ok) passed++;
  else {
    failed++;
    failures.push(`${t.name} (expected ${t.action})`);
  }
}

console.log(`\n${passed}/${passed + failed} passed`);
if (failed > 0) {
  console.error(`Failures: ${failures.join(", ")}`);
  process.exit(1);
}
