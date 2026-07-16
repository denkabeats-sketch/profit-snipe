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

function legMarkOrMid(leg: SpreadLegQuote): number | null {
  if (!leg) return null;
  const m = leg.mark != null ? Number(leg.mark) : NaN;
  if (Number.isFinite(m) && m > 0) return m;
  return legMid(leg.bid, leg.ask);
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
  return net > 0 ? net : null;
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
 * Broker-style MTM for a debit spread (account valuation): leg marks → mid−mid → natural exit.
 * Do NOT use this against a natural-debit entry basis — that produces phantom −10% / −30% at open.
 * Journal P&L must use {@link debitSpreadJournalMark} so entry and current share one unit.
 */
export function debitSpreadLiveMark(longLeg: SpreadLegQuote, shortLeg: SpreadLegQuote): number | null {
  const lm = legMarkOrMid(longLeg);
  const sm = legMarkOrMid(shortLeg);
  if (lm != null && sm != null) {
    const fromLegMarks = lm - sm;
    if (fromLegMarks > 0) return fromLegMarks;
  }
  const mid = debitSpreadMidNet(longLeg, shortLeg);
  if (mid != null && mid > 0) return mid;
  return debitSpreadNaturalMark(longLeg, shortLeg);
}

/**
 * Journal mark for debit-spread entry booked at natural debit (long ask − short bid).
 * Same formula as entry → open P&L starts ~0%; moves when the open quote moves.
 */
export function debitSpreadJournalMark(longLeg: SpreadLegQuote, shortLeg: SpreadLegQuote): number | null {
  return debitSpreadNaturalNet(longLeg, shortLeg);
}

/**
 * Live reprice mark: prefer natural (same unit as entry), then mid, then Schwab leg marks.
 * Never freeze P&L when Schwab publishes marks but one NBBO side is missing.
 */
export function debitSpreadRepriceMark(longLeg: SpreadLegQuote, shortLeg: SpreadLegQuote): number | null {
  const natural = debitSpreadNaturalNet(longLeg, shortLeg);
  if (natural != null && natural > 0) return natural;
  const mid = debitSpreadMidNet(longLeg, shortLeg);
  if (mid != null && mid > 0) return mid;
  return debitSpreadLiveMark(longLeg, shortLeg);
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
