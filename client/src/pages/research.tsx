import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { apiRequest } from "@/lib/queryClient";
import {
  FlaskConical,
  Loader2,
  TrendingUp,
  TrendingDown,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  Info,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import { cn } from "@/lib/utils";

type ResearchReport = {
  generatedAt: string;
  windowDays: number;
  totalClosed: number;
  totalWins: number;
  totalLosses: number;
  baselineWinRate: number;
  baselineAvgReturn: number;
  baselineProfitFactor: number | null;
  dataReadiness: {
    minRecommended: number;
    currentSample: number;
    readyForAnalysis: boolean;
    readyForRecommendations: boolean;
    note: string;
  };
  variables: Array<{
    variable: { id: string; label: string; group: string; description?: string };
    eligible: number;
    populated: number;
    sufficient: boolean;
    wins: number;
    losses: number;
    baselineWinRate: number;
    avgReturn: number;
    profitFactor: number | null;
    maxDrawdown: number;
    auc: number | null;
    correlation: number | null;
    rankBiserial: number | null;
    cohensD: number | null;
    informationGain: number | null;
    mutualInformation: number | null;
    fisherP: number | null;
    confidence: "high" | "medium" | "low" | "insufficient";
    quartiles: Array<{
      label: string;
      lo: number | null;
      hi: number | null;
      n: number;
      wins: number;
      winRate: number;
      winRateCi: { low: number; high: number };
      avgReturn: number;
      profitFactor: number | null;
    }>;
    direction: "positive" | "negative" | "neutral";
    predictivePower: number;
  }>;
  interactions: Array<{
    varA: string;
    varB: string;
    labelA: string;
    labelB: string;
    eligible: number;
    sufficient: boolean;
    combinedWinRate: number;
    baselineWinRate: number;
    lift: number;
    sampleInRule: number;
    sampleOutRule: number;
    ruleDescription: string;
    auc: number | null;
    fisherP: number | null;
    confidence: string;
    predictivePower: number;
  }>;
  weakeningVariables: Array<{ variable: { label: string; group: string }; predictivePower: number; auc: number | null }>;
  recommendations: Array<{
    id: string;
    candidateFilter: string;
    description: string;
    supportingSampleSize: number;
    baselineWinRate: number;
    filteredWinRate: number;
    expectedWinRateImprovement: number;
    tradesRemoved: number;
    tradesRemovedPct: number;
    winnersRemoved: number;
    losersRemoved: number;
    statisticalConfidence: string;
    estimatedEffectSize: number | null;
    fisherP: number | null;
    validation: Array<{
      method: string;
      folds: number;
      inSampleWinRate: number;
      outOfSampleWinRate: number;
      inSampleN: number;
      outOfSampleN: number;
      stable: boolean;
      note: string;
    }>;
    validated: boolean;
    activated: false;
  }>;
};

function pct(n: number, digits = 1): string {
  return `${(n * 100).toFixed(digits)}%`;
}

function fmt(n: number | null | undefined, digits = 2): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return n.toFixed(digits);
}

function ConfidenceBadge({ level }: { level: string }) {
  const colors: Record<string, string> = {
    high: "bg-emerald-500/20 text-emerald-400 border-emerald-500/30",
    medium: "bg-amber-500/20 text-amber-400 border-amber-500/30",
    low: "bg-orange-500/20 text-orange-400 border-orange-500/30",
    insufficient: "bg-muted text-muted-foreground border-border",
  };
  return (
    <span className={cn("text-[10px] font-bold uppercase px-1.5 py-0.5 rounded border", colors[level] ?? colors.insufficient)}>
      {level}
    </span>
  );
}

function PowerBar({ power }: { power: number }) {
  const color = power >= 60 ? "bg-emerald-500" : power >= 30 ? "bg-amber-500" : "bg-muted-foreground/40";
  return (
    <div className="flex items-center gap-2">
      <div className="flex-1 h-1.5 bg-muted rounded-full overflow-hidden">
        <div className={cn("h-full rounded-full transition-all", color)} style={{ width: `${Math.min(100, power)}%` }} />
      </div>
      <span className="text-[10px] text-muted-foreground w-6 text-right">{power}</span>
    </div>
  );
}

function Section({ title, children, defaultOpen = true }: { title: string; children: React.ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="rounded-lg border border-border/50 bg-card/30">
      <button
        onClick={() => setOpen(!open)}
        className="w-full flex items-center justify-between px-4 py-3 text-left hover:bg-muted/20 transition-colors rounded-lg"
      >
        <h2 className="font-display font-semibold text-sm">{title}</h2>
        {open ? <ChevronUp className="w-4 h-4 text-muted-foreground" /> : <ChevronDown className="w-4 h-4 text-muted-foreground" />}
      </button>
      {open && <div className="px-4 pb-4">{children}</div>}
    </div>
  );
}

export function ResearchDashboard() {
  const { user } = useAuth();
  const isAdmin = user?.isAdmin ?? false;
  const [days, setDays] = useState(90);
  const qc = useQueryClient();

  const { data: report, isLoading, error, refetch, isFetching } = useQuery<ResearchReport>({
    queryKey: [`/api/research/report?days=${days}`],
    enabled: isAdmin,
    staleTime: 5 * 60 * 1000,
  });

  const { data: stability } = useQuery<{
    runCount: number;
    dateRange: { from: string; to: string } | null;
    sampleTrend: Array<{ date: string; sampleSize: number; baselineWinRate: number }>;
    variableStability: Array<{
      id: string; label: string; topTenRate: number; powerTrend: number;
      firstPower: number | null; latestPower: number | null; status: string;
    }>;
    filterStability: Array<{
      candidateFilter: string; persistenceRate: number; validationRate: number;
      avgWinRateImprovement: number; appearances: number; status: string;
    }>;
    degradingVariables: Array<{ label: string; powerTrend: number }>;
    stableVariables: Array<{ label: string; topTenRate: number }>;
    note: string;
  }>({
    queryKey: ["/api/research/stability"],
    enabled: isAdmin,
    staleTime: 5 * 60 * 1000,
  });

  const { data: history } = useQuery<{
    runs: Array<{
      id: number; runDate: string; sampleSize: number; baselineWinRate: number;
      topVariableLabel: string | null; recommendationCount: number; validatedCount: number;
    }>;
  }>({
    queryKey: ["/api/research/history?limit=30"],
    enabled: isAdmin,
    staleTime: 5 * 60 * 1000,
  });

  const { data: readiness, refetch: refetchReadiness, isFetching: readinessFetching } = useQuery<{
    etDate: string;
    systemReady: boolean;
    verdict: string;
    todayAlertCount: number;
    blockingIssues: string[];
    subsystems: Record<string, { ready: boolean; label: string; detail: string }>;
    dashboards: Array<{ name: string; ok: boolean; stale: boolean; detail: string }>;
    e2e: { alertsChecked: number; allComplete: boolean; firstMissingOverall: { alertId: number; stage: string; field?: string } | null };
    integrity: { issuesFound: number };
    replay: { ok: boolean; mismatches: unknown[] };
  }>({
    queryKey: ["/api/admin/readiness"],
    enabled: isAdmin,
    staleTime: 60 * 1000,
  });

  const saveRunMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/admin/research/run", { days });
      return res.json();
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/research/history"] });
      qc.invalidateQueries({ queryKey: ["/api/research/stability"] });
      refetch();
    },
  });

  if (!isAdmin) {
    return (
      <div className="flex flex-col items-center justify-center py-24 text-muted-foreground">
        <FlaskConical className="w-12 h-12 mb-4 opacity-30" />
        <p className="font-display text-lg">Research Dashboard</p>
        <p className="text-sm mt-1">Admin access required.</p>
      </div>
    );
  }

  return (
    <div className="max-w-[1400px] mx-auto px-3 sm:px-6 py-6 space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold flex items-center gap-2">
            <FlaskConical className="w-6 h-6 text-primary" />
            Research Engine
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Continuous learning · Phases 19–24 · Read-only · No filters activated
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
            className="text-sm bg-muted/50 border border-border rounded-md px-2 py-1.5"
          >
            {[30, 60, 90, 180, 365].map((d) => (
              <option key={d} value={d}>{d} days</option>
            ))}
          </select>
          <button
            onClick={() => refetch()}
            disabled={isFetching}
            className="text-sm px-3 py-1.5 rounded-md border border-border text-muted-foreground hover:bg-muted/30 disabled:opacity-50"
          >
            {isFetching ? <Loader2 className="w-4 h-4 animate-spin" /> : "Refresh"}
          </button>
          <button
            onClick={() => saveRunMutation.mutate()}
            disabled={saveRunMutation.isPending}
            className="text-sm px-3 py-1.5 rounded-md border border-primary/40 text-primary hover:bg-primary/10 disabled:opacity-50"
          >
            {saveRunMutation.isPending ? "Saving…" : "Save Run"}
          </button>
        </div>
      </div>

      {/* Phase 25 — Monday Readiness */}
      {readiness && (
        <Section title="Live Readiness (Phase 25)" defaultOpen={true}>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
            <div className={cn(
              "flex items-center gap-2 text-sm font-medium",
              readiness.systemReady ? "text-emerald-400" : "text-red-400",
            )}>
              {readiness.systemReady ? <CheckCircle2 className="w-4 h-4" /> : <XCircle className="w-4 h-4" />}
              {readiness.systemReady ? readiness.verdict : `${readiness.blockingIssues.length} blocking issue(s)`}
            </div>
            <button
              onClick={() => refetchReadiness()}
              disabled={readinessFetching}
              className="text-xs px-2 py-1 rounded border border-border text-muted-foreground hover:bg-muted/30 disabled:opacity-50"
            >
              {readinessFetching ? "Checking…" : "Refresh Readiness"}
            </button>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2 mb-4">
            {(["scanner", "schwab", "websocket", "research", "capture", "backup", "database"] as const).map((key) => {
              const s = readiness.subsystems[key];
              if (!s) return null;
              return (
                <div key={key} className={cn(
                  "rounded-md border px-2 py-2 text-xs",
                  s.ready ? "border-emerald-500/30 bg-emerald-500/5" : "border-red-500/30 bg-red-500/5",
                )}>
                  <p className="font-medium capitalize">{key}</p>
                  <p className={s.ready ? "text-emerald-400" : "text-red-400"}>{s.ready ? "YES" : "NO"}</p>
                </div>
              );
            })}
          </div>
          {readiness.blockingIssues.length > 0 && (
            <ul className="text-xs text-red-400 space-y-1 mb-4">
              {readiness.blockingIssues.map((b) => (
                <li key={b} className="flex gap-2"><AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />{b}</li>
              ))}
            </ul>
          )}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
            {readiness.dashboards.map((w) => (
              <div key={w.name} className="flex justify-between border-b border-border/20 py-1">
                <span>{w.name}</span>
                <span className={cn(
                  w.stale ? "text-amber-400" : w.ok ? "text-emerald-400" : "text-red-400",
                )}>
                  {w.stale ? "STALE" : w.ok ? "OK" : "FAIL"}
                </span>
              </div>
            ))}
          </div>
          <p className="text-[10px] text-muted-foreground mt-3">
            {readiness.todayAlertCount} alert(s) today · E2E {readiness.e2e.allComplete ? "complete" : "incomplete"}
            {readiness.e2e.firstMissingOverall && ` · first gap: alert ${readiness.e2e.firstMissingOverall.alertId}`}
            {readiness.integrity.issuesFound > 0 && ` · ${readiness.integrity.issuesFound} integrity issue(s)`}
            {!readiness.replay.ok && ` · replay mismatch`}
          </p>
        </Section>
      )}

      {isLoading && (
        <div className="flex items-center justify-center py-24">
          <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-destructive text-sm">
          Failed to load research report: {(error as Error).message}
        </div>
      )}

      {report && (
        <>
          {/* Data readiness banner */}
          <div className={cn(
            "rounded-lg border px-4 py-3 flex items-start gap-3",
            report.dataReadiness.readyForRecommendations
              ? "border-emerald-500/30 bg-emerald-500/5"
              : report.dataReadiness.readyForAnalysis
                ? "border-amber-500/30 bg-amber-500/5"
                : "border-border bg-muted/20",
          )}>
            <Info className="w-4 h-4 mt-0.5 shrink-0 text-muted-foreground" />
            <div className="text-sm">
              <p className="font-medium">
                {report.totalClosed} closed trades · Baseline win rate {pct(report.baselineWinRate)}
                {report.baselineProfitFactor != null && ` · PF ${fmt(report.baselineProfitFactor)}`}
              </p>
              <p className="text-muted-foreground mt-0.5">{report.dataReadiness.note}</p>
            </div>
          </div>

          {/* Summary cards */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[
              { label: "Closed Trades", value: String(report.totalClosed) },
              { label: "Win Rate", value: pct(report.baselineWinRate) },
              { label: "Avg Return", value: `${fmt(report.baselineAvgReturn)}%` },
              { label: "Recommendations", value: String(report.recommendations.length) },
            ].map(({ label, value }) => (
              <div key={label} className="rounded-lg border border-border/50 bg-card/30 px-4 py-3">
                <p className="text-[10px] uppercase tracking-wider text-muted-foreground">{label}</p>
                <p className="font-display text-xl font-bold mt-1">{value}</p>
              </div>
            ))}
          </div>

          {/* Top predictive variables */}
          <Section title="Top Predictive Variables (Phase 19)">
            {report.variables.filter((v) => v.sufficient).length === 0 ? (
              <p className="text-sm text-muted-foreground py-4">
                Not enough closed trades with populated capture fields yet. Need at least 20 per variable.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border/50 text-muted-foreground text-left">
                      <th className="pb-2 pr-3">Variable</th>
                      <th className="pb-2 pr-3">Group</th>
                      <th className="pb-2 pr-3">N</th>
                      <th className="pb-2 pr-3">AUC</th>
                      <th className="pb-2 pr-3">Corr</th>
                      <th className="pb-2 pr-3">MI</th>
                      <th className="pb-2 pr-3">IG</th>
                      <th className="pb-2 pr-3">Cohen's d</th>
                      <th className="pb-2 pr-3">Direction</th>
                      <th className="pb-2 pr-3">Confidence</th>
                      <th className="pb-2">Power</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.variables.filter((v) => v.sufficient).slice(0, 20).map((v) => (
                      <tr key={v.variable.id} className="border-b border-border/20 hover:bg-muted/10">
                        <td className="py-2 pr-3 font-medium">{v.variable.label}</td>
                        <td className="py-2 pr-3 text-muted-foreground">{v.variable.group}</td>
                        <td className="py-2 pr-3">{v.populated}</td>
                        <td className="py-2 pr-3">{fmt(v.auc, 3)}</td>
                        <td className="py-2 pr-3">{fmt(v.correlation, 3)}</td>
                        <td className="py-2 pr-3">{fmt(v.mutualInformation, 3)}</td>
                        <td className="py-2 pr-3">{fmt(v.informationGain, 3)}</td>
                        <td className="py-2 pr-3">{fmt(v.cohensD, 3)}</td>
                        <td className="py-2 pr-3">
                          {v.direction === "positive" ? (
                            <TrendingUp className="w-3.5 h-3.5 text-emerald-400" />
                          ) : v.direction === "negative" ? (
                            <TrendingDown className="w-3.5 h-3.5 text-red-400" />
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="py-2 pr-3"><ConfidenceBadge level={v.confidence} /></td>
                        <td className="py-2 w-24"><PowerBar power={v.predictivePower} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          {/* Variable buckets detail for top 5 */}
          {report.variables.filter((v) => v.sufficient && v.quartiles.length > 0).slice(0, 5).map((v) => (
            <Section key={v.variable.id} title={`${v.variable.label} — Quartile Buckets`} defaultOpen={false}>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border/50 text-muted-foreground text-left">
                      <th className="pb-2 pr-3">Bucket</th>
                      <th className="pb-2 pr-3">Range</th>
                      <th className="pb-2 pr-3">N</th>
                      <th className="pb-2 pr-3">Win Rate</th>
                      <th className="pb-2 pr-3">95% CI</th>
                      <th className="pb-2 pr-3">Avg Return</th>
                      <th className="pb-2">PF</th>
                    </tr>
                  </thead>
                  <tbody>
                    {v.quartiles.map((b) => (
                      <tr key={b.label} className="border-b border-border/20">
                        <td className="py-1.5 pr-3 font-medium">{b.label}</td>
                        <td className="py-1.5 pr-3 text-muted-foreground">
                          {b.lo != null && b.hi != null ? `${fmt(b.lo, 3)} – ${fmt(b.hi, 3)}` : "—"}
                        </td>
                        <td className="py-1.5 pr-3">{b.n}</td>
                        <td className="py-1.5 pr-3">{pct(b.winRate)}</td>
                        <td className="py-1.5 pr-3 text-muted-foreground">
                          {pct(b.winRateCi.low)} – {pct(b.winRateCi.high)}
                        </td>
                        <td className="py-1.5 pr-3">{fmt(b.avgReturn)}%</td>
                        <td className="py-1.5">{fmt(b.profitFactor)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Section>
          ))}

          {/* Interactions */}
          <Section title="Top Variable Combinations (Phase 20)" defaultOpen={true}>
            {report.interactions.filter((i) => i.sufficient).length === 0 ? (
              <p className="text-sm text-muted-foreground py-4">Need at least 30 trades per interaction pair.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border/50 text-muted-foreground text-left">
                      <th className="pb-2 pr-3">Interaction</th>
                      <th className="pb-2 pr-3">Rule</th>
                      <th className="pb-2 pr-3">N (in)</th>
                      <th className="pb-2 pr-3">Win Rate</th>
                      <th className="pb-2 pr-3">Lift</th>
                      <th className="pb-2 pr-3">AUC</th>
                      <th className="pb-2 pr-3">p-value</th>
                      <th className="pb-2 pr-3">Confidence</th>
                      <th className="pb-2">Power</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.interactions.filter((i) => i.sufficient).slice(0, 15).map((ix) => (
                      <tr key={`${ix.varA}_${ix.varB}`} className="border-b border-border/20 hover:bg-muted/10">
                        <td className="py-2 pr-3 font-medium">{ix.labelA} + {ix.labelB}</td>
                        <td className="py-2 pr-3 text-muted-foreground max-w-[200px] truncate">{ix.ruleDescription}</td>
                        <td className="py-2 pr-3">{ix.sampleInRule}</td>
                        <td className="py-2 pr-3">{pct(ix.combinedWinRate)}</td>
                        <td className={cn("py-2 pr-3 font-medium", ix.lift > 0 ? "text-emerald-400" : "text-red-400")}>
                          {ix.lift > 0 ? "+" : ""}{pct(ix.lift)}
                        </td>
                        <td className="py-2 pr-3">{fmt(ix.auc, 3)}</td>
                        <td className="py-2 pr-3">{ix.fisherP != null ? fmt(ix.fisherP, 4) : "—"}</td>
                        <td className="py-2 pr-3"><ConfidenceBadge level={ix.confidence} /></td>
                        <td className="py-2 w-24"><PowerBar power={ix.predictivePower} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          {/* Weakening variables */}
          {report.weakeningVariables.length > 0 && (
            <Section title="Variables Losing Predictive Power" defaultOpen={false}>
              <div className="space-y-2">
                {report.weakeningVariables.map((v) => (
                  <div key={v.variable.label} className="flex items-center justify-between text-sm py-1.5 border-b border-border/20">
                    <span>{v.variable.label} <span className="text-muted-foreground text-xs">({v.variable.group})</span></span>
                    <span className="text-muted-foreground text-xs">AUC {fmt(v.auc, 3)} · Power {v.predictivePower}</span>
                  </div>
                ))}
              </div>
            </Section>
          )}

          {/* Recommendations */}
          <Section title="Recommended Filters — NOT Activated (Phase 21 + 22)">
            {report.recommendations.length === 0 ? (
              <div className="py-6 text-center text-muted-foreground">
                <AlertTriangle className="w-8 h-8 mx-auto mb-3 opacity-40" />
                <p className="text-sm">
                  {report.totalClosed < 40
                    ? "Need at least 40 closed trades before filter recommendations are generated."
                    : "No statistically meaningful filter candidates found in current data."}
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                {report.recommendations.map((rec) => (
                  <div
                    key={rec.id}
                    className={cn(
                      "rounded-lg border p-4",
                      rec.validated ? "border-emerald-500/30 bg-emerald-500/5" : "border-border/50 bg-card/20",
                    )}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <h3 className="font-medium text-sm">{rec.candidateFilter}</h3>
                          <ConfidenceBadge level={rec.statisticalConfidence} />
                          {rec.validated ? (
                            <span className="flex items-center gap-1 text-[10px] text-emerald-400">
                              <CheckCircle2 className="w-3 h-3" /> Validated OOS
                            </span>
                          ) : (
                            <span className="flex items-center gap-1 text-[10px] text-amber-400">
                              <XCircle className="w-3 h-3" /> Not validated OOS
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground mt-1">{rec.description}</p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-lg font-display font-bold text-emerald-400">
                          +{pct(rec.expectedWinRateImprovement)}
                        </p>
                        <p className="text-[10px] text-muted-foreground">win rate lift</p>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-3 text-xs">
                      <div>
                        <p className="text-muted-foreground">Baseline WR</p>
                        <p className="font-medium">{pct(rec.baselineWinRate)}</p>
                      </div>
                      <div>
                        <p className="text-muted-foreground">Filtered WR</p>
                        <p className="font-medium">{pct(rec.filteredWinRate)}</p>
                      </div>
                      <div>
                        <p className="text-muted-foreground">Trades Removed</p>
                        <p className="font-medium">{rec.tradesRemoved} ({pct(rec.tradesRemovedPct, 0)})</p>
                      </div>
                      <div>
                        <p className="text-muted-foreground">Losers Removed</p>
                        <p className="font-medium text-emerald-400">{rec.losersRemoved} losers / {rec.winnersRemoved} winners</p>
                      </div>
                    </div>

                    {rec.validation.length > 0 && (
                      <div className="mt-3 pt-3 border-t border-border/30">
                        <p className="text-[10px] uppercase tracking-wider text-muted-foreground mb-2">Validation (Phase 22)</p>
                        <div className="grid sm:grid-cols-3 gap-2">
                          {rec.validation.map((v) => (
                            <div key={v.method} className="rounded border border-border/30 px-2 py-1.5 text-[11px]">
                              <div className="flex items-center justify-between">
                                <span className="font-medium capitalize">{v.method.replace(/_/g, " ")}</span>
                                {v.stable ? (
                                  <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                                ) : (
                                  <XCircle className="w-3 h-3 text-red-400" />
                                )}
                              </div>
                              <p className="text-muted-foreground mt-0.5">
                                IS {pct(v.inSampleWinRate)} → OOS {pct(v.outOfSampleWinRate)}
                              </p>
                              <p className="text-muted-foreground">{v.note}</p>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Section>

          {/* Phase 23: Research history */}
          <Section title="Research History (Phase 23)" defaultOpen={false}>
            {!history?.runs?.length ? (
              <p className="text-sm text-muted-foreground py-4">
                No daily runs saved yet. Runs are saved automatically at 21:00 ET, or click Save Run.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border/50 text-muted-foreground text-left">
                      <th className="pb-2 pr-3">Date</th>
                      <th className="pb-2 pr-3">Sample</th>
                      <th className="pb-2 pr-3">Win Rate</th>
                      <th className="pb-2 pr-3">Top Variable</th>
                      <th className="pb-2 pr-3">Recs</th>
                      <th className="pb-2">Validated</th>
                    </tr>
                  </thead>
                  <tbody>
                    {history.runs.map((run) => (
                      <tr key={run.id} className="border-b border-border/20">
                        <td className="py-1.5 pr-3 font-medium">{run.runDate}</td>
                        <td className="py-1.5 pr-3">{run.sampleSize}</td>
                        <td className="py-1.5 pr-3">{pct(run.baselineWinRate)}</td>
                        <td className="py-1.5 pr-3 text-muted-foreground">{run.topVariableLabel ?? "—"}</td>
                        <td className="py-1.5 pr-3">{run.recommendationCount}</td>
                        <td className="py-1.5">{run.validatedCount}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>

          {/* Phase 24: Stability analysis */}
          <Section title="Stability Analysis (Phase 24)" defaultOpen={true}>
            {stability && (
              <div className="space-y-4">
                <p className="text-sm text-muted-foreground">{stability.note}</p>
                {stability.runCount > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {stability.runCount} runs
                    {stability.dateRange && ` · ${stability.dateRange.from} → ${stability.dateRange.to}`}
                  </p>
                )}

                {stability.stableVariables.length > 0 && (
                  <div>
                    <p className="text-xs uppercase tracking-wider text-emerald-400 mb-2">Stable / Strengthening Predictors</p>
                    <div className="space-y-1">
                      {stability.stableVariables.slice(0, 8).map((v) => (
                        <div key={v.label} className="flex justify-between text-sm py-1 border-b border-border/20">
                          <span>{v.label}</span>
                          <span className="text-muted-foreground text-xs">top-10 in {pct(v.topTenRate, 0)} of runs</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {stability.degradingVariables.length > 0 && (
                  <div>
                    <p className="text-xs uppercase tracking-wider text-red-400 mb-2">Degrading Predictors</p>
                    <div className="space-y-1">
                      {stability.degradingVariables.map((v) => (
                        <div key={v.label} className="flex justify-between text-sm py-1 border-b border-border/20">
                          <span>{v.label}</span>
                          <span className="text-red-400 text-xs">trend {v.powerTrend.toFixed(1)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {stability.filterStability.filter((f) => f.status === "stable" || f.status === "emerging").length > 0 && (
                  <div>
                    <p className="text-xs uppercase tracking-wider text-muted-foreground mb-2">Filter Persistence</p>
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="border-b border-border/50 text-muted-foreground text-left">
                            <th className="pb-2 pr-3">Filter</th>
                            <th className="pb-2 pr-3">Appeared</th>
                            <th className="pb-2 pr-3">Persistence</th>
                            <th className="pb-2 pr-3">Validated</th>
                            <th className="pb-2">Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {stability.filterStability.slice(0, 10).map((f) => (
                            <tr key={f.candidateFilter} className="border-b border-border/20">
                              <td className="py-1.5 pr-3 max-w-[240px] truncate">{f.candidateFilter}</td>
                              <td className="py-1.5 pr-3">{f.appearances}/{stability?.runCount ?? "?"}</td>
                              <td className="py-1.5 pr-3">{pct(f.persistenceRate, 0)}</td>
                              <td className="py-1.5 pr-3">{pct(f.validationRate, 0)}</td>
                              <td className="py-1.5"><ConfidenceBadge level={f.status === "stable" ? "high" : f.status === "emerging" ? "medium" : "low"} /></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {stability.sampleTrend.length >= 2 && (
                  <div>
                    <p className="text-xs uppercase tracking-wider text-muted-foreground mb-2">Sample Growth</p>
                    <div className="flex flex-wrap gap-2">
                      {stability.sampleTrend.slice(-14).map((s) => (
                        <div key={s.date} className="text-[10px] px-2 py-1 rounded border border-border/30 bg-muted/20">
                          {s.date.slice(5)}: {s.sampleSize}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </Section>

          <p className="text-[10px] text-muted-foreground text-center pb-4">
            Generated {new Date(report.generatedAt).toLocaleString()} · {report.windowDays}-day window ·
            Daily runs saved at 21:00 ET · Research does not modify live trading
          </p>
        </>
      )}
    </div>
  );
}
