/**
 * Single source of truth for auto-exit rules (live position monitor, intraday replay,
 * historical simulateDailyExit). All percentages are whole numbers, e.g. -50 = -50%.
 *
 * Intended flow (defaults below):
 *   1. Hard stop ≈ POSITION_STOP_LOSS_PCT (-50%) — premium touches adverse extreme for the bar.
 *   2. Breakeven: once peak ≥ POSITION_BREAKEVEN_ARM_PCT (+15%), the stop rises to 0%. A trade
 *      that was green cannot ride back through to the −50% stop (live book: 15 overnight
 *      losers had already been +15% the same day).
 *   3. Pre-trail bank: peak reached POSITION_PRE_TRAIL_TAKE_PROFIT_PCT (+20% single / spread)
 *      but trailing not armed yet; exit when close retraces through that bank level.
 *   4. Trailing arms after peak ≥ POSITION_TRAIL_ACTIVATE_PCT (+25% single / spread); then exit
 *      when profit gives back POSITION_TRAIL_DRAWDOWN_PCT (5 percentage points from peak).
 *      TARGET exits never fire while live P&L is below the bank floor (spreads ≥ +20%).
 *
 * Env vars (optional):
 *   POSITION_STOP_LOSS_PCT          default -50
 *   POSITION_BREAKEVEN_ARM_PCT     default 15   — once peak ≥ this, stop moves to 0%
 *   POSITION_TRAIL_ACTIVATE_PCT    default 25   — trailing arms only after peak P&L ≥ this (singles)
 *   POSITION_TRAIL_DRAWDOWN_PCT    default 5    — exit when current ≤ peak − this (percentage points)
 *   POSITION_PRE_TRAIL_TAKE_PROFIT_PCT default 20 — singles bank level / TARGET floor
 *   POSITION_SPREAD_PRE_TRAIL_TAKE_PROFIT_PCT default 20 — debit-spread bank / TARGET floor
 *   POSITION_SPREAD_TRAIL_ACTIVATE_PCT default 25 — debit-spread trail arm
 *   POSITION_FIXED_TAKE_PROFIT_PCT unset       — optional extra fixed TP (rare); pre-trail bank is separate
 *   POSITION_MAX_HOLD_DAYS          default 13
 *   POSITION_DISABLE_TRAILING_EXIT  true/1     — only stop-loss / expiry / manual (no trail)
 */

export type ResolvedPositionExitConfig = {
  stopLossPct: number;
  /** Once peak P&L ≥ this %, the hard stop rises from stopLossPct to 0 (breakeven). */
  breakevenArmPct: number;
  trailActivatePct: number;
  trailDrawdownPct: number;
  /**
   * Bank profit at this % only before trailing arms (peak never reached `trailActivatePct`).
   * Exit when peak has reached at least this level and current P&L retraces to this level (percentage points).
   */
  preTrailTakeProfitPct: number;
  /** Debit-spread bank / TARGET floor (default 20%). */
  spreadPreTrailTakeProfitPct: number;
  /** Debit-spread trailing arm threshold (default 25%). */
  spreadTrailActivatePct: number;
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
    breakevenArmPct: parseNum(env.POSITION_BREAKEVEN_ARM_PCT, 15),
    trailActivatePct: parseNum(env.POSITION_TRAIL_ACTIVATE_PCT, 25),
    trailDrawdownPct: parseNum(env.POSITION_TRAIL_DRAWDOWN_PCT, 5),
    preTrailTakeProfitPct: parseNum(env.POSITION_PRE_TRAIL_TAKE_PROFIT_PCT, 20),
    spreadPreTrailTakeProfitPct: parseNum(env.POSITION_SPREAD_PRE_TRAIL_TAKE_PROFIT_PCT, 20),
    spreadTrailActivatePct: parseNum(env.POSITION_SPREAD_TRAIL_ACTIVATE_PCT, 25),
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