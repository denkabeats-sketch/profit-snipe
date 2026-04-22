import { useMemo } from "react";
import { Link } from "wouter";
import { Card, Badge, cn, Button } from "./ui-elements";
import { PLAN_LIMITS } from "@/lib/plans";
import { type OptionTradesListResponse } from "@shared/routes";
import {
  COND_GAMMA_MIN,
  contractPassesVolOiFilter,
  COND_NOTIONAL_MIN,
  COND_BLOCK_MIN,
  alertFilterHitCount,
} from "@shared/scanner-filters";
import { Zap, Star, StarOff, Lock } from "lucide-react";
import { useWatchlist } from "@/hooks/use-watchlist";
import { formatPriceDisplay, getBestDisplayPrice, hasCompletePricingData } from "@/lib/pricing-utils";

interface TradeTableProps {
  trades: OptionTradesListResponse;
  filterType: "ALL" | "CALL" | "PUT" | "WATCHLIST";
  plan?: "starter" | "pro" | "premium";
}

function formatTimeET(value: string | Date): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(value));
}

function formatLargeNotional(notional: number): string {
  if (!Number.isFinite(notional) || notional <= 0) return "$0";
  if (notional >= 1_000_000) return `$${(notional / 1_000_000).toFixed(2)}M`;
  if (notional >= 1_000) return `$${(notional / 1_000).toFixed(0)}k`;
  return `$${notional.toFixed(0)}`;
}

export function TradeTable({ trades, filterType, plan = "starter" }: TradeTableProps) {
  const { watchlist, addToWatchlist, removeFromWatchlist } = useWatchlist();
  const { visibleTrades, hiddenCount } = useMemo(() => {
    const qualified = (t: (typeof trades)[0]) => {
      const gamma = Number(t.gamma);
      const volume = Number(t.volume);
      const oi = Number(t.openInterest);
      const premium = Number(t.premium);
      const stockPrice = Number(t.stockPrice);
      const orbHigh = Number(t.openingHigh);
      const orbLow = Number(t.openingLow);
      const isCall = t.optionType.toUpperCase() === "CALL";
      const cOrb = stockPrice > 0 && orbHigh > 0 && orbLow > 0 && (isCall ? stockPrice > orbHigh : stockPrice < orbLow);
      const cGamma = gamma >= COND_GAMMA_MIN;
      const cVolOI = oi > 0 && volume / oi >= 0.8;
      const cNotional = volume * premium * 100 >= 75_000;
      const cBlock = volume >= 150;
      return [cOrb, cGamma, cVolOI, cNotional, cBlock].filter(Boolean).length >= 3;
    };
    const sorted = [...trades].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    let filtered = sorted.filter(qualified);
    if (filterType !== "ALL") {
      filtered = filterType === "WATCHLIST"
        ? filtered.filter(t => watchlist.some(w => w.symbol === t.symbol))
        : filtered.filter(t => t.optionType.toUpperCase() === filterType);
    }
    const limit = PLAN_LIMITS[plan].alertsVisible;
    return { visibleTrades: filtered.slice(0, limit), hiddenCount: Math.max(0, filtered.length - limit) };
  }, [trades, filterType, watchlist, plan]);

  const isWatched = (symbol: string) => watchlist.some(w => w.symbol === symbol);

  // Track which symbols have already appeared in the rendered list so we only
  // show the interactive star on the single most-recent row per symbol.
  const seenSymbols = new Set<string>();

  return (
    <Card className="flex flex-col overflow-hidden">
      <div className="overflow-x-auto flex-1">
        <table className="w-full min-w-[920px] text-left border-collapse">
          <thead>
            <tr className="border-b border-border/50 bg-muted/20 backdrop-blur-sm">
              <th className="px-2 sm:px-4 py-3 text-xs font-medium text-muted-foreground font-sans w-10"></th>
              <th className="px-2 sm:px-4 py-3 text-xs font-medium text-muted-foreground font-sans">Time</th>
              <th className="px-2 sm:px-4 py-3 text-xs font-medium text-muted-foreground font-sans whitespace-nowrap">Rank</th>
              <th className="px-2 sm:px-4 py-3 text-xs font-medium text-muted-foreground font-sans">Ticker</th>
              <th className="px-2 sm:px-4 py-3 text-xs font-medium text-muted-foreground font-sans text-right">Strike</th>
              <th className="px-2 sm:px-4 py-3 text-xs font-medium text-muted-foreground font-sans text-right">Premium</th>
              <th className="px-2 sm:px-4 py-3 text-xs font-medium text-muted-foreground font-sans text-right">Large $</th>
              <th className="px-2 sm:px-4 py-3 text-xs font-medium text-muted-foreground font-sans text-right">Volume</th>
              <th className="px-2 sm:px-4 py-3 text-xs font-medium text-muted-foreground font-sans text-right">OI</th>
              <th className="px-2 sm:px-4 py-3 text-xs font-medium text-muted-foreground font-sans text-right">IV</th>
              <th className="px-2 sm:px-4 py-3 text-xs font-medium text-muted-foreground font-sans text-right">Gamma</th>
            </tr>
          </thead>
          <tbody className="font-mono text-sm divide-y divide-white/5">
            {visibleTrades.length === 0 && hiddenCount === 0 ? (
              <tr>
                <td colSpan={11} className="px-4 py-8 text-center text-muted-foreground">
                  {filterType === "WATCHLIST" && watchlist.length === 0
                    ? "Star tickers using the ☆ icon to populate your watchlist feed."
                    : filterType === "WATCHLIST"
                    ? "No alerts yet for your watched tickers — new alerts fire every 15s."
                    : "No active trades matching filter."}
                </td>
              </tr>
            ) : (
              <>
              {visibleTrades.map((trade) => {
                const isFirstOccurrence = !seenSymbols.has(trade.symbol);
                seenSymbols.add(trade.symbol);

                const gamma     = Number(trade.gamma);
                const volume    = Number(trade.volume);
                const oi        = Number(trade.openInterest);
                const premium   = Number(trade.premium);
                const notional  = volume * premium * 100;
                const stockPrice  = Number(trade.stockPrice);
                const orbHigh   = Number(trade.openingHigh);
                const orbLow    = Number(trade.openingLow);
                const isCall    = trade.optionType.toUpperCase() === "CALL";

                // 5-condition scoring — UI thresholds mirror server COND_* values
                const cOrb        = stockPrice > 0 && orbHigh > 0 && orbLow > 0 && (isCall ? stockPrice > orbHigh : stockPrice < orbLow);
                const cGamma      = gamma >= COND_GAMMA_MIN;
                const cVolOI      = contractPassesVolOiFilter({ volume, openInterest: oi });
                const cNotional   = (volume * premium * 100) >= COND_NOTIONAL_MIN;
                const cBlock      = volume >= COND_BLOCK_MIN;
                const persistedHits = trade.filterHits != null && trade.filterHits !== undefined ? Number(trade.filterHits) : null;
                const totalHits =
                  persistedHits != null && Number.isFinite(persistedHits)
                    ? persistedHits
                    : alertFilterHitCount({
                        orbBreakout: cOrb,
                        gamma,
                        volume,
                        openInterest: oi,
                        premium,
                      });
                const allFive     = totalHits === 5;
                if (totalHits < 3) return null;

                const BADGES = [
                  { key: "ORB",  pass: cOrb,      color: "text-orange-400 border-orange-400/40 bg-orange-400/10",  dim: "text-muted-foreground/30 border-muted/20 bg-transparent" },
                  { key: "γ",    pass: cGamma,    color: "text-yellow-400 border-yellow-400/40 bg-yellow-400/10",  dim: "text-muted-foreground/30 border-muted/20 bg-transparent" },
                  { key: "V/OI", pass: cVolOI,    color: "text-blue-400   border-blue-400/40   bg-blue-400/10",    dim: "text-muted-foreground/30 border-muted/20 bg-transparent" },
                  { key: "$$$",  pass: cNotional, color: "text-green-400  border-green-400/40  bg-green-400/10",   dim: "text-muted-foreground/30 border-muted/20 bg-transparent" },
                  { key: "BLK",  pass: cBlock,    color: "text-purple-400 border-purple-400/40 bg-purple-400/10",  dim: "text-muted-foreground/30 border-muted/20 bg-transparent" },
                ] as const;

                return (
                  <tr
                    key={trade.id}
                    data-testid={`row-trade-${trade.id}`}
                    className={cn(
                      "transition-colors hover:bg-muted/40 cursor-pointer",
                      allFive && "bg-[hsl(var(--warning))]/5 hover:bg-[hsl(var(--warning))]/10"
                    )}
                    onClick={() => {
                      window.dispatchEvent(new CustomEvent('highlight-trade', { detail: trade }));
                      window.dispatchEvent(new CustomEvent('open-trade-details', { detail: trade }));
                    }}
                  >
                    <td className="px-2 sm:px-4 py-3" onClick={(e) => e.stopPropagation()}>
                      {isFirstOccurrence ? (
                        <Button
                          variant="ghost"
                          size="icon"
                          data-testid={`btn-watchlist-${trade.id}`}
                          title={isWatched(trade.symbol) ? `Unwatch ${trade.symbol}` : `Watch ${trade.symbol}`}
                          className="h-6 w-6 text-muted-foreground hover:text-yellow-500"
                          onClick={() => {
                            if (isWatched(trade.symbol)) {
                              removeFromWatchlist(trade.symbol);
                            } else {
                              addToWatchlist(trade.symbol);
                            }
                          }}
                        >
                          {isWatched(trade.symbol) ? (
                            <Star className="h-4 w-4 fill-yellow-500 text-yellow-500" />
                          ) : (
                            <StarOff className="h-4 w-4" />
                          )}
                        </Button>
                      ) : (
                        <div className="h-6 w-6 flex items-center justify-center">
                          {isWatched(trade.symbol) && (
                            <div className="w-1.5 h-1.5 rounded-full bg-yellow-500/50" title={`${trade.symbol} is watched`} />
                          )}
                        </div>
                      )}
                    </td>
                    <td className="px-2 sm:px-4 py-3 text-muted-foreground whitespace-nowrap">
                      {formatTimeET(trade.timestamp)}
                    </td>
                    <td className="px-2 sm:px-4 py-3 whitespace-nowrap">
                      {trade.rankScore != null && trade.rankLabel ? (
                        <span
                          className={cn(
                            "text-[10px] font-black font-mono px-1.5 py-0.5 rounded border",
                            trade.rankLabel === "A+"
                              ? "text-amber-300 border-amber-400/50 bg-amber-400/10"
                              : trade.rankLabel === "A"
                                ? "text-emerald-300 border-emerald-400/40 bg-emerald-400/10"
                                : "text-muted-foreground border-border/50 bg-muted/20",
                          )}
                          title="Live rank score (0–100)"
                        >
                          {trade.rankLabel} {trade.rankScore}
                        </span>
                      ) : (
                        <span className="text-muted-foreground/50 text-xs">—</span>
                      )}
                    </td>
                    <td className="px-2 sm:px-4 py-3 font-bold text-foreground">
                      <div className="flex items-center gap-2">
                        {trade.symbol}
                        {allFive && (
                          <div title="All 5 Conditions Met" className="text-[hsl(var(--warning))] box-glow rounded-full">
                            <Zap className="w-3 h-3" />
                          </div>
                        )}
                        <span
                          className={cn(
                            "text-[9px] font-black font-mono px-1.5 py-0.5 rounded border",
                            totalHits >= 3
                              ? "text-emerald-300 border-emerald-400/40 bg-emerald-400/10"
                              : "text-red-300 border-red-400/40 bg-red-400/10",
                          )}
                          title="Filters passed out of 5"
                        >
                          {totalHits}/5
                        </span>
                      </div>
                      <div className="flex items-center gap-0.5 mt-0.5">
                        {BADGES.map(b => (
                          <span
                            key={b.key}
                            className={cn(
                              "text-[9px] font-black uppercase tracking-tight border rounded px-1 py-0 leading-4 font-mono",
                              b.pass ? b.color : b.dim
                            )}
                          >
                            {b.key}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="px-2 sm:px-4 py-3 text-right font-medium">
                      ${Number(trade.strikePrice).toFixed(1)}
                    </td>
                    <td className="px-2 sm:px-4 py-3 text-right font-mono">
                      <div className="flex flex-col items-end gap-1">
                        <div className="flex items-center gap-1">
                          <span className={cn(
                            "text-xs font-bold px-1 py-0.5 rounded",
                            trade.tradeType === "BUY" 
                              ? "text-red-400 bg-red-400/10 border border-red-400/30" 
                              : "text-green-400 bg-green-400/10 border border-green-400/30"
                          )}>
                            {trade.tradeType === "BUY" ? "DEBIT" : "CREDIT"}
                          </span>
                          <span>
                            ${getBestDisplayPrice({
                              premium,
                              bidPrice: trade.bidPrice ? Number(trade.bidPrice) : null,
                              askPrice: trade.askPrice ? Number(trade.askPrice) : null,
                              markPrice: trade.markPrice ? Number(trade.markPrice) : null,
                              fillPrice: trade.fillPrice ? Number(trade.fillPrice) : null,
                              expectedPrice: trade.expectedPrice ? Number(trade.expectedPrice) : null,
                              tradeType: trade.tradeType as "BUY" | "SELL"
                            }).toFixed(2)}
                          </span>
                        </div>
                        {!hasCompletePricingData({
                          premium,
                          bidPrice: trade.bidPrice ? Number(trade.bidPrice) : null,
                          askPrice: trade.askPrice ? Number(trade.askPrice) : null,
                          markPrice: trade.markPrice ? Number(trade.markPrice) : null,
                          fillPrice: trade.fillPrice ? Number(trade.fillPrice) : null,
                          expectedPrice: trade.expectedPrice ? Number(trade.expectedPrice) : null,
                          tradeType: trade.tradeType as "BUY" | "SELL"
                        }) && (
                          <span className="text-[9px] text-muted-foreground italic">
                            Est. price
                          </span>
                        )}
                      </div>
                    </td>
                    <td className={cn("px-2 sm:px-4 py-3 text-right font-mono", cNotional && "text-emerald-300 font-bold")}>
                      {formatLargeNotional(notional)}
                    </td>
                    <td className={cn("px-2 sm:px-4 py-3 text-right", cBlock && "text-[hsl(var(--warning))] font-bold")}>
                      {volume.toLocaleString()}
                    </td>
                    <td className="px-2 sm:px-4 py-3 text-right text-muted-foreground">
                      {oi.toLocaleString()}
                    </td>
                    <td className="px-2 sm:px-4 py-3 text-right text-muted-foreground">
                      {(Number(trade.impliedVolatility) * 100).toFixed(1)}%
                    </td>
                    <td className={cn("px-2 sm:px-4 py-3 text-right", cGamma && "text-[hsl(var(--warning))] font-bold")}>
                      {gamma.toFixed(3)}
                    </td>
                  </tr>
                );
              })}
              {hiddenCount > 0 && (
                <tr>
                  <td colSpan={11} className="px-4 py-6 text-center">
                    <div className="flex flex-col items-center gap-2">
                      <div className="flex items-center gap-2 text-muted-foreground">
                        <Lock className="w-4 h-4" />
                        <span className="text-sm font-medium">{hiddenCount} more alert{hiddenCount !== 1 ? "s" : ""} hidden</span>
                      </div>
                      <Link href="/pricing">
                        <Button variant="outline" size="sm" className="gap-2">
                          <Lock className="w-3.5 h-3.5" />
                          Upgrade to see all
                        </Button>
                      </Link>
                    </div>
                  </td>
                </tr>
              )}
              </>
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
