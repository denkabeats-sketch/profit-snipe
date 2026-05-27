/** Single source for live scanner filter thresholds (server + client badges). */

export const COND_GAMMA_MIN = 0.02;
/** V/OI: volume must exceed OI (not just a ratio), with minimum liquidity. */
export const COND_VOL_OI_MIN_MULTIPLE = 1.0;
export const COND_VOL_OI_MIN_ABS_VOL = 500;
export const COND_VOL_OI_MIN_ABS_OI = 1;
export const COND_NOTIONAL_MIN = 150_000;
/** Live book: mega-block hedges above ~$650k hit -50% stop; winners clustered $150k–$400k. */
export const COND_NOTIONAL_MAX = 650_000;
/** 5/5 filter hits above this notional are typically institutional hedges, not momentum flow. */
export const COND_MEGA_BLOCK_NOTIONAL = 450_000;
/** Extreme vol/OI above this with large notional anti-correlates with winners in live book. */
export const COND_VOL_OI_MAX_RATIO = 8;
/** High rank score + large notional = mega-flow hedges that lost at -50% in live book. */
export const LIVE_HIGH_RANK_NOTIONAL_SCORE = 63;
export const LIVE_HIGH_RANK_NOTIONAL_MIN = 380_000;
/** CALL ORB extension gate only applies when flow is large enough to behave like a mega-print. */
export const LIVE_CALL_MIN_ORB_EXTENSION_PCT = 0.42;
export const LIVE_CALL_ORB_GATE_NOTIONAL_MIN = 400_000;
export const COND_BLOCK_MIN = 175;

/** Live emit bar: 5/5 only — 4/5 alerts were ~50% WR in live book. */
export const LIVE_EMIT_MIN_FILTER_HITS = 5;

/** Sweet-spot flow band from live winners (blocks thin + mega-block losers). */
export const LIVE_EMIT_NOTIONAL_MIN = 150_000;
export const LIVE_EMIT_NOTIONAL_SWEET_MAX = 400_000;

/** Must be outside ORB (blocks 0% extension prints); winners can be ~0.32%+. */
export const LIVE_MIN_ORB_EXTENSION_PCT = 0.15;

/** Hard reject above this per-share premium ($5 → $500/contract max debit). */
export const LIVE_MAX_EMIT_PREMIUM = 5;

/** Quality band for ~86% WR — blocks $3.45 loser; allows $3.25 live setups. */
export const LIVE_EMIT_QUALITY_MAX_PREMIUM = 3.4;

export function contractNotionalUsd(input: {
  volume: number;
  premium: number;
}): number {
  return (input.volume ?? 0) * (input.premium ?? 0) * 100;
}

export function contractHitsNotionalFilter(input: {
  volume: number;
  premium: number;
}): boolean {
  return contractNotionalUsd(input) >= COND_NOTIONAL_MIN;
}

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

export function computeOrbExtensionPct(input: {
  optionType: string;
  stockPrice: number;
  openingHigh: number;
  openingLow: number;
}): number {
  const spot = input.stockPrice ?? 0;
  const isCall = String(input.optionType ?? "").toUpperCase().startsWith("C");
  if (!Number.isFinite(spot) || spot <= 0) return 0;
  if (isCall) {
    const h = input.openingHigh ?? 0;
    if (!(h > 0)) return 0;
    return Math.max(0, (spot - h) / h) * 100;
  }
  const l = input.openingLow ?? 0;
  if (!(l > 0)) return 0;
  return Math.max(0, (l - spot) / l) * 100;
}

export type LiveFlowQualityReject =
  | "notional_cap"
  | "mega_block_hedge"
  | "extreme_vol_oi"
  | "weak_orb_extension"
  | "high_rank_mega_flow"
  | "insufficient_filters"
  | "thin_notional"
  | "notional_above_sweet"
  | "premium_too_high";

/**
 * Emit-only anti-hedge gate: blocks mega-block institutional prints that lost at -50%.
 * Does NOT block thin/moderate flow — scanner 3/5 qualification handles entry bar.
 */
export function passesLiveAntiHedgeGate(input: {
  optionType: string;
  stockPrice: number;
  openingHigh: number;
  openingLow: number;
  volume: number;
  openInterest: number;
  premium: number;
  filterHits: number;
  rankScore?: number | null;
}): { ok: true } | { ok: false; reason: LiveFlowQualityReject } {
  const v = input.volume ?? 0;
  const oi = Math.max(1, input.openInterest ?? 0);
  const prem = input.premium ?? 0;
  const notional = contractNotionalUsd({ volume: v, premium: prem });
  const volOi = v / oi;
  const hits = input.filterHits ?? 0;
  const isCall = String(input.optionType ?? "").toUpperCase().startsWith("C");
  const rankScore = input.rankScore != null ? Number(input.rankScore) : NaN;

  if (notional > COND_NOTIONAL_MAX) {
    return { ok: false, reason: "notional_cap" };
  }
  if (hits >= 5 && notional > COND_MEGA_BLOCK_NOTIONAL) {
    return { ok: false, reason: "mega_block_hedge" };
  }
  if (volOi > COND_VOL_OI_MAX_RATIO && notional > COND_MEGA_BLOCK_NOTIONAL) {
    return { ok: false, reason: "extreme_vol_oi" };
  }
  if (
    Number.isFinite(rankScore) &&
    rankScore >= LIVE_HIGH_RANK_NOTIONAL_SCORE &&
    notional > LIVE_HIGH_RANK_NOTIONAL_MIN
  ) {
    return { ok: false, reason: "high_rank_mega_flow" };
  }

  if (isCall && notional >= LIVE_CALL_ORB_GATE_NOTIONAL_MIN) {
    const orbExt = computeOrbExtensionPct({
      optionType: input.optionType,
      stockPrice: input.stockPrice,
      openingHigh: input.openingHigh,
      openingLow: input.openingLow,
    });
    if (orbExt < LIVE_CALL_MIN_ORB_EXTENSION_PCT) {
      return { ok: false, reason: "weak_orb_extension" };
    }
  }

  return { ok: true };
}

/** Full live emit gate: 5/5 + $150k–$400k sweet spot + ORB extension + anti-hedge. */
export function passesLiveQualityEmitGate(input: {
  optionType: string;
  stockPrice: number;
  openingHigh: number;
  openingLow: number;
  volume: number;
  openInterest: number;
  premium: number;
  filterHits: number;
  rankScore?: number | null;
}): { ok: true } | { ok: false; reason: LiveFlowQualityReject } {
  const hits = input.filterHits ?? 0;
  const prem = input.premium ?? 0;
  const notional = contractNotionalUsd({ volume: input.volume, premium: prem });

  if (hits < LIVE_EMIT_MIN_FILTER_HITS) {
    return { ok: false, reason: "insufficient_filters" };
  }
  if (notional < LIVE_EMIT_NOTIONAL_MIN) {
    return { ok: false, reason: "thin_notional" };
  }
  if (notional > LIVE_EMIT_NOTIONAL_SWEET_MAX) {
    return { ok: false, reason: "notional_above_sweet" };
  }
  if (prem > LIVE_MAX_EMIT_PREMIUM) {
    return { ok: false, reason: "premium_too_high" };
  }
  if (prem > LIVE_EMIT_QUALITY_MAX_PREMIUM) {
    return { ok: false, reason: "premium_too_high" };
  }

  const orbExt = computeOrbExtensionPct({
    optionType: input.optionType,
    stockPrice: input.stockPrice,
    openingHigh: input.openingHigh,
    openingLow: input.openingLow,
  });
  if (orbExt < LIVE_MIN_ORB_EXTENSION_PCT) {
    return { ok: false, reason: "weak_orb_extension" };
  }

  return passesLiveAntiHedgeGate(input);
}

/** @deprecated Use passesLiveAntiHedgeGate — kept for scripts. */
export function passesLiveFlowQualityGate(input: {
  optionType: string;
  stockPrice: number;
  openingHigh: number;
  openingLow: number;
  volume: number;
  openInterest: number;
  premium: number;
  filterHits: number;
  rankScore?: number | null;
}): { ok: true } | { ok: false; reason: LiveFlowQualityReject } {
  return passesLiveAntiHedgeGate(input);
}

export function contractInEmitSweetSpot(input: { volume: number; premium: number }): boolean {
  const n = contractNotionalUsd(input);
  return n >= LIVE_EMIT_NOTIONAL_MIN && n <= LIVE_EMIT_NOTIONAL_SWEET_MAX;
}

/** Prefer contracts that clear the $$$ filter when the chain has any. */
export function pickBestFlowContract<T extends {
  volume: number;
  openInterest: number;
  premium: number;
  strikePrice: number;
}>(
  candidates: T[],
  spot: number,
  hitsFor: (c: T) => number,
): T | null {
  if (candidates.length === 0) return null;
  const withHits = candidates.map((c) => ({ c, hits: hitsFor(c) }));
  const pool = withHits.filter(
    (x) =>
      x.hits >= LIVE_EMIT_MIN_FILTER_HITS &&
      contractInEmitSweetSpot({ volume: x.c.volume, premium: x.c.premium }) &&
      x.c.premium <= LIVE_EMIT_QUALITY_MAX_PREMIUM,
  );
  if (pool.length === 0) return null;
  const sorted = [...pool].sort((a, b) => {
    const aScore = contractFlowPickScore({
      volume: Number(a.c.volume ?? 0),
      openInterest: Number(a.c.openInterest ?? 0),
      premium: Number(a.c.premium ?? 0),
      filterHits: a.hits,
    });
    const bScore = contractFlowPickScore({
      volume: Number(b.c.volume ?? 0),
      openInterest: Number(b.c.openInterest ?? 0),
      premium: Number(b.c.premium ?? 0),
      filterHits: b.hits,
    });
    if (bScore !== aScore) return bScore - aScore;
    const aDist = Math.abs(a.c.strikePrice - spot);
    const bDist = Math.abs(b.c.strikePrice - spot);
    if (aDist !== bDist) return aDist - bDist;
    const liqA = Math.min(a.c.volume, a.c.openInterest);
    const liqB = Math.min(b.c.volume, b.c.openInterest);
    return liqB - liqA;
  });
  return sorted[0]?.c ?? null;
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
