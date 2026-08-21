/**
 * Live-vs-gate audit.
 *
 * Reconstructs the FULL alert book since the 86%-gate deploy — pulling both live
 * `option_trades` rows (regardless of `archived` flag) AND every row that admin
 * actions moved into `archived_rows`. For each alert we re-run the emit-time
 * gate (`passesLiveQualityEmitGate`) using the exact numbers that were persisted
 * at emit — so we can see which alerts were fired even though they failed the
 * calibrated 86%-WR gate.
 *
 * Run: npx tsx script/audit-live-vs-gate.ts [--since=YYYY-MM-DD]
 */
import "dotenv/config";
import pg from "pg";
import { passesLiveQualityEmitGate } from "../shared/scanner-filters";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
await c.query("SET default_transaction_read_only = on");

// v3.50-86pct-gate deployed 2026-08-18 around 17:52 UTC (commit dd7b552).
// Default to that; caller may override with --since=YYYY-MM-DD.
let since = new Date("2026-08-18T00:00:00Z");
for (const arg of process.argv.slice(2)) {
  const m = arg.match(/^--since=(\d{4}-\d{2}-\d{2})$/);
  if (m) since = new Date(`${m[1]}T00:00:00Z`);
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
function numOrNull(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function toMs(v: unknown): number {
  if (v == null) return 0;
  // Postgres timestamp-without-timezone comes back as an ISO string with no offset;
  // Node parses it as LOCAL time, which shifts by the machine's tz. Force UTC.
  let s = String(v);
  if (!/[zZ]$|[+-]\d\d:?\d\d$/.test(s)) s = s.replace(" ", "T") + "Z";
  const d = new Date(s);
  const t = d.getTime();
  return Number.isFinite(t) ? t : 0;
}

type Row = {
  id: number;
  symbol: string;
  option_type: string;
  premium: number;
  gamma: number;
  volume: number;
  open_interest: number;
  stock_price: number;
  opening_high: number;
  opening_low: number;
  filter_hits: number | null;
  rank_score: number | null;
  scan_leg_premium: number | null;
  scan_notional_usd: number | null;
  strategy: string | null;
  short_strike_price: number | null;
  spread_net_debit_mid: number | null;
  archived: boolean;
  ts: number;
  source: "live" | "archived_rows";
};

const liveAlerts = await c.query(
  `SELECT id, symbol, option_type, premium, gamma, volume, open_interest,
          stock_price, opening_high, opening_low, filter_hits, rank_score,
          scan_leg_premium, scan_notional_usd, strategy, short_strike_price,
          spread_net_debit_mid, archived, timestamp
     FROM option_trades
    WHERE timestamp >= $1
    ORDER BY timestamp ASC`,
  [since.toISOString()],
);

const deletedAlerts = await c.query(
  `SELECT source_id, payload, archived_at
     FROM archived_rows
    WHERE source_table = 'option_trades'
      AND archived_at >= $1
    ORDER BY archived_at ASC`,
  [since.toISOString()],
);

const rows: Row[] = [];
for (const r of liveAlerts.rows as any[]) {
  rows.push({
    id: Number(r.id),
    symbol: String(r.symbol ?? ""),
    option_type: String(r.option_type ?? ""),
    premium: num(r.premium),
    gamma: num(r.gamma),
    volume: num(r.volume),
    open_interest: num(r.open_interest),
    stock_price: num(r.stock_price),
    opening_high: num(r.opening_high),
    opening_low: num(r.opening_low),
    filter_hits: numOrNull(r.filter_hits),
    rank_score: numOrNull(r.rank_score),
    scan_leg_premium: numOrNull(r.scan_leg_premium),
    scan_notional_usd: numOrNull(r.scan_notional_usd),
    strategy: r.strategy ? String(r.strategy) : null,
    short_strike_price: numOrNull(r.short_strike_price),
    spread_net_debit_mid: numOrNull(r.spread_net_debit_mid),
    archived: Boolean(r.archived),
    ts: toMs(r.timestamp),
    source: "live",
  });
}
const liveIds = new Set(rows.map((r) => r.id));
for (const r of deletedAlerts.rows as any[]) {
  const p = r.payload ?? {};
  const id = Number(r.source_id ?? p.id);
  if (!Number.isFinite(id) || liveIds.has(id)) continue;
  rows.push({
    id,
    symbol: String(p.symbol ?? ""),
    option_type: String(p.option_type ?? ""),
    premium: num(p.premium),
    gamma: num(p.gamma),
    volume: num(p.volume),
    open_interest: num(p.open_interest),
    stock_price: num(p.stock_price),
    opening_high: num(p.opening_high),
    opening_low: num(p.opening_low),
    filter_hits: numOrNull(p.filter_hits),
    rank_score: numOrNull(p.rank_score),
    scan_leg_premium: numOrNull(p.scan_leg_premium),
    scan_notional_usd: numOrNull(p.scan_notional_usd),
    strategy: p.strategy ? String(p.strategy) : null,
    short_strike_price: numOrNull(p.short_strike_price),
    spread_net_debit_mid: numOrNull(p.spread_net_debit_mid),
    archived: Boolean(p.archived),
    ts: toMs(p.timestamp),
    source: "archived_rows",
  });
}
rows.sort((a, b) => a.ts - b.ts);

// Pull outcomes (live + archived positions)
const livePos = await c.query(
  `SELECT alert_id, status, pnl_pct, strategy, exit_reason FROM backtest_positions`,
);
const deletedPos = await c.query(
  `SELECT payload FROM archived_rows WHERE source_table='backtest_positions'`,
);
type Pos = { status: string; pnl_pct: number | null; strategy: string | null; exit_reason: string | null };
const positions = new Map<number, Pos>();
for (const r of livePos.rows as any[]) {
  const alertId = Number(r.alert_id);
  if (!Number.isFinite(alertId)) continue;
  positions.set(alertId, {
    status: String(r.status ?? ""),
    pnl_pct: numOrNull(r.pnl_pct),
    strategy: r.strategy ? String(r.strategy) : null,
    exit_reason: r.exit_reason ? String(r.exit_reason) : null,
  });
}
for (const r of deletedPos.rows as any[]) {
  const p = r.payload ?? {};
  const alertId = Number(p.alert_id);
  if (!Number.isFinite(alertId) || positions.has(alertId)) continue;
  positions.set(alertId, {
    status: String(p.status ?? ""),
    pnl_pct: numOrNull(p.pnl_pct),
    strategy: p.strategy ? String(p.strategy) : null,
    exit_reason: p.exit_reason ? String(p.exit_reason) : null,
  });
}

function minsSinceOpenEt(ms: number): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(ms));
  const h = parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
  const m = parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
  return (h - 9) * 60 + m - 30;
}
function etDate(ms: number): string {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit",
  });
  const parts = fmt.formatToParts(new Date(ms));
  const y = parts.find((p) => p.type === "year")?.value ?? "";
  const mo = parts.find((p) => p.type === "month")?.value ?? "";
  const d = parts.find((p) => p.type === "day")?.value ?? "";
  return `${y}-${mo}-${d}`;
}

console.log(`Alerts since ${since.toISOString()}: ${rows.length} (live=${rows.filter((r) => r.source === "live").length} archived=${rows.filter((r) => r.source === "archived_rows").length})\n`);

if (rows.length === 0) {
  console.log("No alerts in that window. Nothing to audit.");
  process.exit(0);
}

let audited = 0;
let passing = 0;
let failing = 0;
let wins = 0;
let losses = 0;
let open = 0;
const failureReasons = new Map<string, number>();
const perDay = new Map<string, { alerts: number; w: number; l: number; open: number }>();

console.log(`ID   Time (ET)          Sym  Dir Strat        FH Rank Prem  VolOI  ORB%   Not($k) Gamma  Mins Src        Gate         Outcome  PnL%`);
console.log(`---- ------------------ ---- --- ------------ -- ---- ----- ------ ------ ------- ------ ---- ---------- ------------ -------- -----`);

const etFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});

for (const r of rows) {
  audited++;
  const legPrem = r.scan_leg_premium && r.scan_leg_premium > 0 ? r.scan_leg_premium : r.premium;
  const notional = r.scan_notional_usd && r.scan_notional_usd > 0
    ? r.scan_notional_usd
    : r.volume * legPrem * 100;
  const volOi = r.volume / Math.max(1, r.open_interest);
  const isSpread = (r.strategy ?? "").toUpperCase() === "DEBIT_SPREAD";
  const premForGate = isSpread && r.spread_net_debit_mid && r.spread_net_debit_mid > 0
    ? r.spread_net_debit_mid
    : r.premium;

  const gate = passesLiveQualityEmitGate({
    optionType: r.option_type,
    stockPrice: r.stock_price,
    openingHigh: r.opening_high,
    openingLow: r.opening_low,
    volume: r.volume,
    openInterest: r.open_interest,
    premium: premForGate,
    filterHits: r.filter_hits ?? 0,
    rankScore: r.rank_score,
    gamma: r.gamma,
    // Notional/flow gate must use the single-leg premium at emit; the stored `premium`
    // is the small net debit for spreads and understates flow.
    notionalPremium: legPrem,
    premiumFloor: isSpread ? 1.0 : 1.0,
    minsSinceOpenEt: minsSinceOpenEt(r.ts),
  });
  const gateOk = gate.ok;
  if (gateOk) passing++;
  else {
    failing++;
    const reason = (gate as any).reason ?? "unknown";
    failureReasons.set(reason, (failureReasons.get(reason) ?? 0) + 1);
  }

  const pos = positions.get(r.id);
  let outcome = "no position";
  let pnl = "";
  const isClosed = pos && String(pos.status).toUpperCase() === "CLOSED" && pos.pnl_pct != null;
  const isOpen = pos && String(pos.status).toUpperCase() === "OPEN";
  if (isClosed) {
    if (pos!.pnl_pct! > 0) { wins++; outcome = `WIN ${pos!.exit_reason ?? ""}`; }
    else { losses++; outcome = `LOSS ${pos!.exit_reason ?? ""}`; }
    pnl = pos!.pnl_pct!.toFixed(1);
  } else if (isOpen) {
    open++;
    outcome = "OPEN";
    pnl = pos!.pnl_pct != null ? pos!.pnl_pct!.toFixed(1) : "";
  }

  const d = etDate(r.ts);
  const dayStats = perDay.get(d) ?? { alerts: 0, w: 0, l: 0, open: 0 };
  dayStats.alerts++;
  if (isClosed && pos!.pnl_pct! > 0) dayStats.w++;
  else if (isClosed) dayStats.l++;
  else if (isOpen) dayStats.open++;
  perDay.set(d, dayStats);

  const t = etFmt.format(new Date(r.ts)).replace(",", "");
  const orbPct = ((): number => {
    const s = r.stock_price;
    if (!(s > 0)) return 0;
    if ((r.option_type || "").toUpperCase().startsWith("C")) {
      const h = r.opening_high;
      if (!(h > 0)) return 0;
      return Math.max(0, ((s - h) / h) * 100);
    }
    const l = r.opening_low;
    if (!(l > 0)) return 0;
    return Math.max(0, ((l - s) / l) * 100);
  })();
  console.log(
    `${String(r.id).padEnd(4)} ${t.padEnd(18)} ${r.symbol.padEnd(4)} ${(r.option_type || "").charAt(0).padEnd(3)} ${(r.strategy ?? "").padEnd(12)} ` +
      `${String(r.filter_hits ?? "?").padStart(2)} ${String(r.rank_score ?? "?").padStart(4)} ${legPrem.toFixed(2).padStart(5)} ${volOi.toFixed(2).padStart(6)} ` +
      `${orbPct.toFixed(2).padStart(6)} ${(notional / 1000).toFixed(0).padStart(7)} ${r.gamma.toFixed(3).padStart(6)} ${String(minsSinceOpenEt(r.ts)).padStart(4)} ` +
      `${r.source.padEnd(10)} ${gateOk ? "PASS".padEnd(12) : `FAIL:${(gate as any).reason ?? "?"}`.padEnd(12)} ${outcome.padEnd(8)} ${pnl.padStart(5)}`,
  );
}

console.log(`\nAudit summary: n=${audited} gatePASS=${passing} gateFAIL=${failing}`);
if (failing > 0) {
  console.log(`Emitted alerts that would NOT have passed the current gate (${failing}):`);
  for (const [reason, n] of [...failureReasons.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${reason}: ${n}`);
  }
}
console.log(`Outcomes: W=${wins} L=${losses} OPEN=${open} noPos=${audited - wins - losses - open}`);
const closed = wins + losses;
if (closed > 0) {
  console.log(`Closed WR: ${((wins / closed) * 100).toFixed(1)}% (n=${closed})`);
}

console.log(`\nPer ET day (alerts / wins / losses / open):`);
[...perDay.entries()].sort().forEach(([d, s]) => {
  const cl = s.w + s.l;
  const wr = cl > 0 ? `${((s.w / cl) * 100).toFixed(0)}%` : "-";
  console.log(`  ${d}: alerts=${s.alerts} W=${s.w} L=${s.l} OPEN=${s.open} closedWR=${wr}`);
});

await c.end();
