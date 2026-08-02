/**
 * 30-day (ET) closed alert-linked scan: notional + ORB cap simulations.
 * Run: npx tsx script/month-notional-orb-scan.ts
 * Env: DATABASE_URL, optional SCAN_DAYS=30, FORENSIC_JSON=path when DB empty
 */
import "dotenv/config";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { eq, and, isNotNull, sql } from "drizzle-orm";
import { db } from "../server/db";
import { backtestPositions, optionTrades } from "@shared/schema";
import { computeOrbExtensionPct } from "../shared/scanner-filters";

const SCAN_DAYS = Math.max(7, Math.min(90, parseInt(process.env.SCAN_DAYS ?? "30", 10) || 30));

type T = {
  win: boolean;
  pnl: number;
  symbol: string;
  type: string;
  filterHits: number;
  notional: number;
  orbExt: number;
  tradeDate: string;
};

function breakoutExtensionPct(opts: {
  optionType: string;
  stockPrice: number;
  openingHigh: number;
  openingLow: number;
}): number {
  return computeOrbExtensionPct({
    optionType: opts.optionType,
    stockPrice: opts.stockPrice,
    openingHigh: opts.openingHigh,
    openingLow: opts.openingLow,
  });
}

function etDateStr(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(ms));
}

type ForensicJson = {
  window?: { days?: number };
  allWinnersSummary?: Array<{
    symbol: string;
    type: string;
    date: string;
    pnlPct: number;
    filterHits: number;
    notional: number;
    orbExt: number;
  }>;
  allLosers?: Array<{
    symbol: string;
    type: string;
    date: string;
    pnlPct: number;
    filterHits: number;
    notional: number;
    orbExt: number;
  }>;
};

function loadForensicFixture(): { trades: T[]; windowLabel: string } {
  const candidates = [
    process.env.FORENSIC_JSON?.trim(),
    join(process.cwd(), `script/fixtures/forensic-${SCAN_DAYS}d-closed.json`),
    join(process.cwd(), "script/fixtures/forensic-30d-closed.json"),
    join(process.cwd(), "script/fixtures/forensic-7d-closed.json"),
  ].filter(Boolean) as string[];
  const path = candidates.find((p) => {
    if (!existsSync(p)) return false;
    try {
      const raw = JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, "")) as ForensicJson;
      const n = (raw.allWinnersSummary?.length ?? 0) + (raw.allLosers?.length ?? 0);
      return n > 0;
    } catch {
      return false;
    }
  });
  if (!path) {
    return { trades: [], windowLabel: `last ${SCAN_DAYS} ET days (no fixture)` };
  }
  const raw = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as ForensicJson;
  const trades: T[] = [];
  for (const w of raw.allWinnersSummary ?? []) {
    trades.push({
      win: true,
      pnl: w.pnlPct,
      symbol: w.symbol,
      type: w.type,
      filterHits: w.filterHits,
      notional: w.notional,
      orbExt: w.orbExt,
      tradeDate: w.date,
    });
  }
  for (const l of raw.allLosers ?? []) {
    trades.push({
      win: false,
      pnl: l.pnlPct,
      symbol: l.symbol,
      type: l.type,
      filterHits: l.filterHits,
      notional: l.notional,
      orbExt: l.orbExt,
      tradeDate: l.date,
    });
  }
  const dates = trades.map((t) => t.tradeDate).filter(Boolean).sort();
  const fixtureDays = raw.window?.days ?? "?";
  const windowLabel =
    dates.length > 0
      ? `${dates[0]} → ${dates[dates.length - 1]} (fixture ${fixtureDays}d export, ${path})`
      : `fixture ${path} (empty)`;
  return { trades, windowLabel };
}

async function loadTrades(): Promise<{ trades: T[]; windowLabel: string; source: string }> {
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

  const trades: T[] = [];
  for (const { bp, ot } of rows) {
    const pnl = parseFloat(String(bp.pnlPct));
    if (!Number.isFinite(pnl)) continue;
    const scanNotional = ot.scanNotionalUsd != null ? parseFloat(String(ot.scanNotionalUsd)) : NaN;
    const vol = Number(ot.volume ?? 0);
    const prem =
      ot.scanLegPremium != null
        ? parseFloat(String(ot.scanLegPremium))
        : parseFloat(String(ot.premium ?? "0"));
    const notional = Number.isFinite(scanNotional)
      ? scanNotional
      : Number.isFinite(prem) && vol
        ? vol * prem * 100
        : NaN;
    const sp = parseFloat(String(ot.stockPrice ?? "0"));
    const oh = parseFloat(String(ot.openingHigh ?? "0"));
    const ol = parseFloat(String(ot.openingLow ?? "0"));
    const ts = ot.timestamp ? new Date(ot.timestamp as Date).getTime() : Date.now();
    const tradeDate = String(bp.tradeDate ?? etDateStr(ts));
    const orbExt = breakoutExtensionPct({
      optionType: String(ot.optionType ?? "CALL"),
      stockPrice: sp,
      openingHigh: oh,
      openingLow: ol,
    });
    trades.push({
      win: pnl > 0,
      pnl,
      symbol: String(ot.symbol ?? "").toUpperCase(),
      type: String(ot.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL",
      filterHits: Number(ot.filterHits ?? 0),
      notional,
      orbExt: Number.isFinite(orbExt) ? orbExt : NaN,
      tradeDate,
    });
  }

  if (trades.length > 0) {
    const dates = trades.map((t) => t.tradeDate).filter(Boolean).sort();
    return {
      trades,
      source: "DATABASE_URL",
      windowLabel: `${dates[0]} → ${dates[dates.length - 1]} (${SCAN_DAYS} ET days)`,
    };
  }

  const fx = loadForensicFixture();
  return { ...fx, source: "forensic fixture" };
}

function report(label: string, all: T[], fn: (t: T) => boolean) {
  const kept = all.filter(fn);
  const w = kept.filter((t) => t.win).length;
  const l = kept.length - w;
  const wr = kept.length ? (w / kept.length) * 100 : NaN;
  const cutW = all.filter((t) => t.win && !fn(t)).length;
  const cutL = all.filter((t) => !t.win && !fn(t)).length;
  console.log(
    `${label.padEnd(30)} kept=${String(kept.length).padStart(3)}  WR=${Number.isFinite(wr) ? wr.toFixed(1).padStart(5) : "  N/A"}%  (${w}W/${l}L)  cut=${all.length - kept.length}  (-${cutW}W -${cutL}L)`,
  );
}

async function main() {
  const { trades, windowLabel, source } = await loadTrades();
  console.log("=".repeat(72));
  console.log(`NOTIONAL + ORB SCAN — ${windowLabel}`);
  console.log(`Source: ${source}`);
  console.log("=".repeat(72));

  if (trades.length === 0) {
    console.error(
      `\nNo closed trades. Export from production: SCAN_DAYS=${SCAN_DAYS} npx tsx script/export-forensic-closed.ts`,
    );
    process.exit(2);
  }

  if (source === "forensic fixture") {
    console.warn(
      `\n⚠ DATABASE_URL has 0 closed rows — using saved fixture (may be < ${SCAN_DAYS} days).`,
    );
    console.warn(`  Re-export live book: SCAN_DAYS=${SCAN_DAYS} npx tsx script/export-forensic-closed.ts\n`);
  }

  const withNotional = trades.filter((t) => Number.isFinite(t.notional));
  const withOrb = trades.filter((t) => Number.isFinite(t.orbExt));
  const W = trades.filter((t) => t.win).length;
  const L = trades.length - W;
  console.log(`\nTrades: ${trades.length}  Baseline WR: ${((100 * W) / trades.length).toFixed(1)}% (${W}W/${L}L)`);
  console.log(`With notional: ${withNotional.length}  With ORB: ${withOrb.length}`);
  if (withNotional.length) {
    const wn = withNotional.filter((t) => t.win);
    const ln = withNotional.filter((t) => !t.win);
    console.log(
      `Avg notional — winners: $${Math.round(wn.reduce((a, t) => a + t.notional, 0) / wn.length).toLocaleString()}  losers: $${Math.round(ln.reduce((a, t) => a + t.notional, 0) / ln.length).toLocaleString()}`,
    );
  }
  if (withOrb.length) {
    const wo = withOrb.filter((t) => t.win);
    const lo = withOrb.filter((t) => !t.win);
    console.log(
      `Avg ORB% — winners: ${(wo.reduce((a, t) => a + t.orbExt, 0) / wo.length).toFixed(2)}  losers: ${(lo.reduce((a, t) => a + t.orbExt, 0) / lo.length).toFixed(2)}`,
    );
  }

  console.log("\n--- Simulations (same rules as 7d quick scan) ---\n");
  const all = trades.filter((t) => Number.isFinite(t.notional) && Number.isFinite(t.orbExt));
  if (all.length < trades.length) {
    console.log(`(Using ${all.length} trades with both notional + ORB; ${trades.length - all.length} omitted missing fields)\n`);
  }
  const base = all.length ? all : trades;

  report("Baseline", base, () => true);
  report("Notional max $150k", base, (t) => t.notional <= 150_000);
  report("ORB max 0.50%", base, (t) => t.orbExt <= 0.5);
  report("ORB max 0.75%", base, (t) => t.orbExt <= 0.75);
  report("BOTH: $150k + ORB 0.50%", base, (t) => t.notional <= 150_000 && t.orbExt <= 0.5);
  report("BOTH: $150k + ORB 0.75%", base, (t) => t.notional <= 150_000 && t.orbExt <= 0.75);
  report("Notional max $175k + ORB 0.75%", base, (t) => t.notional <= 175_000 && t.orbExt <= 0.75);

  console.log("\n--- Filter hits ---");
  for (const h of [3, 4, 5]) {
    const k = base.filter((t) => t.filterHits === h);
    if (k.length === 0) continue;
    const w = k.filter((t) => t.win).length;
    console.log(`  ${h}/5: n=${k.length} WR=${((100 * w) / k.length).toFixed(1)}%`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
