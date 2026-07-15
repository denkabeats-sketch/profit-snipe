/**
 * Single source of truth for auto-exit rules (live position monitor, intraday replay,
 * historical simulateDailyExit). All percentages are whole numbers, e.g. -50 = -50%.
 *
 * Intended flow (defaults below):
 *   1. Hard stop ≈ POSITION_STOP_LOSS_PCT (-50%) — premium touches adverse extreme for the bar.
 *   2. Pre-trail bank: peak reached POSITION_PRE_TRAIL_TAKE_PROFIT_PCT (+20%) but trailing not armed yet;
 *      exit when close retraces through +20% (lock profit).
 *   3. Trailing arms after peak ≥ POSITION_TRAIL_ACTIVATE_PCT (+25%); then exit when profit
 *      gives back POSITION_TRAIL_DRAWDOWN_PCT (5 percentage points from peak).
 *      Any profit-taking exit is booked at least POSITION_PRE_TRAIL_TAKE_PROFIT_PCT (+20%) — never below.
 *
 * Env vars (optional):
 *   POSITION_STOP_LOSS_PCT          default -50
 *   POSITION_TRAIL_ACTIVATE_PCT    default 25   — trailing arms only after peak P&L ≥ this
 *   POSITION_TRAIL_DRAWDOWN_PCT    default 5    — exit when current ≤ peak − this (percentage points)
 *   POSITION_PRE_TRAIL_TAKE_PROFIT_PCT default 20 — only while peak < trail arm: bank on retrace through this % (never arms if peak reached trail activate first)
 *   POSITION_FIXED_TAKE_PROFIT_PCT unset       — optional extra fixed TP (rare); pre-trail bank is separate
 *   POSITION_MAX_HOLD_DAYS          default 13
 *   POSITION_DISABLE_TRAILING_EXIT  true/1     — only stop-loss / expiry / manual (no trail)
 */

export type ResolvedPositionExitConfig = {
  stopLossPct: number;
  trailActivatePct: number;
  trailDrawdownPct: number;
  /**
   * Bank profit at this % only before trailing arms (peak never reached `trailActivatePct`).
   * Exit when peak has reached at least this level and current P&L retraces to this level (percentage points).
   */
  preTrailTakeProfitPct: number;
  /** If set, historical-style exit can lock gains when price retraces through this level (percent). */
  fixedTakeProfitPct: number | null;
  maxHoldDays: number;
  trailingDisabled: boolean;
};

function parseNum(envVal: string | undefined, fallback: number): number {
  if (envVal == null || envVal === "") return fallback;
  const n = Number(envVal);
  return Number.isFinite(n) ? n : fallback;
}

export function resolvePositionExitConfig(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): ResolvedPositionExitConfig {
  const fixedRaw = env.POSITION_FIXED_TAKE_PROFIT_PCT;
  let fixedTakeProfitPct: number | null = null;
  if (fixedRaw != null && fixedRaw !== "") {
    const n = Number(fixedRaw);
    if (Number.isFinite(n)) fixedTakeProfitPct = n;
  }

  return {
    stopLossPct: parseNum(env.POSITION_STOP_LOSS_PCT, -50),
    trailActivatePct: parseNum(env.POSITION_TRAIL_ACTIVATE_PCT, 25),
    trailDrawdownPct: parseNum(env.POSITION_TRAIL_DRAWDOWN_PCT, 5),
    preTrailTakeProfitPct: parseNum(env.POSITION_PRE_TRAIL_TAKE_PROFIT_PCT, 20),
    fixedTakeProfitPct,
    maxHoldDays: Math.max(1, Math.floor(parseNum(env.POSITION_MAX_HOLD_DAYS, 13))),
    trailingDisabled:
      String(env.POSITION_DISABLE_TRAILING_EXIT ?? "").toLowerCase() === "true" ||
      env.POSITION_DISABLE_TRAILING_EXIT === "1",
  };
}

/** Minimum booked P&L % for any PROFIT_TARGET exit (trail, fixed TP, pre-trail). Stop-loss unchanged. */
export function minTakeProfitExitPct(cfg: ResolvedPositionExitConfig): number {
  return Math.max(0, cfg.preTrailTakeProfitPct);
}