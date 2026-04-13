/**
 * Offline replay: `getRankThrottleContext`-style floor + capital gates + utilization relax.
 * Run: npx tsx script/validate-alert-control-day.ts
 */
import {
  estimateLiveTradeCapitalUsd,
  getDailyCapitalLimitUsd,
  labelFromScore,
  MIN_CAPITAL_TARGET_USD,
  MAX_CAPITAL_LIMIT_USD,
  type LiveTradeCapitalInput,
} from "../server/live-signal-rank";

const MAX_ALERTS = 25;
const LIMIT = getDailyCapitalLimitUsd();
const RESERVE_FRAC = 0.3;
const TAIL_MIN = 75;
const ADAPTIVE_FLOOR = 60;
const MAX_UTIL_FLOOR_RELAX = 14;
const UTIL_RELAX_MIN_FLOOR = 68;

type Cand = LiveTradeCapitalInput & { symbol: string; score: number };

function baseThrottleFloor(sentToday: number, dailyCapitalUsed: number): number {
  let baseFloor = ADAPTIVE_FLOOR;
  const under = dailyCapitalUsed < MIN_CAPITAL_TARGET_USD;
  if (!under) {
    if (sentToday >= 20) baseFloor += 4;
    if (sentToday >= 23) baseFloor += 6;
  }
  baseFloor = Math.max(44, Math.min(94, baseFloor));
  const pressure = LIMIT > 0 ? dailyCapitalUsed / LIMIT : 0;
  const capitalBoost = under
    ? Math.min(22, Math.round(pressure * 11))
    : Math.min(22, Math.round(pressure * 22));
  return Math.max(44, Math.min(94, baseFloor + capitalBoost));
}

function effectiveThrottleFloor(sentToday: number, dailyCapitalUsed: number): number {
  const baseFloor = baseThrottleFloor(sentToday, dailyCapitalUsed);
  if (dailyCapitalUsed >= MIN_CAPITAL_TARGET_USD || MIN_CAPITAL_TARGET_USD <= 0) return baseFloor;
  const t = 1 - dailyCapitalUsed / MIN_CAPITAL_TARGET_USD;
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
  const reserveTail =
    used >= MIN_CAPITAL_TARGET_USD &&
    remainingBefore < LIMIT * RESERVE_FRAC &&
    c.score < TAIL_MIN;
  if (reserveTail) return { ok: false, reason: "low_score" };
  if (used + cost > LIMIT) return { ok: false, reason: "capital_limit" };
  return { ok: true };
}

function main() {
  console.log("=== Utilization replay (target capital band) ===\n");
  console.log(`MIN_CAPITAL_TARGET_USD=${MIN_CAPITAL_TARGET_USD} MAX_CAPITAL_LIMIT_USD=${MAX_CAPITAL_LIMIT_USD}\n`);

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
  console.log(
    `Sample threshold (0 used): base=${baseThrottleFloor(0, 0)} effective=${effectiveThrottleFloor(0, 0)}`,
  );
  console.log(
    `Sample threshold ($7200 used): base=${baseThrottleFloor(sent.length, 7200)} effective=${effectiveThrottleFloor(sent.length, 7200)}`,
  );

  if (used > LIMIT || sent.length > MAX_ALERTS) {
    console.error("FAIL: exceeded hard caps.");
    process.exit(1);
  }
  if (used < MIN_CAPITAL_TARGET_USD || used > LIMIT) {
    console.error(`FAIL: capital not in target band [${MIN_CAPITAL_TARGET_USD}, ${LIMIT}].`);
    process.exit(1);
  }
  if (sent.length < 15 || sent.length > MAX_ALERTS) {
    console.error("FAIL: trade count not in 15–25 band.");
    process.exit(1);
  }
  if (dist.b > 2) {
    console.error("FAIL: too many B-tier fills (quality guard).");
    process.exit(1);
  }

  console.log("\nUtilization replay OK.");
}

main();
