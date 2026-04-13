/**
 * Runtime load test (no external APIs): stresses score compute + buffer queue.
 * Validates bounded memory behavior under high signal throughput.
 */
import {
  computeLiveSignalScore,
  enqueueLiveSignalBuffer,
  getLiveBufferStats,
  labelFromScore,
} from "../server/live-signal-rank";

function mkTrade(i: number) {
  return {
    symbol: `LT${i % 60}`,
    strikePrice: "100.00",
    expirationDate: "2026-12-18",
    optionType: i % 2 === 0 ? "CALL" : "PUT",
    volume: 100 + (i % 400),
    openInterest: 200 + (i % 500),
    impliedVolatility: "0.30",
    gamma: "0.0100",
    premium: (1 + (i % 15) * 0.2).toFixed(2),
    tradeType: "BUY",
    stockPrice: "101.00",
    openingHigh: "100.00",
    openingLow: "99.00",
    filterHits: 4,
  };
}

async function main() {
  const total = 20_000;
  const started = Date.now();
  const memStart = process.memoryUsage();
  for (let i = 0; i < total; i++) {
    const t = mkTrade(i);
    const ranked = computeLiveSignalScore(t, Date.now());
    enqueueLiveSignalBuffer(t, ranked.score, labelFromScore(ranked.score), Date.now());
  }
  const elapsedMs = Date.now() - started;
  const memEnd = process.memoryUsage();
  const buf = getLiveBufferStats();

  const heapStartMb = Math.round(memStart.heapUsed / 1024 / 1024);
  const heapEndMb = Math.round(memEnd.heapUsed / 1024 / 1024);
  const rssEndMb = Math.round(memEnd.rss / 1024 / 1024);
  console.log("Load test results:");
  console.log(`- signals_processed: ${total}`);
  console.log(`- elapsed_ms: ${elapsedMs}`);
  console.log(`- throughput_sig_per_sec: ${Math.round((total / Math.max(1, elapsedMs)) * 1000)}`);
  console.log(`- heap_mb_before: ${heapStartMb}`);
  console.log(`- heap_mb_after: ${heapEndMb}`);
  console.log(`- rss_mb_after: ${rssEndMb}`);
  console.log(`- active_signals_in_buffer: ${buf.size}`);
  console.log(`- buffer_cap: ${buf.maxCapacity}`);

  if (buf.size > buf.maxCapacity) {
    console.error("FAIL: buffer exceeded cap");
    process.exit(1);
  }
  console.log("Load test OK.");
}

main();
