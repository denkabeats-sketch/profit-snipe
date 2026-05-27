import { useRef } from "react";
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
      strategy: row.strategy ?? "SINGLE",
      spreadNetDebit: row.spreadNetDebit ?? row.spread_net_debit ?? null,
      contracts: row.contracts ?? 1,
      shortStrikePrice: row.shortStrikePrice ?? row.short_strike_price ?? null,
    openInterest: row.openInterest ?? row.open_interest ?? row.oi ?? 0,
    impliedVolatility: row.impliedVolatility ?? row.implied_volatility ?? row.iv ?? 0,
    timestamp: row.timestamp ?? row.created_at ?? row.createdAt ?? new Date().toISOString(),
  };
  return normalized;
}

export function useTrades(isPaused: boolean = false) {
  const lastLoggedFeedSigRef = useRef<string | null>(null);
  return useQuery({
    queryKey: [api.trades.list.path],
    queryFn: async () => {
      const res = await apiRequest("GET", api.trades.list.path);
      if (!res.ok) {
        throw new Error("Failed to fetch live trades");
      }
      const data = await res.json();
      const rows = Array.isArray(data) ? data : [];
      const normalized = rows.map((r) => normalizeTradeRow(r));
      const c = normalized.length;
      const topId = normalized[0]?.id ?? normalized[0]?.symbol ?? "";
      const sigKey = `${c}:${String(topId)}`;
      if (lastLoggedFeedSigRef.current !== sigKey) {
        lastLoggedFeedSigRef.current = sigKey;
        console.warn(`FRONTEND_TRADES_RECEIVED count=${c} top=${String(topId)}`);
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
