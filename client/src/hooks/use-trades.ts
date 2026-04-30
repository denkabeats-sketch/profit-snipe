import { useQuery } from "@tanstack/react-query";
import { api, type OptionTradesListResponse } from "@shared/routes";
import { apiRequest } from "@/lib/queryClient";

// Reduced polling to prevent memory pressure - 3s is still responsive but much less load
const POLLING_INTERVAL = 3000;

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
      const firstRow = normalized.length > 0 ? normalized[0] : null;
      console.log("LIVE_ORDER_FLOW_FEED", {
        requestUrl,
        status: res.status,
        rowCount: normalized.length,
        firstRow,
      });
      return normalized as OptionTradesListResponse;
    },
    refetchInterval: isPaused ? false : POLLING_INTERVAL,
    staleTime: 400,
    refetchIntervalInBackground: false,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    placeholderData: (prev) => prev,
  });
}
