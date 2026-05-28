/**
 * Live alert emit guards — only fire on fresh Schwab data, not stale 5m bars or replay.
 */

/** Last closed 5m candle must have ended within this window (one bar + slack). */
export const SCANNER_MAX_CLOSED_BAR_AGE_MS = 8 * 60 * 1000;

/** Live spot must have held outside ORB for this many price-monitor ticks (~3s each). */
export const LIVE_BREAKOUT_MIN_LIVE_TICKS = 2;

/** Reject live commits when wall-clock is far from insert (safety). */
export const LIVE_EMIT_MAX_CLOCK_SKEW_MS = 2 * 60 * 1000;

export function isClosedBarFreshForLiveEmit(barEndMs: number, nowMs: number = Date.now()): boolean {
  if (!Number.isFinite(barEndMs) || barEndMs <= 0) return false;
  return nowMs - barEndMs <= SCANNER_MAX_CLOSED_BAR_AGE_MS;
}

export function liveTicksConfirmOrbBreakout(input: {
  isCall: boolean;
  ticksAboveOrb: number;
  ticksBelowOrb: number;
  spot: number;
  orbHigh: number;
  orbLow: number;
  minTicks?: number;
  eps?: number;
}): boolean {
  const minTicks = input.minTicks ?? LIVE_BREAKOUT_MIN_LIVE_TICKS;
  const eps = input.eps ?? 0.0005;
  const spot = input.spot;
  const orbHigh = input.orbHigh;
  const orbLow = input.orbLow;
  if (!Number.isFinite(spot) || spot <= 0 || !(orbHigh > 0) || !(orbLow > 0)) return false;
  if (input.isCall) {
    return (input.ticksAboveOrb ?? 0) >= minTicks && spot > orbHigh + eps;
  }
  return (input.ticksBelowOrb ?? 0) >= minTicks && spot < orbLow - eps;
}
