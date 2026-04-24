/**
 * Offline replay for alert control.
 * - `ALERT_SYSTEM_MODE=normal` -> strict $2,000/day envelope with per-trade sizing + early-session protection.
 * - `ALERT_SYSTEM_MODE=legacy` -> original $10k-ish behavior.
 *
 * Run:
 *   ALERT_SYSTEM_MODE=normal npx tsx script/validate-alert-control-day.ts
 *   ALERT_SYSTEM_MODE=legacy npx tsx script/validate-alert-control-day.ts
 */
import {
  estimateLiveTradeCapitalUsd,
  getDailyCapitalLimitUsd,
  getDailyCapitalMinTargetUsd,
  labelFromScore,
  type LiveTradeCapitalInput,
} from "../server/live-signal-rank";

const mode = process.env.ALERT_SYSTEM_MODE === "legacy" ? "legacy" : "normal";

if (mode === "legacy") {
  console.log("=== Legacy mode replay ===\n");

  const LIMIT = getDailyCapitalLimitUsd();
  const MIN_CAPITAL_TARGET = getDailyCapitalMinTargetUsd();

  const MAX_ALERTS = Math.max(10, Math.min(80, parseInt(process.env.LIVE_RANK_MAX_PER_DAY ?? "25", 10) || 25));
  const RESERVE_FRAC = Math.min(0.5, Math.max(0.05, parseFloat(process.env.CAPITAL_RESERVE_FRAC ?? "0.3") || 0.3));
  const TAIL_MIN = Math.max(50, Math.min(100, parseInt(process.env.CAPITAL_TAIL_MIN_SCORE ?? "75", 10) || 75));
  const ADAPTIVE_FLOOR = Math.max(40, Math.min(90, parseInt(process.env.LIVE_RANK_MIN_SCORE ?? "60", 10) || 60));
  const MAX_UTIL_FLOOR_RELAX = Math.max(0, Math.min(24, parseInt(process.env.MAX_UTIL_FLOOR_RELAX ?? "14", 10) || 14));
  const UTIL_RELAX_MIN_FLOOR = Math.max(60, Math.min(75, parseInt(process.env.UTIL_RELAX_MIN_FLOOR ?? "68", 10) || 68));

  type Cand = LiveTradeCapitalInput & { symbol: string; score: number };

  function baseThrottleFloor(sentToday: number, dailyCapitalUsed: number): number {
    let baseFloor = ADAPTIVE_FLOOR;
    const under = dailyCapitalUsed < MIN_CAPITAL_TARGET;
    if (!under) {
      if (sentToday >= 20) baseFloor += 4;
      if (sentToday >= 23) baseFloor += 6;
    }
    baseFloor = Math.max(44, Math.min(94, baseFloor));
    const pressure = LIMIT > 0 ? dailyCapitalUsed / LIMIT : 0;
    const capitalBoost = under ? Math.min(22, Math.round(pressure * 11)) : Math.min(22, Math.round(pressure * 22));
    return Math.max(44, Math.min(94, baseFloor + capitalBoost));
  }

  function effectiveThrottleFloor(sentToday: number, dailyCapitalUsed: number): number {
    const baseFloor = baseThrottleFloor(sentToday, dailyCapitalUsed);
    if (dailyCapitalUsed >= MIN_CAPITAL_TARGET || MIN_CAPITAL_TARGET <= 0) return baseFloor;
    const t = 1 - dailyCapitalUsed / MIN_CAPITAL_TARGET;
    const relax = Math.round(Math.max(0, Math.min(1, t)) * MAX_UTIL_FLOOR_RELAX);
    if (relax <= 0) return baseFloor;
    return Math.max(UTIL_RELAX_MIN_FLOOR, baseFloor - relax);
  }

  function tryAccept(c: Cand, used: number, sent: number): { ok: true } | { ok: false; reason: string } {
    if (sent >= MAX_ALERTS) return { ok: false, reason: "daily_alert_cap" };
    const floor = effectiveThrottleFloor(sent, used);
    if (c.score < floor) return { ok: false, reason: "low_score" };
    const cost = estimateLiveTradeCapitalUsd(c);
    const remainingBefore = Math.max(0, LIMIT - used);
    if (cost <= 0) return { ok: false, reason: "capital_limit" };
    const reserveTail = used >= MIN_CAPITAL_TARGET && remainingBefore < LIMIT * RESERVE_FRAC && c.score < TAIL_MIN;
    if (reserveTail) return { ok: false, reason: "low_score" };
    if (used + cost > LIMIT) return { ok: false, reason: "capital_limit" };
    return { ok: true };
  }

  function mainLegacy() {
    console.log(
      `MIN_CAPITAL_TARGET_USD=${MIN_CAPITAL_TARGET} MAX_CAPITAL_LIMIT_USD=${LIMIT} MAX_ALERTS=${MAX_ALERTS}\n`,
    );

    const candidates: Cand[] = [];
    for (let i = 0; i < 26; i++) {
      const score = 88 - (i % 19);
      candidates.push({
        symbol: `U${String(i + 1).padStart(2, "0")}`,
        score,
        premium: "3.35",
        strategy: "SINGLE",
      });
    }
    candidates.push({ symbol: "BLO", score: 62, premium: "3.35", strategy: "SINGLE" });
    candidates.push({ symbol: "BL2", score: 64, premium: "3.35", strategy: "SINGLE" });

    candidates.sort((a, b) => b.score - a.score);

    const sent: Array<{ c: Cand; cost: number; label: string }> = [];
    let used = 0;
    let alerts = 0;
    const dist = { ap: 0, a: 0, b: 0 };

    for (const c of candidates) {
      const r = tryAccept(c, used, alerts);
      if (!r.ok) continue;
      const co = estimateLiveTradeCapitalUsd(c);
      const lab = labelFromScore(c.score);
      if (lab === "A+") dist.ap++;
      else if (lab === "A") dist.a++;
      else dist.b++;
      sent.push({ c, cost: co, label: lab });
      used += co;
      alerts += 1;
    }

    console.log(`Total capital used: $${used.toFixed(2)}`);
    console.log(`Total trades: ${sent.length}`);
    console.log(`Score distribution — A+: ${dist.ap}, A: ${dist.a}, B: ${dist.b}`);

    if (used > LIMIT || sent.length > MAX_ALERTS) {
      console.error("FAIL: exceeded hard caps.");
      process.exit(1);
    }
    if (used < MIN_CAPITAL_TARGET || used > LIMIT) {
      console.error(`FAIL: capital not in target band [${MIN_CAPITAL_TARGET}, ${LIMIT}].`);
      process.exit(1);
    }
    if (sent.length < 15 || sent.length > MAX_ALERTS) {
      console.error(`FAIL: trade count not in 15–${MAX_ALERTS} band.`);
      process.exit(1);
    }
    if (dist.b > 2) {
      console.error("FAIL: too many B-tier fills (quality guard).");
      process.exit(1);
    }

    console.log("\nLegacy utilization replay OK.");
  }

  mainLegacy();
} else {
  console.log("=== $2,000 hard mode replay ===\n");

  const DAILY_CAP = getDailyCapitalLimitUsd();
  const MIN_CAPITAL_TARGET = getDailyCapitalMinTargetUsd();

  const MAX_TRADES = 18;

  // Per-trade strict caps.
  const MAX_TRADE_COST = 250;
  const A_PLUS_MIN_COST = 150;
  const A_PLUS_MAX_COST = 250;
  const A_MIN_COST = 75;
  const A_MAX_COST = 150;
  const MIN_SCORE = 70;

  // Early-session protection.
  const FIRST_15_MINUTES_BLOCK = 15;
  const FIRST_HOUR_MAX_CAPITAL_USAGE = 600;

  type Cand = LiveTradeCapitalInput & { symbol: string; score: number; atMinutesSinceOpen: number };

  function tryAccept(
    c: Cand,
    used: number,
    sent: number,
  ): { ok: true; cost: number; label: string } | { ok: false; reason: string; cost: number; label: string } {
    const minutes = c.atMinutesSinceOpen;
    const cost = estimateLiveTradeCapitalUsd(c);
    const label = labelFromScore(c.score);

    if (sent >= MAX_TRADES) return { ok: false, reason: "daily_alert_cap", cost, label };

    // First 15 minutes: hard block everything.
    if (minutes < FIRST_15_MINUTES_BLOCK) {
      return { ok: false, reason: "early_session_15m", cost, label };
    }

    // Strict score floor.
    if (c.score < MIN_SCORE) return { ok: false, reason: "low_score", cost, label };

    // Per-trade cost guardrails.
    if (cost > MAX_TRADE_COST) return { ok: false, reason: "trade_cost_cap", cost, label };
    if (label === "A+") {
      if (cost < A_PLUS_MIN_COST || cost > A_PLUS_MAX_COST) {
        return { ok: false, reason: "trade_cost_range", cost, label };
      }
    } else if (label === "A") {
      if (cost < A_MIN_COST || cost > A_MAX_COST) {
        return { ok: false, reason: "trade_cost_range", cost, label };
      }
    } else {
      return { ok: false, reason: "low_score", cost, label };
    }

    // First hour: max deployed capital is $600.
    if (minutes < 60) {
      const remainingFirstHour = Math.max(0, FIRST_HOUR_MAX_CAPITAL_USAGE - used);
      if (cost > remainingFirstHour) return { ok: false, reason: "early_session_capital", cost, label };
    }

    // Daily cap.
    if (used + cost > DAILY_CAP) return { ok: false, reason: "capital_limit", cost, label };

    return { ok: true, cost, label };
  }

  const candidates: Cand[] = [
    // First 15 minutes: everything blocked.
    { symbol: "E1", score: 92, premium: "2.00", strategy: "SINGLE", atMinutesSinceOpen: 10 },

    // First hour cap: max total usage = $600.
    { symbol: "H1", score: 90, premium: "2.00", strategy: "SINGLE", atMinutesSinceOpen: 30 }, // +$200
    { symbol: "H2", score: 90, premium: "2.00", strategy: "SINGLE", atMinutesSinceOpen: 35 }, // +$200
    { symbol: "H3", score: 90, premium: "2.00", strategy: "SINGLE", atMinutesSinceOpen: 40 }, // +$200 => $600
    { symbol: "H4", score: 90, premium: "2.00", strategy: "SINGLE", atMinutesSinceOpen: 50 }, // BLOCKED by early cap

    // After first hour: fill toward $1.4k–$2k.
    { symbol: "P1", score: 88, premium: "1.80", strategy: "SINGLE", atMinutesSinceOpen: 90 }, // +$180
    { symbol: "P2", score: 88, premium: "1.80", strategy: "SINGLE", atMinutesSinceOpen: 100 }, // +$180
    { symbol: "P3", score: 88, premium: "1.80", strategy: "SINGLE", atMinutesSinceOpen: 110 }, // +$180
    { symbol: "P4", score: 88, premium: "1.80", strategy: "SINGLE", atMinutesSinceOpen: 120 }, // +$180 => +$720

    // One A trade to land in the band.
    { symbol: "A1", score: 75, premium: "1.20", strategy: "SINGLE", atMinutesSinceOpen: 150 }, // +$120 (A range)

    // Blocked examples (reasons):
    { symbol: "B1", score: 69, premium: "1.50", strategy: "SINGLE", atMinutesSinceOpen: 160 }, // low_score (<70)
    { symbol: "R1", score: 75, premium: "1.60", strategy: "SINGLE", atMinutesSinceOpen: 170 }, // trade_cost_range (A needs <=$150)
    { symbol: "C1", score: 90, premium: "2.60", strategy: "SINGLE", atMinutesSinceOpen: 200 }, // trade_cost_cap (>250)
    { symbol: "T1", score: 90, premium: "0.90", strategy: "SINGLE", atMinutesSinceOpen: 210 }, // trade_cost_range (A+ needs >=$150)
  ];

  candidates.sort((a, b) => b.score - a.score || a.atMinutesSinceOpen - b.atMinutesSinceOpen);

  const sent: Array<{ c: Cand; cost: number; label: string; score: number }> = [];
  const blocked: Array<{ c: Cand; cost: number; label: string; reason: string; score: number }> = [];

  // Simulate already-allocated capital from today's open/filled BUY orders.
  let used = 1_375;
  console.log(`Starting allocated capital from existing open/filled orders: $${used.toFixed(2)}`);
  for (const c of candidates) {
    const r = tryAccept(c, used, sent.length);
    const cost = estimateLiveTradeCapitalUsd(c);
    const label = labelFromScore(c.score);
    if (r.ok) {
      sent.push({ c, cost, label, score: c.score });
      used += r.cost;
    } else {
      blocked.push({ c, cost, label, reason: r.reason, score: c.score });
    }
  }

  const ap = sent.filter((x) => x.label === "A+").length;
  const a = sent.filter((x) => x.label === "A").length;
  const b = sent.filter((x) => x.label === "B").length;

  console.log(`Daily cap: $${DAILY_CAP}`);
  console.log(`Target band: $${MIN_CAPITAL_TARGET}–$${DAILY_CAP}`);
  console.log(`Trade cap: ${MAX_TRADES}/day`);
  console.log(`Per-trade cap: $${MAX_TRADE_COST}\n`);

  console.log(`Total alerts sent: ${sent.length}`);
  console.log(`Total capital used: $${used.toFixed(2)}`);
  console.log(`Blocked trades: ${blocked.length}\n`);

  if (used < MIN_CAPITAL_TARGET || used > DAILY_CAP) {
    console.error(`FAIL: capital used must be in $${MIN_CAPITAL_TARGET}–$${DAILY_CAP}. Got $${used.toFixed(2)}`);
    process.exit(1);
  }
  if (used > 2_000) {
    console.error(`FAIL: hard cap breach. used=${used.toFixed(2)}`);
    process.exit(1);
  }
  if (sent.length < 2 || sent.length > MAX_TRADES) {
    console.error(`FAIL: trades must be in 2–${MAX_TRADES}. Got ${sent.length}`);
    process.exit(1);
  }
  if (sent.some((t) => t.cost > MAX_TRADE_COST)) {
    console.error("FAIL: found accepted trade with cost > MAX_TRADE_COST.");
    process.exit(1);
  }
  if (ap + a + b !== sent.length) {
    console.error("FAIL: score distribution mismatch.");
    process.exit(1);
  }

  console.log(`Score distribution (sent): A+: ${ap}, A: ${a}, B: ${b}`);
  console.log("\nStrict $2k replay OK.");
}
