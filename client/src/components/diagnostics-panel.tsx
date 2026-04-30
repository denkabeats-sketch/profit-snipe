import { useQuery } from "@tanstack/react-query";
import { Card } from "./ui-elements";
import { Activity, AlertTriangle, CalendarDays, Cpu, Database, Radio, Timer } from "lucide-react";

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
    memory?: { heapUsedMb: number; rssMb: number; externalMb: number };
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
          <Cpu className="w-3 h-3 text-purple-400 shrink-0" />
          <div className="flex flex-col">
            <span className="text-[8px] text-muted-foreground uppercase tracking-widest">Heap</span>
            <span className="font-bold text-foreground">
              {debug?.memory ? `${debug.memory.heapUsedMb}MB` : "—"}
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
