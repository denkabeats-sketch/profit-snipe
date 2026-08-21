import "dotenv/config";
import { db, pool } from "../server/db";
import { sql } from "drizzle-orm";

const res: any = await db.execute(sql`
  SELECT key, updated_at, value
  FROM app_runtime_state
  WHERE key LIKE 'schwab_%tokens_user_%'
  ORDER BY key
`);
const rows = res.rows ?? res;
const now = Date.now();
console.log(`Schwab token keys: ${rows.length}\n`);
for (const r of rows) {
  let tok: any = {};
  try {
    tok = JSON.parse(String(r.value));
  } catch {
    console.log(`${r.key}: PARSE ERROR`);
    continue;
  }
  const exp = Number(tok.expiresAt);
  const last = Number(tok.lastRefreshedAt ?? tok.authorizedAt ?? 0);
  const accessMin = exp ? Math.round((exp - now) / 60_000) : null;
  console.log(
    `${r.key}\n` +
      `  updated_at: ${r.updated_at}\n` +
      `  access expires in: ${accessMin} min${accessMin != null && accessMin < 0 ? " (EXPIRED)" : ""}\n` +
      `  last refresh: ${last ? new Date(last).toISOString() : "unknown"} (${last ? ((now - last) / 3_600_000).toFixed(1) : "?"}h ago)\n` +
      `  authorized: ${tok.authorizedAt ? new Date(Number(tok.authorizedAt)).toISOString() : "unknown"}\n` +
      `  age days: ${tok.authorizedAt ? ((now - Number(tok.authorizedAt)) / 86_400_000).toFixed(1) : "?"}\n`,
  );
}

const status: any = await db.execute(sql`
  SELECT key, left(value, 500) as preview, updated_at
  FROM app_runtime_state
  WHERE key IN ('capture_report_last_v1')
  OR key LIKE '%schwab%'
  ORDER BY updated_at DESC
  LIMIT 15
`);
console.log("\nRecent runtime state keys:");
for (const r of status.rows ?? status) {
  if (String(r.key).includes("tokens_user")) continue;
  console.log(`  ${r.key} @ ${r.updated_at}`);
}

await pool.end();
