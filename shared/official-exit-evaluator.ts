/**
 * Official profit exit rules (live monitor, intraday replay, daily backtest).
 * All P/L inputs are whole-number percents (e.g. +25 means +25%), matching repricing output.
 */
import type { ResolvedPositionExitConfig } from "./position-exit-config";

export type OfficialExitMutableState = {
  peakPnlPct: number;
  firstHitTargetAtMs: number | null;
};

export type OfficialExitDecision =
  | { kind: "hold" }
  | { kind: "exit_runner_trail" }
  | { kind: "exit_fade_below_target" };

export function officialExitStateFromDbRow(
  row: { peakPnlPct?: unknown; firstHitTargetAt?: unknown },
  tickPnlPct: number,
): OfficialExitMutableState {
  const rawPeak = parseFloat(String(row.peakPnlPct ?? ""));
  let peakPnlPct = Number.isFinite(rawPeak) ? rawPeak : tickPnlPct;
  peakPnlPct = Math.max(peakPnlPct, tickPnlPct);

  let firstHitTargetAtMs: number | null = null;
  const rawHit = row.firstHitTargetAt;
  if (rawHit != null && rawHit !== "") {
    const ms = new Date(rawHit as Date).getTime();
    if (Number.isFinite(ms)) firstHitTargetAtMs = ms;
  }
  return { peakPnlPct, firstHitTargetAtMs };
}

/** Profit management only — caller must evaluate stop-loss first (intrabar worst vs current mark). */
export function applyOfficialExitEvaluation(
  cfg: ResolvedPositionExitConfig,
  state: OfficialExitMutableState,
  input: { nowMs: number; pnlPct: number; peakSamplePct?: number },
  EPS = 1e-9,
): { decision: OfficialExitDecision; state: OfficialExitMutableState } {
  const { nowMs, pnlPct } = input;
  const peakMerged = Math.max(state.peakPnlPct, input.peakSamplePct ?? pnlPct);

  let firstHitTargetAtMs = state.firstHitTargetAtMs;
  if (peakMerged + EPS >= cfg.profitTargetPct && firstHitTargetAtMs == null) {
    firstHitTargetAtMs = nowMs;
  }

  const nextState: OfficialExitMutableState = {
    peakPnlPct: peakMerged,
    firstHitTargetAtMs,
  };

  if (!cfg.trailingDisabled && peakMerged + EPS >= cfg.runnerActivatePct) {
    if (pnlPct <= peakMerged - cfg.trailDrawdownPct + EPS) {
      return { decision: { kind: "exit_runner_trail" }, state: nextState };
    }
    return { decision: { kind: "hold" }, state: nextState };
  }

  if (
    firstHitTargetAtMs != null &&
    nowMs >= firstHitTargetAtMs + cfg.graceMsAfterTargetHit &&
    peakMerged + EPS < cfg.runnerActivatePct
  ) {
    if (pnlPct + EPS < cfg.profitTargetPct) {
      return { decision: { kind: "exit_fade_below_target" }, state: nextState };
    }
  }

  return { decision: { kind: "hold" }, state: nextState };
}

export type OfficialExitDisplay = {
  headline: string;
  runnerArmed: boolean;
  graceActive: boolean;
  peakProfitPct: number;
  exitThresholdNote: string;
  graceEndsAtMs: number | null;
};

export function computeOfficialExitDisplay(
  cfg: ResolvedPositionExitConfig,
  state: OfficialExitMutableState,
  input: { nowMs: number; pnlPct: number; peakSamplePct?: number },
  EPS = 1e-9,
): OfficialExitDisplay {
  const peakProfitPct = Math.max(state.peakPnlPct, input.peakSamplePct ?? input.pnlPct);
  const runnerArmed = !cfg.trailingDisabled && peakProfitPct + EPS >= cfg.runnerActivatePct;

  const graceEndsAtMs =
    state.firstHitTargetAtMs != null ? state.firstHitTargetAtMs + cfg.graceMsAfterTargetHit : null;
  const graceActive =
    !runnerArmed &&
    state.firstHitTargetAtMs != null &&
    graceEndsAtMs != null &&
    input.nowMs < graceEndsAtMs &&
    peakProfitPct + EPS >= cfg.profitTargetPct;

  let headline: string;
  if (runnerArmed) headline = `Runner armed (+${cfg.runnerActivatePct}%)`;
  else if (graceActive) headline = `Target hit (+${cfg.profitTargetPct}%) — grace active`;
  else if (peakProfitPct + EPS >= cfg.profitTargetPct) headline = `Post-grace (below +${cfg.runnerActivatePct}% runner)`;
  else headline = `Below +${cfg.profitTargetPct}% target`;

  let exitThresholdNote: string;
  if (runnerArmed) {
    const thr = peakProfitPct - cfg.trailDrawdownPct;
    exitThresholdNote = `Exit if P/L ≤ ${thr.toFixed(1)}% (peak ${peakProfitPct.toFixed(1)}% − ${cfg.trailDrawdownPct}pp)`;
  } else if (state.firstHitTargetAtMs != null) {
    exitThresholdNote = `If peak stays under +${cfg.runnerActivatePct}%: exit when P/L drops below +${cfg.profitTargetPct}% after grace`;
  } else {
    exitThresholdNote = `No profit exit until +${cfg.profitTargetPct}% touched (stop loss still applies)`;
  }

  return {
    headline,
    runnerArmed,
    graceActive,
    peakProfitPct,
    exitThresholdNote,
    graceEndsAtMs: graceActive ? graceEndsAtMs : null,
  };
}
