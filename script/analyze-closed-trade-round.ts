/**
 * One-off analytics: CLOSED backtest_positions joined to option_trades (live alerts via alert_id).
 * Run: npx tsx script/analyze-closed-trade-round.ts
 * Env: DATABASE_URL (optional SESSION_DATE_ET=YYYY-MM-DD to slice one ET day).
 */
import "dotenv/config";
import { eq, and, isNotNull } from "drizzle-orm";
import { db } from "../server/db";
import * as schema from "@shared/schema";

const { backtestPositions, optionTrades } = schema;

type Row = {
  pnlPct: number;
  rankScore: number | null;
  rankLabel: string | null;
  filterHits: number | null;
  gamma: number;
  volume: number;
  openInterest: number;
  premium: number;
  notional: number;
  orbExtPct: number;
  minutesSinceOpenEt: number;
  optionTypeNorm: "CALL" | "PUT";
  symbol: string;
};

function median(nums: number[]): number {
  if (nums.length === 0) return NaN;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function avg(nums: number[]): number {
  if (nums.length === 0) return NaN;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

function breakoutExtensionPct(opts: {
  optionType: string;
  stockPrice: number;
  openingHigh: number;
  openingLow: number;
}): number {
  const isCall = String(opts.optionType ?? "").toUpperCase().startsWith("C");
  const spot = opts.stockPrice;
  const h = opts.openingHigh;
  const l = opts.openingLow;
  if (!Number.isFinite(spot) || spot <= 0) return NaN;
  if (isCall && Number.isFinite(h) && h > 0) return Math.max(0, (spot - h) / h) * 100;
  if (!isCall && Number.isFinite(l) && l > 0) return Math.max(0, (l - spot) / l) * 100;
  return NaN;
}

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

async function main() {
  const sessionEt = process.env.SESSION_DATE_ET?.trim();

  const rows = await db
    .select({
      bp: backtestPositions,
      ot: optionTrades,
    })
    .from(backtestPositions)
    .innerJoin(optionTrades, eq(backtestPositions.alertId, optionTrades.id))
    .where(
      and(
        eq(backtestPositions.status, "CLOSED"),
        isNotNull(backtestPositions.pnlPct),
        eq(optionTrades.archived, false),
        ...(sessionEt ? [eq(backtestPositions.tradeDate, sessionEt)] : []),
      ),
    );

  const enriched: Row[] = [];
  for (const { bp, ot } of rows) {
    const pnl = parseFloat(String(bp.pnlPct));
    if (!Number.isFinite(pnl)) continue;
    const g = parseFloat(String(ot.gamma));
    const prem = parseFloat(String(ot.premium));
    const vol = Number(ot.volume ?? 0);
    const oi = Number(ot.openInterest ?? 0);
    const sp = parseFloat(String(ot.stockPrice ?? 0));
    const oh = parseFloat(String(ot.openingHigh ?? 0));
    const ol = parseFloat(String(ot.openingLow ?? 0));
    const fh = ot.filterHits != null ? Number(ot.filterHits) : null;
    const rs = ot.rankScore != null ? Number(ot.rankScore) : null;
    const ext = breakoutExtensionPct({
      optionType: String(ot.optionType ?? "CALL"),
      stockPrice: sp,
      openingHigh: oh,
      openingLow: ol,
    });
    const tsMs = ot.timestamp ? new Date(ot.timestamp as Date).getTime() : bp.entryTime
      ? new Date(bp.entryTime as Date).getTime()
      : NaN;

    enriched.push({
      pnlPct: pnl,
      rankScore: Number.isFinite(rs as number) ? rs : null,
      rankLabel: ot.rankLabel ? String(ot.rankLabel) : null,
      filterHits: Number.isFinite(fh as number) ? fh : null,
      gamma: Number.isFinite(g) ? g : NaN,
      volume: vol,
      openInterest: oi,
      premium: Number.isFinite(prem) ? prem : NaN,
      notional: Number.isFinite(prem) && vol ? vol * prem * 100 : NaN,
      orbExtPct: Number.isFinite(ext) ? ext : NaN,
      minutesSinceOpenEt: Number.isFinite(tsMs) ? minutesSinceOpenEt(tsMs) : NaN,
      optionTypeNorm: String(ot.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL",
      symbol: String(ot.symbol ?? "").toUpperCase(),
    });
  }

  const n = enriched.length;
  console.log(JSON.stringify({
    slice: sessionEt ?? "ALL_CLOSED_ALERT_LINKED",
    rowCountJoined: rows.length,
    analyzedAfterParse: n,
    note: archivedNote(),
  }));

  if (n === 0) {
    console.error("FAIL: zero closed trades (check DATABASE_URL / SESSION_DATE_ET).");
    process.exit(2);
    return;
  }

  const win = enriched.filter((r) => r.pnlPct > 0);
  const lose = enriched.filter((r) => r.pnlPct < 0);
  const flat = enriched.filter((r) => r.pnlPct === 0);

  function statsBlock(xs: Row[], label: string) {
    const num = (f: (r: Row) => number) =>
      xs.map(f).filter((x) => Number.isFinite(x)) as number[];
    const withRank = xs.filter((r) => r.rankScore != null);
    const withGamma = xs.filter((r) => Number.isFinite(r.gamma));
    const withOrb = xs.filter((r) => Number.isFinite(r.orbExtPct));
    const withTod = xs.filter((r) => Number.isFinite(r.minutesSinceOpenEt));
    const withNotional = xs.filter((r) => Number.isFinite(r.notional));

    const calls = xs.filter((r) => r.optionTypeNorm === "CALL");
    const puts = xs.filter((r) => r.optionTypeNorm === "PUT");
    const ap = xs.filter((r) => r.rankLabel === "A+");
    const aOnly = xs.filter((r) => r.rankLabel === "A");

    function winRate(side: Row[]) {
      if (side.length === 0) return NaN;
      return (side.filter((r) => r.pnlPct > 0).length / side.length) * 100;
    }

    return {
      label,
      n: xs.length,
      avg_pnl_pct: avg(num((r) => r.pnlPct)),
      median_pnl_pct: median(num((r) => r.pnlPct)),
      win_rate_pct_within_slice:
        xs.length === 0 ? NaN : (xs.filter((r) => r.pnlPct > 0).length / xs.length) * 100,
      avg_rank_score:
        withRank.length === 0 ? NaN : avg(withRank.map((r) => r.rankScore!)),
      avg_gamma: withGamma.length === 0 ? NaN : avg(withGamma.map((r) => r.gamma)),
      avg_volume: avg(num((r) => r.volume)),
      avg_oi: avg(num((r) => r.openInterest)),
      avg_notional: withNotional.length === 0 ? NaN : avg(withNotional.map((r) => r.notional)),
      avg_premium: avg(num((r) => r.premium)),
      avg_orb_ext_pct: withOrb.length === 0 ? NaN : avg(withOrb.map((r) => r.orbExtPct)),
      avg_minutes_since_open_et: withTod.length === 0 ? NaN : avg(withTod.map((r) => r.minutesSinceOpenEt)),
      call_count: calls.length,
      put_count: puts.length,
      call_win_rate_pct: winRate(calls),
      put_win_rate_pct: winRate(puts),
      a_plus_count: ap.length,
      a_only_count: aOnly.length,
      a_plus_avg_pnl: ap.length ? avg(ap.map((r) => r.pnlPct)) : NaN,
      a_only_avg_pnl: aOnly.length ? avg(aOnly.map((r) => r.pnlPct)) : NaN,
      hits5_count: xs.filter((r) => r.filterHits === 5).length,
      hits5_avg_pnl: xs.filter((r) => r.filterHits === 5).length
        ? avg(xs.filter((r) => r.filterHits === 5).map((r) => r.pnlPct))
        : NaN,
      hits_lt5_avg_pnl: xs.filter((r) => r.filterHits != null && r.filterHits < 5).length
        ? avg(xs.filter((r) => r.filterHits != null && r.filterHits < 5).map((r) => r.pnlPct))
        : NaN,
    };
  }

  function symbolMeans(xs: Row[], top: boolean) {
    const m = new Map<string, number[]>();
    for (const r of xs) {
      if (!r.symbol) continue;
      const arr = m.get(r.symbol) ?? [];
      arr.push(r.pnlPct);
      m.set(r.symbol, arr);
    }
    const rows = [...m.entries()]
      .map(([sym, p]) => ({
        symbol: sym,
        n: p.length,
        mean_pnl: avg(p),
      }))
      .filter((x) => x.n >= 1);

    rows.sort((a, b) => (top ? b.mean_pnl - a.mean_pnl : a.mean_pnl - b.mean_pnl));

    const strong = rows.filter((r) => r.n >= 2);
    const list = strong.length >= 6 ? [...strong.slice(0, 8)] : [...rows.slice(0, 10)];
    return list;
  }

  const out = {
    overall: {
      total_closed: n,
      winners: win.length,
      losers: lose.length,
      flats: flat.length,
      win_rate_pct: (win.length / n) * 100,
      global_median_pnl: median(enriched.map((r) => r.pnlPct)),
    },
    winners: statsBlock(win, "winner_pnl_gt_0"),
    losers: statsBlock(lose, "loser_pnl_lt_0"),
    flats: statsBlock(flat, "flat_pnl_eq_0"),
    symbols_top_winners_side: symbolMeans(win, true),
    symbols_worst_losers_side: symbolMeans(lose, false),
    symbol_aggregate_all: symbolMeans(enriched, true).slice(0, 15),
  };

  console.log(JSON.stringify(out, null, 2));

  // Delta winner vs loser (honest contrasts; NaN omitted in JSON stringify by fix below)
  const W = win.length;
  const L = lose.length;
  const contrast = {
    sample_winners_W: W,
    sample_losers_L: L,
    caveat_small_sample: n < 20,
    caveat_single_symbol_clusters: !(new Set(enriched.map((r) => r.symbol)).size >= 4),
    winner_minus_loser: {
      avg_pnl_pct: avg(win.map((r) => r.pnlPct)) - avg(lose.map((r) => r.pnlPct)),
      avg_rank_meaningful_only:
        W && L &&
        win.some((r) => r.rankScore != null) &&
        lose.some((r) => r.rankScore != null)
          ? avg(win.filter((r) => r.rankScore != null).map((r) => r.rankScore!)) -
            avg(lose.filter((r) => r.rankScore != null).map((r) => r.rankScore!))
          : null,
      avg_gamma_when_present:
        W && L &&
        win.some((r) => Number.isFinite(r.gamma)) &&
        lose.some((r) => Number.isFinite(r.gamma))
          ? avg(win.filter((r) => Number.isFinite(r.gamma)).map((r) => r.gamma)) -
            avg(lose.filter((r) => Number.isFinite(r.gamma)).map((r) => r.gamma))
          : null,
      avg_notional_when_present:
        W && L &&
        win.some((r) => Number.isFinite(r.notional)) &&
        lose.some((r) => Number.isFinite(r.notional))
          ? avg(win.filter((r) => Number.isFinite(r.notional)).map((r) => r.notional)) -
            avg(lose.filter((r) => Number.isFinite(r.notional)).map((r) => r.notional))
          : null,
      avg_orb_ext_when_present:
        W && L &&
        win.some((r) => Number.isFinite(r.orbExtPct)) &&
        lose.some((r) => Number.isFinite(r.orbExtPct))
          ? avg(win.filter((r) => Number.isFinite(r.orbExtPct)).map((r) => r.orbExtPct)) -
            avg(lose.filter((r) => Number.isFinite(r.orbExtPct)).map((r) => r.orbExtPct))
          : null,
      avg_time_et_min_when_present:
        W &&
        L &&
        win.some((r) => Number.isFinite(r.minutesSinceOpenEt)) &&
        lose.some((r) => Number.isFinite(r.minutesSinceOpenEt))
          ? avg(win.filter((r) => Number.isFinite(r.minutesSinceOpenEt)).map((r) => r.minutesSinceOpenEt)) -
            avg(lose.filter((r) => Number.isFinite(r.minutesSinceOpenEt)).map((r) => r.minutesSinceOpenEt))
          : null,
    },
  };
  console.log(JSON.stringify(contrast, null, 2));
}

function archivedNote() {
  return "option_trades.archived = false (visible live alert rows only)";
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(String(e));
    process.exit(1);
  });
