/**
 * Export closed alert-linked trades to forensic JSON (for offline month scans).
 * Run: SCAN_DAYS=30 npx tsx script/export-forensic-closed.ts > script/fixtures/forensic-30d-closed.json
 */
import "dotenv/config";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq, and, isNotNull, sql } from "drizzle-orm";
import { db } from "../server/db";
import { backtestPositions, optionTrades } from "@shared/schema";
import {
  computeOrbExtensionPct,
  contractNotionalUsd,
} from "../shared/scanner-filters";
import { minutesSinceMarketOpenEt } from "../server/live-signal-rank";

const SCAN_DAYS = Math.max(7, Math.min(90, parseInt(process.env.SCAN_DAYS ?? "30", 10) || 30));

type Winner = {
  symbol: string;
  type: string;
  date: string;
  pnlPct: number;
  filterHits: number;
  notional: number;
  orbExt: number;
};

type Loser = Winner & {
  rank: number;
  volOi: number;
  minsOpen: number;
  prem: number;
  hourEt: number;
};

async function main() {
  const cutoffSql = sql`(CURRENT_DATE AT TIME ZONE 'America/New_York' - (${SCAN_DAYS}::int - 1) * INTERVAL '1 day')::date`;

  const rows = await db
    .select({ bp: backtestPositions, ot: optionTrades })
    .from(backtestPositions)
    .innerJoin(optionTrades, eq(backtestPositions.alertId, optionTrades.id))
    .where(
      and(
        eq(backtestPositions.status, "CLOSED"),
        isNotNull(backtestPositions.pnlPct),
        eq(optionTrades.archived, false),
        sql`DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York')) >= ${cutoffSql}`,
      ),
    );

  const allWinnersSummary: Winner[] = [];
  const allLosers: Loser[] = [];

  for (const { bp, ot } of rows) {
    const pnl = parseFloat(String(bp.pnlPct));
    if (!Number.isFinite(pnl)) continue;
    const vol = Number(ot.volume ?? 0);
    const prem = parseFloat(String(ot.premium ?? "0"));
    const scanNotional = ot.scanNotionalUsd != null ? parseFloat(String(ot.scanNotionalUsd)) : NaN;
    const notional = Number.isFinite(scanNotional)
      ? scanNotional
      : contractNotionalUsd({ volume: vol, premium: prem, notionalPremium: ot.scanLegPremium != null ? parseFloat(String(ot.scanLegPremium)) : undefined });
    const sp = parseFloat(String(ot.stockPrice ?? "0"));
    const oh = parseFloat(String(ot.openingHigh ?? "0"));
    const ol = parseFloat(String(ot.openingLow ?? "0"));
    const orbExt = computeOrbExtensionPct({
      optionType: String(ot.optionType ?? "CALL"),
      stockPrice: sp,
      openingHigh: oh,
      openingLow: ol,
    });
    const ts = ot.timestamp ? new Date(ot.timestamp as Date).getTime() : Date.now();
    const minsOpen = minutesSinceMarketOpenEt(ts);
    const oi = Math.max(1, Number(ot.openInterest ?? 0));
    const base = {
      symbol: String(ot.symbol ?? "").toUpperCase(),
      type: String(ot.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL",
      date: String(bp.tradeDate ?? ""),
      pnlPct: pnl,
      filterHits: Number(ot.filterHits ?? 0),
      notional: Math.round(notional),
      orbExt: Number.isFinite(orbExt) ? Math.round(orbExt * 1000) / 1000 : 0,
    };
    if (pnl > 0) {
      allWinnersSummary.push(base);
    } else {
      const hourEt = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York",
        hour: "numeric",
        hour12: false,
      }).format(new Date(ts));
      allLosers.push({
        ...base,
        rank: Number(ot.rankScore ?? 0),
        volOi: vol / oi,
        minsOpen,
        prem,
        hourEt: parseInt(hourEt, 10) || 10,
      });
    }
  }

  const n = allWinnersSummary.length + allLosers.length;
  const wins = allWinnersSummary.length;
  const out = {
    window: { days: SCAN_DAYS, tradesAnalyzed: n },
    baseline: {
      n,
      wins,
      losses: allLosers.length,
      winRatePct: n ? (wins / n) * 100 : 0,
    },
    allWinnersSummary,
    allLosers,
    exportedAt: new Date().toISOString(),
  };

  const outPath =
    process.env.OUT_PATH?.trim() ||
    join(process.cwd(), `script/fixtures/forensic-${SCAN_DAYS}d-closed.json`);
  writeFileSync(outPath, JSON.stringify(out, null, 2), "utf8");
  console.error(`Wrote ${n} trades (${wins}W/${allLosers.length}L) → ${outPath}`);
  console.log(JSON.stringify(out.baseline, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
