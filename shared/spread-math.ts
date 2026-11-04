/**
 * Spread width in dollars per share (absolute strike distance).
 * Returns null on unusable strikes — a 0 width would silently zero out max risk.
 */
export function spreadWidthUsd(strikeA: number, strikeB: number): number | null {
  const a = Number(strikeA);
  const b = Number(strikeB);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return null;
  const width = Math.abs(a - b);
  return width > 0 ? width : null;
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

/** Broker leg mark, only when Schwab actually published one. No mid substitution. */
function legMark(leg: SpreadLegQuote): number | null {
  if (!leg) return null;
  const m = leg.mark != null ? Number(leg.mark) : NaN;
  return Number.isFinite(m) && m > 0 ? m : null;
}

/** Long leg of a debit spread — pay the ask (Schwab/TOS natural buy). */
export function spreadLegBuyPrice(leg: SpreadLegQuote): number | null {
  if (!leg) return null;
  const ask = leg.ask != null ? Number(leg.ask) : NaN;
  if (Number.isFinite(ask) && ask > 0) return ask;
  return null;
}

/** Short leg of a debit spread — receive the bid (Schwab/TOS natural sell). */
export function spreadLegSellPrice(leg: SpreadLegQuote): number | null {
  if (!leg) return null;
  const bid = leg.bid != null ? Number(leg.bid) : NaN;
  if (Number.isFinite(bid) && bid > 0) return bid;
  return null;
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

/** Fair mark for P&L: long mid − short mid (same basis at entry and each reprice tick). */
export function debitSpreadMidNet(longLeg: SpreadLegQuote, shortLeg: SpreadLegQuote): number | null {
  const buy = legMid(longLeg?.bid, longLeg?.ask);
  const sell = legMid(shortLeg?.bid, shortLeg?.ask);
  if (buy == null || sell == null) return null;
  const net = buy - sell;
  if (!Number.isFinite(net)) return null;
  // Allow 0 and small/negative marks — treating net <= 0 as "no quote" caused flat PnL and missed stops.
  return net;
}

/** Intrinsic value of a vertical debit spread at expiry (or spot mark). */
export function debitSpreadIntrinsicAtSpot(input: {
  spot: number;
  longStrike: number;
  shortStrike: number;
  isCall: boolean;
}): number {
  const spot = Number(input.spot);
  const longK = Number(input.longStrike);
  const shortK = Number(input.shortStrike);
  if (!Number.isFinite(spot) || !Number.isFinite(longK) || !Number.isFinite(shortK)) return 0;
  const width = spreadWidthUsd(longK, shortK);
  if (width == null) return 0;
  const longLeg = input.isCall
    ? Math.max(spot - longK, 0)
    : Math.max(longK - spot, 0);
  const shortLeg = input.isCall
    ? Math.max(spot - shortK, 0)
    : Math.max(shortK - spot, 0);
  const net = longLeg - shortLeg;
  if (!Number.isFinite(net)) return 0;
  return Math.max(0, Math.min(width, net));
}

/** Mark-to-market for an open debit spread: long bid − short ask (natural exit). */
export function debitSpreadNaturalMark(longLeg: SpreadLegQuote, shortLeg: SpreadLegQuote): number | null {
  if (!longLeg || !shortLeg) return null;
  const longBid = longLeg.bid != null ? Number(longLeg.bid) : NaN;
  const shortAsk = shortLeg.ask != null ? Number(shortLeg.ask) : NaN;
  if (!Number.isFinite(longBid) || !Number.isFinite(shortAsk) || longBid <= 0 || shortAsk <= 0) {
    return null;
  }
  const mark = longBid - shortAsk;
  return mark > 0 ? mark : null;
}

/**
 * Broker-style MTM for a debit spread — Schwab Positions Net Liq / P/L uses each leg's mark.
 * long mark − short mark. Allows 0 / small nets so a dying vertical is not treated as "no quote".
 */
export function debitSpreadLiveMark(longLeg: SpreadLegQuote, shortLeg: SpreadLegQuote): number | null {
  const lm = legMark(longLeg);
  const sm = legMark(shortLeg);
  if (lm == null || sm == null) return null;
  const net = lm - sm;
  return Number.isFinite(net) ? net : null;
}

/**
 * Journal mark for debit-spread entry booked at natural debit (long ask − short bid).
 * Same formula as entry → open P&L starts ~0%; moves when the open quote moves.
 */
export function debitSpreadJournalMark(longLeg: SpreadLegQuote, shortLeg: SpreadLegQuote): number | null {
  return debitSpreadNaturalNet(longLeg, shortLeg);
}

/**
 * Live reprice for an open debit spread. Use the same natural quote the order paid
 * (long ask − short bid). Marking a fresh fill at the leg-mark or the exit bid
 * prints a fake loss of about 10–15% before the market has moved.
 * Fallback: mid−mid, then Schwab leg marks, then the natural exit.
 */
export function debitSpreadRepriceMark(longLeg: SpreadLegQuote, shortLeg: SpreadLegQuote): number | null {
  const journal = debitSpreadJournalMark(longLeg, shortLeg);
  if (journal != null) return journal;
  const mid = debitSpreadMidNet(longLeg, shortLeg);
  if (mid != null) return mid;
  const mtm = debitSpreadLiveMark(longLeg, shortLeg);
  if (mtm != null) return mtm;
  return debitSpreadNaturalMark(longLeg, shortLeg);
}

/**
 * Credit spread: max profit = net credit × 100; max loss = (width − credit) × 100.
 * Returns null on inconsistent inputs instead of clamping them into a plausible-looking
 * range, which would hide a bad quote behind a valid-looking risk number.
 */
export function creditSpreadMetrics(spreadWidth: number, netCreditMid: number) {
  const width = Number(spreadWidth);
  const credit = Number(netCreditMid);
  if (!Number.isFinite(width) || width <= 0) return null;
  if (!Number.isFinite(credit) || credit <= 0 || credit > width) return null;
  return {
    spreadWidth: width,
    netCredit: credit,
    maxProfitUsd: credit * 100,
    maxRiskUsd: (width - credit) * 100,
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

/**
 * Debit spread: max risk = net debit × 100; max profit = (width − debit) × 100.
 * Returns null on inconsistent inputs instead of clamping them into a plausible-looking
 * range, which would report a real risk figure for an unusable quote.
 */
export function debitSpreadMetrics(spreadWidth: number, netDebitMid: number) {
  const width = Number(spreadWidth);
  const debit = Number(netDebitMid);
  if (!Number.isFinite(width) || width <= 0) return null;
  if (!Number.isFinite(debit) || debit <= 0 || debit > width) return null;
  return {
    spreadWidth: width,
    netDebit: debit,
    maxRiskUsd: debit * 100,
    maxProfitUsd: (width - debit) * 100,
  };
}
