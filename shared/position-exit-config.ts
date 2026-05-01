/**
 * Single source of truth for auto-exit rules (live position monitor, intraday replay,
 * historical simulateDailyExit). All percentages are whole numbers, e.g. -50 = -50%.
 *
 * Tiered behavior (defaults):
 *   1) While peak P&L is still below POSITION_TRAIL_ACTIVATE_PCT (default 25%), if price reaches
 *      the fixed target then retraces back through it, bank at POSITION_FIXED_TAKE_PROFIT_PCT (default 20%).
 *   2) Once peak P&L ≥ trail activate %, fixed target is skipped — exits use trailing only (peak − drawdown).
 *
 * Env vars (optional):
 *   POSITION_STOP_LOSS_PCT          default -50
 *   POSITION_TRAIL_ACTIVATE_PCT    default 25   — trailing arms only after peak P&L ≥ this
 *   POSITION_TRAIL_DRAWDOWN_PCT    default 5    — exit when current ≤ peak − this (percentage points)
 *   POSITION_FIXED_TAKE_PROFIT_PCT default 20    — set off|none|false to disable fixed bank only
 *   POSITION_MAX_HOLD_DAYS          default 13
 *   POSITION_DISABLE_TRAILING_EXIT  true/1     — only stop-loss / expiry / manual (no trail)
 */

export type ResolvedPositionExitConfig = {
  stopLossPct: number;
  trailActivatePct: number;
  trailDrawdownPct: number;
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

const DEFAULT_FIXED_TAKE_PROFIT_PCT = 20;

export function resolvePositionExitConfig(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): ResolvedPositionExitConfig {
  const fixedRaw = env.POSITION_FIXED_TAKE_PROFIT_PCT;
  let fixedTakeProfitPct: number | null = DEFAULT_FIXED_TAKE_PROFIT_PCT;
  if (fixedRaw != null && fixedRaw !== "") {
    const token = fixedRaw.trim().toLowerCase();
    if (token === "off" || token === "none" || token === "false" || token === "disabled" || token === "0") {
      fixedTakeProfitPct = null;
    } else {
      const n = Number(fixedRaw);
      if (Number.isFinite(n) && n > 0) fixedTakeProfitPct = n;
    }
  }

  return {
    stopLossPct: parseNum(env.POSITION_STOP_LOSS_PCT, -50),
    trailActivatePct: parseNum(env.POSITION_TRAIL_ACTIVATE_PCT, 25),
    trailDrawdownPct: parseNum(env.POSITION_TRAIL_DRAWDOWN_PCT, 5),
    fixedTakeProfitPct,
    maxHoldDays: Math.max(1, Math.floor(parseNum(env.POSITION_MAX_HOLD_DAYS, 13))),
    trailingDisabled:
      String(env.POSITION_DISABLE_TRAILING_EXIT ?? "").toLowerCase() === "true" ||
      env.POSITION_DISABLE_TRAILING_EXIT === "1",
  };
}
