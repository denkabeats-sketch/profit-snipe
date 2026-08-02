/**
 * Additive migration for the Phase 13–18 capture columns.
 *
 * Every statement is idempotent (`IF NOT EXISTS`) and additive: no column is dropped,
 * renamed, retyped, or backfilled, and no existing row is touched. Safe to re-run, and safe
 * to run against the live database while the scanner is up — new columns are nullable, so
 * existing inserts keep working whether or not this has run yet.
 *
 *   npx tsx script/migrate-capture-columns.ts
 */
import { sql } from "drizzle-orm";
import { db, pool } from "../server/db";

const OPTION_TRADE_COLUMNS: Array<[string, string]> = [
  // Pre-existing in some deployments; listed so every environment converges.
  ["scan_book_depth", "integer"],
  ["scan_book_depth_sampled", "boolean"],

  // Phase 13 — long-leg greeks and microstructure from the Schwab chain.
  ["leg_delta", "numeric"],
  ["leg_gamma", "numeric"],
  ["leg_theta", "numeric"],
  ["leg_vega", "numeric"],
  ["leg_rho", "numeric"],
  ["leg_bid", "numeric"],
  ["leg_ask", "numeric"],
  ["leg_mark", "numeric"],
  ["leg_bid_size", "integer"],
  ["leg_ask_size", "integer"],
  ["leg_spread", "numeric"],
  ["leg_spread_pct", "numeric"],
  ["leg_intrinsic_value", "numeric"],
  ["leg_extrinsic_value", "numeric"],
  ["leg_theoretical_value", "numeric"],
  ["leg_theoretical_volatility", "numeric"],
  ["leg_in_the_money", "boolean"],
  ["leg_occ_symbol", "text"],
  ["leg_days_to_expiration", "integer"],

  // Phase 13 — volatility regime.
  ["vix_level", "numeric"],
  ["vix_change_1d", "numeric"],
  ["vix_change_5d", "numeric"],
  ["vix_as_of", "text"],

  // Phase 13 — rank score components.
  ["rank_gamma_score", "numeric"],
  ["rank_filter_score", "numeric"],
  ["rank_notional_score", "numeric"],
  ["rank_vol_oi_score", "numeric"],
  ["rank_orb_score", "numeric"],
  ["rank_time_score", "numeric"],

  // Phase 13 — filter margins.
  ["gamma_actual", "numeric"],
  ["gamma_threshold", "numeric"],
  ["gamma_margin", "numeric"],
  ["vol_oi_actual", "numeric"],
  ["vol_oi_threshold", "numeric"],
  ["vol_oi_margin", "numeric"],
  ["block_volume_actual", "numeric"],
  ["block_volume_threshold", "numeric"],
  ["block_volume_margin", "numeric"],
  ["notional_actual", "numeric"],
  ["notional_threshold", "numeric"],
  ["notional_margin", "numeric"],
  ["orb_extension_actual", "numeric"],
  ["orb_extension_threshold", "numeric"],
  ["orb_extension_margin", "numeric"],

  // Phase 15 — opening range and breakout candle structure.
  ["orb_width", "numeric"],
  ["orb_width_pct", "numeric"],
  ["orb_volume", "numeric"],
  ["orb_bar_count", "integer"],
  ["orb_touches_high", "integer"],
  ["orb_touches_low", "integer"],
  ["breakout_bar_open", "numeric"],
  ["breakout_bar_high", "numeric"],
  ["breakout_bar_low", "numeric"],
  ["breakout_bar_close", "numeric"],
  ["breakout_bar_size", "numeric"],
  ["breakout_bar_size_pct", "numeric"],
  ["breakout_bar_volume", "numeric"],
  ["minutes_after_orb", "integer"],
  ["minutes_since_open_at_emit", "integer"],
  ["confirmation_bars_outside_orb", "integer"],
  ["confirmation_ticks_outside_orb", "integer"],

  // Phase 18 — short leg and spread geometry.
  ["short_leg_occ_symbol", "text"],
  ["short_leg_delta", "numeric"],
  ["short_leg_gamma", "numeric"],
  ["short_leg_theta", "numeric"],
  ["short_leg_vega", "numeric"],
  ["short_leg_rho", "numeric"],
  ["short_leg_iv", "numeric"],
  ["short_leg_bid", "numeric"],
  ["short_leg_ask", "numeric"],
  ["short_leg_mark", "numeric"],
  ["short_leg_volume", "integer"],
  ["short_leg_open_interest", "integer"],
  ["spread_width", "numeric"],
  ["spread_max_risk", "numeric"],
  ["spread_max_profit", "numeric"],
  ["spread_net_debit_mid", "numeric"],
];

async function main(): Promise<void> {
  let added = 0;
  for (const [name, type] of OPTION_TRADE_COLUMNS) {
    await db.execute(
      sql.raw(`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS ${name} ${type}`),
    );
    added++;
  }
  console.log(`option_trades: ${added} capture columns ensured`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS scanner_candidates (
      id serial PRIMARY KEY,
      scan_batch_id text NOT NULL,
      scan_at_ms numeric NOT NULL,
      trade_date text NOT NULL,
      symbol text NOT NULL,
      option_type text NOT NULL,
      selected boolean NOT NULL DEFAULT false,
      emitted_alert_id integer,
      reject_reason text,
      occ_symbol text,
      strike_price numeric,
      expiration_date text,
      days_to_expiration integer,
      premium numeric,
      bid numeric,
      ask numeric,
      mark numeric,
      bid_size integer,
      ask_size integer,
      spread numeric,
      spread_pct numeric,
      volume integer,
      open_interest integer,
      implied_volatility numeric,
      delta numeric,
      gamma numeric,
      theta numeric,
      vega numeric,
      rho numeric,
      intrinsic_value numeric,
      extrinsic_value numeric,
      theoretical_value numeric,
      in_the_money boolean,
      book_depth integer,
      notional_usd numeric,
      vol_oi_ratio numeric,
      filter_orb boolean,
      filter_gamma boolean,
      filter_vol_oi boolean,
      filter_notional boolean,
      filter_block boolean,
      filter_hits integer,
      flow_pick_score numeric,
      rank_score integer,
      rank_label text,
      stock_price numeric,
      opening_high numeric,
      opening_low numeric,
      orb_width_pct numeric,
      orb_extension_pct numeric,
      minutes_since_open integer,
      vix_level numeric,
      vix_change_1d numeric,
      vix_change_5d numeric,
      created_at timestamp NOT NULL DEFAULT now()
    )
  `);
  await db.execute(
    sql`CREATE INDEX IF NOT EXISTS scanner_candidates_batch_idx ON scanner_candidates (scan_batch_id)`,
  );
  await db.execute(
    sql`CREATE INDEX IF NOT EXISTS scanner_candidates_date_symbol_idx ON scanner_candidates (trade_date, symbol)`,
  );
  console.log("scanner_candidates: ensured");

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS iv_history (
      id serial PRIMARY KEY,
      symbol text NOT NULL,
      trade_date text NOT NULL,
      observed_at_ms numeric NOT NULL,
      occ_symbol text,
      option_type text,
      strike_price numeric,
      expiration_date text,
      days_to_expiration integer,
      implied_volatility numeric,
      atm_implied_volatility numeric,
      stock_price numeric,
      vix_level numeric,
      source text NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )
  `);
  await db.execute(
    sql`CREATE INDEX IF NOT EXISTS iv_history_symbol_date_idx ON iv_history (symbol, trade_date)`,
  );
  console.log("iv_history: ensured");

  // Snapshot target for admin destructive clears; see server/row-archive.ts.
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS archived_rows (
      id serial PRIMARY KEY,
      source_table text NOT NULL,
      source_id text NOT NULL,
      batch_id text NOT NULL,
      reason text NOT NULL,
      payload jsonb NOT NULL,
      restored_at timestamp,
      archived_at timestamp NOT NULL DEFAULT now()
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS archived_rows_batch_idx ON archived_rows (batch_id)`);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS archived_rows_table_idx ON archived_rows (source_table)`);
  console.log("archived_rows: ensured");

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS research_runs (
      id serial PRIMARY KEY,
      run_date text NOT NULL,
      window_days integer NOT NULL DEFAULT 90,
      sample_size integer NOT NULL,
      total_wins integer NOT NULL DEFAULT 0,
      total_losses integer NOT NULL DEFAULT 0,
      baseline_win_rate numeric,
      baseline_avg_return numeric,
      baseline_profit_factor numeric,
      variable_rankings jsonb NOT NULL,
      interaction_rankings jsonb NOT NULL,
      recommendations jsonb NOT NULL,
      validation_metrics jsonb NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )
  `);
  await db.execute(sql`CREATE INDEX IF NOT EXISTS research_runs_date_window_idx ON research_runs (run_date, window_days)`);
  console.log("research_runs: ensured");
}

main()
  .then(async () => {
    await pool.end();
    console.log("capture migration complete");
  })
  .catch(async (e) => {
    console.error("capture migration failed:", e);
    await pool.end();
    process.exit(1);
  });
