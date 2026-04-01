import { db } from "./db";
import { optionTrades, watchlist, tradeLogs, backtestPositions, type Watchlist, type InsertWatchlist, type TradeLog, type InsertTradeLog, type BacktestPosition, type InsertBacktestPosition } from "@shared/schema";
import type { OptionTradeResponse } from "@shared/routes";
import { desc, eq, and } from "drizzle-orm";
import { contractPassesVolOiFilter } from "@shared/scanner-filters";

const ALERT_GAMMA_MIN = 0.006;
const ALERT_NOTIONAL_MIN = 90_000;
const ALERT_BLOCK_MIN = 175;
const ALERT_MIN_FILTER_HITS = 3;

function toNum(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Tiny buffer: scanner stores spot/OR levels to 2 decimals; a real breakout can round equal. */
const ORB_ROUNDING_EPS = 0.0005;

function getFilterFlags(trade: typeof optionTrades.$inferInsert) {
  const stockPrice = toNum(trade.stockPrice);
  const openingHigh = toNum(trade.openingHigh);
  const openingLow = toNum(trade.openingLow);
  const optionType = String(trade.optionType ?? "").toUpperCase();
  const gamma = toNum(trade.gamma);
  const volume = toNum(trade.volume);
  const openInterest = toNum(trade.openInterest);
  const premium = toNum(trade.premium);
  const notional = volume * premium * 100;
  const hasOrbBounds = stockPrice > 0 && openingHigh > 0 && openingLow > 0;
  const orbBreakout =
    hasOrbBounds &&
    (optionType === "CALL"
      ? stockPrice + ORB_ROUNDING_EPS > openingHigh
      : optionType === "PUT"
        ? stockPrice - ORB_ROUNDING_EPS < openingLow
        : false);

  return {
    orbBreakout,
    highGamma: gamma >= ALERT_GAMMA_MIN,
    highVolOI: contractPassesVolOiFilter({ volume, openInterest }),
    highNotional: notional >= ALERT_NOTIONAL_MIN,
    blockTrade: volume >= ALERT_BLOCK_MIN,
  };
}

export interface IStorage {
  getLatestTrades(count: number): Promise<OptionTradeResponse[]>;
  insertTrade(trade: typeof optionTrades.$inferInsert): Promise<OptionTradeResponse>;
  getWatchlist(userId: number): Promise<Watchlist[]>;
  addToWatchlist(userId: number, symbol: string): Promise<Watchlist>;
  removeFromWatchlist(userId: number, symbol: string): Promise<void>;
  getTradeLogs(userId: number): Promise<TradeLog[]>;
  insertTradeLog(userId: number, log: Omit<InsertTradeLog, "userId">): Promise<TradeLog>;
  updateTradeLog(userId: number, id: number, update: { exitPrice: string; exitedAt: Date }): Promise<TradeLog>;
  deleteTradeLog(userId: number, id: number): Promise<void>;
  // Backtest
  insertBacktestPosition(pos: InsertBacktestPosition): Promise<BacktestPosition>;
  getOpenBacktestPositions(): Promise<BacktestPosition[]>;
  getBacktestPositionsByDate(date: string): Promise<BacktestPosition[]>;
  updateBacktestPosition(id: number, update: Partial<BacktestPosition>): Promise<BacktestPosition>;
  clearBacktestPositions(tradeDate?: string): Promise<number>;
}

export class DatabaseStorage implements IStorage {
  async getLatestTrades(count: number = 50): Promise<OptionTradeResponse[]> {
    return await db.select().from(optionTrades).orderBy(desc(optionTrades.timestamp)).limit(count);
  }

  async insertTrade(trade: typeof optionTrades.$inferInsert): Promise<OptionTradeResponse> {
    const volume = toNum(trade.volume);
    const openInterest = toNum(trade.openInterest);
    // Hard gate: reject any alert that fails the tightened V/OI flow integrity rules.
    // This prevents "OI > Volume" (and low-liquidity) signals from slipping through
    // via other 3-of-5 filters.
    if (!contractPassesVolOiFilter({ volume, openInterest })) {
      const symbol = String(trade.symbol ?? "UNKNOWN");
      const optionType = String(trade.optionType ?? "UNKNOWN");
      console.warn(
        `🚫 BLOCKED ALERT ${symbol} ${optionType} — V/OI flow gate failed (vol=${volume}, oi=${openInterest})`,
      );
      throw new Error(`Alert rejected: V/OI requirements not met`);
    }

    const scannerHits = trade.filterHits != null ? Number(trade.filterHits) : NaN;
    if (!(Number.isFinite(scannerHits) && scannerHits >= ALERT_MIN_FILTER_HITS)) {
      const flags = getFilterFlags(trade);
      const hits = Object.values(flags).filter(Boolean).length;
      if (hits < ALERT_MIN_FILTER_HITS) {
        const symbol = String(trade.symbol ?? "UNKNOWN");
        const optionType = String(trade.optionType ?? "UNKNOWN");
        console.warn(`🚫 BLOCKED ALERT ${symbol} ${optionType} — ${hits}/5 filters`, flags);
        throw new Error(
          `Alert rejected: requires at least ${ALERT_MIN_FILTER_HITS} flow filters, got ${hits}`,
        );
      }
    }
    const [inserted] = await db.insert(optionTrades).values(trade).returning();
    return inserted;
  }

  async getWatchlist(userId: number): Promise<Watchlist[]> {
    return await db.select().from(watchlist).where(eq(watchlist.userId, userId));
  }

  async addToWatchlist(userId: number, symbol: string): Promise<Watchlist> {
    const [inserted] = await db.insert(watchlist).values({ userId, symbol }).returning();
    return inserted;
  }

  async removeFromWatchlist(userId: number, symbol: string): Promise<void> {
    await db.delete(watchlist).where(and(eq(watchlist.userId, userId), eq(watchlist.symbol, symbol)));
  }

  async getTradeLogs(userId: number): Promise<TradeLog[]> {
    return await db.select().from(tradeLogs)
      .where(eq(tradeLogs.userId, userId))
      .orderBy(desc(tradeLogs.timestamp));
  }

  async insertTradeLog(userId: number, log: Omit<InsertTradeLog, "userId">): Promise<TradeLog> {
    const [inserted] = await db.insert(tradeLogs).values({ ...log, userId }).returning();
    return inserted;
  }

  async updateTradeLog(userId: number, id: number, update: { exitPrice: string; exitedAt: Date }): Promise<TradeLog> {
    const [updated] = await db.update(tradeLogs).set(update)
      .where(and(eq(tradeLogs.id, id), eq(tradeLogs.userId, userId)))
      .returning();
    if (!updated) throw new Error("Trade log not found or access denied");
    return updated;
  }

  async deleteTradeLog(userId: number, id: number): Promise<void> {
    await db.delete(tradeLogs).where(and(eq(tradeLogs.id, id), eq(tradeLogs.userId, userId)));
  }

  // --- Backtest ---

  async insertBacktestPosition(pos: InsertBacktestPosition): Promise<BacktestPosition> {
    const tradeDate = String(pos.tradeDate ?? "").slice(0, 10);
    const expiry = pos.expirationDate ? String(pos.expirationDate).slice(0, 10) : null;
    if (tradeDate && expiry && expiry < tradeDate) {
      console.warn(`⚠️ Rejecting impossible expiry: expiration_date ${expiry} < trade_date ${tradeDate} for ${pos.symbol}`);
      throw new Error(`Invalid: option cannot expire (${expiry}) before trade date (${tradeDate})`);
    }
    const [inserted] = await db.insert(backtestPositions).values(pos).returning();
    return inserted;
  }

  async getOpenBacktestPositions(): Promise<BacktestPosition[]> {
    return await db.select().from(backtestPositions).where(eq(backtestPositions.status, "OPEN"));
  }

  async getBacktestPositionsByDate(date: string): Promise<BacktestPosition[]> {
    return await db.select().from(backtestPositions)
      .where(eq(backtestPositions.tradeDate, date))
      .orderBy(desc(backtestPositions.entryTime));
  }

  async updateBacktestPosition(id: number, update: Partial<BacktestPosition>): Promise<BacktestPosition> {
    const [updated] = await db.update(backtestPositions).set(update as any).where(eq(backtestPositions.id, id)).returning();
    return updated;
  }

  async clearBacktestPositions(tradeDate?: string): Promise<number> {
    const deleted = tradeDate
      ? await db.delete(backtestPositions)
          .where(eq(backtestPositions.tradeDate, tradeDate))
          .returning({ id: backtestPositions.id })
      : await db.delete(backtestPositions).returning({ id: backtestPositions.id });
    return deleted.length;
  }
}

export const storage = new DatabaseStorage();
