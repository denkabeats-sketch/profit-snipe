/**
 * Pure statistical helpers for the research engine.
 *
 * No database access, no trading logic — only math on arrays of numbers.
 */

/** Minimum closed trades before a variable analysis is reported at all. */
export const MIN_VARIABLE_SAMPLE = 20;
/** Minimum trades inside a single bucket before its stats are shown. */
export const MIN_BUCKET_SAMPLE = 5;
/** Minimum eligible trades before an interaction is evaluated. */
export const MIN_INTERACTION_SAMPLE = 30;
/** Minimum trades per validation fold. */
export const MIN_VALIDATION_FOLD = 8;
/** Minimum total trades before filter recommendations are emitted. */
export const MIN_RECOMMENDATION_SAMPLE = 40;

export function toNum(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function isWin(pnlPct: number): boolean {
  return pnlPct > 0;
}

export function isLoss(pnlPct: number): boolean {
  return pnlPct < 0;
}

/** Wilson score interval for binomial proportion (95% default). */
export function wilsonCI(wins: number, n: number, z = 1.96): { low: number; high: number } {
  if (n <= 0) return { low: 0, high: 0 };
  const p = wins / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  return { low: Math.max(0, center - margin), high: Math.min(1, center + margin) };
}

export function mean(xs: number[]): number {
  if (xs.length === 0) return 0;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function stdDev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

/** Pearson correlation between x and y (requires equal length, n >= 3). */
export function pearson(x: number[], y: number[]): number | null {
  if (x.length !== y.length || x.length < 3) return null;
  const mx = mean(x);
  const my = mean(y);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < x.length; i++) {
    const a = x[i]! - mx;
    const b = y[i]! - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  const den = Math.sqrt(dx * dy);
  return den > 0 ? num / den : null;
}

/** Rank-biserial correlation (non-parametric effect size for win/loss separation). */
export function rankBiserial(values: number[], outcomes: boolean[]): number | null {
  if (values.length !== outcomes.length || values.length < MIN_BUCKET_SAMPLE) return null;
  const pairs = values.map((v, i) => ({ v, win: outcomes[i]! })).sort((a, b) => a.v - b.v);
  let r = 0;
  for (let i = 0; i < pairs.length; i++) {
    for (let j = i + 1; j < pairs.length; j++) {
      if (pairs[i]!.win === pairs[j]!.win) continue;
      r += pairs[i]!.win && !pairs[j]!.win ? 1 : -1;
    }
  }
  const n0 = pairs.filter((p) => !p.win).length;
  const n1 = pairs.filter((p) => p.win).length;
  return n0 > 0 && n1 > 0 ? r / (n0 * n1) : null;
}

/** Mann-Whitney U statistic → AUC (probability a random winner scores higher). */
export function aucMannWhitney(values: number[], outcomes: boolean[]): number | null {
  if (values.length !== outcomes.length || values.length < MIN_BUCKET_SAMPLE) return null;
  const wins = values.filter((_, i) => outcomes[i]);
  const losses = values.filter((_, i) => !outcomes[i]);
  if (wins.length < 2 || losses.length < 2) return null;
  let u = 0;
  for (const w of wins) {
    for (const l of losses) {
      if (w > l) u += 1;
      else if (w === l) u += 0.5;
    }
  }
  return u / (wins.length * losses.length);
}

/** Shannon entropy of a discrete distribution. */
function entropy(counts: number[]): number {
  const n = counts.reduce((a, b) => a + b, 0);
  if (n <= 0) return 0;
  let h = 0;
  for (const c of counts) {
    if (c <= 0) continue;
    const p = c / n;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * Information gain of splitting `values` into quartile buckets for predicting win/loss.
 * Returns bits of entropy reduction; null when sample too small.
 */
export function informationGain(values: number[], outcomes: boolean[]): number | null {
  if (values.length !== outcomes.length || values.length < MIN_VARIABLE_SAMPLE) return null;
  const buckets = quartileBuckets(values);
  if (buckets.length < 2) return null;

  const parentWins = outcomes.filter(Boolean).length;
  const parentLosses = outcomes.length - parentWins;
  const parentH = entropy([parentWins, parentLosses]);

  let childH = 0;
  let total = 0;
  for (const idxs of buckets) {
    if (idxs.length === 0) continue;
    const w = idxs.filter((i) => outcomes[i]).length;
    const l = idxs.length - w;
    childH += (idxs.length / outcomes.length) * entropy([w, l]);
    total += idxs.length;
  }
  if (total < outcomes.length * 0.8) return null; // too many nulls in buckets
  return parentH - childH;
}

/** Normalized mutual information between discretized values and win/loss. */
export function mutualInformation(values: number[], outcomes: boolean[]): number | null {
  if (values.length !== outcomes.length || values.length < MIN_VARIABLE_SAMPLE) return null;
  const buckets = quartileBuckets(values);
  if (buckets.length < 2) return null;

  const n = outcomes.length;
  const pY = [outcomes.filter(Boolean).length / n, (n - outcomes.filter(Boolean).length) / n];

  let mi = 0;
  for (const idxs of buckets) {
    if (idxs.length === 0) continue;
    const px = idxs.length / n;
    const w = idxs.filter((i) => outcomes[i]).length;
    const l = idxs.length - w;
    if (w > 0) {
      const pxy = w / n;
      mi += pxy * Math.log2(pxy / (px * pY[1]!));
    }
    if (l > 0) {
      const pxy = l / n;
      mi += pxy * Math.log2(pxy / (px * pY[0]!));
    }
  }
  const hY = entropy([outcomes.filter(Boolean).length, n - outcomes.filter(Boolean).length]);
  return hY > 0 ? mi / hY : null;
}

/** Assign each index to a quartile bucket; returns array of index arrays. */
export function quartileBuckets(values: number[]): number[][] {
  const indexed = values.map((v, i) => ({ v, i })).filter((x) => Number.isFinite(x.v));
  if (indexed.length < 4) return [indexed.map((x) => x.i)];
  indexed.sort((a, b) => a.v - b.v);
  const n = indexed.length;
  const cuts = [0, Math.floor(n * 0.25), Math.floor(n * 0.5), Math.floor(n * 0.75), n];
  const out: number[][] = [];
  for (let q = 0; q < 4; q++) {
    out.push(indexed.slice(cuts[q], cuts[q + 1]).map((x) => x.i));
  }
  return out.filter((b) => b.length > 0);
}

/** Decile buckets (10 groups). */
export function decileBuckets(values: number[]): number[][] {
  const indexed = values.map((v, i) => ({ v, i })).filter((x) => Number.isFinite(x.v));
  if (indexed.length < 10) return quartileBuckets(values);
  indexed.sort((a, b) => a.v - b.v);
  const n = indexed.length;
  const out: number[][] = [];
  for (let d = 0; d < 10; d++) {
    const start = Math.floor((d * n) / 10);
    const end = Math.floor(((d + 1) * n) / 10);
    const bucket = indexed.slice(start, end).map((x) => x.i);
    if (bucket.length > 0) out.push(bucket);
  }
  return out;
}

export function profitFactor(pnls: number[]): number | null {
  const gains = pnls.filter((p) => p > 0).reduce((a, b) => a + b, 0);
  const losses = Math.abs(pnls.filter((p) => p < 0).reduce((a, b) => a + b, 0));
  if (losses === 0) return gains > 0 ? Infinity : null;
  return gains / losses;
}

/** Max peak-to-trough drawdown on cumulative P&L series (percent). */
export function maxDrawdown(pnls: number[]): number {
  if (pnls.length === 0) return 0;
  let peak = 0;
  let cum = 0;
  let maxDd = 0;
  for (const p of pnls) {
    cum += p;
    if (cum > peak) peak = cum;
    const dd = peak - cum;
    if (dd > maxDd) maxDd = dd;
  }
  return maxDd;
}

/** Two-sided Fisher exact test p-value (via hypergeometric for 2x2). */
export function fisherExact(a: number, b: number, c: number, d: number): number {
  const n = a + b + c + d;
  if (n === 0) return 1;
  const logFact = (k: number) => {
    let s = 0;
    for (let i = 2; i <= k; i++) s += Math.log(i);
    return s;
  };
  const logHyper = (w1: number, l1: number, w2: number, l2: number) => {
    const row1 = w1 + l1;
    const row2 = w2 + l2;
    const col1 = w1 + w2;
    const t = row1 + row2;
    return (
      logFact(row1) + logFact(row2) + logFact(col1) + logFact(t - col1) -
      (logFact(w1) + logFact(l1) + logFact(w2) + logFact(l2) + logFact(t))
    );
  };
  const observed = logHyper(a, b, c, d);
  let p = 0;
  const row1 = a + b;
  const row2 = c + d;
  const col1 = a + c;
  for (let w1 = 0; w1 <= row1; w1++) {
    const l1 = row1 - w1;
    const w2 = col1 - w1;
    const l2 = row2 - w2;
    if (w2 < 0 || l2 < 0) continue;
    const lp = logHyper(w1, l1, w2, l2);
    if (lp <= observed + 1e-10) p += Math.exp(lp - observed);
  }
  return Math.min(1, p);
}

export type BucketStats = {
  label: string;
  lo: number | null;
  hi: number | null;
  n: number;
  wins: number;
  winRate: number;
  winRateCi: { low: number; high: number };
  avgReturn: number;
  medianReturn: number;
  profitFactor: number | null;
  maxDrawdown: number;
};

export function bucketStats(
  values: number[],
  pnls: number[],
  bucketIdxs: number[][],
  labels?: string[],
): BucketStats[] {
  return bucketIdxs.map((idxs, qi) => {
    const bPnls = idxs.map((i) => pnls[i]!);
    const bVals = idxs.map((i) => values[i]!);
    const wins = bPnls.filter((p) => p > 0).length;
    const n = bPnls.length;
    const ci = wilsonCI(wins, n);
    return {
      label: labels?.[qi] ?? `Q${qi + 1}`,
      lo: bVals.length ? Math.min(...bVals) : null,
      hi: bVals.length ? Math.max(...bVals) : null,
      n,
      wins,
      winRate: n ? wins / n : 0,
      winRateCi: ci,
      avgReturn: mean(bPnls),
      medianReturn: median(bPnls),
      profitFactor: profitFactor(bPnls),
      maxDrawdown: maxDrawdown(bPnls),
    };
  }).filter((b) => b.n >= MIN_BUCKET_SAMPLE);
}

/** Cohen's d between winner and loser value distributions. */
export function cohensD(values: number[], outcomes: boolean[]): number | null {
  const winVals = values.filter((_, i) => outcomes[i]);
  const lossVals = values.filter((_, i) => !outcomes[i]);
  if (winVals.length < 2 || lossVals.length < 2) return null;
  const m1 = mean(winVals);
  const m0 = mean(lossVals);
  const s1 = stdDev(winVals);
  const s0 = stdDev(lossVals);
  const pooled = Math.sqrt(((winVals.length - 1) * s1 ** 2 + (lossVals.length - 1) * s0 ** 2) /
    (winVals.length + lossVals.length - 2));
  return pooled > 0 ? (m1 - m0) / pooled : null;
}

/** Confidence label from sample size and p-value. */
export function confidenceLabel(n: number, pValue: number | null): "high" | "medium" | "low" | "insufficient" {
  if (n < MIN_VARIABLE_SAMPLE) return "insufficient";
  if (pValue != null && pValue < 0.01 && n >= 50) return "high";
  if (pValue != null && pValue < 0.05 && n >= MIN_VARIABLE_SAMPLE) return "medium";
  if (n >= MIN_VARIABLE_SAMPLE) return "low";
  return "insufficient";
}
