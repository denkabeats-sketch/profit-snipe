/** Single source for live scanner filter thresholds (server + client badges). */

/** Minimum long-leg premium — blocks penny OTM lottery tickets. */
export const COND_MIN_PREMIUM = 1.0;

/**
 * Minimum natural net debit for a debit spread to open/emit — same as COND_MIN_PREMIUM ($1.00).
 * Sub-$1 spreads are excluded (too thin for live book quality).
 */
export const LIVE_SPREAD_MIN_NET_DEBIT = 1.0;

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
/** BLK badge: min OPTIONS_BOOK stack (max bid/ask depth). Not chain tape volume (see V/OI). */
export const COND_BLOCK_MIN = 175;

export function resolveBookDepth(bookDepth?: number | null): number {
  const n = Number(bookDepth ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** True when Schwab order book shows institutional-sized resting liquidity at the strike. */
export function contractPassesBlockFilter(input: {
  bookDepth?: number | null;
  /** Set when OPTIONS_BOOK was sampled for this contract (0 depth = thin book, not "unknown"). */
  bookDepthSampled?: boolean;
  /** Tape fallback when book stack is thin — book depth is never merged into volume for V/OI. */
  volume?: number | null;
}): boolean {
  const depth = resolveBookDepth(input.bookDepth);
  const vol = Number(input.volume ?? 0);
  if (input.bookDepthSampled && depth >= COND_BLOCK_MIN) return true;
  return vol >= COND_BLOCK_MIN;
}

/** Live emit bar: 4/5 — calibrated ~86% WR on closed alert book (n=14 → 85.7%). */
export const LIVE_EMIT_MIN_FILTER_HITS = 4;

/** $$$ badge floor — not a hard emit band (see contractInEmitSweetSpot / emit gate). */
export const LIVE_EMIT_NOTIONAL_MIN = 150_000;
/** Hard cap: backtest "$150k max only" — reject oversized mega-flow losers above this. */
export const LIVE_EMIT_NOTIONAL_MAX = 150_000;
/** @deprecated Use LIVE_EMIT_NOTIONAL_MAX — kept for scripts referencing sweet-spot name. */
export const LIVE_EMIT_NOTIONAL_SWEET_MAX = LIVE_EMIT_NOTIONAL_MAX;

/** Must be outside ORB (blocks 0% extension prints); fresh breakouts can be ~0.05%+. */
export const LIVE_MIN_ORB_EXTENSION_PCT = 0.05;
/** Block blow-off extensions >0.75% ORB — losers avg higher ORB ext in recent closed book. */
export const LIVE_MAX_ORB_EXTENSION_PCT = 0.75;

/** Hard reject above this per-share premium ($5 → $500/contract max debit). */
export const LIVE_MAX_EMIT_PREMIUM = 5;

/** Quality band for ~86% WR — spread net debit cap from live book sweep. */
export const LIVE_EMIT_QUALITY_MAX_PREMIUM = 1.5;

/** Vol/OI above this anti-correlates with losers; winners clustered ≤2×. */
export const LIVE_MAX_VOL_OI_EMIT_RATIO = 2;

/** Rank above this with marginal ORB lost at -50% in live book. */
export const LIVE_MAX_EMIT_RANK_SCORE = 82;

/** Avoid late-session chop — losers avg ~181 min vs winners ~127 min since open. */
export const LIVE_MAX_MINS_SINCE_OPEN_ET = 180;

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
  | "premium_too_high"
  | "premium_too_low"
  | "orb_extension_high"
  | "vol_oi_too_high_emit"
  | "rank_too_high_emit"
  | "session_too_late";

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
  /**
   * Single-leg premium for notional/flow sizing. When the trade executes as a debit spread,
   * `premium` is the small net debit; notional must still be measured on the underlying option
   * flow (single-leg volume × single-leg premium), so pass the long-leg premium here.
   */
  notionalPremium?: number | null;
}): { ok: true } | { ok: false; reason: LiveFlowQualityReject } {
  const v = input.volume ?? 0;
  const oi = Math.max(1, input.openInterest ?? 0);
  const prem = input.premium ?? 0;
  const notionalPrem =
    input.notionalPremium != null && Number.isFinite(Number(input.notionalPremium)) && Number(input.notionalPremium) > 0
      ? Number(input.notionalPremium)
      : prem;
  const notional = contractNotionalUsd({ volume: v, premium: notionalPrem });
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

/** Full live emit gate: 4/5 + $150k+ flow + calibrated WR filters + anti-hedge. */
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
  /** Minutes since 9:30 ET at alert time; omit to skip session-time check. */
  minsSinceOpenEt?: number | null;
  /**
   * Single-leg premium for notional/flow sizing. For debit-spread execution, `premium` carries
   * the net debit; notional/flow gates must still use the single-leg flow. Premium-band caps
   * continue to apply to `premium` (the net debit) — only notional uses this value.
   */
  notionalPremium?: number | null;
  /**
   * Minimum acceptable `premium`. Debit spreads pass their (lower) net-debit floor here so a
   * defined-risk vertical isn't rejected as premium_too_low. Defaults to COND_MIN_PREMIUM.
   */
  premiumFloor?: number | null;
}): { ok: true } | { ok: false; reason: LiveFlowQualityReject } {
  const hits = input.filterHits ?? 0;
  const prem = input.premium ?? 0;
  const v = input.volume ?? 0;
  const oi = Math.max(1, input.openInterest ?? 0);
  const premFloor =
    input.premiumFloor != null && Number.isFinite(Number(input.premiumFloor)) && Number(input.premiumFloor) > 0
      ? Number(input.premiumFloor)
      : COND_MIN_PREMIUM;
  const notionalPrem =
    input.notionalPremium != null && Number.isFinite(Number(input.notionalPremium)) && Number(input.notionalPremium) > 0
      ? Number(input.notionalPremium)
      : prem;
  const notional = contractNotionalUsd({ volume: v, premium: notionalPrem });
  const rankScore = input.rankScore != null ? Number(input.rankScore) : NaN;
  const orbExt = computeOrbExtensionPct({
    optionType: input.optionType,
    stockPrice: input.stockPrice,
    openingHigh: input.openingHigh,
    openingLow: input.openingLow,
  });
  const volOi = v / oi;

  if (hits < LIVE_EMIT_MIN_FILTER_HITS) {
    return { ok: false, reason: "insufficient_filters" };
  }
  if (notional > LIVE_EMIT_NOTIONAL_MAX) {
    return { ok: false, reason: "notional_above_sweet" };
  }
  if (prem < premFloor) {
    return { ok: false, reason: "premium_too_low" };
  }
  if (prem > LIVE_MAX_EMIT_PREMIUM) {
    return { ok: false, reason: "premium_too_high" };
  }
  if (prem > LIVE_EMIT_QUALITY_MAX_PREMIUM) {
    return { ok: false, reason: "premium_too_high" };
  }
  if (orbExt < LIVE_MIN_ORB_EXTENSION_PCT) {
    return { ok: false, reason: "weak_orb_extension" };
  }
  if (orbExt > LIVE_MAX_ORB_EXTENSION_PCT) {
    return { ok: false, reason: "orb_extension_high" };
  }
  if (volOi > LIVE_MAX_VOL_OI_EMIT_RATIO) {
    return { ok: false, reason: "vol_oi_too_high_emit" };
  }
  if (Number.isFinite(rankScore) && rankScore > LIVE_MAX_EMIT_RANK_SCORE) {
    return { ok: false, reason: "rank_too_high_emit" };
  }
  // Session-time wall removed: alerts may emit at any time of the trading day.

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
  // Cap only — min size is enforced via the $$$ filter in the 4/5 bar, not a knife-edge band.
  return n <= LIVE_EMIT_NOTIONAL_MAX;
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
      x.c.premium >= COND_MIN_PREMIUM &&
      contractInEmitSweetSpot({ volume: x.c.volume, premium: x.c.premium }),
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

/** Emit-time snapshot of every filter input and boolean result (immutable audit record). */
export type AlertFilterSnapshot = {
  scanLegPremium: number;
  scanVolume: number;
  scanOpenInterest: number;
  scanGamma: number;
  scanNotionalUsd: number;
  /** Max bid/ask stack from OPTIONS_BOOK at emit; null when book was not sampled. */
  scanBookDepth: number | null;
  scanBookDepthSampled: boolean;
  filterOrb: boolean;
  filterGamma: boolean;
  filterVolOi: boolean;
  filterNotional: boolean;
  filterBlock: boolean;
  filterHits: number;
};

export function buildAlertFilterSnapshot(input: {
  orbBreakout: boolean;
  gamma: number;
  volume: number;
  openInterest: number;
  premium: number;
  bookDepth?: number | null;
  bookDepthSampled?: boolean;
}): AlertFilterSnapshot {
  const v = input.volume ?? 0;
  const oi = input.openInterest ?? 0;
  const prem = input.premium ?? 0;
  const gamma = input.gamma ?? 0;
  const bookDepth = resolveBookDepth(input.bookDepth);
  const notional = v * prem * 100;
  const filterOrb = input.orbBreakout;
  const filterGamma = gamma >= COND_GAMMA_MIN;
  const filterVolOi = contractPassesVolOiFilter({ volume: v, openInterest: oi });
  const filterNotional = notional >= COND_NOTIONAL_MIN;
  const filterBlock = contractPassesBlockFilter({
    bookDepth,
    bookDepthSampled: input.bookDepthSampled,
    volume: v,
  });
  const filterHits = [filterOrb, filterGamma, filterVolOi, filterNotional, filterBlock].filter(Boolean).length;
  return {
    scanLegPremium: prem,
    scanVolume: v,
    scanOpenInterest: oi,
    scanGamma: gamma,
    scanNotionalUsd: notional,
    scanBookDepth: input.bookDepthSampled ? bookDepth : null,
    scanBookDepthSampled: Boolean(input.bookDepthSampled),
    filterOrb,
    filterGamma,
    filterVolOi,
    filterNotional,
    filterBlock,
    filterHits,
  };
}

/** Map emit snapshot to option_trades insert columns (strings for numeric fields). */
export function alertSnapshotToDbColumns(snapshot: AlertFilterSnapshot) {
  return {
    scanLegPremium: snapshot.scanLegPremium.toFixed(4),
    scanVolume: snapshot.scanVolume,
    scanOpenInterest: snapshot.scanOpenInterest,
    scanGamma: snapshot.scanGamma.toFixed(4),
    scanNotionalUsd: snapshot.scanNotionalUsd.toFixed(2),
    scanBookDepth: snapshot.scanBookDepth,
    scanBookDepthSampled: snapshot.scanBookDepthSampled,
    filterOrb: snapshot.filterOrb,
    filterGamma: snapshot.filterGamma,
    filterVolOi: snapshot.filterVolOi,
    filterNotional: snapshot.filterNotional,
    filterBlock: snapshot.filterBlock,
    filterHits: snapshot.filterHits,
  };
}

/** Five-filter count for UI + scanner (ORB + gamma + V/OI + notional + block). */
export function alertFilterHitCount(input: {
  orbBreakout: boolean;
  gamma: number;
  volume: number;
  openInterest: number;
  premium: number;
  bookDepth?: number | null;
  bookDepthSampled?: boolean;
}): number {
  return buildAlertFilterSnapshot(input).filterHits;
}
