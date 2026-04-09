import { useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui-elements";
import { History, TrendingUp, TrendingDown, BarChart2, Loader2, Play } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";

interface HistoricalTrade {
  symbol: string;
  date: string;
  direction: "LONG" | "SHORT";
  optionType: "CALL" | "PUT";
  strikePrice: number;
  expirationDate: string;
  entryPrice: number;
  exitPrice: number;
  stockEntryPrice: number;
  breakPct: number;
  iv: number;
  pnlPct: number;
  exitReason: "PROFIT_TARGET" | "STOP_LOSS" | "MAX_HOLD";
}

interface BacktestResult {
  trades: HistoricalTrade[];
  totalTrades: number;
  wins: number;
  losses: number;
  eodFlat: number;
  winRate: number;
  avgWinPct: number;
  avgLossPct: number;
  profitFactor: number;
  totalDollarPnl: number;
  totalInvestedDollar?: number;
  investedByDate?: Record<string, number>;
  symbolsProcessed: number;
  dateRange: { from: string; to: string };
  monthsBack: number;
  minTradesRequiredPerSymbol?: number;
  backtestSampleValid?: boolean;
  symbolsBelowMinimum?: string[];
  perSymbol?: Record<string, { trades: number; wins: number; losses: number; flat: number; winRate: number; avgWinPct: number }>;
}

interface Props {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}

const OPTION_MULTIPLIER = 100;

function debitOneContract(entryPremium: number): number {
  return Number.isFinite(entryPremium) && entryPremium > 0 ? entryPremium * OPTION_MULTIPLIER : 0;
}

function formatInvested(n: number): string {
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

function pnlColor(pnl: number) {
  if (pnl >= 15) return "text-emerald-400";
  if (pnl > 0)   return "text-green-400";
  if (pnl < 0)   return "text-red-400";
  return "text-muted-foreground";
}

export function HistoricalBacktest({ open, onOpenChange }: Props) {
  const [months, setMonths] = useState(24);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<BacktestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const PAGE_SIZE = 50;

  async function runBacktest() {
    setRunning(true);
    setError(null);
    setResult(null);
    setPage(0);
    try {
      const data = await apiRequest("POST", `/api/backtest/historical?months=${months}`);
      const startJson = await data.json();
      if (startJson.message && startJson.status === undefined) {
        setError(startJson.message);
        return;
      }
      if (startJson.status === "error" && startJson.error) {
        setError(String(startJson.error));
        return;
      }

      let polls = 0;
      const maxPolls = 400;
      const poll = async (): Promise<void> => {
        if (++polls > maxPolls) {
          setError("Backtest timed out — check server logs or try again.");
          return;
        }
        const stRes = await fetch("/api/backtest/historical/status", { credentials: "include" });
        if (!stRes.ok) {
          const t = await stRes.text();
          throw new Error(t || stRes.statusText);
        }
        const st = await stRes.json();
        if (st.status === "done" && st.result) {
          setResult(st.result);
          return;
        }
        if (st.status === "error") {
          setError(st.error ? String(st.error) : "Backtest failed");
          return;
        }
        await new Promise((r) => setTimeout(r, 1500));
        return poll();
      };

      await poll();
    } catch (e: any) {
      setError(e.message ?? "Unknown error");
    } finally {
      setRunning(false);
    }
  }

  const pagedTrades = result ? result.trades.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE) : [];
  const totalPages = result ? Math.ceil(result.trades.length / PAGE_SIZE) : 0;

  const investedTotalHist = result
    ? (result.totalInvestedDollar != null && Number.isFinite(result.totalInvestedDollar)
        ? result.totalInvestedDollar
        : result.trades.reduce((s, t) => s + debitOneContract(t.entryPrice), 0))
    : 0;
  const investedByDateHist: Record<string, number> = result
    ? (result.investedByDate && Object.keys(result.investedByDate).length > 0
        ? result.investedByDate
        : result.trades.reduce((acc, t) => {
            acc[t.date] = (acc[t.date] ?? 0) + debitOneContract(t.entryPrice);
            return acc;
          }, {} as Record<string, number>))
    : {};
  const investedDayRowsHist = Object.entries(investedByDateHist)
    .map(([date, invested]) => ({
      date,
      invested,
      count: result?.trades.filter((t) => t.date === date).length ?? 0,
    }))
    .sort((a, b) => b.date.localeCompare(a.date));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl max-h-[90vh] overflow-y-auto bg-background border-border">
        <DialogHeader>
          <DialogTitle className="font-display text-xl flex items-center gap-2">
            <History className="w-5 h-5 text-primary" />
            Historical Backtest
          </DialogTitle>
        </DialogHeader>

        {/* Controls */}
        <div className="flex items-center gap-3 p-4 bg-card rounded-xl border border-border">
          <span className="text-sm text-muted-foreground font-medium">Period:</span>
          {[1, 3, 6].map(m => (
            <button
              key={m}
              onClick={() => setMonths(m)}
              className={`px-3 py-1.5 rounded-lg text-sm font-bold border transition-colors ${months === m
                ? "bg-primary text-primary-foreground border-primary"
                : "bg-muted/20 text-muted-foreground border-border hover:border-primary/50"}`}
            >
              {m}mo
            </button>
          ))}
          <Button
            onClick={runBacktest}
            disabled={running}
            className="ml-auto gap-2"
            data-testid="button-run-historical-backtest"
          >
            {running ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
            {running ? "Running…" : "Run Backtest"}
          </Button>
        </div>

        {running && (
          <div className="flex flex-col items-center justify-center py-16 gap-4">
            <Loader2 className="w-10 h-10 animate-spin text-primary" />
            <p className="font-display text-lg text-muted-foreground">Fetching real market data…</p>
            <p className="text-sm text-muted-foreground/60">Pulling Schwab 1m equity history (full lookback, chunked by week) and simulating ORB + gamma-qualified options across all symbols. Longer windows take several minutes.</p>
          </div>
        )}

        {error && (
          <div className="p-4 rounded-xl bg-red-500/10 border border-red-500/30 text-red-400 text-sm">
            {error}
          </div>
        )}

        {result && !running && (
          <div className="flex flex-col gap-6">
            {/* Date range info */}
            <div className="text-xs text-muted-foreground/60 text-center">
              {result.dateRange.from} → {result.dateRange.to} · {result.symbolsProcessed} symbols · {result.totalTrades} total alerts
            </div>

            {result.backtestSampleValid === false && (
              <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-sm">
                <p className="font-semibold">Sample size below minimum per symbol</p>
                <p className="mt-1 text-xs text-amber-100/80">
                  Each ticker should have at least {result.minTradesRequiredPerSymbol ?? 20} real ORB-filtered signals. Short windows or strict filters can leave gaps.
                  Try 12–24 months. Symbols still short:{" "}
                  <span className="font-mono">{(result.symbolsBelowMinimum ?? []).join(", ") || "—"}</span>
                </p>
              </div>
            )}

            {/* Summary stats */}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {[
                {
                  label: "Total Signals",
                  value: String(result.totalTrades),
                  sub: `${result.wins}W · ${result.losses}L · ${result.eodFlat} flat EOD`,
                  icon: <BarChart2 className="w-4 h-4" />,
                  color: "text-primary",
                },
                {
                  label: "Win Rate",
                  value: result.wins + result.losses > 0 ? `${result.winRate.toFixed(1)}%` : "—",
                  sub: `decisive closes only`,
                  icon: <TrendingUp className="w-4 h-4" />,
                  color: result.winRate >= 70 ? "text-emerald-400" : result.winRate >= 50 ? "text-yellow-400" : "text-red-400",
                },
                {
                  label: "Profit Factor",
                  value: result.profitFactor >= 99 ? "∞" : result.profitFactor > 0 ? `${result.profitFactor.toFixed(2)}×` : "—",
                  sub: "gross gains ÷ gross losses",
                  icon: <BarChart2 className="w-4 h-4" />,
                  color: result.profitFactor >= 1.5 ? "text-emerald-400" : result.profitFactor >= 1 ? "text-yellow-400" : "text-red-400",
                },
                {
                  label: "Avg Win",
                  value: result.wins > 0 ? `+${result.avgWinPct.toFixed(1)}%` : "—",
                  sub: "per profit-target close",
                  icon: <TrendingUp className="w-4 h-4" />,
                  color: "text-emerald-400",
                },
                {
                  label: "Avg Loss",
                  value: result.losses > 0 ? `${result.avgLossPct.toFixed(1)}%` : "—",
                  sub: "per EOD-down close",
                  icon: <TrendingDown className="w-4 h-4" />,
                  color: "text-red-400",
                },
                {
                  label: "Total $ P&L",
                  value: `${result.totalDollarPnl >= 0 ? "+" : ""}$${Math.abs(result.totalDollarPnl).toLocaleString("en-US", { maximumFractionDigits: 0 })}`,
                  sub: "1 contract per signal basis",
                  icon: <BarChart2 className="w-4 h-4" />,
                  color: result.totalDollarPnl >= 0 ? "text-emerald-400" : "text-red-400",
                },
                {
                  label: "Total invested",
                  value: formatInvested(investedTotalHist),
                  sub: "entry debit · 1 contract each",
                  icon: <BarChart2 className="w-4 h-4" />,
                  color: "text-sky-400",
                },
              ].map(s => (
                <div key={s.label} className="bg-card border border-border rounded-xl p-4 flex flex-col gap-1">
                  <div className={`flex items-center gap-1.5 ${s.color}`}>{s.icon}<span className="text-xs font-medium">{s.label}</span></div>
                  <span className={`text-2xl font-display font-bold ${s.color}`}>{s.value}</span>
                  {s.sub && <span className="text-[10px] text-muted-foreground">{s.sub}</span>}
                </div>
              ))}
            </div>

            {investedDayRowsHist.length > 0 && (
              <div className="rounded-xl border border-border overflow-hidden">
                <div className="px-3 py-2 bg-muted/30 border-b border-border/50 text-xs font-semibold text-muted-foreground uppercase tracking-wide">
                  Capital by session date · peak day for Schwab sizing
                </div>
                <div className="max-h-40 overflow-y-auto">
                  <table className="w-full text-xs">
                    <thead className="text-muted-foreground bg-card/60 sticky top-0">
                      <tr>
                        <th className="text-left px-3 py-1.5">Date</th>
                        <th className="text-right px-3 py-1.5">Signals</th>
                        <th className="text-right px-3 py-1.5">Invested</th>
                      </tr>
                    </thead>
                    <tbody>
                      {investedDayRowsHist.map((row) => (
                        <tr key={row.date} className="border-t border-border/30">
                          <td className="px-3 py-1.5 font-mono">{row.date}</td>
                          <td className="px-3 py-1.5 text-right text-muted-foreground">{row.count}</td>
                          <td className="px-3 py-1.5 text-right font-mono text-sky-400 font-bold">{formatInvested(row.invested)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Trade table */}
            {result.trades.length > 0 && (
              <div>
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-sm font-display font-semibold text-primary">All Historical Signals</h3>
                  {totalPages > 1 && (
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <button onClick={() => setPage(p => Math.max(0, p-1))} disabled={page === 0} className="px-2 py-1 rounded border border-border hover:border-primary/50 disabled:opacity-30">←</button>
                      <span>{page+1} / {totalPages}</span>
                      <button onClick={() => setPage(p => Math.min(totalPages-1, p+1))} disabled={page === totalPages-1} className="px-2 py-1 rounded border border-border hover:border-primary/50 disabled:opacity-30">→</button>
                    </div>
                  )}
                </div>
                <div className="rounded-xl border border-border overflow-hidden">
                  <table className="w-full text-xs">
                    <thead className="bg-card/80 text-muted-foreground">
                      <tr>
                        <th className="text-left px-3 py-2">Date</th>
                        <th className="text-left px-3 py-2">Symbol</th>
                        <th className="text-left px-3 py-2">Type</th>
                        <th className="text-right px-3 py-2">Strike</th>
                        <th className="text-left px-3 py-2">Expiry</th>
                        <th className="text-right px-3 py-2">Break%</th>
                        <th className="text-right px-3 py-2">Entry</th>
                        <th className="text-right px-3 py-2">Invested</th>
                        <th className="text-right px-3 py-2">Exit</th>
                        <th className="text-right px-3 py-2">P&L%</th>
                        <th className="text-right px-3 py-2">Result</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pagedTrades.map((t, i) => (
                        <tr key={i} className="border-t border-border/40 hover:bg-card/40">
                          <td className="px-3 py-2 font-mono text-muted-foreground">{t.date}</td>
                          <td className="px-3 py-2 font-display font-bold text-white">{t.symbol}</td>
                          <td className="px-3 py-2">
                            <span className={t.optionType === "CALL" ? "text-emerald-400 font-bold" : "text-red-400 font-bold"}>{t.optionType}</span>
                          </td>
                          <td className="px-3 py-2 text-right font-mono text-muted-foreground">{t.strikePrice}</td>
                          <td className="px-3 py-2 font-mono text-muted-foreground text-[10px]">{t.expirationDate || "—"}</td>
                          <td className="px-3 py-2 text-right font-mono text-muted-foreground">{(t.breakPct * 100).toFixed(2)}%</td>
                          <td className="px-3 py-2 text-right font-mono">${t.entryPrice.toFixed(2)}</td>
                          <td className="px-3 py-2 text-right font-mono text-sky-400/90">{formatInvested(debitOneContract(t.entryPrice))}</td>
                          <td className="px-3 py-2 text-right font-mono">${t.exitPrice.toFixed(2)}</td>
                          <td className={`px-3 py-2 text-right font-mono font-bold ${pnlColor(t.pnlPct)}`}>
                            {t.pnlPct >= 0 ? "+" : ""}{t.pnlPct.toFixed(1)}%
                          </td>
                          <td className="px-3 py-2 text-right">
                            {t.exitReason === "PROFIT_TARGET"
                              ? <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">TARGET</span>
                              : t.exitReason === "STOP_LOSS"
                                ? <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-red-500/20 text-red-400 border border-red-500/30">STOP</span>
                                : t.exitReason === "MAX_HOLD"
                                  ? <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-muted/30 text-muted-foreground border border-border/50">MAX HOLD</span>
                                  : t.pnlPct < -1
                                    ? <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-red-500/20 text-red-400 border border-red-500/30">DOWN</span>
                                    : <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-muted/30 text-muted-foreground border border-border/50">FLAT</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <p className="text-[10px] text-muted-foreground/50 text-center">
              Schwab 1m bars (9:30–9:45 ORB, post-open 5m buckets) · model option premiums (Black–Scholes + HV) with live-aligned gamma / flow filters · hybrid profit target / trail exits
            </p>
          </div>
        )}

        {!running && !result && !error && (
          <div className="flex flex-col items-center justify-center py-16 text-muted-foreground gap-3">
            <History className="w-12 h-12 opacity-30" />
            <p className="font-display text-lg">Select a period and run the backtest</p>
            <p className="text-sm">Uses real historical price data to simulate every ORB signal that would have fired.</p>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
