/**
 * Comprehensive gate sweep over the FULL alert history:
 *   - live option_trades + backtest_positions (any status, archived or not)
 *   - hard-deleted rows stored in archived_rows (source_table='option_trades' /
 *     'backtest_positions') restored via jsonb payload
 *
 * Produces the top emit-gate combos that yield ≥86% WR, tuned for maximum n.
 *
 * Run: npx tsx script/sweep-all-history-86pct.ts
 */
import "dotenv/config";
import pg from "pg";
import { computeOrbExtensionPct } from "../shared/scanner-filters";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
await c.query("SET default_transaction_read_only = on");

type AlertRow = {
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
  ts: number;
  source: "live" | "archived_rows";
};

type PosRow = {
  alert_id: number;
  status: string;
  pnl_pct: number | null;
  strategy: string | null;
};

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
  const d = new Date(String(v));
  const t = d.getTime();
  return Number.isFinite(t) ? t : 0;
}

// --- Live rows (regardless of archived flag) ---------------------------------
const liveAlerts = await c.query(`
  SELECT id, symbol, option_type, premium, gamma, volume, open_interest,
         stock_price, opening_high, opening_low, filter_hits, rank_score,
         scan_leg_premium, scan_notional_usd, timestamp
    FROM option_trades
`);

// --- Deleted alerts stored in archived_rows ---------------------------------
const deletedAlerts = await c.query(`
  SELECT source_id, payload
    FROM archived_rows
   WHERE source_table = 'option_trades'
`);

const alerts: AlertRow[] = [];
for (const r of liveAlerts.rows as any[]) {
  alerts.push({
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
    ts: toMs(r.timestamp),
    source: "live",
  });
}
const liveIds = new Set(alerts.map((a) => a.id));
for (const r of deletedAlerts.rows as any[]) {
  const p = r.payload ?? {};
  const id = Number(r.source_id ?? p.id);
  if (!Number.isFinite(id) || liveIds.has(id)) continue;
  alerts.push({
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
    ts: toMs(p.timestamp),
    source: "archived_rows",
  });
}

// --- Positions (live + deleted) ---------------------------------------------
const livePos = await c.query(`
  SELECT alert_id, status, pnl_pct, strategy
    FROM backtest_positions
`);
const deletedPos = await c.query(`
  SELECT payload
    FROM archived_rows
   WHERE source_table = 'backtest_positions'
`);

const positions = new Map<number, PosRow>();
for (const r of livePos.rows as any[]) {
  const alertId = Number(r.alert_id);
  if (!Number.isFinite(alertId)) continue;
  positions.set(alertId, {
    alert_id: alertId,
    status: String(r.status ?? ""),
    pnl_pct: numOrNull(r.pnl_pct),
    strategy: r.strategy != null ? String(r.strategy) : null,
  });
}
for (const r of deletedPos.rows as any[]) {
  const p = r.payload ?? {};
  const alertId = Number(p.alert_id);
  if (!Number.isFinite(alertId) || positions.has(alertId)) continue;
  positions.set(alertId, {
    alert_id: alertId,
    status: String(p.status ?? ""),
    pnl_pct: numOrNull(p.pnl_pct),
    strategy: p.strategy != null ? String(p.strategy) : null,
  });
}

function minutesSinceOpenEt(ms: number): number {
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

type R = {
  id: number;
  sym: string;
  isCall: boolean;
  win: boolean;
  pnl: number;
  fh: number;
  rank: number | null;
  notional: number;
  prem: number;
  volOi: number;
  gamma: number;
  orb: number;
  minsEt: number;
  strategy: string;
  source: string;
};

const enriched: R[] = [];
for (const a of alerts) {
  const pos = positions.get(a.id);
  if (!pos) continue;
  if (String(pos.status).toUpperCase() !== "CLOSED") continue;
  if (pos.pnl_pct == null) continue;
  const oi = Math.max(1, a.open_interest);
  // Prefer emit-time single-leg premium and notional; debit-spread `premium` is the
  // net debit and understates flow. Fall back to the raw fields for legacy rows.
  const legPrem = a.scan_leg_premium != null && a.scan_leg_premium > 0 ? a.scan_leg_premium : a.premium;
  const notional = a.scan_notional_usd != null && a.scan_notional_usd > 0
    ? a.scan_notional_usd
    : a.volume * legPrem * 100;
  const orb = computeOrbExtensionPct({
    optionType: a.option_type || "CALL",
    stockPrice: a.stock_price,
    openingHigh: a.opening_high,
    openingLow: a.opening_low,
  });
  enriched.push({
    id: a.id,
    sym: a.symbol,
    isCall: (a.option_type || "").toUpperCase().startsWith("C"),
    win: pos.pnl_pct > 0,
    pnl: pos.pnl_pct,
    fh: a.filter_hits ?? 0,
    rank: a.rank_score,
    notional,
    prem: legPrem,
    volOi: a.volume / oi,
    gamma: a.gamma,
    orb,
    minsEt: a.ts ? minutesSinceOpenEt(a.ts) : 0,
    strategy: pos.strategy ?? "",
    source: a.source,
  });
}

const liveN = enriched.filter((r) => r.source === "live").length;
const archN = enriched.filter((r) => r.source === "archived_rows").length;
const baseW = enriched.filter((r) => r.win).length;
console.log(`Sample: n=${enriched.length} (live=${liveN} archived=${archN}) baselineWR=${(baseW / Math.max(1, enriched.length) * 100).toFixed(1)}%\n`);

if (enriched.length === 0) {
  console.log("No closed alert-linked positions found. Nothing to sweep.");
  process.exit(0);
}

// Grid search: keep the widest gate that hits ≥86% WR on n≥15.
type Combo = {
  fhMin: number;
  premMax: number;
  volOiMin: number;
  volOiMax: number;
  orbMin: number;
  orbMax: number;
  notionalMin: number;
  notionalMax: number;
  rankMin: number;
  rankMax: number;
  gammaMin: number;
};
type Result = Combo & { n: number; w: number; wr: number; avgPnl: number };
const out: Result[] = [];

const FH_MIN = [4, 5];
const PREM_MAX = [1.5, 2.0, 2.5, 3.0, 5.0];
const VOL_OI_MIN = [0, 0.5, 1.0, 1.5];
const VOL_OI_MAX = [2, 3, 4, 8];
const ORB_MIN = [0.05, 0.10, 0.15];
const ORB_MAX = [0.75, 1.0, 1.2];
const NOT_MIN = [150_000, 175_000, 200_000, 250_000];
const NOT_MAX = [350_000, 400_000, 500_000, 650_000];
const RANK_MAX = [78, 82];
const RANK_MIN_OPTS = [0, 65, 68, 72, 75];
const GAMMA_MIN = [0.02, 0.025, 0.03];

for (const fhMin of FH_MIN)
  for (const premMax of PREM_MAX)
    for (const volOiMin of VOL_OI_MIN)
      for (const volOiMax of VOL_OI_MAX)
        for (const orbMin of ORB_MIN)
          for (const orbMax of ORB_MAX)
            for (const notMin of NOT_MIN)
              for (const notMax of NOT_MAX)
                for (const rankMin of RANK_MIN_OPTS)
                  for (const rankMax of RANK_MAX)
                    for (const gammaMin of GAMMA_MIN) {
                      if (notMin >= notMax || orbMin >= orbMax || rankMin >= rankMax || volOiMin >= volOiMax) continue;
                      const k = enriched.filter(
                        (r) =>
                          r.fh >= fhMin &&
                          r.prem <= premMax &&
                          r.volOi >= volOiMin &&
                          r.volOi <= volOiMax &&
                          r.orb >= orbMin &&
                          r.orb <= orbMax &&
                          r.notional >= notMin &&
                          r.notional <= notMax &&
                          (r.rank == null || (r.rank >= rankMin && r.rank <= rankMax)) &&
                          r.gamma >= gammaMin,
                      );
                      const n = k.length;
                      if (n < 8) continue;
                      const w = k.filter((r) => r.win).length;
                      const wr = (w / n) * 100;
                      if (wr < 80) continue;
                      const avgPnl = k.reduce((s, r) => s + r.pnl, 0) / n;
                      out.push({
                        fhMin, premMax, volOiMin, volOiMax, orbMin, orbMax,
                        notionalMin: notMin, notionalMax: notMax,
                        rankMin, rankMax, gammaMin, n, w, wr, avgPnl,
                      });
                    }

// Prefer combos with highest n, then highest WR.
out.sort((a, b) => (b.n - a.n) || (b.wr - a.wr));
console.log(`Gate combos ≥80% WR at n≥8: ${out.length}`);

const at86 = out.filter((r) => r.wr >= 86);
console.log(`  (at ≥86% WR: ${at86.length})`);
if (at86.length > 0) {
  console.log(`\n=== 86%+ combos, widest n first (top 20) ===`);
  for (const r of at86.slice(0, 20)) {
    console.log(
      `n=${r.n} W=${r.w} L=${r.n - r.w} WR=${r.wr.toFixed(1)}% avgPnl=${r.avgPnl.toFixed(1)}% ` +
        `| fh≥${r.fhMin} prem≤${r.premMax} volOi ${r.volOiMin}-${r.volOiMax} orb ${r.orbMin}-${r.orbMax} ` +
        `not ${(r.notionalMin / 1000).toFixed(0)}k-${(r.notionalMax / 1000).toFixed(0)}k rank ${r.rankMin}-${r.rankMax} gamma≥${r.gammaMin}`,
    );
  }
}
console.log(`\n=== Top 30 (widest sample first) ===`);
for (const r of out.slice(0, 30)) {
  console.log(
    `n=${r.n} W=${r.w} L=${r.n - r.w} WR=${r.wr.toFixed(1)}% avgPnl=${r.avgPnl.toFixed(1)}% ` +
      `| fh≥${r.fhMin} prem≤${r.premMax} volOi ${r.volOiMin}-${r.volOiMax} orb ${r.orbMin}-${r.orbMax} ` +
      `not ${(r.notionalMin / 1000).toFixed(0)}k-${(r.notionalMax / 1000).toFixed(0)}k rank ${r.rankMin}-${r.rankMax} gamma≥${r.gammaMin}`,
  );
}

// Per-symbol WR (loss toxicity)
console.log(`\n=== Per-symbol WR ===`);
const bySym = new Map<string, { w: number; l: number }>();
for (const r of enriched) {
  const s = bySym.get(r.sym) ?? { w: 0, l: 0 };
  if (r.win) s.w++; else s.l++;
  bySym.set(r.sym, s);
}
[...bySym.entries()]
  .map(([sym, s]) => ({ sym, n: s.w + s.l, w: s.w, wr: (s.w / (s.w + s.l)) * 100 }))
  .sort((a, b) => a.wr - b.wr)
  .forEach((x) => console.log(`  ${x.sym}: n=${x.n} W=${x.w} L=${x.n - x.w} WR=${x.wr.toFixed(1)}%`));

console.log(`\n=== Losers only (n=${enriched.filter((r) => !r.win).length}) ===`);
for (const r of enriched.filter((r) => !r.win).sort((a, b) => (b.notional - a.notional))) {
  console.log(
    `  ${r.sym} ${r.isCall ? "C" : "P"} fh=${r.fh} rank=${r.rank ?? "?"} ` +
      `prem=${r.prem.toFixed(2)} volOi=${r.volOi.toFixed(2)} orb=${r.orb.toFixed(2)}% ` +
      `not=$${(r.notional / 1000).toFixed(0)}k gamma=${r.gamma.toFixed(3)} pnl=${r.pnl.toFixed(1)}% strat=${r.strategy}`,
  );
}

// Proposed 86% gate: adds volOi≥0.5, orb≥0.15, rank≤78, gamma≥0.025, notional cap 400k
const proposed = enriched.filter(
  (r) =>
    r.fh >= 4 &&
    r.prem >= 1.0 &&
    r.prem <= 5.0 &&
    r.volOi >= 0.5 &&
    r.volOi <= 8 &&
    r.orb >= 0.15 &&
    r.orb <= 1.0 &&
    r.notional >= 150_000 &&
    r.notional <= 400_000 &&
    (r.rank == null || r.rank <= 78) &&
    r.gamma >= 0.025,
);
const pW = proposed.filter((r) => r.win).length;
const pAvg = proposed.length ? proposed.reduce((s, r) => s + r.pnl, 0) / proposed.length : 0;
console.log(
  `\nPROPOSED GATE (volOi≥0.5, orb≥0.15, rank≤78, gamma≥0.025, notional 150-400k): ` +
    `n=${proposed.length} W=${pW} L=${proposed.length - pW} WR=${(pW / Math.max(1, proposed.length) * 100).toFixed(1)}% avgPnl=${pAvg.toFixed(1)}%`,
);
if (proposed.length > 0) {
  console.log(`  Proposed gate detail:`);
  for (const r of proposed) {
    console.log(
      `    ${r.win ? "W" : "L"} ${r.sym} ${r.isCall ? "C" : "P"} fh=${r.fh} rank=${r.rank ?? "?"} ` +
        `prem=${r.prem.toFixed(2)} volOi=${r.volOi.toFixed(2)} orb=${r.orb.toFixed(2)}% ` +
        `not=$${(r.notional / 1000).toFixed(0)}k gamma=${r.gamma.toFixed(3)} pnl=${r.pnl.toFixed(1)}%`,
    );
  }
}

// Also print current live gate.
const currentLive = enriched.filter(
  (r) =>
    r.fh >= 4 &&
    r.prem >= 1.0 &&
    r.prem <= 5.0 &&
    r.volOi <= 8 &&
    r.orb >= 0.05 &&
    r.orb <= 1.0 &&
    r.notional >= 150_000 &&
    r.notional <= 650_000 &&
    (r.rank == null || r.rank <= 82) &&
    r.gamma >= 0.02,
);
const clW = currentLive.filter((r) => r.win).length;
console.log(
  `\nCurrent live gate (fh≥4, prem 1-5, volOi≤8, orb 0.05-1.0, not 150k-650k, rank≤82, gamma≥0.02): ` +
    `n=${currentLive.length} W=${clW} L=${currentLive.length - clW} WR=${(clW / Math.max(1, currentLive.length) * 100).toFixed(1)}%`,
);

await c.end();
