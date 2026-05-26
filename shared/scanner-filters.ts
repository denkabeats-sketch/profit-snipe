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

/**
 * Contract pick ranking for live scanner (does not change 3/5 qualification).
 * Live book (n=14): 3–4/5 + moderate notional ($150k–$400k) outperformed 5/5 mega-block hedges.
 */
export function contractFlowPickScore(input: {
  volume: number;
  openInterest: number;
  premium: number;
  filterHits: number;
}): number {
  const v = input.volume ?? 0;
  const oi = Math.max(1, input.openInterest ?? 0);
  const prem = input.premium ?? 0;
  const notional = v * prem * 100;
  const volOi = v / oi;
  const hits = input.filterHits ?? 0;

  const hitScore =
    hits === 4 ? 100 : hits === 3 ? 88 : hits === 5 ? 72 : hits === 2 ? 55 : 40;

  let notionalScore = 0;
  if (notional >= 150_000 && notional <= 400_000) notionalScore = 100;
  else if (notional < 150_000) notionalScore = Math.max(0, (notional / 150_000) * 88);
  else if (notional <= 750_000) {
    notionalScore = Math.max(35, 100 - ((notional - 400_000) / 350_000) * 65);
  } else {
    notionalScore = Math.max(0, 35 - ((notional - 750_000) / 500_000) * 35);
  }

  let volOiScore = 0;
  if (volOi <= 1) volOiScore = 55;
  else if (volOi <= 4) volOiScore = 55 + ((volOi - 1) / 3) * 45;
  else if (volOi <= 8) volOiScore = Math.max(25, 100 - ((volOi - 4) / 4) * 75);
  else volOiScore = Math.max(0, 25 - ((volOi - 8) / 5) * 25);

  return hitScore * 0.35 + notionalScore * 0.35 + volOiScore * 0.3;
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
