import { useQuery } from "@tanstack/react-query";
import { Card } from "./ui-elements";
import { Activity, AlertTriangle, CalendarDays, Cpu, Database, Radio, Target, Timer, TrendingUp } from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { apiRequest } from "@/lib/queryClient";

interface DailySession {
  date: string;
  alerts: number;
  avgScore: number | null;
  maxScore: number | null;
  avgPremium: number | null;
  capitalUsd: number | null;
  uniqueSymbols: number;
  topSymbol: string | null;
  topSymbolSharePct: number | null;
  aPlus: number;
  a: number;
}

interface DailySummaryResponse {
  ok: boolean;
  days: number;
  sessions: DailySession[];
  rollup: {
    alerts: number;
    capitalUsd: number;
    avgScore: number | null;
    aPlus: number;
    a: number;
  };
}

interface PnlSummaryResponse {
  ok: boolean;
  days: number;
  totals: {
    alerts: number;
    closed: number;
    open: number;
    wins: number;
    losses: number;
    winRatePct: number | null;
    avgPnlPct: number | null;
  };
  topProfitOpportunities: Array<{
    date: string; symbol: string; optionType: string; label: string | null;
    score: number | null; pnlPct: number | null; holdMin: number | null; exitReason: string | null;
  }>;
  worstPerformers: Array<{
    date: string; symbol: string; optionType: string; label: string | null;
    score: number | null; pnlPct: number | null; holdMin: number | null; exitReason: string | null;
  }>;
  sampleSizeWarning: string | null;
}

interface SizingRecommendationResponse {
  ok: boolean;
  dailyCapUsd: number;
  buckets: {
    "A+": { sampleSize: number; winRatePct: number | null; avgPnlPct: number | null; sizingMultiplier: number };
    A: { sampleSize: number; winRatePct: number | null; avgPnlPct: number | null; sizingMultiplier: number };
  };
  applied: boolean;
  applyNote: string;
  sampleSizeWarning: string | null;
}

interface TradesFeedDebugResponse {
  ok: boolean;
  lastTradeInsertedId: number | null;
  lastTradeInsertedAtMs: number | null;
  lastTradeApiVisibleTopId: number | null;
  lastTradeApiRowsReturned: number | null;
  lastApiFetchAtMs: number | null;
  lastApiFetchError: string | null;
  scannerLastRunAt: number | null;
  scannerLastTickAgeMs: number | null;
}

interface ScannerHealthResponse {
  ok: boolean;
  marketOpen: boolean;
  pricedSymbols: number;
  orbLockedSymbols: number;
  connectedSchwabUsers: number;
  diagnostics?: {
    lastRunAt?: number;
    activeSymbols?: number;
    lastOutcome?: string;
    rank?: {
      qualifiedCandidates?: number;
      blockedByRank?: number;
      bufferSize?: number;
      bufferMaxScore?: number | null;
      bufferMaxCapacity?: number | null;
      lastBlockReason?: string | null;
      lastScore?: number | null;
      lastLabel?: string | null;
      sentTodayAtLastDecision?: number | null;
      floorAtLastDecision?: number | null;
      capitalUsedUsd?: number | null;
      capitalRemainingUsd?: number | null;
      blockedReasonCounts?: Record<string, number>;
    };
  };
  debug?: {
    rankedAlertsSentToday?: number;
    duplicatesBlocked?: number;
    tradesSaved?: number;
    tradesReturnedByApi?: number;
    volumeRowsUsed?: number;
    fiveOfFiveCandidatesFound?: number;
    lastTradeSymbol?: string | null;
    lastTradeTime?: string | null;
    memory?: {
      heapUsedMb: number;
      heapTotalMb?: number;
      rssMb: number;
      externalMb: number;
      arrayBuffersMb?: number;
      uptimeSec?: number;
      pressure?: boolean;
      heapWarnMb?: number;
      rssWarnMb?: number;
      bufferSizes?: {
        liveSignalBuffer?: number;
        liveSignalBufferMax?: number;
        alertEmitDelaySamples?: number;
        contractCacheSymbols?: number;
        ohlcCacheSymbols?: number;
        sidewaysCacheSymbols?: number;
        lastAlertTimeKeys?: number;
        schwabTokenUsers?: number;
        schwabPaperTokenUsers?: number;
        scannerBlockReasonKeys?: number;
      };
    };
    alertDelayMs?: { avg: number | null; p50: number | null; p95: number | null; samples: number };
    blockedReasonCounts?: Record<string, number>;
    lastTickAt?: number;
    feedHealth?: {
      schwabUsers: number;
      pricedSymbols: number;
      orbLockedSymbols: number;
      marketOpen: boolean;
    };
  };
}

function formatRelative(ts?: number | string | null): string {
  if (!ts) return "—";
  const ms = typeof ts === "string" ? Date.parse(ts) : Number(ts);
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const ageSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (ageSec < 60) return `${ageSec}s ago`;
  if (ageSec < 3600) return `${Math.round(ageSec / 60)}m ago`;
  return `${Math.round(ageSec / 3600)}h ago`;
}

function formatMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60_000).toFixed(1)}m`;
}

export function DiagnosticsPanel() {
  const { data, isLoading } = useQuery<ScannerHealthResponse>({
    queryKey: ["/api/scanner/health"],
    refetchInterval: 10_000,
    staleTime: 0,
  });
  const { data: summary } = useQuery<DailySummaryResponse>({
    queryKey: ["/api/daily-summary?days=5"],
    refetchInterval: 60_000,
    staleTime: 30_000,
  });
  const { data: pnl } = useQuery<PnlSummaryResponse>({
    queryKey: ["/api/pnl-summary?days=5"],
    refetchInterval: 60_000,
    staleTime: 30_000,
  });
  const { data: sizing } = useQuery<SizingRecommendationResponse>({
    queryKey: ["/api/sizing-recommendation?days=10"],
    refetchInterval: 5 * 60_000,
    staleTime: 60_000,
  });

  const { user } = useAuth();
  const { data: feedDbg } = useQuery<TradesFeedDebugResponse>({
    queryKey: ["/api/debug/trades-feed"],
    enabled: Boolean(user?.isAdmin),
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/debug/trades-feed");
      return res.json();
    },
    refetchInterval: 10_000,
    staleTime: 0,
    retry: false,
  });

  const rank = data?.diagnostics?.rank;
  const debug = data?.debug;
  const blockedReasons = debug?.blockedReasonCounts ?? rank?.blockedReasonCounts ?? {};
  const sortedReasons = Object.entries(blockedReasons).sort((a, b) => b[1] - a[1]).slice(0, 5);

  return (
    <Card className="p-4 border-cyan-500/15 bg-cyan-500/5 backdrop-blur-md">
      <div className="flex items-center justify-between mb-3">
        <h3 className="font-display font-semibold text-foreground flex items-center gap-2 text-sm">
          <Activity className="w-4 h-4 text-cyan-400" />
          System Diagnostics
        </h3>
        {data?.marketOpen ? (
          <span className="text-[9px] uppercase tracking-widest font-black text-emerald-400">● live</span>
        ) : (
          <span className="text-[9px] uppercase tracking-widest font-black text-muted-foreground">closed</span>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2 text-[10px] font-mono">
        {/* Pipeline counts */}
        <div className="flex flex-col gap-0.5 p-2 rounded-md bg-background/40 border border-border/30">
          <span className="text-muted-foreground uppercase tracking-widest text-[9px]">Candidates Today</span>
          <span className="text-base font-bold text-foreground">
            {isLoading ? "…" : (rank?.qualifiedCandidates ?? 0)}
          </span>
        </div>
        <div className="flex flex-col gap-0.5 p-2 rounded-md bg-background/40 border border-border/30">
          <span className="text-muted-foreground uppercase tracking-widest text-[9px]">Buffered</span>
          <span className="text-base font-bold text-foreground">
            {isLoading ? "…" : `${rank?.bufferSize ?? 0}/${rank?.bufferMaxCapacity ?? "—"}`}
          </span>
          <span className="text-[8px] text-muted-foreground">
            top score: {rank?.bufferMaxScore ?? "—"}
          </span>
        </div>
        <div className="flex flex-col gap-0.5 p-2 rounded-md bg-background/40 border border-border/30">
          <span className="text-muted-foreground uppercase tracking-widest text-[9px]">Sent Today</span>
          <span className="text-base font-bold text-emerald-400">
            {isLoading ? "…" : (debug?.rankedAlertsSentToday ?? 0)}
          </span>
          <span className="text-[8px] text-muted-foreground">
            5/5 found: {debug?.fiveOfFiveCandidatesFound ?? 0}
          </span>
        </div>
        <div className="flex flex-col gap-0.5 p-2 rounded-md bg-background/40 border border-border/30">
          <span className="text-muted-foreground uppercase tracking-widest text-[9px]">Blocked (Rank)</span>
          <span className="text-base font-bold text-amber-400">
            {isLoading ? "…" : (rank?.blockedByRank ?? 0)}
          </span>
          <span className="text-[8px] text-muted-foreground">
            dupes: {debug?.duplicatesBlocked ?? 0}
          </span>
        </div>
      </div>

      {user?.isAdmin && feedDbg?.ok ? (
        <div
          className={`mt-2 rounded-md border p-2 text-[9px] font-mono leading-relaxed ${
            feedDbg.lastApiFetchError
              ? "border-red-500/40 bg-red-500/10 text-red-200"
              : feedDbg.lastTradeInsertedId != null &&
                  feedDbg.lastTradeApiVisibleTopId != null &&
                  feedDbg.lastTradeInsertedId !== feedDbg.lastTradeApiVisibleTopId &&
                  feedDbg.lastTradeInsertedAtMs != null &&
                  Date.now() - feedDbg.lastTradeInsertedAtMs < 120_000
                ? "border-amber-500/40 bg-amber-500/10 text-amber-100"
                : "border-border/40 bg-background/30 text-muted-foreground"
          }`}
        >
          <div className="uppercase tracking-widest text-[8px] text-muted-foreground mb-1 font-sans">Feed pipeline (admin)</div>
          <div>lastTradeInsertedId: {feedDbg.lastTradeInsertedId ?? "—"}</div>
          <div>lastTradeApiVisibleTopId: {feedDbg.lastTradeApiVisibleTopId ?? "—"}</div>
          <div>lastTradeApiRowsReturned: {feedDbg.lastTradeApiRowsReturned ?? "—"}</div>
          <div>lastApiFetch: {formatRelative(feedDbg.lastApiFetchAtMs)}</div>
          <div>scannerTick: {formatRelative(feedDbg.scannerLastRunAt)}</div>
          {feedDbg.lastApiFetchError ? (
            <div className="mt-1 text-red-300">API error: {feedDbg.lastApiFetchError}</div>
          ) : null}
        </div>
      ) : null}

      {/* Avg delay */}
      <div className="mt-2 grid grid-cols-3 gap-2 text-[10px] font-mono">
        <div className="flex items-center gap-1.5 p-2 rounded-md bg-background/40 border border-border/30">
          <Timer className="w-3 h-3 text-blue-400 shrink-0" />
          <div className="flex flex-col">
            <span className="text-[8px] text-muted-foreground uppercase tracking-widest">Avg Delay</span>
            <span className="font-bold text-foreground">{formatMs(debug?.alertDelayMs?.avg)}</span>
          </div>
        </div>
        <div className="flex items-center gap-1.5 p-2 rounded-md bg-background/40 border border-border/30">
          <Cpu className={"w-3 h-3 shrink-0 " + (debug?.memory?.pressure ? "text-red-400 animate-pulse" : "text-purple-400")} />
          <div className="flex flex-col">
            <span className="text-[8px] text-muted-foreground uppercase tracking-widest">
              Heap{debug?.memory?.pressure ? " ⚠" : ""}
            </span>
            <span className={"font-bold " + (debug?.memory?.pressure ? "text-red-400" : "text-foreground")}>
              {debug?.memory ? `${debug.memory.heapUsedMb}MB` : "—"}
              {debug?.memory?.rssMb != null ? <span className="text-muted-foreground/70 text-[9px]"> / {debug.memory.rssMb}rss</span> : null}
            </span>
          </div>
        </div>
        <div className="flex items-center gap-1.5 p-2 rounded-md bg-background/40 border border-border/30">
          <Radio className="w-3 h-3 text-emerald-400 shrink-0" />
          <div className="flex flex-col">
            <span className="text-[8px] text-muted-foreground uppercase tracking-widest">Last Tick</span>
            <span className="font-bold text-foreground">{formatRelative(debug?.lastTickAt)}</span>
          </div>
        </div>
      </div>

      {/* Feed health */}
      <div className="mt-2 p-2 rounded-md bg-background/40 border border-border/30 text-[10px] font-mono flex items-center gap-3 flex-wrap">
        <Database className="w-3 h-3 text-emerald-400 shrink-0" />
        <span className="text-muted-foreground">Schwab:</span>
        <span className="font-bold text-foreground">{data?.connectedSchwabUsers ?? 0} users</span>
        <span className="text-muted-foreground">Priced:</span>
        <span className="font-bold text-foreground">{data?.pricedSymbols ?? 0}</span>
        <span className="text-muted-foreground">ORB Locked:</span>
        <span className="font-bold text-foreground">{data?.orbLockedSymbols ?? 0}</span>
      </div>

      {/* Blocked reasons */}
      {sortedReasons.length > 0 && (
        <div className="mt-2 p-2 rounded-md bg-background/40 border border-border/30">
          <div className="flex items-center gap-1.5 mb-1">
            <AlertTriangle className="w-3 h-3 text-amber-400" />
            <span className="text-[9px] text-muted-foreground uppercase tracking-widest font-bold">Top Block Reasons</span>
          </div>
          <div className="flex flex-col gap-0.5 text-[10px] font-mono">
            {sortedReasons.map(([reason, count]) => (
              <div key={reason} className="flex items-center justify-between">
                <span className="text-muted-foreground truncate">{reason}</span>
                <span className="text-amber-400 font-bold ml-2">{count}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Last alert hint */}
      {debug?.lastTradeSymbol && (
        <div className="mt-2 p-2 rounded-md bg-emerald-500/5 border border-emerald-500/20 text-[10px] font-mono flex items-center justify-between">
          <span className="text-muted-foreground">Last Alert</span>
          <span className="font-bold text-emerald-400">
            {debug.lastTradeSymbol} · {formatRelative(debug.lastTradeTime)}
          </span>
        </div>
      )}

      {/* P/L summary */}
      {pnl?.totals && (
        <div className="mt-2 p-2 rounded-md bg-background/40 border border-border/30">
          <div className="flex items-center gap-1.5 mb-1.5">
            <TrendingUp className="w-3 h-3 text-emerald-400" />
            <span className="text-[9px] text-muted-foreground uppercase tracking-widest font-bold">
              P/L (last {pnl.days}d)
            </span>
            {pnl.sampleSizeWarning && (
              <span className="ml-auto text-[8px] text-amber-400" title={pnl.sampleSizeWarning}>
                n={pnl.totals.closed} (low)
              </span>
            )}
          </div>
          <div className="grid grid-cols-3 gap-2 text-[10px] font-mono">
            <div className="flex flex-col">
              <span className="text-[8px] text-muted-foreground uppercase">Closed</span>
              <span className="font-bold text-foreground">
                {pnl.totals.closed} <span className="text-muted-foreground/70">+ {pnl.totals.open} open</span>
              </span>
            </div>
            <div className="flex flex-col">
              <span className="text-[8px] text-muted-foreground uppercase">Win Rate</span>
              <span className={"font-bold " + ((pnl.totals.winRatePct ?? 0) >= 50 ? "text-emerald-400" : "text-amber-400")}>
                {pnl.totals.winRatePct != null ? `${pnl.totals.winRatePct}%` : "—"}
              </span>
            </div>
            <div className="flex flex-col">
              <span className="text-[8px] text-muted-foreground uppercase">Avg PnL</span>
              <span className={"font-bold " + ((pnl.totals.avgPnlPct ?? 0) >= 0 ? "text-emerald-400" : "text-red-400")}>
                {pnl.totals.avgPnlPct != null ? `${pnl.totals.avgPnlPct > 0 ? "+" : ""}${pnl.totals.avgPnlPct}%` : "—"}
              </span>
            </div>
          </div>
          {pnl.topProfitOpportunities.length > 0 && (
            <div className="mt-1.5 pt-1.5 border-t border-border/30">
              <div className="text-[8px] text-emerald-400 uppercase tracking-widest mb-0.5">Top Profit</div>
              {pnl.topProfitOpportunities.slice(0, 3).map((t, i) => (
                <div key={`top-${i}`} className="flex items-center justify-between text-[10px] font-mono">
                  <span className="text-muted-foreground truncate">
                    {t.symbol} {t.optionType.slice(0, 1)} {t.label}{t.score}
                  </span>
                  <span className="text-emerald-400 font-bold ml-2">
                    {t.pnlPct != null ? `+${t.pnlPct.toFixed(1)}%` : "—"}
                  </span>
                </div>
              ))}
            </div>
          )}
          {pnl.worstPerformers.length > 0 && pnl.worstPerformers.some((w) => (w.pnlPct ?? 0) < 0) && (
            <div className="mt-1.5 pt-1.5 border-t border-border/30">
              <div className="text-[8px] text-red-400 uppercase tracking-widest mb-0.5">Worst</div>
              {pnl.worstPerformers.slice(0, 3).filter((w) => (w.pnlPct ?? 0) < 0).map((t, i) => (
                <div key={`worst-${i}`} className="flex items-center justify-between text-[10px] font-mono">
                  <span className="text-muted-foreground truncate">
                    {t.symbol} {t.optionType.slice(0, 1)} {t.label}{t.score}
                  </span>
                  <span className="text-red-400 font-bold ml-2">
                    {t.pnlPct != null ? `${t.pnlPct.toFixed(1)}%` : "—"}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Sizing recommendation */}
      {sizing && (
        <div className="mt-2 p-2 rounded-md bg-background/40 border border-border/30">
          <div className="flex items-center gap-1.5 mb-1.5">
            <Target className="w-3 h-3 text-blue-400" />
            <span className="text-[9px] text-muted-foreground uppercase tracking-widest font-bold">
              Sizing (advisory)
            </span>
            {!sizing.applied && (
              <span className="ml-auto text-[8px] text-muted-foreground">not applied</span>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2 text-[10px] font-mono">
            {(["A+", "A"] as const).map((label) => {
              const b = sizing.buckets[label];
              const recommended = b.sizingMultiplier;
              return (
                <div key={label} className="flex flex-col p-1.5 rounded bg-background/50">
                  <span className="text-[8px] text-muted-foreground uppercase">{label} band</span>
                  <span className="font-bold text-foreground">
                    {recommended.toFixed(2)}× <span className="text-muted-foreground/70 text-[9px]">size</span>
                  </span>
                  <span className="text-[8px] text-muted-foreground">
                    n={b.sampleSize} · win {b.winRatePct ?? "—"}% · avg {b.avgPnlPct != null ? `${b.avgPnlPct > 0 ? "+" : ""}${b.avgPnlPct}%` : "—"}
                  </span>
                </div>
              );
            })}
          </div>
          {sizing.sampleSizeWarning && (
            <div className="mt-1 text-[8px] text-amber-400 leading-relaxed">{sizing.sampleSizeWarning}</div>
          )}
        </div>
      )}

      {/* 5-day rolling session table */}
      {summary?.sessions && summary.sessions.length > 0 && (
        <div className="mt-2 p-2 rounded-md bg-background/40 border border-border/30">
          <div className="flex items-center gap-1.5 mb-1.5">
            <CalendarDays className="w-3 h-3 text-cyan-400" />
            <span className="text-[9px] text-muted-foreground uppercase tracking-widest font-bold">
              Last {summary.sessions.length} Sessions
            </span>
            <span className="ml-auto text-[9px] text-muted-foreground">
              total {summary.rollup.alerts} · avg {summary.rollup.avgScore ?? "—"}
            </span>
          </div>
          <div className="grid grid-cols-[auto_auto_auto_auto_auto] gap-x-2 gap-y-1 text-[10px] font-mono">
            <div className="text-muted-foreground/70 text-[9px]">DATE</div>
            <div className="text-muted-foreground/70 text-[9px] text-right">ALERTS</div>
            <div className="text-muted-foreground/70 text-[9px] text-right">SCORE</div>
            <div className="text-muted-foreground/70 text-[9px] text-right">CAP$</div>
            <div className="text-muted-foreground/70 text-[9px] text-right">TOP %</div>
            {summary.sessions.map((s) => (
              <DailyRow key={s.date} session={s} />
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

function DailyRow({ session }: { session: DailySession }) {
  const concentrationHigh = (session.topSymbolSharePct ?? 0) >= 60;
  return (
    <>
      <div className="text-foreground">{session.date.slice(5)}</div>
      <div className="text-right text-emerald-400 font-bold">{session.alerts}</div>
      <div className="text-right text-foreground">{session.avgScore ?? "—"}</div>
      <div className="text-right text-foreground">
        {session.capitalUsd != null ? `$${session.capitalUsd.toFixed(0)}` : "—"}
      </div>
      <div
        className={
          "text-right " + (concentrationHigh ? "text-amber-400 font-bold" : "text-muted-foreground")
        }
        title={session.topSymbol ?? ""}
      >
        {session.topSymbol ?? "—"} {session.topSymbolSharePct ?? 0}%
      </div>
    </>
  );
}
