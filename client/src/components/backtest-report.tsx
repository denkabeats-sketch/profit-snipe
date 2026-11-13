import { useState, type ReactNode } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { TrendingUp, TrendingDown, Clock, CheckCircle, BarChart2, Play, Loader2, History, Trash2 } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import type { BacktestPosition } from "@shared/schema";
import { useToast } from "@/hooks/use-toast";

interface Props {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  isBellReport?: boolean;
  /** When false, destructive "Clear Today" is hidden (subscribers see full report; only admins clear). */
  isAdmin?: boolean;
}

/** Must match CLEAR_CONFIRM_PHRASE in server/routes.ts; the server rejects anything else. */
const CLEAR_CONFIRM_PHRASE = "DELETE ALL DATA";

/**
 * The clear buttons sit inches apart with identical icons, and a plain confirm() is one
 * keystroke from "OK" — that is how the entire research dataset was wiped once already.
 * Requiring the phrase to be typed means a destructive clear cannot happen by reflex.
 */
function confirmDestructive(what: string): boolean {
  const typed = window.prompt(
    `${what}\n\nRows are snapshotted to the archive first and can be restored, but this removes them from every live view.\n\nType ${CLEAR_CONFIRM_PHRASE} to proceed:`,
  );
  return (typed ?? "").trim() === CLEAR_CONFIRM_PHRASE;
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
  /** Sum of entry debit (premium × 100) for every position — sizing Schwab cash needs. */
  totalInvestedDollar: number;
  investedOpenDollar: number;
  investedClosedDollar: number;
  investedByTradeDate: Record<string, number>;
  /** Net $ P&L per session date (closed realized + open mark-to-market). */
  pnlByTradeDate: Record<string, number>;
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
    strategy?: string | null;
    strikePrice: string | null;
    shortStrikePrice?: string | null;
    expirationDate: string | null;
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
  const pill =
    "inline-flex items-center justify-center whitespace-nowrap rounded px-2 py-0.5 text-[10px] font-bold tracking-wide border shrink-0 min-w-[3.5rem]";
  if (reason === "PROFIT_TARGET" && pnl !== undefined && pnl <= 0)
    return <span className={`${pill} bg-muted/30 text-muted-foreground border-border/50`} title="End of day flat">EOD</span>;
  if (reason === "PROFIT_TARGET")
    return <span className={`${pill} bg-emerald-500/20 text-emerald-400 border-emerald-500/30`} title="Profit target">TARGET</span>;
  if (reason === "STOP_LOSS")
    return <span className={`${pill} bg-red-500/20 text-red-400 border-red-500/30`} title="Stop loss">STOP</span>;
  if (reason === "VOID")
    return <span className={`${pill} bg-muted/40 text-muted-foreground border-border/40`} title="Void">VOID</span>;
  if (!reason)
    return <span className={`${pill} bg-yellow-500/20 text-yellow-400 border-yellow-500/30`} title="Open">OPEN</span>;
  return <span className={`${pill} bg-muted/30 text-muted-foreground border-border/50`} title="Closed">CLOSED</span>;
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

/** Entry/exit timestamps for backtest rows — always America/New_York. */
function formatDateTimeET(value: string | Date | null | undefined): string {
  if (!value) return "—";
  const d = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) return "—";
  const date = d.toLocaleDateString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
  });
  const time = d.toLocaleTimeString("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
  return `${date} ${time} ET`;
}

/** Compact two-line ET stamp for dense tables (date + time). */
function formatCompactDateTimeET(value: string | Date | null | undefined): ReactNode {
  if (!value) return "—";
  const d = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) return "—";
  const date = d.toLocaleDateString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
  });
  const time = d.toLocaleTimeString("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  return (
    <span className="inline-flex flex-col items-end leading-tight tabular-nums" title={formatDateTimeET(value)}>
      <span>{date}</span>
      <span className="text-[10px] text-muted-foreground/80">{time}</span>
    </span>
  );
}

/** Expiration as stored: YYYY-MM-DD from the chain (no TZ shift). Weekday shows that weeklies are normal. */
function formatExp(value: string | null | undefined): string {
  if (!value) return "—";
  const m = String(value).trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(value);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const cal = new Date(Date.UTC(y, mo - 1, d));
  if (cal.getUTCFullYear() !== y || cal.getUTCMonth() !== mo - 1 || cal.getUTCDate() !== d) {
    return `${m[1]}-${m[2]}-${m[3]} (bad date)`;
  }
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][cal.getUTCDay()];
  return `${m[1]}-${m[2]}-${m[3]} ${dow}`;
}

function expTitle(): string {
  return "Expiration (OCC date). Includes weekly cycles — not only 3rd Friday monthlies.";
}

function fmtStrikeCell(n: string | number | null | undefined): string {
  if (n == null || n === "") return "";
  const v = typeof n === "number" ? n : parseFloat(String(n));
  return Number.isFinite(v) ? v.toFixed(2) : String(n);
}

/**
 * Open/closed tables: show long strike, or `long / short` when both persisted on the position (real DB).
 */
function displayPositionStrikes(p: BacktestPosition): string {
  const long = fmtStrikeCell(p.strikePrice as string | null);
  if (!long) return "—";
  if (p.strategy === "DEBIT_SPREAD" || p.strategy === "CREDIT_SPREAD") {
    const sh = p.shortStrikePrice != null ? fmtStrikeCell(p.shortStrikePrice as string | null) : "";
    if (sh !== "") return `${long} / ${sh}`;
    return `${long} / —`;
  }
  return long;
}

function displayBrokerOrderStrikes(o: BrokerOrderWithAlert): string {
  const pos = o.position;
  const alert = o.alert;
  const long = fmtStrikeCell((pos?.strikePrice ?? alert?.strikePrice) as string | null);
  if (!long) return "—";
  const strat = pos?.strategy ?? "";
  if ((strat === "DEBIT_SPREAD" || strat === "CREDIT_SPREAD") && pos?.shortStrikePrice) {
    const sh = fmtStrikeCell(pos.shortStrikePrice);
    if (sh !== "") return `${long} / ${sh}`;
  }
  if (strat === "DEBIT_SPREAD" || strat === "CREDIT_SPREAD") {
    return `${long} / —`;
  }
  return long;
}

const OPTION_MULTIPLIER = 100;

/** Debit to open one long option contract (premium per share × 100). Matches server backtest $ P&L basis. */
function debitOneContract(entryPremium: number | string | null | undefined): number {
  const n = typeof entryPremium === "number" ? entryPremium : parseFloat(String(entryPremium ?? "0"));
  return Number.isFinite(n) && n > 0 ? n * OPTION_MULTIPLIER : 0;
}

/** Cash P&L for one contract: (exit or live mark − entry) × 100. Percent is that cash divided by the debit. */
function positionCash(p: {
  status?: string | null;
  entryPrice?: string | number | null;
  exitPrice?: string | number | null;
  currentPrice?: string | number | null;
  pnlPct?: string | number | null;
}): { pct: number; dollars: number } {
  const entry = parseFloat(String(p.entryPrice ?? "0"));
  const closed = String(p.status ?? "").toUpperCase() === "CLOSED";
  const mark = parseFloat(String(closed ? (p.exitPrice ?? p.currentPrice ?? "") : (p.currentPrice ?? "")));
  if (entry > 0 && Number.isFinite(mark)) {
    const dollars = (mark - entry) * OPTION_MULTIPLIER;
    return { dollars, pct: (dollars / (entry * OPTION_MULTIPLIER)) * 100 };
  }
  const pct = parseFloat(String(p.pnlPct ?? "0"));
  return {
    pct: Number.isFinite(pct) ? pct : 0,
    dollars: Number.isFinite(pct) && entry > 0 ? (pct / 100) * entry * OPTION_MULTIPLIER : 0,
  };
}

function formatInvested(n: number): string {
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

function formatPnlDollar(n: number): string {
  const rounded = Math.round(n);
  return `${rounded >= 0 ? "+" : "−"}$${Math.abs(rounded).toLocaleString("en-US")}`;
}

function pnlDollarColor(n: number): string {
  if (n > 0) return "text-emerald-400";
  if (n < 0) return "text-red-400";
  return "text-muted-foreground";
}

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

function toEtYmdFromValue(value: string | Date | null | undefined): string | null {
  if (value == null || value === "") return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const yyyy = parts.find((p) => p.type === "year")?.value;
  const mm = parts.find((p) => p.type === "month")?.value;
  const dd = parts.find((p) => p.type === "day")?.value;
  if (!yyyy || !mm || !dd) return null;
  return `${yyyy}-${mm}-${dd}`;
}

function sessionDateForPositionPnlClient(p: BacktestPosition): string | null {
  const status = String(p.status ?? "").toUpperCase();
  if (status !== "CLOSED") return null;
  const exitYmd = toEtYmdFromValue(p.exitTime as string | Date | null | undefined);
  if (exitYmd) return exitYmd;
  const entryYmd = String(p.tradeDate ?? "").trim();
  if (entryYmd) return entryYmd;
  return toEtYmdFromValue(p.entryTime as string | Date | null | undefined);
}

export function BacktestReport({ open, onOpenChange, isBellReport, isAdmin = false }: Props) {
  const [tab, setTab] = useState<"live" | "schwab">("live");
  const [selectedDate, setSelectedDate] = useState<string>(etDateOffset(0));
  const { toast } = useToast();
  const [pollingHistorical, setPollingHistorical] = useState(false);

  // ── Live backtest data ───────────────────────────────────────────────────
  const { data: positions = [] } = useQuery<BacktestPosition[]>({
    queryKey: ["/api/backtest/today", "all"],
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/backtest/today?scope=all`);
      return res.json();
    },
    select: (data) => {
      if (typeof window !== "undefined" && window.localStorage.getItem("POSITION_UPDATE_TRACE") === "1") {
        const openN = data.filter((p) => String(p.status).toUpperCase() === "OPEN").length;
        console.warn(`FRONTEND_POSITION_REFRESH total=${data.length} open=${openN}`);
      }
      return data;
    },
    // 1s real-time refresh: the server monitor writes fresh marks every 1s, so this only reads the DB.
    refetchInterval: open ? 1_000 : false,
    enabled: open,
  });

  const { data: summary } = useQuery<BacktestTodaySummary>({
    queryKey: ["/api/backtest/today-summary", "all"],
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/backtest/today-summary?scope=all`);
      return res.json();
    },
    refetchInterval: open ? 1_000 : false,
    enabled: open,
  });

  const { data: brokerOrdersResp } = useQuery<{ mode: string; total: number; orders: BrokerOrderWithAlert[] }>({
    queryKey: ["/api/broker/orders"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/broker/orders?scope=all&limit=5000");
      return res.json();
    },
    refetchInterval: open && (tab === "live" || tab === "schwab") ? 3_000 : false,
    enabled: open && (tab === "live" || tab === "schwab"),
  });
  const brokerOrders = brokerOrdersResp?.orders ?? [];
  const liveAlertIdSet = new Set(positions.map((p) => Number(p.alertId)).filter((n) => Number.isFinite(n) && n > 0));
  const brokerOrdersForLiveScope = brokerOrders.filter((o) => liveAlertIdSet.has(Number(o.sourceAlertId)));
  const brokerUniqueTrades = new Set(brokerOrdersForLiveScope.map((o) => o.sourceAlertId)).size;

  // Legacy historical status no longer used (2-year engine disabled)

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
      await apiRequest("POST", "/api/backtest/clear", { date: selectedDate, confirm: CLEAR_CONFIRM_PHRASE });
      if (selectedDate === etDateOffset(0)) {
        await apiRequest("POST", "/api/trades/clear");
      }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["/api/backtest/today", selectedDate] });
      qc.invalidateQueries({ queryKey: ["/api/backtest/today-summary", selectedDate] });
      qc.invalidateQueries({ queryKey: ["/api/trades"] });
      qc.invalidateQueries({ queryKey: ["/api/daily-summary"] });
      qc.invalidateQueries({ queryKey: ["/api/pnl-summary"] });
      qc.invalidateQueries({ queryKey: ["/api/score-buckets"] });
      qc.invalidateQueries({ queryKey: ["/api/session-review"] });
      qc.invalidateQueries({ queryKey: ["/api/backfill/stats"] });
    },
  });

  const resetTestRunMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/backtest/reset-test-run", { confirm: CLEAR_CONFIRM_PHRASE });
      return res.json();
    },
    onSuccess: (data: any) => {
      qc.invalidateQueries({ queryKey: ["/api/backtest/today", "all"] });
      qc.invalidateQueries({ queryKey: ["/api/backtest/today-summary", "all"] });
      qc.invalidateQueries({ queryKey: ["/api/trades"] });
      qc.invalidateQueries({ queryKey: ["/api/broker/orders"] });
      toast({
        title: "Test run reset",
        description: data?.archiveBatchId
          ? `Cleared positions, alerts, and broker paper orders. Restorable from archive batch ${data.archiveBatchId}.`
          : "Cleared positions, alerts, and broker paper orders.",
      });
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
      qc.invalidateQueries({ queryKey: ["/api/daily-summary"] });
      qc.invalidateQueries({ queryKey: ["/api/pnl-summary"] });
      qc.invalidateQueries({ queryKey: ["/api/score-buckets"] });
      qc.invalidateQueries({ queryKey: ["/api/session-review"] });
      qc.invalidateQueries({ queryKey: ["/api/backfill/stats"] });
      toast({ title: "Alerts cleared", description: "Alert history is hidden from the UI; live scanning continues." });
    },
    onError: (err: Error) => {
      toast({ title: "Failed to clear alerts", description: err.message, variant: "destructive" });
    },
  });

  // ── Live stats ────────────────────────────────────────────────────────────
  const openPos   = positions.filter(p => p.status === "OPEN");
  const closed    = positions.filter(p => p.status === "CLOSED");
  const openUp    = openPos.filter(p => positionCash(p).pct >= 0);
  const openDown  = openPos.filter(p => positionCash(p).pct < 0);
  const avgOpenUp   = openUp.length   ? openUp.reduce((s, p)   => s + positionCash(p).pct, 0) / openUp.length   : 0;
  const avgOpenDown = openDown.length ? openDown.reduce((s, p) => s + positionCash(p).pct, 0) / openDown.length : 0;

  const winTrades  = closed.filter(p => positionCash(p).pct > 0);
  const flatTrades = closed.filter(p => positionCash(p).pct === 0);
  const lossTrades = closed.filter(p => positionCash(p).pct < 0);
  const wins   = winTrades.length;
  const losses = lossTrades.length;
  const decisive  = wins + losses;
  const winRate   = decisive ? (wins   / decisive) * 100 : 0;
  const lossRate  = decisive ? (losses / decisive) * 100 : 0;

  const grossGainsPct  = winTrades.reduce((s, p)  => s + positionCash(p).pct, 0);
  const grossLossesPct = lossTrades.reduce((s, p) => s + Math.abs(positionCash(p).pct), 0);
  const avgWin   = wins   ? grossGainsPct  / wins   : 0;
  const avgLoss  = losses ? -(grossLossesPct / losses) : 0;

  // Cash P&L for 1 contract: (exit − entry) × 100. Same prices drive the percent.
  function dollarPnl(p: BacktestPosition): number {
    return positionCash(p).dollars;
  }

  const totalDollar = closed.reduce((s, p) => s + dollarPnl(p), 0);

  const grossGainsDollar  = winTrades.reduce((s, p) => s + Math.max(0, dollarPnl(p)), 0);
  const grossLossesDollar = lossTrades.reduce((s, p) => s + Math.abs(Math.min(0, dollarPnl(p))), 0);
  const profitFactor = grossLossesDollar > 0 ? grossGainsDollar / grossLossesDollar : wins > 0 ? Infinity : 0;
  const investedByTradeDateClient: Record<string, number> = {};
  const pnlByTradeDateClient: Record<string, number> = {};
  for (const p of positions) {
    const entrySession =
      String(p.tradeDate ?? "").trim() || toEtYmdFromValue(p.entryTime as string | Date | null | undefined) || "";
    if (entrySession) {
      investedByTradeDateClient[entrySession] =
        (investedByTradeDateClient[entrySession] ?? 0) + debitOneContract(p.entryPrice);
    }
    const pnlSession = sessionDateForPositionPnlClient(p);
    if (!pnlSession) continue;
    pnlByTradeDateClient[pnlSession] = (pnlByTradeDateClient[pnlSession] ?? 0) + dollarPnl(p);
  }
  const displayFallback: BacktestTodaySummary = {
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
    totalInvestedDollar: positions.reduce((s, p) => s + debitOneContract(p.entryPrice), 0),
    investedOpenDollar: openPos.reduce((s, p) => s + debitOneContract(p.entryPrice), 0),
    investedClosedDollar: closed.reduce((s, p) => s + debitOneContract(p.entryPrice), 0),
    investedByTradeDate: investedByTradeDateClient,
    pnlByTradeDate: pnlByTradeDateClient,
  };
  const s = summary as Partial<BacktestTodaySummary> | undefined;
  const display: BacktestTodaySummary = {
    ...displayFallback,
    ...(s ?? {}),
    totalInvestedDollar: s?.totalInvestedDollar ?? displayFallback.totalInvestedDollar,
    investedOpenDollar: s?.investedOpenDollar ?? displayFallback.investedOpenDollar,
    investedClosedDollar: s?.investedClosedDollar ?? displayFallback.investedClosedDollar,
    investedByTradeDate:
      s?.investedByTradeDate && Object.keys(s.investedByTradeDate).length > 0
        ? s.investedByTradeDate
        : displayFallback.investedByTradeDate,
    pnlByTradeDate:
      s?.pnlByTradeDate && Object.keys(s.pnlByTradeDate).length > 0
        ? s.pnlByTradeDate
        : displayFallback.pnlByTradeDate,
  };

  const investedDayRows = [...new Set([
    ...Object.keys(display.investedByTradeDate ?? {}),
    ...Object.keys(display.pnlByTradeDate ?? {}),
  ])]
    .map((date) => ({
      date,
      invested: display.investedByTradeDate?.[date] ?? 0,
      pnl: display.pnlByTradeDate?.[date] ?? 0,
      count: positions.filter((p) => String(p.tradeDate) === date).length,
    }))
    .sort((a, b) => b.date.localeCompare(a.date));

  const schwabTotalInvested = brokerOrdersForLiveScope.reduce(
    (s, o) => s + debitOneContract(o.fillPrice) * Math.max(0, o.quantity),
    0,
  );

  const byStrategy: Record<string, BacktestPosition[]> = {};
  for (const p of closed) {
    if (!byStrategy[p.strategy]) byStrategy[p.strategy] = [];
    byStrategy[p.strategy].push(p);
  }

  /** Per-symbol closed stats — worst contributors to overall win rate first (losses, then low WR, then volume). */
  type SymClosed = { symbol: string; trades: number; wins: number; losses: number; flat: number; winRate: number; invested: number };
  const symClosedMap: Record<string, SymClosed> = {};
  for (const p of closed) {
    const sym = String(p.symbol ?? "").trim();
    if (!sym) continue;
    if (!symClosedMap[sym]) {
      symClosedMap[sym] = { symbol: sym, trades: 0, wins: 0, losses: 0, flat: 0, winRate: 0, invested: 0 };
    }
    const e = symClosedMap[sym];
    e.trades++;
    e.invested += debitOneContract(p.entryPrice);
    const pnl = positionCash(p).pct;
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

  // Schwab tab top metrics from unique alert-linked positions.
  const schwabPositionRows = Array.from(new Map(
    brokerOrdersForLiveScope
      .filter((o) => o.position)
      .map((o) => [o.sourceAlertId, o.position!]),
  ).values());
  const schwabClosed = schwabPositionRows.filter((p) => p.status === "CLOSED");
  const schwabOpen = schwabPositionRows.filter((p) => p.status === "OPEN");
  const schwabWins = schwabClosed.filter((p) => (p.pnlPct ?? 0) > 0).length;
  const schwabLosses = schwabClosed.filter((p) => (p.pnlPct ?? 0) < 0).length;
  const schwabDecisive = schwabWins + schwabLosses;
  const schwabWinRate = schwabDecisive ? (schwabWins / schwabDecisive) * 100 : 0;
  const schwabLossRate = schwabDecisive ? (schwabLosses / schwabDecisive) * 100 : 0;
  const schwabGrossGainsPct = schwabClosed.filter((p) => (p.pnlPct ?? 0) > 0).reduce((s, p) => s + Number(p.pnlPct ?? 0), 0);
  const schwabGrossLossesPct = schwabClosed.filter((p) => (p.pnlPct ?? 0) < 0).reduce((s, p) => s + Math.abs(Number(p.pnlPct ?? 0)), 0);
  const schwabAvgWin = schwabWins ? schwabGrossGainsPct / schwabWins : 0;
  const schwabAvgLoss = schwabLosses ? -(schwabGrossLossesPct / schwabLosses) : 0;
  const schwabProfitFactor = schwabGrossLossesPct > 0 ? schwabGrossGainsPct / schwabGrossLossesPct : schwabWins > 0 ? Infinity : 0;

  const strategyLabel: Record<string, string> = {
    SINGLE: "Single Stock",
    DEBIT_SPREAD: "Debit Spread",
    CREDIT_SPREAD: "Credit Spread",
  };


  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100vw-1rem)] sm:w-[calc(100vw-2rem)] max-w-6xl max-h-[95vh] sm:max-h-[90vh] p-0 gap-0 overflow-hidden flex flex-col bg-background border-border shadow-2xl">
        <div className="shrink-0 px-3 sm:px-6 pt-3 sm:pt-6 pb-3 border-b border-border/40 space-y-3">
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
                data-testid="tab-schwab-trades"
                onClick={() => setTab("schwab")}
                className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${tab === "schwab" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
              >
                Schwab Trades
              </button>
            </div>
            {tab === "live" && (
              <div className="flex items-center gap-2 p-1 bg-card rounded-lg border border-border">
                <span className="px-2 py-1.5 rounded-md text-[11px] font-medium bg-primary text-primary-foreground whitespace-nowrap">
                  Since Last Reset
                </span>
                <span className="text-[10px] text-muted-foreground">All trades moving forward until you reset</span>
              </div>
            )}
          </div>
          {isAdmin && tab === "live" && (
            <div className="flex items-center gap-2">
              <button
                onClick={() => {
                  if (!window.confirm("Clear displayed alerts? Rows are archived (hidden), not deleted; scanner and Schwab stay connected.")) return;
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
                  if (!confirmDestructive(`Clear all backtest positions for ${selectedDate}?`)) return;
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
                  if (!confirmDestructive("Reset full test run? This clears ALL positions, alerts, and broker paper orders across every date.")) return;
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
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-3 sm:px-6 py-4">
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
                  { label: "Total invested", value: formatInvested(display.totalInvestedDollar), sub: "sum of entry debits · 1 contract each", color: "text-sky-400" },
                  { label: "Open · at entry", value: formatInvested(display.investedOpenDollar), sub: "capital still in open positions", color: "text-amber-400" },
                ]} />

                {investedDayRows.length > 0 && (
                  <div className="rounded-xl border border-border overflow-hidden">
                    <div className="px-4 py-2 bg-muted/30 border-b border-border/50">
                      <h3 className="font-display text-xs font-semibold text-foreground uppercase tracking-wide">
                        Capital by session date (ET)
                      </h3>
                      <p className="text-[10px] text-muted-foreground mt-0.5">
                        Invested = entry debit that session. P&amp;L = realized only, on the ET session the position closed (open trades show $0 until closed).
                      </p>
                    </div>
                    <div className="overflow-x-auto max-h-40 overflow-y-auto">
                      <table className="w-full text-[11px]">
                        <thead className="text-muted-foreground bg-card/60 sticky top-0">
                          <tr>
                            <th className="text-left px-3 py-1.5 font-medium">Trade date</th>
                            <th className="text-right px-3 py-1.5 font-medium">Alerts</th>
                            <th className="text-right px-3 py-1.5 font-medium">Total invested</th>
                            <th className="text-right px-3 py-1.5 font-medium">P&amp;L</th>
                          </tr>
                        </thead>
                        <tbody>
                          {investedDayRows.map((row) => (
                            <tr key={row.date} className="border-t border-border/30 hover:bg-muted/20">
                              <td className="px-3 py-1.5 font-mono">{row.date}</td>
                              <td className="px-3 py-1.5 text-right text-muted-foreground">{row.count}</td>
                              <td className="px-3 py-1.5 text-right font-mono font-bold text-sky-400">{formatInvested(row.invested)}</td>
                              <td className={`px-3 py-1.5 text-right font-mono font-bold ${pnlDollarColor(row.pnl)}`}>
                                {formatPnlDollar(row.pnl)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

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
                            <th className="text-right px-3 py-1.5 font-medium">Invested</th>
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
                              <td className="px-3 py-1.5 text-right font-mono text-sky-400/90">{formatInvested(r.invested)}</td>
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
                  <div className="mt-2">
                    <div className="flex items-center justify-between mb-2 gap-2">
                      <h3 className="font-display font-semibold text-sm text-yellow-400 flex items-center gap-2 shrink-0">
                        <Clock className="w-4 h-4" /> Open Positions ({openPos.length})
                      </h3>
                      <div className="flex items-center gap-3 text-xs shrink-0">
                        <span className="flex items-center gap-1 text-emerald-400 font-bold">▲ {display.openUp} up <span className="font-normal text-emerald-400/70">avg +{display.avgOpenUp.toFixed(1)}%</span></span>
                        <span className="text-border">|</span>
                        <span className="flex items-center gap-1 text-red-400 font-bold">▼ {display.openDown} down <span className="font-normal text-red-400/70">avg {display.avgOpenDown.toFixed(1)}%</span></span>
                      </div>
                    </div>
                    <div className="rounded-xl border border-border overflow-x-auto max-w-full">
                      <table className="w-full min-w-[920px] text-xs">
                        <thead className="bg-card/80 text-muted-foreground">
                          <tr>
                            <th className="text-left px-2 py-2">Symbol</th>
                            <th className="text-left px-2 py-2">Dir</th>
                            <th className="text-left px-2 py-2">Strategy</th>
                            <th className="text-right px-2 py-2" title="Long strike; spreads show long / short (from book).">Strikes</th>
                            <th className="text-right px-2 py-2" title={expTitle()}>Exp</th>
                            <th className="text-right px-2 py-2">Opened</th>
                            <th className="text-right px-2 py-2">Entry</th>
                            <th className="text-right px-2 py-2">Invested</th>
                            <th className="text-right px-2 py-2">Current</th>
                            <th className="text-right px-2 py-2">P&L%</th>
                            <th className="text-right px-2 py-2 w-[4.5rem]">Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {openPos.map(p => {
                            const pnl = positionCash(p).pct;
                            const entry = parseFloat(p.entryPrice as string ?? "0");
                            const inv = debitOneContract(p.entryPrice);
                            const current = parseFloat(p.currentPrice as string ?? p.entryPrice as string ?? "0");
                            const isFlatFromEntry = entry > 0 && Math.abs(current - entry) < 0.005 && Math.abs(pnl) < 0.01;
                            const displayDir = (p.optionType ?? p.direction ?? "").toUpperCase();
                            return (
                              <tr key={p.id} className="border-t border-border/40 hover:bg-card/40">
                                <td className="px-2 py-2 font-display font-bold text-white">{p.symbol}</td>
                                <td className="px-2 py-2"><span className={displayDir === "CALL" ? "text-emerald-400 font-bold" : displayDir === "PUT" ? "text-red-400 font-bold" : "text-muted-foreground"}>{displayDir}</span></td>
                                <td className="px-2 py-2 text-muted-foreground truncate max-w-[6rem]" title={strategyLabel[p.strategy] ?? p.strategy}>{strategyLabel[p.strategy] ?? p.strategy}</td>
                                <td className="px-2 py-2 text-right font-mono whitespace-nowrap">{displayPositionStrikes(p)}</td>
                                <td className="px-2 py-2 text-right font-mono text-[11px]">{formatExp(p.expirationDate)}</td>
                                <td className="px-2 py-2 text-right">{formatCompactDateTimeET(p.entryTime)}</td>
                                <td className="px-2 py-2 text-right font-mono">${entry.toFixed(2)}</td>
                                <td className="px-2 py-2 text-right font-mono text-sky-400/90">{formatInvested(inv)}</td>
                                <td className="px-2 py-2 text-right font-mono whitespace-nowrap">
                                  ${current.toFixed(2)}
                                  {isFlatFromEntry && (
                                    <span className="ml-1 inline-flex rounded-full px-1.5 py-0.5 text-[9px] font-mono bg-muted/40 text-muted-foreground" title="Waiting for live quote">FLAT</span>
                                  )}
                                </td>
                                <td className={`px-2 py-2 text-right font-mono font-bold ${pnlColor(pnl)}`}>{pnlDisplay(pnl)}</td>
                                <td className="px-2 py-2 text-right">{exitBadge(null)}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {closed.length > 0 && (
                  <div className="flex flex-col gap-6 mt-6">
                {Object.entries(byStrategy).map(([strat, stratPos]) => {
                  const stratWins   = stratPos.filter(p => p.exitReason === "PROFIT_TARGET").length;
                  const stratLosses = stratPos.filter(p => p.exitReason === "STOP_LOSS").length;
                  const stratPnl    = stratPos.reduce((s, p) => s + positionCash(p).pct, 0);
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
                      <div className="rounded-xl border border-border overflow-x-auto max-w-full">
                        <table className="w-full min-w-[980px] text-xs">
                          <thead className="bg-card/80 text-muted-foreground">
                            <tr>
                              <th className="text-left px-2 py-2">Symbol</th>
                              <th className="text-left px-2 py-2">Dir</th>
                              <th className="text-right px-2 py-2" title="Long strike; spreads show long / short (from book).">Strikes</th>
                              <th className="text-right px-2 py-2" title={expTitle()}>Exp</th>
                              <th className="text-right px-2 py-2">Opened</th>
                              <th className="text-right px-2 py-2">Entry</th>
                              <th className="text-right px-2 py-2">Invested</th>
                              <th className="text-right px-2 py-2">Exit</th>
                              <th className="text-right px-2 py-2">Closed</th>
                              <th className="text-right px-2 py-2">P&L%</th>
                              <th className="text-right px-2 py-2 w-[4.5rem]">Result</th>
                            </tr>
                          </thead>
                          <tbody>
                            {stratPos.map(p => {
                              const pnl = positionCash(p).pct;
                              const displayDir = (p.optionType ?? p.direction ?? "").toUpperCase();
                              return (
                                <tr key={p.id} className="border-t border-border/40 hover:bg-card/40">
                                  <td className="px-2 py-2 font-display font-bold text-white">{p.symbol}</td>
                                  <td className="px-2 py-2"><span className={displayDir === "CALL" ? "text-emerald-400 font-bold" : displayDir === "PUT" ? "text-red-400 font-bold" : "text-muted-foreground"}>{displayDir}</span></td>
                                  <td className="px-2 py-2 text-right font-mono whitespace-nowrap">{displayPositionStrikes(p)}</td>
                                  <td className="px-2 py-2 text-right font-mono text-[11px]">{formatExp(p.expirationDate)}</td>
                                  <td className="px-2 py-2 text-right">{formatCompactDateTimeET(p.entryTime)}</td>
                                  <td className="px-2 py-2 text-right font-mono">${parseFloat(p.entryPrice as string).toFixed(2)}</td>
                                  <td className="px-2 py-2 text-right font-mono text-sky-400/90">{formatInvested(debitOneContract(p.entryPrice))}</td>
                                  <td className="px-2 py-2 text-right font-mono">${parseFloat(p.exitPrice as string ?? p.entryPrice as string).toFixed(2)}</td>
                                  <td className="px-2 py-2 text-right">{formatCompactDateTimeET(p.exitTime)}</td>
                                  <td className={`px-2 py-2 text-right font-mono font-bold ${pnlColor(pnl)}`}>{pnlDisplay(pnl)}</td>
                                  <td className="px-2 py-2 text-right">{exitBadge(p.exitReason, pnl)}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                          <tfoot className="bg-muted/20 text-muted-foreground">
                            <tr className="border-t border-border font-semibold">
                              <td colSpan={6} className="px-2 py-2 text-right">
                                {strategyLabel[strat] ?? strat} · subtotal
                              </td>
                              <td className="px-2 py-2 text-right font-mono text-sky-400">
                                {formatInvested(stratPos.reduce((s, p) => s + debitOneContract(p.entryPrice), 0))}
                              </td>
                              <td colSpan={4} className="px-2 py-2" />
                            </tr>
                          </tfoot>
                        </table>
                      </div>
                    </div>
                  );
                })}
                  </div>
                )}

                <p className="text-[10px] text-muted-foreground/50 text-center">
                  Unified run tracking: positions remain open until profit target, stop-loss, or manual reset. No fixed 5-day auto-close window.
                </p>
              </div>
            )}
          </>
        )}

        {/* ── SCHWAB TRADES TAB ───────────────────────────────────────────── */}
        {tab === "schwab" && (
          <div className="mt-6 flex flex-col gap-4">
            <StatCards cards={[
              { label: "Decisive Closes", value: String(schwabDecisive), sub: `${schwabOpen.length} open`, color: "text-primary" },
              { label: "Win Rate", value: schwabDecisive ? `${schwabWinRate.toFixed(0)}%` : "—", sub: `${schwabWins} wins`, color: schwabWinRate >= 50 ? "text-emerald-400" : schwabDecisive > 0 ? "text-orange-400" : "text-muted-foreground" },
              { label: "Loss Rate", value: schwabDecisive ? `${schwabLossRate.toFixed(0)}%` : "—", sub: `${schwabLosses} losses`, color: schwabLossRate > 50 ? "text-red-400" : schwabLossRate > 0 ? "text-orange-400" : "text-muted-foreground" },
              { label: "Avg Win", value: schwabWins ? `+${schwabAvgWin.toFixed(1)}%` : "—", sub: "per winner", color: "text-emerald-400" },
              { label: "Avg Loss", value: schwabLosses ? `${schwabAvgLoss.toFixed(1)}%` : "—", sub: "per loser", color: "text-red-400" },
              { label: "Profit Factor", value: schwabProfitFactor === Infinity ? "∞" : schwabProfitFactor > 0 ? `${schwabProfitFactor.toFixed(2)}×` : "—", sub: "gross gain ÷ gross loss", color: schwabProfitFactor >= 1 ? "text-emerald-400" : schwabProfitFactor > 0 ? "text-red-400" : "text-muted-foreground" },
              { label: "Total invested", value: formatInvested(schwabTotalInvested), sub: "fill × qty × 100 per leg", color: "text-sky-400" },
            ]} />
            <div className="flex items-center justify-between mb-2">
              <h3 className="font-display font-semibold text-sm text-primary flex items-center gap-2">
                <BarChart2 className="w-4 h-4" /> Schwab Paper Trades
              </h3>
              <span className="text-[10px] text-muted-foreground/60">
                {brokerUniqueTrades} linked trades ({brokerOrdersForLiveScope.length} order legs)
              </span>
            </div>
            <div className="rounded-xl border border-border overflow-x-auto overflow-y-hidden">
              <table className="w-full min-w-[1620px] text-xs">
                <thead className="bg-card/80 text-muted-foreground">
                  <tr>
                    <th className="text-left px-3 py-2">Time (ET)</th>
                    <th className="text-left px-3 py-2">Symbol</th>
                    <th className="text-left px-3 py-2">Side</th>
                    <th className="text-right px-3 py-2" title="Long / short strikes when spread (from book).">
                      Strikes
                    </th>
                    <th className="text-right px-3 py-2" title={expTitle()}>Exp</th>
                    <th className="text-right px-3 py-2">Qty</th>
                    <th className="text-right px-3 py-2">Entry</th>
                    <th className="text-right px-3 py-2" title="Debit: fill × qty × 100">Invested</th>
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
                  {brokerOrdersForLiveScope.length === 0 ? (
                    <tr>
                      <td colSpan={16} className="px-3 py-3 text-center text-muted-foreground">
                        No simulated broker orders yet.
                      </td>
                    </tr>
                  ) : brokerOrdersForLiveScope.map((o) => (
                    <tr key={o.id} className="border-t border-border/40 hover:bg-card/40">
                      <td className="px-3 py-2 font-mono text-muted-foreground">{formatTimeET(o.createdAt)}</td>
                      <td className="px-3 py-2 font-display font-bold text-white">{o.symbol}</td>
                      <td className="px-3 py-2">
                        <span className={o.side === "BUY" ? "text-emerald-400 font-bold" : "text-red-400 font-bold"}>
                          {o.side}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-right font-mono whitespace-nowrap">{displayBrokerOrderStrikes(o)}</td>
                      <td className="px-3 py-2 text-right font-mono">{formatExp(o.position?.expirationDate ?? o.alert?.expirationDate ?? null)}</td>
                      <td className="px-3 py-2 text-right font-mono">{o.quantity}</td>
                      <td className="px-3 py-2 text-right font-mono">${Number(o.fillPrice).toFixed(2)}</td>
                      <td className="px-3 py-2 text-right font-mono text-sky-400/90">
                        {formatInvested(debitOneContract(o.fillPrice) * Math.max(0, o.quantity))}
                      </td>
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
                {brokerOrdersForLiveScope.length > 0 && (
                  <tfoot className="bg-muted/20 border-t border-border">
                    <tr>
                      <td colSpan={7} className="px-3 py-2 text-right text-xs font-semibold text-muted-foreground">
                        Total invested (all legs)
                      </td>
                      <td className="px-3 py-2 text-right font-mono font-bold text-sky-400">
                        {formatInvested(schwabTotalInvested)}
                      </td>
                      <td colSpan={8} />
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </div>
        )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

