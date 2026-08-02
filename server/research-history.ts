/**
 * Research History + Stability Analysis (Phases 23–24).
 *
 * Persists every daily research run so relationships can be tracked over time.
 * Read-only: nothing here influences the scanner, filters, or trading.
 */
import { desc, eq, and, sql } from "drizzle-orm";
import { db } from "./db";
import { researchRuns } from "@shared/schema";
import { getEtClockParts } from "@shared/nyse-calendar";
import { runResearchEngine, type ResearchReport } from "./research-engine";

// ── Persisted snapshot types (compact JSON stored in research_runs) ─────────

export type VariableRankingSnapshot = {
  id: string;
  label: string;
  group: string;
  rank: number;
  predictivePower: number;
  auc: number | null;
  mutualInformation: number | null;
  informationGain: number | null;
  fisherP: number | null;
  confidence: string;
  direction: string;
  populated: number;
};

export type InteractionRankingSnapshot = {
  varA: string;
  varB: string;
  labelA: string;
  labelB: string;
  rank: number;
  predictivePower: number;
  lift: number;
  combinedWinRate: number;
  fisherP: number | null;
  confidence: string;
  sampleInRule: number;
};

export type RecommendationSnapshot = {
  id: string;
  candidateFilter: string;
  expectedWinRateImprovement: number;
  filteredWinRate: number;
  tradesRemoved: number;
  losersRemoved: number;
  winnersRemoved: number;
  statisticalConfidence: string;
  validated: boolean;
  fisherP: number | null;
  validationMethods: string[];
};

export type ValidationMetricsSnapshot = {
  recommendationCount: number;
  validatedCount: number;
  topVariableId: string | null;
  topVariableLabel: string | null;
  topInteractionKey: string | null;
  readyForAnalysis: boolean;
  readyForRecommendations: boolean;
};

export type ResearchRunSummary = {
  id: number;
  runDate: string;
  windowDays: number;
  sampleSize: number;
  baselineWinRate: number;
  topVariableId: string | null;
  topVariableLabel: string | null;
  recommendationCount: number;
  validatedCount: number;
  createdAt: Date;
};

// ── Phase 23: save daily run ─────────────────────────────────────────────────

function compactReport(report: ResearchReport) {
  const sufficientVars = report.variables.filter((v) => v.sufficient);

  const variableRankings: VariableRankingSnapshot[] = sufficientVars.map((v, i) => ({
    id: v.variable.id,
    label: v.variable.label,
    group: v.variable.group,
    rank: i + 1,
    predictivePower: v.predictivePower,
    auc: v.auc,
    mutualInformation: v.mutualInformation,
    informationGain: v.informationGain,
    fisherP: v.fisherP,
    confidence: v.confidence,
    direction: v.direction,
    populated: v.populated,
  }));

  const interactionRankings: InteractionRankingSnapshot[] = report.interactions
    .filter((i) => i.sufficient)
    .map((ix, i) => ({
      varA: ix.varA,
      varB: ix.varB,
      labelA: ix.labelA,
      labelB: ix.labelB,
      rank: i + 1,
      predictivePower: ix.predictivePower,
      lift: ix.lift,
      combinedWinRate: ix.combinedWinRate,
      fisherP: ix.fisherP,
      confidence: ix.confidence,
      sampleInRule: ix.sampleInRule,
    }));

  const recommendations: RecommendationSnapshot[] = report.recommendations.map((r) => ({
    id: r.id,
    candidateFilter: r.candidateFilter,
    expectedWinRateImprovement: r.expectedWinRateImprovement,
    filteredWinRate: r.filteredWinRate,
    tradesRemoved: r.tradesRemoved,
    losersRemoved: r.losersRemoved,
    winnersRemoved: r.winnersRemoved,
    statisticalConfidence: r.statisticalConfidence,
    validated: r.validated,
    fisherP: r.fisherP,
    validationMethods: r.validation.map((v) => v.method),
  }));

  const topVar = variableRankings[0];
  const topIx = interactionRankings[0];

  const validationMetrics: ValidationMetricsSnapshot = {
    recommendationCount: recommendations.length,
    validatedCount: recommendations.filter((r) => r.validated).length,
    topVariableId: topVar?.id ?? null,
    topVariableLabel: topVar?.label ?? null,
    topInteractionKey: topIx ? `${topIx.varA}+${topIx.varB}` : null,
    readyForAnalysis: report.dataReadiness.readyForAnalysis,
    readyForRecommendations: report.dataReadiness.readyForRecommendations,
  };

  return { variableRankings, interactionRankings, recommendations, validationMetrics };
}

/** Persists a research report. Upserts on (run_date, window_days) so re-runs same day replace. */
export async function saveResearchRun(
  report: ResearchReport,
  runDate?: string,
): Promise<number> {
  const et = runDate ?? getEtClockParts(new Date()).ymd;
  const compact = compactReport(report);

  const existing = await db
    .select({ id: researchRuns.id })
    .from(researchRuns)
    .where(and(eq(researchRuns.runDate, et), eq(researchRuns.windowDays, report.windowDays)))
    .limit(1);

  const row = {
    runDate: et,
    windowDays: report.windowDays,
    sampleSize: report.totalClosed,
    totalWins: report.totalWins,
    totalLosses: report.totalLosses,
    baselineWinRate: String(report.baselineWinRate),
    baselineAvgReturn: String(report.baselineAvgReturn),
    baselineProfitFactor: report.baselineProfitFactor != null ? String(report.baselineProfitFactor) : null,
    variableRankings: compact.variableRankings,
    interactionRankings: compact.interactionRankings,
    recommendations: compact.recommendations,
    validationMetrics: compact.validationMetrics,
  };

  if (existing[0]) {
    await db.update(researchRuns).set(row).where(eq(researchRuns.id, existing[0].id));
    return existing[0].id;
  }

  const [inserted] = await db.insert(researchRuns).values(row).returning({ id: researchRuns.id });
  return inserted!.id;
}

/** Runs the engine and persists the snapshot. Returns the report + run id. */
export async function runAndSaveResearch(days = 90, runDate?: string): Promise<{ report: ResearchReport; runId: number }> {
  const report = await runResearchEngine(days);
  const runId = await saveResearchRun(report, runDate);
  return { report, runId };
}

export async function listResearchRunSummaries(limit = 60): Promise<ResearchRunSummary[]> {
  const rows = await db
    .select()
    .from(researchRuns)
    .orderBy(desc(researchRuns.runDate))
    .limit(limit);

  return rows.map((r) => {
    const vm = r.validationMetrics as ValidationMetricsSnapshot;
    return {
      id: r.id,
      runDate: r.runDate,
      windowDays: r.windowDays,
      sampleSize: r.sampleSize,
      baselineWinRate: Number(r.baselineWinRate ?? 0),
      topVariableId: vm?.topVariableId ?? null,
      topVariableLabel: vm?.topVariableLabel ?? null,
      recommendationCount: vm?.recommendationCount ?? 0,
      validatedCount: vm?.validatedCount ?? 0,
      createdAt: r.createdAt as Date,
    };
  });
}

export async function getResearchRun(id: number) {
  const [row] = await db.select().from(researchRuns).where(eq(researchRuns.id, id)).limit(1);
  return row ?? null;
}

// ── Phase 24: stability analysis ─────────────────────────────────────────────

export type VariableStability = {
  id: string;
  label: string;
  appearances: number;
  totalRuns: number;
  /** Fraction of runs where this variable ranked in the top 10. */
  topTenRate: number;
  /** Average rank when present (lower = better). */
  avgRank: number | null;
  /** Trend of predictive power: positive = strengthening, negative = degrading. */
  powerTrend: number;
  firstPower: number | null;
  latestPower: number | null;
  status: "stable" | "strengthening" | "degrading" | "sporadic" | "insufficient";
};

export type FilterStability = {
  candidateFilter: string;
  appearances: number;
  totalRuns: number;
  /** How often this exact filter appeared in recommendations. */
  persistenceRate: number;
  /** How often it was validated when it appeared. */
  validationRate: number;
  avgWinRateImprovement: number;
  status: "stable" | "emerging" | "fading" | "insufficient";
};

export type StabilityReport = {
  runCount: number;
  dateRange: { from: string; to: string } | null;
  sampleTrend: Array<{ date: string; sampleSize: number; baselineWinRate: number }>;
  variableStability: VariableStability[];
  filterStability: FilterStability[];
  /** Variables whose power is clearly degrading across recent runs. */
  degradingVariables: VariableStability[];
  /** Variables consistently in top predictors — prefer these over spikes. */
  stableVariables: VariableStability[];
  note: string;
};

const TOP_N = 10;
const MIN_RUNS_FOR_STABILITY = 3;

function linearTrend(values: number[]): number {
  if (values.length < 2) return 0;
  const n = values.length;
  const xs = values.map((_, i) => i);
  const mx = mean(xs);
  const my = mean(values);
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i]! - mx) * (values[i]! - my);
    den += (xs[i]! - mx) ** 2;
  }
  return den > 0 ? num / den : 0;
}

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

export async function analyzeStability(maxRuns = 60): Promise<StabilityReport> {
  const rows = await db
    .select()
    .from(researchRuns)
    .orderBy(researchRuns.runDate)
    .limit(maxRuns);

  if (rows.length === 0) {
    return {
      runCount: 0,
      dateRange: null,
      sampleTrend: [],
      variableStability: [],
      filterStability: [],
      degradingVariables: [],
      stableVariables: [],
      note: "No research runs saved yet. Daily runs begin automatically after market close.",
    };
  }

  const sampleTrend = rows.map((r) => ({
    date: r.runDate,
    sampleSize: r.sampleSize,
    baselineWinRate: Number(r.baselineWinRate ?? 0),
  }));

  // ── Variable stability ──
  const varMap = new Map<string, {
    label: string;
    ranks: number[];
    powers: number[];
    topTenCount: number;
  }>();

  for (const row of rows) {
    const vars = row.variableRankings as VariableRankingSnapshot[];
    for (const v of vars) {
      let entry = varMap.get(v.id);
      if (!entry) {
        entry = { label: v.label, ranks: [], powers: [], topTenCount: 0 };
        varMap.set(v.id, entry);
      }
      entry.ranks.push(v.rank);
      entry.powers.push(v.predictivePower);
      if (v.rank <= TOP_N) entry.topTenCount++;
    }
  }

  const totalRuns = rows.length;
  const variableStability: VariableStability[] = [...varMap.entries()].map(([id, e]) => {
    const topTenRate = e.topTenCount / totalRuns;
    const powerTrend = linearTrend(e.powers);
    const avgRank = e.ranks.length ? mean(e.ranks) : null;

    let status: VariableStability["status"] = "insufficient";
    if (totalRuns >= MIN_RUNS_FOR_STABILITY) {
      if (topTenRate >= 0.6 && Math.abs(powerTrend) < 3) status = "stable";
      else if (powerTrend > 3 && topTenRate >= 0.3) status = "strengthening";
      else if (powerTrend < -3 && e.powers.length >= 2) status = "degrading";
      else if (topTenRate < 0.3 && e.topTenCount >= 1) status = "sporadic";
      else status = "insufficient";
    }

    return {
      id,
      label: e.label,
      appearances: e.ranks.length,
      totalRuns,
      topTenRate,
      avgRank,
      powerTrend,
      firstPower: e.powers[0] ?? null,
      latestPower: e.powers[e.powers.length - 1] ?? null,
      status,
    };
  }).sort((a, b) => b.topTenRate - a.topTenRate || (a.avgRank ?? 99) - (b.avgRank ?? 99));

  // ── Filter stability ──
  const filterMap = new Map<string, {
    improvements: number[];
    validatedCount: number;
    appearanceCount: number;
  }>();

  for (const row of rows) {
    const recs = row.recommendations as RecommendationSnapshot[];
    for (const r of recs) {
      let entry = filterMap.get(r.candidateFilter);
      if (!entry) {
        entry = { improvements: [], validatedCount: 0, appearanceCount: 0 };
        filterMap.set(r.candidateFilter, entry);
      }
      entry.appearanceCount++;
      entry.improvements.push(r.expectedWinRateImprovement);
      if (r.validated) entry.validatedCount++;
    }
  }

  const filterStability: FilterStability[] = [...filterMap.entries()].map(([filter, e]) => {
    const persistenceRate = e.appearanceCount / totalRuns;
    const validationRate = e.appearanceCount ? e.validatedCount / e.appearanceCount : 0;
    const avgWinRateImprovement = mean(e.improvements);

    let status: FilterStability["status"] = "insufficient";
    if (totalRuns >= MIN_RUNS_FOR_STABILITY) {
      if (persistenceRate >= 0.5 && validationRate >= 0.5) status = "stable";
      else if (persistenceRate >= 0.3 && e.appearanceCount >= 2) status = "emerging";
      else if (persistenceRate < 0.2 && e.appearanceCount >= 1) status = "fading";
    }

    return {
      candidateFilter: filter,
      appearances: e.appearanceCount,
      totalRuns,
      persistenceRate,
      validationRate,
      avgWinRateImprovement,
      status,
    };
  }).sort((a, b) => b.persistenceRate - a.persistenceRate || b.avgWinRateImprovement - a.avgWinRateImprovement);

  const degradingVariables = variableStability.filter((v) => v.status === "degrading");
  const stableVariables = variableStability.filter((v) => v.status === "stable" || v.status === "strengthening");

  const note =
    totalRuns < MIN_RUNS_FOR_STABILITY
      ? `${totalRuns}/${MIN_RUNS_FOR_STABILITY} runs collected — stability labels activate after ${MIN_RUNS_FOR_STABILITY} daily snapshots.`
      : degradingVariables.length > 0
        ? `${degradingVariables.length} variable(s) showing degrading predictive power. Prefer stable predictors over brief spikes.`
        : stableVariables.length > 0
          ? `${stableVariables.length} variable(s) consistently rank among top predictors.`
          : "Insufficient consistent signal yet — keep collecting observations.";

  return {
    runCount: totalRuns,
    dateRange: { from: rows[0]!.runDate, to: rows[rows.length - 1]!.runDate },
    sampleTrend,
    variableStability,
    filterStability,
    degradingVariables,
    stableVariables,
    note,
  };
}

// ── Daily scheduler ──────────────────────────────────────────────────────────

let researchTimer: NodeJS.Timeout | null = null;
let lastResearchEtDate = "";
let researchInFlight = false;
let lastResearchError: string | null = null;
let lastResearchRunId: number | null = null;

export function getResearchSchedulerStatus() {
  return {
    scheduledEtHour: scheduledResearchEtHour(),
    lastRunDate: lastResearchEtDate || null,
    lastError: lastResearchError,
    lastRunId: lastResearchRunId,
  };
}

function scheduledResearchEtHour(): number {
  const h = Number(process.env.RESEARCH_ET_HOUR ?? 21);
  return Number.isFinite(h) && h >= 0 && h <= 23 ? h : 21;
}

export async function runDailyResearchNow(days = 90): Promise<{ runId: number; sampleSize: number }> {
  if (researchInFlight) throw new Error("A research run is already in progress");
  researchInFlight = true;
  try {
    const { report, runId } = await runAndSaveResearch(days);
    lastResearchEtDate = getEtClockParts(new Date()).ymd;
    lastResearchRunId = runId;
    lastResearchError = null;
    console.log(
      `RESEARCH_RUN saved id=${runId} date=${lastResearchEtDate} sample=${report.totalClosed} vars=${report.variables.filter((v) => v.sufficient).length} recs=${report.recommendations.length}`,
    );
    return { runId, sampleSize: report.totalClosed };
  } catch (e) {
    lastResearchError = String((e as Error)?.message ?? e);
    console.error("RESEARCH_RUN failed:", lastResearchError);
    throw e;
  } finally {
    researchInFlight = false;
  }
}

/** Polls every 5 minutes; runs once per ET day after RESEARCH_ET_HOUR (default 21:00). */
export function startDailyResearchScheduler(): void {
  if (process.env.DISABLE_DAILY_RESEARCH === "true") {
    console.log("Daily research run disabled (DISABLE_DAILY_RESEARCH=true)");
    return;
  }
  if (researchTimer) return;

  void (async () => {
    const et = getEtClockParts(new Date());
    try {
      const existing: any = await db.execute(
        sql`SELECT id FROM research_runs WHERE run_date = ${et.ymd} LIMIT 1`,
      );
      if ((existing.rows ?? existing).length > 0) lastResearchEtDate = et.ymd;
    } catch {
      // Table may not exist yet on first boot.
    }
  })();

  const tick = () => {
    const et = getEtClockParts(new Date());
    if (et.ymd === lastResearchEtDate) return;
    if (et.hour < scheduledResearchEtHour()) return;
    void runDailyResearchNow().catch(() => {});
  };

  researchTimer = setInterval(tick, 5 * 60 * 1000);
  researchTimer.unref?.();
  console.log(`Daily research run scheduled for ${scheduledResearchEtHour()}:00 ET`);
}
