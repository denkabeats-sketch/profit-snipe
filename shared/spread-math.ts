/** Spread width in dollars per share (absolute strike distance). */
export function spreadWidthUsd(strikeA: number, strikeB: number): number {
  const a = Number(strikeA);
  const b = Number(strikeB);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.abs(a - b);
}

export function legMid(
  bid: number | null | undefined,
  ask: number | null | undefined,
): number | null {
  const b = bid != null ? Number(bid) : NaN;
  const a = ask != null ? Number(ask) : NaN;
  if (!Number.isFinite(b) || !Number.isFinite(a) || b <= 0 || a <= 0) return null;
  return (b + a) / 2;
}

type SpreadLegQuote = { bid?: number | null; ask?: number | null; mark?: number | null } | null | undefined;

/** Schwab-published leg price (mark when present, else NBBO mid). */
export function schwabLegPrice(leg: SpreadLegQuote): number | null {
  if (!leg) return null;
  const mark = leg.mark != null ? Number(leg.mark) : NaN;
  if (Number.isFinite(mark) && mark > 0) return mark;
  return legMid(leg.bid, leg.ask);
}

/**
 * Vertical debit net from one Schwab quote snapshot — long leg price minus short leg price.
 * Uses Schwab mark per leg when the API provides it (same basis as broker position marks).
 */
export function debitSpreadSchwabNet(longLeg: SpreadLegQuote, shortLeg: SpreadLegQuote): number | null {
  const buy = schwabLegPrice(longLeg);
  const sell = schwabLegPrice(shortLeg);
  if (buy == null || sell == null) return null;
  const net = buy - sell;
  return net > 0 ? net : null;
}

/** Schwab spread mark only — both legs must publish mark; no NBBO mid fallback. */
export function debitSpreadSchwabMarkNetStrict(longLeg: SpreadLegQuote, shortLeg: SpreadLegQuote): number | null {
  if (!longLeg || !shortLeg) return null;
  const buy = longLeg.mark != null ? Number(longLeg.mark) : NaN;
  const sell = shortLeg.mark != null ? Number(shortLeg.mark) : NaN;
  if (!Number.isFinite(buy) || buy <= 0 || !Number.isFinite(sell) || sell <= 0) return null;
  const net = buy - sell;
  return net > 0 ? net : null;
}

/** Limit at mid when two-sided: long mid − short mid (fallback when Schwab mark absent). */
export function spreadLegBuyPrice(leg: SpreadLegQuote): number | null {
  if (!leg) return null;
  const ask = leg.ask != null ? Number(leg.ask) : NaN;
  if (Number.isFinite(ask) && ask > 0) return ask;
  return legMid(leg.bid, leg.ask);
}

/** Short leg of a debit spread — receive the bid (Schwab/TOS natural sell). */
export function spreadLegSellPrice(leg: SpreadLegQuote): number | null {
  if (!leg) return null;
  const bid = leg.bid != null ? Number(leg.bid) : NaN;
  if (Number.isFinite(bid) && bid > 0) return bid;
  return legMid(leg.bid, leg.ask);
}

/** Vertical debit limit: long ask − short bid (matches broker order entry). */
export function debitSpreadNaturalNet(longLeg: SpreadLegQuote, shortLeg: SpreadLegQuote): number | null {
  const buy = spreadLegBuyPrice(longLeg);
  const sell = spreadLegSellPrice(shortLeg);
  if (buy == null || sell == null) return null;
  const net = buy - sell;
  return net > 0 ? net : null;
}

/** Vertical credit limit: short bid − long ask. */
export function creditSpreadNaturalNet(soldLeg: SpreadLegQuote, boughtLeg: SpreadLegQuote): number | null {
  const sell = spreadLegSellPrice(soldLeg);
  const buy = spreadLegBuyPrice(boughtLeg);
  if (sell == null || buy == null) return null;
  const net = sell - buy;
  return net > 0 ? net : null;
}

/** Schwab order-entry vertical credit price: sold mid − bought mid. */
export function creditSpreadMidNet(soldLeg: SpreadLegQuote, boughtLeg: SpreadLegQuote): number | null {
  const sell = legMid(soldLeg?.bid, soldLeg?.ask);
  const buy = legMid(boughtLeg?.bid, boughtLeg?.ask);
  if (sell == null || buy == null) return null;
  const net = sell - buy;
  return net > 0 ? net : null;
}

/** Mark-to-market cost to close a credit spread: sold ask − bought bid. */
export function creditSpreadNaturalMark(soldLeg: SpreadLegQuote, boughtLeg: SpreadLegQuote): number | null {
  if (!soldLeg || !boughtLeg) return null;
  const soldAsk = soldLeg.ask != null ? Number(soldLeg.ask) : NaN;
  const boughtBid = boughtLeg.bid != null ? Number(boughtLeg.bid) : NaN;
  if (!Number.isFinite(soldAsk) || !Number.isFinite(boughtBid) || soldAsk <= 0 || boughtBid <= 0) {
    return null;
  }
  const mark = soldAsk - boughtBid;
  return mark > 0 ? mark : 0.01;
}

/** Limit at mid when two-sided: long mid − short mid (fallback when Schwab mark absent). */
export function debitSpreadMidNet(longLeg: SpreadLegQuote, shortLeg: SpreadLegQuote): number | null {
  const buy = legMid(longLeg?.bid, longLeg?.ask);
  const sell = legMid(shortLeg?.bid, shortLeg?.ask);
  if (buy == null || sell == null) return null;
  const net = buy - sell;
  return net > 0 ? net : null;
}

/** Mark-to-market for an open debit spread: long bid − short ask (exit at bid). */
export function debitSpreadNaturalMark(longLeg: SpreadLegQuote, shortLeg: SpreadLegQuote): number | null {
  if (!longLeg || !shortLeg) return null;
  const longBid = longLeg.bid != null ? Number(longLeg.bid) : NaN;
  const shortAsk = shortLeg.ask != null ? Number(shortLeg.ask) : NaN;
  if (!Number.isFinite(longBid) || !Number.isFinite(shortAsk) || longBid <= 0 || shortAsk <= 0) {
    return null;
  }
  const mark = longBid - shortAsk;
  return mark > 0 ? mark : 0.01;
}

export function spreadLegsTwoSided(longLeg: SpreadLegQuote, shortLeg: SpreadLegQuote): boolean {
  const lb = longLeg?.bid != null ? Number(longLeg.bid) : NaN;
  const la = longLeg?.ask != null ? Number(longLeg.ask) : NaN;
  const sb = shortLeg?.bid != null ? Number(shortLeg.bid) : NaN;
  const sa = shortLeg?.ask != null ? Number(shortLeg.ask) : NaN;
  return (
    Number.isFinite(lb) && lb > 0 &&
    Number.isFinite(la) && la > 0 && la >= lb &&
    Number.isFinite(sb) && sb > 0 &&
    Number.isFinite(sa) && sa > 0 && sa >= sb
  );
}

/** Max wait for passive limit at mid before lifting to ask. */
export const SPREAD_MID_FILL_MAX_WAIT_MS = 10_000;

export type DebitSpreadFillResult = {
  fillNet: number;
  fillKind: "mid" | "natural";
  midNet: number | null;
  naturalNet: number | null;
  markNet: number | null;
};

/**
 * Entry: limit at spread mid for up to 10s when both legs are two-sided; else pay natural (ask−bid).
 * Exit marks elsewhere use debitSpreadNaturalMark (long bid − short ask).
 */
export function simulateDebitSpreadEntryFill(
  longLeg: SpreadLegQuote,
  shortLeg: SpreadLegQuote,
): DebitSpreadFillResult | null {
  const midNet = debitSpreadMidNet(longLeg, shortLeg);
  const naturalNet = debitSpreadNaturalNet(longLeg, shortLeg);
  const markNet = debitSpreadNaturalMark(longLeg, shortLeg);
  if (naturalNet == null || naturalNet <= 0) return null;

  if (midNet != null && midNet > 0 && spreadLegsTwoSided(longLeg, shortLeg)) {
    const skew = spreadNaturalMidSkewPct(naturalNet, midNet);
    if (skew == null || skew <= SPREAD_MAX_NATURAL_MID_SKEW_PCT) {
      return { fillNet: midNet, fillKind: "mid", midNet, naturalNet, markNet };
    }
  }

  return { fillNet: naturalNet, fillKind: "natural", midNet, naturalNet, markNet };
}

export type CreditSpreadFillResult = DebitSpreadFillResult;

/**
 * Credit entry: limit at spread mid when two-sided; else natural (short bid − long ask).
 * Exit marks elsewhere use creditSpreadNaturalMark (sold ask − bought bid).
 */
export function simulateCreditSpreadEntryFill(
  soldLeg: SpreadLegQuote,
  boughtLeg: SpreadLegQuote,
): CreditSpreadFillResult | null {
  const midNet = creditSpreadMidNet(soldLeg, boughtLeg);
  const naturalNet = creditSpreadNaturalNet(soldLeg, boughtLeg);
  const markNet = creditSpreadNaturalMark(soldLeg, boughtLeg);
  if (naturalNet == null || naturalNet <= 0) return null;

  if (midNet != null && midNet > 0 && spreadLegsTwoSided(soldLeg, boughtLeg)) {
    const skew = spreadNaturalMidSkewPct(naturalNet, midNet);
    if (skew == null || Math.abs(skew) <= SPREAD_MAX_NATURAL_MID_SKEW_PCT) {
      return { fillNet: midNet, fillKind: "mid", midNet, naturalNet, markNet };
    }
  }

  return { fillNet: naturalNet, fillKind: "natural", midNet, naturalNet, markNet };
}

/** Open-position P&L% from entry fill vs live spread mark (credit inverts vs debit). */
export function spreadDisplayPnlPct(entry: number, current: number, isCredit: boolean): number {
  if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(current)) return 0;
  return isCredit ? ((entry - current) / entry) * 100 : ((current - entry) / entry) * 100;
}

/** Credit spread: max profit = net credit × 100; max loss = (width − credit) × 100. */
export function creditSpreadMetrics(spreadWidth: number, netCreditMid: number) {
  const width = Math.max(0, spreadWidth);
  const credit = Math.max(0, Math.min(netCreditMid, width));
  return {
    spreadWidth: width,
    netCredit: credit,
    maxProfitUsd: credit * 100,
    maxRiskUsd: Math.max(0, (width - credit) * 100),
  };
}

/** Max % natural debit may exceed mid before we reject entry (illiquid / stale quotes). */
export const SPREAD_MAX_NATURAL_MID_SKEW_PCT = 35;

export function spreadNaturalMidSkewPct(naturalNet: number, midNet: number): number | null {
  const n = Number(naturalNet);
  const m = Number(midNet);
  if (!Number.isFinite(n) || !Number.isFinite(m) || m <= 0) return null;
  return ((n - m) / m) * 100;
}

export type SpreadOpenQuoteValidation =
  | { ok: true; naturalNet: number; midNet: number }
  | { ok: false; reason: string };

/** Gate live book opens — both legs quoted, mid ≥ minPremium, natural not wildly above mid. */
export function validateSpreadOpenQuote(input: {
  naturalNet: number | null;
  midNet: number | null;
  minPremium: number;
  maxNaturalMidSkewPct?: number;
}): SpreadOpenQuoteValidation {
  const minPrem = Number(input.minPremium);
  const maxSkew = input.maxNaturalMidSkewPct ?? SPREAD_MAX_NATURAL_MID_SKEW_PCT;
  const natural = input.naturalNet != null ? Number(input.naturalNet) : NaN;
  const mid = input.midNet != null ? Number(input.midNet) : NaN;

  if (!Number.isFinite(mid) || mid <= 0) {
    return { ok: false, reason: "spread_mid_missing" };
  }
  if (mid < minPrem) {
    return { ok: false, reason: "spread_mid_below_min" };
  }
  if (!Number.isFinite(natural) || natural <= 0) {
    return { ok: false, reason: "spread_natural_missing" };
  }
  if (natural < minPrem) {
    return { ok: false, reason: "spread_natural_below_min" };
  }
  const skew = spreadNaturalMidSkewPct(natural, mid);
  if (skew != null && skew > maxSkew) {
    return { ok: false, reason: "spread_natural_mid_skew" };
  }
  return { ok: true, naturalNet: natural, midNet: mid };
}

/** Debit spread: max risk = net debit × 100; max profit = (width − debit) × 100. */
export function debitSpreadMetrics(spreadWidth: number, netDebitMid: number) {
  const width = Math.max(0, spreadWidth);
  const debit = Math.max(0, Math.min(netDebitMid, width));
  return {
    spreadWidth: width,
    netDebit: debit,
    maxRiskUsd: debit * 100,
    maxProfitUsd: Math.max(0, (width - debit) * 100),
  };
}
