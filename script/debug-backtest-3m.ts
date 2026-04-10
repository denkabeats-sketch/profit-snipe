import dotenv from "dotenv";
import { Client } from "pg";
import { runHistoricalBacktest } from "../server/historical-backtest";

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
  const token = await getAnyAccessToken();
  const fetchSchwab = async (pathAndQuery: string): Promise<any | null> => {
    const url = `https://api.schwabapi.com${pathAndQuery}`;
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) return null;
    return await resp.json();
  };

  const result = await runHistoricalBacktest(3, fetchSchwab);
  const out = {
    totalTrades: result.totalTrades,
    wins: result.wins,
    losses: result.losses,
    eodFlat: result.eodFlat,
    winRate: Number(result.winRate.toFixed(2)),
    avgWinPct: Number(result.avgWinPct.toFixed(2)),
    avgLossPct: Number(result.avgLossPct.toFixed(2)),
    profitFactor: Number(result.profitFactor.toFixed(2)),
    totalDollarPnl: Number(result.totalDollarPnl.toFixed(2)),
    symbolsProcessed: result.symbolsProcessed,
    dateRange: result.dateRange,
    sampleTrades: result.trades.slice(0, 8),
  };
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
