import { pgTable, text, serial, integer, numeric, timestamp, boolean, unique, jsonb, index } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

export type PlanTier = "starter" | "pro" | "premium";

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  plan: text("plan"), // null = no plan, must pay; starter | pro | premium
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertUserSchema = createInsertSchema(users).omit({ id: true, createdAt: true });
export type User = typeof users.$inferSelect;
export type InsertUser = z.infer<typeof insertUserSchema>;

export const optionTrades = pgTable("option_trades", {
  id: serial("id").primaryKey(),
  symbol: text("symbol").notNull(),
  strikePrice: numeric("strike_price").notNull(),
  expirationDate: text("expiration_date").notNull(),
  optionType: text("option_type").notNull(), // CALL or PUT
  volume: integer("volume").notNull(),
  openInterest: integer("open_interest").notNull(),
  impliedVolatility: numeric("implied_volatility").notNull(),
  gamma: numeric("gamma").notNull(),
  premium: numeric("premium").notNull(),
  tradeType: text("trade_type").notNull(), // BUY or SELL
  strategy: text("strategy").default("SINGLE").notNull(),
  /** Short leg strike for debit/credit spread alerts (null for SINGLE). */
  shortStrikePrice: numeric("short_strike_price"),
  /** Net debit per share for debit spread alerts (null for SINGLE). */
  spreadNetDebit: numeric("spread_net_debit"),
  /** Contracts sized for daily deploy target ($1.5k–$2k). */
  contracts: integer("contracts").notNull().default(1),
  stockPrice: numeric("stock_price"),
  openingHigh: numeric("opening_high"),
  openingLow: numeric("opening_low"),
  /** Real Schwab pricing data */
  bidPrice: numeric("bid_price"), // Schwab bid price
  askPrice: numeric("ask_price"), // Schwab ask price
  markPrice: numeric("mark_price"), // Schwab mark price (if available)
  /** Execution data */
  fillPrice: numeric("fill_price"), // Actual fill price if executed
  expectedPrice: numeric("expected_price"), // Expected price for slippage calculation
  /** Snapshotted at alert generation (3–5); avoids live price ORB drift vs table. */
  filterHits: integer("filter_hits"),
  /** Single-leg premium used for notional filter at emit (not spread net debit). */
  scanLegPremium: numeric("scan_leg_premium"),
  /** Volume after book-depth enrichment at emit. */
  scanVolume: integer("scan_volume"),
  /** Open interest used by scanner at emit. */
  scanOpenInterest: integer("scan_open_interest"),
  /** Gamma used by scanner at emit. */
  scanGamma: numeric("scan_gamma"),
  /** Notional (scan_volume × scan_leg_premium × 100) at emit. */
  scanNotionalUsd: numeric("scan_notional_usd"),
  /** Per-filter boolean results at emit. */
  filterOrb: boolean("filter_orb"),
  filterGamma: boolean("filter_gamma"),
  filterVolOi: boolean("filter_vol_oi"),
  filterNotional: boolean("filter_notional"),
  filterBlock: boolean("filter_block"),
  /** JSON snapshot of computeLiveSignalScore inputs at emit. */
  rankInputsJson: text("rank_inputs_json"),
  /** Live rank layer only (0–100); null for legacy / backfilled rows. */
  rankScore: integer("rank_score"),
  rankLabel: text("rank_label"), // A+ | A | B
  /** Book depth sampled from the Schwab OPTIONS_BOOK stream at emit. */
  scanBookDepth: integer("scan_book_depth"),
  scanBookDepthSampled: boolean("scan_book_depth_sampled"),

  // ==========================================================================
  // CAPTURE-ONLY COLUMNS (Phase 13–18).
  //
  // Every column below this line is written at emit and read by nothing in the
  // live path. They exist so future analysis has the data Schwab already
  // returns. Adding a read of any of these to a filter, threshold, ranking, or
  // emit gate is a strategy change and must be treated as one.
  // ==========================================================================

  /** Long-leg greeks straight from the Schwab chain (includeQuotes=TRUE). */
  legDelta: numeric("leg_delta"),
  legGamma: numeric("leg_gamma"),
  legTheta: numeric("leg_theta"),
  legVega: numeric("leg_vega"),
  legRho: numeric("leg_rho"),
  /** Long-leg microstructure at emit. */
  legBid: numeric("leg_bid"),
  legAsk: numeric("leg_ask"),
  legMark: numeric("leg_mark"),
  legBidSize: integer("leg_bid_size"),
  legAskSize: integer("leg_ask_size"),
  legSpread: numeric("leg_spread"),
  legSpreadPct: numeric("leg_spread_pct"),
  /** Long-leg valuation fields from the chain. */
  legIntrinsicValue: numeric("leg_intrinsic_value"),
  legExtrinsicValue: numeric("leg_extrinsic_value"),
  legTheoreticalValue: numeric("leg_theoretical_value"),
  legTheoreticalVolatility: numeric("leg_theoretical_volatility"),
  legInTheMoney: boolean("leg_in_the_money"),
  /** OCC contract symbol + DTE as seen at emit (needed to re-quote a trade later). */
  legOccSymbol: text("leg_occ_symbol"),
  legDaysToExpiration: integer("leg_days_to_expiration"),

  /** Volatility regime at emit (Phase 11 found VIX 5d change was the only new signal). */
  vixLevel: numeric("vix_level"),
  vixChange1d: numeric("vix_change_1d"),
  vixChange5d: numeric("vix_change_5d"),
  vixAsOf: text("vix_as_of"),

  /** The six computeLiveSignalScore components behind rank_score. */
  rankGammaScore: numeric("rank_gamma_score"),
  rankFilterScore: numeric("rank_filter_score"),
  rankNotionalScore: numeric("rank_notional_score"),
  rankVolOiScore: numeric("rank_vol_oi_score"),
  rankOrbScore: numeric("rank_orb_score"),
  rankTimeScore: numeric("rank_time_score"),

  /** Filter margins — actual value, threshold, and distance for each of the five gates. */
  gammaActual: numeric("gamma_actual"),
  gammaThreshold: numeric("gamma_threshold"),
  gammaMargin: numeric("gamma_margin"),
  volOiActual: numeric("vol_oi_actual"),
  volOiThreshold: numeric("vol_oi_threshold"),
  volOiMargin: numeric("vol_oi_margin"),
  blockVolumeActual: numeric("block_volume_actual"),
  blockVolumeThreshold: numeric("block_volume_threshold"),
  blockVolumeMargin: numeric("block_volume_margin"),
  notionalActual: numeric("notional_actual"),
  notionalThreshold: numeric("notional_threshold"),
  notionalMargin: numeric("notional_margin"),
  orbExtensionActual: numeric("orb_extension_actual"),
  orbExtensionThreshold: numeric("orb_extension_threshold"),
  orbExtensionMargin: numeric("orb_extension_margin"),

  /** Opening-range structure (Phase 15) — previously only high/low survived. */
  orbWidth: numeric("orb_width"),
  orbWidthPct: numeric("orb_width_pct"),
  orbVolume: numeric("orb_volume"),
  orbBarCount: integer("orb_bar_count"),
  orbTouchesHigh: integer("orb_touches_high"),
  orbTouchesLow: integer("orb_touches_low"),
  /** The 5m bar that triggered the signal. */
  breakoutBarOpen: numeric("breakout_bar_open"),
  breakoutBarHigh: numeric("breakout_bar_high"),
  breakoutBarLow: numeric("breakout_bar_low"),
  breakoutBarClose: numeric("breakout_bar_close"),
  breakoutBarSize: numeric("breakout_bar_size"),
  breakoutBarSizePct: numeric("breakout_bar_size_pct"),
  breakoutBarVolume: numeric("breakout_bar_volume"),
  minutesAfterOrb: integer("minutes_after_orb"),
  minutesSinceOpenAtEmit: integer("minutes_since_open_at_emit"),
  confirmationBarsOutsideOrb: integer("confirmation_bars_outside_orb"),
  confirmationTicksOutsideOrb: integer("confirmation_ticks_outside_orb"),

  /** Short leg of the debit spread (Phase 18) — previously only the strike survived. */
  shortLegOccSymbol: text("short_leg_occ_symbol"),
  shortLegDelta: numeric("short_leg_delta"),
  shortLegGamma: numeric("short_leg_gamma"),
  shortLegTheta: numeric("short_leg_theta"),
  shortLegVega: numeric("short_leg_vega"),
  shortLegRho: numeric("short_leg_rho"),
  shortLegIv: numeric("short_leg_iv"),
  shortLegBid: numeric("short_leg_bid"),
  shortLegAsk: numeric("short_leg_ask"),
  shortLegMark: numeric("short_leg_mark"),
  shortLegVolume: integer("short_leg_volume"),
  shortLegOpenInterest: integer("short_leg_open_interest"),
  /** Spread geometry. */
  spreadWidth: numeric("spread_width"),
  spreadMaxRisk: numeric("spread_max_risk"),
  spreadMaxProfit: numeric("spread_max_profit"),
  spreadNetDebitMid: numeric("spread_net_debit_mid"),

  /** Soft-hide after admin "Clear Alerts"; row stays for audit / FK integrity. */
  archived: boolean("archived").notNull().default(false),
  timestamp: timestamp("timestamp").defaultNow().notNull(),
});

export const insertOptionTradeSchema = createInsertSchema(optionTrades).omit({ id: true, timestamp: true });

export const watchlist = pgTable("watchlist", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }).notNull(),
  symbol: text("symbol").notNull(),
}, (t) => ({ userSymbol: unique().on(t.userId, t.symbol) }));

export const insertWatchlistSchema = createInsertSchema(watchlist).omit({ id: true });
export type Watchlist = typeof watchlist.$inferSelect;
export type InsertWatchlist = z.infer<typeof insertWatchlistSchema>;

// Trade journal — records trades the user actually entered (scoped per user)
export const tradeLogs = pgTable("trade_logs", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),
  alertId: integer("alert_id"),                   // soft ref to option_trades.id
  symbol: text("symbol").notNull(),
  strikePrice: numeric("strike_price").notNull(),
  expirationDate: text("expiration_date").notNull(),
  optionType: text("option_type").notNull(),       // CALL or PUT
  chosenStrategy: text("chosen_strategy").notNull(), // SINGLE | CREDIT_SPREAD | DEBIT_SPREAD
  contracts: integer("contracts").notNull(),
  entryPrice: numeric("entry_price").notNull(),   // option price per share (the quoted premium, e.g. $1.43)
  exitPrice: numeric("exit_price"),               // option price per share at exit (null = still open)
  exitedAt: timestamp("exited_at"),               // when the exit was recorded
  notes: text("notes"),
  timestamp: timestamp("timestamp").defaultNow().notNull(),
});

export const insertTradeLogSchema = createInsertSchema(tradeLogs).omit({ id: true, timestamp: true });
export const updateTradeLogSchema = createInsertSchema(tradeLogs).pick({ exitPrice: true, exitedAt: true }).partial();
export type TradeLog = typeof tradeLogs.$inferSelect;
export type InsertTradeLog = z.infer<typeof insertTradeLogSchema>;
export type UpdateTradeLog = z.infer<typeof updateTradeLogSchema>;

// Backtest positions — stock trades auto-created from alerts, closed at +25% or EOD bell
export const backtestPositions = pgTable("backtest_positions", {
  id: serial("id").primaryKey(),
  alertId: integer("alert_id").notNull(),
  symbol: text("symbol").notNull(),
  direction: text("direction").notNull(),        // LONG | SHORT
  strategy: text("strategy").notNull(),          // SINGLE | DEBIT_SPREAD | CREDIT_SPREAD
  /** Short leg strike for spreads (null for SINGLE). Long leg remains `strike_price`. */
  shortStrikePrice: numeric("short_strike_price"),
  // Option repricing fields — kept for compatibility with historical modules; live engine
  // uses live Schwab option quotes for repricing where available, no internal pricing model.
  strikePrice: numeric("strike_price"),
  optionIV: numeric("option_iv"),
  expirationDate: text("expiration_date"),
  optionType: text("option_type"),               // CALL | PUT
  stockEntryPrice: numeric("stock_entry_price"), // stock price at alert time (for reference)
  entryPrice: numeric("entry_price").notNull(),  // option premium at entry
  currentPrice: numeric("current_price"),        // current option premium (repriced)
  exitPrice: numeric("exit_price"),
  entryTime: timestamp("entry_time").defaultNow().notNull(),
  exitTime: timestamp("exit_time"),
  exitReason: text("exit_reason"),               // PROFIT_TARGET | EOD
  pnlPct: numeric("pnl_pct"),
  status: text("status").notNull().default("OPEN"), // OPEN | CLOSED
  tradeDate: text("trade_date").notNull(),       // YYYY-MM-DD ET
});

export const insertBacktestPositionSchema = createInsertSchema(backtestPositions).omit({ id: true, entryTime: true });
export type BacktestPosition = typeof backtestPositions.$inferSelect;
export type InsertBacktestPosition = z.infer<typeof insertBacktestPositionSchema>;

/**
 * Append-only snapshot of every row an admin destructive action removes.
 *
 * Written inside the same transaction as the delete, so a row cannot leave the live tables
 * without landing here first. `payload` is the whole row as JSONB (`to_jsonb`), which means
 * new columns are captured automatically — a column-per-column mirror table would silently
 * stop preserving fields the moment the schema grows.
 *
 * Nothing reads this in the live path; it exists purely so a destructive click is reversible.
 */
export const archivedRows = pgTable(
  "archived_rows",
  {
    id: serial("id").primaryKey(),
    /** Source table the row came from, e.g. "option_trades". */
    sourceTable: text("source_table").notNull(),
    /** Primary key of the row in its source table (text so both serial and text PKs fit). */
    sourceId: text("source_id").notNull(),
    /** Groups every row removed by a single admin action. */
    batchId: text("batch_id").notNull(),
    /** Which endpoint/action removed it, plus any scope such as a trade date. */
    reason: text("reason").notNull(),
    payload: jsonb("payload").notNull(),
    restoredAt: timestamp("restored_at"),
    archivedAt: timestamp("archived_at").defaultNow().notNull(),
  },
  (t) => ({
    batchIdx: index("archived_rows_batch_idx").on(t.batchId),
    tableIdx: index("archived_rows_table_idx").on(t.sourceTable),
  }),
);

export type ArchivedRow = typeof archivedRows.$inferSelect;

/**
 * Daily snapshot of the research engine output (Phase 23 — continuous learning).
 *
 * One row per ET day per analysis window. Nothing here is read by the scanner.
 * Accumulating runs lets Phase 24 stability analysis detect when relationships
 * strengthen, weaken, or disappear over time.
 */
export const researchRuns = pgTable(
  "research_runs",
  {
    id: serial("id").primaryKey(),
    /** ET calendar date the run was taken (YYYY-MM-DD). */
    runDate: text("run_date").notNull(),
    windowDays: integer("window_days").notNull().default(90),
    sampleSize: integer("sample_size").notNull(),
    totalWins: integer("total_wins").notNull().default(0),
    totalLosses: integer("total_losses").notNull().default(0),
    baselineWinRate: numeric("baseline_win_rate"),
    baselineAvgReturn: numeric("baseline_avg_return"),
    baselineProfitFactor: numeric("baseline_profit_factor"),
    /** Compact ranked list: id, label, rank, predictivePower, auc, mi, confidence. */
    variableRankings: jsonb("variable_rankings").notNull(),
    /** Compact ranked interactions: varA, varB, rank, power, lift, fisherP. */
    interactionRankings: jsonb("interaction_rankings").notNull(),
    /** Filter candidates with validation summary — never activated. */
    recommendations: jsonb("recommendations").notNull(),
    /** Aggregate validation metrics for the run. */
    validationMetrics: jsonb("validation_metrics").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    dateWindowIdx: index("research_runs_date_window_idx").on(t.runDate, t.windowDays),
  }),
);

export type ResearchRun = typeof researchRuns.$inferSelect;
export type InsertResearchRun = typeof researchRuns.$inferInsert;

/**
 * Every contract the scanner looked at and did not trade (Phase 14).
 *
 * Write-only observability table. Nothing in the live path reads it. It exists so the
 * counterfactual question — "were the contracts we skipped better than the ones we took?" —
 * becomes answerable. Rows are inserted after the scan decision is already final, so a
 * failure here cannot affect trade selection.
 */
export const scannerCandidates = pgTable("scanner_candidates", {
  id: serial("id").primaryKey(),
  /** Groups every candidate produced by one scanner tick for one symbol+direction. */
  scanBatchId: text("scan_batch_id").notNull(),
  scanAtMs: numeric("scan_at_ms").notNull(),
  tradeDate: text("trade_date").notNull(),
  symbol: text("symbol").notNull(),
  optionType: text("option_type").notNull(),
  /** Set when this candidate is the one that became an alert. */
  selected: boolean("selected").notNull().default(false),
  emittedAlertId: integer("emitted_alert_id"),
  /** First stage that excluded this contract; null when it was selected. */
  rejectReason: text("reject_reason"),

  occSymbol: text("occ_symbol"),
  strikePrice: numeric("strike_price"),
  expirationDate: text("expiration_date"),
  daysToExpiration: integer("days_to_expiration"),
  premium: numeric("premium"),
  bid: numeric("bid"),
  ask: numeric("ask"),
  mark: numeric("mark"),
  bidSize: integer("bid_size"),
  askSize: integer("ask_size"),
  spread: numeric("spread"),
  spreadPct: numeric("spread_pct"),
  volume: integer("volume"),
  openInterest: integer("open_interest"),
  impliedVolatility: numeric("implied_volatility"),
  delta: numeric("delta"),
  gamma: numeric("gamma"),
  theta: numeric("theta"),
  vega: numeric("vega"),
  rho: numeric("rho"),
  intrinsicValue: numeric("intrinsic_value"),
  extrinsicValue: numeric("extrinsic_value"),
  theoreticalValue: numeric("theoretical_value"),
  inTheMoney: boolean("in_the_money"),
  bookDepth: integer("book_depth"),

  /** Filter outcome for this specific contract. */
  notionalUsd: numeric("notional_usd"),
  volOiRatio: numeric("vol_oi_ratio"),
  filterOrb: boolean("filter_orb"),
  filterGamma: boolean("filter_gamma"),
  filterVolOi: boolean("filter_vol_oi"),
  filterNotional: boolean("filter_notional"),
  filterBlock: boolean("filter_block"),
  filterHits: integer("filter_hits"),
  flowPickScore: numeric("flow_pick_score"),
  rankScore: integer("rank_score"),
  rankLabel: text("rank_label"),

  /** Context shared by every candidate in the batch. */
  stockPrice: numeric("stock_price"),
  openingHigh: numeric("opening_high"),
  openingLow: numeric("opening_low"),
  orbWidthPct: numeric("orb_width_pct"),
  orbExtensionPct: numeric("orb_extension_pct"),
  minutesSinceOpen: integer("minutes_since_open"),
  vixLevel: numeric("vix_level"),
  vixChange1d: numeric("vix_change_1d"),
  vixChange5d: numeric("vix_change_5d"),

  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type ScannerCandidate = typeof scannerCandidates.$inferSelect;
export type InsertScannerCandidate = typeof scannerCandidates.$inferInsert;

/**
 * Implied-volatility time series (Phase 16).
 *
 * IV Rank and IV Percentile cannot be backfilled from any available API — they require
 * accumulated history of the contract's own IV. This table starts that clock. Write-only.
 */
export const ivHistory = pgTable("iv_history", {
  id: serial("id").primaryKey(),
  symbol: text("symbol").notNull(),
  tradeDate: text("trade_date").notNull(),
  observedAtMs: numeric("observed_at_ms").notNull(),
  /** null for a symbol-level (ATM) observation. */
  occSymbol: text("occ_symbol"),
  optionType: text("option_type"),
  strikePrice: numeric("strike_price"),
  expirationDate: text("expiration_date"),
  daysToExpiration: integer("days_to_expiration"),
  impliedVolatility: numeric("implied_volatility"),
  /** IV of the strike nearest spot for this symbol/expiry at observation time. */
  atmImpliedVolatility: numeric("atm_implied_volatility"),
  stockPrice: numeric("stock_price"),
  vixLevel: numeric("vix_level"),
  /** "emit" = recorded because an alert fired; "sample" = periodic chain sample. */
  source: text("source").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type IvHistoryRow = typeof ivHistory.$inferSelect;
export type InsertIvHistory = typeof ivHistory.$inferInsert;

// Broker paper-order ledger (persistent simulated fills linked to alert rows)
export const brokerPaperOrders = pgTable("broker_paper_orders", {
  id: text("id").primaryKey(),
  userId: integer("user_id").notNull(),
  symbol: text("symbol").notNull(),
  side: text("side").notNull(),                 // BUY | SELL
  quantity: integer("quantity").notNull(),
  orderType: text("order_type").notNull(),      // MARKET | LIMIT
  limitPrice: numeric("limit_price"),
  status: text("status").notNull().default("FILLED"),
  fillPrice: numeric("fill_price").notNull(),
  sourceAlertId: integer("source_alert_id").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
