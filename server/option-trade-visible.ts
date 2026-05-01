import { optionTrades } from "@shared/schema";
import { eq, isNull, or, type SQL } from "drizzle-orm";

/**
 * Admin "Clear Alerts" sets `option_trades.archived = true` (soft-hide).
 * All live paths that gate duplicates, capital, cooldowns, and UI listing must
 * exclude archived rows so clears do not orphan FK targets or starve the feed.
 */
export function optionTradeIsVisible(): SQL {
  return or(isNull(optionTrades.archived), eq(optionTrades.archived, false))!;
}
