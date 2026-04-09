/**
 * One-shot validation: runHistoricalBacktest + per-symbol counts vs MIN_TRADES_TARGET.
 * Usage: npx tsx script/validate-historical-sample.ts [months=24]
 * Requires DATABASE_URL and stored Schwab tokens in app_runtime_state.
 */
import dotenv from "dotenv";
import { Client } from "pg";
import {
  MIN_TRADES_TARGET,
  runHistoricalBacktest,
  SYMBOLS,
} from "../server/historical-backtest";

dotenv.config();

type TokenRow = { key: string; value: string };

async function getAnyAccessToken(): Promise<string> {
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  const q = await client.query<TokenRow>(
    "select key, value from app_runtime_state where key like 'schwab%tokens%user_%' order by updated_at desc limit 10",
  );
  await client.end();
  for (const row of q.rows) {
    try {
      const parsed = JSON.parse(row.value);
      if (parsed?.accessToken) return String(parsed.accessToken);
    } catch {
      continue;
    }
  }
  throw new Error("No Schwab access token found in app_runtime_state");
}

async function main() {
  const months = Math.min(60, Math.max(1, parseInt(process.argv[2] ?? "24", 10) || 24));
  const token = await getAnyAccessToken();
  const fetchSchwab = async (pathAndQuery: string): Promise<any | null> => {
    const url = `https://api.schwabapi.com${pathAndQuery}`;
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) {
      console.warn("Schwab HTTP", resp.status, pathAndQuery.slice(0, 80));
      return null;
    }
    return await resp.json();
  };

  // Proof: one raw quote parse
  const spyProbe = await fetchSchwab("/marketdata/v1/quotes?symbols=SPY&fields=quote");
  const spyQuote = spyProbe?.[0] ?? spyProbe;

  console.log("=== Phase: Schwab raw sample (SPY quotes) ===");
  console.log(JSON.stringify(spyProbe != null ? { hasPayload: true, keys: Object.keys(spyProbe).slice(0, 6) } : { hasPayload: false }, null, 2));

  console.log("\n=== Running historical backtest ===");
  console.log(`months=${months}, universe=${SYMBOLS.length} symbols, minTrades=${MIN_TRADES_TARGET}`);

  const result = await runHistoricalBacktest(months, fetchSchwab);

  const rows = SYMBOLS.map((sym) => ({
    symbol: sym,
    trades: result.perSymbol[sym]?.trades ?? 0,
    ok: (result.perSymbol[sym]?.trades ?? 0) >= MIN_TRADES_TARGET,
  }));

  const below = rows.filter((r) => !r.ok).map((r) => `${r.symbol}:${r.trades}`);

  console.log("\n=== Per-symbol trade counts ===");
  console.log(rows.map((r) => `${r.symbol}=${r.trades}`).join(", "));

  console.log("\n=== Summary ===");
  console.log(
    JSON.stringify(
      {
        monthsBack: months,
        dateRange: result.dateRange,
        symbolsProcessed: result.symbolsProcessed,
        totalTrades: result.totalTrades,
        winRate: Number(result.winRate.toFixed(2)),
        profitFactor: Number(result.profitFactor.toFixed(2)),
        minTradesRequiredPerSymbol: result.minTradesRequiredPerSymbol,
        backtestSampleValid: result.backtestSampleValid,
        symbolsBelowMinimum: result.symbolsBelowMinimum,
        belowCount: below.length,
      },
      null,
      2,
    ),
  );

  console.log("\n=== Sample trades (first 3) ===");
  console.log(JSON.stringify(result.trades.slice(0, 3), null, 2));

  if (!result.backtestSampleValid) {
    console.error("\nFAILED: sample requirement not met:", below.join("; "));
    process.exit(2);
  }
  console.log("\nOK: all symbols meet minimum trade count.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
