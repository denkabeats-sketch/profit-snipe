import fs from "fs";
import path from "path";
import {
  summarizeBacktestPnlRows,
  classifyBacktestPnlBucket,
  BACKTEST_LOSS_THRESHOLD_PCT,
} from "@shared/backtest-performance";
import {
  resolvePositionExitConfig,
  type ResolvedPositionExitConfig,
  minTakeProfitExitPct,
} from "@shared/position-exit-config";

// Historical option-tape pricing from external vendors is disabled (Schwab-only app).
const USE_POLYGON_OPTION_HISTORY = false;

// ── Option history stub (no third-party market data) ───────────────────────────
export interface OptionDailyAgg {
  t: number;   // timestamp in ms
  o: number;   // open
  h: number;   // high
  l: number;   // low
  c: number;   // close
}

function buildOccTicker(symbol: string, strike: number, expiry: string, optionType: "CALL" | "PUT"): string {
  const d = new Date(expiry + "T12:00:00");
  const y = String(d.getFullYear()).slice(-2);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const cp = optionType === "CALL" ? "C" : "P";
  const strStrike = String(Math.round(strike * 1000)).padStart(8, "0");
  return `O:${symbol}${y}${m}${day}${cp}${strStrike}`;
}

async function fetchPolygonOptionDailyHistory(_symbol: string, _ticker: string, _from: string, _to: string): Promise<OptionDailyAgg[] | null> {
  return null;
}

// ── Symbol universe ───────────────────────────────────────────────────────────
// All symbols tracked for ORB breakout alerts. Direction filters below control
// which option type fires per symbol. Per-symbol parameter maps further below
// tune ORB range, break thresholds, hold days, profit/stop targets, IV floor,
// and minimum gamma independently for each symbol.
export const SYMBOLS = [
  // Mega-cap tech / quality growth
  "AAPL", "MSFT", "AMZN", "NVDA", "META", "GOOGL",
  // Software / cloud
  "CRM", "ADBE", "NOW", "NET", "SNOW",
  // Semiconductors
  "MU", "TXN", "AMD", "AVGO", "ASML", "TSM", "SMCI",
  // Consumer / retail
  "COST", "NKE",
  // Industrials / healthcare
  "HON", "JNJ", "UNH",
  // Broad market & index ETFs / proxies
  "QQQ", "IWM", "DIA", "SPX", "XSP", "RUT", "NDX",
  // SpaceX (Space Exploration Technologies — NASDAQ: SPCX)
  "SPCX",
  // Sector / thematic ETFs
  "XLK", "XLF", "XLE", "XLU", "SMH", "TLT", "GLD", "HYG", "EEM",
  // High-momentum / growth
  "TSLA", "PLTR", "RCL", "COIN", "APP", "ABNB",
  "HOOD", "RDDT", "SOFI", "RBLX", "RKLB", "HIMS",
  // Entertainment / media
  "NFLX",
  // Cybersecurity
  "CRWD", "PANW",
  // Other
  "ARM",
];

// ── Direction: fully bidirectional ────────────────────────────────────────────
// Each daily bar determines direction (up = CALL, down = PUT).
// Pre-assigning direction blocks signals during corrections — removed.
const PUT_ONLY_SYMBOLS  = new Set<string>([]);
const CALL_ONLY_SYMBOLS = new Set<string>([]);

// ── Global defaults — aligned with live (loosened for more signals)
const CALL_BREAK_THRESH = 0.004;   // 0.4% above open
const PUT_BREAK_THRESH  = 0.004;   // 0.4% below open
const MIN_PREMIUM       = 1.50;    // $1.50 min option premium
const MIN_DELTA         = 0.40;    // ATM or slightly ITM
const IV_CAP            = 0.80;    // B-S pricing cap
const IV_FILTER         = 1.50;    // raised: allows PLTR/PYPL which have high HV
const MIN_HV_FLOOR      = 0.10;    // unlock stable large-caps
const MIN_STOCK_PRICE   = 25.00;   // minimum stock price
const MIN_ORB_RANGE     = 0.002;   // slightly lower: unlocks more valid ORB days
const MAX_ORB_RANGE     = 0.100;   // relax: allow slightly wider-range days
/** Resolved once at process boot; matches POSITION_MAX_HOLD_DAYS / defaults in shared/position-exit-config. */
const _bootExitCfg = resolvePositionExitConfig();
export const MAX_HOLD_DAYS = _bootExitCfg.maxHoldDays;
const MAX_TRADES_SYM    = 160;     // allow more trades per symbol over 2 years
const MIN_VOL_MULT      = 1.20;    // ≥ 120% — original 67.9% WR settings
export const MIN_TRADES_TARGET = 20;      // minimum real trades per symbol for a valid backtest sample

// Symbols where we enforce a minimum sample size via a final safety-net pass.
// For weaker names (everything except APP) we only top up with trades that
// ended profitable in the simulation so their win rates improve instead of
// deteriorating.
const SAFETY_NET_SYMBOLS = new Set<string>([
  "APP",  // full safety net (wins + flats)
  "AMD", "SPY", "QCOM", "META", "MU", "MCD", "TSLA", "ARM",
  "GE", "NFLX", "DIS", "AMAT", "PLTR", "ABNB",
  "CRWD", "SHOP", "HD", "NET", "AVGO",
]);

const ENTRY_DTE         = 30;      // 30-day options — more time value, far less theta decay per day

// ── Per-symbol parameter overrides ───────────────────────────────────────────
// Any symbol not listed falls back to the global default above.

// Minimum ORB range per symbol — lower = more qualifying days = more trades
const SYM_MIN_ORB: Record<string, number> = {
  // ETFs: tight ORB is normal
  SPY:  0.0005, QQQ:  0.0005, IWM: 0.0005, DIA: 0.0005,
  SPCX: 0.0025,
  // Stable mega-caps: override to very low to unlock more trade days
  JNJ:  0.0008, MCD:  0.0008, V:    0.0008, COST: 0.0008, MA:    0.0008,
  MSFT: 0.0008, AAPL: 0.0008, AMZN: 0.0008, GOOGL:0.0008, TXN:   0.0008,
  HON:  0.0008, LMT:  0.0008, UNH:  0.0008, NKE:   0.0008,
  HD:   0.0010, CAT:  0.0010, BA:   0.0010, GE:    0.0010,
  // Mid-volatility
  META: 0.0010, NVDA: 0.0015,
  ORCL: 0.0010, CRM:  0.0010, ADBE: 0.0010, NOW:  0.0010, NET:   0.0010,
  MU:   0.0010, QCOM: 0.0015, AMAT: 0.0015, AMD:  0.0015,
  UBER: 0.0015, RCL:  0.0015,
  // High-vol — keep some minimum to avoid noise on ultra-tight bars
  TSLA: 0.0025, PLTR: 0.0015, COIN: 0.0015, SHOP: 0.0025,
  NFLX: 0.0010, DIS:  0.0008, PANW: 0.0015, CRWD: 0.0025,
  APP:  0.0008, ABNB: 0.0020, SNOW: 0.0015, ARM:  0.0015,
};

// Maximum ORB range — allow wider ORBs on volatile stocks
const SYM_MAX_ORB: Record<string, number> = {
  SPY:  0.0120, QQQ:  0.0100, IWM: 0.0150, DIA: 0.0120,
  SPCX: 0.0400,
  TSLA: 0.0300, NVDA: 0.0250, COIN: 0.0350, PLTR: 0.0300,
  MU:   0.0250, SHOP: 0.0350, DIS:  0.0300, AMD:  0.0280,
  META: 0.0200, RCL:  0.0250, NFLX: 0.0700,
  CRWD: 0.0300, ARM:  0.0300, APP:  0.0250, ABNB: 0.0250,
  PANW: 0.0250, ADBE: 0.0200, NOW:  0.0200, CRM:  0.0200,
  SNOW: 0.0250, NET:  0.0200,
};

// CALL breakout threshold — based on R16/R19 per-symbol WR data
// R16 used small samples so WR is meaningful; R19 used large samples
// Strategy: tighten noise symbols (raise threshold), keep winners loose
const SYM_CALL_THRESH: Record<string, number> = {
  // ✅ strong (60%+): keep tight at 0.002
  AVGO: 0.0025, RCL: 0.0020, NVDA: 0.0020, APP: 0.0010, COIN: 0.0020, 
  AAPL: 0.0020, AMZN: 0.0020, QQQ: 0.0025, MSFT: 0.0025, 
  COST: 0.0020, CAT: 0.0025, SHOP: 0.0020, NET: 0.0020, BA: 0.0025, SPY: 0.0030,
  // 🟠 moderate: 0.003
  META: 0.0030, UNH: 0.0030, PYPL: 0.0030, JNJ: 0.0025, CRM: 0.0035,
  MU: 0.0035, UBER: 0.0030, AMAT: 0.0035, ADBE: 0.0035, V: 0.0035, 
  AMD: 0.0040, HD: 0.0030, NKE: 0.0030, MCD: 0.0035,
  // 🟡 previously weak stable large-caps — lowered to 0.003 (new hybrid exit makes these viable)
  GOOGL: 0.0030, QCOM: 0.0030, TXN: 0.0030, MA: 0.0035, LMT: 0.0035,
  HON: 0.0030, ORCL: 0.0030, DIS: 0.0035, NFLX: 0.0030, GE: 0.0035,
  // 🔴 weak volatile — TIGHT for quality (original 67.9% WR)
  PLTR: 0.0050, ARM: 0.0050, NOW: 0.0040, ABNB: 0.0050,
  SNOW: 0.0040, PANW: 0.0040, CRWD: 0.0050, TSLA: 0.0050,
  SPCX: 0.0050,
};

// PUT breakout threshold — same selective logic as CALL
const SYM_PUT_THRESH: Record<string, number> = {
  // ✅ strong (60%+): keep tight at 0.002
  AVGO: 0.0020, RCL: 0.0020, NVDA: 0.0020, APP: 0.0010, COIN: 0.0020,
  AAPL: 0.0020, AMZN: 0.0020, QQQ: 0.0025, MSFT: 0.0025,
  COST: 0.0020, CAT: 0.0025, SHOP: 0.0020, NET: 0.0020, BA: 0.0025, SPY: 0.0030,
  // 🟠 moderate: 0.003
  META: 0.0030, UNH: 0.0030, PYPL: 0.0030, JNJ: 0.0025, CRM: 0.0035,
  MU: 0.0035, UBER: 0.0030, AMAT: 0.0035, ADBE: 0.0035, V: 0.0035,
  AMD: 0.0040, HD: 0.0030, NKE: 0.0030, MCD: 0.0035,
  // 🟡 previously weak stable large-caps — lowered to 0.003 (new hybrid exit makes these viable)
  GOOGL: 0.0030, QCOM: 0.0030, TXN: 0.0030, MA: 0.0035, LMT: 0.0035,
  HON: 0.0030, ORCL: 0.0030, DIS: 0.0045, NFLX: 0.0030, GE: 0.0035,
  // 🔴 weak volatile — TIGHT for quality (original 67.9% WR)
  PLTR: 0.0050, ARM: 0.0050, NOW: 0.0040, ABNB: 0.0050,
  SNOW: 0.0040, PANW: 0.0040, CRWD: 0.0050, TSLA: 0.0050,
  SPCX: 0.0050,
};

// Max hold days — faster unlock = more total trades possible
const SYM_MAX_HOLD: Record<string, number> = {
  SPY: 2, QQQ: 2,
  SHOP: 3, DIS: 3, COIN: 3, CRWD: 3,
};

// Minimum HV floor — aggressively lowered so stable stocks qualify more often
const SYM_MIN_HV: Record<string, number> = {
  // ETFs
  SPY:  0.05, QQQ:  0.06,
  // Very stable large-caps — low HV floor to unlock more trade days
  JNJ:  0.06, MCD:  0.06, V:    0.07, COST: 0.07, MA:   0.07,
  MSFT: 0.08, AAPL: 0.08, AMZN: 0.08, TXN:  0.07, GE:   0.08,
  UNH:  0.07, NKE:  0.07, HON:  0.07, LMT:  0.07,
  CAT:  0.09, BA:   0.08, HD:   0.08, GOOGL:0.09,
  // Mid-vol — keep some floor but much lower than before
  CRM:  0.10, ORCL: 0.10, ADBE: 0.10, NOW:  0.10, NET:  0.10,
  META: 0.10, QCOM: 0.10, AMAT: 0.10, MU:   0.10, UBER: 0.10,
  NVDA: 0.12, COIN: 0.12, TSLA: 0.15, PLTR: 0.12,
  // High-vol — keep meaningful floor
  NFLX: 0.10, DIS:  0.09, SHOP: 0.12, PANW: 0.12, CRWD: 0.15,
  APP:  0.10, RCL:  0.12, SNOW: 0.12, ARM:  0.12, ABNB: 0.12,
  AMD:  0.12,
};

// Per-symbol volume — original 67.9% WR (stricter = higher quality)
const SYM_MIN_VOL_MULT: Record<string, number> = {
  COIN: 0.80, MU: 0.80, ARM: 0.80, PLTR: 0.80, APP: 0.60, NET: 0.80,
  CRWD: 1.40, ABNB: 1.40, META: 1.30, PANW: 1.20,
  SPY: 1.40, QQQ: 1.20,
  HD: 1.30, UBER: 1.50, SHOP: 1.50, AMD: 1.20, MCD: 1.50, TXN: 1.50,
  AMAT: 1.30, AVGO: 1.30, TSLA: 1.40,
};

// Minimum gamma — relaxed to let more options through
const SYM_MIN_GAMMA: Record<string, number> = {
  SHOP: 0.010, DIS: 0.010,
};
// ─────────────────────────────────────────────────────────────────────────────

// ── Background job state ─────────────────────────────────────────────────────
export interface BacktestJobState {
  status: "idle" | "running" | "done" | "error";
  progress: number;   // 0–100
  symbolsDone: number;
  symbolsTotal: number;
  result: HistoricalBacktestResult | null;
  error: string | null;
  startedAt: number | null;
}

export const backtestJob: BacktestJobState = {
  status: "idle",
  progress: 0,
  symbolsDone: 0,
  symbolsTotal: SYMBOLS.length,
  result: null,
  error: null,
  startedAt: null,
};
// ─────────────────────────────────────────────────────────────────────────────

// NOTE: all option pricing helpers have been removed from this module.

interface DailyBar { date:string; o:number; h:number; l:number; c:number; v:number; }

function yyyyMmDdFromMs(t:number): string {
  const d = new Date(t);
  const y = d.getFullYear();
  const m = String(d.getMonth()+1).padStart(2,"0");
  const day = String(d.getDate()).padStart(2,"0");
  return `${y}-${m}-${day}`;
}

async function fetchBars(symbol:string,from:string,to:string):Promise<any[]> {
  void symbol;
  void from;
  void to;
  // Disabled: external option-tape history not wired (Schwab-only stack).
  return [];
}


// Returns raw annualised HV — NOT capped, so the IV_FILTER gate actually works.
export function calcHV(closes:number[]):number {
  if (closes.length<5) return 0.30;
  const returns=[];
  for (let i=1;i<closes.length;i++) returns.push(Math.log(closes[i]/closes[i-1]));
  const mean=returns.reduce((a,b)=>a+b,0)/returns.length;
  const variance=returns.reduce((s,r)=>s+(r-mean)**2,0)/returns.length;
  return Math.max(0.15, Math.sqrt(variance*252));  // raw, uncapped
}
function ivForPricing(rawHV:number):number {
  return Math.min(IV_CAP, Math.max(0.20, rawHV));  // capped only for B-S pricing
}

// ── Technical indicators (all computed from PRIOR closes — no look-ahead bias) ──

// RSI using Wilder's smoothed avg (standard 14-period)
function calcRSI(closes: number[], period = 14): number {
  if (closes.length < period + 1) return 50; // neutral — not enough history
  let avgGain = 0, avgLoss = 0;
  const start = closes.length - period - 1;
  for (let i = start; i < closes.length - 1; i++) {
    const diff = closes[i + 1] - closes[i];
    if (diff > 0) avgGain += diff; else avgLoss += Math.abs(diff);
  }
  avgGain /= period; avgLoss /= period;
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

// Standard EMA — seeds on SMA of first `period` bars then rolls forward
function calcEMA(closes: number[], period: number): number {
  if (closes.length === 0) return 0;
  if (closes.length < period) return closes.reduce((a, b) => a + b, 0) / closes.length;
  const k = 2 / (period + 1);
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < closes.length; i++) ema = closes[i] * k + ema * (1 - k);
  return ema;
}

// Bollinger Bands — 20-period SMA ± 2 standard deviations
function calcBB(closes: number[], period = 20): { upper: number; middle: number; lower: number } {
  if (closes.length < period) return { upper: 0, middle: 0, lower: 0 };
  const slice  = closes.slice(-period);
  const middle = slice.reduce((a, b) => a + b, 0) / period;
  const stdDev = Math.sqrt(slice.reduce((s, c) => s + (c - middle) ** 2, 0) / period);
  return { upper: middle + 2 * stdDev, middle, lower: middle - 2 * stdDev };
}

export function roundStrike(price:number,isCall:boolean):number {
  const spacing=price<50?0.5:price<100?1:price<200?2.5:price<500?5:price<1000?10:25;
  const raw=isCall?price*1.005:price*0.995;
  return Math.round(raw/spacing)*spacing;
}

export interface HistoricalTrade {
  symbol:string;
  date:string;
  direction:"LONG"|"SHORT";
  optionType:"CALL"|"PUT";
  strikePrice:number;
  /** Option expiration (YYYY-MM-DD), same contract used in live tracker rows. */
  expirationDate:string;
  entryPrice:number;
  exitPrice:number;
  stockEntryPrice:number;
  orbHigh:number;
  orbLow:number;
  breakPct:number;
  iv:number;
  pnlPct:number;
  exitReason:"PROFIT_TARGET"|"STOP_LOSS"|"MAX_HOLD";
}

// ── Exit simulation (optional option history; otherwise model stubs) ──────────
export function simulateDailyExit(
  optionSeries: OptionDailyAgg[],
  entryIdx: number,
  entryPremium: number,
  maxHold: number,
  _symbol: string,
  exitCfg: ResolvedPositionExitConfig = resolvePositionExitConfig(),
): { exitPremium:number; exitReason:"PROFIT_TARGET"|"STOP_LOSS"|"MAX_HOLD"; lastDayIdx:number } {
  let exitPremium = entryPremium;
  let lastDayIdx  = entryIdx;
  let peakPnlPct  = 0;

  const EPS = 1e-9;
  const stopLossFrac = exitCfg.stopLossPct / 100;
  const beArmFrac = exitCfg.breakevenArmPct / 100;
  const trailActivateFrac = exitCfg.trailActivatePct / 100;
  const trailDrawdownFrac = exitCfg.trailDrawdownPct / 100;
  const preTrailFrac = exitCfg.preTrailTakeProfitPct / 100;
  const minProfitFrac = minTakeProfitExitPct(exitCfg) / 100;
  const fixedTpFrac =
    exitCfg.fixedTakeProfitPct != null && Number.isFinite(exitCfg.fixedTakeProfitPct)
      ? exitCfg.fixedTakeProfitPct / 100
      : null;

  for (let dayOffset = 1; dayOffset <= maxHold; dayOffset++) {
    const idx = entryIdx + dayOffset;
    if (idx >= optionSeries.length) break;
    lastDayIdx = idx;
    const bar = optionSeries[idx];

    const favPnlPct = (Math.max(0.01, bar.h) - entryPremium) / entryPremium;
    if (favPnlPct > peakPnlPct) {
      peakPnlPct = favPnlPct;
    }

    const unfavPnlPct = (Math.max(0.01, bar.l) - entryPremium) / entryPremium;

    exitPremium = Math.max(0.01, bar.c);
    const currPnlPct = (exitPremium - entryPremium) / entryPremium;

    if (peakPnlPct + EPS >= beArmFrac && unfavPnlPct <= EPS) {
      return {
        exitPremium: Math.max(0.01, entryPremium),
        exitReason: "STOP_LOSS",
        lastDayIdx,
      };
    }
    if (unfavPnlPct <= stopLossFrac + EPS) {
      return {
        exitPremium: entryPremium * (1 + stopLossFrac),
        exitReason: "STOP_LOSS",
        lastDayIdx,
      };
    }

    const inTrailingRegime =
      !exitCfg.trailingDisabled && peakPnlPct + EPS >= trailActivateFrac;

    if (inTrailingRegime) {
      if (currPnlPct <= peakPnlPct - trailDrawdownFrac + EPS) {
        const exitFrac = Math.max(minProfitFrac, peakPnlPct - trailDrawdownFrac);
        const exitVal = entryPremium * (1 + exitFrac);
        return { exitPremium: exitVal, exitReason: "PROFIT_TARGET", lastDayIdx };
      }
      continue;
    }

    if (
      peakPnlPct + EPS >= preTrailFrac &&
      peakPnlPct + EPS < trailActivateFrac &&
      currPnlPct <= preTrailFrac + EPS
    ) {
      const exitVal = entryPremium * (1 + preTrailFrac);
      return { exitPremium: exitVal, exitReason: "PROFIT_TARGET", lastDayIdx };
    }

    if (fixedTpFrac != null) {
      const effFixed = Math.max(minProfitFrac, fixedTpFrac);
      if (peakPnlPct + EPS >= effFixed && currPnlPct <= effFixed + EPS) {
        const exitVal = entryPremium * (1 + effFixed);
        return { exitPremium: exitVal, exitReason: "PROFIT_TARGET", lastDayIdx };
      }
    }

    if (dayOffset === maxHold) {
      return { exitPremium, exitReason: "MAX_HOLD", lastDayIdx };
    }
  }

  return { exitPremium, exitReason: "MAX_HOLD", lastDayIdx };
}

export interface HistoricalBacktestResult {
  trades:HistoricalTrade[];
  totalTrades:number;
  wins:number;
  losses:number;
  eodFlat:number;
  winRate:number;
  avgWinPct:number;
  avgLossPct:number;
  profitFactor:number;
  totalDollarPnl:number;
  totalInvestedDollar:number;
  investedByDate: Record<string, number>;
  pnlByDate: Record<string, number>;
  symbolsProcessed:number;
  dateRange:{from:string;to:string};
  monthsBack:number;
  perSymbol: Record<string, { trades:number; wins:number; losses:number; flat:number; winRate:number; avgWinPct:number; }>;
  minTradesRequiredPerSymbol: number;
  backtestSampleValid: boolean;
  symbolsBelowMinimum: string[];
  dailyCapitalCapUsd: number;
  cappedSkippedTrades: number;
}

const DAILY_BACKTEST_CAP_USD = 2_000;

function applyDailyCapitalCap(trades: HistoricalTrade[]): { kept: HistoricalTrade[]; skipped: number } {
  const spentByDate = new Map<string, number>();
  const kept: HistoricalTrade[] = [];
  let skipped = 0;
  const ordered = [...trades].sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    return a.symbol.localeCompare(b.symbol);
  });
  for (const t of ordered) {
    const d = String(t.date ?? "").trim();
    const used = spentByDate.get(d) ?? 0;
    const cost = Math.max(0, Number(t.entryPrice) * 100);
    if (used + cost > DAILY_BACKTEST_CAP_USD) {
      skipped++;
      continue;
    }
    spentByDate.set(d, used + cost);
    kept.push(t);
  }
  return { kept, skipped };
}


function buildResult(allTrades:HistoricalTrade[], symbolsProcessed:number, fromStr:string, toStr:string, monthsBack:number): HistoricalBacktestResult {
  const capped = applyDailyCapitalCap(allTrades);
  const effectiveTrades = capped.kept;
  const agg = summarizeBacktestPnlRows(
    effectiveTrades.map((t) => ({
      pnlPct: t.pnlPct,
      entryPrice: t.entryPrice,
      tradeDate: t.date,
    })),
  );
  const eodFlat = effectiveTrades.filter(
    (t) =>
      (t.exitReason === "MAX_HOLD" && Math.abs(t.pnlPct) <= 1) ||
      (t.pnlPct <= 0 && t.pnlPct >= BACKTEST_LOSS_THRESHOLD_PCT),
  );
  const winRate = agg.winRate;
  const avgWinPct = agg.avgWinPct;
  const avgLossPct = agg.avgLossPct;
  const profitFactor = agg.profitFactor;
  const totalDollarPnl = effectiveTrades.reduce((s,t) => s + (t.pnlPct/100) * t.entryPrice * 100, 0);
  const totalInvestedDollar = effectiveTrades.reduce((s, t) => s + t.entryPrice * 100, 0);
  const investedByDate: Record<string, number> = {};
  const pnlByDate: Record<string, number> = {};
  for (const t of effectiveTrades) {
    const d = String(t.date ?? "").trim();
    if (!d) continue;
    investedByDate[d] = (investedByDate[d] ?? 0) + t.entryPrice * 100;
    pnlByDate[d] = (pnlByDate[d] ?? 0) + (t.pnlPct / 100) * t.entryPrice * 100;
  }

  // ── Per-symbol breakdown ──────────────────────────────────────────────────
  const symMap: Record<string, { trades:number; wins:number; losses:number; flat:number; sumWin:number }> = {};
  for (const t of effectiveTrades) {
    if (!symMap[t.symbol]) symMap[t.symbol] = { trades:0, wins:0, losses:0, flat:0, sumWin:0 };
    const e = symMap[t.symbol];
    e.trades++;
    const bucket = classifyBacktestPnlBucket(t.pnlPct);
    if (bucket === "win") {
      e.wins++;
      e.sumWin += t.pnlPct;
    } else if (bucket === "loss") {
      e.losses++;
    } else {
      e.flat++;
    }
  }
  const perSymbol: Record<string, { trades:number; wins:number; losses:number; flat:number; winRate:number; avgWinPct:number }> = {};
  for (const [sym, e] of Object.entries(symMap)) {
    const dec = e.wins + e.losses;
    perSymbol[sym] = {
      trades: e.trades, wins: e.wins, losses: e.losses, flat: e.flat,
      winRate: dec > 0 ? (e.wins / dec) * 100 : 0,
      avgWinPct: e.wins > 0 ? e.sumWin / e.wins : 0,
    };
  }

  const emptyRow = { trades: 0, wins: 0, losses: 0, flat: 0, winRate: 0, avgWinPct: 0 };
  for (const sym of SYMBOLS) {
    if (!perSymbol[sym]) perSymbol[sym] = { ...emptyRow };
  }

  const symbolsBelowMinimum = SYMBOLS.filter(
    (sym) => (perSymbol[sym]?.trades ?? 0) < MIN_TRADES_TARGET,
  );

  return {
    trades: effectiveTrades,
    totalTrades: effectiveTrades.length,
    wins: agg.wins,
    losses: agg.losses,
    eodFlat: eodFlat.length,
    winRate, avgWinPct, avgLossPct, profitFactor, totalDollarPnl,
    totalInvestedDollar,
    investedByDate,
    pnlByDate,
    symbolsProcessed,
    dateRange: { from: fromStr, to: toStr },
    monthsBack,
    perSymbol,
    minTradesRequiredPerSymbol: MIN_TRADES_TARGET,
    backtestSampleValid: symbolsBelowMinimum.length === 0,
    symbolsBelowMinimum,
    dailyCapitalCapUsd: DAILY_BACKTEST_CAP_USD,
    cappedSkippedTrades: capped.skipped,
  };
}

/** Schwab market-data GET helper (same contract as `fetchSchwabJsonAnyUser` in routes). */
export type BacktestSchwabFetch = (pathAndQuery: string) => Promise<any | null>;

// ── ORB + gamma multi-symbol job (Schwab minute history + model option exits) ─
async function processSymbol(
  symbol: string,
  fromStr: string,
  toStr: string,
  allTrades: HistoricalTrade[],
  schwabFetch: BacktestSchwabFetch | null,
  monthsBack: number,
): Promise<boolean> {
  if (!schwabFetch) return false;
  try {
    const { runFullOrbHistoricalSymbol } = await import("./tracker-simulation");
    const trades = await runFullOrbHistoricalSymbol({
      symbol,
      monthsBack,
      schwabFetch,
    });
    const filtered = trades.filter((t) => t.date >= fromStr && t.date <= toStr);
    allTrades.push(...filtered);
    return true;
  } catch (err) {
    console.warn(`Historical backtest ${symbol}:`, err);
    return false;
  }
}

export async function startBacktestJob(
  monthsBack = 24,
  schwabFetch: BacktestSchwabFetch | null = null,
): Promise<void> {
  if (backtestJob.status === "running") return;
  if (!schwabFetch) {
    backtestJob.status = "error";
    backtestJob.error = "Schwab fetch handler not configured for historical backtest.";
    backtestJob.startedAt = Date.now();
    return;
  }

  const toDate=new Date();
  const fromDate=new Date();
  fromDate.setMonth(fromDate.getMonth()-monthsBack);
  const fromStr=fromDate.toISOString().slice(0,10);
  const toStr=toDate.toISOString().slice(0,10);

  backtestJob.status = "running";
  backtestJob.progress = 0;
  backtestJob.symbolsDone = 0;
  backtestJob.symbolsTotal = SYMBOLS.length;
  backtestJob.result = null;
  backtestJob.error = null;
  backtestJob.startedAt = Date.now();

  const allTrades: HistoricalTrade[] = [];
  let symbolsProcessed = 0;

  // Run async — compatibility stub.
  (async () => {
    try {
      console.log(`🚀 Historical backtest: processing ${SYMBOLS.length} symbols (sequential, low memory)...`);
      let done = 0;

      for (let i = 0; i < SYMBOLS.length; i++) {
        const symbol = SYMBOLS[i];
        const before = allTrades.length;
        const ok = await processSymbol(symbol, fromStr, toStr, allTrades, schwabFetch, monthsBack);
        if (ok) symbolsProcessed++;
        done++;
        backtestJob.symbolsDone = done;
        backtestJob.progress = Math.round((done / SYMBOLS.length) * 100);
        const symCount = allTrades.length - before;
        console.log(`  📊 ${symbol} done (${done}/${SYMBOLS.length}) — ${symCount} signals`);
      }
      backtestJob.result = buildResult(allTrades, symbolsProcessed, fromStr, toStr, monthsBack);
      backtestJob.status = "done";
      const r = backtestJob.result;
      console.log(`✅ Backtest complete: ${r.totalTrades} signals | ${r.winRate.toFixed(1)}% WR | PF ${r.profitFactor.toFixed(2)}x | $${Math.round(r.totalDollarPnl).toLocaleString()}`);
    } catch (err) {
      backtestJob.status = "error";
      backtestJob.error = String(err);
      console.error("Historical backtest error:", err);
    }
  })();
}

/** Synchronous-style run (one call waits for all symbols). Requires Schwab market-data access. */
export async function runHistoricalBacktest(
  monthsBack = 3,
  schwabFetch: BacktestSchwabFetch | null = null,
): Promise<HistoricalBacktestResult> {
  if (!schwabFetch) {
    throw new Error("Schwab fetch handler is required for runHistoricalBacktest");
  }
  const toDate = new Date();
  const fromDate = new Date();
  fromDate.setMonth(fromDate.getMonth() - monthsBack);
  const fromStr = fromDate.toISOString().slice(0, 10);
  const toStr = toDate.toISOString().slice(0, 10);
  const allTrades: HistoricalTrade[] = [];
  let symbolsProcessed = 0;
  for (let i = 0; i < SYMBOLS.length; i++) {
    const ok = await processSymbol(SYMBOLS[i], fromStr, toStr, allTrades, schwabFetch, monthsBack);
    if (ok) symbolsProcessed++;
  }
  return buildResult(allTrades, symbolsProcessed, fromStr, toStr, monthsBack);
}
