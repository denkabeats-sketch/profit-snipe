import { useQuery } from "@tanstack/react-query";
import { api, type OptionTradesListResponse } from "@shared/routes";

// Refetch every 1s so new alerts show quickly after server insert
const POLLING_INTERVAL = 1000;

export function useTrades(isPaused: boolean = false) {
  return useQuery({
    queryKey: [api.trades.list.path],
    queryFn: async () => {
      const res = await fetch(api.trades.list.path, { credentials: "include" });
      if (!res.ok) {
        throw new Error("Failed to fetch live trades");
      }
      const data = await res.json();
      return data as OptionTradesListResponse;
    },
    refetchInterval: isPaused ? false : POLLING_INTERVAL,
    staleTime: 400,
    refetchIntervalInBackground: false,
  });
}
