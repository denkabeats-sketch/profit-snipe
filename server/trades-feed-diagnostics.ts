/**
 * Production debugging: proves insert vs GET /api/trades visibility without guessing.
 * Updated from storage.insertTrade + serveTradesList only.
 */
export const tradesFeedDiagnostics = {
  lastTradeInsertedId: null as number | null,
  lastTradeInsertedAtMs: null as number | null,
  lastTradeApiVisibleTopId: null as number | null,
  lastTradeApiRowsReturned: null as number | null,
  lastApiFetchAtMs: null as number | null,
  lastApiFetchError: null as string | null,
};

export function recordTradeInserted(id: number): void {
  tradesFeedDiagnostics.lastTradeInsertedId = Number(id);
  tradesFeedDiagnostics.lastTradeInsertedAtMs = Date.now();
}

export function recordTradesApiResponse(rows: Array<{ id?: number }>, err?: string): void {
  tradesFeedDiagnostics.lastApiFetchAtMs = Date.now();
  tradesFeedDiagnostics.lastApiFetchError = err ?? null;
  tradesFeedDiagnostics.lastTradeApiRowsReturned = rows.length;
  tradesFeedDiagnostics.lastTradeApiVisibleTopId =
    rows.length > 0 && rows[0]?.id != null ? Number(rows[0].id) : null;
}

export function getTradesFeedDiagnosticsSnapshot(): typeof tradesFeedDiagnostics {
  return { ...tradesFeedDiagnostics };
}
