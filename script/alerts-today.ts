/** Snapshot of every alert (live + archived) since ET midnight today. */
import "dotenv/config";
import pg from "pg";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
await c.query("SET default_transaction_read_only = on");

// ET midnight today → UTC boundary
const nowEt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric", month: "2-digit", day: "2-digit",
}).formatToParts(new Date());
const y = nowEt.find((p) => p.type === "year")?.value ?? "";
const mo = nowEt.find((p) => p.type === "month")?.value ?? "";
const d = nowEt.find((p) => p.type === "day")?.value ?? "";
const etMidnight = new Date(`${y}-${mo}-${d}T00:00:00-04:00`);

console.log(`ET midnight = ${etMidnight.toISOString()}`);

const live = await c.query(
  `SELECT id, symbol, option_type, strategy, filter_hits, rank_score,
          scan_leg_premium, scan_notional_usd, gamma, volume, open_interest,
          stock_price, opening_high, opening_low, timestamp
     FROM option_trades
    WHERE timestamp >= $1
    ORDER BY timestamp ASC`,
  [etMidnight.toISOString()],
);
const archived = await c.query(
  `SELECT source_id, payload, archived_at
     FROM archived_rows
    WHERE source_table = 'option_trades'
      AND archived_at >= $1
    ORDER BY archived_at ASC`,
  [etMidnight.toISOString()],
);

console.log(`\nLive rows since ET midnight: ${live.rows.length}`);
console.log(`Archived rows since ET midnight: ${archived.rows.length}`);

const rows: any[] = [
  ...live.rows.map((r: any) => ({ ...r, _src: "live" })),
  ...archived.rows.map((r: any) => ({ ...r.payload, _src: "archived", archived_at: r.archived_at })),
];
rows.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

const fmtEt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});

console.log(`\nID    ET Time    Sym  Dir Strat        FH Rank Prem  Vol/OI  Gamma Not($k) Src`);
for (const r of rows) {
  let ts = String(r.timestamp);
  if (!/[zZ]$|[+-]\d\d:?\d\d$/.test(ts)) ts = ts.replace(" ", "T") + "Z";
  const t = fmtEt.format(new Date(ts));
  const legP = Number(r.scan_leg_premium) > 0 ? Number(r.scan_leg_premium) : Number(r.premium);
  const notK = Number(r.scan_notional_usd) > 0
    ? Number(r.scan_notional_usd) / 1000
    : (Number(r.volume) * legP * 100) / 1000;
  const volOi = Number(r.volume) / Math.max(1, Number(r.open_interest));
  console.log(
    `${String(r.id).padEnd(5)} ${t.padEnd(10)} ${String(r.symbol).padEnd(4)} ${String(r.option_type)[0]?.padEnd(3) ?? "?  "} ${String(r.strategy ?? "").padEnd(12)} ` +
      `${String(r.filter_hits ?? "?").padStart(2)} ${String(r.rank_score ?? "?").padStart(4)} ${legP.toFixed(2).padStart(5)} ${volOi.toFixed(2).padStart(6)} ` +
      `${Number(r.gamma).toFixed(3).padStart(5)} ${notK.toFixed(0).padStart(7)} ${r._src}`,
  );
}

await c.end();
