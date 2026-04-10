import pg from "pg";
import dotenv from "dotenv";

const { Client } = pg;
dotenv.config();

function maskToken(token) {
  if (!token || typeof token !== "string") return "";
  if (token.length < 12) return "***";
  return `${token.slice(0, 6)}...${token.slice(-4)}`;
}

async function main() {
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();

  const q = await client.query(
    "select key, value from app_runtime_state where key like 'schwab%tokens%user_%' order by updated_at desc limit 20",
  );
  console.log("token_rows", q.rows.length);

  const records = [];
  for (const row of q.rows) {
    try {
      const parsed = JSON.parse(row.value);
      records.push({ key: row.key, parsed });
      console.log(
        row.key,
        "expiresAt",
        parsed?.expiresAt ?? null,
        "access",
        maskToken(parsed?.accessToken),
      );
    } catch {
      console.log(row.key, "invalid_json");
    }
  }

  const tryPath = async (accessToken, path) => {
    const resp = await fetch(`https://api.schwabapi.com${path}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const text = await resp.text();
    return {
      status: resp.status,
      ok: resp.ok,
      body: text.slice(0, 900),
    };
  };

  const samplePaths = [
    "/marketdata/v1/quotes?symbols=SPY&fields=quote",
    "/marketdata/v1/chains?symbol=SPY&contractType=CALL&fromDate=2026-04-09&toDate=2026-06-30&strikeCount=5&includeQuotes=TRUE&strategy=SINGLE",
    "/marketdata/v1/pricehistory?symbol=SPY&periodType=day&period=1&frequencyType=minute&frequency=1&needExtendedHoursData=false",
  ];

  for (const rec of records) {
    const token = rec.parsed?.accessToken;
    if (!token) continue;
    console.log(`\n=== token ${rec.key} ===`);
    for (const path of samplePaths) {
      try {
        const out = await tryPath(token, path);
        console.log(path, "->", out.status, out.ok ? "ok" : "fail");
        console.log(out.body);
      } catch (e) {
        console.log(path, "-> error", String(e));
      }
    }
  }

  await client.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
