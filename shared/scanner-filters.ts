/** Single source for live scanner filter thresholds (server + client badges). */

export const COND_GAMMA_MIN = 0.006;
/** V/OI: volume must exceed OI (not just a ratio), with minimum liquidity. */
export const COND_VOL_OI_MIN_MULTIPLE = 1.0;
export const COND_VOL_OI_MIN_ABS_VOL = 1000;
export const COND_VOL_OI_MIN_ABS_OI = 1;
export const COND_NOTIONAL_MIN = 90_000;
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
