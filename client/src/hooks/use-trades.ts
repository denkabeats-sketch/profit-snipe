import { useQuery } from "@tanstack/react-query";
import { api, type OptionTradesListResponse } from "@shared/routes";
import { apiRequest } from "@/lib/queryClient";

// Live feed must converge quickly after an emit; server no longer caches GET /api/trades.
const POLLING_INTERVAL = 5_000;

type AnyRow = Record<string, any>;

function normalizeTradeRow(row: AnyRow): AnyRow {
  const normalized = {
    ...row,
    symbol: row.symbol ?? row.ticker ?? "",
    optionType: row.optionType ?? row.option_type ?? "",
    rankScore: row.rankScore ?? row.rank_score ?? row.rank ?? null,
    rankLabel: row.rankLabel ?? row.rank_label ?? null,
    openInterest: row.openInterest ?? row.open_interest ?? row.oi ?? 0,
    impliedVolatility: row.impliedVolatility ?? row.implied_volatility ?? row.iv ?? 0,
    timestamp: row.timestamp ?? row.created_at ?? row.createdAt ?? new Date().toISOString(),
  };
  return normalized;
}

export function useTrades(isPaused: boolean = false) {
  return useQuery({
    queryKey: [api.trades.list.path],
    queryFn: async () => {
      const requestUrl = api.trades.list.path;
      const res = await apiRequest("GET", api.trades.list.path);
      if (!res.ok) {
        throw new Error("Failed to fetch live trades");
      }
      const data = await res.json();
      const rows = Array.isArray(data) ? data : [];
      const normalized = rows.map((r) => normalizeTradeRow(r));
      if (typeof window !== "undefined" && window.localStorage.getItem("LIVE_ALERT_TRACE") === "1") {
        const sym = String(normalized[0]?.symbol ?? "");
        console.warn(`FRONTEND_TRADES_RECEIVED count=${normalized.length} latestSymbol=${sym}`);
      }
      if (typeof window !== "undefined" && window.location.search.includes("verbose=1")) {
        // eslint-disable-next-line no-console
        console.log("LIVE_ORDER_FLOW_FEED", {
          requestUrl,
          status: res.status,
          rowCount: normalized.length,
          firstRow: normalized[0] ?? null,
        });
      }
      return normalized as OptionTradesListResponse;
    },
    refetchInterval: isPaused ? false : POLLING_INTERVAL,
    staleTime: 1_000,
    refetchIntervalInBackground: false,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    placeholderData: (prev) => prev,
  });
}
