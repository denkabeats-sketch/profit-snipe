import { and, eq, gt, lt, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "@shared/schema";

const { optionTrades, backtestPositions } = schema;

type Db = NodePgDatabase<typeof schema>;

type LabeledTrade = {
  id: number;
  pnlPct: number;
  timestamp: Date;
  optionType: string;
  gamma: number;
  premium: number;
  volume: number;
  openInterest: number;
  impliedVolatility: number;
  filterHits: number;
  rankScore: number;
  stockPrice: number;
  openingHigh: number;
  openingLow: number;
};

type NumericStats = {
  mean: number;
  std: number;
};

type WinnerProfileModel = {
  winnerCount: number;
  loserCount: number;
  generatedAt: number;
  winners: Record<string, NumericStats>;
  losers: Record<string, NumericStats>;
  winnerWeekdayRate: number[];
  loserWeekdayRate: number[];
  winnerHourRate: Record<string, number>;
  loserHourRate: Record<string, number>;
};

const PROFILE_TTL_MS = 5 * 60_000;
const DEFAULT_MIN_SAMPLE = 80;
const DEFAULT_THRESHOLD = 62;
const WINNER_PROFILE_ENABLED_DEFAULT = "1";
let runtimeWinnerProfileEnabledOverride: boolean | null = null;

let profileCache: { expiresAt: number; model: WinnerProfileModel | null } = {
  expiresAt: 0,
  model: null,
};

function toNum(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function etHourWeekday(dt: Date): { hour: number; weekday: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    weekday: "short",
    hour12: false,
  });
  const parts = fmt.formatToParts(dt);
  const hour = parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
  const w = (parts.find((p) => p.type === "weekday")?.value ?? "Mon").toLowerCase();
  const map: Record<string, number> = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 0 };
  return { hour, weekday: map[w.slice(0, 3)] ?? 1 };
}

function etMinutesSinceOpen(dt: Date): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(dt);
  const hour = parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
  const minute = parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
  return (hour - 9) * 60 + minute - 30;
}

function spreadDistancePct(stockPrice: number, openingHigh: number, openingLow: number, isCall: boolean): number {
  if (!Number.isFinite(stockPrice) || stockPrice <= 0) return 0;
  if (isCall && openingHigh > 0) return Math.max(0, (stockPrice - openingHigh) / openingHigh);
  if (!isCall && openingLow > 0) return Math.max(0, (openingLow - stockPrice) / openingLow);
  return 0;
}

function hourBlock(hourEt: number): string {
  if (hourEt < 10) return "open";
  if (hourEt < 12) return "morning";
  if (hourEt < 14) return "midday";
  if (hourEt < 16) return "afternoon";
  return "other";
}

type FeatureVector = {
  rankScore: number;
  gamma: number;
  premium: number;
  volumeOi: number;
  filterHits: number;
  iv: number;
  orbExtension: number;
  minutesSinceOpen: number;
  callBias: number;
};

function vectorFromTrade(t: LabeledTrade): FeatureVector {
  const { hour } = etHourWeekday(t.timestamp);
  const minutesSinceOpen = etMinutesSinceOpen(t.timestamp);
  const isCall = String(t.optionType ?? "").toUpperCase().startsWith("C");
  return {
    rankScore: toNum(t.rankScore),
    gamma: toNum(t.gamma),
    premium: toNum(t.premium),
    volumeOi: Math.min(20, toNum(t.volume) / Math.max(1, toNum(t.openInterest))),
    filterHits: toNum(t.filterHits),
    iv: toNum(t.impliedVolatility),
    orbExtension: spreadDistancePct(toNum(t.stockPrice), toNum(t.openingHigh), toNum(t.openingLow), isCall),
    minutesSinceOpen: Math.max(0, Math.min(390, minutesSinceOpen)),
    callBias: isCall ? 1 : 0,
  };
}

function summarize(rows: FeatureVector[]): Record<string, NumericStats> {
  const keys = Object.keys(rows[0] ?? {}) as Array<keyof FeatureVector>;
  const out: Record<string, NumericStats> = {};
  for (const k of keys) {
    const vals = rows.map((r) => toNum(r[k]));
    const mean = vals.length ? vals.reduce((s, x) => s + x, 0) / vals.length : 0;
    const variance = vals.length
      ? vals.reduce((s, x) => s + (x - mean) * (x - mean), 0) / Math.max(1, vals.length - 1)
      : 0;
    out[k] = { mean, std: Math.max(0.0001, Math.sqrt(Math.max(0, variance))) };
  }
  return out;
}

function distance(v: FeatureVector, stats: Record<string, NumericStats>): number {
  const keys = Object.keys(v) as Array<keyof FeatureVector>;
  let sum = 0;
  for (const k of keys) {
    const s = stats[k];
    const z = (toNum(v[k]) - s.mean) / Math.max(0.001, s.std);
    sum += z * z;
  }
  return Math.sqrt(sum / Math.max(1, keys.length));
}

async function loadProfileModel(db: Db): Promise<WinnerProfileModel | null> {
  const rows = await db
    .select({
      id: optionTrades.id,
      pnlPct: backtestPositions.pnlPct,
      timestamp: optionTrades.timestamp,
      optionType: optionTrades.optionType,
      gamma: optionTrades.gamma,
      premium: optionTrades.premium,
      volume: optionTrades.volume,
      openInterest: optionTrades.openInterest,
      impliedVolatility: optionTrades.impliedVolatility,
      filterHits: optionTrades.filterHits,
      rankScore: optionTrades.rankScore,
      stockPrice: optionTrades.stockPrice,
      openingHigh: optionTrades.openingHigh,
      openingLow: optionTrades.openingLow,
    })
    .from(backtestPositions)
    .innerJoin(optionTrades, eq(backtestPositions.alertId, optionTrades.id))
    .where(and(eq(backtestPositions.status, "CLOSED"), sql`${backtestPositions.pnlPct} is not null`));

  const labeled: LabeledTrade[] = rows.map((r) => ({
    id: Number(r.id),
    pnlPct: toNum(r.pnlPct),
    timestamp: r.timestamp ? new Date(r.timestamp) : new Date(),
    optionType: String(r.optionType ?? "CALL"),
    gamma: toNum(r.gamma),
    premium: toNum(r.premium),
    volume: toNum(r.volume),
    openInterest: toNum(r.openInterest),
    impliedVolatility: toNum(r.impliedVolatility),
    filterHits: toNum(r.filterHits, 0),
    rankScore: toNum(r.rankScore, 0),
    stockPrice: toNum(r.stockPrice, 0),
    openingHigh: toNum(r.openingHigh, 0),
    openingLow: toNum(r.openingLow, 0),
  }));

  const winners = labeled.filter((x) => x.pnlPct > 0);
  const losers = labeled.filter((x) => x.pnlPct < 0);
  if (winners.length < DEFAULT_MIN_SAMPLE || losers.length < DEFAULT_MIN_SAMPLE) return null;

  const wVec = winners.map(vectorFromTrade);
  const lVec = losers.map(vectorFromTrade);

  const winnerWeekday = Array.from({ length: 7 }, () => 0);
  const loserWeekday = Array.from({ length: 7 }, () => 0);
  const wHour: Record<string, number> = { open: 0, morning: 0, midday: 0, afternoon: 0, other: 0 };
  const lHour: Record<string, number> = { open: 0, morning: 0, midday: 0, afternoon: 0, other: 0 };
  for (const w of winners) {
    const hw = etHourWeekday(w.timestamp);
    winnerWeekday[hw.weekday] += 1;
    wHour[hourBlock(hw.hour)] += 1;
  }
  for (const l of losers) {
    const hw = etHourWeekday(l.timestamp);
    loserWeekday[hw.weekday] += 1;
    lHour[hourBlock(hw.hour)] += 1;
  }

  return {
    winnerCount: winners.length,
    loserCount: losers.length,
    generatedAt: Date.now(),
    winners: summarize(wVec),
    losers: summarize(lVec),
    winnerWeekdayRate: winnerWeekday.map((n) => n / Math.max(1, winners.length)),
    loserWeekdayRate: loserWeekday.map((n) => n / Math.max(1, losers.length)),
    winnerHourRate: Object.fromEntries(Object.entries(wHour).map(([k, v]) => [k, v / Math.max(1, winners.length)])),
    loserHourRate: Object.fromEntries(Object.entries(lHour).map(([k, v]) => [k, v / Math.max(1, losers.length)])),
  };
}

async function getProfileModel(db: Db): Promise<WinnerProfileModel | null> {
  if (Date.now() < profileCache.expiresAt) return profileCache.model;
  const model = await loadProfileModel(db);
  profileCache = { model, expiresAt: Date.now() + PROFILE_TTL_MS };
  return model;
}

function cfgEnabled(): boolean {
  if (runtimeWinnerProfileEnabledOverride != null) return runtimeWinnerProfileEnabledOverride;
  return String(process.env.WINNER_PROFILE_ENABLED ?? WINNER_PROFILE_ENABLED_DEFAULT).toLowerCase() !== "0";
}

export function setWinnerProfileEnabled(enabled: boolean): void {
  runtimeWinnerProfileEnabledOverride = !!enabled;
}

export function winnerProfileThreshold(): number {
  const raw = parseInt(process.env.WINNER_PROFILE_THRESHOLD ?? `${DEFAULT_THRESHOLD}`, 10);
  return Math.max(0, Math.min(100, Number.isFinite(raw) ? raw : DEFAULT_THRESHOLD));
}

export type WinnerSimilarityResult = {
  enabled: boolean;
  sufficientData: boolean;
  winnerSimilarityScore: number;
  adjustedScore: number;
  blocked: boolean;
  reason: "below_winner_similarity_threshold" | "disabled" | "insufficient_data" | "ok";
  threshold: number;
  winnerCount: number;
  loserCount: number;
};

export async function evaluateWinnerSimilarity(db: Db, trade: {
  optionType?: string;
  gamma?: number | string;
  premium?: number | string;
  volume?: number;
  openInterest?: number;
  impliedVolatility?: number | string;
  filterHits?: number;
  stockPrice?: number | string;
  openingHigh?: number | string;
  openingLow?: number | string;
  timestamp?: Date | string | number;
}, baseScore: number): Promise<WinnerSimilarityResult> {
  const enabled = cfgEnabled();
  const threshold = winnerProfileThreshold();
  if (!enabled) {
    return { enabled, sufficientData: false, winnerSimilarityScore: 50, adjustedScore: baseScore, blocked: false, reason: "disabled", threshold, winnerCount: 0, loserCount: 0 };
  }
  const model = await getProfileModel(db);
  if (!model) {
    return { enabled, sufficientData: false, winnerSimilarityScore: 50, adjustedScore: baseScore, blocked: false, reason: "insufficient_data", threshold, winnerCount: 0, loserCount: 0 };
  }

  const ts = trade.timestamp ? new Date(trade.timestamp) : new Date();
  const vec: FeatureVector = vectorFromTrade({
    id: 0,
    pnlPct: 0,
    timestamp: ts,
    optionType: String(trade.optionType ?? "CALL"),
    gamma: toNum(trade.gamma),
    premium: toNum(trade.premium),
    volume: toNum(trade.volume),
    openInterest: toNum(trade.openInterest),
    impliedVolatility: toNum(trade.impliedVolatility),
    filterHits: toNum(trade.filterHits),
    rankScore: baseScore,
    stockPrice: toNum(trade.stockPrice),
    openingHigh: toNum(trade.openingHigh),
    openingLow: toNum(trade.openingLow),
  });

  const dw = distance(vec, model.winners);
  const dl = distance(vec, model.losers);
  let similarity = dl + dw > 0 ? (dl / (dl + dw)) * 100 : 50;

  const hw = etHourWeekday(ts);
  const hb = hourBlock(hw.hour);
  const weekdayBoost = (model.winnerWeekdayRate[hw.weekday] - model.loserWeekdayRate[hw.weekday]) * 100;
  const hourBoost = ((model.winnerHourRate[hb] ?? 0) - (model.loserHourRate[hb] ?? 0)) * 100;
  similarity = Math.max(0, Math.min(100, similarity + weekdayBoost * 0.2 + hourBoost * 0.2));

  const adjustedScore = Math.max(0, Math.min(100, Math.round(baseScore + (similarity - 50) * 0.2)));
  const blocked = similarity < threshold;
  return {
    enabled,
    sufficientData: true,
    winnerSimilarityScore: Math.round(similarity),
    adjustedScore,
    blocked,
    reason: blocked ? "below_winner_similarity_threshold" : "ok",
    threshold,
    winnerCount: model.winnerCount,
    loserCount: model.loserCount,
  };
}

export async function getWinnerProfileSummary(db: Db): Promise<{
  enabled: boolean;
  threshold: number;
  winnerCount: number;
  loserCount: number;
  generatedAt: number | null;
}> {
  const model = await getProfileModel(db);
  return {
    enabled: cfgEnabled(),
    threshold: winnerProfileThreshold(),
    winnerCount: model?.winnerCount ?? 0,
    loserCount: model?.loserCount ?? 0,
    generatedAt: model?.generatedAt ?? null,
  };
}

