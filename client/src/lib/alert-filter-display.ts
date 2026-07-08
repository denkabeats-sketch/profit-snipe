/**
 * Alert filter badges — always prefer immutable emit-time snapshot from option_trades.
 * Do not re-score debit spreads using spread net debit (that falsely fails $$$ / V/OI).
 */
import {
  COND_GAMMA_MIN,
  COND_NOTIONAL_MIN,
  COND_BLOCK_MIN,
  COND_VOL_OI_MIN_ABS_OI,
  COND_VOL_OI_MIN_ABS_VOL,
  contractPassesVolOiFilter,
  contractPassesBlockFilter,
  resolveBookDepth,
} from "@shared/scanner-filters";

type Row = Record<string, unknown>;

function pickNum(t: Row, ...keys: string[]): number {
  for (const k of keys) {
    const n = Number(t[k]);
    if (Number.isFinite(n)) return n;
  }
  return NaN;
}

function pickBool(t: Row, ...keys: string[]): boolean | null {
  for (const k of keys) {
    const v = t[k];
    if (v === undefined || v === null) continue;
    return Boolean(v);
  }
  return null;
}

export type AlertFilterFlags = {
  orb: boolean;
  gamma: boolean;
  volOi: boolean;
  notional: boolean;
  block: boolean;
  totalHits: number;
  /** True when per-filter booleans were read from DB at emit. */
  fromSnapshot: boolean;
  /** Volume / OI / notional used for detail text (emit-time when available). */
  scanVolume: number;
  scanOpenInterest: number;
  scanLegPremium: number;
  scanNotionalUsd: number;
  scanGamma: number;
  /** OPTIONS_BOOK max bid/ask stack at emit (contracts). */
  scanBookDepth: number;
  bookDepthSampled: boolean;
};

export function hasEmitFilterSnapshot(t: Row): boolean {
  return (
    pickBool(t, "filterOrb", "filter_orb") != null &&
    pickBool(t, "filterGamma", "filter_gamma") != null &&
    pickBool(t, "filterVolOi", "filter_vol_oi") != null &&
    pickBool(t, "filterNotional", "filter_notional") != null &&
    pickBool(t, "filterBlock", "filter_block") != null
  );
}

/** Resolve emit-time scan numbers (fallback to row fields for legacy alerts). */
export function emitScanMetrics(t: Row): {
  volume: number;
  openInterest: number;
  legPremium: number;
  notionalUsd: number;
  gamma: number;
  bookDepth: number;
  bookDepthSampled: boolean;
} {
  const volume = pickNum(t, "scanVolume", "scan_volume") || pickNum(t, "volume") || 0;
  const openInterest =
    pickNum(t, "scanOpenInterest", "scan_open_interest") || pickNum(t, "openInterest", "open_interest") || 0;
  const legPremium = pickNum(t, "scanLegPremium", "scan_leg_premium") || pickNum(t, "premium") || 0;
  const storedNotional = pickNum(t, "scanNotionalUsd", "scan_notional_usd");
  const notionalUsd = Number.isFinite(storedNotional)
    ? storedNotional
    : volume * legPremium * 100;
  const gamma = pickNum(t, "scanGamma", "scan_gamma") || pickNum(t, "gamma") || 0;
  const rawBookDepth = pickNum(t, "scanBookDepth", "scan_book_depth");
  const bookDepthSampled =
    pickBool(t, "scanBookDepthSampled", "scan_book_depth_sampled") === true ||
    (t.scanBookDepth != null || t.scan_book_depth != null);
  const bookDepth = bookDepthSampled && Number.isFinite(rawBookDepth) ? rawBookDepth : 0;
  return { volume, openInterest, legPremium, notionalUsd, gamma, bookDepth, bookDepthSampled };
}

export function alertFilterFlags(t: Row): AlertFilterFlags {
  const scan = emitScanMetrics(t);

  if (hasEmitFilterSnapshot(t)) {
    const orb = pickBool(t, "filterOrb", "filter_orb")!;
    const gamma = pickBool(t, "filterGamma", "filter_gamma")!;
    const volOi = pickBool(t, "filterVolOi", "filter_vol_oi")!;
    const notional = pickBool(t, "filterNotional", "filter_notional")!;
    const block = pickBool(t, "filterBlock", "filter_block")!;
    const hitsStored = pickNum(t, "filterHits", "filter_hits");
    const totalHits = Number.isFinite(hitsStored)
      ? hitsStored
      : [orb, gamma, volOi, notional, block].filter(Boolean).length;
    return {
      orb,
      gamma,
      volOi,
      notional,
      block,
      totalHits,
      fromSnapshot: true,
      scanVolume: scan.volume,
      scanOpenInterest: scan.openInterest,
      scanLegPremium: scan.legPremium,
      scanNotionalUsd: scan.notionalUsd,
      scanGamma: scan.gamma,
      scanBookDepth: scan.bookDepth,
      bookDepthSampled: scan.bookDepthSampled,
    };
  }

  const stockPrice = pickNum(t, "stockPrice", "stock_price");
  const orbHigh = pickNum(t, "openingHigh", "opening_high");
  const orbLow = pickNum(t, "openingLow", "opening_low");
  const isCall = String(t.optionType ?? t.option_type ?? "").toUpperCase() === "CALL";
  const orb = isCall ? stockPrice > orbHigh : stockPrice < orbLow;
  const gamma = scan.gamma >= COND_GAMMA_MIN;
  const volOi = contractPassesVolOiFilter({ volume: scan.volume, openInterest: scan.openInterest });
  const notional = scan.notionalUsd >= COND_NOTIONAL_MIN;
  const block = contractPassesBlockFilter({
    bookDepth: scan.bookDepth,
    bookDepthSampled: scan.bookDepthSampled,
    volume: scan.volume,
  });
  const hitsStored = pickNum(t, "filterHits", "filter_hits");
  const computed = [orb, gamma, volOi, notional, block].filter(Boolean).length;
  return {
    orb,
    gamma,
    volOi,
    notional,
    block,
    totalHits: Number.isFinite(hitsStored) ? hitsStored : computed,
    fromSnapshot: false,
    scanVolume: scan.volume,
    scanOpenInterest: scan.openInterest,
    scanLegPremium: scan.legPremium,
    scanNotionalUsd: scan.notionalUsd,
    scanGamma: scan.gamma,
    scanBookDepth: scan.bookDepth,
    bookDepthSampled: scan.bookDepthSampled,
  };
}

export { COND_BLOCK_MIN };
