/**
 * Regression checks for official exit engine (spec scenarios A/B/C).
 * Run: npm run verify:official-exit
 */
import assert from "node:assert/strict";
import type { ResolvedPositionExitConfig } from "../shared/position-exit-config";
import { applyOfficialExitEvaluation, type OfficialExitMutableState } from "../shared/official-exit-evaluator";

const cfg: ResolvedPositionExitConfig = {
  stopLossPct: -50,
  profitTargetPct: 20,
  graceMsAfterTargetHit: 1_000,
  runnerActivatePct: 25,
  trailDrawdownPct: 5,
  maxHoldDays: 13,
  trailingDisabled: false,
};

function step(
  state: OfficialExitMutableState,
  nowMs: number,
  pnlPct: number,
  peakSamplePct?: number,
) {
  return applyOfficialExitEvaluation(cfg, state, { nowMs, pnlPct, peakSamplePct });
}

// A: +20.5 -> +24 -> +19.9 after grace → fade exit (never runner)
{
  let s: OfficialExitMutableState = { peakPnlPct: 0, firstHitTargetAtMs: null };
  let r = step(s, 0, 20.5, 20.5);
  s = r.state;
  assert.equal(r.decision.kind, "hold");
  r = step(s, 100, 24, 24);
  s = r.state;
  assert.equal(r.decision.kind, "hold");
  r = step(s, 2_000, 19.9, 24);
  assert.equal(r.decision.kind, "exit_fade_below_target");
}

// B: +20 -> +26 -> +31 -> +26 → runner trail at peak 31 − 5 = 26
{
  let s: OfficialExitMutableState = { peakPnlPct: 0, firstHitTargetAtMs: null };
  let r = step(s, 0, 20, 20);
  s = r.state;
  assert.equal(r.decision.kind, "hold");
  r = step(s, 2_000, 26, 26);
  s = r.state;
  assert.equal(r.decision.kind, "hold");
  r = step(s, 3_000, 31, 31);
  s = r.state;
  assert.equal(r.decision.kind, "hold");
  r = step(s, 4_000, 26, 31);
  assert.equal(r.decision.kind, "exit_runner_trail");
}

// C: +12 only → hold
{
  let s: OfficialExitMutableState = { peakPnlPct: 0, firstHitTargetAtMs: null };
  const r = step(s, 0, 12, 12);
  assert.equal(r.decision.kind, "hold");
}

console.log("verify-official-exit: OK");
