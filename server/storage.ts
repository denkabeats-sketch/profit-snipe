import { db } from "./db";
import { optionTrades, watchlist, tradeLogs, backtestPositions, type Watchlist, type InsertWatchlist, type TradeLog, type InsertTradeLog, type BacktestPosition, type InsertBacktestPosition } from "@shared/schema";
import type { OptionTradeResponse } from "@shared/routes";
import { desc, eq, and, sql } from "drizzle-orm";
import { optionTradeIsVisible } from "./option-trade-visible";
import { archiveAndDeleteRows, newArchiveBatchId } from "./row-archive";
import { notifyTradeFeedPersisted } from "./trade-feed-sync";
import { recordTradeInserted } from "./trades-feed-diagnostics";
import { contractPassesVolOiFilter, COND_GAMMA_MIN, COND_NOTIONAL_MIN, COND_BLOCK_MIN } from "@shared/scanner-filters";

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
    highGamma: gamma >= COND_GAMMA_MIN,
    highVolOI: contractPassesVolOiFilter({ volume, openInterest }),
    highNotional: notional >= COND_NOTIONAL_MIN,
    blockTrade: volume >= COND_BLOCK_MIN,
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
    return await db
      .select()
      .from(optionTrades)
      .where(optionTradeIsVisible())
      .orderBy(desc(optionTrades.timestamp))
      .limit(count);
  }

  async insertTrade(trade: typeof optionTrades.$inferInsert): Promise<OptionTradeResponse> {
    const volume = toNum(trade.volume);
    const openInterest = toNum(trade.openInterest);
    // Scanner already enforces the entry policy. Do not hard-reject here, or
    // storage can suppress valid alerts when live quote fields update between
    // scan-time and insert-time.
    if (!contractPassesVolOiFilter({ volume, openInterest })) {
      const symbol = String(trade.symbol ?? "UNKNOWN");
      const optionType = String(trade.optionType ?? "UNKNOWN");
      console.warn(
        `⚠️ Persisting ${symbol} ${optionType} despite V/OI miss (vol=${volume}, oi=${openInterest}); scanner accepted by score.`,
      );
    }

    const scannerHits = trade.filterHits != null ? Number(trade.filterHits) : NaN;
    if (!(Number.isFinite(scannerHits) && scannerHits >= ALERT_MIN_FILTER_HITS)) {
      const flags = getFilterFlags(trade);
      const hits = Object.values(flags).filter(Boolean).length;
      if (hits < ALERT_MIN_FILTER_HITS) {
        const symbol = String(trade.symbol ?? "UNKNOWN");
        const optionType = String(trade.optionType ?? "UNKNOWN");
        const failedConditions = Object.entries(flags)
          .filter(([, ok]) => !ok)
          .map(([name]) => name);
        console.warn(
          `🚫 BLOCKED ALERT ${symbol} ${optionType} — ${hits}/5 reason=not_all_conditions_met (min ${ALERT_MIN_FILTER_HITS})`,
          {
            filterHits: hits,
            failedConditions,
            ...flags,
          },
        );
        throw new Error(
          `Alert rejected: not_all_conditions_met (requires ${ALERT_MIN_FILTER_HITS}/5 conditions, got ${hits}/5)`,
        );
      }
    }
    const [inserted] = await db
      .insert(optionTrades)
      .values({ ...trade, archived: false })
      .returning();
    recordTradeInserted(Number(inserted.id));
    notifyTradeFeedPersisted();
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

  /** Routed through the row archive so no code path can hard-delete positions. */
  async clearBacktestPositions(tradeDate?: string): Promise<number> {
    const batchId = newArchiveBatchId("storage-clear-positions");
    const { deleted } = await archiveAndDeleteRows({
      table: "backtest_positions",
      batchId,
      reason: tradeDate
        ? `storage.clearBacktestPositions date=${tradeDate}`
        : "storage.clearBacktestPositions all",
      where: tradeDate ? sql`t.trade_date = ${tradeDate}` : undefined,
    });
    return deleted;
  }
}

export const storage = new DatabaseStorage();
