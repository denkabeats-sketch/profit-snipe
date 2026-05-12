/**
 * Lightweight sanity check for live-signal-rank exports + capital config.
 * Run: npx tsx script/validate-system-stability.ts
 */
import {
  labelFromScore,
  logScannerHealthSnapshot,
  getDailyCapitalLimitUsd,
  getDailyCapitalMinTargetUsd,
  canEmitWithinHourlyCap,
  recordHourlyRankEmit,
} from "../server/live-signal-rank";

function main() {
  const t0 = Date.now();
  if (!canEmitWithinHourlyCap(t0, 0)) {
    console.error("FAIL: hourly cap should allow first emit in fresh process");
    process.exit(1);
  }
  recordHourlyRankEmit(t0);
  if (!canEmitWithinHourlyCap(t0, 0)) {
    console.error("FAIL: hourly cap state inconsistent after single record");
    process.exit(1);
  }

  logScannerHealthSnapshot({
    alertsSentToday: 12,
    dailyCapitalUsedUsd: 7200,
    note: "synthetic validation only",
  });
  console.log("Capital band check (config):", {
    minTarget: getDailyCapitalMinTargetUsd(),
    maxLimit: getDailyCapitalLimitUsd(),
  });
  console.log("labelFromScore(75):", labelFromScore(75));
  console.log("\nStability checks OK.");
}

main();
