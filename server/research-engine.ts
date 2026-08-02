/**
 * Research Engine (Phases 19–22).
 *
 * Automatically evaluates every captured pre-entry variable against closed trade outcomes.
 * Read-only: nothing here is read by the scanner, filters, ranking, or emit gates.
 *
 * Phase 19 — single-variable analysis (win rate, AUC, MI, buckets, CIs)
 * Phase 20 — interaction discovery (predefined + top-ranked pairs)
 * Phase 21 — filter recommendations (NOT activated — report only)
 * Phase 22 — cross-validation, walk-forward, out-of-sample validation
 */
import { eq, and, isNotNull, sql } from "drizzle-orm";
import { db } from "./db";
import { backtestPositions, optionTrades } from "@shared/schema";
import {
  RESEARCH_VARIABLES,
  RESEARCH_INTERACTION_PAIRS,
  variableById,
  type ResearchVariable,
} from "@shared/research-variables";
import {
  toNum,
  wilsonCI,
  mean,
  median,
  pearson,
  rankBiserial,
  aucMannWhitney,
  informationGain,
  mutualInformation,
  quartileBuckets,
  decileBuckets,
  bucketStats,
  profitFactor,
  maxDrawdown,
  fisherExact,
  cohensD,
  confidenceLabel,
  MIN_VARIABLE_SAMPLE,
  MIN_INTERACTION_SAMPLE,
  MIN_RECOMMENDATION_SAMPLE,
  MIN_VALIDATION_FOLD,
} from "./research-stats";

// ── Types ────────────────────────────────────────────────────────────────────

export type ClosedTrade = {
  alertId: number;
  positionId: number;
  symbol: string;
  optionType: string;
  tradeDate: string;
  pnlPct: number;
  exitReason: string | null;
  rankScore: number | null;
  rankLabel: string | null;
  strategy: string | null;
  isSpread: boolean;
  isBookSampled: boolean;
  timestampMs: number;
  /** All option_trades columns keyed by snake_case DB name. */
  fields: Record<string, unknown>;
};

export type VariableAnalysis = {
  variable: ResearchVariable;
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
  quartiles: ReturnType<typeof bucketStats>;
  deciles: ReturnType<typeof bucketStats>;
  /** Positive = higher values associate with wins; negative = higher values associate with losses. */
  direction: "positive" | "negative" | "neutral";
  predictivePower: number;
};

export type InteractionAnalysis = {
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
  confidence: "high" | "medium" | "low" | "insufficient";
  predictivePower: number;
};

export type ValidationResult = {
  method: "cross_validation" | "walk_forward" | "out_of_sample";
  folds: number;
  inSampleWinRate: number;
  outOfSampleWinRate: number;
  inSampleN: number;
  outOfSampleN: number;
  stable: boolean;
  note: string;
};

export type FilterRecommendation = {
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
  statisticalConfidence: "high" | "medium" | "low" | "insufficient";
  estimatedEffectSize: number | null;
  fisherP: number | null;
  validation: ValidationResult[];
  validated: boolean;
  activated: false;
};

export type ResearchReport = {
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
  variables: VariableAnalysis[];
  interactions: InteractionAnalysis[];
  weakeningVariables: VariableAnalysis[];
  recommendations: FilterRecommendation[];
};

// ── Data loading ─────────────────────────────────────────────────────────────

export async function loadClosedTrades(days = 90): Promise<ClosedTrade[]> {
  const d = Math.max(7, Math.min(365, Math.floor(days)));
  const cutoffSql = sql`(CURRENT_DATE AT TIME ZONE 'America/New_York' - (${d}::int - 1) * INTERVAL '1 day')::date`;

  const rows = await db
    .select({ bp: backtestPositions, ot: optionTrades })
    .from(backtestPositions)
    .innerJoin(optionTrades, eq(backtestPositions.alertId, optionTrades.id))
    .where(
      and(
        eq(backtestPositions.status, "CLOSED"),
        isNotNull(backtestPositions.pnlPct),
        eq(optionTrades.archived, false),
        sql`DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York')) >= ${cutoffSql}`,
      ),
    );

  const out: ClosedTrade[] = [];
  for (const { bp, ot } of rows) {
    const pnl = parseFloat(String(bp.pnlPct));
    if (!Number.isFinite(pnl)) continue;
    const ts = ot.timestamp ? new Date(ot.timestamp as Date) : new Date();
    const strategy = String(ot.strategy ?? "SINGLE");
    const isSpread = strategy !== "SINGLE" || ot.shortStrikePrice != null;

    // Flatten all option_trades columns into fields map.
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(ot)) {
      if (k === "bp") continue;
      const snake = k.replace(/([A-Z])/g, "_$1").toLowerCase().replace(/^_/, "");
      fields[snake] = v;
    }
    // Derived time features.
    const etFmt = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "numeric",
      weekday: "short",
      hour12: false,
    });
    const parts = etFmt.formatToParts(ts);
    const hour = parseInt(parts.find((p) => p.type === "hour")?.value ?? "10", 10);
    const weekday = parts.find((p) => p.type === "weekday")?.value ?? "Mon";
    fields._hour_et = hour;
    fields._weekday = weekday;

    out.push({
      alertId: Number(ot.id),
      positionId: Number(bp.id),
      symbol: String(ot.symbol ?? "").toUpperCase(),
      optionType: String(ot.optionType ?? "CALL"),
      tradeDate: String(bp.tradeDate ?? ""),
      pnlPct: pnl,
      exitReason: bp.exitReason ?? null,
      rankScore: ot.rankScore != null ? Number(ot.rankScore) : null,
      rankLabel: ot.rankLabel ?? null,
      strategy,
      isSpread,
      isBookSampled: Boolean(ot.scanBookDepthSampled),
      timestampMs: ts.getTime(),
      fields,
    });
  }
  return out.sort((a, b) => a.timestampMs - b.timestampMs);
}

function extractValues(trades: ClosedTrade[], v: ResearchVariable): { values: number[]; pnls: number[]; outcomes: boolean[]; eligible: number } {
  const eligibleTrades = trades.filter((t) => {
    if (v.scope === "spread") return t.isSpread;
    if (v.scope === "booked") return t.isBookSampled;
    return true;
  });
  const values: number[] = [];
  const pnls: number[] = [];
  const outcomes: boolean[] = [];

  for (const t of eligibleTrades) {
    const raw = t.fields[v.column];
    if (v.type === "categorical") {
      // Hash categorical to numeric for correlation/AUC (symbol excluded from numeric analysis).
      if (v.id === "symbol" || v.id === "weekday" || v.id === "rank_label" || v.id === "option_type") continue;
    }
    const n = toNum(raw);
    if (n == null) continue;
    values.push(n);
    pnls.push(t.pnlPct);
    outcomes.push(t.pnlPct > 0);
  }
  return { values, pnls, outcomes, eligible: eligibleTrades.length };
}

// ── Phase 19: single-variable analysis ───────────────────────────────────────

function analyzeVariable(trades: ClosedTrade[], v: ResearchVariable, baselineWinRate: number): VariableAnalysis {
  const { values, pnls, outcomes, eligible } = extractValues(trades, v);
  const populated = values.length;
  const sufficient = populated >= MIN_VARIABLE_SAMPLE;
  const wins = outcomes.filter(Boolean).length;
  const losses = populated - wins;

  const auc = sufficient ? aucMannWhitney(values, outcomes) : null;
  const corr = sufficient ? pearson(values, pnls) : null;
  const rb = sufficient ? rankBiserial(values, outcomes) : null;
  const cd = sufficient ? cohensD(values, outcomes) : null;
  const ig = sufficient ? informationGain(values, outcomes) : null;
  const mi = sufficient ? mutualInformation(values, outcomes) : null;

  // Fisher exact: top quartile vs rest for win rate difference.
  let fisherP: number | null = null;
  if (sufficient) {
    const buckets = quartileBuckets(values);
    if (buckets.length >= 2) {
      const top = buckets[buckets.length - 1]!;
      const rest = buckets.slice(0, -1).flat();
      const wTop = top.filter((i) => outcomes[i]).length;
      const lTop = top.length - wTop;
      const wRest = rest.filter((i) => outcomes[i]).length;
      const lRest = rest.length - wRest;
      if (top.length >= MIN_VALIDATION_FOLD && rest.length >= MIN_VALIDATION_FOLD) {
        fisherP = fisherExact(wTop, lTop, wRest, lRest);
      }
    }
  }

  const qBuckets = sufficient ? quartileBuckets(values) : [];
  const dBuckets = sufficient ? decileBuckets(values) : [];
  const quartiles = bucketStats(values, pnls, qBuckets, ["Q1 (low)", "Q2", "Q3", "Q4 (high)"]);
  const deciles = bucketStats(values, pnls, dBuckets);

  const direction: VariableAnalysis["direction"] =
    rb != null && rb > 0.1 ? "positive" : rb != null && rb < -0.1 ? "negative" : "neutral";

  // Composite predictive power score (0–100) for ranking.
  const aucScore = auc != null ? Math.abs(auc - 0.5) * 200 : 0;
  const miScore = mi != null ? mi * 100 : 0;
  const rbScore = rb != null ? Math.abs(rb) * 100 : 0;
  const fisherScore = fisherP != null && fisherP < 0.05 ? 20 : 0;
  const predictivePower = Math.min(100, Math.round(aucScore * 0.4 + miScore * 0.3 + rbScore * 0.2 + fisherScore));

  return {
    variable: v,
    eligible,
    populated,
    sufficient,
    wins,
    losses,
    baselineWinRate,
    avgReturn: populated ? mean(pnls) : 0,
    profitFactor: populated ? profitFactor(pnls) : null,
    maxDrawdown: populated ? maxDrawdown(pnls) : 0,
    auc,
    correlation: corr,
    rankBiserial: rb,
    cohensD: cd,
    informationGain: ig,
    mutualInformation: mi,
    fisherP,
    confidence: confidenceLabel(populated, fisherP),
    quartiles,
    deciles,
    direction,
    predictivePower,
  };
}

// ── Phase 20: interaction discovery ─────────────────────────────────────────

function analyzeInteraction(
  trades: ClosedTrade[],
  idA: string,
  idB: string,
  baselineWinRate: number,
): InteractionAnalysis | null {
  const vA = variableById(idA);
  const vB = variableById(idB);
  if (!vA || !vB) return null;

  const a = extractValues(trades, vA);
  const b = extractValues(trades, vB);
  if (a.values.length < MIN_INTERACTION_SAMPLE || b.values.length < MIN_INTERACTION_SAMPLE) {
    return {
      varA: idA, varB: idB, labelA: vA.label, labelB: vB.label,
      eligible: Math.min(a.eligible, b.eligible), sufficient: false,
      combinedWinRate: 0, baselineWinRate, lift: 0,
      sampleInRule: 0, sampleOutRule: 0,
      ruleDescription: `${vA.label} + ${vB.label}`,
      auc: null, fisherP: null, confidence: "insufficient", predictivePower: 0,
    };
  }

  // Align on same trade indices by rebuilding from trades.
  const eligible = trades.filter((t) => {
    const scopeOk =
      (vA.scope === "all" || (vA.scope === "spread" && t.isSpread) || (vA.scope === "booked" && t.isBookSampled)) &&
      (vB.scope === "all" || (vB.scope === "spread" && t.isSpread) || (vB.scope === "booked" && t.isBookSampled));
    if (!scopeOk) return false;
    return toNum(t.fields[vA.column]) != null && toNum(t.fields[vB.column]) != null;
  });
  if (eligible.length < MIN_INTERACTION_SAMPLE) return null;

  const valsA = eligible.map((t) => toNum(t.fields[vA.column])!);
  const valsB = eligible.map((t) => toNum(t.fields[vB.column])!);
  const pnls = eligible.map((t) => t.pnlPct);
  const outcomes = pnls.map((p) => p > 0);

  // Rule: both variables in their top quartile.
  const sortedA = [...valsA].sort((x, y) => x - y);
  const sortedB = [...valsB].sort((x, y) => x - y);
  const q75A = sortedA[Math.floor(sortedA.length * 0.75)] ?? sortedA[sortedA.length - 1]!;
  const q75B = sortedB[Math.floor(sortedB.length * 0.75)] ?? sortedB[sortedB.length - 1]!;

  const inRule: boolean[] = valsA.map((va, i) => va >= q75A && valsB[i]! >= q75B);
  const inPnls = pnls.filter((_, i) => inRule[i]);
  const outPnls = pnls.filter((_, i) => !inRule[i]);
  const inWins = inPnls.filter((p) => p > 0).length;
  const outWins = outPnls.filter((p) => p > 0).length;

  const combinedWinRate = inPnls.length ? inWins / inPnls.length : 0;
  const lift = combinedWinRate - baselineWinRate;

  const fisherP =
    inPnls.length >= MIN_VALIDATION_FOLD && outPnls.length >= MIN_VALIDATION_FOLD
      ? fisherExact(inWins, inPnls.length - inWins, outWins, outPnls.length - outWins)
      : null;

  // Combined score = product of normalized ranks.
  const combinedScore = valsA.map((va, i) => (va / (sortedA[sortedA.length - 1] || 1)) * (valsB[i]! / (sortedB[sortedB.length - 1] || 1)));
  const auc = aucMannWhitney(combinedScore, outcomes);

  const predictivePower = Math.min(100, Math.round(
    (auc != null ? Math.abs(auc - 0.5) * 200 : 0) * 0.5 +
    Math.abs(lift) * 200 * 0.3 +
    (fisherP != null && fisherP < 0.05 ? 20 : 0),
  ));

  return {
    varA: idA, varB: idB, labelA: vA.label, labelB: vB.label,
    eligible: eligible.length,
    sufficient: eligible.length >= MIN_INTERACTION_SAMPLE,
    combinedWinRate,
    baselineWinRate,
    lift,
    sampleInRule: inPnls.length,
    sampleOutRule: outPnls.length,
    ruleDescription: `${vA.label} ≥ Q3 AND ${vB.label} ≥ Q3`,
    auc,
    fisherP,
    confidence: confidenceLabel(eligible.length, fisherP),
    predictivePower,
  };
}

// ── Phase 22: validation ──────────────────────────────────────────────────────

function validateRule(
  trades: ClosedTrade[],
  predicate: (t: ClosedTrade) => boolean,
  baselineWinRate: number,
): ValidationResult[] {
  const results: ValidationResult[] = [];
  if (trades.length < MIN_RECOMMENDATION_SAMPLE) return results;

  // Group by trade_date for day-block splits (prevents same-day leakage).
  const byDate = new Map<string, ClosedTrade[]>();
  for (const t of trades) {
    const d = t.tradeDate || "unknown";
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d)!.push(t);
  }
  const dates = [...byDate.keys()].sort();

  // ── Out-of-sample: last 30% of days held out ──
  const oosCut = Math.max(1, Math.floor(dates.length * 0.7));
  const isDates = dates.slice(0, oosCut);
  const oosDates = dates.slice(oosCut);
  const isTrades = isDates.flatMap((d) => byDate.get(d) ?? []);
  const oosTrades = oosDates.flatMap((d) => byDate.get(d) ?? []);

  if (isTrades.length >= MIN_VALIDATION_FOLD && oosTrades.length >= MIN_VALIDATION_FOLD) {
    const isIn = isTrades.filter(predicate);
    const oosIn = oosTrades.filter(predicate);
    const isWr = isIn.length ? isIn.filter((t) => t.pnlPct > 0).length / isIn.length : 0;
    const oosWr = oosIn.length ? oosIn.filter((t) => t.pnlPct > 0).length / oosIn.length : 0;
    results.push({
      method: "out_of_sample",
      folds: 1,
      inSampleWinRate: isWr,
      outOfSampleWinRate: oosWr,
      inSampleN: isIn.length,
      outOfSampleN: oosIn.length,
      stable: oosWr >= baselineWinRate && oosIn.length >= MIN_VALIDATION_FOLD,
      note: `Hold-out: ${oosDates.length} days (${oosTrades.length} trades)`,
    });
  }

  // ── Walk-forward: expanding window, predict next day ──
  if (dates.length >= 5) {
    let wfStable = 0;
    let wfTotal = 0;
    let wfIsWr = 0;
    let wfOosWr = 0;
    let wfIsN = 0;
    let wfOosN = 0;
    for (let i = 2; i < dates.length - 1; i++) {
      const trainDates = dates.slice(0, i);
      const testDate = dates[i]!;
      const train = trainDates.flatMap((d) => byDate.get(d) ?? []);
      const test = byDate.get(testDate) ?? [];
      if (test.length < 1) continue;
      const trainIn = train.filter(predicate);
      const testIn = test.filter(predicate);
      if (trainIn.length < 2) continue;
      wfIsWr += trainIn.filter((t) => t.pnlPct > 0).length / trainIn.length;
      wfOosWr += testIn.length ? testIn.filter((t) => t.pnlPct > 0).length / testIn.length : baselineWinRate;
      wfIsN += trainIn.length;
      wfOosN += testIn.length;
      wfTotal++;
      if (testIn.length >= 1 && testIn.filter((t) => t.pnlPct > 0).length / testIn.length >= baselineWinRate) wfStable++;
    }
    if (wfTotal >= 2) {
      results.push({
        method: "walk_forward",
        folds: wfTotal,
        inSampleWinRate: wfTotal ? wfIsWr / wfTotal : 0,
        outOfSampleWinRate: wfTotal ? wfOosWr / wfTotal : 0,
        inSampleN: wfIsN,
        outOfSampleN: wfOosN,
        stable: wfStable / wfTotal >= 0.5,
        note: `${wfTotal} walk-forward steps`,
      });
    }
  }

  // ── Day-block k-fold cross-validation (k=3) ──
  const k = 3;
  if (dates.length >= k * 2) {
    const foldSize = Math.ceil(dates.length / k);
    let cvIsWr = 0;
    let cvOosWr = 0;
    let cvFolds = 0;
    for (let f = 0; f < k; f++) {
      const testDates = dates.slice(f * foldSize, (f + 1) * foldSize);
      const trainDates = [...dates.slice(0, f * foldSize), ...dates.slice((f + 1) * foldSize)];
      const train = trainDates.flatMap((d) => byDate.get(d) ?? []);
      const test = testDates.flatMap((d) => byDate.get(d) ?? []);
      if (train.length < MIN_VALIDATION_FOLD || test.length < MIN_VALIDATION_FOLD) continue;
      const trainIn = train.filter(predicate);
      const testIn = test.filter(predicate);
      if (trainIn.length < 2 || testIn.length < 1) continue;
      cvIsWr += trainIn.filter((t) => t.pnlPct > 0).length / trainIn.length;
      cvOosWr += testIn.filter((t) => t.pnlPct > 0).length / testIn.length;
      cvFolds++;
    }
    if (cvFolds >= 2) {
      results.push({
        method: "cross_validation",
        folds: cvFolds,
        inSampleWinRate: cvIsWr / cvFolds,
        outOfSampleWinRate: cvOosWr / cvFolds,
        inSampleN: trades.length,
        outOfSampleN: Math.floor(trades.length / k),
        stable: cvOosWr / cvFolds >= baselineWinRate * 0.95,
        note: `${cvFolds}-fold day-block CV`,
      });
    }
  }

  return results;
}

// ── Phase 21: filter recommendations ────────────────────────────────────────

function buildRecommendations(
  trades: ClosedTrade[],
  variables: VariableAnalysis[],
  interactions: InteractionAnalysis[],
  baselineWinRate: number,
): FilterRecommendation[] {
  if (trades.length < MIN_RECOMMENDATION_SAMPLE) return [];

  const recs: FilterRecommendation[] = [];
  let recId = 0;

  // From top single variables: recommend keeping trades in the best quartile.
  const topVars = variables
    .filter((v) => v.sufficient && v.confidence !== "insufficient" && v.quartiles.length >= 2)
    .sort((a, b) => b.predictivePower - a.predictivePower)
    .slice(0, 8);

  for (const va of topVars) {
    const v = va.variable;
    const bestQ = [...va.quartiles].sort((a, b) => b.winRate - a.winRate)[0];
    const worstQ = [...va.quartiles].sort((a, b) => a.winRate - b.winRate)[0];
    if (!bestQ || !worstQ || bestQ.winRate <= baselineWinRate + 0.05) continue;

    const threshold = bestQ.lo ?? 0;
    const direction = va.direction === "positive" ? ">=" : "<=";
    const predicate = (t: ClosedTrade) => {
      const n = toNum(t.fields[v.column]);
      if (n == null) return false;
      return va.direction === "positive" ? n >= threshold : n <= (worstQ.hi ?? threshold);
    };

    const kept = trades.filter(predicate);
    const removed = trades.filter((t) => !predicate(t));
    if (kept.length < MIN_VALIDATION_FOLD || removed.length < MIN_VALIDATION_FOLD) continue;

    const keptWins = kept.filter((t) => t.pnlPct > 0).length;
    const filteredWinRate = keptWins / kept.length;
    const improvement = filteredWinRate - baselineWinRate;
    if (improvement < 0.03) continue;

    const winnersRemoved = removed.filter((t) => t.pnlPct > 0).length;
    const losersRemoved = removed.filter((t) => t.pnlPct <= 0).length;

    const wKept = keptWins;
    const lKept = kept.length - wKept;
    const wRem = winnersRemoved;
    const lRem = losersRemoved;
    const fisherP = fisherExact(wKept, lKept, wRem, lRem);

    const validation = validateRule(trades, predicate, baselineWinRate);
    const validated = validation.length > 0 && validation.every((v) => v.stable || v.outOfSampleWinRate >= baselineWinRate);

    recs.push({
      id: `rec_${++recId}`,
      candidateFilter: `${v.label} ${direction} ${threshold.toFixed(4)}`,
      description: `Keep trades where ${v.label} is in the best quartile (${bestQ.label}: WR ${(bestQ.winRate * 100).toFixed(1)}%)`,
      supportingSampleSize: va.populated,
      baselineWinRate,
      filteredWinRate,
      expectedWinRateImprovement: improvement,
      tradesRemoved: removed.length,
      tradesRemovedPct: removed.length / trades.length,
      winnersRemoved,
      losersRemoved,
      statisticalConfidence: confidenceLabel(va.populated, fisherP),
      estimatedEffectSize: va.cohensD,
      fisherP,
      validation,
      validated,
      activated: false,
    });
  }

  // From top interactions.
  const topInteractions = interactions
    .filter((i) => i.sufficient && i.lift > 0.05)
    .sort((a, b) => b.predictivePower - a.predictivePower)
    .slice(0, 5);

  for (const ix of topInteractions) {
    const vA = variableById(ix.varA)!;
    const vB = variableById(ix.varB)!;
    const valsA = trades.map((t) => toNum(t.fields[vA.column])).filter((n): n is number => n != null);
    const valsB = trades.map((t) => toNum(t.fields[vB.column])).filter((n): n is number => n != null);
    if (valsA.length < MIN_INTERACTION_SAMPLE) continue;
    const sortedA = [...valsA].sort((a, b) => a - b);
    const sortedB = [...valsB].sort((a, b) => a - b);
    const q75A = sortedA[Math.floor(sortedA.length * 0.75)]!;
    const q75B = sortedB[Math.floor(sortedB.length * 0.75)]!;

    const predicate = (t: ClosedTrade) => {
      const a = toNum(t.fields[vA.column]);
      const b = toNum(t.fields[vB.column]);
      return a != null && b != null && a >= q75A && b >= q75B;
    };

    const kept = trades.filter(predicate);
    if (kept.length < MIN_VALIDATION_FOLD) continue;
    const validation = validateRule(trades, predicate, baselineWinRate);
    const validated = validation.length > 0 && validation.every((v) => v.stable || v.outOfSampleWinRate >= baselineWinRate);

    recs.push({
      id: `rec_${++recId}`,
      candidateFilter: ix.ruleDescription,
      description: `Interaction: ${ix.labelA} + ${ix.labelB} (lift ${(ix.lift * 100).toFixed(1)}pp)`,
      supportingSampleSize: ix.eligible,
      baselineWinRate,
      filteredWinRate: ix.combinedWinRate,
      expectedWinRateImprovement: ix.lift,
      tradesRemoved: trades.length - ix.sampleInRule,
      tradesRemovedPct: (trades.length - ix.sampleInRule) / trades.length,
      winnersRemoved: trades.filter((t) => !predicate(t) && t.pnlPct > 0).length,
      losersRemoved: trades.filter((t) => !predicate(t) && t.pnlPct <= 0).length,
      statisticalConfidence: ix.confidence,
      estimatedEffectSize: ix.auc != null ? (ix.auc - 0.5) * 2 : null,
      fisherP: ix.fisherP,
      validation,
      validated,
      activated: false,
    });
  }

  return recs
    .sort((a, b) => {
      const scoreA = a.expectedWinRateImprovement * (a.validated ? 2 : 1);
      const scoreB = b.expectedWinRateImprovement * (b.validated ? 2 : 1);
      return scoreB - scoreA;
    })
    .slice(0, 15);
}

// ── Main entry point ──────────────────────────────────────────────────────────

export async function runResearchEngine(days = 90): Promise<ResearchReport> {
  const trades = await loadClosedTrades(days);
  const pnls = trades.map((t) => t.pnlPct);
  const wins = trades.filter((t) => t.pnlPct > 0).length;
  const losses = trades.length - wins;
  const baselineWinRate = trades.length ? wins / trades.length : 0;
  const baselineAvgReturn = trades.length ? mean(pnls) : 0;
  const baselinePf = trades.length ? profitFactor(pnls) : null;

  const MIN_RECOMMENDED = 200;
  const readyForAnalysis = trades.length >= MIN_VARIABLE_SAMPLE;
  const readyForRecommendations = trades.length >= MIN_RECOMMENDATION_SAMPLE;

  // Phase 19: analyze every variable.
  const variables = RESEARCH_VARIABLES
    .map((v) => analyzeVariable(trades, v, baselineWinRate))
    .sort((a, b) => b.predictivePower - a.predictivePower);

  // Variables losing predictive power: high populated count but AUC near 0.5 and low MI.
  const weakeningVariables = variables
    .filter((v) => v.sufficient && v.predictivePower < 15 && (v.auc == null || Math.abs(v.auc - 0.5) < 0.05))
    .slice(0, 10);

  // Phase 20: interaction discovery.
  const interactions = RESEARCH_INTERACTION_PAIRS
    .map(([a, b]) => analyzeInteraction(trades, a, b, baselineWinRate))
    .filter((x): x is InteractionAnalysis => x != null)
    .sort((a, b) => b.predictivePower - a.predictivePower);

  // Phase 21 + 22: recommendations with validation.
  const recommendations = buildRecommendations(trades, variables, interactions, baselineWinRate);

  return {
    generatedAt: new Date().toISOString(),
    windowDays: days,
    totalClosed: trades.length,
    totalWins: wins,
    totalLosses: losses,
    baselineWinRate,
    baselineAvgReturn,
    baselineProfitFactor: baselinePf,
    dataReadiness: {
      minRecommended: MIN_RECOMMENDED,
      currentSample: trades.length,
      readyForAnalysis,
      readyForRecommendations,
      note: trades.length === 0
        ? "No closed trades yet. Run the scanner during market hours to begin collecting data."
        : trades.length < MIN_RECOMMENDED
          ? `Collecting data (${trades.length}/${MIN_RECOMMENDED} recommended). Analysis runs now but confidence will be low until sample grows.`
          : "Sample size sufficient for reliable analysis.",
    },
    variables,
    interactions,
    weakeningVariables,
    recommendations,
  };
}
