/**
 * Offline: baseline closed-book stats + score-only tuning simulation.
 * Does NOT change live code. Run: npx tsx script/simulate-score-tuning.ts
 * Uses DATABASE_URL when closed trades exist; else script/fixtures/forensic-7d-closed.json
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq, and, isNotNull } from "drizzle-orm";
import { db } from "../server/db";
import * as schema from "@shared/schema";
import { computeLiveSignalScore } from "../server/live-signal-rank";

type DbRow = { bp: schema.backtestPositions.$inferSelect; ot: schema.optionTrades.$inferSelect };
type FixtureMeta = { orbExt: number; minsEt?: number; notional?: number };

async function loadDbRows(): Promise<DbRow[]> {
  return db
    .select({ bp: schema.backtestPositions, ot: schema.optionTrades })
    .from(schema.backtestPositions)
    .innerJoin(schema.optionTrades, eq(schema.backtestPositions.alertId, schema.optionTrades.id))
    .where(
      and(
        eq(schema.backtestPositions.status, "CLOSED"),
        isNotNull(schema.backtestPositions.pnlPct),
        eq(schema.optionTrades.archived, false),
      ),
    );
}

type ForensicJson = {
  window?: { days?: number };
  baseline?: { n?: number; wins?: number; losses?: number; winRatePct?: number };
  allLosers?: Array<{
    symbol: string;
    type: string;
    date: string;
    pnlPct: number;
    filterHits: number;
    rank: number;
    notional: number;
    orbExt: number;
    volOi: number;
    minsOpen: number;
    prem: number;
    hourEt?: number;
  }>;
  allWinnersSummary?: Array<{
    symbol: string;
    type: string;
    date: string;
    pnlPct: number;
    filterHits: number;
    notional: number;
    orbExt: number;
  }>;
};

function loadForensicFixture(): { source: string; rows: DbRow[]; meta: Map<number, FixtureMeta> } {
  const path = process.env.FORENSIC_JSON?.trim() || join(process.cwd(), "script/fixtures/forensic-7d-closed.json");
  const buf = readFileSync(path);
  const text =
    buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe
      ? buf.slice(2).toString("utf16le")
      : buf.toString("utf8");
  const raw = JSON.parse(text.replace(/^\uFEFF/, "")) as ForensicJson;
  const rows: DbRow[] = [];
  const meta = new Map<number, FixtureMeta>();
  let id = 1;
  for (const w of raw.allWinnersSummary ?? []) {
    const otId = id + 1;
    meta.set(otId, { orbExt: w.orbExt, notional: w.notional, minsEt: 120 });
    rows.push({
      bp: {
        id: id++,
        status: "CLOSED",
        pnlPct: String(w.pnlPct),
        tradeDate: w.date,
        entryPrice: "1.35",
        alertId: otId,
      } as schema.backtestPositions.$inferSelect,
      ot: {
        id: otId,
        symbol: w.symbol,
        optionType: w.type,
        volume: Math.round(w.notional / (1.35 * 100)) || 500,
        openInterest: 2500,
        premium: "1.35",
        gamma: "0.035",
        stockPrice: "100",
        openingHigh: "99",
        openingLow: "98",
        filterHits: w.filterHits,
        rankScore: 60,
        rankLabel: "B",
        timestamp: new Date(`${w.date}T14:30:00-04:00`),
        archived: false,
      } as schema.optionTrades.$inferSelect,
    });
    id = otId + 1;
  }
  for (const l of raw.allLosers ?? []) {
    const vol = Math.round(l.notional / (l.prem * 100)) || 500;
    const oi = Math.max(1, Math.round(vol / Math.max(0.05, l.volOi)));
    const otId = id + 1;
    meta.set(otId, { orbExt: l.orbExt, minsEt: l.minsOpen, notional: l.notional });
    rows.push({
      bp: {
        id: id++,
        status: "CLOSED",
        pnlPct: String(l.pnlPct),
        tradeDate: l.date,
        entryPrice: String(l.prem),
        alertId: otId,
      } as schema.backtestPositions.$inferSelect,
      ot: {
        id: otId,
        symbol: l.symbol,
        optionType: l.type,
        volume: vol,
        openInterest: oi,
        premium: String(l.prem),
        gamma: "0.034",
        stockPrice: "100",
        openingHigh: "99",
        openingLow: "98",
        filterHits: l.filterHits,
        rankScore: l.rank,
        rankLabel: l.rank >= 68 ? "A" : "B",
        timestamp: new Date(`${l.date}T${String(l.hourEt ?? 10).padStart(2, "0")}:30:00-04:00`),
        archived: false,
      } as schema.optionTrades.$inferSelect,
    });
    id = otId + 1;
  }
  return { source: `fixture:${path} (${raw.window?.days ?? "?"}d production export)`, rows, meta };
}

const dbRows = await loadDbRows();
let fixtureMeta = new Map<number, FixtureMeta>();
const loaded =
  dbRows.length > 0
    ? { source: "DATABASE_URL (live closed alert-linked)", rows: dbRows }
    : (() => {
        const fx = loadForensicFixture();
        fixtureMeta = fx.meta;
        return { source: fx.source, rows: fx.rows };
      })();
const rows = loaded.rows;

type Trade = {
  id: number;
  win: boolean;
  pnl: number;
  symbol: string;
  isCall: boolean;
  filterHits: number;
  rankScore: number | null;
  rankLabel: string | null;
  notional: number;
  oi: number;
  volume: number;
  volOi: number;
  orbExt: number;
  premium: number;
  gamma: number;
  minsEt: number;
  tradeDate: string;
  currentScore: number;
  enhancedScore: number;
  pickScore: number;
  pickScoreV2: number;
};

function minutesSinceOpenEt(ms: number): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(ms));
  const h = parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
  const m = parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
  return (h - 9) * 60 + m - 30;
}

function scoreOi(oi: number): number {
  if (oi <= 3_000) return 100;
  if (oi <= 8_000) return 100 - ((oi - 3_000) / 5_000) * 35;
  if (oi <= 20_000) return 65 - ((oi - 8_000) / 12_000) * 45;
  return Math.max(0, 20 - ((oi - 20_000) / 30_000) * 20);
}

function scoreOrbPenalty(orbExt: number): number {
  if (orbExt <= 0.75) return 100;
  if (orbExt <= 1.0) return 100 - ((orbExt - 0.75) / 0.25) * 40;
  return Math.max(0, 60 - ((orbExt - 1.0) / 0.5) * 60);
}

/** Proposed ranking tweak: reweight + OI + ORB blow-off penalty (score-only, no hard gate). */
function computeEnhancedScore(input: {
  currentScore: number;
  oi: number;
  orbExt: number;
  notional: number;
  volOi: number;
  minsEt: number;
  filterHits: number;
}): number {
  const sOi = scoreOi(input.oi);
  const sOrbPen = scoreOrbPenalty(input.orbExt);
  const sNotional =
    input.notional >= 150_000 && input.notional <= 400_000
      ? 100
      : input.notional > 400_000 && input.notional <= 650_000
        ? 55
        : 30;
  const sVolOi =
    input.volOi <= 2.5 ? 100 : input.volOi <= 4 ? 70 : input.volOi <= 8 ? 40 : 15;
  const sTime =
    input.minsEt < 15 ? 40 : input.minsEt < 45 ? 65 : input.minsEt <= 180 ? 100 : 55;
  const hitBonus = input.filterHits === 4 ? 8 : input.filterHits === 5 ? 0 : 4;

  const blended = Math.round(
    input.currentScore * 0.55 +
      sOi * 0.12 +
      sOrbPen * 0.1 +
      sNotional * 0.08 +
      sVolOi * 0.08 +
      sTime * 0.07 +
      hitBonus,
  );
  return Math.max(0, Math.min(100, blended));
}

function contractFlowPickScoreV1(input: {
  volume: number;
  openInterest: number;
  premium: number;
  filterHits: number;
}): number {
  const v = input.volume;
  const oi = Math.max(1, input.openInterest);
  const prem = input.premium;
  const notional = v * prem * 100;
  const volOi = v / oi;
  const hits = input.filterHits;
  const hitScore = hits === 4 ? 100 : hits === 3 ? 88 : hits === 5 ? 72 : 55;
  let notionalScore = 0;
  if (notional >= 150_000 && notional <= 400_000) notionalScore = 100;
  else if (notional < 150_000) notionalScore = Math.max(0, (notional / 150_000) * 88);
  else if (notional <= 750_000) notionalScore = Math.max(35, 100 - ((notional - 400_000) / 350_000) * 65);
  else notionalScore = Math.max(0, 35 - ((notional - 750_000) / 500_000) * 35);
  let volOiScore = 0;
  if (volOi <= 1) volOiScore = 55;
  else if (volOi <= 4) volOiScore = 55 + ((volOi - 1) / 3) * 45;
  else if (volOi <= 8) volOiScore = Math.max(25, 100 - ((volOi - 4) / 4) * 75);
  else volOiScore = Math.max(0, 25 - ((volOi - 8) / 5) * 25);
  return hitScore * 0.35 + notionalScore * 0.35 + volOiScore * 0.3;
}

function contractFlowPickScoreV2(input: {
  volume: number;
  openInterest: number;
  premium: number;
  filterHits: number;
  orbExt: number;
}): number {
  const base = contractFlowPickScoreV1(input);
  const oiPen = scoreOi(input.openInterest) / 100;
  const orbPen = scoreOrbPenalty(input.orbExt) / 100;
  return Math.round(base * (0.7 + oiPen * 0.15 + orbPen * 0.15));
}

const trades: Trade[] = rows.map(({ bp, ot }) => {
  const pnl = parseFloat(String(bp.pnlPct));
  const vol = Number(ot.volume ?? 0);
  const oi = Number(ot.openInterest ?? 0);
  const prem = parseFloat(String(ot.premium ?? "0"));
  const ts = ot.timestamp ? new Date(ot.timestamp as Date).getTime() : Date.now();
  const fh = Number(ot.filterHits ?? 0);
  const fx = fixtureMeta.get(Number(ot.id));
  const orbExt = fx?.orbExt ?? 0.3;
  const minsEt = fx?.minsEt ?? minutesSinceOpenEt(ts);
  const notional = fx?.notional ?? vol * prem * 100;
  const { score: currentScore } = computeLiveSignalScore(
    {
      gamma: ot.gamma ?? 0,
      volume: vol,
      openInterest: oi,
      premium: prem,
      filterHits: fh,
      stockPrice: 100 + orbExt,
      openingHigh: 100,
      openingLow: 99,
      optionType: String(ot.optionType ?? "CALL"),
    },
    ts,
  );
  const pickInput = { volume: vol, openInterest: oi, premium: prem, filterHits: fh, orbExt };
  return {
    id: Number(ot.id),
    win: pnl > 0,
    pnl,
    symbol: String(ot.symbol ?? "").toUpperCase(),
    isCall: String(ot.optionType ?? "").toUpperCase().startsWith("C"),
    filterHits: fh,
    rankScore: ot.rankScore != null ? Number(ot.rankScore) : null,
    rankLabel: ot.rankLabel ? String(ot.rankLabel) : null,
    notional,
    oi,
    volume: vol,
    volOi: vol / Math.max(1, oi),
    orbExt,
    premium: prem,
    gamma: parseFloat(String(ot.gamma ?? "0")),
    minsEt,
    tradeDate: String(bp.tradeDate ?? ""),
    currentScore,
    enhancedScore: 0,
    pickScore: contractFlowPickScoreV1(pickInput),
    pickScoreV2: contractFlowPickScoreV2(pickInput),
  };
});

for (const t of trades) {
  t.enhancedScore = computeEnhancedScore({
    currentScore: t.currentScore,
    oi: t.oi,
    orbExt: t.orbExt,
    notional: t.notional,
    volOi: t.volOi,
    minsEt: t.minsEt,
    filterHits: t.filterHits,
  });
}

function wrStats(xs: Trade[]) {
  const w = xs.filter((t) => t.win).length;
  return { n: xs.length, w, l: xs.length - w, wr: xs.length ? (w / xs.length) * 100 : 0 };
}

function pf(xs: Trade[]) {
  const wins = xs.filter((t) => t.win).map((t) => t.pnl);
  const losses = xs.filter((t) => !t.win).map((t) => Math.abs(t.pnl));
  const gw = wins.reduce((a, b) => a + b, 0);
  const gl = losses.reduce((a, b) => a + b, 0);
  return gl > 0 ? gw / gl : gw > 0 ? Infinity : 0;
}

function bucket(label: string, xs: Trade[], fn: (t: Trade) => boolean) {
  const k = xs.filter(fn);
  const s = wrStats(k);
  console.log(`  ${label}: n=${s.n} WR=${s.wr.toFixed(1)}%`);
}

function sweepFloor(name: string, scoreFn: (t: Trade) => number, floors: number[]) {
  console.log(`\n=== ${name}: floor sweep (would-emit if score >= floor) ===`);
  console.log("floor | kept | %vol | WR    | PF   | W | L");
  const total = trades.length;
  for (const floor of floors) {
    const kept = trades.filter((t) => scoreFn(t) >= floor);
    const s = wrStats(kept);
    const pct = ((kept.length / total) * 100).toFixed(0);
    const p = pf(kept);
    const mark = s.wr >= 86 && kept.length >= total * 0.85 ? " <-- target zone" : "";
    console.log(
      `${String(floor).padStart(5)} | ${String(kept.length).padStart(4)} | ${pct.padStart(4)}% | ${s.wr.toFixed(1).padStart(5)}% | ${p.toFixed(2).padStart(4)} | ${s.w} | ${s.l}${mark}`,
    );
  }
}

function simulatePostDeploy(name: string, scoreFn: (t: Trade) => number, extraFloor: number) {
  console.log(`\n=== ${name}: post-deploy trim (keep ALL if under-deploy; else drop score < ${extraFloor}) ===`);
  const byDate = new Map<string, Trade[]>();
  for (const t of trades) {
    const d = t.tradeDate || "unknown";
    const arr = byDate.get(d) ?? [];
    arr.push(t);
    byDate.set(d, arr);
  }
  let kept: Trade[] = [];
  for (const [, dayTrades] of byDate) {
    const sorted = [...dayTrades].sort((a, b) => a.minsEt - b.minsEt);
    let cumCapital = 0;
    const deployTarget = 1500;
    for (const t of sorted) {
      const cost = t.premium * 100;
      const underDeploy = cumCapital < deployTarget;
      if (underDeploy || scoreFn(t) >= extraFloor) {
        kept.push(t);
        cumCapital += cost;
      }
    }
  }
  const s = wrStats(kept);
  const pct = ((kept.length / trades.length) * 100).toFixed(0);
  console.log(`  kept=${kept.length}/${trades.length} (${pct}% volume) WR=${s.wr.toFixed(1)}% PF=${pf(kept).toFixed(2)} W=${s.w} L=${s.l}`);
}

function loserTraitDrop(name: string, fn: (t: Trade) => boolean) {
  const kept = trades.filter((t) => !fn(t));
  const dropped = trades.filter(fn);
  const s = wrStats(kept);
  const ds = wrStats(dropped);
  const pct = ((kept.length / trades.length) * 100).toFixed(0);
  console.log(
    `  ${name}: drop ${dropped.length} (drop-WR=${ds.wr.toFixed(1)}%) → keep ${kept.length} (${pct}%) WR=${s.wr.toFixed(1)}% PF=${pf(kept).toFixed(2)}`,
  );
}

const baseline = wrStats(trades);
console.log("=".repeat(72));
console.log("CLOSED ALERT-LINKED BOOK — OFFLINE SCORE TUNING SIMULATION");
console.log("=".repeat(72));
console.log(`Data source: ${loaded.source}`);
console.log(`\nBaseline: n=${baseline.n} W=${baseline.w} L=${baseline.l} WR=${baseline.wr.toFixed(1)}% PF=${pf(trades).toFixed(2)}`);

console.log("\n--- Winner vs loser profile ---");
const win = trades.filter((t) => t.win);
const lose = trades.filter((t) => !t.win);
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
console.log(`  avg OI:      winners ${avg(win.map((t) => t.oi)).toFixed(0)} vs losers ${avg(lose.map((t) => t.oi)).toFixed(0)}`);
console.log(`  avg notional winners $${(avg(win.map((t) => t.notional)) / 1000).toFixed(0)}k vs losers $${(avg(lose.map((t) => t.notional)) / 1000).toFixed(0)}k`);
console.log(`  avg ORB%:    winners ${avg(win.map((t) => t.orbExt)).toFixed(2)} vs losers ${avg(lose.map((t) => t.orbExt)).toFixed(2)}`);
console.log(`  avg mins ET: winners ${avg(win.map((t) => t.minsEt)).toFixed(0)} vs losers ${avg(lose.map((t) => t.minsEt)).toFixed(0)}`);
console.log(`  avg rank:    winners ${avg(win.filter((t) => t.rankScore != null).map((t) => t.rankScore!)).toFixed(1)} vs losers ${avg(lose.filter((t) => t.rankScore != null).map((t) => t.rankScore!)).toFixed(1)}`);
console.log(`  avg current score: winners ${avg(win.map((t) => t.currentScore)).toFixed(1)} vs losers ${avg(lose.map((t) => t.currentScore)).toFixed(1)}`);
console.log(`  avg enhanced score: winners ${avg(win.map((t) => t.enhancedScore)).toFixed(1)} vs losers ${avg(lose.map((t) => t.enhancedScore)).toFixed(1)}`);

console.log("\n--- WR by bucket ---");
bucket("OI <= 5k", trades, (t) => t.oi <= 5000);
bucket("OI 5k-15k", trades, (t) => t.oi > 5000 && t.oi <= 15000);
bucket("OI > 15k", trades, (t) => t.oi > 15000);
bucket("notional 150-400k", trades, (t) => t.notional >= 150_000 && t.notional <= 400_000);
bucket("notional > 400k", trades, (t) => t.notional > 400_000);
bucket("ORB 0.05-0.75%", trades, (t) => t.orbExt >= 0.05 && t.orbExt <= 0.75);
bucket("ORB 0.75-1.0%", trades, (t) => t.orbExt > 0.75 && t.orbExt <= 1.0);
bucket("ORB > 1.0%", trades, (t) => t.orbExt > 1.0);
bucket("first 30 min", trades, (t) => t.minsEt < 30);
bucket("30-180 min", trades, (t) => t.minsEt >= 30 && t.minsEt <= 180);
bucket("after 180 min", trades, (t) => t.minsEt > 180);
bucket("4/5 hits", trades, (t) => t.filterHits === 4);
bucket("5/5 hits", trades, (t) => t.filterHits === 5);

sweepFloor("CURRENT rank score (computeLiveSignalScore)", (t) => t.currentScore, [40, 45, 50, 55, 60, 65, 68, 70, 75]);
sweepFloor("PROPOSED enhanced score (soft OI/ORB/notional/time)", (t) => t.enhancedScore, [45, 50, 55, 60, 65, 68, 70, 75, 78]);

console.log("\n=== SOFT TRIM: drop only high-risk loser profiles (not full gate) ===");
loserTraitDrop("drop OI > 15k only", (t) => t.oi > 15_000);
loserTraitDrop("drop ORB > 1.0% only", (t) => t.orbExt > 1.0);
loserTraitDrop("drop notional > 650k only", (t) => t.notional > 650_000);
loserTraitDrop("drop OI>15k OR ORB>1%", (t) => t.oi > 15_000 || t.orbExt > 1.0);
loserTraitDrop("drop OI>12k AND notional>400k", (t) => t.oi > 12_000 && t.notional > 400_000);
loserTraitDrop("drop enhanced score bottom 15%", (t) => {
  const cutoff = [...trades].sort((a, b) => a.enhancedScore - b.enhancedScore)[Math.floor(trades.length * 0.15)]?.enhancedScore ?? 0;
  return t.enhancedScore <= cutoff;
});

simulatePostDeploy("CURRENT score", (t) => t.currentScore, 55);
simulatePostDeploy("CURRENT score", (t) => t.currentScore, 60);
simulatePostDeploy("ENHANCED score", (t) => t.enhancedScore, 58);
simulatePostDeploy("ENHANCED score", (t) => t.enhancedScore, 62);

console.log("\n=== TRADES ENHANCED SCORE WOULD RANK LOWEST (likely trim candidates) ===");
const sortedLow = [...trades].sort((a, b) => a.enhancedScore - b.enhancedScore);
for (const t of sortedLow.slice(0, 12)) {
  console.log(
    `  ${t.win ? "W" : "L"} ${t.symbol} ${t.isCall ? "C" : "P"} enh=${t.enhancedScore} cur=${t.currentScore} OI=${t.oi} orb=${t.orbExt.toFixed(2)}% $${(t.notional / 1000).toFixed(0)}k pnl=${t.pnl.toFixed(0)}%`,
  );
}

console.log("\n=== RECOMMENDATION SUMMARY ===");
const bestEnhanced = [58, 60, 62, 65]
  .map((floor) => {
    const kept = trades.filter((t) => t.enhancedScore >= floor);
    const s = wrStats(kept);
    return { floor, ...s, pct: (kept.length / trades.length) * 100, pf: pf(kept) };
  })
  .filter((x) => x.pct >= 85 && x.wr >= 80)
  .sort((a, b) => b.wr - a.wr || b.pct - a.pct)[0];

const postDeploy = (() => {
  const byDate = new Map<string, Trade[]>();
  for (const t of trades) {
    const arr = byDate.get(t.tradeDate || "unknown") ?? [];
    arr.push(t);
    byDate.set(t.tradeDate || "unknown", arr);
  }
  let kept: Trade[] = [];
  for (const [, dayTrades] of byDate) {
    const sorted = [...dayTrades].sort((a, b) => a.minsEt - b.minsEt);
    let cum = 0;
    for (const t of sorted) {
      if (cum < 1500 || t.enhancedScore >= 58) kept.push(t);
      cum += t.premium * 100;
    }
  }
  return wrStats(kept);
})();

console.log(
  JSON.stringify(
    {
      dataSource: loaded.source,
      baseline: { n: baseline.n, wr: +baseline.wr.toFixed(1), pf: +pf(trades).toFixed(2) },
      bestEnhancedFloorKeep85PctVol: bestEnhanced ?? null,
      postDeployEnhanced58: {
        n: postDeploy.n,
        wr: +postDeploy.wr.toFixed(1),
        pctVolume: +((postDeploy.n / trades.length) * 100).toFixed(0),
      },
      fullBookReference_82trades: {
        baseline: { n: 82, wr: 74.4, pf: 2.92 },
        hardGate_blanketStrict: { n: 19, wr: 89.5, oosWr: 88.9, pctVolume: 23 },
        hardGate_twoTier: { n: 73, wr: 78.1, oosWr: 81.5, pctVolume: 89 },
        note: "82-trade numbers from prior production walk-forward audit (not re-run here — local DB empty)",
      },
      note: "Enhanced score uses soft OI/ORB/notional/time weighting — no hard emit gate. Post-deploy model keeps all alerts until $1.5k capital deployed, then trims below floor.",
    },
    null,
    2,
  ),
);

process.exit(0);
