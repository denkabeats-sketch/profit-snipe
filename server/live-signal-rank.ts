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
import { getSymbolAlertCooldownMs } from "@shared/symbol-alert-cooldown";
import { optionTradeIsVisible } from "./option-trade-visible";

const { optionTrades, brokerPaperOrders } = schema;

/** DEPLOY-MARKER: alert throttle + $10k capital gate + rank floor + zero alert failsafe (bump when shipping control-plane changes). */
export const ALERT_SYSTEM_VERSION = "v2.3";

// Zero Alert Failsafe System
type SignalFlowMetrics = {
  signalsGenerated: number;
  signalsBlocked: number;
  alertsSent: number;
  lastAlertTime: number;
  dryStateStartTime: number | null;
  relaxModeActive: boolean;
  relaxModeType: "filter_hits" | "score_threshold" | "premium_range" | null;
  relaxModeStartTime: number | null;
};

// Global tracking for signal flow (in production, this would be persisted)
let signalMetrics: SignalFlowMetrics = {
  signalsGenerated: 0,
  signalsBlocked: 0,
  alertsSent: 0,
  lastAlertTime: 0,
  dryStateStartTime: null,
  relaxModeActive: false,
  relaxModeType: null,
  relaxModeStartTime: null,
};

// Configuration constants
const DRY_STATE_THRESHOLD_MINUTES = 60; // 60 minutes of no alerts triggers relax mode
const HIGH_BLOCK_RATE_THRESHOLD = 0.9; // 90% block rate triggers relax mode
const MIN_ALERTS_TO_RESET = 3; // Need 3 alerts to exit relax mode
const RESET_WINDOW_MINUTES = 30; // 3 alerts within 30 minutes to reset

function detectDryState(): boolean {
  const now = Date.now();
  const timeSinceLastAlert = now - signalMetrics.lastAlertTime;
  const blockRate = signalMetrics.signalsGenerated > 0 ? signalMetrics.signalsBlocked / signalMetrics.signalsGenerated : 0;
  
  // Check for dry state conditions
  const noAlertsForTooLong = signalMetrics.lastAlertTime > 0 && timeSinceLastAlert > DRY_STATE_THRESHOLD_MINUTES * 60 * 1000;
  const highBlockRate = signalMetrics.signalsGenerated >= 10 && blockRate > HIGH_BLOCK_RATE_THRESHOLD;
  
  if (noAlertsForTooLong || highBlockRate) {
    if (!signalMetrics.dryStateStartTime) {
      signalMetrics.dryStateStartTime = now;
    }
    
    // Only activate relax mode if dry state persists for 10+ minutes
    if (now - signalMetrics.dryStateStartTime > 10 * 60 * 1000 && !signalMetrics.relaxModeActive) {
      return true;
    }
  } else {
    signalMetrics.dryStateStartTime = null;
  }
  
  return false;
}

function activateRelaxMode(): "filter_hits" | "score_threshold" | "premium_range" {
  // Priority order: 1) Filter hits, 2) Score threshold, 3) Premium range
  if (!signalMetrics.relaxModeActive) {
    signalMetrics.relaxModeActive = true;
    signalMetrics.relaxModeStartTime = Date.now();
    
    // Determine which rule to relax based on current blocking patterns
    const blockRate = signalMetrics.signalsGenerated > 0 ? signalMetrics.signalsBlocked / signalMetrics.signalsGenerated : 0;
    
    let relaxType: "filter_hits" | "score_threshold" | "premium_range";
    
    if (blockRate > 0.95) {
      relaxType = "filter_hits"; // Most restrictive - allow 4/5 instead of 5/5
    } else if (blockRate > 0.85) {
      relaxType = "score_threshold"; // Moderate - lower score threshold
    } else {
      relaxType = "premium_range"; // Least restrictive - expand premium range
    }
    
    signalMetrics.relaxModeType = relaxType;
    
    console.log("ZERO ALERT FAILSAFE: RELAX MODE ACTIVATED", {
      relaxType,
      timeSinceLastAlert: Date.now() - signalMetrics.lastAlertTime,
      blockRate,
      signalsGenerated: signalMetrics.signalsGenerated,
      signalsBlocked: signalMetrics.signalsBlocked,
      alertsSent: signalMetrics.alertsSent,
      reason: blockRate > HIGH_BLOCK_RATE_THRESHOLD ? "high_block_rate" : "no_alerts_too_long"
    });
    
    return relaxType;
  }
  
  return signalMetrics.relaxModeType || "filter_hits";
}

function getRelaxedThresholds(originalType: "filter_hits" | "score_threshold" | "premium_range"): {
  minFilterHits?: number;
  scoreAdjustment?: number;
  premiumMultiplier?: number;
} {
  switch (originalType) {
    case "filter_hits":
      return { minFilterHits: 4 }; // Allow 4/5 instead of 5/5
    case "score_threshold":
      return { scoreAdjustment: -5 }; // Lower score threshold by 5 points
    case "premium_range":
      return { premiumMultiplier: 1.2 }; // Expand acceptable premium range by 20%
    default:
      return {};
  }
}

export function getSignalFlowMetrics(): SignalFlowMetrics {
  return { ...signalMetrics };
}

export function resetSignalFlowMetrics(): void {
  signalMetrics = {
    signalsGenerated: 0,
    signalsBlocked: 0,
    alertsSent: 0,
    lastAlertTime: 0,
    dryStateStartTime: null,
    relaxModeActive: false,
    relaxModeType: null,
    relaxModeStartTime: null,
  };
}

export function logSignalFlow(action: "generated" | "blocked" | "sent", details?: any) {
  const now = Date.now();
  
  switch (action) {
    case "generated":
      signalMetrics.signalsGenerated++;
      break;
    case "blocked":
      signalMetrics.signalsBlocked++;
      break;
    case "sent":
      signalMetrics.alertsSent++;
      signalMetrics.lastAlertTime = now;
      break;
  }
  
  // Check for auto-reset condition
  if (signalMetrics.relaxModeActive && signalMetrics.alertsSent >= MIN_ALERTS_TO_RESET) {
    const timeSinceLastAlert = now - signalMetrics.lastAlertTime;
    if (timeSinceLastAlert <= RESET_WINDOW_MINUTES * 60 * 1000) {
      // Reset to strict mode
      console.log("ZERO ALERT FAILSAFE: AUTO-RESET - Resuming strict mode", {
        alertsSent: signalMetrics.alertsSent,
        timeInRelaxMode: now - (signalMetrics.relaxModeStartTime || 0),
        reason: "sufficient_alert_flow_restored"
      });
      signalMetrics.relaxModeActive = false;
      signalMetrics.relaxModeType = null;
      signalMetrics.relaxModeStartTime = null;
    }
  }
  
  // Debug logging
  if (details) {
    console.log(`SIGNAL FLOW: ${action.toUpperCase()}`, {
      ...details,
      metrics: {
        generated: signalMetrics.signalsGenerated,
        blocked: signalMetrics.signalsBlocked,
        sent: signalMetrics.alertsSent,
        blockRate: signalMetrics.signalsGenerated > 0 ? signalMetrics.signalsBlocked / signalMetrics.signalsGenerated : 0,
        relaxMode: signalMetrics.relaxModeActive,
        relaxType: signalMetrics.relaxModeType
      }
    });
  }
}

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

  // Check for dry state and activate relax mode if needed
  let relaxedThresholds: {
    minFilterHits?: number;
    scoreAdjustment?: number;
    premiumMultiplier?: number;
  } = {};
  if (detectDryState()) {
    const relaxType = activateRelaxMode();
    relaxedThresholds = getRelaxedThresholds(relaxType);
    
    // Apply relaxed filter hits threshold if in filter_hits relax mode
    if (relaxType === "filter_hits" && relaxedThresholds.minFilterHits && hits >= relaxedThresholds.minFilterHits) {
      console.log("ZERO ALERT FAILSAFE: Using relaxed filter hits threshold", {
        originalHits: hits,
        relaxedMin: relaxedThresholds.minFilterHits,
        relaxType
      });
      hits = Math.max(hits, relaxedThresholds.minFilterHits);
    }
  }

  const notional = volume * prem * 100;
  const sGamma = scoreGamma(gamma);
  const sHits = scoreFilterHits(hits);
  const sNotional = scoreNotional(notional);
  const sVolOi = scoreVolOiRatio(volume, oi);
  const sOrb = scoreOrbExtension(spot, openingHigh, openingLow, isCall);
  const sTime = scoreTimeOfDay(minutesSinceMarketOpenEt(atMs));

  let score = Math.round(
    W_GAMMA * sGamma +
      W_FILTERS * sHits +
      W_NOTIONAL * sNotional +
      W_VOL_OI * sVolOi +
      W_ORB * sOrb +
      W_TIME * sTime,
  );

  // Apply relaxed score threshold if needed
  if (signalMetrics.relaxModeType === "score_threshold" && relaxedThresholds.scoreAdjustment) {
    score += relaxedThresholds.scoreAdjustment;
    console.log("ZERO ALERT FAILSAFE: Using relaxed score threshold", {
      originalScore: score - relaxedThresholds.scoreAdjustment,
      adjustedScore: score,
      adjustment: relaxedThresholds.scoreAdjustment,
      relaxType: signalMetrics.relaxModeType
    });
  }

  const clamped = Math.max(0, Math.min(100, score));
  return { score: clamped, label: labelFromScore(clamped) };
}

export async function countRankedAlertsEtDate(db: Db, etDate: string): Promise<number> {
  const [row] = await db
    .select({ c: sql<number>`count(*)::int` })
    .from(optionTrades)
    .where(
      and(
        sql`DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York')) = ${etDate}`,
        isNotNull(optionTrades.rankScore),
        optionTradeIsVisible(),
      ),
    );
  return Number(row?.c ?? 0);
}

let adaptiveFloor = Math.max(
  40,
  Math.min(90, parseInt(process.env.LIVE_RANK_MIN_SCORE ?? "60", 10) || 60),
);
let lastAdaptiveEtDate = "";

type AlertSystemMode = "normal" | "legacy";
function getAlertSystemMode(): AlertSystemMode {
  return process.env.ALERT_SYSTEM_MODE === "legacy" ? "legacy" : "normal";
}

// Strict daily model (control-plane only): keep alerts + capital inside the $2k envelope.
const MAX_PER_DAY = 18;
const MIN_TARGET = 10;

/** Hard daily capital cap for ranked live alerts (allocation, not scoring). Env: DAILY_CAPITAL_LIMIT_USD */
const DAILY_CAPITAL_LIMIT_USD = 2_000;

// ---------------------------------------------------------------------------
// Legacy daily model (original behavior) - used only when ALERT_SYSTEM_MODE=legacy
// ---------------------------------------------------------------------------
const LEGACY_MAX_PER_DAY = Math.max(10, Math.min(80, parseInt(process.env.LIVE_RANK_MAX_PER_DAY ?? "25", 10) || 25));
const LEGACY_MIN_TARGET = Math.max(5, Math.min(LEGACY_MAX_PER_DAY, parseInt(process.env.LIVE_RANK_MIN_TARGET ?? "15", 10) || 15));

const LEGACY_DAILY_CAPITAL_LIMIT_USD = Math.max(
  500,
  parseInt(process.env.DAILY_CAPITAL_LIMIT_USD ?? "10000", 10) || 10_000,
);

const LEGACY_MIN_CAPITAL_TARGET_USD = Math.max(
  500,
  Math.min(LEGACY_DAILY_CAPITAL_LIMIT_USD, parseInt(process.env.MIN_CAPITAL_TARGET_USD ?? "7000", 10) || 7000),
);

const LEGACY_MAX_UTIL_FLOOR_RELAX = Math.max(
  0,
  Math.min(24, parseInt(process.env.MAX_UTIL_FLOOR_RELAX ?? "14", 10) || 14),
);

const LEGACY_UTIL_RELAX_MIN_FLOOR = Math.max(
  60,
  Math.min(75, parseInt(process.env.UTIL_RELAX_MIN_FLOOR ?? "68", 10) || 68),
);

const LEGACY_CAPITAL_RESERVE_FRAC = Math.min(
  0.5,
  Math.max(0.05, parseFloat(process.env.CAPITAL_RESERVE_FRAC ?? "0.3") || 0.3),
);

const LEGACY_CAPITAL_TAIL_MIN_SCORE = Math.max(
  50,
  Math.min(100, parseInt(process.env.CAPITAL_TAIL_MIN_SCORE ?? "75", 10) || 75),
);

let adaptiveFloorLegacy = adaptiveFloor;
let lastAdaptiveEtDateLegacy = "";

/** Target minimum deployed capital (ET day); below this we ease score floor (not scoring weights). Env: MIN_CAPITAL_TARGET_USD */
export const MIN_CAPITAL_TARGET_USD = Math.max(
  500,
  Math.min(
    DAILY_CAPITAL_LIMIT_USD,
    1_400,
  ),
);

/** Same as hard daily cap — alias for operators / logs. */
export const MAX_CAPITAL_LIMIT_USD = DAILY_CAPITAL_LIMIT_USD;

/**
 * When under `MIN_CAPITAL_TARGET_USD`, lower effective floor by up to this many points (smooth vs used).
 * Keeps floor ≥ `UTIL_RELAX_MIN_FLOOR` so B-tier stays mostly out.
 */
const MAX_UTIL_FLOOR_RELAX = Math.max(
  0,
  Math.min(24, parseInt(process.env.MAX_UTIL_FLOOR_RELAX ?? "14", 10) || 14),
);
/** Minimum effective rank floor when relaxing for utilization (A / bottom of A band). */
const UTIL_RELAX_MIN_FLOOR = Math.max(
  70,
  Math.min(80, parseInt(process.env.UTIL_RELAX_MIN_FLOOR ?? "70", 10) || 70),
);
/** When remaining budget (before candidate) is below this fraction of limit, require min score. */
// Disabled: strict per-trade sizing + $2k cap already ensures control-plane safety.
const CAPITAL_RESERVE_FRAC = 0;
const CAPITAL_TAIL_MIN_SCORE = 70;

// ---------------------------------------------------------------------------
// Hard mode sizing + early-session protection (selection/capital allocation)
// ---------------------------------------------------------------------------
const MIN_SCORE = 70;
const MAX_TRADE_COST = 250;
const MIN_TRADE_COST = 75;
const A_PLUS_MIN_COST = 150;
const A_PLUS_MAX_COST = 250;
const A_MIN_COST = 75;
const A_MAX_COST = 150;
const FIRST_15_MINUTES_BLOCK = 15;
const FIRST_HOUR_MAX_CAPITAL_USAGE = 600;
// Late-day = after ~14:30 ET.
const LATE_DAY_MINUTES_SINCE_OPEN = 300;

async function countYesterdayRanked(db: Db, etYesterday: string): Promise<number> {
  const [row] = await db
    .select({ c: sql<number>`count(*)::int` })
    .from(optionTrades)
    .where(
      and(
        sql`DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York')) = ${etYesterday}`,
        isNotNull(optionTrades.rankScore),
        optionTradeIsVisible(),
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

async function rollAdaptiveIfNewEtDayLegacy(db: Db, etToday: string): Promise<void> {
  if (etToday === lastAdaptiveEtDateLegacy) return;
  if (lastAdaptiveEtDateLegacy) {
    const yday = etYesterdayFrom(etToday);
    try {
      const n = await countYesterdayRanked(db, yday);
      if (n < LEGACY_MIN_TARGET) adaptiveFloorLegacy = Math.max(45, adaptiveFloorLegacy - 2);
      else if (n >= LEGACY_MAX_PER_DAY) adaptiveFloorLegacy = Math.min(88, adaptiveFloorLegacy + 2);
    } catch {
      /* ignore */
    }
  }
  lastAdaptiveEtDateLegacy = etToday;
}

export type RankEmitDecision =
  | { ok: true; floor: number; sentToday: number; dailyCapitalUsed: number }
  | { ok: false; reason: "daily_alert_cap" | "low_score"; floor: number; sentToday: number; dailyCapitalUsed: number };

/** @deprecated Prefer getRankThrottleContext + buffer selection; kept for tests / callers. */
export async function decideLiveRankEmit(db: Db, etToday: string, score: number, atMs: number): Promise<RankEmitDecision> {
  if (process.env.LIVE_RANK_DISABLED === "1") {
    return { ok: true, floor: 0, sentToday: 0, dailyCapitalUsed: 0 };
  }

  const ctx = await getRankThrottleContext(db, etToday, atMs);
  if (ctx.dailyBlocked) {
    return { ok: false, reason: "daily_alert_cap", floor: ctx.floor, sentToday: ctx.sentToday, dailyCapitalUsed: ctx.dailyCapitalUsed };
  }
  if (score < ctx.floor) {
    return { ok: false, reason: "low_score", floor: ctx.floor, sentToday: ctx.sentToday, dailyCapitalUsed: ctx.dailyCapitalUsed };
  }
  return { ok: true, floor: ctx.floor, sentToday: ctx.sentToday, dailyCapitalUsed: ctx.dailyCapitalUsed };
}

export type RankThrottleContext = {
  /** Effective minimum score to emit (after utilization relaxation). */
  floor: number;
  /** Floor before under-budget relaxation (adaptive + send bumps + capital pressure). */
  baseFloor: number;
  /** True when `dailyCapitalUsed < MIN_CAPITAL_TARGET_USD` and floor was lowered for deployment. */
  utilRelaxApplied: boolean;
  pointsRelaxed: number;
  sentToday: number;
  dailyBlocked: boolean;
  /** Sum of capital allocated for ranked alerts this ET date (see `estimateLiveTradeCapitalUsd`). */
  dailyCapitalUsed: number;
  /** Latest ranked alert timestamp for this ET day (null when no alerts yet). */
  lastAlertAtMs: number | null;
};

/**
 * Daily cap + adaptive floor (+ tightens after 20/23 sends). No early-session floor drop —
 * selection is relative to buffered peers (best score first).
 * Floor also rises as `dailyCapitalUsed` approaches the daily limit so low scores cannot burn the budget late in the day.
 */
async function getRankThrottleContextLegacy(db: Db, etToday: string, _atMs: number): Promise<RankThrottleContext> {
  if (process.env.LIVE_RANK_DISABLED === "1") {
    return {
      floor: 0,
      baseFloor: 0,
      utilRelaxApplied: false,
      pointsRelaxed: 0,
      sentToday: 0,
      dailyBlocked: false,
      dailyCapitalUsed: 0,
      lastAlertAtMs: null,
    };
  }

  await rollAdaptiveIfNewEtDayLegacy(db, etToday);

  const sentToday = await countRankedAlertsEtDate(db, etToday);
  const dailyCapitalUsed = await getDailyCapitalUsedUsd(db, etToday);
  const lastAlertAtMs = await getLatestRankedAlertAtMsEtDate(db, etToday);

  if (sentToday >= LEGACY_MAX_PER_DAY) {
    return {
      floor: adaptiveFloorLegacy,
      baseFloor: adaptiveFloorLegacy,
      utilRelaxApplied: false,
      pointsRelaxed: 0,
      sentToday,
      dailyBlocked: true,
      dailyCapitalUsed,
      lastAlertAtMs,
    };
  }

  let baseFloor = adaptiveFloorLegacy;
  const underCapitalTarget = dailyCapitalUsed < LEGACY_MIN_CAPITAL_TARGET_USD;
  if (!underCapitalTarget) {
    if (sentToday >= 20) baseFloor += 4;
    if (sentToday >= 23) baseFloor += 6;
  }
  baseFloor = Math.max(44, Math.min(94, baseFloor));

  const pressure = LEGACY_DAILY_CAPITAL_LIMIT_USD > 0 ? dailyCapitalUsed / LEGACY_DAILY_CAPITAL_LIMIT_USD : 0;
  const capitalBoost = dailyCapitalUsed < 1_000
    ? 0
    : (underCapitalTarget
      ? Math.min(22, Math.round(pressure * 11))
      : Math.min(22, Math.round(pressure * 22)));
  baseFloor = Math.max(44, Math.min(94, baseFloor + capitalBoost));

  let floor = baseFloor;
  let pointsRelaxed = 0;
  let utilRelaxApplied = false;
  if (dailyCapitalUsed < LEGACY_MIN_CAPITAL_TARGET_USD && LEGACY_MIN_CAPITAL_TARGET_USD > 0) {
    const t = 1 - dailyCapitalUsed / LEGACY_MIN_CAPITAL_TARGET_USD;
    pointsRelaxed = Math.round(Math.max(0, Math.min(1, t)) * LEGACY_MAX_UTIL_FLOOR_RELAX);
    if (pointsRelaxed > 0) {
      utilRelaxApplied = true;
      floor = Math.max(LEGACY_UTIL_RELAX_MIN_FLOOR, baseFloor - pointsRelaxed);
    }
  }

  return {
    floor,
    baseFloor,
    utilRelaxApplied,
    pointsRelaxed,
    sentToday,
    dailyBlocked: false,
    dailyCapitalUsed,
    lastAlertAtMs,
  };
}

export async function getRankThrottleContext(db: Db, etToday: string, _atMs: number): Promise<RankThrottleContext> {
  if (getAlertSystemMode() === "legacy") return getRankThrottleContextLegacy(db, etToday, _atMs);
  if (process.env.LIVE_RANK_DISABLED === "1") {
    return {
      floor: 0,
      baseFloor: 0,
      utilRelaxApplied: false,
      pointsRelaxed: 0,
      sentToday: 0,
      dailyBlocked: false,
      dailyCapitalUsed: 0,
      lastAlertAtMs: null,
    };
  }

  await rollAdaptiveIfNewEtDay(db, etToday);

  const sentToday = await countRankedAlertsEtDate(db, etToday);
  const dailyCapitalUsed = await getDailyCapitalUsedUsd(db, etToday);
  const lastAlertAtMs = await getLatestRankedAlertAtMsEtDate(db, etToday);

  if (sentToday >= MAX_PER_DAY) {
    return {
      floor: adaptiveFloor,
      baseFloor: adaptiveFloor,
      utilRelaxApplied: false,
      pointsRelaxed: 0,
      sentToday,
      dailyBlocked: true,
      dailyCapitalUsed,
      lastAlertAtMs,
    };
  }

  let baseFloor = adaptiveFloor;
  const underCapitalTarget = dailyCapitalUsed < MIN_CAPITAL_TARGET_USD;
  if (!underCapitalTarget) {
    if (sentToday >= 20) baseFloor += 4;
    if (sentToday >= 23) baseFloor += 6;
  }
  baseFloor = Math.max(44, Math.min(94, baseFloor));

  const pressure = DAILY_CAPITAL_LIMIT_USD > 0 ? dailyCapitalUsed / DAILY_CAPITAL_LIMIT_USD : 0;
  const capitalBoost = dailyCapitalUsed < 1_000
    ? 0
    : (underCapitalTarget
      ? Math.min(22, Math.round(pressure * 11))
      : Math.min(22, Math.round(pressure * 22)));
  baseFloor = Math.max(44, Math.min(94, baseFloor + capitalBoost));

  let floor = baseFloor;
  let pointsRelaxed = 0;
  let utilRelaxApplied = false;
  if (dailyCapitalUsed < MIN_CAPITAL_TARGET_USD && MIN_CAPITAL_TARGET_USD > 0) {
    const t = 1 - dailyCapitalUsed / MIN_CAPITAL_TARGET_USD;
    pointsRelaxed = Math.round(Math.max(0, Math.min(1, t)) * MAX_UTIL_FLOOR_RELAX);
    if (pointsRelaxed > 0) {
      utilRelaxApplied = true;
      floor = Math.max(UTIL_RELAX_MIN_FLOOR, baseFloor - pointsRelaxed);
    }
  }

  return {
    floor,
    baseFloor,
    utilRelaxApplied,
    pointsRelaxed,
    sentToday,
    dailyBlocked: false,
    dailyCapitalUsed,
    lastAlertAtMs,
  };
}

async function getLatestRankedAlertAtMsEtDate(db: Db, etDate: string): Promise<number | null> {
  const [row] = await db
    .select({ ts: sql<Date | string | null>`max(${optionTrades.timestamp})` })
    .from(optionTrades)
    .where(
      and(
        sql`DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York')) = ${etDate}`,
        isNotNull(optionTrades.rankScore),
        optionTradeIsVisible(),
      ),
    );
  const raw = row?.ts ? new Date(row.ts as any).getTime() : NaN;
  return Number.isFinite(raw) ? raw : null;
}

// ---------------------------------------------------------------------------
// Rolling buffer: compare qualified signals in a window; emit best, not first.
// Bounded FIFO (50–100) — only fields required for rank/capital/DB insert are kept.
// ---------------------------------------------------------------------------

/** Snapshot for `option_trades` insert (primitives only; no chain/API blobs). */
export type LiveAlertInsertSnapshot = {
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
  strategy?: string;
  spreadWidth?: string | number;
  netCredit?: string | number;
};

export type BufferedLiveTrade = {
  trade: LiveAlertInsertSnapshot;
  score: number;
  label: RankLabel;
  queuedAt: number;
  /** Precomputed `estimateLiveTradeCapitalUsd(trade)` to avoid repeat work in hot paths. */
  capitalCostUsd: number;
};

const LIVE_SIGNAL_BUFFER_MAX = Math.max(
  25, // Reduced from 50 to prevent memory growth
  Math.min(50, parseInt(process.env.LIVE_SIGNAL_BUFFER_MAX ?? "30", 10) || 30), // Reduced from 75-100 to 30-50
);

const liveSignalBuffer: BufferedLiveTrade[] = [];
const hourlyRankEmitAt: number[] = [];
const FINAL_EMIT_WINDOW_SIZE = 6;

/** Set `FINAL_EMIT_DIVERSITY_TRACE=1` for one session to log emit-pool construction (remove after validation). */
const FINAL_EMIT_DIVERSITY_TRACE =
  process.env.FINAL_EMIT_DIVERSITY_TRACE === "1" ||
  process.env.FINAL_EMIT_DIVERSITY_TRACE === "true";

/** Default 6/hr so a ~6.5h session can reach the 15–25/day band without starving the feed. */
const MAX_PER_HOUR = Math.max(1, Math.min(12, parseInt(process.env.LIVE_RANK_MAX_PER_HOUR ?? "6", 10) || 6));

export type LiveTradeCapitalInput = {
  premium: string | number;
  strategy?: string | null;
  /** Strike width in dollars per share (e.g. 5 for $5 wide). CREDIT_SPREAD max risk uses this with net credit. */
  spreadWidth?: string | number | null;
  /** Net credit per share; defaults to `premium` when omitted. */
  netCredit?: string | number | null;
};

/**
 * Capital allocated per alert (1 contract): debit strategies use debit×100; credit spreads use (width−credit)×100.
 * Live scanner rows are typically SINGLE (net debit = premium).
 */
export function estimateLiveTradeCapitalUsd(trade: LiveTradeCapitalInput): number {
  const strategy = String(trade.strategy ?? "SINGLE").toUpperCase().replace(/-/g, "_");
  if (strategy === "CREDIT_SPREAD") {
    const w = Number(trade.spreadWidth);
    const credit = Number(trade.netCredit ?? trade.premium);
    if (Number.isFinite(w) && w > 0 && Number.isFinite(credit) && credit >= 0) {
      const maxLossPerShare = Math.max(0, w - credit);
      return Math.round(maxLossPerShare * 100 * 100) / 100;
    }
    const p = Number(trade.premium);
    if (!Number.isFinite(p) || p <= 0) return 0;
    return Math.round(p * 100 * 100) / 100;
  }
  const p = Number(trade.premium);
  if (!Number.isFinite(p) || p <= 0) return 0;
  return Math.round(p * 100 * 100) / 100;
}

export async function getDailyCapitalUsedUsd(db: Db, etDate: string): Promise<number> {
  return getDailyAllocatedCapitalUsedUsd(db, etDate);
}

function roundUsd(v: number): number {
  return Math.round((Number.isFinite(v) ? v : 0) * 100) / 100;
}

async function getDailyAlertAllocatedUsd(db: Db, etDate: string): Promise<number> {
  const [row] = await db
    .select({
      s: sql<number>`coalesce(sum((${optionTrades.premium})::numeric * 100), 0)::float`,
    })
    .from(optionTrades)
    .where(
      and(
        sql`DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York')) = ${etDate}`,
        isNotNull(optionTrades.rankScore),
        optionTradeIsVisible(),
      ),
    );
  return Number(row?.s ?? 0);
}

async function getDailyOrderAllocatedUsd(db: Db, etDate: string): Promise<number> {
  const [row] = await db
    .select({
      s: sql<number>`coalesce(sum(((${brokerPaperOrders.fillPrice})::numeric * (${brokerPaperOrders.quantity})::numeric * 100)), 0)::float`,
    })
    .from(brokerPaperOrders)
    .where(
      and(
        sql`DATE((${brokerPaperOrders.createdAt} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York')) = ${etDate}`,
        sql`upper(${brokerPaperOrders.side}) = 'BUY'`,
        sql`upper(${brokerPaperOrders.status}) in ('FILLED','OPEN','SUBMITTED','PARTIAL_FILLED','PENDING')`,
      ),
    );
  return Number(row?.s ?? 0);
}

export async function getDailyAllocatedCapitalUsedUsd(db: Db, etDate: string): Promise<number> {
  const [alertsAllocated, ordersAllocated] = await Promise.all([
    getDailyAlertAllocatedUsd(db, etDate),
    getDailyOrderAllocatedUsd(db, etDate),
  ]);
  // Avoid double counting alert rows + linked paper fills while still honoring order ledger usage.
  return roundUsd(Math.max(alertsAllocated, ordersAllocated));
}

export type CapitalGateResult = {
  ok: boolean;
  used: number;
  cost: number;
  remaining: number;
  reason?: "capital_limit" | "low_score";
};

export type AlertControlLogReason =
  | "capital_limit"
  | "low_score"
  | "daily_alert_cap"
  | "hourly_cap"
  | "cooldown_symbol"
  | "early_session_15m"
  | "early_session_capital"
  | "trade_cost_cap"
  | "trade_cost_range";

/** Structured line for observability: every emit evaluation and every post-insert SENT. */
export function logAlertControlDecision(entry: {
  symbol: string;
  score: number;
  label: RankLabel | string;
  tradeCost: number;
  dailyCapitalUsed: number;
  alertsSentToday: number;
  decision: "SENT" | "BLOCKED";
  reason?: AlertControlLogReason | string;
  threshold?: number;
  baseThreshold?: number;
  thresholdReason?: string;
}): void {
  const dailyBudget = getDailyCapitalLimitUsd();
  const alreadyAllocated = roundUsd(entry.dailyCapitalUsed);
  const remainingBuyingPower = roundUsd(Math.max(0, dailyBudget - alreadyAllocated));
  const projectedAfter = roundUsd(Math.max(0, dailyBudget - (alreadyAllocated + Math.max(0, entry.tradeCost))));
  console.log(
    `ALERT_CONTROL ${JSON.stringify({
      ...entry,
      dailyBudgetUsd: dailyBudget,
      alreadyAllocatedUsd: alreadyAllocated,
      remainingBuyingPowerUsd: remainingBuyingPower,
      projectedRemainingAfterThisTradeUsd: projectedAfter,
      at: new Date().toISOString(),
    })}`,
  );
}

const pendingCapitalReservationsUsd = new Map<string, number>();

function getPendingCapitalReservationUsd(etDate: string): number {
  return roundUsd(pendingCapitalReservationsUsd.get(etDate) ?? 0);
}

export async function reserveDailyCapitalForEmit(
  db: Db,
  etDate: string,
  tradeCostUsd: number,
): Promise<
  | { ok: true; dailyBudgetUsd: number; alreadyAllocatedUsd: number; pendingReservedUsd: number; remainingBuyingPowerUsd: number }
  | { ok: false; reason: "capital_limit" | "invalid_cost"; dailyBudgetUsd: number; alreadyAllocatedUsd: number; pendingReservedUsd: number; remainingBuyingPowerUsd: number }
> {
  const dailyBudgetUsd = getDailyCapitalLimitUsd();
  const cost = roundUsd(tradeCostUsd);
  const alreadyAllocatedUsd = await getDailyAllocatedCapitalUsedUsd(db, etDate);
  const pendingReservedUsd = getPendingCapitalReservationUsd(etDate);
  const remainingBuyingPowerUsd = roundUsd(Math.max(0, dailyBudgetUsd - alreadyAllocatedUsd - pendingReservedUsd));
  if (!Number.isFinite(cost) || cost <= 0) {
    return { ok: false, reason: "invalid_cost", dailyBudgetUsd, alreadyAllocatedUsd, pendingReservedUsd, remainingBuyingPowerUsd };
  }
  if (cost > remainingBuyingPowerUsd) {
    return { ok: false, reason: "capital_limit", dailyBudgetUsd, alreadyAllocatedUsd, pendingReservedUsd, remainingBuyingPowerUsd };
  }
  pendingCapitalReservationsUsd.set(etDate, roundUsd(pendingReservedUsd + cost));
  return {
    ok: true,
    dailyBudgetUsd,
    alreadyAllocatedUsd,
    pendingReservedUsd: roundUsd(pendingReservedUsd + cost),
    remainingBuyingPowerUsd: roundUsd(Math.max(0, dailyBudgetUsd - alreadyAllocatedUsd - pendingReservedUsd - cost)),
  };
}

export function releaseDailyCapitalReservation(etDate: string, tradeCostUsd: number): void {
  const current = getPendingCapitalReservationUsd(etDate);
  const next = roundUsd(Math.max(0, current - roundUsd(tradeCostUsd)));
  if (next <= 0) pendingCapitalReservationsUsd.delete(etDate);
  else pendingCapitalReservationsUsd.set(etDate, next);
}

export function getDailyCapitalLimitUsd(): number {
  return getAlertSystemMode() === "legacy" ? LEGACY_DAILY_CAPITAL_LIMIT_USD : DAILY_CAPITAL_LIMIT_USD;
}

export function getDailyCapitalMinTargetUsd(): number {
  return getAlertSystemMode() === "legacy" ? LEGACY_MIN_CAPITAL_TARGET_USD : MIN_CAPITAL_TARGET_USD;
}

export function logCapitalUtilizationThrottle(ctx: RankThrottleContext): void {
  if (process.env.LIVE_RANK_DISABLED === "1") return;
  const mode = getAlertSystemMode();
  console.log(
    `CAPITAL_UTIL ${JSON.stringify({
      effectiveScoreThreshold: ctx.floor,
      baseScoreThreshold: ctx.baseFloor,
      dailyCapitalUsed: ctx.dailyCapitalUsed,
      minCapitalTargetUsd: mode === "legacy" ? LEGACY_MIN_CAPITAL_TARGET_USD : MIN_CAPITAL_TARGET_USD,
      maxCapitalLimitUsd: mode === "legacy" ? LEGACY_DAILY_CAPITAL_LIMIT_USD : MAX_CAPITAL_LIMIT_USD,
      thresholdAdjustedForBudget: ctx.utilRelaxApplied,
      utilRelaxPoints: ctx.pointsRelaxed,
      alertsSentToday: ctx.sentToday,
      at: new Date().toISOString(),
    })}`,
  );
}

export type LiveEmitEvaluation =
  | {
      ok: true;
      floor: number;
      alertsSentToday: number;
      dailyCapitalUsed: number;
      tradeCost: number;
      remainingAfter: number;
    }
  | {
      ok: false;
      reason: AlertControlLogReason;
      floor: number;
      alertsSentToday: number;
      dailyCapitalUsed: number;
      tradeCost: number;
    };

async function checkLiveCapitalBudgetLegacy(
  db: Db,
  etDate: string,
  trade: LiveTradeCapitalInput,
  score: number,
  opts?: { precomputedUsed?: number },
): Promise<CapitalGateResult> {
  if (process.env.CAPITAL_LIMIT_DISABLED === "1") {
    const used = opts?.precomputedUsed ?? (await getDailyCapitalUsedUsd(db, etDate));
    const cost = estimateLiveTradeCapitalUsd(trade);
    return { ok: true, used, cost, remaining: Math.max(0, LEGACY_DAILY_CAPITAL_LIMIT_USD - used) };
  }

  const used = opts?.precomputedUsed ?? (await getDailyCapitalUsedUsd(db, etDate));
  const cost = estimateLiveTradeCapitalUsd(trade);
  const remainingBefore = Math.max(0, LEGACY_DAILY_CAPITAL_LIMIT_USD - used);

  if (cost <= 0) {
    return { ok: false, used, cost, remaining: remainingBefore, reason: "capital_limit" };
  }

  const reserveTailActive =
    used >= LEGACY_MIN_CAPITAL_TARGET_USD &&
    remainingBefore < LEGACY_DAILY_CAPITAL_LIMIT_USD * LEGACY_CAPITAL_RESERVE_FRAC &&
    score < LEGACY_CAPITAL_TAIL_MIN_SCORE;
  if (reserveTailActive) {
    return { ok: false, used, cost, remaining: remainingBefore, reason: "low_score" };
  }

  if (used + cost > LEGACY_DAILY_CAPITAL_LIMIT_USD) {
    return { ok: false, used, cost, remaining: remainingBefore, reason: "capital_limit" };
  }

  const remainingAfter = remainingBefore - cost;
  return { ok: true, used, cost, remaining: remainingAfter };
}

async function evaluateLiveAlertEmitLegacy(
  db: Db,
  etToday: string,
  trade: LiveTradeCapitalInput & { symbol: string },
  score: number,
  label: RankLabel,
  atMs: number,
  throttleCtx?: RankThrottleContext,
): Promise<LiveEmitEvaluation> {
  if (process.env.LIVE_RANK_DISABLED === "1") {
    const used = await getDailyCapitalUsedUsd(db, etToday);
    const tradeCost = estimateLiveTradeCapitalUsd(trade);
    return {
      ok: true,
      floor: 0,
      alertsSentToday: 0,
      dailyCapitalUsed: used,
      tradeCost,
      remainingAfter: Math.max(0, LEGACY_DAILY_CAPITAL_LIMIT_USD - used - tradeCost),
    };
  }

  const ctx = throttleCtx ?? (await getRankThrottleContextLegacy(db, etToday, atMs));
  if (!throttleCtx) logCapitalUtilizationThrottle(ctx);
  const tradeCost = estimateLiveTradeCapitalUsd(trade);

  const baseLog = {
    symbol: trade.symbol,
    score,
    label,
    tradeCost,
    dailyCapitalUsed: ctx.dailyCapitalUsed,
    alertsSentToday: ctx.sentToday,
  };

  if (ctx.dailyBlocked) {
    logAlertControlDecision({ ...baseLog, decision: "BLOCKED", reason: "daily_alert_cap" });
    return {
      ok: false,
      reason: "daily_alert_cap",
      floor: ctx.floor,
      alertsSentToday: ctx.sentToday,
      dailyCapitalUsed: ctx.dailyCapitalUsed,
      tradeCost,
    };
  }

  if (score < ctx.floor) {
    logAlertControlDecision({ ...baseLog, decision: "BLOCKED", reason: "low_score" });
    return {
      ok: false,
      reason: "low_score",
      floor: ctx.floor,
      alertsSentToday: ctx.sentToday,
      dailyCapitalUsed: ctx.dailyCapitalUsed,
      tradeCost,
    };
  }

  const cap = await checkLiveCapitalBudgetLegacy(db, etToday, trade, score, { precomputedUsed: ctx.dailyCapitalUsed });
  if (!cap.ok) {
    const reason: AlertControlLogReason = cap.reason === "low_score" ? "low_score" : "capital_limit";
    logAlertControlDecision({
      ...baseLog,
      dailyCapitalUsed: cap.used,
      decision: "BLOCKED",
      reason,
    });
    return {
      ok: false,
      reason,
      floor: ctx.floor,
      alertsSentToday: ctx.sentToday,
      dailyCapitalUsed: cap.used,
      tradeCost: cap.cost,
    };
  }

  return {
    ok: true,
    floor: ctx.floor,
    alertsSentToday: ctx.sentToday,
    dailyCapitalUsed: cap.used,
    tradeCost: cap.cost,
    remainingAfter: cap.remaining,
  };
}

/**
 * Rank + capital gates only (caller handles symbol cooldown and hourly buffer cap).
 * Logs BLOCKED with full context; SENT is logged after DB insert in `routes.commitLiveRankedAlert`.
 * Pass `throttleCtx` from the buffer picker to avoid re-querying the same ET day state for each candidate.
 */
export async function evaluateLiveAlertEmit(
  db: Db,
  etToday: string,
  trade: LiveTradeCapitalInput & { symbol: string },
  score: number,
  label: RankLabel,
  atMs: number,
  throttleCtx?: RankThrottleContext,
): Promise<LiveEmitEvaluation> {
  if (getAlertSystemMode() === "legacy") {
    return evaluateLiveAlertEmitLegacy(db, etToday, trade, score, label, atMs, throttleCtx);
  }
  if (process.env.LIVE_RANK_DISABLED === "1") {
    const used = await getDailyCapitalUsedUsd(db, etToday);
    const tradeCost = estimateLiveTradeCapitalUsd(trade);
    return {
      ok: true,
      floor: 0,
      alertsSentToday: 0,
      dailyCapitalUsed: used,
      tradeCost,
      remainingAfter: Math.max(0, DAILY_CAPITAL_LIMIT_USD - used - tradeCost),
    };
  }

  const ctx = throttleCtx ?? (await getRankThrottleContext(db, etToday, atMs));
  if (!throttleCtx) logCapitalUtilizationThrottle(ctx);
  const tradeCost = estimateLiveTradeCapitalUsd(trade);
  const minutesSinceOpen = minutesSinceMarketOpenEt(atMs);
  const baseFloor = Math.max(ctx.floor, MIN_SCORE);
  const lateUnderutilized = ctx.dailyCapitalUsed < MIN_CAPITAL_TARGET_USD && minutesSinceOpen >= LATE_DAY_MINUTES_SINCE_OPEN;
  let effectiveFloor = lateUnderutilized ? MIN_SCORE : baseFloor;
  const isAfterThirtyMinutes = minutesSinceOpen >= 30;
  const isFirstAlertDeadlock = ctx.sentToday === 0 && isAfterThirtyMinutes;
  const noAlertInLastHour = ctx.lastAlertAtMs != null && (atMs - ctx.lastAlertAtMs) >= 60 * 60 * 1000;
  const initialFlowWindow = ctx.sentToday < 3;
  if (ctx.dailyCapitalUsed <= 0) {
    // No budget pressure before first deployment.
    effectiveFloor = Math.min(effectiveFloor, ctx.baseFloor);
  }
  if (initialFlowWindow) {
    // First 3 alerts get a slight entry relaxation to establish flow.
    effectiveFloor = Math.min(effectiveFloor, Math.max(50, ctx.baseFloor - 5));
  }
  if (isFirstAlertDeadlock) {
    // Zero-alert failsafe after 30 minutes from open.
    effectiveFloor = Math.min(effectiveFloor, Math.max(50, ctx.baseFloor - 10));
  }
  if (noAlertInLastHour) {
    // Drought failsafe until one alert gets through.
    effectiveFloor = Math.min(effectiveFloor, Math.max(50, effectiveFloor - 5));
  }
  let adjustedScore = score;
  const filterHits = Number((trade as any)?.filterHits ?? 0);
  const volume = Number((trade as any)?.volume ?? 0);
  const openInterest = Number((trade as any)?.openInterest ?? 0);
  const premium = Number((trade as any)?.premium ?? 0);
  const goodLiquidity = Number.isFinite(volume) && Number.isFinite(openInterest) && volume >= 500 && openInterest >= 150;
  const premiumInRange = Number.isFinite(premium) && premium > 0 && premium <= 20;
  if (filterHits >= 5 && goodLiquidity && premiumInRange) {
    adjustedScore = Math.min(100, score + 5);
  }
  const baseLog = {
    symbol: trade.symbol,
    score: adjustedScore,
    label,
    tradeCost,
    dailyCapitalUsed: ctx.dailyCapitalUsed,
    alertsSentToday: ctx.sentToday,
    threshold: effectiveFloor,
    baseThreshold: ctx.baseFloor,
    thresholdReason: isFirstAlertDeadlock
      ? "zero_alert_failsafe"
      : noAlertInLastHour
        ? "hourly_drought_failsafe"
        : initialFlowWindow
          ? "first_three_relax"
          : "normal",
  };

  // Early session protection: no sends in first 15 minutes.
  if (minutesSinceOpen < FIRST_15_MINUTES_BLOCK) {
    logAlertControlDecision({
      ...baseLog,
      decision: "BLOCKED",
      reason: "early_session_15m",
    });
    return {
      ok: false,
      reason: "early_session_15m",
      floor: effectiveFloor,
      alertsSentToday: ctx.sentToday,
      dailyCapitalUsed: ctx.dailyCapitalUsed,
      tradeCost,
    };
  }

  if (ctx.dailyBlocked) {
    logAlertControlDecision({ ...baseLog, decision: "BLOCKED", reason: "daily_alert_cap" });
    return {
      ok: false,
      reason: "daily_alert_cap",
      floor: ctx.floor,
      alertsSentToday: ctx.sentToday,
      dailyCapitalUsed: ctx.dailyCapitalUsed,
      tradeCost,
    };
  }

  // Hard score floor.
  if (adjustedScore < Math.max(50, MIN_SCORE - 20)) {
    logAlertControlDecision({ ...baseLog, decision: "BLOCKED", reason: "low_score" });
    return {
      ok: false,
      reason: "low_score",
      floor: effectiveFloor,
      alertsSentToday: ctx.sentToday,
      dailyCapitalUsed: ctx.dailyCapitalUsed,
      tradeCost,
    };
  }

  // Per-trade sizing gate by computed capital cost (1 contract allocation model).
  if (tradeCost > MAX_TRADE_COST) {
    logAlertControlDecision({ ...baseLog, decision: "BLOCKED", reason: "trade_cost_cap" });
    return {
      ok: false,
      reason: "trade_cost_cap",
      floor: effectiveFloor,
      alertsSentToday: ctx.sentToday,
      dailyCapitalUsed: ctx.dailyCapitalUsed,
      tradeCost,
    };
  }

  // Reject only B-band candidates outright; A and A+ are bound by MAX_TRADE_COST above.
  // The previous A+/A min-cost buckets ($150–$250 / $75–$150) silently blocked every
  // 5/5 strict alert because cheap deep-OTM 5/5 contracts cost $50–$140 — outside the
  // A+ band even when scoring 90+. With strict 5/5 enforced upstream, score already
  // gates quality; cost just needs to stay under MAX_TRADE_COST.
  if (label !== "A+" && label !== "A") {
    logAlertControlDecision({ ...baseLog, decision: "BLOCKED", reason: "low_score" });
    return {
      ok: false,
      reason: "low_score",
      floor: effectiveFloor,
      alertsSentToday: ctx.sentToday,
      dailyCapitalUsed: ctx.dailyCapitalUsed,
      tradeCost,
    };
  }

  // Early hour protection: cap total deployed capital to $600 for the first hour.
  if (minutesSinceOpen < 60) {
    const remainingFirstHour = Math.max(0, FIRST_HOUR_MAX_CAPITAL_USAGE - ctx.dailyCapitalUsed);
    if (tradeCost > remainingFirstHour) {
      logAlertControlDecision({ ...baseLog, decision: "BLOCKED", reason: "early_session_capital" });
      return {
        ok: false,
        reason: "early_session_capital",
        floor: effectiveFloor,
        alertsSentToday: ctx.sentToday,
        dailyCapitalUsed: ctx.dailyCapitalUsed,
        tradeCost,
      };
    }
  }

  if (adjustedScore < effectiveFloor) {
    logAlertControlDecision({ ...baseLog, decision: "BLOCKED", reason: "low_score" });
    return {
      ok: false,
      reason: "low_score",
      floor: effectiveFloor,
      alertsSentToday: ctx.sentToday,
      dailyCapitalUsed: ctx.dailyCapitalUsed,
      tradeCost,
    };
  }

  const cap = await checkLiveCapitalBudget(db, etToday, trade, adjustedScore, { precomputedUsed: ctx.dailyCapitalUsed });
  if (!cap.ok) {
    const reason: AlertControlLogReason = cap.reason === "low_score" ? "low_score" : "capital_limit";
    logAlertControlDecision({
      ...baseLog,
      dailyCapitalUsed: cap.used,
      decision: "BLOCKED",
      reason,
    });
    return {
      ok: false,
      reason,
      floor: ctx.floor,
      alertsSentToday: ctx.sentToday,
      dailyCapitalUsed: cap.used,
      tradeCost: cap.cost,
    };
  }

  return {
    ok: true,
    floor: effectiveFloor,
    alertsSentToday: ctx.sentToday,
    dailyCapitalUsed: cap.used,
    tradeCost: cap.cost,
    remainingAfter: cap.remaining,
  };
}

/**
 * Enforce ~$10k/day allocated capital (1 contract). When budget left is tight, only higher scores may send (no scoring formula change).
 */
export async function checkLiveCapitalBudget(
  db: Db,
  etDate: string,
  trade: LiveTradeCapitalInput,
  score: number,
  opts?: { precomputedUsed?: number },
): Promise<CapitalGateResult> {
  if (process.env.CAPITAL_LIMIT_DISABLED === "1") {
    const used = opts?.precomputedUsed ?? (await getDailyCapitalUsedUsd(db, etDate));
    const cost = estimateLiveTradeCapitalUsd(trade);
    return { ok: true, used, cost, remaining: Math.max(0, DAILY_CAPITAL_LIMIT_USD - used) };
  }

  const used = opts?.precomputedUsed ?? (await getDailyCapitalUsedUsd(db, etDate));
  const cost = estimateLiveTradeCapitalUsd(trade);
  const remainingBefore = Math.max(0, DAILY_CAPITAL_LIMIT_USD - used);

  if (cost <= 0) {
    return { ok: false, used, cost, remaining: remainingBefore, reason: "capital_limit" };
  }

  const reserveTailActive =
    used >= MIN_CAPITAL_TARGET_USD &&
    remainingBefore < DAILY_CAPITAL_LIMIT_USD * CAPITAL_RESERVE_FRAC &&
    score < CAPITAL_TAIL_MIN_SCORE;
  if (reserveTailActive) {
    return { ok: false, used, cost, remaining: remainingBefore, reason: "low_score" };
  }

  if (used + cost > DAILY_CAPITAL_LIMIT_USD) {
    return { ok: false, used, cost, remaining: remainingBefore, reason: "capital_limit" };
  }

  const remainingAfter = remainingBefore - cost;
  return { ok: true, used, cost, remaining: remainingAfter };
}

function parseBufferWindowMs(): number {
  const raw = parseInt(process.env.LIVE_RANK_BUFFER_WINDOW_MS ?? "", 10);
  const ms = Number.isFinite(raw) && raw > 0 ? raw : 10 * 60 * 1000;
  return Math.max(5 * 60 * 1000, Math.min(15 * 60 * 1000, ms));
}

function parseMinBufferAgeMs(windowMs: number): number {
  const raw = parseInt(process.env.LIVE_RANK_MIN_BUFFER_AGE_MS ?? "", 10);
  // Default lowered to 30s so fills are timely; A+ scores skip wait entirely (see selectBestBufferedSignal).
  const ms = Number.isFinite(raw) && raw > 0 ? raw : 30_000;
  return Math.max(15_000, Math.min(Math.floor(windowMs * 0.9), ms));
}

/** A+ candidates emit on the very next scanner tick (no maturity wait) so high-conviction fills are not stale. */
const A_PLUS_INSTANT_EMIT_SCORE = 83;

function pruneHourlyEmits(nowMs: number): void {
  const cutoff = nowMs - 60 * 60 * 1000;
  while (hourlyRankEmitAt.length && hourlyRankEmitAt[0]! < cutoff) {
    hourlyRankEmitAt.shift();
  }
}

/** Wider hourly window while capital is under target so the session can keep filling toward $7k+ / 25 alerts. */
export function effectiveMaxEmitsPerHour(dailyCapitalUsed: number): number {
  const minTarget = getAlertSystemMode() === "legacy" ? LEGACY_MIN_CAPITAL_TARGET_USD : MIN_CAPITAL_TARGET_USD;
  if (dailyCapitalUsed < minTarget) {
    return Math.min(24, MAX_PER_HOUR * 2);
  }
  return MAX_PER_HOUR;
}

export function canEmitWithinHourlyCap(nowMs: number, dailyCapitalUsed = 0): boolean {
  pruneHourlyEmits(nowMs);
  const cap = effectiveMaxEmitsPerHour(dailyCapitalUsed);
  return hourlyRankEmitAt.length < cap;
}

const HOURLY_EMIT_TIMESTAMPS_MAX = 48;

export function recordHourlyRankEmit(nowMs: number): void {
  hourlyRankEmitAt.push(nowMs);
  pruneHourlyEmits(nowMs);
  while (hourlyRankEmitAt.length > HOURLY_EMIT_TIMESTAMPS_MAX) {
    hourlyRankEmitAt.shift();
  }
}

/**
 * B-band (score < 68) signals are guaranteed to be blocked at emit time by the
 * `low_score` gate in `evaluateLiveAlertEmit`, so admitting them to the rolling
 * buffer wastes capacity that A/A+ candidates need. Drop them at enqueue and
 * return the action so the caller can record the block reason.
 */
export type EnqueueOutcome = "queued" | "rejected_low_score" | "rejected_buffer_key_cap";

/** Cap buffered rows per ticker+direction so one name cannot crowd out the rest (not a score/rank rule). */
const MAX_BUFFER_ROWS_PER_SYMBOL_DIRECTION = 1;

function bufferTickerDirectionKey(trade: { symbol?: string; optionType?: string | null }): string {
  const sym = String(trade.symbol ?? "").toUpperCase();
  const dir = String(trade.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
  return `${sym}_${dir}`;
}

export function enqueueLiveSignalBuffer(
  trade: LiveAlertInsertSnapshot,
  score: number,
  label: RankLabel,
  queuedAt: number,
): EnqueueOutcome {
  if (label !== "A+" && label !== "A") {
    return "rejected_low_score";
  }
  const monopolyKey = bufferTickerDirectionKey(trade);
  const sameKeyIdx: number[] = [];
  for (let i = 0; i < liveSignalBuffer.length; i++) {
    if (bufferTickerDirectionKey(liveSignalBuffer[i]!.trade) === monopolyKey) {
      sameKeyIdx.push(i);
    }
  }
  if (sameKeyIdx.length >= MAX_BUFFER_ROWS_PER_SYMBOL_DIRECTION) {
    let worstIdx = sameKeyIdx[0]!;
    for (const j of sameKeyIdx) {
      const cur = liveSignalBuffer[j]!;
      const w = liveSignalBuffer[worstIdx]!;
      if (cur.score < w.score || (cur.score === w.score && cur.queuedAt < w.queuedAt)) {
        worstIdx = j;
      }
    }
    const worst = liveSignalBuffer[worstIdx]!;
    const incomingBetter =
      score > worst.score || (score === worst.score && queuedAt > worst.queuedAt);
    if (!incomingBetter) {
      return "rejected_buffer_key_cap";
    }
    liveSignalBuffer.splice(worstIdx, 1);
  }
  const capitalCostUsd = estimateLiveTradeCapitalUsd(trade);
  liveSignalBuffer.push({ trade, score, label, queuedAt, capitalCostUsd });
  // Capacity-bound prune: prefer evicting the weaker leg when the same underlying already has
  // CALL + PUT in the buffer (symbol+direction occupancy), so a lone AMD row is not replaced
  // by a slightly higher mega-cap score before emit selection runs.
  if (liveSignalBuffer.length > LIVE_SIGNAL_BUFFER_MAX) {
    liveSignalBuffer.splice(findBufferCapacityEvictionIndex(), 1);
  }
  return "queued";
}

/** Index of row to drop when buffer is over capacity (not a ranking/score rule change). */
function findBufferCapacityEvictionIndex(): number {
  const bySym = new Map<string, number[]>();
  for (let i = 0; i < liveSignalBuffer.length; i++) {
    const sym = String(liveSignalBuffer[i]!.trade.symbol ?? "").toUpperCase();
    let arr = bySym.get(sym);
    if (!arr) {
      arr = [];
      bySym.set(sym, arr);
    }
    arr.push(i);
  }
  for (const idxs of bySym.values()) {
    if (idxs.length >= 2) {
      let worst = idxs[0]!;
      for (const j of idxs) {
        const cur = liveSignalBuffer[j]!;
        const w = liveSignalBuffer[worst]!;
        if (cur.score < w.score || (cur.score === w.score && cur.queuedAt < w.queuedAt)) worst = j;
      }
      return worst;
    }
  }
  let worstIdx = 0;
  for (let i = 1; i < liveSignalBuffer.length; i++) {
    const cur = liveSignalBuffer[i]!;
    const worst = liveSignalBuffer[worstIdx]!;
    if (cur.score < worst.score || (cur.score === worst.score && cur.queuedAt < worst.queuedAt)) worstIdx = i;
  }
  return worstIdx;
}

/** Memory + buffer + optional counters for ops dashboards (rate-limit logs externally if needed). */
export function logScannerHealthSnapshot(extra: Record<string, unknown> = {}): void {
  const b = getLiveBufferStats();
  const m = process.memoryUsage();
  console.log(
    `SCANNER_HEALTH ${JSON.stringify({
      alertSystemVersion: ALERT_SYSTEM_VERSION,
      heapUsedMb: Math.round(m.heapUsed / 1024 / 1024),
      rssMb: Math.round(m.rss / 1024 / 1024),
      externalMb: Math.round((m.external ?? 0) / 1024 / 1024),
      activeSignalsInBuffer: b.size,
      bufferMaxCapacity: b.maxCapacity,
      bufferMaxScore: b.maxScore,
      ...extra,
      at: new Date().toISOString(),
    })}`,
  );
}

export function getLiveBufferStats(): {
  size: number;
  maxScore: number | null;
  maxCapacity: number;
} {
  if (liveSignalBuffer.length === 0) {
    return { size: 0, maxScore: null, maxCapacity: LIVE_SIGNAL_BUFFER_MAX };
  }
  let m = -1;
  for (const b of liveSignalBuffer) {
    if (b.score > m) m = b.score;
  }
  return { size: liveSignalBuffer.length, maxScore: m < 0 ? null : m, maxCapacity: LIVE_SIGNAL_BUFFER_MAX };
}

/**
 * Prune by age, dedupe by symbol (keep best score; tie → newer queue time).
 * Among entries at least MIN_AGE old, pick highest score ≥ floor that passes DB cooldown.
 * At most one emit per call (hourly cap + daily cap enforced by caller context).
 */
export type SelectedBufferedSignal = {
  trade: LiveAlertInsertSnapshot;
  score: number;
  label: RankLabel;
  /** When the candidate was first observed in this ranking window. */
  queuedAt: number;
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
    const e = liveSignalBuffer[i]!;
    // Prune by age + drop any straggler B-band entry that may have been queued
    // before the enqueue-time low-score gate landed. B-band is never emittable.
    if (e.queuedAt < windowCutoff || (e.label !== "A+" && e.label !== "A")) {
      liveSignalBuffer.splice(i, 1);
    }
  }

  // Dedupe per symbol+direction: keep highest score, but on ties prefer the OLDEST queuedAt so
  // a symbol that re-qualifies every scanner tick can still satisfy MIN_BUFFER_AGE_MS.
  // Previously this preferred the newer entry, which reset maturity and caused the
  // matured set to stay empty under steady-state qualification (no alerts ever emitted).
  const bySymbolDirection = new Map<string, BufferedLiveTrade>();
  for (const b of liveSignalBuffer) {
    const sym = String(b.trade.symbol ?? "").toUpperCase();
    const dir = String(b.trade.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
    const key = `${sym}_${dir}`;
    const prev = bySymbolDirection.get(key);
    if (!prev || b.score > prev.score || (b.score === prev.score && b.queuedAt < prev.queuedAt)) {
      bySymbolDirection.set(key, b);
    }
  }

  // A+ candidates emit immediately (no maturity wait); everything else waits for minAgeMs.
  const candidates = [...bySymbolDirection.values()].filter(
    (b) => b.score >= A_PLUS_INSTANT_EMIT_SCORE || nowMs - b.queuedAt >= minAgeMs,
  );
  if (candidates.length === 0) return null;

  const ctx = await getRankThrottleContext(db, etToday, nowMs);
  if (ctx.dailyBlocked) return null;
  logCapitalUtilizationThrottle(ctx);
  if (!canEmitWithinHourlyCap(nowMs, ctx.dailyCapitalUsed)) return null;

  // Final emit-stage diversity guard:
  // - Build a top-ranked window first (quality preserved).
  // - Within that window, keep at most one emit-eligible row per symbol+direction.
  // - Prefer the least-recently-emitted symbols first inside this window.
  // This prevents a small set of names from repeatedly occupying all emit-eligible slots.
  const RECENT_EMIT_WINDOW_MS = getSymbolAlertCooldownMs();
  const recentEmits = await db
    .select({
      symbol: optionTrades.symbol,
      optionType: optionTrades.optionType,
      timestamp: optionTrades.timestamp,
    })
    .from(optionTrades)
    .where(and(gt(optionTrades.timestamp, new Date(nowMs - RECENT_EMIT_WINDOW_MS)), optionTradeIsVisible()))
    .limit(200);

  const lastEmitBySymbolDirection = new Map<string, number>();
  const lastEmitBySymbol = new Map<string, number>();
  for (const r of recentEmits) {
    const sym = String(r.symbol).toUpperCase();
    const dir = String(r.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
    const key = `${sym}_${dir}`;
    const ts = new Date(r.timestamp as any).getTime();
    if (!Number.isFinite(ts)) continue;
    const prevKey = lastEmitBySymbolDirection.get(key) ?? 0;
    if (ts > prevKey) lastEmitBySymbolDirection.set(key, ts);
    const prevSym = lastEmitBySymbol.get(sym) ?? 0;
    if (ts > prevSym) lastEmitBySymbol.set(sym, ts);
  }

  const rankedByScore = [...candidates].sort(
    (a, b) => b.score - a.score || b.queuedAt - a.queuedAt,
  );

  // Suppression bug (fixed): `slice(0, FINAL_EMIT_WINDOW_SIZE)` on global score order could take
  // six different symbol+direction rows that are still only mega-caps (e.g. NVDA_CALL, SPY_PUT,
  // ...), so every other symbol never reached cooldown/capital checks. After ranking, build the
  // emit pool by walking the full sorted list and taking at most one row per underlying symbol
  // until the window is full — still pure score order, no weighting; enforces occupancy so one
  // name cannot occupy every slot via CALL+PUT legs.
  const emitPool: BufferedLiveTrade[] = [];
  const poolSymbolUsed = new Set<string>();
  for (const c of rankedByScore) {
    const sym = String(c.trade.symbol ?? "").toUpperCase();
    if (poolSymbolUsed.has(sym)) {
      if (FINAL_EMIT_DIVERSITY_TRACE) {
        const dir = String(c.trade.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
        console.log(
          `FINAL_EMIT_REJECT_REASON reason=symbol_already_in_emit_pool symbol=${sym} direction=${dir} score=${c.score}`,
        );
      }
      continue;
    }
    poolSymbolUsed.add(sym);
    emitPool.push(c);
    if (emitPool.length >= FINAL_EMIT_WINDOW_SIZE) break;
  }

  if (FINAL_EMIT_DIVERSITY_TRACE) {
    const occ: Record<string, number> = {};
    for (const b of liveSignalBuffer) {
      const s = String(b.trade.symbol ?? "").toUpperCase();
      occ[s] = (occ[s] ?? 0) + 1;
    }
    console.log(`SYMBOL_OCCUPANCY ${JSON.stringify(occ)}`);
    console.log(
      `FINAL_EMIT_POOL ${JSON.stringify(
        emitPool.map((x) => ({
          symbol: String(x.trade.symbol ?? "").toUpperCase(),
          direction: String(x.trade.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL",
          score: x.score,
        })),
      )}`,
    );
  }

  const prioritized = [...emitPool].sort((a, b) => {
    const aSym = String(a.trade.symbol).toUpperCase();
    const bSym = String(b.trade.symbol).toUpperCase();
    const aDir = String(a.trade.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
    const bDir = String(b.trade.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
    const aKey = `${aSym}_${aDir}`;
    const bKey = `${bSym}_${bDir}`;
    const aLastDir = lastEmitBySymbolDirection.get(aKey) ?? 0;
    const bLastDir = lastEmitBySymbolDirection.get(bKey) ?? 0;
    if (aLastDir !== bLastDir) return aLastDir - bLastDir;
    const aLastSym = lastEmitBySymbol.get(aSym) ?? 0;
    const bLastSym = lastEmitBySymbol.get(bSym) ?? 0;
    if (aLastSym !== bLastSym) return aLastSym - bLastSym;
    return b.score - a.score || b.queuedAt - a.queuedAt;
  });

  const cooldownCutoff = new Date(nowMs - cooldownMs);

  for (const c of prioritized) {
    const direction = String(c.trade.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
    const recent = await db
      .select({ id: optionTrades.id })
      .from(optionTrades)
      .where(and(
        eq(optionTrades.symbol, c.trade.symbol),
        eq(optionTrades.optionType, direction),
        gt(optionTrades.timestamp, cooldownCutoff),
        optionTradeIsVisible(),
      ))
      .limit(1);

    if (recent.length > 0) {
      logAlertControlDecision({
        symbol: c.trade.symbol,
        score: c.score,
        label: c.label,
        tradeCost: c.capitalCostUsd,
        dailyCapitalUsed: ctx.dailyCapitalUsed,
        alertsSentToday: ctx.sentToday,
        decision: "BLOCKED",
        reason: "cooldown_symbol",
      });
      // Prevent a cooled-down symbol from monopolizing the buffer and starving
      // other tickers while it is ineligible to emit.
      for (let i = liveSignalBuffer.length - 1; i >= 0; i--) {
        const b = liveSignalBuffer[i]!;
        const bDir = String(b.trade.optionType ?? "").toUpperCase().startsWith("P")
          ? "PUT"
          : "CALL";
        if (b.trade.symbol === c.trade.symbol && bDir === direction) {
          liveSignalBuffer.splice(i, 1);
        }
      }
      continue;
    }

    const ev = await evaluateLiveAlertEmit(
      db,
      etToday,
      { ...c.trade, symbol: c.trade.symbol },
      c.score,
      c.label,
      nowMs,
      ctx,
    );
    if (!ev.ok) continue;

    for (let i = liveSignalBuffer.length - 1; i >= 0; i--) {
      const b = liveSignalBuffer[i]!;
      const bDir = String(b.trade.optionType ?? "").toUpperCase().startsWith("P")
        ? "PUT"
        : "CALL";
      if (b.trade.symbol === c.trade.symbol && bDir === direction) {
        liveSignalBuffer.splice(i, 1);
      }
    }

    return {
      trade: c.trade,
      score: c.score,
      label: c.label,
      queuedAt: c.queuedAt,
      capital: {
        used: ev.dailyCapitalUsed,
        cost: ev.tradeCost,
        remaining: ev.remainingAfter,
      },
    };
  }

  return null;
}
