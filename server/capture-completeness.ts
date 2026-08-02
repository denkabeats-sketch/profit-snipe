/**
 * "Is every alert a complete scientific observation?"
 *
 * Phases 13–18 added ~80 capture-only columns plus the `scanner_candidates` and `iv_history`
 * tables. Code compiling and a migration succeeding do not prove Schwab actually returned
 * those fields at emit time. This counts, per ET day, how many alerts have each field
 * populated — so a silently-null column is caught the same day rather than discovered months
 * later when the analysis needs it.
 *
 * Read-only. Nothing here participates in scanning, ranking, or trading.
 */
import { sql } from "drizzle-orm";
import { db } from "./db";
import { getEtClockParts } from "@shared/nyse-calendar";

/**
 * `scope` narrows the denominator to alerts where the field can legitimately exist:
 *  - "all"       every alert should have it
 *  - "spread"    only debit/credit spread alerts have a short leg
 *  - "booked"    only alerts where the OPTIONS_BOOK stream actually sampled depth
 */
type Scope = "all" | "spread" | "booked";

type FieldCheck = {
  label: string;
  /** Populated when ALL of these columns are non-null. */
  columns: string[];
  scope: Scope;
  /**
   * Fields that can be legitimately null for reasons outside our control (Schwab omits a
   * greek, a symbol has no 5m bars yet). Reported but not counted against the run.
   */
  advisory?: boolean;
};

type CheckGroup = { group: string; checks: FieldCheck[] };

const GROUPS: CheckGroup[] = [
  {
    group: "Long-leg greeks (Phase 13/17)",
    checks: [
      { label: "Delta", columns: ["leg_delta"], scope: "all" },
      { label: "Gamma", columns: ["leg_gamma"], scope: "all" },
      { label: "Theta", columns: ["leg_theta"], scope: "all" },
      { label: "Vega", columns: ["leg_vega"], scope: "all" },
      { label: "Rho", columns: ["leg_rho"], scope: "all", advisory: true },
    ],
  },
  {
    group: "Long-leg microstructure (Phase 13)",
    checks: [
      { label: "Bid", columns: ["leg_bid"], scope: "all" },
      { label: "Ask", columns: ["leg_ask"], scope: "all" },
      { label: "Mark", columns: ["leg_mark"], scope: "all" },
      { label: "Spread", columns: ["leg_spread"], scope: "all" },
      { label: "Spread %", columns: ["leg_spread_pct"], scope: "all" },
      { label: "Bid/Ask size", columns: ["leg_bid_size", "leg_ask_size"], scope: "all" },
      {
        label: "Intrinsic/extrinsic",
        columns: ["leg_intrinsic_value", "leg_extrinsic_value"],
        scope: "all",
      },
      {
        label: "Theoretical value/vol",
        columns: ["leg_theoretical_value", "leg_theoretical_volatility"],
        scope: "all",
        advisory: true,
      },
      { label: "OCC symbol + DTE", columns: ["leg_occ_symbol", "leg_days_to_expiration"], scope: "all" },
      { label: "Book depth", columns: ["scan_book_depth"], scope: "booked", advisory: true },
    ],
  },
  {
    group: "Volatility regime (Phase 13)",
    checks: [
      { label: "VIX level", columns: ["vix_level"], scope: "all" },
      { label: "VIX 1d change", columns: ["vix_change_1d"], scope: "all" },
      { label: "VIX 5d change", columns: ["vix_change_5d"], scope: "all" },
      { label: "VIX as-of", columns: ["vix_as_of"], scope: "all" },
    ],
  },
  {
    group: "Rank components (Phase 13)",
    checks: [
      {
        label: "All six sub-scores",
        columns: [
          "rank_gamma_score",
          "rank_filter_score",
          "rank_notional_score",
          "rank_vol_oi_score",
          "rank_orb_score",
          "rank_time_score",
        ],
        scope: "all",
      },
    ],
  },
  {
    group: "Filter margins (Phase 13)",
    checks: [
      { label: "Gamma margin", columns: ["gamma_actual", "gamma_threshold", "gamma_margin"], scope: "all" },
      { label: "Vol/OI margin", columns: ["vol_oi_actual", "vol_oi_threshold", "vol_oi_margin"], scope: "all" },
      {
        label: "Block margin",
        columns: ["block_volume_actual", "block_volume_threshold", "block_volume_margin"],
        scope: "all",
      },
      {
        label: "Notional margin",
        columns: ["notional_actual", "notional_threshold", "notional_margin"],
        scope: "all",
      },
      {
        label: "ORB ext. margin",
        columns: ["orb_extension_actual", "orb_extension_threshold", "orb_extension_margin"],
        scope: "all",
      },
    ],
  },
  {
    group: "ORB structure (Phase 15)",
    checks: [
      { label: "Width + width %", columns: ["orb_width", "orb_width_pct"], scope: "all" },
      { label: "ORB volume", columns: ["orb_volume"], scope: "all", advisory: true },
      { label: "Bar count", columns: ["orb_bar_count"], scope: "all" },
      { label: "Touches high/low", columns: ["orb_touches_high", "orb_touches_low"], scope: "all" },
      {
        label: "Breakout bar OHLC",
        columns: ["breakout_bar_open", "breakout_bar_high", "breakout_bar_low", "breakout_bar_close"],
        scope: "all",
        advisory: true,
      },
      {
        label: "Breakout bar size",
        columns: ["breakout_bar_size", "breakout_bar_size_pct"],
        scope: "all",
        advisory: true,
      },
      { label: "Breakout volume", columns: ["breakout_bar_volume"], scope: "all", advisory: true },
      { label: "Minutes after ORB", columns: ["minutes_after_orb"], scope: "all" },
      { label: "Minutes since open", columns: ["minutes_since_open_at_emit"], scope: "all" },
      {
        label: "Confirmation bars",
        columns: ["confirmation_bars_outside_orb"],
        scope: "all",
        advisory: true,
      },
    ],
  },
  {
    group: "Short leg + spread geometry (Phase 18)",
    checks: [
      { label: "Short OCC symbol", columns: ["short_leg_occ_symbol"], scope: "spread" },
      {
        label: "Short greeks",
        columns: ["short_leg_delta", "short_leg_gamma", "short_leg_theta", "short_leg_vega"],
        scope: "spread",
      },
      { label: "Short IV", columns: ["short_leg_iv"], scope: "spread" },
      {
        label: "Short bid/ask/mark",
        columns: ["short_leg_bid", "short_leg_ask", "short_leg_mark"],
        scope: "spread",
      },
      {
        label: "Short vol/OI",
        columns: ["short_leg_volume", "short_leg_open_interest"],
        scope: "spread",
      },
      {
        label: "Width / risk / max profit",
        columns: ["spread_width", "spread_max_risk", "spread_max_profit"],
        scope: "spread",
      },
      { label: "Net debit (mid)", columns: ["spread_net_debit_mid"], scope: "spread" },
    ],
  },
  {
    group: "Emit snapshot (pre-existing)",
    checks: [
      { label: "Rank score + label", columns: ["rank_score", "rank_label"], scope: "all" },
      { label: "Rank inputs JSON", columns: ["rank_inputs_json"], scope: "all" },
      {
        label: "Filter flags",
        columns: ["filter_orb", "filter_gamma", "filter_vol_oi", "filter_notional", "filter_block"],
        scope: "all",
      },
      {
        label: "Scan inputs",
        columns: ["scan_leg_premium", "scan_volume", "scan_open_interest", "scan_gamma", "scan_notional_usd"],
        scope: "all",
      },
      { label: "ORB high/low", columns: ["opening_high", "opening_low"], scope: "all" },
    ],
  },
];

export type FieldReport = {
  group: string;
  label: string;
  populated: number;
  eligible: number;
  advisory: boolean;
  complete: boolean;
  missingColumns: string[];
};

export type SideTableReport = {
  table: string;
  rowsToday: number;
  linkedToAlerts: number | null;
  populated: boolean;
  note?: string;
};

export type CompletenessReport = {
  etDate: string;
  generatedAt: string;
  totalAlerts: number;
  spreadAlerts: number;
  bookSampledAlerts: number;
  fields: FieldReport[];
  sideTables: SideTableReport[];
  /** Non-advisory checks that are not 100%. Empty means every alert is a full observation. */
  gaps: FieldReport[];
  advisoryGaps: FieldReport[];
  allComplete: boolean;
};

/** Columns that actually exist, so a pending migration reports as a gap instead of throwing. */
async function existingColumns(table: string): Promise<Set<string>> {
  const res: any = await db.execute(sql`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ${table}
  `);
  return new Set((res.rows ?? res).map((r: any) => String(r.column_name)));
}

export async function buildCompletenessReport(etDate?: string): Promise<CompletenessReport> {
  const day = etDate ?? getEtClockParts(new Date()).ymd;
  const cols = await existingColumns("option_trades");

  // option_trades has no trade_date column — `timestamp` is `timestamp without time zone`
  // holding UTC wall-clock, so the ET day is the same double AT TIME ZONE conversion the
  // rest of the reporting queries use.
  const dayFilter = sql`DATE((timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York')) = ${day}`;
  const isSpread = sql`(coalesce(strategy, 'SINGLE') <> 'SINGLE' OR short_strike_price IS NOT NULL)`;
  const isBooked = sql`(coalesce(scan_book_depth_sampled, false) = true)`;

  const totalsRes: any = await db.execute(sql`
    SELECT
      count(*)::int AS total,
      count(*) FILTER (WHERE ${isSpread})::int AS spreads,
      count(*) FILTER (WHERE ${isBooked})::int AS booked
    FROM option_trades
    WHERE ${dayFilter} AND coalesce(archived, false) = false
  `);
  const totals = (totalsRes.rows ?? totalsRes)[0] ?? {};
  const totalAlerts = Number(totals.total ?? 0);
  const spreadAlerts = Number(totals.spreads ?? 0);
  const bookSampledAlerts = Number(totals.booked ?? 0);

  const fields: FieldReport[] = [];

  if (totalAlerts > 0) {
    // One query per check keeps each SQL fragment trivially auditable; a day is tens of rows.
    for (const g of GROUPS) {
      for (const c of g.checks) {
        const missingColumns = c.columns.filter((col) => !cols.has(col));
        const eligible =
          c.scope === "spread" ? spreadAlerts : c.scope === "booked" ? bookSampledAlerts : totalAlerts;

        if (missingColumns.length > 0) {
          fields.push({
            group: g.group,
            label: c.label,
            populated: 0,
            eligible,
            advisory: Boolean(c.advisory),
            complete: false,
            missingColumns,
          });
          continue;
        }

        const notNull = c.columns
          .map((col) => sql`${sql.raw(`"${col}"`)} IS NOT NULL`)
          .reduce((a, b) => sql`${a} AND ${b}`);
        const scopeFilter =
          c.scope === "spread" ? sql` AND ${isSpread}` : c.scope === "booked" ? sql` AND ${isBooked}` : sql``;

        const res: any = await db.execute(sql`
          SELECT count(*) FILTER (WHERE ${notNull})::int AS n
          FROM option_trades
          WHERE ${dayFilter} AND coalesce(archived, false) = false${scopeFilter}
        `);
        const populated = Number((res.rows ?? res)[0]?.n ?? 0);
        fields.push({
          group: g.group,
          label: c.label,
          populated,
          eligible,
          advisory: Boolean(c.advisory),
          complete: eligible === 0 || populated === eligible,
          missingColumns: [],
        });
      }
    }
  }

  const sideTables = await buildSideTableReports(day);

  const gaps = fields.filter((f) => !f.complete && !f.advisory);
  const advisoryGaps = fields.filter((f) => !f.complete && f.advisory);

  return {
    etDate: day,
    generatedAt: new Date().toISOString(),
    totalAlerts,
    spreadAlerts,
    bookSampledAlerts,
    fields,
    sideTables,
    gaps,
    advisoryGaps,
    allComplete:
      totalAlerts > 0 && gaps.length === 0 && sideTables.every((s) => s.populated || s.rowsToday > 0),
  };
}

async function buildSideTableReports(day: string): Promise<SideTableReport[]> {
  const out: SideTableReport[] = [];

  const count = async (table: string, where: ReturnType<typeof sql>): Promise<number | null> => {
    try {
      const exists: any = await db.execute(sql`SELECT to_regclass(${table}) IS NOT NULL AS ok`);
      if (!(exists.rows ?? exists)[0]?.ok) return null;
      const res: any = await db.execute(
        sql`SELECT count(*)::int AS n FROM ${sql.raw(table)} WHERE ${where}`,
      );
      return Number((res.rows ?? res)[0]?.n ?? 0);
    } catch {
      return null;
    }
  };

  const candidates = await count("scanner_candidates", sql`trade_date = ${day}`);
  const candidatesLinked = await count(
    "scanner_candidates",
    sql`trade_date = ${day} AND emitted_alert_id IS NOT NULL`,
  );
  out.push({
    table: "scanner_candidates",
    rowsToday: candidates ?? 0,
    linkedToAlerts: candidatesLinked,
    populated: (candidates ?? 0) > 0,
    note: candidates == null ? "table missing — run migrate:capture" : undefined,
  });

  const iv = await count("iv_history", sql`trade_date = ${day}`);
  out.push({
    table: "iv_history",
    rowsToday: iv ?? 0,
    linkedToAlerts: null,
    populated: (iv ?? 0) > 0,
    note: iv == null ? "table missing — run migrate:capture" : undefined,
  });

  const positions = await count("backtest_positions", sql`trade_date = ${day}`);
  out.push({
    table: "backtest_positions",
    rowsToday: positions ?? 0,
    linkedToAlerts: null,
    populated: (positions ?? 0) > 0,
  });

  return out;
}
