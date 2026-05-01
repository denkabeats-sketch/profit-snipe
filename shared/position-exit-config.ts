/**
 * Single source of truth for auto-exit rules (live position monitor, intraday replay,
 * historical simulateDailyExit). Percentages are whole numbers (e.g. -50 = -50%, +20 = +20%).
 *
 * Official profit path:
 *   +20% target — no instant close; grace window after first touch.
 *   After grace, if peak never reached runner level — exit when P/L falls below +20%.
 *   At +25%+ peak — runner: exit only when P/L trails runnerDrawdown pp below peak.
 *
 * Env (optional):
 *   POSITION_STOP_LOSS_PCT           default -50
 *   POSITION_PROFIT_TARGET_PCT       default 20
 *   POSITION_GRACE_MS_AFTER_TARGET       default 60000 (clamped 30000–90000); alias POSITION_GRACE_MS_AFTER_TARGET_HIT
 *   POSITION_TRAIL_ACTIVATE_PCT       default 25  (runner arms at this peak P/L)
 *   POSITION_TRAIL_DRAWDOWN_PCT       default 5   (percentage points off peak)
 *   POSITION_MAX_HOLD_DAYS            default 13
 *   POSITION_DISABLE_TRAILING_EXIT    true/1 — disables runner trailing only (grace/fade still apply)
 */

export type ResolvedPositionExitConfig = {
  stopLossPct: number;
  profitTargetPct: number;
  graceMsAfterTargetHit: number;
  /** Peak P/L % at which runner (trail-from-peak) arms; env POSITION_TRAIL_ACTIVATE_PCT. */
  runnerActivatePct: number;
  trailDrawdownPct: number;
  maxHoldDays: number;
  trailingDisabled: boolean;
};

function parseNum(envVal: string | undefined, fallback: number): number {
  if (envVal == null || envVal === "") return fallback;
  const n = Number(envVal);
  return Number.isFinite(n) ? n : fallback;
}

const GRACE_MS_DEFAULT = 60_000;
const GRACE_MS_MIN = 30_000;
const GRACE_MS_MAX = 90_000;

function parseGraceMs(envVal: string | undefined): number {
  if (envVal == null || String(envVal).trim() === "") return GRACE_MS_DEFAULT;
  const n = Number(envVal);
  if (!Number.isFinite(n)) return GRACE_MS_DEFAULT;
  return Math.min(GRACE_MS_MAX, Math.max(GRACE_MS_MIN, Math.floor(n)));
}

export function resolvePositionExitConfig(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): ResolvedPositionExitConfig {
  return {
    stopLossPct: parseNum(env.POSITION_STOP_LOSS_PCT, -50),
    profitTargetPct: parseNum(env.POSITION_PROFIT_TARGET_PCT, 20),
    graceMsAfterTargetHit: parseGraceMs(
      env.POSITION_GRACE_MS_AFTER_TARGET ?? env.POSITION_GRACE_MS_AFTER_TARGET_HIT,
    ),
    runnerActivatePct: parseNum(env.POSITION_TRAIL_ACTIVATE_PCT, 25),
    trailDrawdownPct: parseNum(env.POSITION_TRAIL_DRAWDOWN_PCT, 5),
    maxHoldDays: Math.max(1, Math.floor(parseNum(env.POSITION_MAX_HOLD_DAYS, 13))),
    trailingDisabled:
      String(env.POSITION_DISABLE_TRAILING_EXIT ?? "").toLowerCase() === "true" ||
      env.POSITION_DISABLE_TRAILING_EXIT === "1",
  };
}
