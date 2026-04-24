import { useQuery } from "@tanstack/react-query";
import { api, type OptionTradesListResponse } from "@shared/routes";
import { apiRequest } from "@/lib/queryClient";

// Reduced polling to prevent memory pressure - 3s is still responsive but much less load
const POLLING_INTERVAL = 3000;

export function useTrades(isPaused: boolean = false) {
  return useQuery({
    queryKey: [api.trades.list.path],
    queryFn: async () => {
      const res = await apiRequest("GET", api.trades.list.path);
      if (!res.ok) {
        throw new Error("Failed to fetch live trades");
      }
      const data = await res.json();
      return data as OptionTradesListResponse;
    },
    refetchInterval: isPaused ? false : POLLING_INTERVAL,
    staleTime: 400,
    refetchIntervalInBackground: false,
    placeholderData: (prev) => prev,
  });
}
