import { useMemo, useState } from "react";
import { Card, cn, Badge } from "./ui-elements";
import { type OptionTradesListResponse } from "@shared/routes";
import { TrendingUp, BarChart2, AlertTriangle, Activity, ArrowUpRight, ArrowDownRight, Zap } from "lucide-react";
import { format } from "date-fns";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

interface DashboardStatsProps {
  trades: OptionTradesListResponse;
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

export function DashboardStats({ trades }: DashboardStatsProps) {
  const [gammaDialogOpen, setGammaDialogOpen] = useState(false);

  const stats = useMemo(() => {
    let totalVolume = 0;
    let callVolume = 0;
    let putVolume = 0;
    let highGammaCount = 0;
    const symbolVolumes: Record<string, number> = {};
    const breakouts: Record<string, "ABOVE" | "BELOW" | "INSIDE"> = {};

    trades.forEach((t) => {
      const vol = Number(t.volume) || 0;
      const gamma = Number(t.gamma) || 0;
      
      totalVolume += vol;
      
      if (t.optionType.toUpperCase() === "CALL") {
        callVolume += vol;
      } else {
        putVolume += vol;
      }

      if (gamma > 0.05) {
        highGammaCount++;
      }

      symbolVolumes[t.symbol] = (symbolVolumes[t.symbol] || 0) + vol;

      if (t.stockPrice && t.openingHigh && t.openingLow) {
        const cur = Number(t.stockPrice);
        const high = Number(t.openingHigh);
        const low = Number(t.openingLow);
        if (cur > high) breakouts[t.symbol] = "ABOVE";
        else if (cur < low) breakouts[t.symbol] = "BELOW";
        else breakouts[t.symbol] = "INSIDE";
      }
    });

    const sortedSymbols = Object.entries(symbolVolumes).sort((a, b) => b[1] - a[1]);
    const mostActiveSymbol = sortedSymbols[0];
    
    const callRatio = totalVolume > 0 ? (callVolume / totalVolume) * 100 : 50;

    return {
      totalVolume,
      callRatio,
      highGammaCount,
      mostActiveSymbol: mostActiveSymbol ? mostActiveSymbol[0] : "-",
      mostActiveVolume: mostActiveSymbol ? mostActiveSymbol[1] : 0,
      breakouts,
      topBreakouts: sortedSymbols.slice(0, 3).map(([sym]) => ({ symbol: sym, status: breakouts[sym] || "INSIDE" }))
    };
  }, [trades]);

  const highGammaTrades = useMemo(() =>
    [...trades]
      .filter(t => Number(t.gamma) > 0.05)
      .sort((a, b) => Number(b.gamma) - Number(a.gamma)),
    [trades]
  );

  function openTradeDetail(trade: OptionTradesListResponse[number]) {
    setGammaDialogOpen(false);
    setTimeout(() => {
      window.dispatchEvent(new CustomEvent("highlight-trade", { detail: trade }));
      window.dispatchEvent(new CustomEvent("open-trade-details", { detail: trade }));
    }, 120);
  }

  return (
    <>
      <div className="flex flex-col gap-4 mb-6">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
          <Card className="p-3 sm:p-5 relative overflow-hidden group">
            <div className="absolute top-0 right-0 p-4 opacity-20 group-hover:opacity-40 transition-opacity group-hover:scale-110 duration-500">
              <Activity className="w-12 h-12 text-primary" />
            </div>
            <p className="text-xs sm:text-sm font-medium text-muted-foreground">Total Volume</p>
            <div className="mt-2 flex items-baseline gap-2">
              <h2 className="text-xl sm:text-3xl font-display font-bold text-foreground">
                {stats.totalVolume.toLocaleString()}
              </h2>
            </div>
          </Card>

          <Card className="p-3 sm:p-5 relative overflow-hidden group">
            <div className="absolute top-0 right-0 p-4 opacity-20 group-hover:opacity-40 transition-opacity group-hover:scale-110 duration-500">
              <BarChart2 className="w-12 h-12 text-foreground" />
            </div>
            <p className="text-xs sm:text-sm font-medium text-muted-foreground mb-2 sm:mb-3">Call / Put Ratio</p>
            <div className="flex items-end justify-between mb-2">
              <span className="text-lg sm:text-2xl font-display font-bold text-[hsl(var(--success))]">
                {stats.callRatio.toFixed(1)}% <span className="text-sm text-muted-foreground font-sans">C</span>
              </span>
              <span className="text-lg sm:text-2xl font-display font-bold text-[hsl(var(--danger))]">
                {(100 - stats.callRatio).toFixed(1)}% <span className="text-sm text-muted-foreground font-sans">P</span>
              </span>
            </div>
            <div className="w-full h-2 rounded-full overflow-hidden flex bg-muted">
              <div className="h-full bg-[hsl(var(--success))]" style={{ width: `${stats.callRatio}%` }} />
              <div className="h-full bg-[hsl(var(--danger))]" style={{ width: `${100 - stats.callRatio}%` }} />
            </div>
          </Card>

          <Card
            data-testid="card-high-gamma-alerts"
            className={cn(
              "p-3 sm:p-5 relative overflow-hidden group cursor-pointer transition-all",
              stats.highGammaCount > 0
                ? "hover:border-[hsl(var(--warning))]/60 hover:bg-[hsl(var(--warning))]/5"
                : "hover:border-border"
            )}
            onClick={() => stats.highGammaCount > 0 && setGammaDialogOpen(true)}
          >
            <div className="absolute top-0 right-0 p-4 opacity-20 group-hover:opacity-40 transition-opacity group-hover:scale-110 duration-500">
              <AlertTriangle className="w-12 h-12 text-[hsl(var(--warning))]" />
            </div>
            <p className="text-xs sm:text-sm font-medium text-muted-foreground">High Gamma Alerts</p>
            <div className="mt-2 flex items-baseline gap-2">
              <h2 className={cn("text-xl sm:text-3xl font-display font-bold", stats.highGammaCount > 0 && "text-[hsl(var(--warning))] text-glow")}>
                {stats.highGammaCount}
              </h2>
              {stats.highGammaCount > 0 && (
                <span className="text-xs text-[hsl(var(--warning))]/70 font-mono">click to view</span>
              )}
            </div>
          </Card>

          <Card className="p-3 sm:p-5 relative overflow-hidden group">
            <div className="absolute top-0 right-0 p-4 opacity-20 group-hover:opacity-40 transition-opacity group-hover:scale-110 duration-500">
              <TrendingUp className="w-12 h-12 text-primary" />
            </div>
            <p className="text-xs sm:text-sm font-medium text-muted-foreground">Most Active Symbol</p>
            <div className="mt-2 flex items-baseline gap-3">
              <h2 className="text-xl sm:text-3xl font-display font-bold text-foreground">{stats.mostActiveSymbol}</h2>
              <span className="text-xs sm:text-sm font-mono text-muted-foreground">{stats.mostActiveVolume.toLocaleString()} vol</span>
            </div>
          </Card>
        </div>

        <Card className="p-3 sm:p-4 bg-primary/5 border-primary/20">
          <div className="flex flex-col gap-2 sm:gap-3">
            <div className="flex items-center gap-2">
              <Zap className="w-4 h-4 text-primary" />
              <span className="text-xs sm:text-sm font-semibold uppercase tracking-wider">30-Min Opening Range Breakouts</span>
            </div>
            <div className="flex gap-2 sm:gap-4 overflow-x-auto">
              {stats.topBreakouts.map((b) => (
                <div key={b.symbol} className="flex items-center gap-2 px-2 sm:px-3 py-1 bg-card rounded-md border border-border whitespace-nowrap">
                  <span className="text-xs font-bold font-mono">{b.symbol}</span>
                  {b.status === "ABOVE" ? (
                    <Badge variant="success" className="gap-1 h-5 text-[10px]"><ArrowUpRight className="w-3 h-3" /> BREAKOUT</Badge>
                  ) : b.status === "BELOW" ? (
                    <Badge variant="danger" className="gap-1 h-5 text-[10px]"><ArrowDownRight className="w-3 h-3" /> BREAKDOWN</Badge>
                  ) : (
                    <Badge variant="outline" className="h-5 text-[10px]">INSIDE RANGE</Badge>
                  )}
                </div>
              ))}
            </div>
          </div>
        </Card>
      </div>

      <Dialog open={gammaDialogOpen} onOpenChange={setGammaDialogOpen}>
        <DialogContent className="w-[calc(100vw-1rem)] sm:w-auto max-w-2xl max-h-[90vh] overflow-hidden flex flex-col p-3 sm:p-6">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-[hsl(var(--warning))]">
              <AlertTriangle className="w-5 h-5" />
              High Gamma Alerts
              <Badge className="bg-[hsl(var(--warning))]/20 text-[hsl(var(--warning))] border-none ml-1">
                {highGammaTrades.length} trades
              </Badge>
            </DialogTitle>
            <p className="text-xs text-muted-foreground mt-1">
              Options with gamma &gt; 0.05 — short-dated, near ATM. High pin risk and rapid delta changes near expiry. Click any row to see full strategy breakdown.
            </p>
          </DialogHeader>

          <div className="overflow-y-auto flex-1 sm:-mx-6 sm:px-6">
            {highGammaTrades.length === 0 ? (
              <div className="py-12 text-center text-muted-foreground text-sm">
                No high gamma trades detected yet.
              </div>
            ) : (
              <div className="overflow-x-auto">
              <table className="w-full min-w-[680px] text-left border-collapse font-mono text-sm">
                <thead className="sticky top-0 bg-background z-10">
                  <tr className="border-b border-border/50">
                    <th className="py-2 pr-4 text-xs font-medium text-muted-foreground font-sans">Time</th>
                    <th className="py-2 pr-4 text-xs font-medium text-muted-foreground font-sans">Ticker</th>
                    <th className="py-2 pr-4 text-xs font-medium text-muted-foreground font-sans">Contract</th>
                    <th className="py-2 pr-4 text-xs font-medium text-muted-foreground font-sans">Expiry</th>
                    <th className="py-2 pr-4 text-xs font-medium text-muted-foreground font-sans text-right">Gamma</th>
                    <th className="py-2 pr-4 text-xs font-medium text-muted-foreground font-sans text-right">Vol</th>
                    <th className="py-2 text-xs font-medium text-muted-foreground font-sans text-right">Premium</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {highGammaTrades.map((trade) => {
                    const isBullish =
                      (trade.optionType === "CALL" && trade.tradeType === "BUY") ||
                      (trade.optionType === "PUT" && trade.tradeType === "SELL");
                    const gamma = Number(trade.gamma);
                    return (
                      <tr
                        key={trade.id}
                        data-testid={`row-gamma-alert-${trade.id}`}
                        className="hover:bg-[hsl(var(--warning))]/10 cursor-pointer transition-colors"
                        onClick={() => openTradeDetail(trade)}
                      >
                        <td className="py-3 pr-4 text-muted-foreground text-xs">
                          {formatTimeET(trade.timestamp)}
                        </td>
                        <td className="py-3 pr-4 font-bold text-white">{trade.symbol}</td>
                        <td className="py-3 pr-4">
                          <div className="flex items-center gap-1.5">
                            <Badge
                              variant={trade.optionType === "CALL" ? "success" : "danger"}
                              className="text-[10px] h-4 px-1.5"
                            >
                              {trade.optionType}
                            </Badge>
                            <span className="text-white">${Number(trade.strikePrice) % 1 === 0 ? Number(trade.strikePrice).toFixed(0) : Number(trade.strikePrice).toFixed(2)}</span>
                            <span className={cn("text-[10px] font-bold", isBullish ? "text-[hsl(var(--success))]" : "text-[hsl(var(--danger))]")}>
                              {trade.tradeType}
                            </span>
                          </div>
                        </td>
                        <td className="py-3 pr-4 text-muted-foreground text-xs">
                          {format(new Date(trade.expirationDate + "T12:00:00"), "MMM d")}
                        </td>
                        <td className="py-3 pr-4 text-right">
                          <span className={cn(
                            "font-bold",
                            gamma > 0.08 ? "text-rose-400" : "text-[hsl(var(--warning))]"
                          )}>
                            {gamma.toFixed(3)}
                          </span>
                        </td>
                        <td className="py-3 pr-4 text-right text-white">
                          {Number(trade.volume).toLocaleString()}
                        </td>
                        <td className="py-3 text-right text-[hsl(var(--success))]">
                          ${Number(trade.premium).toFixed(2)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
