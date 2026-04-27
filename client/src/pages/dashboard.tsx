import React, { lazy, Suspense, useState, useEffect, useRef } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useTrades } from "@/hooks/use-trades";
import { useWatchlist } from "@/hooks/use-watchlist";
import { DashboardStats } from "@/components/dashboard-stats";
import { TradeTable } from "@/components/trade-table";
import { VolumeChart } from "@/components/volume-chart";
import { Button } from "@/components/ui-elements";
import { Link } from "wouter";
import { Radar, Play, Pause, ListFilter, Zap, BookOpen, Star, StarOff, MoonStar, BarChart2, TrendingUp, TrendingDown, Minus } from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { apiRequest, queryClient } from "@/lib/queryClient";

const TradeJournal = lazy(async () => import("@/components/trade-journal").then((m) => ({ default: m.TradeJournal })));
const BacktestReport = lazy(async () => import("@/components/backtest-report").then((m) => ({ default: m.BacktestReport })));
const OrbWatchPanel = lazy(async () => import("@/components/orb-watch-panel").then((m) => ({ default: m.OrbWatchPanel })));

class WidgetErrorBoundary extends React.Component<{ children: React.ReactNode }, { hasError: boolean }> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false };
  }
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(error: unknown) {
    console.error("Widget render error:", error);
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-xs text-red-300">
          Scanner side panel failed to render. Refresh page.
        </div>
      );
    }
    return this.props.children;
  }
}

function formatCountdown(secs: number): string {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
  return `${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
}

export function Dashboard() {
  const { user } = useAuth();
  const [isPaused, setIsPaused] = useState(false);
  const [filterType, setFilterType] = useState<"ALL" | "CALL" | "PUT" | "WATCHLIST">("ALL");
  const [journalOpen, setJournalOpen] = useState(false);
  const [backtestOpen, setBacktestOpen] = useState(false);
  const [orbOpen, setOrbOpen] = useState(false);
  const [isBellReport, setIsBellReport] = useState(false);
  const [countdown, setCountdown] = useState(0);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const bellFiredRef = useRef(false);

  const { data: marketStatus } = useQuery<{ open: boolean; currentTimeET: string; secondsUntilOpen: number; regime: "BULL" | "BEAR" | "NEUTRAL" }>({
    queryKey: ["/api/market-status"],
    refetchInterval: 10_000,
    staleTime: 0,
  });

  const isOpen = marketStatus?.open ?? false;
  const { data: livePrices } = useQuery<Record<string, number>>({
    queryKey: ["/api/prices"],
    refetchInterval: marketStatus?.open === true ? 5_000 : marketStatus?.open === false ? 120_000 : 10_000,
    staleTime: marketStatus?.open === true ? 0 : 120_000,
  });
  const { data: winnerProfileSummary } = useQuery<{
    enabled: boolean;
    threshold: number;
    winnerCount: number;
    loserCount: number;
  }>({
    queryKey: ["/api/winner-profile/summary"],
    refetchInterval: 60_000,
    staleTime: 10_000,
  });
  const toggleWinnerProfile = useMutation({
    mutationFn: async (enabled: boolean) => {
      const res = await apiRequest("POST", "/api/winner-profile/toggle", { enabled });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/winner-profile/summary"] });
    },
  });

  const { data: trades = [], isLoading, isError, error } = useTrades(isPaused);
  const { watchlist, removeFromWatchlist } = useWatchlist();
  useEffect(() => {
    if (tickRef.current) clearInterval(tickRef.current);
    if (marketStatus && !marketStatus.open && marketStatus.secondsUntilOpen > 0) {
      setCountdown(marketStatus.secondsUntilOpen);
      tickRef.current = setInterval(() => {
        setCountdown((prev) => (prev > 1 ? prev - 1 : 0));
      }, 1000);
    } else {
      setCountdown(0);
    }
    // Auto-open bell report when market transitions from open → closed
    if (marketStatus && !marketStatus.open && !bellFiredRef.current) {
      // Only fire if we were previously open (had open data)
      bellFiredRef.current = true;
    }
    if (marketStatus?.open) {
      bellFiredRef.current = false; // reset when market opens
    }
    return () => { if (tickRef.current) clearInterval(tickRef.current); };
  }, [marketStatus]);

  // Poll every 30s during market hours to auto-pop the bell report at close
  useEffect(() => {
    const id = setInterval(() => {
      const now = new Date();
      const etStr = now.toLocaleString("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hour12: false });
      if (etStr === "16:00" && !bellFiredRef.current) {
        bellFiredRef.current = true;
        setIsBellReport(true);
        setBacktestOpen(true);
      }
    }, 30_000);
    return () => clearInterval(id);
  }, []);

  const timeET = marketStatus?.currentTimeET ?? "";
  const regime = marketStatus?.regime ?? "NEUTRAL";

  const plan = user?.plan ?? "starter";
  const planLimits = { starter: { orb: false }, pro: { orb: true }, premium: { orb: true } } as const;
  const { orb: hasOrb } = planLimits[plan] ?? planLimits.starter;
  const isAdmin = user?.isAdmin ?? false;
  const showBacktest = isAdmin;

  const regimeBadge = regime === "BULL"
    ? { icon: <TrendingUp className="w-3.5 h-3.5" />, label: "BULL TREND", cls: "bg-emerald-500/10 border-emerald-500/30 text-emerald-400" }
    : regime === "BEAR"
    ? { icon: <TrendingDown className="w-3.5 h-3.5" />, label: "BEAR TREND", cls: "bg-red-500/10 border-red-500/30 text-red-400" }
    : { icon: <Minus className="w-3.5 h-3.5" />, label: "NEUTRAL", cls: "bg-muted/20 border-border text-muted-foreground" };

  return (
    <div className="px-3 py-4 sm:px-4 md:px-6 lg:px-8 flex flex-col gap-5 sm:gap-6 max-w-[1600px] mx-auto">
      {/* Dashboard toolbar */}
      <header className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-border/50">
        <div className="flex items-center gap-3">
          <h2 className="text-lg font-display font-semibold">Live Scanner</h2>
        </div>

        <div className="w-full sm:w-auto overflow-x-auto">
        <div className="flex items-center gap-2 sm:gap-3 w-max min-w-full sm:min-w-0 sm:flex-wrap sm:justify-end">

          {/* Market regime badge — BULL / BEAR / NEUTRAL */}
          <div
            data-testid="badge-market-regime"
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-xs font-bold tracking-wide ${regimeBadge.cls}`}
          >
            {regimeBadge.icon}
            {regimeBadge.label}
          </div>

          {winnerProfileSummary?.enabled && (
            <div
              data-testid="badge-winner-similarity"
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-xs font-bold tracking-wide bg-cyan-500/10 border-cyan-500/30 text-cyan-300"
              title={`Winner/Loser samples: ${winnerProfileSummary.winnerCount}/${winnerProfileSummary.loserCount}`}
            >
              WS ≥ {winnerProfileSummary.threshold}
            </div>
          )}
          {isAdmin && (
            <Button
              variant="outline"
              size="sm"
              data-testid="button-toggle-winner-profile"
              onClick={() => toggleWinnerProfile.mutate(!(winnerProfileSummary?.enabled ?? true))}
              className="gap-2 shrink-0"
            >
              {winnerProfileSummary?.enabled ? "Disable" : "Enable"} Winner Filter
            </Button>
          )}

          
          {/* Market status + time + countdown */}
          {isOpen ? (
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-card border border-border text-sm font-medium">
              <div className={`w-2.5 h-2.5 rounded-full ${!isPaused ? "bg-[hsl(var(--success))] live-indicator" : "bg-muted"}`} />
              <span className={!isPaused ? "text-[hsl(var(--success))]" : "text-muted-foreground"}>
                {!isPaused ? "LIVE" : "PAUSED"}
              </span>
              {timeET && <span className="hidden sm:inline text-muted-foreground/60 text-xs font-mono">{timeET}</span>}
            </div>
          ) : (
            <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-card border border-yellow-500/20 text-sm font-medium">
              <MoonStar className="w-4 h-4 text-yellow-400/70" />
              <div className="flex flex-col leading-tight">
                <span className="text-muted-foreground font-semibold text-xs uppercase tracking-widest">Market Closed</span>
                {timeET && <span className="text-muted-foreground/50 text-[11px] font-mono">{timeET}</span>}
              </div>
              {countdown > 0 && (
                <div className="ml-1 pl-3 border-l border-yellow-500/20 flex flex-col leading-tight">
                  <span className="text-[10px] text-muted-foreground/50 uppercase tracking-widest">Opens in</span>
                  <span className="text-yellow-400 font-mono font-bold text-sm tabular-nums">{formatCountdown(countdown)}</span>
                </div>
              )}
            </div>
          )}

          {showBacktest && (
            <Button
              variant="outline"
              size="sm"
              data-testid="button-open-backtest"
              onClick={() => { setIsBellReport(false); setBacktestOpen(true); }}
              className="gap-2 shrink-0"
            >
              <BarChart2 className="w-4 h-4" />
              <span className="hidden sm:inline">Backtest</span>
            </Button>
          )}

          <Button
            variant="outline"
            size="sm"
            data-testid="button-open-journal"
            onClick={() => setJournalOpen(true)}
            className="gap-2 shrink-0"
          >
            <BookOpen className="w-4 h-4" />
            <span className="hidden sm:inline">Journal</span>
          </Button>

          <Button
            variant="outline"
            size="sm"
            onClick={() => setIsPaused(!isPaused)}
            className="gap-2 shrink-0"
          >
            {isPaused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}
            <span className="hidden sm:inline">{isPaused ? "Resume Feed" : "Pause Feed"}</span>
          </Button>

        </div>
        </div>
      </header>

      <Suspense fallback={null}>
        <TradeJournal open={journalOpen} onOpenChange={setJournalOpen} />
        {showBacktest && (
          <BacktestReport
            open={backtestOpen}
            onOpenChange={setBacktestOpen}
            isBellReport={isBellReport}
            isAdmin={isAdmin}
          />
        )}
        <OrbWatchPanel open={orbOpen} onOpenChange={setOrbOpen} />
      </Suspense>

      {/* Main Content Area */}
      {isLoading && trades.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground min-h-[400px]">
          <Radar className="w-12 h-12 animate-spin mb-4 opacity-50" />
          <p className="font-display">Initializing radar...</p>
        </div>
      ) : isError ? (
        <div className="p-6 rounded-xl border border-[hsl(var(--danger))]/30 bg-[hsl(var(--danger))]/10 text-[hsl(var(--danger))]">
          <h2 className="font-bold font-display text-lg mb-2">Connection Error</h2>
          <p>{error instanceof Error ? error.message : "Failed to load live data."}</p>
          <Button variant="outline" className="mt-4 border-[hsl(var(--danger))]/30" onClick={() => window.location.reload()}>
            Reconnect
          </Button>
        </div>
      ) : (
        <>
          <DashboardStats trades={trades} />

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">

            {/* Left Side: Table (2/3 width) */}
            <div className="lg:col-span-2 flex flex-col gap-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <h2 className="text-lg sm:text-xl font-display font-semibold flex items-center gap-2">
                  <ListFilter className="w-5 h-5 text-primary" />
                  Live Order Flow
                </h2>
                <div className="w-full sm:w-auto overflow-x-auto">
                <div className="flex items-center bg-card rounded-lg p-1 border border-border w-max min-w-full sm:min-w-0">
                  <button
                    onClick={() => setFilterType("ALL")}
                    className={`px-2.5 sm:px-3 py-1 text-[11px] sm:text-xs font-medium rounded-md transition-colors whitespace-nowrap ${filterType === "ALL" ? "bg-secondary text-white shadow" : "text-muted-foreground hover:text-white"}`}
                  >
                    ALL
                  </button>
                  <button
                    onClick={() => setFilterType("CALL")}
                    className={`px-2.5 sm:px-3 py-1 text-[11px] sm:text-xs font-medium rounded-md transition-colors whitespace-nowrap ${filterType === "CALL" ? "bg-[hsl(var(--success))]/20 text-[hsl(var(--success))] shadow" : "text-muted-foreground hover:text-white"}`}
                  >
                    CALLS
                  </button>
                  <button
                    onClick={() => setFilterType("PUT")}
                    className={`px-2.5 sm:px-3 py-1 text-[11px] sm:text-xs font-medium rounded-md transition-colors whitespace-nowrap ${filterType === "PUT" ? "bg-[hsl(var(--danger))]/20 text-[hsl(var(--danger))] shadow" : "text-muted-foreground hover:text-white"}`}
                  >
                    PUTS
                  </button>
                  <button
                    onClick={() => setFilterType("WATCHLIST")}
                    className={`px-2.5 sm:px-3 py-1 text-[11px] sm:text-xs font-medium rounded-md transition-colors flex items-center gap-1 whitespace-nowrap ${filterType === "WATCHLIST" ? "bg-yellow-500/20 text-yellow-500 shadow" : "text-muted-foreground hover:text-white"}`}
                  >
                    WATCHLIST
                    {watchlist.length > 0 && (
                      <span className="bg-yellow-500/30 text-yellow-400 rounded-full text-[9px] font-black w-4 h-4 flex items-center justify-center">
                        {watchlist.length}
                      </span>
                    )}
                  </button>
                </div>
                </div>
              </div>
              <TradeTable trades={trades} filterType={filterType} plan={user?.plan ?? "starter"} />
            </div>

            {/* Right Side: Charts & Scans (1/3 width) */}
            <div className="lg:col-span-1 flex flex-col gap-6">
              <WidgetErrorBoundary>
                <VolumeChart trades={trades} />
              </WidgetErrorBoundary>

              {/* Watchlist panel */}
              <div className="bg-yellow-500/5 border border-yellow-500/20 rounded-xl p-4 backdrop-blur-md">
                <div className="flex items-center justify-between mb-3">
                  <h3 className="font-display font-semibold text-yellow-500 flex items-center gap-2 text-sm">
                    <Star className="w-4 h-4 fill-yellow-500" /> Watchlist
                  </h3>
                  <button
                    data-testid="button-filter-watchlist"
                    onClick={() => setFilterType(filterType === "WATCHLIST" ? "ALL" : "WATCHLIST")}
                    className={`text-[10px] font-black uppercase tracking-widest px-2 py-1 rounded border transition-colors ${
                      filterType === "WATCHLIST"
                        ? "bg-yellow-500/20 text-yellow-500 border-yellow-500/40"
                        : "text-muted-foreground border-muted/30 hover:border-yellow-500/30 hover:text-yellow-400"
                    }`}
                  >
                    {filterType === "WATCHLIST" ? "Showing Watched" : "Filter Feed"}
                  </button>
                </div>
                {watchlist.length === 0 ? (
                  <div className="text-center py-4">
                    <StarOff className="w-6 h-6 text-muted-foreground/30 mx-auto mb-2" />
                    <p className="text-xs text-muted-foreground/60">No tickers starred yet.</p>
                    <p className="text-[10px] text-muted-foreground/40 mt-1">Click the ☆ icon on any alert row to add it here.</p>
                  </div>
                ) : (
                  <div className="flex flex-col gap-1">
                    {watchlist.map((w) => {
                      const price = livePrices?.[w.symbol];
                      return (
                        <div
                          key={w.id}
                          data-testid={`watchlist-row-${w.symbol}`}
                          className="flex items-center justify-between rounded-lg bg-yellow-500/5 border border-yellow-500/10 px-3 py-2"
                        >
                          <div className="flex items-center gap-2">
                            <span className="font-display font-bold text-sm text-white">{w.symbol}</span>
                          </div>
                          <div className="flex items-center gap-2">
                            {price != null && (
                              <span className="text-xs font-mono font-bold text-white">${price.toFixed(2)}</span>
                            )}
                            <button
                              data-testid={`button-unwatch-${w.symbol}`}
                              onClick={() => removeFromWatchlist(w.symbol)}
                              className="text-yellow-500/60 hover:text-rose-400 transition-colors"
                              title="Remove from watchlist"
                            >
                              <Star className="w-3.5 h-3.5 fill-yellow-500/60" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Scanner Logic */}
              <div className="bg-primary/5 border border-primary/20 rounded-xl p-5 backdrop-blur-md">
                <h3 className="font-display font-semibold text-primary mb-2 flex items-center gap-2 text-sm">
                  <Zap className="w-4 h-4" /> Scanner Logic
                </h3>
                <ul className="space-y-1.5 text-xs text-muted-foreground">
                  {hasOrb ? (
                  <li
                    data-testid="button-open-orb-panel"
                    className="flex items-start gap-1.5 cursor-pointer rounded-lg px-2 py-1.5 -mx-2 hover:bg-orange-500/10 hover:text-white transition-colors group"
                    onClick={() => setOrbOpen(true)}
                    title="Click to view all symbols vs their opening range"
                  >
                    <span className="text-orange-400 font-bold mt-0.5">ORB</span>
                    <span className="flex-1">Price breaks above/below first 15-min opening range</span>
                    <span className="text-orange-400/50 group-hover:text-orange-400 text-[10px] font-bold uppercase tracking-wide mt-0.5 ml-1 whitespace-nowrap">View all →</span>
                  </li>
                  ) : (
                  <li className="flex items-start gap-1.5 rounded-lg px-2 py-1.5 -mx-2 bg-muted/20 border border-border/50">
                    <span className="text-orange-400/50 font-bold mt-0.5">ORB</span>
                    <span className="flex-1">Price breaks above/below first 15-min opening range</span>
                    <Link href="/pricing" className="text-primary text-[10px] font-bold uppercase tracking-wide">Upgrade →</Link>
                  </li>
                  )}
                  <li className="flex items-start gap-1.5"><span className="text-yellow-400 font-bold mt-0.5">γ</span> Gamma ≥ 0.006</li>
                  <li className="flex items-start gap-1.5"><span className="text-blue-400 font-bold mt-0.5">V/OI</span> Vol ≥ 1000 and volume strictly greater than open interest</li>
                  <li className="flex items-start gap-1.5"><span className="text-green-400 font-bold mt-0.5">$$$</span> Notional ≥ $90k</li>
                  <li className="flex items-start gap-1.5"><span className="text-purple-400 font-bold mt-0.5">BLK</span> Block ≥ 175 contracts</li>
                </ul>
                <p className="text-[10px] text-muted-foreground/60 mt-2">Requires at least 3 of 5 filters (ORB, Gamma, V/OI, $$$, BLK) to fire.</p>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
