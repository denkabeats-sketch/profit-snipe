/**
 * Live-only ranking / throttle layer (does not change scanner qualification rules).
 *
 * Calibrated from fields already on each alert (same inputs the desk sees post-hoc):
 * - Higher gamma and 4–5/5 filter hits skew toward resolved winners in live book history.
 * - Notional and block-style volume vs OI line up with institutional flow prints.
 * - ORB break magnitude (spot past high/low) and mid-morning timing reduce opening noise.
 *
 * Top drivers (for tuning): filterHits, gamma, notional depth, volume/OI gap, ORB extension %, minutes since open.
 */
import { and, eq, gt, isNotNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "@shared/schema";
import { COND_GAMMA_MIN, COND_NOTIONAL_MIN, alertFilterHitCount } from "@shared/scanner-filters";

const { optionTrades } = schema;

type Db = NodePgDatabase<typeof schema>;

function toNum(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function minutesSinceMarketOpenEt(nowMs: number): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(nowMs));
  const h = parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
  const m = parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
  return (h - 9) * 60 + m - 30;
}

function scoreGamma(gamma: number): number {
  if (gamma <= 0) return 0;
  const t = COND_GAMMA_MIN;
  const span = 0.024;
  return Math.max(0, Math.min(100, ((gamma - t) / span) * 100));
}

function scoreFilterHits(hits: number): number {
  if (hits <= 2) return 25;
  if (hits === 3) return 52;
  if (hits === 4) return 78;
  return 100;
}

function scoreNotional(notional: number): number {
  const base = COND_NOTIONAL_MIN;
  return Math.max(0, Math.min(100, ((notional / base - 1) / 1.5) * 100));
}

function scoreVolOiRatio(volume: number, oi: number): number {
  if (oi <= 0) return 40;
  const r = volume / oi;
  return Math.max(0, Math.min(100, ((r - 1) / 3) * 100));
}

function scoreOrbExtension(
  spot: number,
  openingHigh: number,
  openingLow: number,
  isCall: boolean,
): number {
  if (!Number.isFinite(spot) || spot <= 0) return 0;
  if (isCall) {
    if (!(openingHigh > 0)) return 0;
    const pct = ((spot - openingHigh) / openingHigh) * 100;
    return Math.max(0, Math.min(100, (pct / 1.2) * 100));
  }
  if (!(openingLow > 0)) return 0;
  const pct = ((openingLow - spot) / openingLow) * 100;
  return Math.max(0, Math.min(100, (pct / 1.2) * 100));
}

function scoreTimeOfDay(minutesSinceOpen: number): number {
  if (minutesSinceOpen < 15) return 35;
  if (minutesSinceOpen < 45) return 55;
  if (minutesSinceOpen <= 210) return 100;
  if (minutesSinceOpen <= 360) return 72;
  return 48;
}

const W_GAMMA = 0.2;
const W_FILTERS = 0.3;
const W_NOTIONAL = 0.15;
const W_VOL_OI = 0.15;
const W_ORB = 0.15;
const W_TIME = 0.05;

export type RankLabel = "A+" | "A" | "B";

export function labelFromScore(score: number): RankLabel {
  if (score >= 83) return "A+";
  if (score >= 68) return "A";
  return "B";
}

export function computeLiveSignalScore(trade: {
  gamma: string | number;
  volume: number;
  openInterest: number;
  premium: string | number;
  filterHits?: number | null;
  stockPrice?: string | number | null;
  openingHigh?: string | number | null;
  openingLow?: string | number | null;
  optionType: string;
}, atMs: number): { score: number; label: RankLabel } {
  const gamma = toNum(trade.gamma);
  const volume = toNum(trade.volume);
  const oi = toNum(trade.openInterest);
  const prem = toNum(trade.premium);
  const spot = toNum(trade.stockPrice);
  const openingHigh = toNum(trade.openingHigh);
  const openingLow = toNum(trade.openingLow);
  const isCall = String(trade.optionType ?? "").toUpperCase().startsWith("C");

  let hits = trade.filterHits != null ? Number(trade.filterHits) : NaN;
  if (!Number.isFinite(hits)) {
    hits = alertFilterHitCount({
      orbBreakout: true,
      gamma,
      volume,
      openInterest: oi,
      premium: prem,
    });
  }

  const notional = volume * prem * 100;
  const sGamma = scoreGamma(gamma);
  const sHits = scoreFilterHits(hits);
  const sNotional = scoreNotional(notional);
  const sVolOi = scoreVolOiRatio(volume, oi);
  const sOrb = scoreOrbExtension(spot, openingHigh, openingLow, isCall);
  const sTime = scoreTimeOfDay(minutesSinceMarketOpenEt(atMs));

  const score = Math.round(
    W_GAMMA * sGamma +
      W_FILTERS * sHits +
      W_NOTIONAL * sNotional +
      W_VOL_OI * sVolOi +
      W_ORB * sOrb +
      W_TIME * sTime,
  );
  const clamped = Math.max(0, Math.min(100, score));
  return { score: clamped, label: labelFromScore(clamped) };
}

export async function countRankedAlertsEtDate(db: Db, etDate: string): Promise<number> {
  const [row] = await db
    .select({ c: sql<number>`count(*)::int` })
    .from(optionTrades)
    .where(
      and(
        sql`DATE(timezone('America/New_York', ${optionTrades.timestamp})) = ${etDate}`,
        isNotNull(optionTrades.rankScore),
      ),
    );
  return Number(row?.c ?? 0);
}

let adaptiveFloor = Math.max(
  40,
  Math.min(90, parseInt(process.env.LIVE_RANK_MIN_SCORE ?? "60", 10) || 60),
);
let lastAdaptiveEtDate = "";

const MAX_PER_DAY = Math.max(10, Math.min(80, parseInt(process.env.LIVE_RANK_MAX_PER_DAY ?? "25", 10) || 25));
const MIN_TARGET = Math.max(5, Math.min(MAX_PER_DAY, parseInt(process.env.LIVE_RANK_MIN_TARGET ?? "15", 10) || 15));

async function countYesterdayRanked(db: Db, etYesterday: string): Promise<number> {
  const [row] = await db
    .select({ c: sql<number>`count(*)::int` })
    .from(optionTrades)
    .where(
      and(
        sql`DATE(timezone('America/New_York', ${optionTrades.timestamp})) = ${etYesterday}`,
        isNotNull(optionTrades.rankScore),
      ),
    );
  return Number(row?.c ?? 0);
}

function etYesterdayFrom(etToday: string): string {
  const [y, mo, d] = etToday.split("-").map((x) => parseInt(x, 10));
  const u = Date.UTC(y, mo - 1, d);
  const prev = new Date(u - 86400000);
  const yy = prev.getUTCFullYear();
  const mm = String(prev.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(prev.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

async function rollAdaptiveIfNewEtDay(db: Db, etToday: string): Promise<void> {
  if (etToday === lastAdaptiveEtDate) return;
  if (lastAdaptiveEtDate) {
    const yday = etYesterdayFrom(etToday);
    try {
      const n = await countYesterdayRanked(db, yday);
      if (n < MIN_TARGET) adaptiveFloor = Math.max(45, adaptiveFloor - 2);
      else if (n >= MAX_PER_DAY) adaptiveFloor = Math.min(88, adaptiveFloor + 2);
    } catch {
      /* ignore */
    }
  }
  lastAdaptiveEtDate = etToday;
}

export type RankEmitDecision =
  | { ok: true; floor: number; sentToday: number }
  | { ok: false; reason: "daily_cap" | "below_floor"; floor: number; sentToday: number };

/** @deprecated Prefer getRankThrottleContext + buffer selection; kept for tests / callers. */
export async function decideLiveRankEmit(db: Db, etToday: string, score: number, atMs: number): Promise<RankEmitDecision> {
  if (process.env.LIVE_RANK_DISABLED === "1") {
    return { ok: true, floor: 0, sentToday: 0 };
  }

  const ctx = await getRankThrottleContext(db, etToday, atMs);
  if (ctx.dailyBlocked) {
    return { ok: false, reason: "daily_cap", floor: ctx.floor, sentToday: ctx.sentToday };
  }
  if (score < ctx.floor) {
    return { ok: false, reason: "below_floor", floor: ctx.floor, sentToday: ctx.sentToday };
  }
  return { ok: true, floor: ctx.floor, sentToday: ctx.sentToday };
}

export type RankThrottleContext = {
  floor: number;
  sentToday: number;
  dailyBlocked: boolean;
};

/**
 * Daily cap + adaptive floor (+ tightens after 20/23 sends). No early-session floor drop —
 * selection is relative to buffered peers (best score first).
 */
export async function getRankThrottleContext(db: Db, etToday: string, _atMs: number): Promise<RankThrottleContext> {
  if (process.env.LIVE_RANK_DISABLED === "1") {
    return { floor: 0, sentToday: 0, dailyBlocked: false };
  }

  await rollAdaptiveIfNewEtDay(db, etToday);

  const sentToday = await countRankedAlertsEtDate(db, etToday);

  if (sentToday >= MAX_PER_DAY) {
    return { floor: adaptiveFloor, sentToday, dailyBlocked: true };
  }

  let floor = adaptiveFloor;
  if (sentToday >= 20) floor += 4;
  if (sentToday >= 23) floor += 6;
  floor = Math.max(44, Math.min(94, floor));

  return { floor, sentToday, dailyBlocked: false };
}

// ---------------------------------------------------------------------------
// Rolling buffer: compare qualified signals in a window; emit best, not first.
// ---------------------------------------------------------------------------

export type BufferedLiveTrade = {
  trade: {
    symbol: string;
    strikePrice: string;
    expirationDate: string;
    optionType: string;
    volume: number;
    openInterest: number;
    impliedVolatility: string;
    gamma: string;
    premium: string;
    tradeType: string;
    stockPrice: string;
    openingHigh: string;
    openingLow: string;
    filterHits?: number;
  };
  score: number;
  label: RankLabel;
  queuedAt: number;
};

const liveSignalBuffer: BufferedLiveTrade[] = [];
const hourlyRankEmitAt: number[] = [];

const MAX_PER_HOUR = Math.max(1, Math.min(8, parseInt(process.env.LIVE_RANK_MAX_PER_HOUR ?? "2", 10) || 2));

// Daily capital gate: `getDailyCapitalUsedUsd` + `checkLiveCapitalBudget` (buffer pick + immediate rank path in routes).
/** Hard daily debit cap (1 contract per alert: premium × 100). Env: DAILY_CAPITAL_LIMIT_USD */
const DAILY_CAPITAL_LIMIT_USD = Math.max(
  500,
  parseInt(process.env.DAILY_CAPITAL_LIMIT_USD ?? "10000", 10) || 10_000,
);
/** When remaining budget (before candidate) is below this fraction of limit, require min score. */
const CAPITAL_RESERVE_FRAC = Math.min(
  0.5,
  Math.max(0.05, parseFloat(process.env.CAPITAL_RESERVE_FRAC ?? "0.3") || 0.3),
);
const CAPITAL_TAIL_MIN_SCORE = Math.max(
  50,
  Math.min(100, parseInt(process.env.CAPITAL_TAIL_MIN_SCORE ?? "75", 10) || 75),
);

/** One long contract: debit = premium (per share) × 100. Live alerts are SINGLE; spreads use same sizing if added later. */
export function estimateLiveTradeCapitalUsd(trade: { premium: string | number }): number {
  const p = Number(trade.premium);
  if (!Number.isFinite(p) || p <= 0) return 0;
  return Math.round(p * 100 * 100) / 100;
}

export async function getDailyCapitalUsedUsd(db: Db, etDate: string): Promise<number> {
  const [row] = await db
    .select({
      s: sql<number>`coalesce(sum((${optionTrades.premium})::numeric * 100), 0)::float`,
    })
    .from(optionTrades)
    .where(
      and(
        sql`DATE(timezone('America/New_York', ${optionTrades.timestamp})) = ${etDate}`,
        isNotNull(optionTrades.rankScore),
      ),
    );
  return Number(row?.s ?? 0);
}

export type CapitalGateResult = {
  ok: boolean;
  used: number;
  cost: number;
  remaining: number;
  reason?: "daily_capital_cap" | "capital_reserve_score";
};

/**
 * Enforce ~$10k/day debit (1 contract). When budget left is tight, only higher scores may send (no scoring formula change).
 */
export async function checkLiveCapitalBudget(
  db: Db,
  etDate: string,
  trade: { premium: string | number },
  score: number,
): Promise<CapitalGateResult> {
  if (process.env.CAPITAL_LIMIT_DISABLED === "1") {
    const used = await getDailyCapitalUsedUsd(db, etDate);
    const cost = estimateLiveTradeCapitalUsd(trade);
    return { ok: true, used, cost, remaining: Math.max(0, DAILY_CAPITAL_LIMIT_USD - used) };
  }

  const used = await getDailyCapitalUsedUsd(db, etDate);
  const cost = estimateLiveTradeCapitalUsd(trade);
  const remainingBefore = Math.max(0, DAILY_CAPITAL_LIMIT_USD - used);

  if (cost <= 0) {
    return { ok: false, used, cost, remaining: remainingBefore, reason: "daily_capital_cap" };
  }

  if (remainingBefore < DAILY_CAPITAL_LIMIT_USD * CAPITAL_RESERVE_FRAC && score < CAPITAL_TAIL_MIN_SCORE) {
    console.log(
      `💵 Capital reserve: skip score=${score} (need ≥${CAPITAL_TAIL_MIN_SCORE} when remaining <$${(DAILY_CAPITAL_LIMIT_USD * CAPITAL_RESERVE_FRAC).toFixed(0)}) | used=$${used.toFixed(0)} cost=$${cost.toFixed(0)} remaining=$${remainingBefore.toFixed(0)}`,
    );
    return { ok: false, used, cost, remaining: remainingBefore, reason: "capital_reserve_score" };
  }

  if (used + cost > DAILY_CAPITAL_LIMIT_USD) {
    console.log(
      `💵 Capital cap: skip | tradeCost=$${cost.toFixed(0)} dailyCapitalUsed=$${used.toFixed(0)} remaining=$${remainingBefore.toFixed(0)} limit=$${DAILY_CAPITAL_LIMIT_USD}`,
    );
    return { ok: false, used, cost, remaining: remainingBefore, reason: "daily_capital_cap" };
  }

  const remainingAfter = remainingBefore - cost;
  console.log(
    `💵 Capital OK | tradeCost=$${cost.toFixed(0)} dailyCapitalUsed=$${used.toFixed(0)} remainingAfter=$${remainingAfter.toFixed(0)} limit=$${DAILY_CAPITAL_LIMIT_USD} score=${score}`,
  );
  return { ok: true, used, cost, remaining: remainingAfter };
}

function parseBufferWindowMs(): number {
  const raw = parseInt(process.env.LIVE_RANK_BUFFER_WINDOW_MS ?? "", 10);
  const ms = Number.isFinite(raw) && raw > 0 ? raw : 10 * 60 * 1000;
  return Math.max(5 * 60 * 1000, Math.min(15 * 60 * 1000, ms));
}

function parseMinBufferAgeMs(windowMs: number): number {
  const raw = parseInt(process.env.LIVE_RANK_MIN_BUFFER_AGE_MS ?? "", 10);
  const ms = Number.isFinite(raw) && raw > 0 ? raw : 2 * 60 * 1000;
  return Math.max(30_000, Math.min(Math.floor(windowMs * 0.9), ms));
}

function pruneHourlyEmits(nowMs: number): void {
  const cutoff = nowMs - 60 * 60 * 1000;
  while (hourlyRankEmitAt.length && hourlyRankEmitAt[0]! < cutoff) {
    hourlyRankEmitAt.shift();
  }
}

export function canEmitWithinHourlyCap(nowMs: number): boolean {
  pruneHourlyEmits(nowMs);
  return hourlyRankEmitAt.length < MAX_PER_HOUR;
}

export function recordHourlyRankEmit(nowMs: number): void {
  hourlyRankEmitAt.push(nowMs);
  pruneHourlyEmits(nowMs);
}

export function enqueueLiveSignalBuffer(
  trade: BufferedLiveTrade["trade"],
  score: number,
  label: RankLabel,
  queuedAt: number,
): void {
  liveSignalBuffer.push({ trade, score, label, queuedAt });
}

export function getLiveBufferStats(): { size: number; maxScore: number | null } {
  if (liveSignalBuffer.length === 0) return { size: 0, maxScore: null };
  let m = -1;
  for (const b of liveSignalBuffer) {
    if (b.score > m) m = b.score;
  }
  return { size: liveSignalBuffer.length, maxScore: m < 0 ? null : m };
}

/**
 * Prune by age, dedupe by symbol (keep best score; tie → newer queue time).
 * Among entries at least MIN_AGE old, pick highest score ≥ floor that passes DB cooldown.
 * At most one emit per call (~2/hour + daily cap enforced by caller context).
 */
export type SelectedBufferedSignal = {
  trade: BufferedLiveTrade["trade"];
  score: number;
  label: RankLabel;
  capital: { used: number; cost: number; remaining: number };
};

export async function selectBestBufferedSignal(
  db: Db,
  etToday: string,
  nowMs: number,
  cooldownMs: number,
): Promise<SelectedBufferedSignal | null> {
  if (process.env.LIVE_RANK_DISABLED === "1") return null;

  const windowMs = parseBufferWindowMs();
  const minAgeMs = parseMinBufferAgeMs(windowMs);
  const windowCutoff = nowMs - windowMs;

  for (let i = liveSignalBuffer.length - 1; i >= 0; i--) {
    if (liveSignalBuffer[i]!.queuedAt < windowCutoff) {
      liveSignalBuffer.splice(i, 1);
    }
  }

  const bySymbol = new Map<string, BufferedLiveTrade>();
  for (const b of liveSignalBuffer) {
    const sym = b.trade.symbol;
    const prev = bySymbol.get(sym);
    if (!prev || b.score > prev.score || (b.score === prev.score && b.queuedAt > prev.queuedAt)) {
      bySymbol.set(sym, b);
    }
  }

  const matured = [...bySymbol.values()].filter((b) => nowMs - b.queuedAt >= minAgeMs);
  if (matured.length === 0) return null;

  const ctx = await getRankThrottleContext(db, etToday, nowMs);
  if (ctx.dailyBlocked) return null;
  if (!canEmitWithinHourlyCap(nowMs)) return null;

  matured.sort((a, b) => b.score - a.score || b.queuedAt - a.queuedAt);

  const cooldownCutoff = new Date(nowMs - cooldownMs);

  for (const c of matured) {
    if (c.score < ctx.floor) continue;

    const recent = await db
      .select({ id: optionTrades.id })
      .from(optionTrades)
      .where(and(eq(optionTrades.symbol, c.trade.symbol), gt(optionTrades.timestamp, cooldownCutoff)))
      .limit(1);

    if (recent.length > 0) continue;

    const capital = await checkLiveCapitalBudget(db, etToday, c.trade, c.score);
    if (!capital.ok) continue;

    for (let i = liveSignalBuffer.length - 1; i >= 0; i--) {
      if (liveSignalBuffer[i]!.trade.symbol === c.trade.symbol) {
        liveSignalBuffer.splice(i, 1);
      }
    }

    return {
      trade: c.trade,
      score: c.score,
      label: c.label,
      capital: { used: capital.used, cost: capital.cost, remaining: capital.remaining },
    };
  }

  return null;
}
