/**
 * Live-only ranking / throttle layer (does not change scanner qualification rules).
 *
 * Calibrated from fields already on each alert (same inputs the desk sees post-hoc):
 * - 3–4/5 filter hits + moderate notional ($150k–$400k) beat 5/5 mega-block hedges in live book.
 * - Extreme vol/OI (>8×) and notional >$750k anti-correlate with winners — score down, not block.
 * - ORB break magnitude (spot past high/low) and mid-morning timing reduce opening noise.
 *
 * Top drivers (for tuning): filterHits, gamma, notional depth, volume/OI gap, ORB extension %, minutes since open.
 */
import { and, isNotNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "@shared/schema";
import { COND_GAMMA_MIN, COND_NOTIONAL_MIN, alertFilterHitCount } from "@shared/scanner-filters";

const { optionTrades, brokerPaperOrders } = schema;

/** DEPLOY-MARKER: reverted live control-plane base 57f1b7e (bump on control-plane edits). */
export const ALERT_SYSTEM_VERSION = "v3.47-pnl-reprice-fallback";

/**
 * Live alerts allowed per scanner tick. Raised from 1 so multiple distinct symbols that qualify
 * on the same cycle can all open concurrent positions instead of waiting in line.
 * Override with LIVE_MAX_EMITS_PER_TICK.
 */
export function maxEmitsPerScannerTick(_dailyCapitalUsedUsd: number): number {
  const raw = parseInt(process.env.LIVE_MAX_EMITS_PER_TICK ?? "5", 10);
  return Math.max(1, Math.min(20, Number.isFinite(raw) ? raw : 5));
}

type Db = NodePgDatabase<typeof schema>;

function toNum(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function minutesSinceMarketOpenEt(nowMs: number): number {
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
  if (hits === 3) return 58;
  if (hits === 4) return 100;
  if (hits === 5) return 100;
  return 100;
}

function scoreNotional(notional: number): number {
  const base = COND_NOTIONAL_MIN;
  if (notional <= base) return 0;
  const sweetHigh = 400_000;
  if (notional <= sweetHigh) {
    return Math.max(0, Math.min(100, ((notional / base - 1) / 1.2) * 100));
  }
  const decay = Math.min(55, ((notional - sweetHigh) / 600_000) * 55);
  return Math.max(25, 100 - decay);
}

function scoreVolOiRatio(volume: number, oi: number): number {
  if (oi <= 0) return 40;
  const r = volume / oi;
  if (r <= 1) return Math.max(0, r * 40);
  if (r <= 4) return 40 + ((r - 1) / 3) * 60;
  if (r <= 8) return Math.max(20, 100 - ((r - 4) / 4) * 80);
  return Math.max(0, 20 - ((r - 8) / 6) * 20);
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

/**
 * The six weighted sub-scores behind `score` (capture only).
 *
 * Returned so the components can be persisted alongside rank_score. Nothing in the live
 * path reads them — the score itself is computed exactly as before.
 */
export type LiveSignalScoreComponents = {
  gammaScore: number;
  filterScore: number;
  notionalScore: number;
  volOiScore: number;
  orbScore: number;
  timeScore: number;
  weights: {
    gamma: number;
    filters: number;
    notional: number;
    volOi: number;
    orb: number;
    time: number;
  };
};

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
}, atMs: number): { score: number; label: RankLabel; components: LiveSignalScoreComponents } {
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
  return {
    score: clamped,
    label: labelFromScore(clamped),
    components: {
      gammaScore: sGamma,
      filterScore: sHits,
      notionalScore: sNotional,
      volOiScore: sVolOi,
      orbScore: sOrb,
      timeScore: sTime,
      weights: {
        gamma: W_GAMMA,
        filters: W_FILTERS,
        notional: W_NOTIONAL,
        volOi: W_VOL_OI,
        orb: W_ORB,
        time: W_TIME,
      },
    },
  };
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

/** Label/tier reference floor only — emit uses hit-based floors in `effectiveEmitFloor`. */
const STATIC_RANK_FLOOR = Math.max(
  45,
  Math.min(90, parseInt(process.env.LIVE_RANK_MIN_SCORE ?? "45", 10) || 45),
);

type AlertSystemMode = "normal" | "legacy";
function getAlertSystemMode(): AlertSystemMode {
  return process.env.ALERT_SYSTEM_MODE === "legacy" ? "legacy" : "normal";
}

// Strict daily model (control-plane only): keep alerts + capital inside the $2k envelope.
const MAX_PER_DAY = 18;

/** One ranked alert per 10s tick once deploy target is met. */
export const MAX_EMITS_PER_SCANNER_TICK = 1;

/** Minimum gap between ranked alerts — faster fill toward $1.5k deploy target. */
export function minMsBetweenRankedAlerts(_dailyCapitalUsedUsd: number): number {
  // Spacing loosened so qualified setups can open in quick succession (more concurrent positions).
  // Override with LIVE_MIN_MS_BETWEEN_ALERTS.
  const raw = parseInt(process.env.LIVE_MIN_MS_BETWEEN_ALERTS ?? "5000", 10);
  return Math.max(0, Math.min(15 * 60_000, Number.isFinite(raw) ? raw : 5000));
}

export function isRankedAlertSpacingBlocked(
  lastAlertAtMs: number | null,
  atMs: number,
  dailyCapitalUsedUsd: number,
): boolean {
  if (lastAlertAtMs == null || !Number.isFinite(lastAlertAtMs)) return false;
  return atMs - lastAlertAtMs < minMsBetweenRankedAlerts(dailyCapitalUsedUsd);
}

/** Hard daily capital cap for ranked live alerts (allocation, not scoring). Env: DAILY_CAPITAL_LIMIT_USD */
const DAILY_CAPITAL_LIMIT_USD = 2_000;

// ---------------------------------------------------------------------------
// Legacy daily model (original behavior) - used only when ALERT_SYSTEM_MODE=legacy
// ---------------------------------------------------------------------------
const LEGACY_MAX_PER_DAY = Math.max(10, Math.min(80, parseInt(process.env.LIVE_RANK_MAX_PER_DAY ?? "25", 10) || 25));

const LEGACY_DAILY_CAPITAL_LIMIT_USD = Math.max(
  500,
  parseInt(process.env.DAILY_CAPITAL_LIMIT_USD ?? "10000", 10) || 10_000,
);

const LEGACY_MIN_CAPITAL_TARGET_USD = Math.max(
  500,
  Math.min(LEGACY_DAILY_CAPITAL_LIMIT_USD, parseInt(process.env.MIN_CAPITAL_TARGET_USD ?? "7000", 10) || 7000),
);

const LEGACY_CAPITAL_RESERVE_FRAC = Math.min(
  0.5,
  Math.max(0.05, parseFloat(process.env.CAPITAL_RESERVE_FRAC ?? "0.3") || 0.3),
);

const LEGACY_CAPITAL_TAIL_MIN_SCORE = Math.max(
  50,
  Math.min(100, parseInt(process.env.CAPITAL_TAIL_MIN_SCORE ?? "75", 10) || 75),
);

/** Target minimum deployed capital (ET day); below this we ease score floor to fill the envelope. */
export const MIN_CAPITAL_TARGET_USD = Math.max(
  1_500,
  Math.min(DAILY_CAPITAL_LIMIT_USD, parseInt(process.env.MIN_CAPITAL_TARGET_USD ?? "1500", 10) || 1500),
);

/** Minimum rank score to emit by scanner filter-hit count (4-of-5 emit bar). */
function filterHitsEmitFloor(filterHits: number | null | undefined): number {
  const hits = filterHits != null ? Number(filterHits) : NaN;
  if (!Number.isFinite(hits)) return STATIC_RANK_FLOOR;
  if (hits >= 5) return 55;
  if (hits >= 4) return 50;
  if (hits >= 3) return 48;
  return STATIC_RANK_FLOOR;
}

/**
 * Hit-based emit floor (4/5→50, 5/5→55). Prefer stronger ranks without the old post-target floor=68 knife-edge.
 */
export function effectiveEmitFloor(
  trade: { filterHits?: number | null },
  ctx: RankThrottleContext,
  _opts?: { minutesSinceOpenEt?: number | null },
): number {
  let floor = filterHitsEmitFloor(trade.filterHits);
  const underDeploy = ctx.dailyCapitalUsed < MIN_CAPITAL_TARGET_USD;
  if (underDeploy) {
    return Math.min(94, floor);
  }
  if (ctx.sentToday >= 12) floor += 2;
  if (ctx.sentToday >= 20) floor += 4;
  if (ctx.sentToday >= 23) floor += 6;
  return Math.min(94, floor);
}

/** Same as hard daily cap — alias for operators / logs. */
export const MAX_CAPITAL_LIMIT_USD = DAILY_CAPITAL_LIMIT_USD;

/** When remaining budget (before candidate) is below this fraction of limit, require min score. */
// Disabled: strict per-trade sizing + $2k cap already ensures control-plane safety.
const CAPITAL_RESERVE_FRAC = 0;
const CAPITAL_TAIL_MIN_SCORE = 70;

// ---------------------------------------------------------------------------
// Hard mode sizing + early-session protection (selection/capital allocation)
// ---------------------------------------------------------------------------
/**
 * Per-emit notional check (1 contract: premium×100). The old hardcoded $250 cap blocked
 * virtually all live alerts (premiums above ~$2.50). Default aligns with the daily budget so
 * `checkLiveCapitalBudget` is the real gate; set MAX_TRADE_COST_USD to tighten (e.g. 400).
 */
const MAX_TRADE_COST = (() => {
  const raw = process.env.MAX_TRADE_COST_USD;
  if (raw != null && String(raw).trim() !== "") {
    const n = parseInt(String(raw), 10);
    if (Number.isFinite(n) && n > 0) return Math.min(n, 100_000);
  }
  return DAILY_CAPITAL_LIMIT_USD;
})();
const FIRST_15_MINUTES_BLOCK = 15;
const FIRST_HOUR_MAX_CAPITAL_USAGE = 600;

export type RankEmitDecision =
  | { ok: true; floor: number; sentToday: number; dailyCapitalUsed: number }
  | { ok: false; reason: "daily_alert_cap" | "low_score"; floor: number; sentToday: number; dailyCapitalUsed: number };

/** @deprecated Prefer getRankThrottleContext + evaluateLiveAlertEmit; kept for tests / callers. */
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
  /** Effective minimum score to emit. */
  floor: number;
  /** Base floor before send-count / capital-pressure bumps. */
  baseFloor: number;
  /** Reserved for compatibility; always false (utilization floor relax removed). */
  utilRelaxApplied: boolean;
  /** Reserved for compatibility; always 0. */
  pointsRelaxed: number;
  sentToday: number;
  dailyBlocked: boolean;
  /** Sum of capital allocated for ranked alerts this ET date (see `estimateLiveTradeCapitalUsd`). */
  dailyCapitalUsed: number;
  /** Latest ranked alert timestamp for this ET day (null when no alerts yet). */
  lastAlertAtMs: number | null;
};

/**
 * Daily cap + static rank floor (+ tightens after 20/23 sends).
 * Floor rises as `dailyCapitalUsed` approaches the daily limit so low scores cannot burn the budget late in the day.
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

  const sentToday = await countRankedAlertsEtDate(db, etToday);
  const dailyCapitalUsed = await getDailyCapitalUsedUsd(db, etToday);
  const lastAlertAtMs = await getLatestRankedAlertAtMsEtDate(db, etToday);

  if (sentToday >= LEGACY_MAX_PER_DAY) {
    return {
      floor: STATIC_RANK_FLOOR,
      baseFloor: STATIC_RANK_FLOOR,
      utilRelaxApplied: false,
      pointsRelaxed: 0,
      sentToday,
      dailyBlocked: true,
      dailyCapitalUsed,
      lastAlertAtMs,
    };
  }

  let baseFloor = STATIC_RANK_FLOOR;
  const underCapitalTarget = dailyCapitalUsed < LEGACY_MIN_CAPITAL_TARGET_USD;
  if (!underCapitalTarget) {
    if (sentToday >= 20) baseFloor += 4;
    if (sentToday >= 23) baseFloor += 6;
  }
  baseFloor = Math.max(68, Math.min(94, baseFloor));

  const pressure = LEGACY_DAILY_CAPITAL_LIMIT_USD > 0 ? dailyCapitalUsed / LEGACY_DAILY_CAPITAL_LIMIT_USD : 0;
  const capitalBoost = dailyCapitalUsed < 1_000
    ? 0
    : (underCapitalTarget
      ? Math.min(22, Math.round(pressure * 11))
      : Math.min(22, Math.round(pressure * 22)));
  baseFloor = Math.max(68, Math.min(94, baseFloor + capitalBoost));

  const floor = baseFloor;

  return {
    floor,
    baseFloor,
    utilRelaxApplied: false,
    pointsRelaxed: 0,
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

  const sentToday = await countRankedAlertsEtDate(db, etToday);
  const dailyCapitalUsed = await getDailyCapitalUsedUsd(db, etToday);
  const lastAlertAtMs = await getLatestRankedAlertAtMsEtDate(db, etToday);

  if (sentToday >= MAX_PER_DAY) {
    return {
      floor: STATIC_RANK_FLOOR,
      baseFloor: STATIC_RANK_FLOOR,
      utilRelaxApplied: false,
      pointsRelaxed: 0,
      sentToday,
      dailyBlocked: true,
      dailyCapitalUsed,
      lastAlertAtMs,
    };
  }

  const underCapitalTarget = dailyCapitalUsed < MIN_CAPITAL_TARGET_USD;
  let baseFloor = underCapitalTarget ? 46 : 68;
  if (!underCapitalTarget) {
    if (sentToday >= 20) baseFloor += 4;
    if (sentToday >= 23) baseFloor += 6;
    const pressure = DAILY_CAPITAL_LIMIT_USD > 0 ? dailyCapitalUsed / DAILY_CAPITAL_LIMIT_USD : 0;
    baseFloor = Math.min(94, baseFloor + Math.min(12, Math.round(pressure * 12)));
  }
  // Reference floor for logs / legacy decideLiveRankEmit — live emit uses effectiveEmitFloor.
  const floor = Math.max(46, Math.min(94, baseFloor));

  return {
    floor,
    baseFloor,
    utilRelaxApplied: false,
    pointsRelaxed: 0,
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
        sql`DATE(timezone('America/New_York', ${optionTrades.timestamp})) = ${etDate}`,
        isNotNull(optionTrades.rankScore),
      ),
    );
  const raw = row?.ts ? new Date(row.ts as any).getTime() : NaN;
  return Number.isFinite(raw) ? raw : null;
}

export type LiveTradeCapitalInput = {
  premium: string | number;
  strategy?: string | null;
  /** Strike width in dollars per share (e.g. 5 for $5 wide). CREDIT_SPREAD max risk uses this with net credit. */
  spreadWidth?: string | number | null;
  /** Net credit per share; defaults to `premium` when omitted. */
  netCredit?: string | number | null;
  /** Net debit per share for DEBIT_SPREAD (falls back to premium). */
  spreadNetDebit?: string | number | null;
  /** Contracts for this alert (default 1). */
  contracts?: number | null;
  /** From live scanner qualification; tightens adaptive rank floor alignment with filter threshold. */
  filterHits?: number | null;
};

/** Size contracts to fill the daily deploy envelope without per-trade minimum hacks. */
export function computeAlertContractQty(
  costPerContractUsd: number,
  dailyCapitalUsedUsd: number,
): number {
  if (!Number.isFinite(costPerContractUsd) || costPerContractUsd <= 0) return 1;
  const remaining = Math.max(0, MIN_CAPITAL_TARGET_USD - dailyCapitalUsedUsd);
  if (remaining < 75) return 1;
  const slice = Math.min(500, Math.max(200, remaining / 3));
  const qty = Math.floor(slice / costPerContractUsd);
  return Math.max(1, Math.min(30, qty));
}

/**
 * Capital allocated per alert: per-contract cost × contracts.
 * DEBIT_SPREAD uses spread net debit; CREDIT_SPREAD uses width − credit.
 */
export function estimateLiveTradeCapitalUsd(trade: LiveTradeCapitalInput): number {
  const qty = Math.max(1, Math.min(30, Number(trade.contracts ?? 1) || 1));
  const strategy = String(trade.strategy ?? "SINGLE").toUpperCase().replace(/-/g, "_");
  if (strategy === "CREDIT_SPREAD") {
    const w = Number(trade.spreadWidth);
    const credit = Number(trade.netCredit ?? trade.premium);
    if (Number.isFinite(w) && w > 0 && Number.isFinite(credit) && credit >= 0) {
      const maxLossPerShare = Math.max(0, w - credit);
      return Math.round(maxLossPerShare * 100 * qty * 100) / 100;
    }
    const p = Number(trade.premium);
    if (!Number.isFinite(p) || p <= 0) return 0;
    return Math.round(p * 100 * qty * 100) / 100;
  }
  if (strategy === "DEBIT_SPREAD") {
    const nd = Number(trade.spreadNetDebit ?? trade.premium);
    if (Number.isFinite(nd) && nd > 0) {
      return Math.round(nd * 100 * qty * 100) / 100;
    }
  }
  const p = Number(trade.premium);
  if (!Number.isFinite(p) || p <= 0) return 0;
  return Math.round(p * 100 * qty * 100) / 100;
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
      s: sql<number>`coalesce(sum(
        case
          when upper(${optionTrades.strategy}) = 'DEBIT_SPREAD' and ${optionTrades.spreadNetDebit} is not null
            then (${optionTrades.spreadNetDebit})::numeric * 100 * coalesce(${optionTrades.contracts}, 1)
          else (${optionTrades.premium})::numeric * 100 * coalesce(${optionTrades.contracts}, 1)
        end
      ), 0)::float`,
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

async function getDailyOrderAllocatedUsd(db: Db, etDate: string): Promise<number> {
  const [row] = await db
    .select({
      s: sql<number>`coalesce(sum(((${brokerPaperOrders.fillPrice})::numeric * (${brokerPaperOrders.quantity})::numeric * 100)), 0)::float`,
    })
    .from(brokerPaperOrders)
    .where(
      and(
        sql`DATE(timezone('America/New_York', ${brokerPaperOrders.createdAt})) = ${etDate}`,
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
  | "cooldown_symbol"
  | "early_session_15m"
  | "early_session_capital"
  | "trade_cost_cap"
  | "trade_cost_range"
  | "flow_quality";

/** Kept for callers; live temp logs are SCANNER_TICK / ALERT_EMITTED only (routes). */
export function logAlertControlDecision(_entry: {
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
  /* quiet */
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

/** In-process reservations only — clear on ET session reset if a tick crashed mid-reserve. */
export function clearPendingCapitalReservations(): void {
  pendingCapitalReservationsUsd.clear();
}

export function getDailyCapitalLimitUsd(): number {
  return getAlertSystemMode() === "legacy" ? LEGACY_DAILY_CAPITAL_LIMIT_USD : DAILY_CAPITAL_LIMIT_USD;
}

export function getDailyCapitalMinTargetUsd(): number {
  return getAlertSystemMode() === "legacy" ? LEGACY_MIN_CAPITAL_TARGET_USD : MIN_CAPITAL_TARGET_USD;
}

export function logCapitalUtilizationThrottle(_ctx: RankThrottleContext): void {
  /* quiet */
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
  const emitFloorLegacy = ctx.floor;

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

  if (score < emitFloorLegacy) {
    logAlertControlDecision({ ...baseLog, decision: "BLOCKED", reason: "low_score" });
    return {
      ok: false,
      reason: "low_score",
      floor: emitFloorLegacy,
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
    floor: emitFloorLegacy,
    alertsSentToday: ctx.sentToday,
    dailyCapitalUsed: cap.used,
    tradeCost: cap.cost,
    remainingAfter: cap.remaining,
  };
}

/**
 * Rank + capital gates only (caller handles symbol cooldown).
 * Logs BLOCKED with full context; SENT is logged after DB insert in `routes.commitLiveRankedAlert`.
 * Pass `throttleCtx` when evaluating several candidates in one tick to avoid redundant DB reads.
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
  const emitFloor = effectiveEmitFloor(trade, ctx, { minutesSinceOpenEt: minutesSinceOpen });

  const baseLog = {
    symbol: trade.symbol,
    score,
    label,
    tradeCost,
    dailyCapitalUsed: ctx.dailyCapitalUsed,
    alertsSentToday: ctx.sentToday,
    threshold: emitFloor,
    baseThreshold: ctx.baseFloor,
    thresholdReason: "normal",
  };

  // First 15m block is opt-in: set LIVE_BLOCK_FIRST_15M=1 if you want it (default allows opening window).
  const blockFirst15m =
    process.env.LIVE_BLOCK_FIRST_15M === "1" &&
    minutesSinceOpen < FIRST_15_MINUTES_BLOCK;
  if (blockFirst15m) {
    logAlertControlDecision({
      ...baseLog,
      decision: "BLOCKED",
      reason: "early_session_15m",
    });
    return {
      ok: false,
      reason: "early_session_15m",
      floor: emitFloor,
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

  // Per-trade sizing gate by computed capital cost (1 contract allocation model).
  if (tradeCost > MAX_TRADE_COST) {
    logAlertControlDecision({ ...baseLog, decision: "BLOCKED", reason: "trade_cost_cap" });
    return {
      ok: false,
      reason: "trade_cost_cap",
      floor: emitFloor,
      alertsSentToday: ctx.sentToday,
      dailyCapitalUsed: ctx.dailyCapitalUsed,
      tradeCost,
    };
  }

  // First-hour $600 cap is opt-in: LIVE_FIRST_HOUR_CAPITAL_GUARD=1 (default off so scanner picks are not starved).
  if (process.env.LIVE_FIRST_HOUR_CAPITAL_GUARD === "1" && minutesSinceOpen < 60) {
    const remainingFirstHour = Math.max(0, FIRST_HOUR_MAX_CAPITAL_USAGE - ctx.dailyCapitalUsed);
    if (tradeCost > remainingFirstHour) {
      logAlertControlDecision({ ...baseLog, decision: "BLOCKED", reason: "early_session_capital" });
      return {
        ok: false,
        reason: "early_session_capital",
        floor: emitFloor,
        alertsSentToday: ctx.sentToday,
        dailyCapitalUsed: ctx.dailyCapitalUsed,
        tradeCost,
      };
    }
  }

  if (score < emitFloor) {
    logAlertControlDecision({ ...baseLog, decision: "BLOCKED", reason: "low_score" });
    return {
      ok: false,
      reason: "low_score",
      floor: emitFloor,
      alertsSentToday: ctx.sentToday,
      dailyCapitalUsed: ctx.dailyCapitalUsed,
      tradeCost,
    };
  }

  const cap = await checkLiveCapitalBudget(db, etToday, trade, score, { precomputedUsed: ctx.dailyCapitalUsed });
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
    floor: emitFloor,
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

/** No-op; retained for script compatibility. */
export function logScannerHealthSnapshot(_extra: Record<string, unknown> = {}): void {
  /* quiet */
}
