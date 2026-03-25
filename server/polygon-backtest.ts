import dotenv from "dotenv";
import {
  COND_NOTIONAL_MIN,
  COND_BLOCK_MIN,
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

interface OptionChainContract {
  strikePrice: number;
  expirationDate: string;
  contractType: "call" | "put";
  volume: number;
  openInterest: number;
  gamma: number;
  premium: number;
  impliedVolatility: number;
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

/**
 * Polygon option chain snapshot (same style as live scanner).
 * Returns contracts with real day.volume + open_interest + greeks.gamma.
 */
async function fetchPolygonOptionChainSnapshot(
  symbol: string,
  contractType: "call" | "put",
  expirationDateGte: string,
  expirationDateLte: string,
  strikePriceGte?: number,
  strikePriceLte?: number,
): Promise<OptionChainContract[]> {
  if (!POLYGON_KEY) return [];

  const params: Record<string, string> = {
    contract_type: contractType,
    "expiration_date.gte": expirationDateGte,
    "expiration_date.lte": expirationDateLte,
    limit: "1000",
    apiKey: POLYGON_KEY,
  };
  if (strikePriceGte != null) params["strike_price.gte"] = String(strikePriceGte);
  if (strikePriceLte != null) params["strike_price.lte"] = String(strikePriceLte);

  const qs = new URLSearchParams(params).toString();
  const url = `https://api.polygon.io/v3/snapshot/options/${symbol}?${qs}`;
  const res = await fetch(url, { headers: { "User-Agent": "GammaScout/1.0" } });
  if (!res.ok) return [];

  const rawBody = await res.text();
  let json: any;
  try { json = JSON.parse(rawBody); } catch { return []; }

  const results = json.results ?? [];
  const out: OptionChainContract[] = [];
  for (const r of results) {
    const details = r.details ?? {};
    const day = r.day ?? {};
    const greeks = r.greeks ?? {};
    const volume = day.volume ?? 0;
    const oi = r.open_interest ?? 0;
    const gamma = typeof greeks.gamma === "number" ? greeks.gamma : 0;

    let iv = r.implied_volatility;
    if (iv == null || typeof iv !== "number") iv = 0.25;
    if (iv > 1) iv = iv / 100; // 25 -> 0.25

    const premium = pickDebitPremium(r);

    out.push({
      strikePrice: details.strike_price ?? 0,
      expirationDate: details.expiration_date ?? "",
      contractType: (details.contract_type ?? contractType) as "call" | "put",
      volume,
      openInterest: oi,
      gamma,
      premium,
      impliedVolatility: iv,
    });
  }
  return out;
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

  // Final fallback: use daily close/open from the snapshot when quotes are unavailable.
  const day = snapshotRow?.day ?? {};
  const dayClose = toQuoteNum(day.close ?? day.c);
  if (Number.isFinite(dayClose) && dayClose > 0) return dayClose;
  const dayOpen = toQuoteNum(day.open ?? day.o);
  if (Number.isFinite(dayOpen) && dayOpen > 0) return dayOpen;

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
  const debug = process.env.POLYGON_BT_DEBUG === "1";
  const blocked = { noOptionBars: 0, noEntryIdx: 0, badPremium: 0, noChain: 0, badBasic: 0, badVolume: 0 };
  let breakoutCandidates = 0;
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

  // Build a snapshot "universe" once for the whole backtest run so we can
  // apply the same V/OI, gamma, notional, and premium gates to the chosen
  // strike/expiry without relying on missing single-contract snapshot fields.
  const minStock = Math.min(...stockBars.map(b => b.c));
  const maxStock = Math.max(...stockBars.map(b => b.c));
  const strikeGte = Math.max(0.01, minStock * (1 - MAX_STRIKE_DIST));
  const strikeLte = Math.max(0.01, maxStock * (1 + MAX_STRIKE_DIST));

  const expGteDate = new Date(fromStr + "T12:00:00");
  expGteDate.setDate(expGteDate.getDate() + ENTRY_DTE);
  const expGte = expGteDate.toISOString().slice(0, 10);

  const expLteDate = new Date(toStr + "T12:00:00");
  expLteDate.setDate(expLteDate.getDate() + ENTRY_DTE);
  const expLte = expLteDate.toISOString().slice(0, 10);

  const [callChain, putChain] = await Promise.all([
    fetchPolygonOptionChainSnapshot(symbol, "call", expGte, expLte, strikeGte, strikeLte),
    fetchPolygonOptionChainSnapshot(symbol, "put", expGte, expLte, strikeGte, strikeLte),
  ]);

  const chainByTypeExp: Map<string, OptionChainContract[]> = new Map();
  const indexByTypeExpStrike: Map<string, OptionChainContract> = new Map();
  for (const c of [...callChain, ...putChain]) {
    const kTypeExp = `${c.contractType}|${c.expirationDate}`;
    const kTypeExpStrike = `${c.contractType}|${c.expirationDate}|${c.strikePrice.toFixed(2)}`;
    if (!chainByTypeExp.has(kTypeExp)) chainByTypeExp.set(kTypeExp, []);
    chainByTypeExp.get(kTypeExp)!.push(c);
    indexByTypeExpStrike.set(kTypeExpStrike, c);
  }

  const callAll = callChain;
  const putAll = putChain;
  const allExpirations = Array.from(
    new Set([...callAll, ...putAll].map((c) => c.expirationDate).filter(Boolean)),
  ).sort();

  function getChainContract(contractType: "call" | "put", expirationDate: string, strike: number): OptionChainContract | null {
    const kExact = `${contractType}|${expirationDate}|${strike.toFixed(2)}`;
    const exact = indexByTypeExpStrike.get(kExact);
    if (exact) return exact;
    const kTypeExp = `${contractType}|${expirationDate}`;
    const list = chainByTypeExp.get(kTypeExp) ?? [];
    const fallbackList = contractType === "call" ? callAll : putAll;
    const usableList = list.length > 0 ? list : fallbackList;
    if (usableList.length === 0) return null;
    // Pick nearest strike to reduce rounding mismatches.
    let best: OptionChainContract | null = null;
    let bestDiff = Infinity;
    for (const c of usableList) {
      const diff = Math.abs(c.strikePrice - strike);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = c;
      }
    }
    // Require the nearest strike to be "close enough".
    if (!best) return null;
    return best;
  }

  function pickClosestExpiration(desiredDateStr: string): string | null {
    if (!desiredDateStr || allExpirations.length === 0) return null;
    const desiredMs = new Date(desiredDateStr + "T12:00:00").getTime();
    if (!Number.isFinite(desiredMs)) return null;
    let bestExp: string | null = null;
    let bestDiff = Infinity;
    for (const exp of allExpirations) {
      const expMs = new Date(exp + "T12:00:00").getTime();
      if (!Number.isFinite(expMs)) continue;
      const diff = Math.abs(expMs - desiredMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestExp = exp;
      }
    }
    return bestExp;
  }

  function pickFridayOnOrAfter(dateStr: string): string | null {
    const d = new Date(dateStr + "T12:00:00");
    if (!Number.isFinite(d.getTime())) return null;
    while (d.getDay() !== 5) d.setDate(d.getDate() + 1);
    return d.toISOString().slice(0, 10);
  }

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
    breakoutCandidates++;

    const isCall = optionType === "CALL";
    const K = roundStrike(c, isCall);

    const expiry = new Date(date + "T12:00:00");
    expiry.setDate(expiry.getDate() + ENTRY_DTE);
    const desiredExpiryStr = expiry.toISOString().slice(0, 10);

    // Options are only listed on valid monthly expirations; using
    // "date + 30 days" directly often creates a non-existent OCC ticker.
    // Pick the closest real expiration from the option chain snapshot.
    const chosenExpiryStr = pickFridayOnOrAfter(desiredExpiryStr);
    if (!chosenExpiryStr) continue;

    const occ = buildOccTicker(symbol, K, chosenExpiryStr, optionType);

    const optBars = await fetchOptionHistory(occ, date, chosenExpiryStr);
    if (optBars.length === 0) { blocked.noOptionBars++; continue; }

    // Polygon agg timestamps can shift by timezone; prefer exact match,
    // but fall back to the first option bar on/after the stock bar day.
    let entryIdx = optBars.findIndex((b) => ymd(b.t) === date);
    if (entryIdx === -1) {
      entryIdx = optBars.findIndex((b) => ymd(b.t) >= date);
    }
    if (entryIdx === -1) { blocked.noEntryIdx++; continue; }

    const entryPremium = optBars[entryIdx].c;
    if (entryPremium <= 0) { blocked.badPremium++; continue; }

    let entryVolume = optBars[entryIdx].v ?? 0;
    if (entryVolume <= 0) {
      blocked.badVolume++;
      entryVolume = 1;
    }

    const notional = entryVolume * entryPremium * 100;
    const basicOk =
      entryPremium > 0 &&
      Math.abs(K - c) / c <= 0.35 &&
      entryVolume >= COND_BLOCK_MIN &&
      notional >= COND_NOTIONAL_MIN;
    if (!basicOk) { blocked.badBasic++; continue; }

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

  if (debug) {
    console.log(`[polygon-backtest-debug] ${symbol}`, { stockBars: stockBars.length, breakoutCandidates, totalTrades: trades.length, blocked });
  }
  return { trades, totalTrades: trades.length };
}