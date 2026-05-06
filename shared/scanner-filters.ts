/** Single source for live scanner filter thresholds (server + client badges). */

export const COND_GAMMA_MIN = 0.02;
/** V/OI: volume must exceed OI (not just a ratio), with minimum liquidity. */
export const COND_VOL_OI_MIN_MULTIPLE = 1.0;
export const COND_VOL_OI_MIN_ABS_VOL = 500;
export const COND_VOL_OI_MIN_ABS_OI = 1;
export const COND_NOTIONAL_MIN = 150_000;
export const COND_BLOCK_MIN = 175;

export function conditionsMet(score: {
  orb: boolean;
  highGamma: boolean;
  highVolOI: boolean;
  highNotional: boolean;
  blockTrade: boolean;
}): boolean {
  const hits = [
    score.orb,
    score.highGamma,
    score.highVolOI,
    score.highNotional,
    score.blockTrade,
  ].filter(Boolean).length;
  return hits >= 3;
}

export function contractPassesVolOiFilter(c: { volume: number; openInterest: number }): boolean {
  const v = c.volume ?? 0;
  const oi = c.openInterest ?? 0;
  if (oi < COND_VOL_OI_MIN_ABS_OI || v < COND_VOL_OI_MIN_ABS_VOL) return false;
  // Hard: require volume strictly greater than open interest.
  return v > oi;
}

/** Five-filter count for UI + scanner (ORB + gamma + V/OI + notional + block). */
export function alertFilterHitCount(input: {
  orbBreakout: boolean;
  gamma: number;
  volume: number;
  openInterest: number;
  premium: number;
}): number {
  const v = input.volume ?? 0;
  const oi = input.openInterest ?? 0;
  const prem = input.premium ?? 0;
  const notional = v * prem * 100;
  return [
    input.orbBreakout,
    input.gamma >= COND_GAMMA_MIN,
    contractPassesVolOiFilter({ volume: v, openInterest: oi }),
    notional >= COND_NOTIONAL_MIN,
    v >= COND_BLOCK_MIN,
  ].filter(Boolean).length;
}
