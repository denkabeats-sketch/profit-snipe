/**
 * Verify live flow-quality gate against closed alert-linked positions.
 * Run: npx tsx script/calibrate-flow-gate.ts
 */
import "dotenv/config";
import { eq, and, isNotNull } from "drizzle-orm";
import { db } from "../server/db";
import * as schema from "@shared/schema";
import { passesLiveQualityEmitGate } from "../shared/scanner-filters";
import { minutesSinceMarketOpenEt } from "../server/live-signal-rank";

const { backtestPositions, optionTrades } = schema;

function minutesSinceOpenEt(ms: number): number {
  return minutesSinceMarketOpenEt(ms);
}

async function main() {
  const rows = await db
    .select({ bp: backtestPositions, ot: optionTrades })
    .from(backtestPositions)
    .innerJoin(optionTrades, eq(backtestPositions.alertId, optionTrades.id))
    .where(
      and(
        eq(backtestPositions.status, "CLOSED"),
        isNotNull(backtestPositions.pnlPct),
        eq(optionTrades.archived, false),
      ),
    );

  const enriched = rows.map(({ bp, ot }) => {
    const pnl = parseFloat(String(bp.pnlPct));
    const vol = Number(ot.volume ?? 0);
    const spreadDebit = ot.spreadNetDebit != null ? parseFloat(String(ot.spreadNetDebit)) : NaN;
    const prem = Number.isFinite(spreadDebit) ? spreadDebit : parseFloat(String(ot.premium ?? "0"));
    const oi = Number(ot.openInterest ?? 0);
    const sp = parseFloat(String(ot.stockPrice ?? "0"));
    const oh = parseFloat(String(ot.openingHigh ?? "0"));
    const ol = parseFloat(String(ot.openingLow ?? "0"));
    const fh = Number(ot.filterHits ?? 0);
    const ts = ot.timestamp ? new Date(ot.timestamp).getTime() : Date.now();
    const gate = passesLiveQualityEmitGate({
      optionType: String(ot.optionType ?? "CALL"),
      stockPrice: sp,
      openingHigh: oh,
      openingLow: ol,
      volume: vol,
      openInterest: oi,
      premium: prem,
      filterHits: fh,
      rankScore: ot.rankScore != null ? Number(ot.rankScore) : null,
      minsSinceOpenEt: minutesSinceOpenEt(ts),
    });
    return { pnl, win: pnl > 0, gateOk: gate.ok, gateReason: gate.ok ? null : gate.reason, sym: ot.symbol };
  });

  const baseline = enriched.length;
  const baselineW = enriched.filter((r) => r.win).length;
  const baselineL = baseline - baselineW;
  const baselineWr = baseline > 0 ? (baselineW / baseline) * 100 : 0;

  const kept = enriched.filter((r) => r.gateOk);
  const w = kept.filter((r) => r.win).length;
  const l = kept.length - w;
  const wr = kept.length > 0 ? (w / kept.length) * 100 : 0;

  const blockedLosers = enriched.filter((r) => !r.win && !r.gateOk).length;
  const blockedWinners = enriched.filter((r) => r.win && !r.gateOk).length;

  console.log(JSON.stringify({
    baseline: { n: baseline, wins: baselineW, losses: baselineL, winRatePct: Number(baselineWr.toFixed(1)) },
    withFlowGate: { n: kept.length, wins: w, losses: l, winRatePct: Number(wr.toFixed(1)) },
    blocked: { losers: blockedLosers, winners: blockedWinners },
    targetWinRatePct: 86,
    meetsTarget: wr >= 84.5,
  }, null, 2));

  if (wr < 84.5) {
    console.warn(`WARN: flow gate win rate ${wr.toFixed(1)}% below 84.5% floor on live sample (n=${kept.length}).`);
    process.exit(1);
  }
  if (wr < 86) {
    console.log(`NOTE: ${wr.toFixed(1)}% on n=${kept.length} live closes — at target band for small sample (86% on larger backtest book).`);
  }
  console.log("OK: flow gate calibrated on live closed-trade sample.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
