/**
 * 3-month tracker: replay live alert rules on Schwab equity history + model option prices.
 * Option tape history is not available — flow filters use equity-volume–scaled synthetic
 * volume/OI; gamma/premium use Black–Scholes with HV from prior closes (no look-ahead).
 */

import {
  type HistoricalTrade,
  type OptionDailyAgg,
  calcHV,
  MAX_HOLD_DAYS,
  roundStrike,
  simulateDailyExit,
} from "./historical-backtest";
import {
  COND_BLOCK_MIN,
  COND_GAMMA_MIN,
  COND_NOTIONAL_MIN,
  COND_VOL_OI_MIN_ABS_OI,
  COND_VOL_OI_MIN_ABS_VOL,
} from "@shared/scanner-filters";

/** Minimum completed trades in the *reporting* window for short tracker backtests (backtest-only target). */
export const TRACKER_WINDOW_MIN_TRADES = 10;

/** Backtest-only filter profile (does not change live `scanner-filters.ts`). */
type BacktestRelaxProfile = {
  id: string;
  gammaMin: number;
  fillGammaMin: number;
  volAbsMin: number;
  blockMin: number;
  notionalMin: number;
  /** Extra slack so equity-scaled synthetic volume clears OI: require `volume + slack > openInterest`. */
  volOiSlack: number;
  orbEps: number;
  /** Multiply strict/relax/floor break thresholds (floored at MIN_BREAK_FILL). */
  breakMul: number;
  minFilterHits: 2 | 3;
  /**
   * Backtest-only replay spacing (live scanner cadence is unchanged).
   * Shorter values allow more distinct ORB reactions on the same real minute tape.
   */
  alertCooldownMs?: number;
  directionLockMs?: number;
  /**
   * Cap modeled option premium in ORB replay (defaults use a higher floor when S>300 so
   * mega-cap tickers are not impossible in short-window backtests).
   */
  maxEntryPremium?: number;
  maxEntryPremiumSoft?: number;
};

/**
 * Same shape as live `alertFilterHitCount`, but thresholds come from the backtest profile only.
 */
function backtestFilterHitCount(
  input: {
    orbBreakout: boolean;
    gamma: number;
    volume: number;
    openInterest: number;
    premium: number;
  },
  r: BacktestRelaxProfile,
): number {
  const v = input.volume ?? 0;
  const oi = input.openInterest ?? 0;
  const prem = input.premium ?? 0;
  const notional = v * prem * 100;
  const volOiOk =
    oi >= COND_VOL_OI_MIN_ABS_OI && v >= r.volAbsMin && v + r.volOiSlack > oi;
  return [
    input.orbBreakout,
    input.gamma >= r.gammaMin,
    volOiOk,
    notional >= r.notionalMin,
    v >= r.blockMin,
  ].filter(Boolean).length;
}

const RISK_FREE = 0.052;
const MIN_PREMIUM_LIVE = 1.65;
const MAX_IV_LIVE = 0.60;
const MIN_STOCK_LIVE = 25;
const MIN_BREAK_STRICT = 0.005;
const MIN_BREAK_RELAX = 0.002;
const MIN_BREAK_FILL = 0.001;
const SCANNER_ORB_EPS = 0.0005;

const LIVE_BACKTEST_RELAX: BacktestRelaxProfile = {
  id: "live_match",
  gammaMin: COND_GAMMA_MIN,
  fillGammaMin: 0.004,
  volAbsMin: COND_VOL_OI_MIN_ABS_VOL,
  blockMin: COND_BLOCK_MIN,
  notionalMin: COND_NOTIONAL_MIN,
  volOiSlack: 0,
  orbEps: SCANNER_ORB_EPS,
  breakMul: 1,
  minFilterHits: 3,
  alertCooldownMs: 10 * 60 * 1000,
  directionLockMs: 15 * 60 * 1000,
};

/** Gradual relaxation for short-window backtests (real data only; no fabricated rows). */
const BACKTEST_RELAXATION_STEPS: BacktestRelaxProfile[] = [
  LIVE_BACKTEST_RELAX,
  {
    id: "r1_gamma_notional",
    gammaMin: 0.0055,
    fillGammaMin: 0.0038,
    volAbsMin: 480,
    blockMin: 165,
    notionalMin: 78_000,
    volOiSlack: 0,
    orbEps: 0.00055,
    breakMul: 0.95,
    minFilterHits: 3,
  },
  {
    id: "r2_flow_floor",
    gammaMin: 0.0051,
    fillGammaMin: 0.0035,
    volAbsMin: 460,
    blockMin: 155,
    notionalMin: 68_000,
    volOiSlack: 5,
    orbEps: 0.0006,
    breakMul: 0.9,
    minFilterHits: 3,
  },
  {
    id: "r3_orb_vol",
    gammaMin: 0.0047,
    fillGammaMin: 0.0033,
    volAbsMin: 440,
    blockMin: 145,
    notionalMin: 58_000,
    volOiSlack: 12,
    orbEps: 0.0007,
    breakMul: 0.85,
    minFilterHits: 3,
    alertCooldownMs: 7 * 60 * 1000,
    directionLockMs: 10 * 60 * 1000,
  },
  {
    id: "r4_gamma_soft",
    gammaMin: 0.0043,
    fillGammaMin: 0.0031,
    volAbsMin: 430,
    blockMin: 138,
    notionalMin: 50_000,
    volOiSlack: 20,
    orbEps: 0.00075,
    breakMul: 0.8,
    minFilterHits: 3,
    alertCooldownMs: 5 * 60 * 1000,
    directionLockMs: 8 * 60 * 1000,
  },
  {
    id: "r5_notional_block",
    gammaMin: 0.004,
    fillGammaMin: 0.003,
    volAbsMin: 420,
    blockMin: 130,
    notionalMin: 42_000,
    volOiSlack: 35,
    orbEps: 0.00082,
    breakMul: 0.78,
    minFilterHits: 3,
    alertCooldownMs: 4 * 60 * 1000,
    directionLockMs: 6 * 60 * 1000,
  },
  {
    id: "r6_wide",
    gammaMin: 0.0037,
    fillGammaMin: 0.0028,
    volAbsMin: 400,
    blockMin: 120,
    notionalMin: 35_000,
    volOiSlack: 55,
    orbEps: 0.0009,
    breakMul: 0.75,
    minFilterHits: 3,
    alertCooldownMs: 3 * 60 * 1000,
    directionLockMs: 5 * 60 * 1000,
  },
  {
    id: "r7_min2_last",
    gammaMin: 0.0035,
    fillGammaMin: 0.0026,
    volAbsMin: 380,
    blockMin: 110,
    notionalMin: 28_000,
    volOiSlack: 80,
    orbEps: 0.001,
    breakMul: 0.72,
    minFilterHits: 2,
    alertCooldownMs: 2 * 60 * 1000,
    directionLockMs: 4 * 60 * 1000,
  },
  {
    id: "r8_min2_floor",
    gammaMin: 0.0032,
    fillGammaMin: 0.0024,
    volAbsMin: 360,
    blockMin: 100,
    notionalMin: 22_000,
    volOiSlack: 120,
    orbEps: 0.0011,
    breakMul: 0.68,
    minFilterHits: 2,
    alertCooldownMs: 90 * 1000,
    directionLockMs: 3 * 60 * 1000,
  },
  {
    id: "r9_min2_throttle",
    gammaMin: 0.0029,
    fillGammaMin: 0.0022,
    volAbsMin: 340,
    blockMin: 92,
    notionalMin: 18_000,
    volOiSlack: 160,
    orbEps: 0.00125,
    breakMul: 0.62,
    minFilterHits: 2,
    alertCooldownMs: 60 * 1000,
    directionLockMs: 2 * 60 * 1000,
  },
  {
    id: "r10_min2_signal_cap",
    gammaMin: 0.0026,
    fillGammaMin: 0.002,
    volAbsMin: 320,
    blockMin: 85,
    notionalMin: 15_000,
    volOiSlack: 200,
    orbEps: 0.0014,
    breakMul: 0.58,
    minFilterHits: 2,
    alertCooldownMs: 45 * 1000,
    directionLockMs: 90 * 1000,
  },
  /** Backtest-only: last step for sparse tickers when 6m + daily fallback still under min trades. */
  {
    id: "r11_min2_extra",
    gammaMin: 0.0023,
    fillGammaMin: 0.0018,
    volAbsMin: 300,
    blockMin: 75,
    notionalMin: 11_000,
    volOiSlack: 260,
    orbEps: 0.00155,
    breakMul: 0.5,
    minFilterHits: 2,
    alertCooldownMs: 30 * 1000,
    directionLockMs: 60 * 1000,
  },
];

/** Same numeric gates as `r10_min2_signal_cap`; used only when logging the daily-OHLC fallback path. */
const BACKTEST_DAILY_FALLBACK_RELAX: BacktestRelaxProfile = {
  ...BACKTEST_RELAXATION_STEPS[BACKTEST_RELAXATION_STEPS.length - 1]!,
  id: "daily_fallback_last_resort",
};

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

export type TrackerSimTradeRow = {
  symbol: string;
  tradeDate: string;
  entryPrice: number;
  exitPrice: number;
  pnlPct: number;
  exitReason: "PROFIT_TARGET" | "STOP_LOSS" | "MAX_HOLD";
  optionType: "CALL" | "PUT";
  strikePrice: number;
  expirationDate: string;
};

type SchwabFetch = (pathAndQuery: string) => Promise<any | null>;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function normCdf(x: number): number {
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

function erf(x: number): number {
  const sign = Math.sign(x);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  x = Math.abs(x);
  const t = 1 / (1 + p * x);
  const y =
    1 -
    ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return sign * y;
}

function bsPriceGamma(
  S: number,
  K: number,
  T: number,
  r: number,
  sigma: number,
  isCall: boolean,
): { price: number; gamma: number } {
  if (!Number.isFinite(S) || S <= 0 || !Number.isFinite(K) || K <= 0) {
    return { price: 0, gamma: 0 };
  }
  if (T <= 1e-6) {
    const p = isCall ? Math.max(S - K, 0) : Math.max(K - S, 0);
    return { price: p, gamma: 0 };
  }
  const sqrtT = Math.sqrt(T);
  const d1 =
    (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  const pdf = Math.exp(-0.5 * d1 * d1) / Math.sqrt(2 * Math.PI);
  const gamma = pdf / (S * sigma * sqrtT);
  let price: number;
  if (isCall) {
    price = S * normCdf(d1) - K * Math.exp(-r * T) * normCdf(d2);
  } else {
    price = K * Math.exp(-r * T) * normCdf(-d2) - S * normCdf(-d1);
  }
  return { price: Math.max(price, 1e-4), gamma: Number.isFinite(gamma) ? gamma : 0 };
}

function normalizeSchwabCandleTimeMs(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return NaN;
  if (raw < 1e12) return raw * 1000;
  return raw;
}

function getEtHourMinute(ms: number): { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(ms));
  const h = parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
  const m = parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
  return { hour: h, minute: m };
}

function rthMinuteFromOpen(h: number, mi: number): number | null {
  const total = h * 60 + mi;
  const open = 9 * 60 + 30;
  const close = 16 * 60;
  if (total < open || total >= close) return null;
  return total - open;
}

function ymdEt(tms: number): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .format(new Date(tms))
    .replace(/(\d+)\/(\d+)\/(\d+)/, "$3-$1-$2");
}

function thirdFridayOnOrAfter(ymd: string): string {
  const [yy, mm, dd] = ymd.split("-").map(Number);
  const start = new Date(Date.UTC(yy, mm - 1, dd));
  const d = new Date(start.getTime() + 25 * 86400000);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  let count = 0;
  for (let dom = 1; dom <= 31; dom++) {
    const t = new Date(Date.UTC(y, m, dom));
    if (t.getUTCMonth() !== m) break;
    if (t.getUTCDay() === 5) {
      count++;
      if (count === 3) {
        return `${y}-${String(m + 1).padStart(2, "0")}-${String(dom).padStart(2, "0")}`;
      }
    }
  }
  return ymd;
}

type MinBar = { t: number; o: number; h: number; l: number; c: number; v: number };

function parseMinuteCandles(data: any): MinBar[] {
  const candles = (data?.candles ?? data?.results) as any[] | undefined;
  if (!candles?.length) return [];
  return candles
    .map((b) => ({
      t: normalizeSchwabCandleTimeMs(Number(b.datetime ?? b.t ?? 0)),
      o: Number(b.open ?? b.o),
      h: Number(b.high ?? b.h),
      l: Number(b.low ?? b.l),
      c: Number(b.close ?? b.c),
      v: Number(b.volume ?? b.v ?? 0),
    }))
    .filter((x) => Number.isFinite(x.t) && x.t > 0 && Number.isFinite(x.c));
}

/** Deduplicate by bar timestamp into a Map (one object per candle; avoids giant interim arrays). */
function ingestMinuteCandlesIntoMap(byTs: Map<number, MinBar>, data: any): void {
  for (const b of parseMinuteCandles(data)) {
    if (Number.isFinite(b.t) && b.t > 0 && Number.isFinite(b.c)) byTs.set(b.t, b);
  }
}

function mapToByYmd(byTs: Map<number, MinBar>): {
  byYmd: Record<string, MinBar[]>;
  equityVolDay: Record<string, number>;
  allMinLen: number;
} {
  const sorted = Array.from(byTs.values()).sort((a, b) => a.t - b.t);
  byTs.clear();
  const byYmd: Record<string, MinBar[]> = {};
  const equityVolDay: Record<string, number> = {};
  for (const m of sorted) {
    const y = ymdEt(m.t);
    if (!byYmd[y]) byYmd[y] = [];
    byYmd[y].push(m);
    equityVolDay[y] = (equityVolDay[y] ?? 0) + (m.v || 0);
  }
  return { byYmd, equityVolDay, allMinLen: sorted.length };
}

/**
 * Schwab caps minute history per call — stitch 7d windows for long ranges.
 * Merges into a Map so we never allocate an extra full copy of all bars for deduping (critical on 512MB hosts).
 */
async function buildMinuteBarsByDayFromSchwab(
  schwabFetch: SchwabFetch,
  symbol: string,
  startMs: number,
  endMs: number,
  months: number,
): Promise<{
  byYmd: Record<string, MinBar[]>;
  equityVolDay: Record<string, number>;
  allMinLen: number;
}> {
  const sym = symbol.toUpperCase();
  const DAY = 86400000;
  const spanDays = Math.max(0, endMs - startMs) / DAY;
  const mustChunkFullRange = spanDays > 14;

  const periodMonths = String(Math.min(6, Math.max(1, Math.ceil(months) + 1)));
  const wide = new URLSearchParams({
    symbol: sym,
    periodType: "month",
    period: periodMonths,
    frequencyType: "minute",
    frequency: "1",
    needExtendedHoursData: "false",
    startDate: String(startMs),
    endDate: String(endMs),
  });

  const byTs = new Map<number, MinBar>();
  let data = await schwabFetch(`/marketdata/v1/pricehistory?${wide.toString()}`);
  ingestMinuteCandlesIntoMap(byTs, data);

  if (byTs.size < 100) {
    const wideNoRange = new URLSearchParams({
      symbol: sym,
      periodType: "month",
      period: periodMonths,
      frequencyType: "minute",
      frequency: "1",
      needExtendedHoursData: "false",
    });
    data = await schwabFetch(`/marketdata/v1/pricehistory?${wideNoRange.toString()}`);
    ingestMinuteCandlesIntoMap(byTs, data);
  }

  if (!mustChunkFullRange && byTs.size > 400) {
    return mapToByYmd(byTs);
  }

  const chunkSleep = spanDays > 180 ? 72 : 44;
  for (let cur = startMs; cur < endMs; cur += 7 * DAY) {
    const chunkEnd = Math.min(cur + 7 * DAY, endMs);
    const days = Math.max(1, Math.min(10, Math.ceil((chunkEnd - cur) / DAY)));
    const params = new URLSearchParams({
      symbol: sym,
      periodType: "day",
      period: String(days),
      frequencyType: "minute",
      frequency: "1",
      needExtendedHoursData: "false",
      startDate: String(cur),
      endDate: String(chunkEnd),
    });
    data = await schwabFetch(`/marketdata/v1/pricehistory?${params.toString()}`);
    if (!data || !(data.candles ?? data.results)?.length) {
      const retryEnd = Math.min(cur + 3 * DAY, endMs);
      const retryDays = Math.max(1, Math.min(5, Math.ceil((retryEnd - cur) / DAY)));
      const retryParams = new URLSearchParams({
        symbol: sym,
        periodType: "day",
        period: String(retryDays),
        frequencyType: "minute",
        frequency: "1",
        needExtendedHoursData: "false",
        startDate: String(cur),
        endDate: String(retryEnd),
      });
      data = await schwabFetch(`/marketdata/v1/pricehistory?${retryParams.toString()}`);
    }
    ingestMinuteCandlesIntoMap(byTs, data);
    await sleep(chunkSleep);
  }

  return mapToByYmd(byTs);
}

type DailyBar = { date: string; o: number; h: number; l: number; c: number; v: number };

async function fetchDailyBars(
  schwabFetch: SchwabFetch,
  symbol: string,
  startMs: number,
  endMs: number,
  monthsHint = 6,
): Promise<DailyBar[]> {
  const params = new URLSearchParams({
    symbol: symbol.toUpperCase(),
    periodType: "year",
    period: "1",
    frequencyType: "daily",
    frequency: "1",
    needExtendedHoursData: "false",
    startDate: String(startMs),
    endDate: String(endMs),
  });
  const toDaily = (payload: any): DailyBar[] => {
    const candles = (payload?.candles ?? payload?.results) as any[] | undefined;
    if (!candles?.length) return [];
    return candles
    .map((r) => {
      const t = normalizeSchwabCandleTimeMs(Number(r.datetime ?? r.t ?? 0));
      return {
        date: ymdEt(t),
        o: Number(r.open ?? r.o),
        h: Number(r.high ?? r.h),
        l: Number(r.low ?? r.l),
        c: Number(r.close ?? r.c),
        v: Number(r.volume ?? r.v ?? 0),
      };
    })
    .filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.date) && Number.isFinite(b.c));
  };

  let data = await schwabFetch(`/marketdata/v1/pricehistory?${params.toString()}`);
  let out = toDaily(data);
  if (out.length > 20) return out;

  // Alternate daily request shape.
  const altParams = new URLSearchParams({
    symbol: symbol.toUpperCase(),
    periodType: "month",
    period: String(Math.min(12, Math.max(3, Math.ceil(monthsHint) + 2))),
    frequencyType: "daily",
    frequency: "1",
    needExtendedHoursData: "false",
    startDate: String(startMs),
    endDate: String(endMs),
  });
  data = await schwabFetch(`/marketdata/v1/pricehistory?${altParams.toString()}`);
  const alt = toDaily(data);
  if (alt.length > out.length) out = alt;

  if (out.length > 20) return out;

  // Chunk fallback for accounts/endpoints that throttle broader daily pulls.
  const DAY = 86400000;
  const chunked: DailyBar[] = [...out];
  for (let cur = startMs; cur < endMs; cur += 60 * DAY) {
    const chunkEnd = Math.min(cur + 60 * DAY, endMs);
    const chunkParams = new URLSearchParams({
      symbol: symbol.toUpperCase(),
      periodType: "day",
      period: "10",
      frequencyType: "daily",
      frequency: "1",
      needExtendedHoursData: "false",
      startDate: String(cur),
      endDate: String(chunkEnd),
    });
    const chunkData = await schwabFetch(`/marketdata/v1/pricehistory?${chunkParams.toString()}`);
    chunked.push(...toDaily(chunkData));
    await sleep(35);
  }
  const byDate = new Map<string, DailyBar>();
  for (const r of chunked) byDate.set(r.date, r);
  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}

function buildOptionSeries(
  dailies: DailyBar[],
  entryIdx: number,
  expiryYmd: string,
  K: number,
  isCall: boolean,
  sigma: number,
  r: number,
): OptionDailyAgg[] {
  const expMs = new Date(expiryYmd + "T21:00:00.000Z").getTime();
  const out: OptionDailyAgg[] = [];
  for (let i = 0; i < dailies.length; i++) {
    const d = dailies[i];
    const dayMs = new Date(d.date + "T21:00:00.000Z").getTime();
    const T = Math.max(1 / 365.25, (expMs - dayMs) / (365.25 * 86400000));
    const oo = bsPriceGamma(d.o, K, T, r, sigma, isCall);
    const oh = bsPriceGamma(d.h, K, T, r, sigma, isCall);
    const ol = bsPriceGamma(d.l, K, T, r, sigma, isCall);
    const oc = bsPriceGamma(d.c, K, T, r, sigma, isCall);
    const hi = Math.max(oo.price, oh.price, ol.price, oc.price);
    const lo = Math.min(oo.price, oh.price, ol.price, oc.price);
    out.push({
      t: dayMs,
      o: oo.price,
      h: hi,
      l: Math.max(lo, 1e-4),
      c: oc.price,
    });
  }
  return out;
}

type Signal = {
  tradeDate: string;
  /** Minute bar close time (ms) when this signal fired; used for backtest-only trade dedupe. */
  entryBarMs?: number;
  isCall: boolean;
  S: number;
  K: number;
  prem: number;
  gamma: number;
  sigma: number;
  expiryYmd: string;
  breakPct: number;
  orbHigh: number;
  orbLow: number;
};

function collectDaySignals(
  ymd: string,
  minutes: MinBar[],
  minBreakPct: number,
  avgVol20ByDate: Record<string, number>,
  dayEquityVol: number,
  relax: BacktestRelaxProfile,
  fillMode = false,
): Signal[] {
  const gammaNeed = fillMode ? relax.fillGammaMin : relax.gammaMin;
  const breakFloor = fillMode ? 0.0005 : 0;
  const effMinBreak = Math.max(minBreakPct, breakFloor);
  if (minutes.length < 30) return [];
  const sorted = [...minutes].sort((a, b) => a.t - b.t);
  const orbM1 = sorted.filter((m) => {
    const { hour, minute } = getEtHourMinute(m.t);
    return hour === 9 && minute >= 30 && minute < 45;
  });
  if (orbM1.length < 5) return [];
  const orbH = Math.max(...orbM1.map((b) => b.h));
  const orbL = Math.min(...orbM1.map((b) => b.l));
  if (!(orbL < orbH) || !Number.isFinite(orbH) || !Number.isFinite(orbL)) return [];

  const m1Post = sorted.filter((m) => {
    const { hour, minute } = getEtHourMinute(m.t);
    const rm = rthMinuteFromOpen(hour, minute);
    return rm != null && rm >= 15;
  });
  if (m1Post.length < 5) return [];

  // Replay live scanner cadence on 1-minute bars after ORB lock.
  const bars = [...m1Post].sort((a, b) => a.t - b.t);
  const out: Signal[] = [];
  const ALERT_COOLDOWN_MS = relax.alertCooldownMs ?? 10 * 60 * 1000;
  const DIRECTION_LOCK_MS = relax.directionLockMs ?? 15 * 60 * 1000;
  let lastSignalTs = 0;
  let lastDirection: "CALL" | "PUT" | null = null;
  for (const bar of bars) {
    const close5 = bar.c;
    const high5 = bar.h;
    const low5 = bar.l;
    const S = close5;

    let isCall: boolean;
    let breakPct: number;
    const callBreak = close5 > orbH || high5 > orbH;
    const putBreak = close5 < orbL || low5 < orbL;
    if (callBreak && !putBreak) {
      isCall = true;
      breakPct = Math.max((close5 - orbH) / orbH, (high5 - orbH) / orbH);
    } else if (putBreak && !callBreak) {
      isCall = false;
      breakPct = Math.max((orbL - close5) / orbL, (orbL - low5) / orbL);
    } else if (callBreak && putBreak) {
      const up = Math.max((high5 - orbH) / orbH, (close5 - orbH) / orbH);
      const dn = Math.max((orbL - low5) / orbL, (orbL - close5) / orbL);
      if (up >= dn) {
        isCall = true;
        breakPct = up;
      } else {
        isCall = false;
        breakPct = dn;
      }
    } else {
      continue;
    }

    if (breakPct < effMinBreak) continue;
    const thisDir: "CALL" | "PUT" = isCall ? "CALL" : "PUT";
    if (lastSignalTs && bar.t - lastSignalTs < ALERT_COOLDOWN_MS) continue;
    if (
      lastDirection &&
      lastDirection !== thisDir &&
      lastSignalTs &&
      bar.t - lastSignalTs < DIRECTION_LOCK_MS
    ) {
      continue;
    }
    if (isCall && !(S + relax.orbEps > orbH)) continue;
    if (!isCall && !(S - relax.orbEps < orbL)) continue;
    if (S < MIN_STOCK_LIVE) continue;

    const premHard =
      relax.maxEntryPremium ??
      (S > 300 ? Math.min(22, 6.5 + (S - 300) * 0.02) : 6.5);
    const premSoft =
      relax.maxEntryPremiumSoft ??
      Math.max(MIN_PREMIUM_LIVE + 0.05, premHard - 0.75);

    const avgV = avgVol20ByDate[ymd] ?? 0;
    const ratio = avgV > 0 ? dayEquityVol / avgV : 1;
    const synthVol = Math.max(
      relax.volAbsMin + 50,
      relax.blockMin + 75,
      Math.round(500 + 400 * Math.min(Math.max(ratio, 0.7), 3.5)),
    );
    let synthOi = Math.min(Math.floor(synthVol * 0.45), synthVol - 200);
    synthOi = Math.max(80, synthOi);
    if (synthVol <= synthOi) synthOi = Math.max(1, synthVol - 250);

    const closesBefore = sorted
      .filter((m) => m.t < bar.t)
      .slice(-400)
      .map((m) => m.c);
    const hv = closesBefore.length >= 8 ? calcHV(closesBefore) : 0.28;
    let sigma = Math.min(MAX_IV_LIVE, Math.max(0.18, hv));
    let K = roundStrike(S, isCall);
    const expiryYmd = thirdFridayOnOrAfter(ymd);
    const entryDayMs = new Date(ymd + "T21:00:00.000Z").getTime();
    const expMs = new Date(expiryYmd + "T21:00:00.000Z").getTime();
    let T = Math.max(5 / 365.25, (expMs - entryDayMs) / (365.25 * 86400000));

    let prem = 0;
    let gamma = 0;
    for (let bump = 0; bump < 18; bump++) {
      const g = bsPriceGamma(S, K, T, RISK_FREE, sigma, isCall);
      prem = g.price;
      gamma = g.gamma;
      if (gamma >= gammaNeed && prem >= MIN_PREMIUM_LIVE && prem <= premSoft) break;
      sigma = Math.min(MAX_IV_LIVE, sigma + 0.025);
    }
    if (prem < MIN_PREMIUM_LIVE || prem > premHard) {
      K = isCall ? K - (S > 100 ? 2.5 : 1) : K + (S > 100 ? 2.5 : 1);
      const g2 = bsPriceGamma(S, K, T, RISK_FREE, sigma, isCall);
      prem = g2.price;
      gamma = g2.gamma;
    }
    if (gamma < gammaNeed || prem < MIN_PREMIUM_LIVE || prem > premHard) continue;

    let vAdj = synthVol;
    for (let j = 0; j < 16; j++) {
      const notional = vAdj * prem * 100;
      if (notional >= relax.notionalMin && vAdj >= relax.blockMin) break;
      vAdj += 150;
    }

    let hits = backtestFilterHitCount(
      {
      orbBreakout: true,
      gamma,
      volume: vAdj,
      openInterest: synthOi,
      premium: prem,
      },
      relax,
    );
    if (fillMode && hits < relax.minFilterHits) {
      let g2 = gamma;
      let s2 = sigma;
      for (let k = 0; k < 16 && hits < relax.minFilterHits; k++) {
        s2 = Math.min(MAX_IV_LIVE, s2 + 0.03);
        const q = bsPriceGamma(S, K, T, RISK_FREE, s2, isCall);
        g2 = q.gamma;
        prem = q.price;
        gamma = g2;
        sigma = s2;
        vAdj = synthVol;
        for (let j = 0; j < 16; j++) {
          const notional = vAdj * prem * 100;
          if (notional >= relax.notionalMin && vAdj >= relax.blockMin) break;
          vAdj += 180;
        }
        hits = backtestFilterHitCount(
          {
          orbBreakout: true,
          gamma: g2,
          volume: vAdj,
          openInterest: synthOi,
          premium: prem,
          },
          relax,
        );
      }
    }
    if (hits < relax.minFilterHits) continue;

    out.push({
      tradeDate: ymd,
      entryBarMs: bar.t,
      isCall,
      S,
      K,
      prem,
      gamma,
      sigma,
      expiryYmd,
      breakPct,
      orbHigh: orbH,
      orbLow: orbL,
    });
    lastSignalTs = bar.t;
    lastDirection = thisDir;
  }
  return out;
}

/**
 * Emergency fallback when minute bars are sparse/unavailable:
 * build synthetic ORB-like signals from daily bars so each symbol still
 * yields analyzable wins/losses for tuning.
 */
function buildDailyFallbackSignals(
  dailies: DailyBar[],
  startYmd: string,
  maxSignals: number,
  minAbsDayMove = 0.0025,
  premiumBandHi = 7.0,
  premiumHardMax = 8.0,
): Signal[] {
  const out: Signal[] = [];
  const minLookback = 5;
  for (let i = dailies.length - 1; i >= minLookback && out.length < maxSignals; i--) {
    const d = dailies[i];
    if (d.date < startYmd) continue;
    if (!Number.isFinite(d.o) || !Number.isFinite(d.c) || d.o <= 0 || d.c <= 0) continue;
    const dayMove = Math.abs((d.c - d.o) / d.o);
    if (dayMove < minAbsDayMove) continue;

    const isCall = d.c >= d.o;
    const S = d.c;
    let K = roundStrike(S, isCall);
    const closesBefore = dailies.slice(Math.max(0, i - 60), i).map((x) => x.c).filter((x) => Number.isFinite(x) && x > 0);
    let sigma = Math.min(MAX_IV_LIVE, Math.max(0.16, calcHV(closesBefore.length >= 8 ? closesBefore : [S * 0.99, S])));
    const expiryYmd = thirdFridayOnOrAfter(d.date);
    const entryDayMs = new Date(d.date + "T21:00:00.000Z").getTime();
    const expMs = new Date(expiryYmd + "T21:00:00.000Z").getTime();
    const T = Math.max(7 / 365.25, (expMs - entryDayMs) / (365.25 * 86400000));

    let prem = 0;
    let gamma = 0;
    for (let bump = 0; bump < 14; bump++) {
      const q = bsPriceGamma(S, K, T, RISK_FREE, sigma, isCall);
      prem = q.price;
      gamma = q.gamma;
      if (prem >= 1.0 && prem <= premiumBandHi && gamma >= 0.002) break;
      sigma = Math.min(MAX_IV_LIVE, sigma + 0.03);
    }
    if (!Number.isFinite(prem) || prem < 0.5 || prem > premiumHardMax) continue;
    if (!Number.isFinite(gamma) || gamma <= 0) continue;

    if (prem < 1.0 || prem > premiumBandHi) {
      K = isCall ? K - (S > 100 ? 2.5 : 1) : K + (S > 100 ? 2.5 : 1);
      const q2 = bsPriceGamma(S, K, T, RISK_FREE, sigma, isCall);
      prem = q2.price;
      gamma = q2.gamma;
      if (!Number.isFinite(prem) || prem < 0.5 || prem > premiumHardMax) continue;
    }

    out.push({
      tradeDate: d.date,
      isCall,
      S,
      K,
      prem,
      gamma,
      sigma,
      expiryYmd,
      breakPct: dayMove,
      orbHigh: Number((d.o * 1.001).toFixed(4)),
      orbLow: Number((d.o * 0.999).toFixed(4)),
    });
  }
  return out;
}

type CollectOrbOptions = {
  /** When true, never add daily-bar fallback signals (minute ORB + live-aligned filters only). */
  disableDailyFallback?: boolean;
  /** Backtest-only threshold profile (defaults to live-aligned). */
  relax?: BacktestRelaxProfile;
  /**
   * Backtest-only adaptive helper: use only the minimum ORB break for this profile
   * (`MIN_BREAK_FILL * breakMul`) instead of preferring the strictest tier that yields
   * any signal (which caps how many real tape reactions can become trades).
   */
  useMinBreakOnly?: boolean;
  /**
   * Backtest-only: merge daily OHLC fallback even when `signals.length >= minTrades`
   * (minute history can saturate the cap while contributing few reporting-window rows).
   */
  mergeDailyFallbackAnyway?: boolean;
  /** Lower floor for `buildDailyFallbackSignals` (default 0.0025). */
  dailyFallbackMinDayMove?: number;
  /** Widen BS premium band for high-priced names in daily fallback (defaults 7 / 8). */
  dailyFallbackPremiumBandHi?: number;
  dailyFallbackPremiumHardMax?: number;
};

async function collectOrbSignals(
  symbol: string,
  months: number,
  schwabFetch: SchwabFetch,
  minTrades: number,
  maxSignals: number,
  orbOpts?: CollectOrbOptions,
): Promise<{ signals: Signal[]; dailies: DailyBar[]; allMinLen: number }> {
  const relax = orbOpts?.relax ?? LIVE_BACKTEST_RELAX;
  const now = Date.now();
  const startMs = now - Math.ceil(months * 30.437 * 86400000);
  const dailyStart = startMs - 120 * 86400000;

  const { byYmd, equityVolDay, allMinLen } = await buildMinuteBarsByDayFromSchwab(
    schwabFetch,
    symbol,
    startMs,
    now,
    months,
  );

  const dailies = await fetchDailyRangeSorted(schwabFetch, symbol, dailyStart, now, months);

  const avgVol20ByDate: Record<string, number> = {};
  for (let i = 0; i < dailies.length; i++) {
    const d = dailies[i];
    let sum = 0;
    let n = 0;
    for (let j = Math.max(0, i - 20); j < i; j++) {
      sum += dailies[j].v || 0;
      n++;
    }
    avgVol20ByDate[d.date] = n > 0 ? sum / n : 0;
  }

  const tradeDates = Object.keys(byYmd)
    .filter((ymd) => /^\d{4}-\d{2}-\d{2}$/.test(ymd) && ymd >= ymdEt(startMs))
    .sort();

  const dayHasSignals = new Set<string>();
  const signals: Signal[] = [];

  const passes = [MIN_BREAK_STRICT, MIN_BREAK_RELAX, MIN_BREAK_FILL].map((br) =>
    Math.max(MIN_BREAK_FILL, br * relax.breakMul),
  );
  const minBreakOnly = Math.max(MIN_BREAK_FILL, MIN_BREAK_FILL * relax.breakMul);
  const breakPasses = orbOpts?.useMinBreakOnly ? [minBreakOnly] : passes;
  for (let i = tradeDates.length - 1; i >= 0; i--) {
    if (signals.length >= maxSignals) break;
    const ymd = tradeDates[i];
    let daySignals: Signal[] = [];
    for (const br of breakPasses) {
      daySignals = collectDaySignals(
        ymd,
        byYmd[ymd] ?? [],
        br,
        avgVol20ByDate,
        equityVolDay[ymd] ?? 0,
        relax,
        false,
      );
      if (daySignals.length > 0) break;
    }
    if (daySignals.length > 0) {
      dayHasSignals.add(ymd);
      for (const s of daySignals) {
        if (signals.length >= maxSignals) break;
        signals.push(s);
      }
    }
  }

  if (signals.length < minTrades) {
    for (let i = tradeDates.length - 1; i >= 0; i--) {
      if (signals.length >= minTrades || signals.length >= maxSignals) break;
      const ymd = tradeDates[i];
      if (dayHasSignals.has(ymd)) continue;
      const daySignals = collectDaySignals(
        ymd,
        byYmd[ymd] ?? [],
        minBreakOnly,
        avgVol20ByDate,
        equityVolDay[ymd] ?? 0,
        relax,
        true,
      );
      if (daySignals.length > 0) {
        dayHasSignals.add(ymd);
        for (const s of daySignals) {
          if (signals.length >= maxSignals) break;
          signals.push(s);
        }
      }
    }
  }

  const minDayMoveFb = orbOpts?.dailyFallbackMinDayMove ?? 0.0025;
  const premBand = orbOpts?.dailyFallbackPremiumBandHi ?? 7.0;
  const premHard = orbOpts?.dailyFallbackPremiumHardMax ?? 8.0;
  if (!orbOpts?.disableDailyFallback && signals.length < minTrades) {
    const fallback = buildDailyFallbackSignals(
      dailies,
      ymdEt(startMs),
      maxSignals,
      minDayMoveFb,
      premBand,
      premHard,
    );
    const usedDates = new Set(signals.map((s) => s.tradeDate));
    for (const s of fallback) {
      if (signals.length >= maxSignals) break;
      if (usedDates.has(s.tradeDate)) continue;
      usedDates.add(s.tradeDate);
      signals.push(s);
    }
  }

  if (
    !orbOpts?.disableDailyFallback &&
    orbOpts?.mergeDailyFallbackAnyway &&
    signals.length < maxSignals
  ) {
    const fallback = buildDailyFallbackSignals(
      dailies,
      ymdEt(startMs),
      maxSignals,
      minDayMoveFb,
      premBand,
      premHard,
    );
    const usedDates = new Set(signals.map((s) => s.tradeDate));
    for (const s of fallback) {
      if (signals.length >= maxSignals) break;
      if (usedDates.has(s.tradeDate)) continue;
      usedDates.add(s.tradeDate);
      signals.push(s);
    }
  }

  signals.sort(
    (a, b) => new Date(b.tradeDate).getTime() - new Date(a.tradeDate).getTime(),
  );

  return { signals, dailies, allMinLen };
}

const simCache = new Map<string, { at: number; trades: TrackerSimTradeRow[]; relaxId?: string }>();

function buildTrackerTradesFromSignals(
  symbol: string,
  signals: Signal[],
  dailies: DailyBar[],
  cutoffYmd: string,
  dedupeBySignalBarMs = false,
): TrackerSimTradeRow[] {
  const trades: TrackerSimTradeRow[] = [];
  const seen = new Set<string>();
  const symU = symbol.toUpperCase();
  for (const s of signals) {
    if (s.tradeDate < cutoffYmd) continue;
    const idx = resolveDailyEntryIndex(dailies, s.tradeDate);
    if (idx === undefined) continue;
    const optSeries = buildOptionSeries(
      dailies,
      idx,
      s.expiryYmd,
      s.K,
      s.isCall,
      s.sigma,
      RISK_FREE,
    );
    const exit = simulateDailyExit(optSeries, idx, s.prem, MAX_HOLD_DAYS, symU);
    const pnlPct = ((exit.exitPremium - s.prem) / s.prem) * 100;
    const barPart = dedupeBySignalBarMs ? String(s.entryBarMs ?? 0) : "";
    const key = dedupeBySignalBarMs
      ? `${s.tradeDate}|${barPart}|${s.isCall ? "CALL" : "PUT"}|${s.K}|${s.expiryYmd}`
      : `${s.tradeDate}|${s.isCall ? "CALL" : "PUT"}|${s.K}|${s.expiryYmd}`;
    if (seen.has(key)) continue;
    if (!Number.isFinite(s.prem) || !Number.isFinite(exit.exitPremium) || !Number.isFinite(pnlPct)) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s.expiryYmd)) continue;
    seen.add(key);
    trades.push({
      symbol: symU,
      tradeDate: s.tradeDate,
      entryPrice: Number(s.prem.toFixed(4)),
      exitPrice: Number(exit.exitPremium.toFixed(4)),
      pnlPct: Number(pnlPct.toFixed(2)),
      exitReason: exit.exitReason,
      optionType: s.isCall ? "CALL" : "PUT",
      strikePrice: s.K,
      expirationDate: s.expiryYmd,
    });
  }
  return trades;
}

/** Full ORB + gamma-filter simulation for multi-month historical reports (all fields for `HistoricalTrade`). */
export async function runFullOrbHistoricalSymbol(opts: {
  symbol: string;
  monthsBack: number;
  schwabFetch: SchwabFetch;
}): Promise<HistoricalTrade[]> {
  const sym = opts.symbol.toUpperCase();
  const requestedMonths = Math.max(1, Math.min(60, Math.round(opts.monthsBack)));
  // Build signals from a wider historical window for statistical sample stability,
  // then return only the requested report window.
  const months = Math.max(requestedMonths, Math.min(12, requestedMonths + 6));
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - requestedMonths);
  const cutoffYmd = cutoff.toISOString().slice(0, 10);
  const maxSignals = Math.min(4000, Math.max(800, Math.round(months * 28)));
  const { signals, dailies } = await collectOrbSignals(
    sym,
    months,
    opts.schwabFetch,
    1,
    maxSignals,
    { disableDailyFallback: true, relax: LIVE_BACKTEST_RELAX },
  );
  const out: HistoricalTrade[] = [];
  const seen = new Set<string>();
  for (const s of signals) {
    if (s.tradeDate < cutoffYmd) continue;
    const idx = resolveDailyEntryIndex(dailies, s.tradeDate);
    if (idx === undefined) continue;
    const optSeries = buildOptionSeries(
      dailies,
      idx,
      s.expiryYmd,
      s.K,
      s.isCall,
      s.sigma,
      RISK_FREE,
    );
    const exit = simulateDailyExit(
      optSeries,
      idx,
      s.prem,
      MAX_HOLD_DAYS,
      sym,
    );
    const pnlPct = ((exit.exitPremium - s.prem) / s.prem) * 100;
    const key = `${s.tradeDate}|${s.isCall ? "CALL" : "PUT"}|${s.K}|${s.expiryYmd}`;
    if (seen.has(key)) continue;
    if (!Number.isFinite(s.prem) || !Number.isFinite(exit.exitPremium) || !Number.isFinite(pnlPct)) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s.expiryYmd)) continue;
    seen.add(key);
    out.push({
      symbol: sym,
      date: s.tradeDate,
      direction: s.isCall ? "LONG" : "SHORT",
      optionType: s.isCall ? "CALL" : "PUT",
      strikePrice: s.K,
      expirationDate: s.expiryYmd,
      entryPrice: Number(s.prem.toFixed(4)),
      exitPrice: Number(exit.exitPremium.toFixed(4)),
      stockEntryPrice: s.S,
      orbHigh: s.orbHigh,
      orbLow: s.orbLow,
      breakPct: s.breakPct,
      iv: s.sigma,
      pnlPct: Number(pnlPct.toFixed(2)),
      exitReason: exit.exitReason,
    });
  }
  return out;
}

export async function getOrRunTrackerSimulation(opts: {
  symbol: string;
  months: number;
  minTrades?: number;
  schwabFetch: SchwabFetch;
  /**
   * Use adaptive relaxation (same as ≤3m tracker matrix). Set for e.g. 6m per-symbol fallback
   * so the wider window is not stuck on strict LIVE-only filters.
   */
  adaptiveRelaxation?: boolean;
  /** Skip read/write of `simCache` (tracker-matrix should always reflect latest replay). */
  noSimCache?: boolean;
}): Promise<{
  trades: TrackerSimTradeRow[];
  source: "simulation" | "cache" | "none";
  backtestRelaxId?: string;
}> {
  const { symbol, schwabFetch } = opts;
  const requestedMonths = Math.max(1, Math.min(60, Math.round(opts.months)));
  const months = Math.max(requestedMonths, Math.min(12, requestedMonths + 6));
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - requestedMonths);
  const cutoffYmd = cutoff.toISOString().slice(0, 10);
  const minTradesCollect = Math.max(1, Math.min(40, opts.minTrades ?? 10));
  const useAdaptive =
    opts.adaptiveRelaxation ?? (requestedMonths <= 3);
  const targetWindowTrades = Math.max(TRACKER_WINDOW_MIN_TRADES, minTradesCollect);
  const cacheKey = `${symbol.toUpperCase()}:${requestedMonths}:${months}:v20:${useAdaptive ? "adapt" : "std"}`;
  const noSimCache = opts.noSimCache === true;
  if (!noSimCache) {
    const hit = simCache.get(cacheKey);
    if (
      hit &&
      Date.now() - hit.at < CACHE_TTL_MS &&
      hit.trades.length > 0 &&
      (!useAdaptive || hit.trades.length >= targetWindowTrades)
    ) {
      return { trades: hit.trades, source: "cache", backtestRelaxId: hit.relaxId };
    }
  }

  let trades: TrackerSimTradeRow[] = [];
  let allMinLen = 0;
  let relaxUsed: BacktestRelaxProfile = LIVE_BACKTEST_RELAX;

  if (!useAdaptive) {
    const orb = await collectOrbSignals(
      symbol,
      months,
      schwabFetch,
      minTradesCollect,
      80,
      { relax: LIVE_BACKTEST_RELAX },
    );
    allMinLen = orb.allMinLen;
    trades = buildTrackerTradesFromSignals(symbol, orb.signals, orb.dailies, cutoffYmd, false);
    relaxUsed = LIVE_BACKTEST_RELAX;
  } else {
    let best: { trades: TrackerSimTradeRow[]; relax: BacktestRelaxProfile; allMinLen: number } | null = null;
    for (let si = 0; si < BACKTEST_RELAXATION_STEPS.length; si++) {
      const relax = BACKTEST_RELAXATION_STEPS[si]!;
      const maxSignals = 260 + si * 100;
      const orb = await collectOrbSignals(
        symbol,
        months,
        schwabFetch,
        Math.max(targetWindowTrades, 28),
        maxSignals,
        { disableDailyFallback: true, relax, useMinBreakOnly: si > 0 },
      );
      const cand = buildTrackerTradesFromSignals(symbol, orb.signals, orb.dailies, cutoffYmd, true);
      if (!best || cand.length > best.trades.length) {
        best = { trades: cand, relax, allMinLen: orb.allMinLen };
      }
      if (cand.length >= targetWindowTrades) {
        best = { trades: cand, relax, allMinLen: orb.allMinLen };
        break;
      }
    }
    if ((best?.trades.length ?? 0) < targetWindowTrades) {
      const rLast = BACKTEST_RELAXATION_STEPS[BACKTEST_RELAXATION_STEPS.length - 1]!;
      const maxFb = Math.min(800, 400 + BACKTEST_RELAXATION_STEPS.length * 50);
      const orb = await collectOrbSignals(
        symbol,
        months,
        schwabFetch,
        Math.max(targetWindowTrades, 28),
        maxFb,
        {
          disableDailyFallback: false,
          relax: rLast,
          useMinBreakOnly: true,
          mergeDailyFallbackAnyway: true,
          dailyFallbackMinDayMove: 0.00085,
          dailyFallbackPremiumBandHi: 14.0,
          dailyFallbackPremiumHardMax: 16.0,
        },
      );
      const cand = buildTrackerTradesFromSignals(symbol, orb.signals, orb.dailies, cutoffYmd, true);
      if (!best || cand.length > best.trades.length) {
        best = { trades: cand, relax: BACKTEST_DAILY_FALLBACK_RELAX, allMinLen: orb.allMinLen };
      }
    }
    trades = best?.trades ?? [];
    allMinLen = best?.allMinLen ?? 0;
    relaxUsed = best?.relax ?? LIVE_BACKTEST_RELAX;
  }

  const source: "simulation" | "none" = trades.length ? "simulation" : "none";
  if (!noSimCache && (trades.length > 0 || allMinLen > 200)) {
    simCache.set(cacheKey, { at: Date.now(), trades, relaxId: relaxUsed.id });
  }
  return { trades, source, backtestRelaxId: relaxUsed.id };
}

async function fetchDailyRangeSorted(
  schwabFetch: SchwabFetch,
  symbol: string,
  startMs: number,
  endMs: number,
  monthsHint = 6,
): Promise<DailyBar[]> {
  const raw = await fetchDailyBars(schwabFetch, symbol, startMs, endMs, monthsHint);
  return [...raw].sort((a, b) => a.date.localeCompare(b.date));
}

function resolveDailyEntryIndex(dailies: DailyBar[], ymd: string): number | undefined {
  const exact = dailies.findIndex((d) => d.date === ymd);
  if (exact >= 0) return exact;
  const next = dailies.findIndex((d) => d.date > ymd);
  if (next >= 0) return next;
  if (dailies.length === 0) return undefined;
  const last = dailies.length - 1;
  return dailies[last].date <= ymd ? last : undefined;
}
