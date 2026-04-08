/** Symbols shown in Backtest → 3-Month tracker matrix (single source). */
export const TRACKER_MATRIX_SYMBOLS = [
  "AAPL", "MSFT", "AMZN", "NVDA", "META", "GOOGL",
  "ORCL", "CRM", "ADBE", "NOW", "NET", "SNOW",
  "MU", "QCOM", "TXN", "AMD", "AVGO",
  "COST", "NKE",
  "HON", "JNJ", "UNH",
  "SPY", "QQQ",
  "TSLA", "PLTR", "RCL", "COIN", "UBER", "APP", "ABNB",
  "NFLX",
  "CRWD",
  "ARM", "PYPL",
] as const;

export type TrackerMatrixSymbol = (typeof TRACKER_MATRIX_SYMBOLS)[number];
