/** Sweep filter combos on all closed alert-linked positions (incl. archived). */
import "dotenv/config";
import { eq, and, isNotNull } from "drizzle-orm";
import { db } from "../server/db";
import * as schema from "@shared/schema";
import { computeOrbExtensionPct, passesLiveQualityEmitGate } from "../shared/scanner-filters";

const rows = await db
  .select({ bp: schema.backtestPositions, ot: schema.optionTrades })
  .from(schema.backtestPositions)
  .innerJoin(schema.optionTrades, eq(schema.backtestPositions.alertId, schema.optionTrades.id))
  .where(and(eq(schema.backtestPositions.status, "CLOSED"), isNotNull(schema.backtestPositions.pnlPct)));

type R = {
  win: boolean;
  pnl: number;
  notional: number;
  fh: number;
  rank: number | null;
  orb: number;
  isCall: boolean;
  prem: number;
  sym: string;
  volOi: number;
};

const enriched: R[] = rows.map(({ bp, ot }) => {
  const pnl = parseFloat(String(bp.pnlPct));
  const vol = Number(ot.volume ?? 0);
  const oi = Math.max(1, Number(ot.openInterest ?? 0));
  const prem = parseFloat(String(ot.premium ?? "0"));
  const sp = parseFloat(String(ot.stockPrice ?? "0"));
  const oh = parseFloat(String(ot.openingHigh ?? "0"));
  const ol = parseFloat(String(ot.openingLow ?? "0"));
  const isCall = String(ot.optionType ?? "").toUpperCase().startsWith("C");
  return {
    win: pnl > 0,
    pnl,
    notional: vol * prem * 100,
    fh: Number(ot.filterHits ?? 0),
    rank: ot.rankScore != null ? Number(ot.rankScore) : null,
    orb: computeOrbExtensionPct({
      optionType: String(ot.optionType ?? "CALL"),
      stockPrice: sp,
      openingHigh: oh,
      openingLow: ol,
    }),
    isCall,
    prem,
    sym: String(ot.symbol ?? ""),
    volOi: vol / oi,
  };
});

function wr(name: string, fn: (r: R) => boolean) {
  const k = enriched.filter(fn);
  const w = k.filter((r) => r.win).length;
  const l = k.length - w;
  const pct = k.length ? ((w / k.length) * 100).toFixed(1) : "NA";
  console.log(`${name}: n=${k.length} W=${w} L=${l} WR=${pct}%`);
}

console.log(`Total closed (incl archived): ${enriched.length}, baseline WR=${((enriched.filter((r) => r.win).length / enriched.length) * 100).toFixed(1)}%\n`);

wr("passesLiveQualityEmitGate (current)", (r) => {
  const ot = rows.find(({ bp }) => parseFloat(String(bp.pnlPct)) === (r.win ? Math.abs(r.pnl) : -Math.abs(r.pnl)));
  return false;
});

// Gate via shared function
const gateRows = rows.map(({ bp, ot }) => {
  const pnl = parseFloat(String(bp.pnlPct));
  const vol = Number(ot.volume ?? 0);
  const oi = Number(ot.openInterest ?? 0);
  const prem = parseFloat(String(ot.premium ?? "0"));
  const sp = parseFloat(String(ot.stockPrice ?? "0"));
  const oh = parseFloat(String(ot.openingHigh ?? "0"));
  const ol = parseFloat(String(ot.openingLow ?? "0"));
  const gate = passesLiveQualityEmitGate({
    optionType: String(ot.optionType ?? "CALL"),
    stockPrice: sp,
    openingHigh: oh,
    openingLow: ol,
    volume: vol,
    openInterest: oi,
    premium: prem,
    filterHits: Number(ot.filterHits ?? 0),
    rankScore: ot.rankScore != null ? Number(ot.rankScore) : null,
  });
  return { win: pnl > 0, ok: gate.ok };
});
{
  const k = gateRows.filter((r) => r.ok);
  const w = k.filter((r) => r.win).length;
  console.log(`passesLiveQualityEmitGate: n=${k.length} W=${w} L=${k.length - w} WR=${k.length ? ((w / k.length) * 100).toFixed(1) : "NA"}%\n`);
}

wr("5/5 only", (r) => r.fh >= 5);
wr("5/5 + notional 150-400k", (r) => r.fh >= 5 && r.notional >= 150_000 && r.notional <= 400_000);
wr("5/5 sweet + orb>=0.45", (r) => r.fh >= 5 && r.notional >= 150_000 && r.notional <= 400_000 && r.orb >= 0.45);
wr("5/5 sweet + orb>=0.48", (r) => r.fh >= 5 && r.notional >= 150_000 && r.notional <= 400_000 && r.orb >= 0.48);
wr("5/5 sweet orb>=0.45 prem<=2.5", (r) =>
  r.fh >= 5 && r.notional >= 150_000 && r.notional <= 400_000 && r.orb >= 0.45 && r.prem <= 2.5);
wr("5/5 sweet orb>=0.45 rank<=75", (r) =>
  r.fh >= 5 && r.notional >= 150_000 && r.notional <= 400_000 && r.orb >= 0.45 && (r.rank == null || r.rank <= 75));
wr("5/5 sweet orb>=0.45 rank<=68", (r) =>
  r.fh >= 5 && r.notional >= 150_000 && r.notional <= 400_000 && r.orb >= 0.45 && (r.rank == null || r.rank <= 68));
wr("5/5 sweet orb>=0.45 rank<=60", (r) =>
  r.fh >= 5 && r.notional >= 150_000 && r.notional <= 400_000 && r.orb >= 0.45 && (r.rank == null || r.rank <= 60));
wr("5/5 150-400k orb>=0.45 put-only", (r) =>
  r.fh >= 5 && r.notional >= 150_000 && r.notional <= 400_000 && r.orb >= 0.45 && !r.isCall);
wr("5/5 150-400k orb>=0.45 call orb>=0.48", (r) =>
  r.fh >= 5 && r.notional >= 150_000 && r.notional <= 400_000 && (!r.isCall || r.orb >= 0.48));
wr("4/5+ 150-400k orb>=0.48 rank<=68", (r) =>
  r.fh >= 4 && r.notional >= 150_000 && r.notional <= 400_000 && r.orb >= 0.48 && (r.rank == null || r.rank <= 68));
wr("notional<=650k orb>=0.42 put or call orb>=0.48", (r) =>
  r.notional >= 150_000 && r.notional <= 650_000 && (!r.isCall || r.orb >= 0.48) && r.orb >= 0.42);

process.exit(0);
