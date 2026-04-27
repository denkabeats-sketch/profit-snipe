import { asc, eq, sql } from "drizzle-orm";
import { db } from "../server/db";
import { backtestPositions, optionTrades } from "../shared/schema";

type Row = {
  id: number;
  timestamp: Date;
  pnlPct: number;
  symbol: string;
  optionType: string;
  gamma: number;
  premium: number;
  volume: number;
  openInterest: number;
  impliedVolatility: number;
  filterHits: number;
  rankScore: number;
};

type Vec = {
  rankScore: number;
  gamma: number;
  premium: number;
  volOi: number;
  filterHits: number;
  iv: number;
  callBias: number;
};

function n(v: unknown, d = 0): number {
  const x = Number(v);
  return Number.isFinite(x) ? x : d;
}

function vec(r: Row): Vec {
  const isCall = String(r.optionType ?? "").toUpperCase().startsWith("C");
  return {
    rankScore: n(r.rankScore),
    gamma: n(r.gamma),
    premium: n(r.premium),
    volOi: Math.min(20, n(r.volume) / Math.max(1, n(r.openInterest))),
    filterHits: n(r.filterHits),
    iv: n(r.impliedVolatility),
    callBias: isCall ? 1 : 0,
  };
}

function stats(rows: Vec[]): Record<string, { mean: number; std: number }> {
  const keys = Object.keys(rows[0] ?? {}) as Array<keyof Vec>;
  const out: Record<string, { mean: number; std: number }> = {};
  for (const k of keys) {
    const vals = rows.map((r) => n(r[k]));
    const mean = vals.reduce((s, x) => s + x, 0) / Math.max(1, vals.length);
    const variance = vals.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, vals.length - 1);
    out[k] = { mean, std: Math.max(0.001, Math.sqrt(Math.max(0, variance))) };
  }
  return out;
}

function dist(v: Vec, s: Record<string, { mean: number; std: number }>): number {
  let sum = 0;
  for (const k of Object.keys(v) as Array<keyof Vec>) {
    const z = (n(v[k]) - s[k].mean) / s[k].std;
    sum += z * z;
  }
  return Math.sqrt(sum / Math.max(1, Object.keys(v).length));
}

function similarity(v: Vec, sw: Record<string, { mean: number; std: number }>, sl: Record<string, { mean: number; std: number }>): number {
  const dw = dist(v, sw);
  const dl = dist(v, sl);
  return Math.max(0, Math.min(100, (dl / Math.max(0.0001, dl + dw)) * 100));
}

function summarize(label: string, rows: Array<Row & { ws?: number }>) {
  const total = rows.length;
  const wins = rows.filter((r) => r.pnlPct > 0);
  const losses = rows.filter((r) => r.pnlPct < 0);
  const winRate = total > 0 ? (wins.length / total) * 100 : 0;
  const grossWin = wins.reduce((s, r) => s + r.pnlPct, 0);
  const grossLoss = Math.abs(losses.reduce((s, r) => s + r.pnlPct, 0));
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0;
  const avgWin = wins.length ? grossWin / wins.length : 0;
  const avgLoss = losses.length ? losses.reduce((s, r) => s + r.pnlPct, 0) / losses.length : 0;
  const expectancy = total ? (grossWin + losses.reduce((s, r) => s + r.pnlPct, 0)) / total : 0;

  let equity = 0;
  let peak = 0;
  let mdd = 0;
  for (const r of rows) {
    equity += r.pnlPct;
    peak = Math.max(peak, equity);
    mdd = Math.min(mdd, equity - peak);
  }

  const byWeekday = new Map<number, number>();
  const byHourBlock = new Map<string, number>();
  for (const r of rows) {
    const d = new Date(r.timestamp);
    const wd = d.getUTCDay();
    byWeekday.set(wd, (byWeekday.get(wd) ?? 0) + r.pnlPct);
    const h = d.getUTCHours();
    const b = h < 15 ? "open" : h < 17 ? "morning" : h < 19 ? "midday" : "afternoon";
    byHourBlock.set(b, (byHourBlock.get(b) ?? 0) + r.pnlPct);
  }

  console.log(`\n=== ${label} ===`);
  console.log(`Total trades: ${total}`);
  console.log(`Win rate: ${winRate.toFixed(2)}%`);
  console.log(`Profit factor: ${Number.isFinite(profitFactor) ? profitFactor.toFixed(2) : "inf"}`);
  console.log(`Avg winner (%): ${avgWin.toFixed(2)}`);
  console.log(`Avg loser (%): ${avgLoss.toFixed(2)}`);
  console.log(`Max drawdown (% cumulative): ${mdd.toFixed(2)}`);
  console.log(`Expectancy (%/trade): ${expectancy.toFixed(2)}`);
  console.log(`P/L by weekday: ${JSON.stringify(Object.fromEntries(byWeekday.entries()))}`);
  console.log(`P/L by time block: ${JSON.stringify(Object.fromEntries(byHourBlock.entries()))}`);
}

async function run() {
  const rowsRaw = await db
    .select({
      id: optionTrades.id,
      timestamp: optionTrades.timestamp,
      pnlPct: backtestPositions.pnlPct,
      symbol: optionTrades.symbol,
      optionType: optionTrades.optionType,
      gamma: optionTrades.gamma,
      premium: optionTrades.premium,
      volume: optionTrades.volume,
      openInterest: optionTrades.openInterest,
      impliedVolatility: optionTrades.impliedVolatility,
      filterHits: optionTrades.filterHits,
      rankScore: optionTrades.rankScore,
    })
    .from(backtestPositions)
    .innerJoin(optionTrades, eq(backtestPositions.alertId, optionTrades.id))
    .where(sql`${backtestPositions.status} = 'CLOSED' and ${backtestPositions.pnlPct} is not null`)
    .orderBy(asc(optionTrades.timestamp));

  const rows: Row[] = rowsRaw.map((r) => ({
    id: Number(r.id),
    timestamp: r.timestamp ? new Date(r.timestamp) : new Date(),
    pnlPct: n(r.pnlPct),
    symbol: String(r.symbol),
    optionType: String(r.optionType),
    gamma: n(r.gamma),
    premium: n(r.premium),
    volume: n(r.volume),
    openInterest: n(r.openInterest),
    impliedVolatility: n(r.impliedVolatility),
    filterHits: n(r.filterHits),
    rankScore: n(r.rankScore),
  }));

  if (rows.length < 120) {
    console.log(`Not enough closed samples (${rows.length}) for robust winner-profile validation.`);
    process.exit(0);
  }

  const split = Math.floor(rows.length * 0.7);
  const train = rows.slice(0, split);
  const test = rows.slice(split);
  const winners = train.filter((r) => r.pnlPct > 0).map(vec);
  const losers = train.filter((r) => r.pnlPct < 0).map(vec);
  if (winners.length < 50 || losers.length < 50) {
    console.log(`Insufficient winner/loser split in training set (w=${winners.length}, l=${losers.length}).`);
    process.exit(0);
  }
  const sw = stats(winners);
  const sl = stats(losers);
  const threshold = Number(process.env.WINNER_PROFILE_THRESHOLD ?? 62);

  const baseline = test;
  const optimized = test
    .map((r) => ({ ...r, ws: similarity(vec(r), sw, sl) }))
    .filter((r) => n(r.ws) >= threshold);

  summarize("Baseline (out-of-sample)", baseline);
  summarize(`Optimized Winner Profile (threshold=${threshold})`, optimized);
  console.log(`\nAlerts skipped: ${baseline.length - optimized.length}`);
  const skippedLosers = baseline.filter((r) => r.pnlPct < 0).length - optimized.filter((r) => r.pnlPct < 0).length;
  console.log(`False positive reduction (losers skipped): ${Math.max(0, skippedLosers)}`);
}

run().catch((e) => {
  console.error("winner-profile-backtest failed:", e);
  process.exit(1);
});

