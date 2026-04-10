import dotenv from "dotenv";
import { Client } from "pg";
import { getOrRunTrackerSimulation } from "../server/tracker-simulation";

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
  throw new Error("No Schwab access token found");
}

async function main() {
  const token = await getAnyAccessToken();
  const fetchSchwab = async (pathAndQuery: string): Promise<any | null> => {
    const resp = await fetch(`https://api.schwabapi.com${pathAndQuery}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) return null;
    return await resp.json();
  };

  const symbols = ["SPY", "QQQ", "NVDA"];
  const out: Record<string, any> = {};
  const today = new Date().toISOString().slice(0, 10);
  for (const symbol of symbols) {
    const sim = await getOrRunTrackerSimulation({
      symbol,
      months: 3,
      minTrades: 8,
      schwabFetch: fetchSchwab,
    });
    const trades = sim.trades.filter((t) => String(t.tradeDate) < today);
    const wins = trades.filter((t) => Number(t.pnlPct) > 0).length;
    const losses = trades.filter((t) => Number(t.pnlPct) <= 0).length;
    out[symbol] = {
      source: sim.source,
      totalTrades: trades.length,
      wins,
      losses,
      winRate: trades.length ? Number(((wins / trades.length) * 100).toFixed(2)) : 0,
      sample: trades.slice(0, 6),
    };
  }
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
