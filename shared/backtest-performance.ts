/**
 * Shared P&L classification and rollups — matches `buildResult` in server/historical-backtest.ts.
 * Used by CLI validation, API tracker matrix, and Backtest UI.
 */

export const BACKTEST_LOSS_THRESHOLD_PCT = -5;

export type BacktestPnlRowInput = {
  pnlPct: number;
  entryPrice?: number;
  tradeDate?: string;
  /** Historical multi-symbol jobs use `date` instead of tradeDate */
  date?: string;
};

export type BacktestPerformanceSummary = {
  totalTrades: number;
  wins: number;
  losses: number;
  flats: number;
  winRate: number;
  lossRate: number;
  profitFactor: number;
  avgWinPct: number;
  avgLossPct: number;
  /** Peak-to-trough drop on cumulative dollar P&L (1 contract per trade), chronological by trade date. */
  maxDrawdownDollar: number;
};

export function classifyBacktestPnlBucket(pnlPct: number): "win" | "loss" | "flat" {
  if (pnlPct > 0) return "win";
  if (pnlPct < BACKTEST_LOSS_THRESHOLD_PCT) return "loss";
  return "flat";
}

/**
 * Dollar P&L for one long option contract: premium is per-share, contracts × 100.
 */
export function backtestTradeDollarPnl(row: BacktestPnlRowInput): number {
  const entry = row.entryPrice;
  if (!Number.isFinite(entry) || !entry || entry <= 0) return 0;
  return (row.pnlPct / 100) * entry * 100;
}

export function summarizeBacktestPnlRows(rows: BacktestPnlRowInput[]): BacktestPerformanceSummary {
  const valid = rows.filter((r) => Number.isFinite(r.pnlPct));
  const winTrades = valid.filter((r) => r.pnlPct > 0);
  const lossTrades = valid.filter((r) => r.pnlPct < BACKTEST_LOSS_THRESHOLD_PCT);
  const wins = winTrades.length;
  const losses = lossTrades.length;
  const flats = valid.length - wins - losses;
  const decisive = wins + losses;
  const winRate = decisive > 0 ? (wins / decisive) * 100 : 0;
  const lossRate = decisive > 0 ? (losses / decisive) * 100 : 0;
  const grossGainsPct = winTrades.reduce((s, r) => s + r.pnlPct, 0);
  const grossLossesPctAbs = Math.abs(lossTrades.reduce((s, r) => s + r.pnlPct, 0));
  const profitFactor =
    grossLossesPctAbs > 0 ? grossGainsPct / grossLossesPctAbs : wins > 0 ? 99 : 0;
  const avgWinPct = wins > 0 ? grossGainsPct / wins : 0;
  const avgLossPct = losses > 0 ? lossTrades.reduce((s, r) => s + r.pnlPct, 0) / losses : 0;

  const dated = valid.map((r, i) => ({
    ymd: String(r.tradeDate ?? r.date ?? ""),
    i,
    dollar: backtestTradeDollarPnl(r),
  }));
  dated.sort((a, b) => {
    const c = a.ymd.localeCompare(b.ymd);
    if (c !== 0) return c;
    return a.i - b.i;
  });
  let cum = 0;
  let peak = 0;
  let maxDrawdownDollar = 0;
  for (const d of dated) {
    cum += d.dollar;
    peak = Math.max(peak, cum);
    maxDrawdownDollar = Math.max(maxDrawdownDollar, peak - cum);
  }

  return {
    totalTrades: valid.length,
    wins,
    losses,
    flats,
    winRate,
    lossRate,
    profitFactor,
    avgWinPct,
    avgLossPct,
    maxDrawdownDollar,
  };
}
