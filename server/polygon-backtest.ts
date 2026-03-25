import dotenv from "dotenv";
import {
  COND_GAMMA_MIN,
  COND_NOTIONAL_MIN,
  COND_BLOCK_MIN,
  contractPassesVolOiFilter,
  conditionsMet,
} from "@shared/scanner-filters";

dotenv.config();

const POLYGON_KEY = process.env.POLYGON_API_KEY ?? "";

if (!POLYGON_KEY) {
  console.warn("[polygon-backtest] POLYGON_API_KEY is missing – backtest will fail without it.");
}

interface DailyStockBar {
  t: number; // ms
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

interface DailyOptionBar {
  t: number; // ms
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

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

/**
 * Simple helper: yyyy-mm-dd from ms.
 */
function ymd(t: number): string {
  const d = new Date(t);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * OCC ticker builder, same as live.
 */
function buildOccTicker(symbol: string, strike: number, expiry: string, optionType: "CALL" | "PUT"): string {
  const d = new Date(expiry + "T12:00:00");
  const y = String(d.getFullYear()).slice(-2);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const cp = optionType === "CALL" ? "C" : "P";
  const strStrike = String(Math.round(strike * 1000)).padStart(8, "0");
  return `O:${symbol}${y}${m}${day}${cp}${strStrike}`;
}

/**
 * Fetch daily stock bars from Polygon for 3 months.
 */
async function fetchStockHistory(symbol: string, from: string, to: string): Promise<DailyStockBar[]> {
  const url = new URL(`https://api.polygon.io/v2/aggs/ticker/${symbol}/range/1/day/${from}/${to}`);
  url.searchParams.set("adjusted", "true");
  url.searchParams.set("sort", "asc");
  url.searchParams.set("limit", "5000");
  url.searchParams.set("apiKey", POLYGON_KEY);
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Polygon stock agg error ${symbol}: ${res.status}`);
  const json = await res.json() as any;
  if (!json.results) return [];
  return json.results.map((r: any) => ({
    t: r.t,
    o: r.o,
    h: r.h,
    l: r.l,
    c: r.c,
    v: r.v,
  }));
}

/**
 * Fetch daily option bars for a specific OCC contract.
 */
async function fetchOptionHistory(ticker: string, from: string, to: string): Promise<DailyOptionBar[]> {
  const url = new URL(`https://api.polygon.io/v2/aggs/ticker/${ticker}/range/1/day/${from}/${to}`);
  url.searchParams.set("adjusted", "true");
  url.searchParams.set("sort", "asc");
  url.searchParams.set("limit", "5000");
  url.searchParams.set("apiKey", POLYGON_KEY);
  const res = await fetch(url.toString());
  if (!res.ok) return [];
  const json = await res.json() as any;
  if (!json.results) return [];
  return json.results.map((r: any) => ({
    t: r.t,
    o: r.o,
    h: r.h,
    l: r.l,
    c: r.c,
    v: r.v ?? 0,
  }));
}

function toQuoteNum(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function pickDebitPremium(snapshotRow: any): number {
  const q = snapshotRow?.last_quote ?? {};
  const bid = toQuoteNum(q.bid ?? q.bid_price ?? q.bp);
  const ask = toQuoteNum(q.ask ?? q.ask_price ?? q.ap);
  const lastTrade = toQuoteNum(snapshotRow?.last_trade?.price ?? snapshotRow?.last_trade?.p);
  const mid =
    Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0
      ? (bid + ask) / 2
      : NaN;

  const fmv = toQuoteNum(snapshotRow?.fmv);
  if (Number.isFinite(fmv) && fmv > 0) return fmv;

  // Use last trade if it sits inside bid/ask.
  if (
    Number.isFinite(lastTrade) &&
    lastTrade > 0 &&
    Number.isFinite(bid) &&
    Number.isFinite(ask) &&
    bid > 0 &&
    ask > 0 &&
    lastTrade >= bid &&
    lastTrade <= ask
  ) {
    return lastTrade;
  }

  // Wide-spread quotes: don't trust raw ask alone.
  if (Number.isFinite(ask) && ask > 0) {
    if (Number.isFinite(mid) && mid > 0 && Number.isFinite(bid) && bid > 0) {
      const spreadWide = (ask - bid) / mid;
      if (spreadWide > 0.45) {
        if (Number.isFinite(lastTrade) && lastTrade > 0) {
          return Math.min(ask, Math.max(lastTrade, mid));
        }
        return mid;
      }
    }
    if (Number.isFinite(lastTrade) && lastTrade > 0) {
      const hi = Math.max(ask, lastTrade);
      const lo = Math.min(ask, lastTrade);
      if (lo > 0 && hi / lo > 2.2) return lastTrade;
    }
    return ask;
  }

  return 0;
}

/**
 * Snapshot for a single OCC contract so we can apply the same
 * entry-quality filters (gamma/volume/OI/notional) used by live alerts.
 */
async function fetchOptionSnapshot(underlying: string, optionContract: string): Promise<{
  volume: number;
  openInterest: number;
  gamma: number;
  premium: number;
  impliedVolatility: number;
} | null> {
  if (!POLYGON_KEY) return null;
  const url = `https://api.polygon.io/v3/snapshot/options/${underlying}/${optionContract}?apiKey=${POLYGON_KEY}`;
  const res = await fetch(url, { headers: { "User-Agent": "GammaScout/1.0" } });
  if (!res.ok) return null;
  const json = await res.json() as any;
  const raw = json?.results;
  if (!raw) return null;
  const r = Array.isArray(raw) ? raw[0] : raw;
  if (!r) return null;

  const day = r?.day ?? {};
  const volume = day.volume ?? 0;
  const openInterest = r.open_interest ?? 0;
  const gamma = typeof r?.greeks?.gamma === "number" ? r.greeks.gamma : 0;

  let iv = r.implied_volatility;
  if (iv == null || typeof iv !== "number") iv = 0.25;
  if (iv > 1) iv = iv / 100;

  const premium = pickDebitPremium(r);

  return {
    volume: typeof volume === "number" ? volume : Number(volume ?? 0),
    openInterest: typeof openInterest === "number" ? openInterest : Number(openInterest ?? 0),
    gamma,
    premium,
    impliedVolatility: iv,
  };
}

/**
 * Very simple strike rounding helper – same idea as live.
 */
function roundStrike(price: number, isCall: boolean): number {
  const spacing = price < 50 ? 0.5 : price < 100 ? 1 : price < 200 ? 2.5 : price < 500 ? 5 : price < 1000 ? 10 : 25;
  const raw = isCall ? price * 1.005 : price * 0.995;
  return Math.round(raw / spacing) * spacing;
}

/**
 * Simple 3‑month, single‑symbol Polygon backtest starter.
 * - Uses daily close breakout vs open for entry (like ORB but on 1D).
 * - Uses option daily H/L/C for exits with 15 / 25 / 5 / -20 logic.
 */
export async function runPolygonBacktest(symbol: string, monthsBack = 3): Promise<PolygonBacktestResult> {
  if (!POLYGON_KEY) {
    throw new Error("POLYGON_API_KEY missing – set it in .env");
  }

  const toDate = new Date();
  const fromDate = new Date();
  fromDate.setMonth(fromDate.getMonth() - monthsBack);
  const fromStr = fromDate.toISOString().slice(0, 10);
  const toStr = toDate.toISOString().slice(0, 10);

  const stockBars = await fetchStockHistory(symbol, fromStr, toStr);
  if (stockBars.length === 0) {
    return { trades: [], totalTrades: 0 };
  }

  const trades: PolygonBacktestTrade[] = [];
  const ENTRY_DTE = 30;
  const BASE_TARGET = 0.15;
  const HIGH_TRIGGER = 0.25;
  const TRAIL_PCT = 0.05;

  // Entry-quality thresholds (match the live scanner style gating).
  const MIN_PREMIUM = 1.65;
  const MAX_PREMIUM = 6.00;
  const MIN_IV = 0.05;
  const MAX_IV = 0.60;
  const MAX_STRIKE_DIST = 0.15; // ATM-ish

  for (let i = 0; i < stockBars.length; i++) {
    const bar = stockBars[i];
    const date = ymd(bar.t);
    const o = bar.o;
    const c = bar.c;

    // simple breakout rule
    const upPct = (c - o) / o;
    const downPct = (o - c) / o;
    const minBreak = 0.004; // 0.4%

    let optionType: "CALL" | "PUT" | null = null;
    if (upPct >= minBreak) optionType = "CALL";
    else if (downPct >= minBreak) optionType = "PUT";

    if (!optionType) continue;

    const isCall = optionType === "CALL";
    const K = roundStrike(c, isCall);

    const expiry = new Date(date + "T12:00:00");
    expiry.setDate(expiry.getDate() + ENTRY_DTE);
    const expiryStr = expiry.toISOString().slice(0, 10);

    const occ = buildOccTicker(symbol, K, expiryStr, optionType);

    const optBars = await fetchOptionHistory(occ, date, expiryStr);
    if (optBars.length === 0) continue;

    const entryIdx = optBars.findIndex(b => ymd(b.t) === date);
    if (entryIdx === -1) continue;

    const entryPremium = optBars[entryIdx].c;
    const entryVolume = optBars[entryIdx].v ?? 0;
    if (entryPremium <= 0) continue;

    // Snapshot for quality gates that are not in the daily OHLC bars.
    const snap = await fetchOptionSnapshot(symbol, occ);
    if (!snap) continue;

    const { openInterest, gamma, impliedVolatility } = snap;

    const basicOk =
      entryPremium >= MIN_PREMIUM &&
      entryPremium <= MAX_PREMIUM &&
      Math.abs(K - c) / c <= MAX_STRIKE_DIST &&
      impliedVolatility >= MIN_IV &&
      impliedVolatility <= MAX_IV;
    if (!basicOk) continue;

    const score = {
      orb: true,
      highGamma: gamma >= COND_GAMMA_MIN,
      highVolOI: contractPassesVolOiFilter({ volume: entryVolume, openInterest }),
      highNotional: entryVolume * entryPremium * 100 >= COND_NOTIONAL_MIN,
      blockTrade: entryVolume >= COND_BLOCK_MIN,
    };

    if (!conditionsMet(score)) continue;

    let exitPremium = entryPremium;
    let exitReason: "PROFIT_TARGET" | "MAX_HOLD" = "MAX_HOLD";

    let peakPnl = 0;

    for (let d = entryIdx + 1; d < optBars.length; d++) {
      const ob = optBars[d];
      const fav = ob.h;
      const close = ob.c;

      const favPnl = (fav - entryPremium) / entryPremium;
      if (favPnl > peakPnl) peakPnl = favPnl;

      const currPnl = (close - entryPremium) / entryPremium;

      // high‑profit trailing regime
      if (peakPnl >= HIGH_TRIGGER) {
        if (currPnl <= peakPnl - TRAIL_PCT) {
          const realized = Math.max(HIGH_TRIGGER, currPnl);
          exitPremium = entryPremium * (1 + realized);
          exitReason = "PROFIT_TARGET";
          break;
        }
        continue;
      }

      // base target regime
      if (peakPnl >= BASE_TARGET && currPnl <= BASE_TARGET) {
        exitPremium = entryPremium * (1 + BASE_TARGET);
        exitReason = "PROFIT_TARGET";
        break;
      }

      // last day fallback – no stop, exit wherever it is (could be near 0)
      if (d === optBars.length - 1) {
        exitPremium = close;
        exitReason = "MAX_HOLD";
      }
    }

    const pnlPct = ((exitPremium - entryPremium) / entryPremium) * 100;

    trades.push({
      symbol,
      date,
      direction: isCall ? "LONG" : "SHORT",
      optionType,
      strikePrice: K,
      entryPrice: entryPremium,
      exitPrice: exitPremium,
      stockEntryPrice: c,
      pnlPct,
      exitReason,
    });
  }

  return { trades, totalTrades: trades.length };
}