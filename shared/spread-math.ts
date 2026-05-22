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
