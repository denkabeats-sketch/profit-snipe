/** Single source for live scanner filter thresholds (server + client badges). */

export const COND_GAMMA_MIN = 0.005;
export const COND_VOL_OI_MIN = 0.8;
/** V/OI needs real liquidity — ratio alone is not enough (e.g. 8 contracts vs 6 OI). */
export const COND_VOL_OI_MIN_ABS_VOL = 150;
export const COND_VOL_OI_MIN_ABS_OI = 100;
export const COND_NOTIONAL_MIN = 75_000;
export const COND_BLOCK_MIN = 150;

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
  return v / oi >= COND_VOL_OI_MIN;
}
