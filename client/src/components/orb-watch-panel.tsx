import { useQuery } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { TrendingUp, TrendingDown, Minus, RefreshCw } from "lucide-react";

interface OrbEntry {
  symbol: string;
  current: number | null;
  openPrice: number;
  orbHigh: number;
  orbLow: number;
  iv: number;
  status: "ABOVE" | "BELOW" | "INSIDE";
  distPct: number;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const PUT_ONLY  = new Set(["CRM","RCL","MU","BA","META","ADBE","NKE","UNH","SHOP","DIS","MA","AMD","CRWD","AMAT","SNOW","JNJ","LMT","NET","CAT","ABNB"]);
const CALL_ONLY = new Set(["GE","TXN","V","TSLA","AMZN","NVDA","COST","PANW","HD","NFLX","GOOGL","UBER","NOW","ARM","AAPL","MSFT","HON","APP","SPY","QQQ"]);

function getDirection(symbol: string) {
  if (PUT_ONLY.has(symbol))  return "PUT";
  if (CALL_ONLY.has(symbol)) return "CALL";
  return "BOTH";
}

export function OrbWatchPanel({ open, onOpenChange }: Props) {
  const { data = [], isLoading, refetch, isFetching, isError, error } = useQuery<OrbEntry[]>({
    queryKey: ["/api/orb-status"],
    refetchInterval: 30_000,
    enabled: open,
    staleTime: 15_000,
    retry: 1,
    // Keep last good grid visible when a refresh times out.
    placeholderData: (prev) => prev,
    queryFn: async () => {
      const baseUrl = import.meta.env.PROD ? "https://profitsnipe.net" : "";
      const res = await fetch(`${baseUrl}/api/orb-status`, {
        credentials: "include",
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        const text = (await res.text()) || res.statusText;
        throw new Error(`${res.status}: ${text}`);
      }
      return res.json();
    },
  });

  const above  = data.filter((d) => d.status === "ABOVE");
  const below  = data.filter((d) => d.status === "BELOW");
  // Sort INSIDE by proximity ascending (closest to breakout first)
  const inside = data.filter((d) => d.status === "INSIDE").sort((a, b) => a.distPct - b.distPct);

  // Combined sorted list: broken-out first, then inside by proximity
  const sorted = [
    ...above.sort((a, b) => b.distPct - a.distPct),
    ...below.sort((a, b) => b.distPct - a.distPct),
    ...inside,
  ];

  const showHardError = isError && data.length === 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl w-full max-h-[85vh] overflow-hidden flex flex-col bg-background border-border">
        <DialogHeader className="pb-2 border-b border-border/50 flex-shrink-0">
          <div className="flex items-center justify-between">
            <DialogTitle className="font-display text-lg flex items-center gap-2">
              <span className="text-orange-400 font-black">ORB</span>
              Opening Range Tracker
              <span className="text-muted-foreground text-xs font-normal font-mono ml-1">
                {data.length} symbols · sorted by proximity
              </span>
            </DialogTitle>
            <button
              data-testid="button-orb-refresh"
              onClick={() => refetch()}
              disabled={isFetching}
              className="p-1.5 rounded-md text-muted-foreground hover:text-white hover:bg-white/10 transition-colors disabled:opacity-40"
              title="Refresh prices"
            >
              <RefreshCw className={`w-4 h-4 ${isFetching ? "animate-spin" : ""}`} />
            </button>
          </div>
          <div className="flex items-center gap-3 mt-2 text-xs">
            <span className="flex items-center gap-1.5 px-2 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 font-bold">
              <TrendingUp className="w-3 h-3" /> {above.length} Above ORB
            </span>
            <span className="flex items-center gap-1.5 px-2 py-1 rounded-full bg-rose-500/10 border border-rose-500/20 text-rose-400 font-bold">
              <TrendingDown className="w-3 h-3" /> {below.length} Below ORB
            </span>
            <span className="flex items-center gap-1.5 px-2 py-1 rounded-full bg-muted/20 border border-border text-muted-foreground font-bold">
              <Minus className="w-3 h-3" /> {inside.length} Inside Range
            </span>
            {isError && data.length > 0 ? (
              <span className="text-amber-400/90 text-[10px] font-mono">refresh slow — showing last good</span>
            ) : null}
          </div>
        </DialogHeader>

        <div className="overflow-y-auto flex-1 py-3">
          {isLoading && data.length === 0 ? (
            <div className="flex items-center justify-center py-16 text-muted-foreground">
              <RefreshCw className="w-6 h-6 animate-spin mr-2" />
              Fetching prices...
            </div>
          ) : showHardError ? (
            <div className="flex flex-col items-center justify-center py-16 text-rose-400 text-sm gap-2">
              <span>ORB load failed — refresh or check Schwab connection.</span>
              <span className="text-muted-foreground text-xs font-mono">{String((error as Error)?.message ?? error)}</span>
              <button
                type="button"
                onClick={() => refetch()}
                className="text-orange-400 hover:text-orange-300 text-xs font-bold"
              >
                Retry now
              </button>
            </div>
          ) : sorted.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 text-muted-foreground text-sm gap-2">
              <span>No ORB bounds yet — waiting for session lock (after 9:45 AM ET).</span>
              <button
                type="button"
                onClick={() => refetch()}
                className="text-orange-400 hover:text-orange-300 text-xs font-bold"
              >
                Retry now
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2 px-1">
              {sorted.map((entry) => (
                <OrbCard key={entry.symbol} entry={entry} />
              ))}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function OrbCard({ entry }: { entry: OrbEntry }) {
  const { symbol, current, orbHigh, orbLow, iv, status, distPct } = entry;

  const isAbove  = status === "ABOVE";
  const isBelow  = status === "BELOW";
  const isInside = status === "INSIDE";
  const dir      = getDirection(symbol);

  // Heat-map for INSIDE: amber if <1% away, yellow if <2%, muted if farther
  const proximityHeat = isInside
    ? distPct < 0.5  ? "border-orange-400/50 bg-orange-400/8"
    : distPct < 1.0  ? "border-amber-400/40 bg-amber-400/6"
    : distPct < 2.0  ? "border-yellow-400/25 bg-yellow-400/4"
    : "border-border/40 bg-card/50"
    : "";

  const containerCls = isAbove
    ? "border-emerald-500/40 bg-emerald-500/8"
    : isBelow
    ? "border-rose-500/40 bg-rose-500/8"
    : proximityHeat;

  const statusBadgeCls = isAbove
    ? "bg-emerald-500/20 text-emerald-400 border-emerald-500/30"
    : isBelow
    ? "bg-rose-500/20 text-rose-400 border-rose-500/30"
    : distPct < 1.0
    ? "bg-orange-500/20 text-orange-400 border-orange-500/30"
    : "bg-muted/20 text-muted-foreground border-border";

  const priceColor = isAbove ? "text-emerald-400" : isBelow ? "text-rose-400"
    : distPct < 1.0 ? "text-orange-300" : "text-white";

  const dirBadgeCls = dir === "CALL"
    ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/25"
    : dir === "PUT"
    ? "bg-rose-500/15 text-rose-400 border-rose-500/25"
    : "bg-muted/15 text-muted-foreground border-border/40";

  const rangeSpread = orbHigh - orbLow;
  const pctInRange = rangeSpread > 0 && current != null
    ? Math.max(0, Math.min(100, ((current - orbLow) / rangeSpread) * 100))
    : 50;

  return (
    <div
      data-testid={`orb-card-${symbol}`}
      className={`rounded-xl border p-3 flex flex-col gap-2 transition-colors ${containerCls}`}
    >
      <div className="flex items-center justify-between gap-1">
        <span className="font-display font-bold text-sm text-white">{symbol}</span>
        <div className="flex items-center gap-1">
          <span className={`text-[8px] font-black uppercase tracking-widest px-1 py-0.5 rounded border ${dirBadgeCls}`}>
            {dir}
          </span>
          <span className={`text-[8px] font-black uppercase tracking-widest px-1 py-0.5 rounded border ${statusBadgeCls}`}>
            {isAbove ? "▲" : isBelow ? "▼" : distPct < 1.0 ? "⚡" : "—"}
          </span>
        </div>
      </div>

      <div className={`text-xl font-mono font-bold tabular-nums leading-none ${priceColor}`}>
        {current != null ? `$${current.toFixed(current >= 100 ? 2 : 2)}` : "—"}
      </div>

      <div className="flex justify-between text-[9px] font-mono text-muted-foreground/60">
        <span className="text-emerald-500/70">H {orbHigh.toFixed(2)}</span>
        <span className="text-rose-500/70">L {orbLow.toFixed(2)}</span>
      </div>

      <div className="h-1.5 rounded-full bg-white/10 relative overflow-hidden">
        <div className="absolute inset-0 rounded-full bg-white/5" />
        <div
          className={`absolute top-0 bottom-0 w-2 -ml-1 rounded-full transition-all ${
            isAbove ? "bg-emerald-400" : isBelow ? "bg-rose-400"
            : distPct < 1.0 ? "bg-orange-400" : "bg-white/50"
          }`}
          style={{ left: `${Math.max(2, Math.min(95, pctInRange))}%` }}
        />
      </div>

      <div className="flex items-center justify-between text-[9px] text-muted-foreground/60 font-mono">
        <span className={distPct < 1.0 && isInside ? "text-orange-400 font-bold" : ""}>
          {isInside ? `${distPct.toFixed(2)}% to edge` : `${distPct.toFixed(2)}% past`}
        </span>
        <span>IV {iv}%</span>
      </div>
    </div>
  );
}
