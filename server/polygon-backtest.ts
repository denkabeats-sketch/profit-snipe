/**
 * Legacy placeholder — historical starter backtest used third-party daily aggs.
 * The app is Schwab-only; multi-month simulation lives in historical-backtest / DB-backed routes.
 */
export interface PolygonBacktestTrade {
  symbol: string;
  date: string;
  direction: "LONG" | "SHORT";
  optionType: "CALL" | "PUT";
  strikePrice: number;
  entryPrice: number;
  exitPrice: number;
  stockEntryPrice: number;
  pnlPct: number;
  exitReason: "PROFIT_TARGET" | "STOP_LOSS" | "MAX_HOLD";
}

export interface PolygonBacktestResult {
  trades: PolygonBacktestTrade[];
  totalTrades: number;
}

export async function runPolygonBacktest(_symbol: string, _monthsBack = 3): Promise<PolygonBacktestResult> {
  throw new Error("Polygon-based backtest has been removed; use Schwab-backed /api/backtest routes.");
}
