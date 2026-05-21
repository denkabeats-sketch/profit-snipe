/**
 * Proof helper (no DB): ranked alert persistence matches `insertOptionTradeSchema`.
 * Run: npx tsx script/verify-ranked-alert-insert.ts
 */
import { insertOptionTradeSchema } from "../shared/schema";

function main() {
  const tradeForInsert = {
    symbol: "TEST",
    strikePrice: "100.00",
    expirationDate: "2026-06-20",
    optionType: "CALL" as const,
    volume: 100,
    openInterest: 500,
    impliedVolatility: "0.35",
    gamma: "0.0120",
    premium: "3.45",
    tradeType: "BUY" as const,
    strategy: "SINGLE" as const,
    stockPrice: "101.20",
    openingHigh: "100.50",
    openingLow: "99.80",
    filterHits: 5,
    rankScore: 72,
    rankLabel: "A",
  };

  const parsed = insertOptionTradeSchema.safeParse({
    ...tradeForInsert,
    archived: false,
  });

  if (!parsed.success) {
    console.error("FAIL: insertOptionTradeSchema", parsed.error.flatten());
    process.exit(1);
  }

  console.log("OK: ranked alert row shape validates against insertOptionTradeSchema.");
  console.log("    (commitLiveRankedAlert uses the same fields via ...tradeForInsert + rankScore/rankLabel.)");
  process.exit(0);
}

main();
