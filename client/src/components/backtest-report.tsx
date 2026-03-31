import { useState, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { TrendingUp, TrendingDown, Clock, CheckCircle, BarChart2, Play, Loader2, History, Trash2 } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import type { BacktestPosition } from "@shared/schema";
import { VolumeChart } from "@/components/volume-chart";
import { useToast } from "@/hooks/use-toast";

interface Props {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  isBellReport?: boolean;
  /** When false, destructive "Clear Today" is hidden (subscribers see full report; only admins clear). */
  isAdmin?: boolean;
}

interface BacktestTodaySummary {
  total: number;
  open: number;
  closed: number;
  flat: number;
  wins: number;
  losses: number;
  decisive: number;
  winRate: number;
  lossRate: number;
  avgWin: number;
  avgLoss: number;
  totalDollar: number;
  grossGainsDollar: number;
  grossLossesDollar: number;
  profitFactor: number;
  openUp: number;
  openDown: number;
  avgOpenUp: number;
  avgOpenDown: number;
}

interface BrokerOrderWithAlert {
  id: string;
  userId: number;
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  orderType: "MARKET" | "LIMIT";
  limitPrice: number | null;
  status: "FILLED";
  fillPrice: number;
  createdAt: string;
  sourceAlertId: number;
  alert: {
    id: number;
    symbol: string;
    optionType: string;
    strikePrice: string;
    expirationDate: string;
    premium: string;
    timestamp: string;
  } | null;
  position: {
    status: string;
    pnlPct: number | null;
    exitReason: string | null;
    exitPrice: number | null;
    currentPrice: number | null;
    outcome: "OPEN" | "WIN" | "LOSS" | "FLAT" | "UNTRACKED";
  } | null;
}

function pnlColor(pnl: number) {
  if (pnl >= 15) return "text-emerald-400";
  if (pnl > 0) return "text-green-400";
  if (pnl <= -25) return "text-red-500";
  if (pnl < 0) return "text-red-400";
  return "text-muted-foreground";
}

function pnlDisplay(pnl: number): string {
  return `${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)}%`;
}

function exitBadge(reason: string | null, pnl?: number) {
  if (reason === "PROFIT_TARGET" && pnl !== undefined && pnl <= 0)
    return <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-muted/30 text-muted-foreground border border-border/50">EOD FLAT</span>;
  if (reason === "PROFIT_TARGET") return <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">PROFIT TARGET</span>;
  if (reason === "STOP_LOSS") return <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-red-500/20 text-red-400 border border-red-500/30">STOP LOSS</span>;
  if (reason === "VOID") return <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-muted/40 text-muted-foreground border border-border/40">VOID</span>;
  return <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-yellow-500/20 text-yellow-400 border border-yellow-500/30">OPEN</span>;
}

function StatCards({ cards }: { cards: { label: string; value: string; sub?: string; color: string }[] }) {
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
      {cards.map(s => (
        <div key={s.label} className="bg-card border border-border rounded-xl p-4 flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">{s.label}</span>
          <span className={`text-2xl font-display font-bold ${s.color}`}>{s.value}</span>
          {s.sub && <span className="text-[10px] text-muted-foreground">{s.sub}</span>}
        </div>
      ))}
    </div>
  );
}

function formatTimeET(value: string | Date | null | undefined): string {
  if (!value) return "—";
  const d = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

const POLYGON_SYMBOLS = [
  "AAPL", "MSFT", "AMZN", "NVDA", "META", "GOOGL",
  "ORCL", "CRM", "ADBE", "NOW", "NET", "SNOW",
  "MU", "QCOM", "TXN", "AMD", "AVGO",
  "COST", "NKE",
  "HON", "JNJ", "UNH",
  "SPY", "QQQ",
  "TSLA", "PLTR", "RCL", "COIN", "UBER", "APP", "ABNB",
  "NFLX",
  "CRWD",
  "ARM", "PYPL",
];

function etDateOffset(daysOffset: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const y = Number(parts.find((p) => p.type === "year")?.value ?? "0");
  const m = Number(parts.find((p) => p.type === "month")?.value ?? "1");
  const d = Number(parts.find((p) => p.type === "day")?.value ?? "1");
  const baseUtc = Date.UTC(y, m - 1, d);
  const shifted = new Date(baseUtc + daysOffset * 24 * 60 * 60 * 1000);
  const yy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

export function BacktestReport({ open, onOpenChange, isBellReport, isAdmin = false }: Props) {
  const [tab, setTab] = useState<"live" | "polygon">("live");
  const [selectedDate, setSelectedDate] = useState<string>(etDateOffset(0));
  const { toast } = useToast();
  const [pollingHistorical, setPollingHistorical] = useState(false);

  // All-symbol Polygon backtest matrix (Polygon tab)
  const [polygonMatrix, setPolygonMatrix] = useState<Record<string, { trades: any[]; totalTrades: number }> | null>(null);
  const [polygonMatrixLoading, setPolygonMatrixLoading] = useState(false);
  const [polygonMatrixError, setPolygonMatrixError] = useState<string | null>(null);

  // ── Live backtest data ───────────────────────────────────────────────────
  const { data: positions = [] } = useQuery<BacktestPosition[]>({
    queryKey: ["/api/backtest/today", "all"],
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/backtest/today?scope=all`);
      return res.json();
    },
    refetchInterval: open && tab === "live" ? 3_000 : false,
    enabled: open,
  });

  const { data: summary } = useQuery<BacktestTodaySummary>({
    queryKey: ["/api/backtest/today-summary", "all"],
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/backtest/today-summary?scope=all`);
      return res.json();
    },
    refetchInterval: open && tab === "live" ? 3_000 : false,
    enabled: open && tab === "live",
  });

  // Live option trades (for Volume Distribution in backtest)
  const { data: trades = [] } = useQuery<any[]>({
    queryKey: ["/api/trades"],
    refetchInterval: open && tab === "live" ? 3000 : false,
    enabled: open && tab === "live",
  });

  const { data: brokerOrdersResp } = useQuery<{ mode: string; total: number; orders: BrokerOrderWithAlert[] }>({
    queryKey: ["/api/broker/orders"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/broker/orders?all=1&limit=5000");
      return res.json();
    },
    refetchInterval: open && tab === "live" ? 3000 : false,
    enabled: open && tab === "live",
  });
  const brokerOrders = brokerOrdersResp?.orders ?? [];

  // Legacy historical status no longer used (2-year engine disabled)

  // Load all-symbol Polygon backtest (3 months) when Polygon tab is opened
  useEffect(() => {
    if (!open || tab !== "polygon") return;
    let cancelled = false;
    (async () => {
      try {
        setPolygonMatrixError(null);
        setPolygonMatrixLoading(true);
        const promises = POLYGON_SYMBOLS.map(async (symbol) => {
          try {
            const res = await apiRequest("GET", `/api/backtest/polygon?symbol=${symbol}&months=3`);
            const data = await res.json();
            return [symbol, data] as [string, { trades: any[]; totalTrades: number }];
          } catch {
            return [symbol, { trades: [], totalTrades: 0 }] as [string, { trades: any[]; totalTrades: number }];
          }
        });
        const entries = await Promise.all(promises);
        if (!cancelled) {
          setPolygonMatrix(Object.fromEntries(entries));
        }
      } catch (e: any) {
        if (!cancelled) {
          setPolygonMatrix(null);
          setPolygonMatrixError("Polygon backtest (all symbols) failed – see server logs.");
        }
      } finally {
        if (!cancelled) setPolygonMatrixLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, tab]);

  const qc = useQueryClient();

  const startMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/backtest/historical?months=24");
      return res.json();
    },
    onSuccess: (data: any) => {
      setPollingHistorical(true);
      // Immediately reflect new job state so the UI leaves the "done" view.
      qc.setQueryData(["/api/backtest/historical/status"], data);
    },
  });

  const clearLiveMutation = useMutation({
    mutationFn: async () => {
      // Clear selected backtest date positions and current live trades on the server
      await apiRequest("POST", "/api/backtest/clear", { date: selectedDate });
      if (selectedDate === etDateOffset(0)) {
        await apiRequest("POST", "/api/trades/clear");
      }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/backtest/today", selectedDate] });
      qc.invalidateQueries({ queryKey: ["/api/backtest/today-summary", selectedDate] });
      qc.invalidateQueries({ queryKey: ["/api/trades"] });
    },
  });

  const resetTestRunMutation = useMutation({
    mutationFn: async () => {
      await apiRequest("POST", "/api/backtest/reset-test-run");
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/backtest/today", "all"] });
      qc.invalidateQueries({ queryKey: ["/api/backtest/today-summary", "all"] });
      qc.invalidateQueries({ queryKey: ["/api/trades"] });
      qc.invalidateQueries({ queryKey: ["/api/broker/orders"] });
      toast({ title: "Test run reset", description: "Cleared positions, alerts, and broker paper orders." });
    },
    onError: (err: Error) => {
      toast({ title: "Reset failed", description: err.message, variant: "destructive" });
    },
  });

  const backfillMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/backfill-todays-alerts");
      return res.json();
    },
    onSuccess: (data: { inserted: number; message?: string; errors?: string[] }) => {
      qc.invalidateQueries({ queryKey: ["/api/backtest/today", selectedDate] });
      qc.invalidateQueries({ queryKey: ["/api/backtest/today-summary", selectedDate] });
      qc.invalidateQueries({ queryKey: ["/api/trades"] });
      const n = data?.inserted ?? 0;
      if (n > 0) {
        toast({ title: "Backfill complete", description: `${n} alert(s) inserted. Positions updated.` });
      } else {
        toast({ title: "Backfill complete", description: "No qualifying alerts found. Check server logs.", variant: "default" });
      }
    },
    onError: (err: Error) => {
      toast({ title: "Backfill failed", description: err.message, variant: "destructive" });
    },
  });

  const clearAlertsOnlyMutation = useMutation({
    mutationFn: async () => {
      await apiRequest("POST", "/api/trades/clear");
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/trades"] });
      toast({ title: "Alerts cleared", description: "Live alerts were cleared. Backtest stats/history were kept." });
    },
    onError: (err: Error) => {
      toast({ title: "Failed to clear alerts", description: err.message, variant: "destructive" });
    },
  });

  // ── Live stats ────────────────────────────────────────────────────────────
  const openPos   = positions.filter(p => p.status === "OPEN");
  const closed    = positions.filter(p => p.status === "CLOSED");
  const openUp    = openPos.filter(p => parseFloat(p.pnlPct as string ?? "0") >= 0);
  const openDown  = openPos.filter(p => parseFloat(p.pnlPct as string ?? "0") < 0);
  const avgOpenUp   = openUp.length   ? openUp.reduce((s, p)   => s + parseFloat(p.pnlPct as string ?? "0"), 0) / openUp.length   : 0;
  const avgOpenDown = openDown.length ? openDown.reduce((s, p) => s + parseFloat(p.pnlPct as string ?? "0"), 0) / openDown.length : 0;

  const winTrades  = closed.filter(p => parseFloat(p.pnlPct as string ?? "0") > 0);
  const flatTrades = closed.filter(p => parseFloat(p.pnlPct as string ?? "0") === 0);
  const lossTrades = closed.filter(p => parseFloat(p.pnlPct as string ?? "0") < 0);
  const wins   = winTrades.length;
  const losses = lossTrades.length;
  const decisive  = wins + losses;
  const winRate   = decisive ? (wins   / decisive) * 100 : 0;
  const lossRate  = decisive ? (losses / decisive) * 100 : 0;

  const grossGainsPct  = winTrades.reduce((s, p)  => s + parseFloat(p.pnlPct as string ?? "0"), 0);
  const grossLossesPct = lossTrades.reduce((s, p) => s + Math.abs(parseFloat(p.pnlPct as string ?? "0")), 0);
  const avgWin   = wins   ? grossGainsPct  / wins   : 0;
  const avgLoss  = losses ? -(grossLossesPct / losses) : 0;

  // Dollar-based P&L and profit factor — uses the same sizing assumption
  // (1 contract per trade, priced off entry premium) for both metrics so
  // they can never contradict each other.
  function dollarPnl(p: BacktestPosition): number {
    const pct   = parseFloat(p.pnlPct as string ?? "0") / 100;
    const entry = parseFloat(p.entryPrice as string ?? "0");
    return pct * entry * 100;
  }

  const totalDollar = closed.reduce((s, p) => s + dollarPnl(p), 0);

  const grossGainsDollar  = winTrades.reduce((s, p) => s + Math.max(0, dollarPnl(p)), 0);
  const grossLossesDollar = lossTrades.reduce((s, p) => s + Math.abs(Math.min(0, dollarPnl(p))), 0);
  const profitFactor = grossLossesDollar > 0 ? grossGainsDollar / grossLossesDollar : wins > 0 ? Infinity : 0;
  const display = summary ?? {
    total: positions.length,
    open: openPos.length,
    closed: closed.length,
    flat: flatTrades.length,
    wins,
    losses,
    decisive,
    winRate,
    lossRate,
    avgWin,
    avgLoss,
    totalDollar,
    grossGainsDollar,
    grossLossesDollar,
    profitFactor,
    openUp: openUp.length,
    openDown: openDown.length,
    avgOpenUp,
    avgOpenDown,
  };

  const byStrategy: Record<string, BacktestPosition[]> = {};
  for (const p of closed) {
    if (!byStrategy[p.strategy]) byStrategy[p.strategy] = [];
    byStrategy[p.strategy].push(p);
  }

  /** Per-symbol closed stats — worst contributors to overall win rate first (losses, then low WR, then volume). */
  type SymClosed = { symbol: string; trades: number; wins: number; losses: number; flat: number; winRate: number };
  const symClosedMap: Record<string, SymClosed> = {};
  for (const p of closed) {
    const sym = String(p.symbol ?? "").trim();
    if (!sym) continue;
    if (!symClosedMap[sym]) {
      symClosedMap[sym] = { symbol: sym, trades: 0, wins: 0, losses: 0, flat: 0, winRate: 0 };
    }
    const e = symClosedMap[sym];
    e.trades++;
    const pnl = parseFloat(p.pnlPct as string ?? "0");
    if (pnl > 0) e.wins++;
    else if (pnl < 0) e.losses++;
    else e.flat++;
  }
  const perSymbolClosed: SymClosed[] = Object.values(symClosedMap)
    .map((e) => {
      const dec = e.wins + e.losses;
      return { ...e, winRate: dec > 0 ? (e.wins / dec) * 100 : 0 };
    })
    .sort((a, b) => {
      if (b.losses !== a.losses) return b.losses - a.losses;
      const decA = a.wins + a.losses;
      const decB = b.wins + b.losses;
      if (decB !== decA) return decB - decA;
      return a.winRate - b.winRate;
    });

  // Flat list of all today's trades (open + closed), sorted by entry time — easy to
  // screenshot or share as a "trade tape" for the day.
  const allToday = [...positions].sort((a, b) => {
    const aTime = a.entryTime ? new Date(a.entryTime as unknown as string).getTime() : 0;
    const bTime = b.entryTime ? new Date(b.entryTime as unknown as string).getTime() : 0;
    return aTime - bTime;
  });

  function handleExportCsv() {
    if (allToday.length === 0) return;
    const header = [
      "time_in_et",
      "time_out_et",
      "symbol",
      "direction",
      "strategy",
      "entry_price",
      "exit_or_current_price",
      "pnl_pct",
      "status",
    ];
    const rows = allToday.map((p) => {
      const isClosed = p.status === "CLOSED";
      const entry = parseFloat(p.entryPrice as string ?? "0");
      const exitOrCurrent = parseFloat(
        (isClosed ? p.exitPrice : p.currentPrice) as string ?? (p.entryPrice as string),
      );
      const pnl = parseFloat(p.pnlPct as string ?? "0");
      return [
        formatTimeET(p.entryTime as unknown as string),
        isClosed ? formatTimeET(p.exitTime as unknown as string) : "",
        p.symbol,
        p.direction,
        strategyLabel[p.strategy] ?? p.strategy,
        entry.toFixed(2),
        exitOrCurrent.toFixed(2),
        pnl.toFixed(2),
        p.status,
      ].map((field) => {
        const s = String(field ?? "");
        // Quote fields that contain commas or quotes
        if (s.includes(",") || s.includes("\"")) {
          return `"${s.replace(/"/g, '""')}"`;
        }
        return s;
      }).join(",");
    });
    const csv = [header.join(","), ...rows].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    const today = new Date().toISOString().slice(0, 10);
    a.download = `profit-snipe-today-${today}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  const strategyLabel: Record<string, string> = {
    SINGLE: "Single Stock",
    DEBIT_SPREAD: "Debit Spread Direction",
    CREDIT_SPREAD: "Credit Spread Direction",
  };


  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100vw-1rem)] sm:w-[calc(100vw-2rem)] max-w-6xl sm:max-h-[90vh] max-h-[95vh] overflow-y-auto bg-background border-border p-3 sm:p-6">
        <DialogHeader>
          <DialogTitle className="font-display text-base sm:text-xl flex items-center gap-2 pr-8">
            <BarChart2 className="w-5 h-5 text-primary" />
            {isBellReport ? "Closing Bell Report — Backtest" : "Backtest"}
            <span className="hidden sm:inline text-sm font-normal text-muted-foreground ml-1">
              {new Date().toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" })}
            </span>
          </DialogTitle>
        </DialogHeader>

        {/* Tab switcher + clear button */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex flex-wrap gap-2 items-center">
            <div className="flex gap-1 p-1 bg-card rounded-lg border border-border w-fit overflow-x-auto">
              <button
                data-testid="tab-live-backtest"
                onClick={() => setTab("live")}
                className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${tab === "live" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
              >
                Live
              </button>
              <button
                data-testid="tab-polygon-backtest"
                onClick={() => setTab("polygon")}
                className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${tab === "polygon" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
              >
                3-Month Polygon (All)
              </button>
            </div>
            {tab === "live" && (
              <div className="flex items-center gap-2 p-1 bg-card rounded-lg border border-border">
                <span className="px-2 py-1.5 rounded-md text-[11px] font-medium bg-primary text-primary-foreground whitespace-nowrap">
                  Unified Test Run
                </span>
                <span className="text-[10px] text-muted-foreground">All positions and P&L in one bucket</span>
              </div>
            )}
          </div>
          {isAdmin && tab === "live" && (
            <div className="flex items-center gap-2">
              <button
                onClick={() => {
                  if (!window.confirm("Clear alerts feed only? This keeps backtest stats/history intact.")) return;
                  clearAlertsOnlyMutation.mutate();
                }}
                disabled={clearAlertsOnlyMutation.isPending}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-primary/40 text-[11px] text-primary hover:bg-primary/10 disabled:opacity-50 w-fit"
              >
                <Trash2 className="w-3 h-3" />
                Clear Alerts Only
              </button>
              <button
                onClick={() => {
                  if (!window.confirm(`Clear all backtest positions for ${selectedDate}? This cannot be undone.`)) return;
                  clearLiveMutation.mutate();
                }}
                disabled={clearLiveMutation.isPending}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-destructive/40 text-[11px] text-destructive hover:bg-destructive/10 disabled:opacity-50 w-fit"
              >
                <Trash2 className="w-3 h-3" />
                Clear Date
              </button>
              <button
                onClick={() => {
                  if (!window.confirm("Reset full test run? This clears all positions, alerts, and broker paper orders.")) return;
                  resetTestRunMutation.mutate();
                }}
                disabled={resetTestRunMutation.isPending}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-destructive/40 text-[11px] text-destructive hover:bg-destructive/10 disabled:opacity-50 w-fit"
              >
                <Trash2 className="w-3 h-3" />
                Reset Test Run
              </button>
            </div>
          )}
        </div>

        {/* ── LIVE TAB ─────────────────────────────────────────────────────── */}
        {tab === "live" && (
          <>
            {positions.length === 0 ? (
              <div className="flex flex-col gap-6">
                <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
                  <BarChart2 className="w-12 h-12 mb-4 opacity-30" />
                  <p className="font-display text-lg">No alerts for {selectedDate} yet</p>
                  <p className="text-sm mt-1">Alerts fire during market hours (9:45 ET+). Run Backfill to replay 5-min bars.</p>
                  <button
                    onClick={() => backfillMutation.mutate()}
                    disabled={backfillMutation.isPending}
                    className="mt-4 px-4 py-2 rounded-lg bg-primary/20 border border-primary/40 text-primary font-medium text-sm hover:bg-primary/30 disabled:opacity-50 flex items-center gap-2"
                  >
                    {backfillMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
                    Backfill
                  </button>
                </div>
                <div className="border-t border-border/50 pt-6">
                  <VolumeChart trades={trades} />
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-6">
                <StatCards cards={[
                  { label: "Decisive Closes", value: String(display.decisive), sub: display.flat > 0 ? `+${display.flat} flat EOD · ${display.open > 0 ? `${display.open} open` : "none open"}` : display.open > 0 ? `${display.open} still open` : "all resolved", color: "text-primary" },
                  { label: "Win Rate", value: display.decisive ? `${display.winRate.toFixed(0)}%` : "—", sub: `${display.wins} genuine wins`, color: display.winRate >= 50 ? "text-emerald-400" : display.decisive > 0 ? "text-orange-400" : "text-muted-foreground" },
                  { label: "Loss Rate", value: display.decisive ? `${display.lossRate.toFixed(0)}%` : "—", sub: `${display.losses} losing closes`, color: display.lossRate > 50 ? "text-red-400" : display.lossRate > 0 ? "text-orange-400" : "text-muted-foreground" },
                  { label: "Avg Win", value: display.wins ? `+${display.avgWin.toFixed(1)}%` : "—", sub: "per genuine winner", color: "text-emerald-400" },
                  { label: "Avg Loss", value: display.losses ? `${display.avgLoss.toFixed(1)}%` : "—", sub: "per losing close", color: "text-red-400" },
                  { label: "Profit Factor", value: display.profitFactor === Infinity ? "∞" : display.profitFactor > 0 ? `${display.profitFactor.toFixed(2)}×` : "—", sub: "gross gain ÷ gross loss", color: display.profitFactor >= 1 ? "text-emerald-400" : display.profitFactor > 0 ? "text-red-400" : "text-muted-foreground" },
                ]} />

                {perSymbolClosed.length > 0 && (
                  <div className="rounded-xl border border-border overflow-hidden">
                    <div className="px-4 py-2 bg-muted/30 border-b border-border/50">
                      <h3 className="font-display text-xs font-semibold text-foreground uppercase tracking-wide">
                        Closed trades by symbol
                      </h3>
                      <p className="text-[10px] text-muted-foreground mt-0.5">
                        Sorted by loss count (biggest drag on win rate at the top), then sample size, then win rate.
                      </p>
                    </div>
                    <div className="overflow-x-auto max-h-48 overflow-y-auto">
                      <table className="w-full text-[11px]">
                        <thead className="text-muted-foreground bg-card/60 sticky top-0">
                          <tr>
                            <th className="text-left px-3 py-1.5 font-medium">Symbol</th>
                            <th className="text-right px-3 py-1.5 font-medium">Closed</th>
                            <th className="text-right px-3 py-1.5 font-medium">W</th>
                            <th className="text-right px-3 py-1.5 font-medium">L</th>
                            <th className="text-right px-3 py-1.5 font-medium">Win%</th>
                          </tr>
                        </thead>
                        <tbody>
                          {perSymbolClosed.map((r) => (
                            <tr key={r.symbol} className="border-t border-border/30 hover:bg-muted/20">
                              <td className="px-3 py-1.5 font-mono font-bold">{r.symbol}</td>
                              <td className="px-3 py-1.5 text-right text-muted-foreground">{r.trades}</td>
                              <td className="px-3 py-1.5 text-right text-emerald-400">{r.wins}</td>
                              <td className="px-3 py-1.5 text-right text-red-400">{r.losses}</td>
                              <td className={`px-3 py-1.5 text-right font-bold ${r.winRate >= 50 ? "text-emerald-400" : r.losses > 0 ? "text-orange-400" : "text-muted-foreground"}`}>
                                {r.wins + r.losses > 0 ? `${r.winRate.toFixed(0)}%` : "—"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {display.closed > 0 && (
                  <div className={`flex items-center justify-between rounded-xl border px-5 py-4 ${display.totalDollar >= 0 ? "bg-emerald-500/5 border-emerald-500/20" : "bg-red-500/5 border-red-500/20"}`}>
                    <div className="flex flex-col gap-0.5">
                      <span className="text-xs text-muted-foreground font-medium uppercase tracking-widest">Total $ P&L</span>
                      <span className="text-[10px] text-muted-foreground/60">estimated · 1 contract per trade · option premium basis</span>
                    </div>
                    <span className={`text-3xl font-display font-black ${display.totalDollar >= 0 ? "text-emerald-400" : "text-red-400"}`}>
                      {display.totalDollar >= 0 ? "+" : "−"}${Math.abs(display.totalDollar).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}
                    </span>
                  </div>
                )}

                {openPos.length > 0 && (
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <h3 className="font-display font-semibold text-sm text-yellow-400 flex items-center gap-2">
                        <Clock className="w-4 h-4" /> Open Positions ({openPos.length})
                      </h3>
                      <div className="flex items-center gap-3 text-xs">
                        <span className="flex items-center gap-1 text-emerald-400 font-bold">▲ {display.openUp} up <span className="font-normal text-emerald-400/70">avg +{display.avgOpenUp.toFixed(1)}%</span></span>
                        <span className="text-border">|</span>
                        <span className="flex items-center gap-1 text-red-400 font-bold">▼ {display.openDown} down <span className="font-normal text-red-400/70">avg {display.avgOpenDown.toFixed(1)}%</span></span>
                      </div>
                    </div>
                    <div className="rounded-xl border border-border overflow-x-auto overflow-y-hidden">
                      <table className="w-full min-w-[760px] text-xs">
                        <thead className="bg-card/80 text-muted-foreground">
                          <tr>
                            <th className="text-left px-3 py-2">Symbol</th>
                            <th className="text-left px-3 py-2">Dir</th>
                            <th className="text-left px-3 py-2">Strategy</th>
                            <th className="text-right px-3 py-2">Entry</th>
                            <th className="text-right px-3 py-2">Current</th>
                            <th className="text-right px-3 py-2">P&L%</th>
                            <th className="text-right px-3 py-2">Drawdown%</th>
                            <th className="text-right px-3 py-2">Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {openPos.map(p => {
                            const pnl = parseFloat(p.pnlPct as string ?? "0");
                            const dd = Math.min(pnl, 0); // current drawdown from entry (only negative side)
                            const entry = parseFloat(p.entryPrice as string ?? "0");
                            const current = parseFloat(p.currentPrice as string ?? p.entryPrice as string ?? "0");
                            const isFlatFromEntry = entry > 0 && Math.abs(current - entry) < 0.005 && Math.abs(pnl) < 0.01;
                            const displayDir = (p.optionType ?? p.direction ?? "").toUpperCase();
                            return (
                              <tr key={p.id} className="border-t border-border/40 hover:bg-card/40">
                                <td className="px-3 py-2 font-display font-bold text-white">{p.symbol}</td>
                                <td className="px-3 py-2"><span className={displayDir === "CALL" ? "text-emerald-400 font-bold" : displayDir === "PUT" ? "text-red-400 font-bold" : "text-muted-foreground"}>{displayDir}</span></td>
                                <td className="px-3 py-2 text-muted-foreground">{strategyLabel[p.strategy] ?? p.strategy}</td>
                                <td className="px-3 py-2 text-right font-mono">${entry.toFixed(2)}</td>
                                <td className="px-3 py-2 text-right font-mono">
                                  ${current.toFixed(2)}
                                  {isFlatFromEntry && (
                                    <span
                                      className="ml-1 inline-flex items-center rounded-full px-1.5 py-0.5 text-[9px] font-mono bg-muted/40 text-muted-foreground"
                                      title="P&L is pinned at entry; live option quote may not be available yet."
                                    >
                                      FLAT
                                    </span>
                                  )}
                                </td>
                                <td className={`px-3 py-2 text-right font-mono font-bold ${pnlColor(pnl)}`}>{pnlDisplay(pnl)}</td>
                                <td className="px-3 py-2 text-right font-mono text-red-400 font-bold">
                                  {dd === 0 ? "0.00%" : pnlDisplay(dd)}
                                </td>
                                <td className="px-3 py-2 text-right">{exitBadge(null)}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {closed.length > 0 && Object.entries(byStrategy).map(([strat, stratPos]) => {
                  const stratWins   = stratPos.filter(p => p.exitReason === "PROFIT_TARGET").length;
                  const stratLosses = stratPos.filter(p => p.exitReason === "STOP_LOSS").length;
                  const stratPnl    = stratPos.reduce((s, p) => s + parseFloat(p.pnlPct as string ?? "0"), 0);
                  const stratAvg    = stratPnl / stratPos.length;
                  return (
                    <div key={strat}>
                      <div className="flex items-center justify-between mb-2">
                        <h3 className="font-display font-semibold text-sm text-primary flex items-center gap-2">
                          <CheckCircle className="w-4 h-4" /> {strategyLabel[strat] ?? strat}
                        </h3>
                        <div className="flex items-center gap-3 text-xs text-muted-foreground">
                          <span className="text-emerald-400">{stratWins}W</span>
                          <span className="text-red-400">{stratLosses}L</span>
                          <span className={`font-bold ${stratAvg >= 0 ? "text-emerald-400" : "text-red-400"}`}>avg {stratAvg >= 0 ? "+" : ""}{stratAvg.toFixed(1)}%</span>
                        </div>
                      </div>
                      <div className="rounded-xl border border-border overflow-x-auto overflow-y-hidden">
                        <table className="w-full min-w-[680px] text-xs">
                          <thead className="bg-card/80 text-muted-foreground">
                            <tr>
                              <th className="text-left px-3 py-2">Symbol</th>
                              <th className="text-left px-3 py-2">Dir</th>
                              <th className="text-right px-3 py-2">Entry</th>
                              <th className="text-right px-3 py-2">Exit</th>
                              <th className="text-right px-3 py-2">P&L%</th>
                              <th className="text-right px-3 py-2">Result</th>
                            </tr>
                          </thead>
                          <tbody>
                            {stratPos.map(p => {
                              const pnl = parseFloat(p.pnlPct as string ?? "0");
                              const displayDir = (p.optionType ?? p.direction ?? "").toUpperCase();
                              return (
                                <tr key={p.id} className="border-t border-border/40 hover:bg-card/40">
                                  <td className="px-3 py-2 font-display font-bold text-white">{p.symbol}</td>
                                  <td className="px-3 py-2"><span className={displayDir === "CALL" ? "text-emerald-400 font-bold" : displayDir === "PUT" ? "text-red-400 font-bold" : "text-muted-foreground"}>{displayDir}</span></td>
                                  <td className="px-3 py-2 text-right font-mono">${parseFloat(p.entryPrice as string).toFixed(2)}</td>
                                  <td className="px-3 py-2 text-right font-mono">${parseFloat(p.exitPrice as string ?? p.entryPrice as string).toFixed(2)}</td>
                                  <td className={`px-3 py-2 text-right font-mono font-bold ${pnlColor(pnl)}`}>{pnlDisplay(pnl)}</td>
                                  <td className="px-3 py-2 text-right">{exitBadge(p.exitReason, pnl)}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  );
                })}

                <div className="mt-6 pt-6 border-t border-border/50">
                  <VolumeChart trades={trades} />
                </div>

                {allToday.length > 0 && (
                  <div>
                    <div className="flex items-center justify-between mb-2 mt-4">
                      <h3 className="font-display font-semibold text-sm text-primary flex items-center gap-2">
                        <Clock className="w-4 h-4" /> Today's Trade Tape
                      </h3>
                      <div className="flex items-center gap-3">
                        <span className="text-[10px] text-muted-foreground/60">
                          {allToday.length} total trades · ordered by entry time (ET)
                        </span>
                        <button
                          onClick={handleExportCsv}
                          className="text-[10px] font-black uppercase tracking-widest px-2 py-1 rounded border border-border hover:border-primary/60 hover:text-primary transition-colors"
                        >
                          Export CSV
                        </button>
                      </div>
                    </div>
                    <div className="rounded-xl border border-border overflow-x-auto overflow-y-hidden">
                      <table className="w-full min-w-[980px] text-xs">
                        <thead className="bg-card/80 text-muted-foreground">
                          <tr>
                            <th className="text-left px-3 py-2">Time In (ET)</th>
                            <th className="text-left px-3 py-2">Time Out</th>
                            <th className="text-left px-3 py-2">Symbol</th>
                            <th className="text-left px-3 py-2">Dir</th>
                            <th className="text-left px-3 py-2">Strategy</th>
                            <th className="text-right px-3 py-2">Entry</th>
                            <th className="text-right px-3 py-2">Exit / Current</th>
                            <th className="text-right px-3 py-2">P&L%</th>
                            <th className="text-right px-3 py-2">Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {allToday.map(p => {
                            const pnl = parseFloat(p.pnlPct as string ?? "0");
                            const isClosed = p.status === "CLOSED";
                            const entry = parseFloat(p.entryPrice as string ?? "0");
                            const exitOrCurrent = parseFloat(
                              (isClosed ? p.exitPrice : p.currentPrice) as string ?? (p.entryPrice as string),
                            );
                            const displayDir = (p.optionType ?? p.direction ?? "").toUpperCase();
                            return (
                              <tr key={p.id} className="border-t border-border/40 hover:bg-card/40">
                                <td className="px-3 py-2 font-mono text-muted-foreground">
                                  {formatTimeET(p.entryTime as unknown as string)}
                                </td>
                                <td className="px-3 py-2 font-mono text-muted-foreground">
                                  {isClosed ? formatTimeET(p.exitTime as unknown as string) : "—"}
                                </td>
                                <td className="px-3 py-2 font-display font-bold text-white">{p.symbol}</td>
                                <td className="px-3 py-2">
                                  <span className={displayDir === "CALL" ? "text-emerald-400 font-bold" : displayDir === "PUT" ? "text-red-400 font-bold" : "text-muted-foreground"}>
                                    {displayDir}
                                  </span>
                                </td>
                                <td className="px-3 py-2 text-muted-foreground">{strategyLabel[p.strategy] ?? p.strategy}</td>
                                <td className="px-3 py-2 text-right font-mono">${entry.toFixed(2)}</td>
                                <td className="px-3 py-2 text-right font-mono">${exitOrCurrent.toFixed(2)}</td>
                                <td className={`px-3 py-2 text-right font-mono font-bold ${pnlColor(pnl)}`}>
                                  {pnlDisplay(pnl)}
                                </td>
                                <td className="px-3 py-2 text-right">{exitBadge(isClosed ? p.exitReason : null, pnl)}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {
                  <div>
                    <div className="flex items-center justify-between mb-2 mt-4">
                      <h3 className="font-display font-semibold text-sm text-primary flex items-center gap-2">
                        <BarChart2 className="w-4 h-4" /> Broker Paper Orders
                      </h3>
                      <span className="text-[10px] text-muted-foreground/60">
                        {brokerOrders.length} linked simulated orders
                      </span>
                    </div>
                    <div className="rounded-xl border border-border overflow-x-auto overflow-y-hidden">
                      <table className="w-full min-w-[1380px] text-xs">
                        <thead className="bg-card/80 text-muted-foreground">
                          <tr>
                            <th className="text-left px-3 py-2">Time (ET)</th>
                            <th className="text-left px-3 py-2">Symbol</th>
                            <th className="text-left px-3 py-2">Side</th>
                            <th className="text-right px-3 py-2">Qty</th>
                            <th className="text-right px-3 py-2">Entry</th>
                            <th className="text-right px-3 py-2">Current</th>
                            <th className="text-right px-3 py-2">Exit</th>
                            <th className="text-right px-3 py-2">Type</th>
                            <th className="text-right px-3 py-2">Alert ID</th>
                            <th className="text-right px-3 py-2">Alert Dir</th>
                            <th className="text-right px-3 py-2">P&L%</th>
                            <th className="text-right px-3 py-2">Status</th>
                            <th className="text-right px-3 py-2">Outcome</th>
                          </tr>
                        </thead>
                        <tbody>
                          {brokerOrders.length === 0 ? (
                            <tr>
                              <td colSpan={13} className="px-3 py-3 text-center text-muted-foreground">
                                No simulated broker orders yet.
                              </td>
                            </tr>
                          ) : brokerOrders.map((o) => (
                            <tr key={o.id} className="border-t border-border/40 hover:bg-card/40">
                              <td className="px-3 py-2 font-mono text-muted-foreground">{formatTimeET(o.createdAt)}</td>
                              <td className="px-3 py-2 font-display font-bold text-white">{o.symbol}</td>
                              <td className="px-3 py-2">
                                <span className={o.side === "BUY" ? "text-emerald-400 font-bold" : "text-red-400 font-bold"}>
                                  {o.side}
                                </span>
                              </td>
                              <td className="px-3 py-2 text-right font-mono">{o.quantity}</td>
                              <td className="px-3 py-2 text-right font-mono">${Number(o.fillPrice).toFixed(2)}</td>
                              <td className="px-3 py-2 text-right font-mono">
                                {o.position?.status !== "CLOSED"
                                  ? (o.position?.currentPrice != null ? `$${Number(o.position.currentPrice).toFixed(2)}` : "—")
                                  : "—"}
                              </td>
                              <td className="px-3 py-2 text-right font-mono">
                                {o.position?.status === "CLOSED"
                                  ? (o.position?.exitPrice != null ? `$${Number(o.position.exitPrice).toFixed(2)}` : "—")
                                  : "—"}
                              </td>
                              <td className="px-3 py-2 text-right text-muted-foreground">{o.orderType}</td>
                              <td className="px-3 py-2 text-right font-mono">{o.sourceAlertId}</td>
                              <td className="px-3 py-2 text-right">
                                <span className={o.alert?.optionType === "CALL" ? "text-emerald-400 font-bold" : o.alert?.optionType === "PUT" ? "text-red-400 font-bold" : "text-muted-foreground"}>
                                  {o.alert?.optionType ?? "—"}
                                </span>
                              </td>
                              <td className={`px-3 py-2 text-right font-mono font-bold ${o.position?.pnlPct != null ? pnlColor(Number(o.position.pnlPct)) : "text-muted-foreground"}`}>
                                {o.position?.pnlPct != null ? pnlDisplay(Number(o.position.pnlPct)) : "—"}
                              </td>
                              <td className="px-3 py-2 text-right">
                                <span className={o.position?.status === "CLOSED" ? "text-primary font-bold" : o.position?.status === "OPEN" ? "text-yellow-400 font-bold" : "text-muted-foreground"}>
                                  {o.position?.status ?? "—"}
                                </span>
                              </td>
                              <td className="px-3 py-2 text-right">
                                {o.position?.outcome === "WIN" && <span className="text-emerald-400 font-bold">WIN</span>}
                                {o.position?.outcome === "LOSS" && <span className="text-red-400 font-bold">LOSS</span>}
                                {o.position?.outcome === "OPEN" && <span className="text-yellow-400 font-bold">OPEN</span>}
                                {o.position?.outcome === "FLAT" && <span className="text-muted-foreground font-bold">FLAT</span>}
                                {(!o.position || o.position?.outcome === "UNTRACKED") && <span className="text-muted-foreground">—</span>}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                }
                <p className="text-[10px] text-muted-foreground/50 text-center">
                  Win = genuine positive P&L exit (target hit within 5 days). Max-Hold = position closed after 5 trading days without hitting target or stop. Loss = stop-out. Rates exclude max-hold closes.
                </p>
              </div>
            )}
          </>
        )}

        {/* ── POLYGON TAB (ALL SYMBOLS) ─────────────────────────────────────── */}
        {tab === "polygon" && (
          <div className="mt-6 flex flex-col gap-4">
            {polygonMatrixLoading && (
              <div className="flex items-center justify-center py-8 text-xs text-muted-foreground gap-2">
                <Loader2 className="w-4 h-4 animate-spin" />
                Running 3-month Polygon backtest for all symbols...
              </div>
            )}
            {polygonMatrixError && (
              <div className="text-xs text-red-400">{polygonMatrixError}</div>
            )}
            {polygonMatrix && !polygonMatrixLoading && (
              <>
                {(() => {
                  let totalTrades = 0, wins = 0, losses = 0, flats = 0;
                  let grossGain = 0, grossLoss = 0;
                  for (const symbol of POLYGON_SYMBOLS) {
                    const r = polygonMatrix[symbol];
                    if (!r || !Array.isArray(r.trades)) continue;
                    totalTrades += r.totalTrades ?? r.trades.length;
                    for (const t of r.trades as any[]) {
                      const pnl = typeof t.pnlPct === "number" ? t.pnlPct : Number(t.pnlPct ?? 0);
                      if (t.exitReason === "PROFIT_TARGET" && pnl > 0) {
                        wins++; grossGain += pnl;
                      } else if (t.exitReason === "STOP_LOSS" || pnl < -1) {
                        losses++; grossLoss += Math.abs(pnl);
                      } else {
                        flats++;
                      }
                    }
                  }
                  const decisive = wins + losses;
                  const winRatePoly = decisive ? (wins / decisive) * 100 : 0;
                  const lossRatePoly = decisive ? (losses / decisive) * 100 : 0;
                  const avgWinPoly = wins ? grossGain / wins : 0;
                  const avgLossPoly = losses ? -(grossLoss / losses) : 0;
                  const pfPoly = grossLoss > 0 ? grossGain / grossLoss : wins > 0 ? Infinity : 0;
                  return (
                    <StatCards
                      cards={[
                        { label: "Total Trades", value: String(totalTrades), sub: `${POLYGON_SYMBOLS.length} symbols`, color: "text-primary" },
                        { label: "Win Rate", value: decisive ? `${winRatePoly.toFixed(0)}%` : "—", sub: `${wins} wins`, color: winRatePoly >= 50 ? "text-emerald-400" : decisive > 0 ? "text-orange-400" : "text-muted-foreground" },
                        { label: "Loss Rate", value: decisive ? `${lossRatePoly.toFixed(0)}%` : "—", sub: `${losses} losses`, color: lossRatePoly > 50 ? "text-red-400" : lossRatePoly > 0 ? "text-orange-400" : "text-muted-foreground" },
                        { label: "Avg Win", value: wins ? `+${avgWinPoly.toFixed(1)}%` : "—", sub: "per winner", color: "text-emerald-400" },
                        { label: "Avg Loss", value: losses ? `${avgLossPoly.toFixed(1)}%` : "—", sub: "per loser", color: "text-red-400" },
                        { label: "Profit Factor", value: pfPoly === Infinity ? "∞" : pfPoly > 0 ? `${pfPoly.toFixed(2)}×` : "—", sub: "gross gain ÷ gross loss", color: pfPoly >= 1 ? "text-emerald-400" : pfPoly > 0 ? "text-red-400" : "text-muted-foreground" },
                      ]}
                    />
                  );
                })()}

                <div className="flex items-center justify-between mt-4">
                  <span className="text-[11px] text-muted-foreground uppercase tracking-widest">
                    3-Month Polygon Backtest — All Symbols
                  </span>
                  <span className="text-[11px] font-mono text-muted-foreground">
                    {POLYGON_SYMBOLS.length} symbols
                  </span>
                </div>

                <div className="rounded-xl border border-border overflow-x-auto overflow-y-hidden">
                  <table className="w-full min-w-[680px] text-xs">
                    <thead className="bg-card/80 text-muted-foreground">
                      <tr>
                        <th className="text-left px-3 py-2">Symbol</th>
                        <th className="text-right px-3 py-2">Trades</th>
                        <th className="text-right px-3 py-2">Win Rate</th>
                        <th className="text-right px-3 py-2">Avg Win</th>
                        <th className="text-right px-3 py-2">Avg Loss</th>
                        <th className="text-right px-3 py-2">Profit Factor</th>
                      </tr>
                    </thead>
                    <tbody>
                      {POLYGON_SYMBOLS.map(symbol => {
                        const r = polygonMatrix[symbol];
                        if (!r || !Array.isArray(r.trades)) {
                          return (
                            <tr key={symbol} className="border-t border-border/40">
                              <td className="px-3 py-2 font-display font-bold text-white">{symbol}</td>
                              <td className="px-3 py-2 text-right text-muted-foreground" colSpan={5}>
                                no data
                              </td>
                            </tr>
                          );
                        }
                        let w = 0, l = 0, f = 0, gain = 0, loss = 0;
                        for (const t of r.trades as any[]) {
                          const pnl = typeof t.pnlPct === "number" ? t.pnlPct : Number(t.pnlPct ?? 0);
                          if (t.exitReason === "PROFIT_TARGET" && pnl > 0) {
                            w++; gain += pnl;
                          } else if (t.exitReason === "STOP_LOSS" || pnl < -1) {
                            l++; loss += Math.abs(pnl);
                          } else {
                            f++;
                          }
                        }
                        const dec = w + l;
                        const wr = dec ? (w / dec) * 100 : 0;
                        const avgW = w ? gain / w : 0;
                        const avgL = l ? -(loss / l) : 0;
                        const pf = loss > 0 ? gain / loss : w > 0 ? Infinity : 0;
                        return (
                          <tr key={symbol} className="border-t border-border/40 hover:bg-card/40">
                            <td className="px-3 py-2 font-display font-bold text-white">{symbol}</td>
                            <td className="px-3 py-2 text-right text-muted-foreground">{r.totalTrades}</td>
                            <td className={`px-3 py-2 text-right font-mono ${wr >= 60 ? "text-emerald-400" : wr >= 50 ? "text-emerald-300" : wr > 0 ? "text-orange-400" : "text-muted-foreground"}`}>
                              {dec ? `${wr.toFixed(0)}%` : "—"}
                            </td>
                            <td className="px-3 py-2 text-right font-mono text-emerald-400">
                              {w ? `+${avgW.toFixed(1)}%` : "—"}
                            </td>
                            <td className="px-3 py-2 text-right font-mono text-red-400">
                              {l ? `${avgL.toFixed(1)}%` : "—"}
                            </td>
                            <td className={`px-3 py-2 text-right font-mono ${pf >= 1 ? "text-emerald-400" : pf > 0 ? "text-red-400" : "text-muted-foreground"}`}>
                              {pf === Infinity ? "∞" : pf > 0 ? `${pf.toFixed(2)}×` : "—"}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

