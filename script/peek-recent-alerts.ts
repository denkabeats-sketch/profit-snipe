/** Raw dump of the 5 most recent alerts so we can see the real timestamp column. */
import "dotenv/config";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
await c.query("SET default_transaction_read_only = on");

const r = await c.query(
  `SELECT id, symbol, option_type, timestamp, filter_hits, rank_score
     FROM option_trades
    ORDER BY id DESC
    LIMIT 10`,
);
for (const row of r.rows) {
  console.log({
    id: row.id,
    sym: row.symbol,
    dir: row.option_type,
    ts_raw: row.timestamp,
    ts_iso: row.timestamp instanceof Date ? row.timestamp.toISOString() : String(row.timestamp),
    ts_ms: row.timestamp instanceof Date ? row.timestamp.getTime() : new Date(String(row.timestamp)).getTime(),
    fh: row.filter_hits,
    rank: row.rank_score,
  });
}

// Also grab their positions
const p = await c.query(
  `SELECT alert_id, status, opened_at, closed_at, exit_reason, pnl_pct, strategy
     FROM backtest_positions
    WHERE alert_id >= (SELECT MIN(id) FROM (SELECT id FROM option_trades ORDER BY id DESC LIMIT 10) t)
    ORDER BY alert_id DESC`,
);
console.log("\nPositions:");
for (const row of p.rows) {
  console.log(row);
}

await c.end();
