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
} from "@shared/scanner-filters";
import { Zap, Star, StarOff, Lock } from "lucide-react";
import { useWatchlist } from "@/hooks/use-watchlist";
import { getBestDisplayPrice } from "@/lib/pricing-utils";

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
  const { visibleTrades, hiddenCount, receivedCount, filteredCount, firstSymbol } = useMemo(() => {
    const normalized = (trades ?? []).map((t: any) => ({
      ...t,
      symbol: t.symbol ?? t.ticker ?? "",
      optionType: t.optionType ?? t.option_type ?? "",
      rankScore: t.rankScore ?? t.rank_score ?? t.rank ?? null,
      filterHits: t.filterHits ?? t.filter_hits ?? null,
      scanNotionalUsd: t.scanNotionalUsd ?? t.scan_notional_usd ?? null,
      scanLegPremium: t.scanLegPremium ?? t.scan_leg_premium ?? null,
      openInterest: t.openInterest ?? t.open_interest ?? t.oi ?? 0,
      impliedVolatility: t.impliedVolatility ?? t.implied_volatility ?? t.iv ?? 0,
      timestamp: t.timestamp ?? t.created_at ?? t.createdAt ?? new Date().toISOString(),
    }));
    const sorted = [...normalized].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    let filtered = sorted;
    if (filterType !== "ALL") {
      filtered = filterType === "WATCHLIST"
        ? filtered.filter(t => watchlist.some(w => w.symbol === t.symbol))
        : filtered.filter(t => String(t.optionType ?? "").toUpperCase() === filterType);
    }
    const limit = PLAN_LIMITS[plan].alertsVisible;
    return {
      visibleTrades: filtered.slice(0, limit),
      hiddenCount: Math.max(0, filtered.length - limit),
      receivedCount: sorted.length,
      filteredCount: filtered.length,
      firstSymbol: sorted[0]?.symbol ?? "n/a",
    };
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
                const strategy  = String(trade.strategy ?? "SINGLE").toUpperCase();
                const spreadDebit = trade.spreadNetDebit != null ? Number(trade.spreadNetDebit) : NaN;
                const displayPrem =
                  strategy === "DEBIT_SPREAD" && Number.isFinite(spreadDebit) && spreadDebit > 0
                    ? spreadDebit
                    : premium;
                const contracts = Math.max(1, Number(trade.contracts ?? 1) || 1);
                const notionalPrem =
                  trade.scanLegPremium != null && Number(trade.scanLegPremium) > 0
                    ? Number(trade.scanLegPremium)
                    : premium;
                const notionalFromScan =
                  trade.scanNotionalUsd != null && Number(trade.scanNotionalUsd) > 0
                    ? Number(trade.scanNotionalUsd)
                    : NaN;
                const notional = Number.isFinite(notionalFromScan)
                  ? notionalFromScan
                  : volume * notionalPrem * 100;
                const stockPrice  = Number(trade.stockPrice);
                const orbHigh   = Number(trade.openingHigh);
                const orbLow    = Number(trade.openingLow);
                const isCall    = String(trade.optionType ?? "").toUpperCase() === "CALL";

                // 5-condition scoring — UI thresholds mirror server COND_* values
                const cOrb        = isCall ? stockPrice > orbHigh : stockPrice < orbLow;
                const cGamma      = gamma >= COND_GAMMA_MIN;
                const cVolOI      = contractPassesVolOiFilter({ volume, openInterest: oi });
                const cNotional   = notional >= COND_NOTIONAL_MIN;
                const cBlock      = volume >= COND_BLOCK_MIN;

                const BADGES = [
                  { key: "ORB",  pass: cOrb,      color: "text-orange-400 border-orange-400/40 bg-orange-400/10",  dim: "text-muted-foreground/30 border-muted/20 bg-transparent" },
                  { key: "γ",    pass: cGamma,    color: "text-yellow-400 border-yellow-400/40 bg-yellow-400/10",  dim: "text-muted-foreground/30 border-muted/20 bg-transparent" },
                  { key: "V/OI", pass: cVolOI,    color: "text-blue-400   border-blue-400/40   bg-blue-400/10",    dim: "text-muted-foreground/30 border-muted/20 bg-transparent" },
                  { key: "$$$",  pass: cNotional, color: "text-green-400  border-green-400/40  bg-green-400/10",   dim: "text-muted-foreground/30 border-muted/20 bg-transparent" },
                  { key: "BLK",  pass: cBlock,    color: "text-purple-400 border-purple-400/40 bg-purple-400/10",  dim: "text-muted-foreground/30 border-muted/20 bg-transparent" },
                ] as const;
                const serverHits =
                  trade.filterHits != null && Number.isFinite(Number(trade.filterHits))
                    ? Number(trade.filterHits)
                    : null;
                const totalHits = serverHits ?? BADGES.filter((b) => b.pass).length;
                const allFive     = totalHits === 5;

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
                            totalHits >= 5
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
                      ${Number(trade.strikePrice ?? 0).toFixed(1)}
                    </td>
                    <td className="px-2 sm:px-4 py-3 text-right font-mono">
                      <div className="flex flex-col items-end gap-1">
                        <div>
                          ${getBestDisplayPrice({
                          premium: displayPrem,
                          spreadNetDebit:
                            strategy === "DEBIT_SPREAD" && Number.isFinite(spreadDebit) && spreadDebit > 0
                              ? spreadDebit
                              : null,
                          bidPrice: trade.bidPrice ? Number(trade.bidPrice) : null,
                          askPrice: trade.askPrice ? Number(trade.askPrice) : null,
                          markPrice: trade.markPrice ? Number(trade.markPrice) : null,
                          fillPrice: trade.fillPrice ? Number(trade.fillPrice) : null,
                          expectedPrice: trade.expectedPrice ? Number(trade.expectedPrice) : null,
                          tradeType: String(trade.tradeType ?? "BUY").toUpperCase() === "SELL" ? "SELL" : "BUY"
                        }).toFixed(2)}
                        </div>
                        {strategy === "DEBIT_SPREAD" && (
                          <span className="text-[9px] text-purple-300 font-sans">spread net · {contracts}×</span>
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
              <tr>
                <td colSpan={11} className="px-4 py-2 text-[10px] text-muted-foreground/70 border-t border-border/30">
                  rows received: {receivedCount} | rows after filter: {filteredCount} | active tab: {filterType} | first symbol: {firstSymbol}
                  <span className="block text-[10px] text-muted-foreground/70 mt-0.5">
                    Ranked alerts only — Volume Distribution uses live Schwab chain + order book across all symbols.
                  </span>
                </td>
              </tr>
              </>
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
