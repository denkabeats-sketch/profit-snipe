/** Single source for live scanner filter thresholds (server + client badges). */

/** Minimum long-leg premium — blocks penny OTM lottery tickets. */
export const COND_MIN_PREMIUM = 1.0;

/**
 * Minimum mid net debit for a debit spread to open/emit (spread builder + emit gate).
 *
 * Live book Aug 3 – Oct 7 2026: mid $1.00–$1.09 went 30W/33L (48%). Mid ≥ $1.10 went 91W/34L (73%).
 * $1.20 starved live IWM/ETF quotes (spread_quote_required all morning). Builder walks short
 * strikes until mid clears this floor.
 */
export const LIVE_SPREAD_MIN_NET_DEBIT = 1.1;

/**
 * Emit blocklist — tickers that lost money over the full live book (Aug–Oct 2026):
 * SPY 5W/6L, ORCL 4W/6L, GDX 2W/3L, QCOM 1W/3L, UBER 1W/2L, MSTR 0W/1L, PYPL 0W/1L.
 * XLE is blocked after the Nov 2 2026 put spread. It is also off the live scan list.
 * Blocked names never emit an alert. SPY is quoted only for the market-regime check.
 */
export const LIVE_EMIT_SYMBOL_BLOCKLIST: ReadonlySet<string> = new Set([
  "SPY",
  "ORCL",
  "GDX",
  "QCOM",
  "UBER",
  "MSTR",
  "PYPL",
  "XLE",
]);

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

/** Live emit bar: 4/5 — quality bar without starving the book. */
export const LIVE_EMIT_MIN_FILTER_HITS = 4;

/** Sweet-spot flow band from live winners (blocks thin + mega-block losers). */
export const LIVE_EMIT_NOTIONAL_MIN = 150_000;
export const LIVE_EMIT_NOTIONAL_SWEET_MAX = 400_000;

/**
 * Real breakout floor. 0.15% starved the book: scanner already requires an ORB
 * break, but SPY/QQQ/TLT often sit at 0.08–0.14% and never emit.
 */
export const LIVE_MIN_ORB_EXTENSION_PCT = 0.08;
/**
 * Blow-off cap. Alerts belong on the first close through the opening range.
 * A name already 1%+ through is a late chase, not that first candle.
 */
export const LIVE_MAX_ORB_EXTENSION_PCT = 1.0;
/**
 * The first 15 minutes already are the move when the range is this wide.
 * NOW on Oct 29 fell from $121.50 to $112.37 (7.8%) before 9:45, then a
 * 0.25% close under that low at 10:56 was treated as a fresh breakdown.
 */
export const LIVE_MAX_ORB_WIDTH_PCT = 4;

export function openingRangeWidthPct(high: number, low: number): number {
  if (!(high > 0) || !(low > 0) || high < low) return 0;
  const mid = (high + low) / 2;
  return mid > 0 ? ((high - low) / mid) * 100 : 0;
}

/** Hard reject above this per-share premium ($5 → $500/contract max debit). */
export const LIVE_MAX_EMIT_PREMIUM = 5;

/** Align soft premium quality with hard max — $1.50–$2.50 mid-net starved valid verticals. */
export const LIVE_EMIT_QUALITY_MAX_PREMIUM = LIVE_MAX_EMIT_PREMIUM;

/**
 * Real momentum flow floor. 0.50× starved live NVDA/SPCX this session (flow_vol_oi_too_low_emit
 * with nothing else left to fire). 0.25× still cuts dead 0.10× hedge prints.
 */
export const LIVE_MIN_VOL_OI_EMIT_RATIO = 0.25;

/** Vol/OI emit cap — avoid extreme chase prints; pick scoring still prefers 1–4×. */
export const LIVE_MAX_VOL_OI_EMIT_RATIO = 8;

/**
 * Emit-time gamma floor. `COND_GAMMA_MIN` (0.02) still governs scanner qualification;
 * this raises the bar only at emit so contracts with barely-there gamma cannot fire alerts.
 */
export const LIVE_EMIT_MIN_GAMMA = 0.025;

/**
 * Rank ceiling — sweep on closed book shows losers cluster ≤72 with a long tail up to 82;
 * raising to 78 keeps the cluster while dropping the mega-flow/hedge outliers above.
 */
export const LIVE_MAX_EMIT_RANK_SCORE = 78;

/** Rank floor — live book: score < 55 went 17W/13L (57%); ≥ 55 went 104W/54L. */
export const LIVE_MIN_EMIT_RANK_SCORE = 55;

/**
 * Alert window: 9:45 AM–11:30 AM ET.
 * 9:30–9:45 is ORB only — no alerts until the opening range locks.
 * The first close through that range can happen any time before 11:30.
 * Live book: alerts after 11:30 were 19W/19L; alerts before 11:30 were 102W/48L.
 * 120 min after 9:30 = 11:30 AM ET.
 */
export const LIVE_MIN_MINS_SINCE_OPEN_ET = 15;
export const LIVE_MAX_MINS_SINCE_OPEN_ET = 120;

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
  | "notional_above_sweet"
  | "mega_block_hedge"
  | "extreme_vol_oi"
  | "weak_orb_extension"
  | "high_rank_mega_flow"
  | "insufficient_filters"
  | "thin_notional"
  | "premium_too_high"
  | "premium_too_low"
  | "orb_extension_high"
  | "orb_width_high"
  | "vol_oi_too_high_emit"
  | "vol_oi_too_low_emit"
  | "rank_too_high_emit"
  | "rank_too_low_emit"
  | "symbol_blocked"
  | "weak_gamma"
  | "orb_window"
  | "late_session";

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

/** Full live emit gate: 4/5 + $150k+ flow + ORB/premium/volOi caps + anti-hedge. */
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
  /** Long-leg gamma at emit (defaults to 0 when omitted). Used for the emit-only gamma floor. */
  gamma?: number | null;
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
  /** Underlying ticker; checked against LIVE_EMIT_SYMBOL_BLOCKLIST when provided. */
  symbol?: string | null;
}): { ok: true } | { ok: false; reason: LiveFlowQualityReject } {
  const sym = String(input.symbol ?? "").trim().toUpperCase();
  if (sym && LIVE_EMIT_SYMBOL_BLOCKLIST.has(sym)) {
    return { ok: false, reason: "symbol_blocked" };
  }
  const hits = input.filterHits ?? 0;
  const prem = input.premium ?? 0;
  const v = input.volume ?? 0;
  const oi = Math.max(1, input.openInterest ?? 0);
  const gamma = input.gamma != null && Number.isFinite(Number(input.gamma)) ? Number(input.gamma) : 0;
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
  if (notional < LIVE_EMIT_NOTIONAL_MIN) {
    return { ok: false, reason: "thin_notional" };
  }
  // Notional ceiling handled by `passesLiveAntiHedgeGate` below (hard $650k cap plus
  // 5/5-hits mega-block at $450k). The narrower $400k emit ceiling starved legitimate
  // flow (GLD at $519k, NVDA in the $400–600k band) so it is not enforced here.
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
  if (openingRangeWidthPct(input.openingHigh, input.openingLow) > LIVE_MAX_ORB_WIDTH_PCT) {
    return { ok: false, reason: "orb_width_high" };
  }
  // Volume has to be real. Open interest is allowed to be higher.
  if (v < COND_VOL_OI_MIN_ABS_VOL) {
    return { ok: false, reason: "vol_oi_too_low_emit" };
  }
  if (volOi < LIVE_MIN_VOL_OI_EMIT_RATIO) {
    return { ok: false, reason: "vol_oi_too_low_emit" };
  }
  if (volOi > LIVE_MAX_VOL_OI_EMIT_RATIO) {
    return { ok: false, reason: "vol_oi_too_high_emit" };
  }
  // Emit-only gamma floor (scanner qualification stays at COND_GAMMA_MIN=0.02).
  if (gamma > 0 && gamma < LIVE_EMIT_MIN_GAMMA) {
    return { ok: false, reason: "weak_gamma" };
  }
  if (Number.isFinite(rankScore) && rankScore > LIVE_MAX_EMIT_RANK_SCORE) {
    return { ok: false, reason: "rank_too_high_emit" };
  }
  if (Number.isFinite(rankScore) && rankScore < LIVE_MIN_EMIT_RANK_SCORE) {
    return { ok: false, reason: "rank_too_low_emit" };
  }
  const minsOpen =
    input.minsSinceOpenEt != null && Number.isFinite(Number(input.minsSinceOpenEt))
      ? Number(input.minsSinceOpenEt)
      : null;
  if (minsOpen != null && minsOpen < LIVE_MIN_MINS_SINCE_OPEN_ET) {
    return { ok: false, reason: "orb_window" };
  }
  if (minsOpen != null && minsOpen > LIVE_MAX_MINS_SINCE_OPEN_ET) {
    return { ok: false, reason: "late_session" };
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
  // Min notional only — mega-block hedges blocked by passesLiveAntiHedgeGate above $450k.
  return n >= LIVE_EMIT_NOTIONAL_MIN;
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
  if (volOi <= 1) volOiScore = 8; // volume ≤ OI is not momentum flow
  else if (volOi <= 4) volOiScore = 55 + ((volOi - 1) / 3) * 45;
  else if (volOi <= 8) volOiScore = Math.max(25, 100 - ((volOi - 4) / 4) * 75);
  else volOiScore = Math.max(0, 25 - ((volOi - 8) / 5) * 25);

  return hitScore * 0.35 + notionalScore * 0.35 + volOiScore * 0.3;
}

/**
 * How far each gate's actual value sat from its threshold at emit (capture only).
 *
 * A boolean records that gamma cleared 0.02; it cannot distinguish 0.021 from 0.21.
 * These margins make the five gates measurable without changing any of them — nothing
 * in the live path reads these values.
 */
export type AlertFilterMargins = {
  gammaActual: number;
  gammaThreshold: number;
  gammaMargin: number;
  volOiActual: number;
  volOiThreshold: number;
  volOiMargin: number;
  blockVolumeActual: number;
  blockVolumeThreshold: number;
  blockVolumeMargin: number;
  notionalActual: number;
  notionalThreshold: number;
  notionalMargin: number;
  orbExtensionActual: number | null;
  orbExtensionThreshold: number;
  orbExtensionMargin: number | null;
};

/** Emit-time snapshot of every filter input and boolean result (immutable audit record). */
export type AlertFilterSnapshot = {
  scanLegPremium: number;
  scanVolume: number;
  scanOpenInterest: number;
  scanGamma: number;
  scanNotionalUsd: number;
  filterOrb: boolean;
  filterGamma: boolean;
  filterVolOi: boolean;
  filterNotional: boolean;
  filterBlock: boolean;
  filterHits: number;
  /** Capture-only; absent on snapshots built by older callers. */
  margins?: AlertFilterMargins;
};

export function buildAlertFilterSnapshot(input: {
  orbBreakout: boolean;
  gamma: number;
  volume: number;
  openInterest: number;
  premium: number;
  /** Capture-only context for the ORB-extension margin. Does not affect any filter result. */
  optionType?: string | null;
  stockPrice?: number | null;
  openingHigh?: number | null;
  openingLow?: number | null;
}): AlertFilterSnapshot {
  const v = input.volume ?? 0;
  const oi = input.openInterest ?? 0;
  const prem = input.premium ?? 0;
  const gamma = input.gamma ?? 0;
  const notional = v * prem * 100;
  const filterOrb = input.orbBreakout;
  const filterGamma = gamma >= COND_GAMMA_MIN;
  const filterVolOi = contractPassesVolOiFilter({ volume: v, openInterest: oi });
  const filterNotional = notional >= COND_NOTIONAL_MIN;
  const filterBlock = v >= COND_BLOCK_MIN;
  const filterHits = [filterOrb, filterGamma, filterVolOi, filterNotional, filterBlock].filter(Boolean).length;

  const volOiRatio = oi > 0 ? v / oi : null;
  const canScoreOrb =
    input.optionType != null &&
    Number.isFinite(Number(input.stockPrice)) &&
    Number(input.stockPrice) > 0 &&
    Number.isFinite(Number(input.openingHigh)) &&
    Number.isFinite(Number(input.openingLow));
  const orbExt = canScoreOrb
    ? computeOrbExtensionPct({
        optionType: String(input.optionType),
        stockPrice: Number(input.stockPrice),
        openingHigh: Number(input.openingHigh),
        openingLow: Number(input.openingLow),
      })
    : null;

  return {
    scanLegPremium: prem,
    scanVolume: v,
    scanOpenInterest: oi,
    scanGamma: gamma,
    scanNotionalUsd: notional,
    filterOrb,
    filterGamma,
    filterVolOi,
    filterNotional,
    filterBlock,
    filterHits,
    margins: {
      gammaActual: gamma,
      gammaThreshold: COND_GAMMA_MIN,
      gammaMargin: gamma - COND_GAMMA_MIN,
      // The V/OI gate is `volume > openInterest`, so the ratio threshold is 1.0.
      volOiActual: volOiRatio ?? 0,
      volOiThreshold: COND_VOL_OI_MIN_MULTIPLE,
      volOiMargin: (volOiRatio ?? 0) - COND_VOL_OI_MIN_MULTIPLE,
      blockVolumeActual: v,
      blockVolumeThreshold: COND_BLOCK_MIN,
      blockVolumeMargin: v - COND_BLOCK_MIN,
      notionalActual: notional,
      notionalThreshold: COND_NOTIONAL_MIN,
      notionalMargin: notional - COND_NOTIONAL_MIN,
      orbExtensionActual: orbExt,
      orbExtensionThreshold: LIVE_MIN_ORB_EXTENSION_PCT,
      orbExtensionMargin: orbExt != null ? orbExt - LIVE_MIN_ORB_EXTENSION_PCT : null,
    },
  };
}

const num = (v: number | null | undefined, dp: number): string | undefined =>
  v != null && Number.isFinite(v) ? v.toFixed(dp) : undefined;

/** Map emit snapshot to option_trades insert columns (strings for numeric fields). */
export function alertSnapshotToDbColumns(snapshot: AlertFilterSnapshot) {
  const m = snapshot.margins;
  return {
    scanLegPremium: snapshot.scanLegPremium.toFixed(4),
    scanVolume: snapshot.scanVolume,
    scanOpenInterest: snapshot.scanOpenInterest,
    scanGamma: snapshot.scanGamma.toFixed(4),
    scanNotionalUsd: snapshot.scanNotionalUsd.toFixed(2),
    filterOrb: snapshot.filterOrb,
    filterGamma: snapshot.filterGamma,
    filterVolOi: snapshot.filterVolOi,
    filterNotional: snapshot.filterNotional,
    filterBlock: snapshot.filterBlock,
    filterHits: snapshot.filterHits,
    ...(m
      ? {
          gammaActual: num(m.gammaActual, 6),
          gammaThreshold: num(m.gammaThreshold, 6),
          gammaMargin: num(m.gammaMargin, 6),
          volOiActual: num(m.volOiActual, 6),
          volOiThreshold: num(m.volOiThreshold, 6),
          volOiMargin: num(m.volOiMargin, 6),
          blockVolumeActual: num(m.blockVolumeActual, 2),
          blockVolumeThreshold: num(m.blockVolumeThreshold, 2),
          blockVolumeMargin: num(m.blockVolumeMargin, 2),
          notionalActual: num(m.notionalActual, 2),
          notionalThreshold: num(m.notionalThreshold, 2),
          notionalMargin: num(m.notionalMargin, 2),
          orbExtensionActual: num(m.orbExtensionActual, 6),
          orbExtensionThreshold: num(m.orbExtensionThreshold, 6),
          orbExtensionMargin: num(m.orbExtensionMargin, 6),
        }
      : {}),
  };
}

/** Five-filter count for UI + scanner (ORB + gamma + V/OI + notional + block). */
export function alertFilterHitCount(input: {
  orbBreakout: boolean;
  gamma: number;
  volume: number;
  openInterest: number;
  premium: number;
}): number {
  return buildAlertFilterSnapshot(input).filterHits;
}
