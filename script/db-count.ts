import "dotenv/config";
import { db } from "../server/db";
import { sql } from "drizzle-orm";

const url = process.env.DATABASE_URL ?? "";
const host = url.match(/@([^/]+)/)?.[1] ?? "?";
console.log("DB host:", host);

const status = await db.execute(
  sql`SELECT status, count(*)::int AS c FROM backtest_positions GROUP BY status ORDER BY c DESC`,
);
console.log("backtest_positions by status:", status.rows);

const ot = await db.execute(sql`SELECT count(*)::int AS c FROM option_trades`);
console.log("option_trades total:", ot.rows);

const linked = await db.execute(
  sql`SELECT count(*)::int AS c FROM backtest_positions bp
      INNER JOIN option_trades ot ON bp.alert_id = ot.id
      WHERE bp.status = 'CLOSED' AND bp.pnl_pct IS NOT NULL`,
);
console.log("closed+linked:", linked.rows);

process.exit(0);
