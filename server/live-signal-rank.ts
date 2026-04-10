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
import { and, isNotNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "@shared/schema";

const { optionTrades } = schema;
import { COND_GAMMA_MIN, COND_NOTIONAL_MIN, alertFilterHitCount } from "@shared/scanner-filters";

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

export async function decideLiveRankEmit(db: Db, etToday: string, score: number, atMs: number): Promise<RankEmitDecision> {
  if (process.env.LIVE_RANK_DISABLED === "1") {
    return { ok: true, floor: 0, sentToday: 0 };
  }

  await rollAdaptiveIfNewEtDay(db, etToday);

  const sentToday = await countRankedAlertsEtDate(db, etToday);

  if (sentToday >= MAX_PER_DAY) {
    return { ok: false, reason: "daily_cap", floor: adaptiveFloor, sentToday };
  }

  let floor = adaptiveFloor;
  if (sentToday >= 20) floor += 4;
  if (sentToday >= 23) floor += 6;
  const mins = minutesSinceMarketOpenEt(atMs);
  if (sentToday < 8 && mins < 180) floor -= 6;
  floor = Math.max(44, Math.min(94, floor));

  if (score < floor) {
    return { ok: false, reason: "below_floor", floor, sentToday };
  }

  return { ok: true, floor, sentToday };
}
