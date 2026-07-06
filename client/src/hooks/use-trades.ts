import { useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type OptionTradesListResponse } from "@shared/routes";
import { apiRequest } from "@/lib/queryClient";

// Live feed must converge quickly after an emit; server no longer caches GET /api/trades.
const POLLING_INTERVAL = 5_000;
type AnyRow = Record<string, any>;

function normalizeTradeRow(row: AnyRow): AnyRow {
  return {
    ...row,
    symbol: row.symbol ?? row.ticker ?? "",
    optionType: row.optionType ?? row.option_type ?? "",
    rankScore: row.rankScore ?? row.rank_score ?? row.rank ?? null,
    rankLabel: row.rankLabel ?? row.rank_label ?? null,
    filterHits: row.filterHits ?? row.filter_hits ?? null,
    filterOrb: row.filterOrb ?? row.filter_orb ?? null,
    filterGamma: row.filterGamma ?? row.filter_gamma ?? null,
    filterVolOi: row.filterVolOi ?? row.filter_vol_oi ?? null,
    filterNotional: row.filterNotional ?? row.filter_notional ?? null,
    filterBlock: row.filterBlock ?? row.filter_block ?? null,
    scanVolume: row.scanVolume ?? row.scan_volume ?? null,
    scanOpenInterest: row.scanOpenInterest ?? row.scan_open_interest ?? null,
    scanLegPremium: row.scanLegPremium ?? row.scan_leg_premium ?? null,
    scanNotionalUsd: row.scanNotionalUsd ?? row.scan_notional_usd ?? null,
    scanBookDepth: row.scanBookDepth ?? row.scan_book_depth ?? null,
    scanBookDepthSampled: row.scanBookDepthSampled ?? row.scan_book_depth_sampled ?? null,
    scanGamma: row.scanGamma ?? row.scan_gamma ?? null,
    strategy: row.strategy ?? "SINGLE",
    spreadNetDebit: row.spreadNetDebit ?? row.spread_net_debit ?? null,
    contracts: row.contracts ?? 1,
    shortStrikePrice: row.shortStrikePrice ?? row.short_strike_price ?? null,
    openInterest: row.openInterest ?? row.open_interest ?? row.oi ?? 0,
    impliedVolatility: row.impliedVolatility ?? row.implied_volatility ?? row.iv ?? 0,
    timestamp: row.timestamp ?? row.created_at ?? row.createdAt ?? new Date().toISOString(),
  };
}

export function useTrades(isPaused: boolean = false, pollMs?: number) {
  const intervalMs = pollMs ?? POLLING_INTERVAL;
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
    refetchInterval: isPaused ? false : intervalMs,
    staleTime: 1_000,
    refetchIntervalInBackground: false,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    placeholderData: (prev) => prev,
  });
}
