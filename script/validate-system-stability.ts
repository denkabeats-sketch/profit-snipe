/**
 * Validates bounded signal buffer (FIFO cap) + health snapshot shape.
 * Run: npx tsx script/validate-system-stability.ts
 */
import {
  enqueueLiveSignalBuffer,
  getLiveBufferStats,
  labelFromScore,
  logScannerHealthSnapshot,
  getDailyCapitalLimitUsd,
  getDailyCapitalMinTargetUsd,
} from "../server/live-signal-rank";

function snap(sym: string) {
  return {
    symbol: sym,
    strikePrice: "100.00",
    expirationDate: "2026-12-19",
    optionType: "CALL" as const,
    volume: 100,
    openInterest: 1000,
    impliedVolatility: "0.30",
    gamma: "0.0100",
    premium: "2.00",
    tradeType: "BUY",
    stockPrice: "99.00",
    openingHigh: "100.00",
    openingLow: "98.00",
    filterHits: 4,
  };
}

function main() {
  const before = getLiveBufferStats();
  const cap = before.maxCapacity;
  const t0 = Date.now();
  for (let i = 0; i < 120; i++) {
    enqueueLiveSignalBuffer(snap(`Z${i}`), 70 + (i % 10), labelFromScore(75), t0 + i);
  }
  const after = getLiveBufferStats();
  console.log("Buffer stats after 120 enqueues:", after);
  if (after.size > after.maxCapacity) {
    console.error("FAIL: buffer exceeded cap");
    process.exit(1);
  }
  if (after.size !== cap) {
    console.error(`FAIL: expected buffer size ${cap}, got ${after.size}`);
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
  console.log("\nStability checks OK (no crash, bounded buffer).");
}

main();
