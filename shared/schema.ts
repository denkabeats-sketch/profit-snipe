import { pgTable, text, serial, integer, numeric, timestamp, boolean, unique } from "drizzle-orm/pg-core";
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
  /** Chain tape volume at emit (not OPTIONS_BOOK depth). */
  scanVolume: integer("scan_volume"),
  /** Max bid/ask stack from OPTIONS_BOOK at emit (contracts). */
  scanBookDepth: integer("scan_book_depth"),
  scanBookDepthSampled: boolean("scan_book_depth_sampled"),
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
