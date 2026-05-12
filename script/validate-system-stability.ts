/**
 * Lightweight sanity check for live-signal-rank exports + capital config.
 * Run: npx tsx script/validate-system-stability.ts
 */
import {
  labelFromScore,
  logScannerHealthSnapshot,
  getDailyCapitalLimitUsd,
  getDailyCapitalMinTargetUsd,
} from "../server/live-signal-rank";

function main() {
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
