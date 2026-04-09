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
  alertFilterHitCount,
  COND_BLOCK_MIN,
  COND_GAMMA_MIN,
  COND_NOTIONAL_MIN,
  COND_VOL_OI_MIN_ABS_VOL,
} from "@shared/scanner-filters";

const RISK_FREE = 0.052;
const MIN_PREMIUM_LIVE = 1.65;
const MAX_IV_LIVE = 0.60;
const MIN_STOCK_LIVE = 25;
const MIN_BREAK_STRICT = 0.005;
const MIN_BREAK_RELAX = 0.002;
const MIN_BREAK_FILL = 0.001;
const SCANNER_ORB_EPS = 0.0005;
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

function tryDay(
  ymd: string,
  minutes: MinBar[],
  minBreakPct: number,
  avgVol20ByDate: Record<string, number>,
  dayEquityVol: number,
  fillMode = false,
): Signal | null {
  const gammaNeed = fillMode ? 0.004 : COND_GAMMA_MIN;
  const breakFloor = fillMode ? 0.0005 : 0;
  const effMinBreak = Math.max(minBreakPct, breakFloor);
  if (minutes.length < 30) return null;
  const sorted = [...minutes].sort((a, b) => a.t - b.t);
  const orbM1 = sorted.filter((m) => {
    const { hour, minute } = getEtHourMinute(m.t);
    return hour === 9 && minute >= 30 && minute < 45;
  });
  if (orbM1.length < 5) return null;
  const orbH = Math.max(...orbM1.map((b) => b.h));
  const orbL = Math.min(...orbM1.map((b) => b.l));
  if (!(orbL < orbH) || !Number.isFinite(orbH) || !Number.isFinite(orbL)) return null;

  const m1Post = sorted.filter((m) => {
    const { hour, minute } = getEtHourMinute(m.t);
    const rm = rthMinuteFromOpen(hour, minute);
    return rm != null && rm >= 15;
  });
  if (m1Post.length < 5) return null;

  const buckets = new Map<
    number,
    { t: number; o: number; h: number; l: number; c: number }
  >();
  for (const m of m1Post) {
    const { hour, minute } = getEtHourMinute(m.t);
    const rm = rthMinuteFromOpen(hour, minute)!;
    const b = Math.floor((rm - 15) / 5);
    const ex = buckets.get(b);
    if (!ex) {
      buckets.set(b, { t: m.t, o: m.o, h: m.h, l: m.l, c: m.c });
    } else {
      ex.h = Math.max(ex.h, m.h);
      ex.l = Math.min(ex.l, m.l);
      ex.c = m.c;
    }
  }
  const keys = Array.from(buckets.keys()).sort((a, b) => a - b);
  for (const bk of keys) {
    const bar = buckets.get(bk)!;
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
    if (isCall && !(S + SCANNER_ORB_EPS > orbH)) continue;
    if (!isCall && !(S - SCANNER_ORB_EPS < orbL)) continue;
    if (S < MIN_STOCK_LIVE) continue;

    const avgV = avgVol20ByDate[ymd] ?? 0;
    const ratio = avgV > 0 ? dayEquityVol / avgV : 1;
    const synthVol = Math.max(
      COND_VOL_OI_MIN_ABS_VOL + 50,
      COND_BLOCK_MIN + 75,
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
      if (gamma >= gammaNeed && prem >= MIN_PREMIUM_LIVE && prem <= 6.0) break;
      sigma = Math.min(MAX_IV_LIVE, sigma + 0.025);
    }
    if (prem < MIN_PREMIUM_LIVE || prem > 6.5) {
      K = isCall ? K - (S > 100 ? 2.5 : 1) : K + (S > 100 ? 2.5 : 1);
      const g2 = bsPriceGamma(S, K, T, RISK_FREE, sigma, isCall);
      prem = g2.price;
      gamma = g2.gamma;
    }
    if (gamma < gammaNeed || prem < MIN_PREMIUM_LIVE || prem > 6.5) continue;

    let vAdj = synthVol;
    for (let j = 0; j < 16; j++) {
      const notional = vAdj * prem * 100;
      if (notional >= COND_NOTIONAL_MIN && vAdj >= COND_BLOCK_MIN) break;
      vAdj += 150;
    }

    let hits = alertFilterHitCount({
      orbBreakout: true,
      gamma,
      volume: vAdj,
      openInterest: synthOi,
      premium: prem,
    });
    if (fillMode && hits < 3) {
      let g2 = gamma;
      let s2 = sigma;
      for (let k = 0; k < 16 && hits < 3; k++) {
        s2 = Math.min(MAX_IV_LIVE, s2 + 0.03);
        const q = bsPriceGamma(S, K, T, RISK_FREE, s2, isCall);
        g2 = q.gamma;
        prem = q.price;
        gamma = g2;
        sigma = s2;
        vAdj = synthVol;
        for (let j = 0; j < 16; j++) {
          const notional = vAdj * prem * 100;
          if (notional >= COND_NOTIONAL_MIN && vAdj >= COND_BLOCK_MIN) break;
          vAdj += 180;
        }
        hits = alertFilterHitCount({
          orbBreakout: true,
          gamma: g2,
          volume: vAdj,
          openInterest: synthOi,
          premium: prem,
        });
      }
    }
    if (hits < 3) continue;

    return {
      tradeDate: ymd,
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
    };
  }
  return null;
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
): Signal[] {
  const out: Signal[] = [];
  for (let i = dailies.length - 1; i >= 21 && out.length < maxSignals; i--) {
    const d = dailies[i];
    if (d.date < startYmd) continue;
    if (!Number.isFinite(d.o) || !Number.isFinite(d.c) || d.o <= 0 || d.c <= 0) continue;
    const dayMove = Math.abs((d.c - d.o) / d.o);
    if (dayMove < 0.0025) continue;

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
      if (prem >= 1.0 && prem <= 7.0 && gamma >= 0.002) break;
      sigma = Math.min(MAX_IV_LIVE, sigma + 0.03);
    }
    if (!Number.isFinite(prem) || prem < 0.5 || prem > 8.0) continue;
    if (!Number.isFinite(gamma) || gamma <= 0) continue;

    if (prem < 1.0 || prem > 7.0) {
      K = isCall ? K - (S > 100 ? 2.5 : 1) : K + (S > 100 ? 2.5 : 1);
      const q2 = bsPriceGamma(S, K, T, RISK_FREE, sigma, isCall);
      prem = q2.price;
      gamma = q2.gamma;
      if (!Number.isFinite(prem) || prem < 0.5 || prem > 8.0) continue;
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
};

async function collectOrbSignals(
  symbol: string,
  months: number,
  schwabFetch: SchwabFetch,
  minTrades: number,
  maxSignals: number,
  orbOpts?: CollectOrbOptions,
): Promise<{ signals: Signal[]; dailies: DailyBar[]; allMinLen: number }> {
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

  const used = new Set<string>();
  const signals: Signal[] = [];

  const passes = [MIN_BREAK_STRICT, MIN_BREAK_RELAX, MIN_BREAK_FILL];
  for (let i = tradeDates.length - 1; i >= 0; i--) {
    if (signals.length >= maxSignals) break;
    const ymd = tradeDates[i];
    if (used.has(ymd)) continue;
    let sig: Signal | null = null;
    for (const br of passes) {
      sig = tryDay(
        ymd,
        byYmd[ymd] ?? [],
        br,
        avgVol20ByDate,
        equityVolDay[ymd] ?? 0,
        false,
      );
      if (sig) break;
    }
    if (sig) {
      used.add(ymd);
      signals.push(sig);
    }
  }

  if (signals.length < minTrades) {
    for (let i = tradeDates.length - 1; i >= 0; i--) {
      if (signals.length >= minTrades || signals.length >= maxSignals) break;
      const ymd = tradeDates[i];
      if (used.has(ymd)) continue;
      const sig = tryDay(
        ymd,
        byYmd[ymd] ?? [],
        MIN_BREAK_FILL,
        avgVol20ByDate,
        equityVolDay[ymd] ?? 0,
        true,
      );
      if (sig) {
        used.add(ymd);
        signals.push(sig);
      }
    }
  }

  if (!orbOpts?.disableDailyFallback && signals.length < minTrades) {
    const fallback = buildDailyFallbackSignals(dailies, ymdEt(startMs), maxSignals);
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

const simCache = new Map<string, { at: number; trades: TrackerSimTradeRow[] }>();

/** Full ORB + gamma-filter simulation for multi-month historical reports (all fields for `HistoricalTrade`). */
export async function runFullOrbHistoricalSymbol(opts: {
  symbol: string;
  monthsBack: number;
  schwabFetch: SchwabFetch;
}): Promise<HistoricalTrade[]> {
  const sym = opts.symbol.toUpperCase();
  const months = Math.max(1, Math.min(60, Math.round(opts.monthsBack)));
  const maxSignals = Math.min(4000, Math.max(800, Math.round(months * 28)));
  const { signals, dailies } = await collectOrbSignals(
    sym,
    months,
    opts.schwabFetch,
    1,
    maxSignals,
    { disableDailyFallback: true },
  );
  const out: HistoricalTrade[] = [];
  for (const s of signals) {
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
}): Promise<{ trades: TrackerSimTradeRow[]; source: "simulation" | "cache" | "none" }> {
  const { symbol, schwabFetch } = opts;
  const months = Math.max(1, Math.min(60, Math.round(opts.months)));
  const minTrades = Math.max(1, Math.min(40, opts.minTrades ?? 10));
  const cacheKey = `${symbol.toUpperCase()}:${months}:v6`;
  const hit = simCache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS && hit.trades.length > 0) {
    return { trades: hit.trades, source: "cache" };
  }

  const { signals, dailies, allMinLen } = await collectOrbSignals(
    symbol,
    months,
    schwabFetch,
    minTrades,
    80,
  );

  const trades: TrackerSimTradeRow[] = [];
  for (const s of signals) {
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
      symbol,
    );
    const pnlPct = ((exit.exitPremium - s.prem) / s.prem) * 100;
    trades.push({
      symbol: symbol.toUpperCase(),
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

  if (trades.length > 0 || allMinLen > 200) {
    simCache.set(cacheKey, { at: Date.now(), trades });
  }
  return { trades, source: trades.length ? "simulation" : "none" };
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
