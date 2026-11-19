/**
 * Single source of truth for auto-exit rules (live position monitor, intraday replay,
 * historical simulateDailyExit). All percentages are whole numbers, e.g. -50 = -50%.
 *
 * Intended flow (defaults below):
 *   1. Hard stop ≈ POSITION_STOP_LOSS_PCT (-50%) — the only loss exit. There is no breakeven rule.
 *   2. +20% does not close a debit spread and does not arm the trail.
 *   3. Trailing arms at +25% (spreadTrailActivatePct). The position stays open.
 *      After that, the peak keeps updating and the exit is peak minus 5 points.
 *      A trail fill is not priced under +20%; that floor is not a hard close.
 *
 * Env vars (optional):
 *   POSITION_STOP_LOSS_PCT          default -50
 *   POSITION_BREAKEVEN_ARM_PCT     ignored — not an exit rule
 *   POSITION_TRAIL_ACTIVATE_PCT    default 25   — trailing arms only after peak P&L ≥ this (singles)
 *   POSITION_TRAIL_DRAWDOWN_PCT    default 5    — exit when current ≤ peak − this (percentage points)
 *   POSITION_PRE_TRAIL_TAKE_PROFIT_PCT default 20 — singles bank level / TARGET floor
 *   POSITION_SPREAD_PRE_TRAIL_TAKE_PROFIT_PCT default 20 — debit-spread bank / TARGET floor
 *   POSITION_SPREAD_TRAIL_ACTIVATE_PCT default 25 — debit-spread trail arm (floor + 5pt giveback)
 *   POSITION_FIXED_TAKE_PROFIT_PCT unset       — optional extra fixed TP (rare); pre-trail bank is separate
 *   POSITION_MAX_HOLD_DAYS          default 13
 *   POSITION_DISABLE_TRAILING_EXIT  true/1     — only stop-loss / expiry / manual (no trail)
 */

export type ResolvedPositionExitConfig = {
  stopLossPct: number;
  /** Unused. Kept so an old env var does not change behavior. Exits do not read it. */
  breakevenArmPct: number;
  trailActivatePct: number;
  trailDrawdownPct: number;
  /**
   * Bank profit at this % only before trailing arms (peak never reached `trailActivatePct`).
   * Exit when peak has reached at least this level and current P&L retraces to this level (percentage points).
   */
  preTrailTakeProfitPct: number;
  /** Debit-spread bank / TARGET floor (default 20%). Profit exits never book below this. */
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

/** +25% for debit spreads (arm, or floor + 5-point giveback, whichever is higher). Singles use trailActivatePct. */
export function liveTrailArmPct(cfg: ResolvedPositionExitConfig, isDebitSpread: boolean): number {
  if (!isDebitSpread) return cfg.trailActivatePct;
  return Math.max(cfg.spreadTrailActivatePct, cfg.spreadPreTrailTakeProfitPct + cfg.trailDrawdownPct);
}

export type LivePositionExitAction = "hold" | "stop" | "trail";

/**
 * Live monitor decision. +20% is not an exit. The trail arms at +25% and sells on a 5-point
 * giveback from the peak. The -50% stop is unchanged.
 */
export function decideLivePositionExit(input: {
  pnlPct: number;
  peakPct: number;
  isDebitSpread: boolean;
  cfg: ResolvedPositionExitConfig;
}): LivePositionExitAction {
  const EPS = 1e-9;
  if (input.pnlPct <= input.cfg.stopLossPct + EPS) return "stop";
  const arm = liveTrailArmPct(input.cfg, input.isDebitSpread);
  const armed = !input.cfg.trailingDisabled && input.peakPct + EPS >= arm;
  if (armed && input.pnlPct <= input.peakPct - input.cfg.trailDrawdownPct + EPS) return "trail";
  return "hold";
}