/**
 * Offline replay of one synthetic trading day: same caps and floor shaping as
 * `getRankThrottleContext` + `checkLiveCapitalBudget` (no DB, no scanner).
 * Run: npx tsx script/validate-alert-control-day.ts
 */
import {
  estimateLiveTradeCapitalUsd,
  getDailyCapitalLimitUsd,
  labelFromScore,
  type LiveTradeCapitalInput,
} from "../server/live-signal-rank";

const MAX_ALERTS = 25;
const LIMIT = getDailyCapitalLimitUsd();
const RESERVE_FRAC = 0.3;
const TAIL_MIN = 75;
const ADAPTIVE_FLOOR = 60;

type Cand = LiveTradeCapitalInput & { symbol: string; score: number };

function throttleFloor(sentToday: number, dailyCapitalUsed: number): number {
  let floor = ADAPTIVE_FLOOR;
  if (sentToday >= 20) floor += 4;
  if (sentToday >= 23) floor += 6;
  floor = Math.max(44, Math.min(94, floor));
  const pressure = LIMIT > 0 ? dailyCapitalUsed / LIMIT : 0;
  const capitalBoost = Math.min(22, Math.round(pressure * 22));
  return Math.max(44, Math.min(94, floor + capitalBoost));
}

function tryAccept(c: Cand, used: number, sent: number): { ok: true } | { ok: false; reason: string } {
  if (sent >= MAX_ALERTS) return { ok: false, reason: "daily_alert_cap" };
  const floor = throttleFloor(sent, used);
  if (c.score < floor) return { ok: false, reason: "low_score" };
  const cost = estimateLiveTradeCapitalUsd(c);
  const remainingBefore = Math.max(0, LIMIT - used);
  if (cost <= 0) return { ok: false, reason: "capital_limit" };
  if (remainingBefore < LIMIT * RESERVE_FRAC && c.score < TAIL_MIN) return { ok: false, reason: "low_score" };
  if (used + cost > LIMIT) return { ok: false, reason: "capital_limit" };
  return { ok: true };
}

function main() {
  const candidates: Cand[] = [];
  for (let i = 0; i < 28; i++) {
    const score = 91 - i;
    const prem = (0.35 + (i % 5) * 0.08).toFixed(2);
    candidates.push({
      symbol: `S${String(i + 1).padStart(2, "0")}`,
      score,
      premium: prem,
      strategy: "SINGLE",
    });
  }
  candidates.push({
    symbol: "CR1",
    score: 84,
    premium: "1.25",
    strategy: "CREDIT_SPREAD",
    spreadWidth: 5,
    netCredit: "1.25",
  });
  candidates.push({
    symbol: "LOW",
    score: 48,
    premium: "0.50",
    strategy: "SINGLE",
  });

  candidates.sort((a, b) => b.score - a.score);

  const sent: Array<{ c: Cand; cost: number; label: string }> = [];
  const blocked: Array<{ c: Cand; reason: string; cost: number; label: string }> = [];
  let used = 0;
  let alerts = 0;

  for (const c of candidates) {
    const label = labelFromScore(c.score);
    const cost = estimateLiveTradeCapitalUsd(c);
    const r = tryAccept(c, used, alerts);
    if (!r.ok) {
      blocked.push({ c, reason: r.reason, cost, label });
      continue;
    }
    const co = estimateLiveTradeCapitalUsd(c);
    sent.push({ c, cost: co, label });
    used += co;
    alerts += 1;
  }

  console.log("=== Alert control replay (one synthetic ET day) ===\n");
  console.log(`Daily capital limit: $${LIMIT.toLocaleString()}`);
  console.log(`Max alerts: ${MAX_ALERTS}\n`);
  console.log(`Total alerts sent: ${sent.length}`);
  console.log(`Total capital used: $${used.toFixed(2)}`);
  console.log(`Blocked trades: ${blocked.length}\n`);

  console.log("Top 5 sent (score, label, cost):");
  sent.slice(0, 5).forEach((s, i) => {
    console.log(`  ${i + 1}. ${s.c.symbol} score=${s.c.score} label=${s.label} tradeCost=$${s.cost.toFixed(2)}`);
  });

  console.log("\n5 blocked (score, label, cost, reason):");
  blocked.slice(0, 5).forEach((b, i) => {
    console.log(
      `  ${i + 1}. ${b.c.symbol} score=${b.c.score} label=${b.label} tradeCost=$${b.cost.toFixed(2)} reason=${b.reason}`,
    );
  });

  const overCap = used > LIMIT;
  const overAlerts = sent.length > MAX_ALERTS;
  if (overCap || overAlerts) {
    console.error("\nFAIL: limits exceeded in replay.");
    process.exit(1);
  }
  console.log("\nReplay OK: capital and alert counts respect hard caps.");

  console.log("\n--- Stress strip: $500/trade → capital_limit + daily_alert_cap ---\n");
  const fat: Cand[] = [];
  for (let i = 0; i < 35; i++) {
    fat.push({ symbol: `F${i}`, score: 90, premium: "5.00", strategy: "SINGLE" });
  }
  fat.sort((a, b) => b.score - a.score);
  const sent2: Array<{ c: Cand; cost: number }> = [];
  const blocked2: Array<{ c: Cand; reason: string }> = [];
  let used2 = 0;
  let alerts2 = 0;
  for (const c of fat) {
    const r = tryAccept(c, used2, alerts2);
    const cost = estimateLiveTradeCapitalUsd(c);
    if (!r.ok) {
      blocked2.push({ c, reason: r.reason });
      continue;
    }
    sent2.push({ c, cost });
    used2 += cost;
    alerts2 += 1;
  }
  console.log(`Stress alerts sent: ${sent2.length}, capital used: $${used2.toFixed(2)}, blocked: ${blocked2.length}`);
  const capBlocks = blocked2.filter((b) => b.reason === "capital_limit");
  console.log(`capital_limit count: ${capBlocks.length}`);
  console.log(
    "5 blocked (stress):",
    blocked2
      .slice(0, 5)
      .map((b) => `${b.c.symbol} score=${b.c.score} ${b.reason}`)
      .join(" | "),
  );
  if (used2 > LIMIT || sent2.length > MAX_ALERTS) {
    console.error("FAIL: stress strip exceeded caps.");
    process.exit(1);
  }
}

main();
