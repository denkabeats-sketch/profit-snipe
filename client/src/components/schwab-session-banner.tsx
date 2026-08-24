import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, RefreshCw, ShieldCheck } from "lucide-react";

type TokenHealth = {
  connected: boolean;
  accessExpiresInSec: number | null;
  lastRefreshedAt: string | null;
  authorizedAt: string | null;
  ageDays: number | null;
  grantExpiresAt: string | null;
  grantExpiresInHours: number | null;
  keepAliveDue: boolean;
};

type Healthz = {
  alertSystemVersion: string;
  broker: {
    sessionHealthy: boolean;
    sessionUnhealthyReason: string | null;
    marketDataToken: TokenHealth;
    traderToken: TokenHealth;
  };
};

/**
 * Schwab OAuth grants have a hard 7-day TTL — we cannot bypass that on Schwab's side.
 * This banner surfaces the impending / current expiry so the user re-authorizes in
 * one click before the pipeline dies.
 */
export function SchwabSessionBanner() {
  const { data } = useQuery<Healthz>({
    queryKey: ["/api/healthz"],
    refetchInterval: 60_000,
    staleTime: 30_000,
  });

  if (!data?.broker) return null;
  const { sessionHealthy, sessionUnhealthyReason, marketDataToken, traderToken } = data.broker;

  const worstHours = ((): number | null => {
    const md = marketDataToken?.grantExpiresInHours;
    const td = traderToken?.grantExpiresInHours;
    const candidates = [md, td].filter((v): v is number => typeof v === "number");
    if (candidates.length === 0) return null;
    return Math.min(...candidates);
  })();

  const somethingConnected = Boolean(marketDataToken?.connected || traderToken?.connected);
  const anyExpired = worstHours != null && worstHours < 0;
  const withinWarnWindow = worstHours != null && worstHours >= 0 && worstHours < 72;

  if (!somethingConnected && sessionHealthy) return null;
  if (sessionHealthy && !withinWarnWindow && !anyExpired) return null;

  const severity: "expired" | "warn" | "critical" = anyExpired || !sessionHealthy ? "expired" : "warn";
  const tone =
    severity === "expired"
      ? "border-red-500/60 bg-red-500/10 text-red-100"
      : "border-yellow-500/60 bg-yellow-500/10 text-yellow-100";

  const mdExpired = (marketDataToken?.grantExpiresInHours ?? Number.POSITIVE_INFINITY) < 0;
  const tdExpired = (traderToken?.grantExpiresInHours ?? Number.POSITIVE_INFINITY) < 0;
  const mdHours = marketDataToken?.grantExpiresInHours;
  const tdHours = traderToken?.grantExpiresInHours;

  const fmtHours = (h: number | null | undefined): string => {
    if (h == null) return "?";
    if (h < 0) return `EXPIRED ${Math.round(-h)}h ago`;
    if (h < 1) return `${Math.round(h * 60)}m`;
    if (h < 48) return `${h.toFixed(1)}h`;
    return `${(h / 24).toFixed(1)}d`;
  };

  return (
    <div
      data-testid="banner-schwab-session"
      className={`w-full rounded-xl border p-4 flex flex-col sm:flex-row items-start sm:items-center gap-3 ${tone}`}
    >
      <div className="flex items-center gap-2 shrink-0">
        {severity === "expired" ? (
          <AlertTriangle className="w-5 h-5 text-red-300" />
        ) : (
          <ShieldCheck className="w-5 h-5 text-yellow-300" />
        )}
        <span className="text-sm sm:text-base font-bold uppercase tracking-wide">
          {severity === "expired" ? "Schwab session expired" : "Schwab re-authorize soon"}
        </span>
      </div>
      <div className="flex-1 text-xs sm:text-sm leading-relaxed">
        {severity === "expired" ? (
          <>
            Schwab enforces a hard 7-day refresh-token lifetime.{" "}
            {sessionUnhealthyReason ? (
              <span className="opacity-80">
                Reason: <code className="font-mono">{sessionUnhealthyReason.slice(0, 120)}</code>.
              </span>
            ) : null}{" "}
            Reconnect below to resume live alerts and orders.
          </>
        ) : (
          <>
            Schwab OAuth grant expires in ~{fmtHours(worstHours)}. Reconnect any time before then to
            roll the 7-day window forward — the app cannot bypass Schwab's TTL, but one click here
            keeps everything running.
          </>
        )}
        <div className="mt-1 flex flex-wrap gap-4 text-[11px] font-mono opacity-80">
          <span>market data: {marketDataToken?.connected ? fmtHours(mdHours) : "not connected"}</span>
          <span>trader: {traderToken?.connected ? fmtHours(tdHours) : "not connected"}</span>
        </div>
      </div>
      <div className="flex flex-wrap gap-2 shrink-0">
        <a
          data-testid="button-reconnect-market-data"
          href="/api/auth/schwab/login"
          className={`inline-flex items-center gap-1.5 rounded-md px-3 py-2 text-xs font-semibold transition-colors ${
            mdExpired ? "bg-red-500 text-white hover:bg-red-400" : "bg-yellow-500/20 text-yellow-100 hover:bg-yellow-500/30"
          }`}
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Reconnect Market Data
        </a>
        <a
          data-testid="button-reconnect-trader"
          href="/api/auth/schwab-paper/login"
          className={`inline-flex items-center gap-1.5 rounded-md px-3 py-2 text-xs font-semibold transition-colors ${
            tdExpired || !sessionHealthy
              ? "bg-red-500 text-white hover:bg-red-400"
              : "bg-yellow-500/20 text-yellow-100 hover:bg-yellow-500/30"
          }`}
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Reconnect Trader
        </a>
      </div>
    </div>
  );
}
