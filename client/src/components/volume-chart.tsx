import { useMemo, useEffect, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Card, Badge, cn, Button } from "./ui-elements";
import { type OptionTradesListResponse } from "@shared/routes";
import { alertFilterFlags, emitScanMetrics } from "@/lib/alert-filter-display";
import {
  COND_GAMMA_MIN,
  COND_BLOCK_MIN,
  COND_VOL_OI_MIN_ABS_VOL,
  COND_VOL_OI_MIN_ABS_OI,
} from "@shared/scanner-filters";
import { creditSpreadMetrics, debitSpreadMetrics, spreadWidthUsd, legMid, spreadLegBuyPrice, spreadLegSellPrice, debitSpreadNaturalNet, creditSpreadNaturalNet } from "@shared/spread-math";
import { 
  BarChart, 
  Bar, 
  XAxis, 
  YAxis, 
  Tooltip, 
  ResponsiveContainer, 
  Cell,
  LineChart,
  Line,
  ReferenceLine,
  AreaChart,
  Area,
  Label,
  ComposedChart
} from "recharts";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { format } from "date-fns";
import { Zap, Activity, TrendingUp, TrendingDown, Radar, Loader2, BookOpen, CheckCircle2, ShieldCheck, ChevronDown, ChevronUp, Target } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { formatPriceDisplay, getBestDisplayPrice, createPricingDebugInfo, hasCompletePricingData } from "@/lib/pricing-utils";

interface VolumeChartProps {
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

const PUT_ONLY  = new Set(["CRM","RCL","MU","BA","META","ADBE","NKE","UNH","SHOP","DIS","MA","AMD","CRWD","AMAT","SNOW","JNJ","LMT","NET","CAT","ABNB"]);
const CALL_ONLY = new Set(["GE","TXN","V","TSLA","AMZN","NVDA","COST","PANW","HD","NFLX","GOOGL","UBER","NOW","ARM","AAPL","MSFT","HON","APP","SPY","QQQ"]);

const LIVE_OPTIONS_CHAIN_MS = 2_000;

export function VolumeChart({ trades }: VolumeChartProps) {
  const [highlightedTrade, setHighlightedTrade] = useState<any>(null);
  const [isDetailsOpen, setIsDetailsOpen] = useState(false);
  const [activeAlert, setActiveAlert] = useState<string | null>(null);
  const [orbExpanded, setOrbExpanded] = useState(true);
  const { toast } = useToast();

  // Log-trade form state
  const [logFormOpen, setLogFormOpen] = useState(false);
  const [logStrategy, setLogStrategy] = useState<"SINGLE" | "CREDIT_SPREAD" | "DEBIT_SPREAD">("DEBIT_SPREAD");
  const [logContracts, setLogContracts] = useState(1);
  const [logEntryPrice, setLogEntryPrice] = useState("");
  const [logMidPrice, setLogMidPrice] = useState<string | null>(null); // mid price for slippage comparison
  const [logNotes, setLogNotes] = useState("");
  const [logSaved, setLogSaved] = useState(false);
  const [quoteAgeSec, setQuoteAgeSec] = useState<number | null>(null);

  // Compute the next Friday on or after 14 days from now (options always expire on Fridays)
  const twoWeekExpiryDate = useMemo(() => {
    const d = new Date();
    d.setDate(d.getDate() + 14);
    while (d.getDay() !== 5) d.setDate(d.getDate() + 1);
    return d;
  }, []);

  // Live spot prices - reduced polling to prevent memory pressure
  const { data: livePrices } = useQuery<Record<string, number>>({
    queryKey: ["/api/prices"],
    refetchInterval: 10_000, // Increased from 5_000
    staleTime: 0,
  });

  // ORB scanner status for all symbols - reduced polling
  const { data: orbStatus = [] } = useQuery<any[]>({
    queryKey: ["/api/orb-status"],
    refetchInterval: 15_000, // Increased from 5_000
    staleTime: 0,
  });

  // Live Schwab chain + OPTIONS_BOOK large-flow tape (all scanner symbols, 10s refresh)
  const { data: largeFlowRows = [] } = useQuery<any[]>({
    queryKey: ["/api/options-flow/large-orders"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/options-flow/large-orders");
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data) ? data : [];
    },
    refetchInterval: 30_000,
    staleTime: 25_000,
  });

  // Volume Distribution: live flow tape + ranked alerts overlay.

  // Real 30-day OHLC from Polygon (fetched when dialog opens)
  const { data: ohlcBars } = useQuery<any[]>({
    queryKey: ["/api/ohlc", highlightedTrade?.symbol],
    enabled: isDetailsOpen && !!highlightedTrade?.symbol,
    staleTime: 60 * 60_000,
    queryFn: async () => {
      const res = await fetch(`/api/ohlc?symbol=${highlightedTrade.symbol}`);
      if (!res.ok) return [];
      return res.json();
    },
  });

  const { data: optionsChain, isLoading: isLoadingChain, isFetching: isFetchingChain } = useQuery<any>({
    queryKey: [
      "/api/options-chain",
      highlightedTrade?.symbol,
      highlightedTrade?.strikePrice,
      highlightedTrade?.optionType,
      highlightedTrade?.tradeType,
      highlightedTrade?.expirationDate,
      highlightedTrade?.strategy,
      highlightedTrade?.shortStrikePrice,
    ],
    enabled: isDetailsOpen && !!highlightedTrade?.symbol,
    staleTime: 0,
    refetchInterval: isDetailsOpen ? LIVE_OPTIONS_CHAIN_MS : false,
    refetchIntervalInBackground: true,
    queryFn: async () => {
      const params = new URLSearchParams({
        symbol: highlightedTrade.symbol,
        strike: String(Number(highlightedTrade.strikePrice)),
        type: highlightedTrade.optionType,
        iv: String(highlightedTrade.impliedVolatility ?? 0.25),
        tradeType: highlightedTrade.tradeType ?? "BUY",
        expiry: highlightedTrade.expirationDate ?? "",
        strategy: highlightedTrade.strategy ?? (highlightedTrade.spreadNetDebit ? "DEBIT_SPREAD" : "SINGLE"),
        shortStrike: highlightedTrade.shortStrikePrice
          ? String(Number(highlightedTrade.shortStrikePrice))
          : "",
        _: String(Date.now()),
      });
      const res = await apiRequest("GET", `/api/options-chain?${params}`);
      return res.json();
    },
  });

  useEffect(() => {
    if (!isDetailsOpen) {
      setQuoteAgeSec(null);
      return;
    }
    const tick = () => {
      const ms = optionsChain?.quotedAtMs ?? (optionsChain?.quotedAt ? Date.parse(optionsChain.quotedAt) : NaN);
      if (!Number.isFinite(ms)) {
        setQuoteAgeSec(null);
        return;
      }
      setQuoteAgeSec(Math.max(0, Math.round((Date.now() - ms) / 1000)));
    };
    tick();
    const id = setInterval(tick, 500);
    return () => clearInterval(id);
  }, [isDetailsOpen, optionsChain?.quotedAtMs, optionsChain?.quotedAt]);

  useEffect(() => {
    if (activeAlert) {
      const timer = setTimeout(() => setActiveAlert(null), 5000);
      return () => clearTimeout(timer);
    }
  }, [activeAlert]);

  useEffect(() => {
    // Set a default ticker if none selected to ensure "the chart" is always visible
    if (!highlightedTrade && trades.length > 0) {
      setHighlightedTrade(trades[0]);
    }
  }, [trades, highlightedTrade]);

  useEffect(() => {
    const handleHighlight = (e: any) => {
      setHighlightedTrade(e.detail);
    };
    const handleOpenDetails = (e: any) => {
      setHighlightedTrade(e.detail);
      setIsDetailsOpen(true);
    };
    window.addEventListener('highlight-trade', handleHighlight);
    window.addEventListener('open-trade-details', handleOpenDetails);
    return () => {
      window.removeEventListener('highlight-trade', handleHighlight);
      window.removeEventListener('open-trade-details', handleOpenDetails);
    };
  }, []);

  // Reset log form when the detail dialog is closed
  useEffect(() => {
    if (!isDetailsOpen) {
      setLogFormOpen(false);
      setLogSaved(false);
      setLogStrategy("SINGLE");
      setLogContracts(1);
      setLogEntryPrice("");
      setLogMidPrice(null);
      setLogNotes("");
    }
  }, [isDetailsOpen]);

  // Auto-fill entry price when strategy selection or live Schwab pricing changes
  useEffect(() => {
    if (!logFormOpen) return;
    const chain = optionsChain;
    const prem = Number(highlightedTrade?.premium ?? 0);
    const spreadDebit = Number(highlightedTrade?.spreadNetDebit ?? 0);
    const legMid = (leg: { mid?: number; bid?: number; ask?: number } | null | undefined) => {
      if (!leg) return null;
      if (leg.mid != null) return leg.mid;
      if (leg.bid != null && leg.ask != null) return (leg.bid + leg.ask) / 2;
      return null;
    };

    if (logStrategy === "SINGLE") {
      const mid = chain?.single ? legMid(chain.single) : null;
      const fill = chain?.single?.ask ?? null;
      if (mid != null) setLogMidPrice(mid.toFixed(2));
      if (fill != null) setLogEntryPrice(Math.max(0.01, fill).toFixed(2));
      else if (prem > 0) setLogEntryPrice(prem.toFixed(2));
    } else if (logStrategy === "CREDIT_SPREAD") {
      const cs = chain?.creditSpread;
      if (cs?.legsComplete && chain?.creditSoldLeg && chain?.creditBoughtLeg) {
        const mid = cs.netCredit;
        const fill = chain.creditSoldLeg.bid - chain.creditBoughtLeg.ask;
        setLogMidPrice(mid.toFixed(2));
        setLogEntryPrice(Math.max(0, fill).toFixed(2));
      }
    } else {
      const ds = chain?.debitSpread;
      if (ds?.legsComplete && chain?.debitBoughtLeg && chain?.debitSoldLeg) {
        const mid = ds.netDebit;
        const fill = chain.debitBoughtLeg.ask - chain.debitSoldLeg.bid;
        setLogMidPrice(mid.toFixed(2));
        setLogEntryPrice(Math.max(0, fill).toFixed(2));
      } else if (spreadDebit > 0) {
        setLogMidPrice(spreadDebit.toFixed(2));
        setLogEntryPrice(spreadDebit.toFixed(2));
      }
    }
  }, [logStrategy, logFormOpen, optionsChain, highlightedTrade]);

  // Mutation to save a trade log
  const logMutation = useMutation({
    mutationFn: (payload: any) => apiRequest("POST", "/api/trade-logs", payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/trade-logs"] });
      setLogSaved(true);
      toast({ title: "Trade logged!", description: `${highlightedTrade?.symbol} ${logStrategy.replace("_", " ")} saved to your journal.` });
    },
    onError: () => toast({ title: "Failed to log trade", variant: "destructive" }),
  });

  const distribution = useMemo(() => {
    const byTicker: Record<string, { calls: number; puts: number }> = {};
    let callsTotal = 0;
    let putsTotal = 0;
    let parsedCallRows = 0;
    let parsedPutRows = 0;
    let flowRows = 0;

    const ingest = (tickerRaw: string, sideRaw: string, volumeRaw: number) => {
      const ticker = String(tickerRaw ?? "").toUpperCase().trim();
      const volume = Number(volumeRaw ?? 0);
      if (!ticker || !Number.isFinite(volume) || volume <= 0) return;
      if (!byTicker[ticker]) byTicker[ticker] = { calls: 0, puts: 0 };
      const side = String(sideRaw ?? "").toUpperCase();
      if (side === "CALL" || side.startsWith("C")) {
        byTicker[ticker].calls += volume;
        callsTotal += volume;
        parsedCallRows += 1;
      } else if (side === "PUT" || side.startsWith("P")) {
        byTicker[ticker].puts += volume;
        putsTotal += volume;
        parsedPutRows += 1;
      }
    };

    // Live Schwab chain + OPTIONS_BOOK depth (all scanner symbols)
    for (const row of largeFlowRows) {
      flowRows += 1;
      const bookVol = Math.max(Number(row.bookBidDepth ?? 0), Number(row.bookAskDepth ?? 0));
      const chainVol = Number(row.volume ?? 0);
      ingest(row.symbol, row.optionType, Math.max(chainVol, bookVol));
    }

    // Ranked alerts (same rows as Live Order Flow table)
    for (const row of trades) {
      const ticker = String((row as any).symbol ?? (row as any).ticker ?? "");
      const explicitSide = String((row as any).optionType ?? (row as any).side ?? "").toUpperCase();
      const contractSymbol = String((row as any).contractSymbol ?? (row as any).contract ?? (row as any).optionSymbol ?? "").toUpperCase();
      const inferredSide = contractSymbol.includes("C") ? "CALL" : contractSymbol.includes("P") ? "PUT" : "";
      const side = explicitSide || inferredSide;
      ingest(ticker, side, Number((row as any).volume ?? 0));
    }

    const chartData = Object.entries(byTicker)
      .map(([symbol, agg]) => ({
        symbol,
        calls: agg.calls,
        puts: agg.puts,
        total: agg.calls + agg.puts,
      }))
      .filter((r) => r.total > 0)
      .sort((a, b) => b.total - a.total)
      .slice(0, 8);

    return {
      chartData,
      debug: {
        rows: trades.length,
        flowRows,
        tickers: Object.keys(byTicker).length,
        callsTotal,
        putsTotal,
        parsedCallRows,
        parsedPutRows,
      },
    };
  }, [trades, largeFlowRows]);

  const gammaTrendData = useMemo(() => {
    if (!highlightedTrade) return [];

    const spot    = livePrices?.[highlightedTrade.symbol] ?? Number(highlightedTrade.stockPrice);
    const iv      = Number(highlightedTrade.impliedVolatility) || 0.35;
    const DTE     = 21;
    const T       = DTE / 365;
    const r       = 0.045;
    const detectedStrike = Number(highlightedTrade.strikePrice);
    const detectedVol    = Number(highlightedTrade.volume) || 10000;

    // Determine strike spacing based on stock price
    const spacing = spot < 30 ? 0.5 : spot < 60 ? 1 : spot < 150 ? 2.5 : spot < 300 ? 5 : spot < 600 ? 10 : spot < 1500 ? 25 : 50;

    // Build 13 strikes centred near ATM
    const centerStrike = Math.round(spot / spacing) * spacing;
    const strikes: number[] = [];
    for (let i = -6; i <= 6; i++) strikes.push(parseFloat((centerStrike + i * spacing).toFixed(4)));

    return strikes.map(K => {
      const d1   = (Math.log(spot / K) + (r + 0.5 * iv * iv) * T) / (iv * Math.sqrt(T));
      const phi  = Math.exp(-0.5 * d1 * d1) / Math.sqrt(2 * Math.PI);
      const gamma = phi / (spot * iv * Math.sqrt(T));

      // Simulate OI concentration — denser near ATM, lighter OTM
      const moneyness = Math.abs(K - spot) / (spot * iv);
      const oiSim     = Math.exp(-0.5 * moneyness * moneyness) * detectedVol;
      // Boost volume at the detected strike to show the actual signal
      const volume = Math.abs(K - detectedStrike) < spacing * 0.6 ? detectedVol : oiSim * 0.6;

      return {
        strike: K,
        gamma: parseFloat(gamma.toFixed(6)),
        volume: Math.round(volume),
        isDetected: Math.abs(K - detectedStrike) < spacing * 0.6,
      };
    }).sort((a, b) => a.strike - b.strike);
  }, [highlightedTrade, livePrices]);


  const CustomTooltip = ({ active, payload, label }: any) => {
    if (active && payload && payload.length) {
      return (
        <div className="bg-card/95 border border-border p-3 rounded-lg shadow-xl backdrop-blur-md">
          <p className="font-display font-bold mb-2">Strike: ${label}</p>
          <div className="space-y-1 font-mono text-sm">
            {payload[0] && payload[0].name === "calls" ? (
              <>
                <p className="text-[hsl(var(--success))]">Calls: {payload[0].value?.toLocaleString()}</p>
                <p className="text-[hsl(var(--danger))]">Puts: {payload[1]?.value?.toLocaleString()}</p>
              </>
            ) : (
              <>
                <p className="text-primary font-bold">Gamma: {Number(payload[0]?.value || 0).toFixed(4)}</p>
                {payload[1] && <p className="text-secondary">Volume: {payload[1].value?.toLocaleString()}</p>}
              </>
            )}
          </div>
        </div>
      );
    }
    return null;
  };

  const detailSpot = highlightedTrade
    ? (livePrices?.[highlightedTrade.symbol] ?? Number(highlightedTrade.stockPrice))
    : 0;

  return (
    <div className="flex flex-col gap-6">
      {activeAlert && (
        <div className="fixed top-6 right-6 z-[100] animate-in fade-in slide-in-from-top-4 duration-500">
          <div className="bg-primary border-2 border-primary-foreground/20 text-primary-foreground px-6 py-4 rounded-xl shadow-2xl backdrop-blur-xl flex items-center gap-4 min-w-[300px]">
            <Zap className="w-6 h-6 animate-pulse" />
            <div className="flex flex-col">
              <span className="text-xs font-black uppercase tracking-[0.2em] opacity-70">System Execution</span>
              <span className="font-display font-bold text-sm tracking-tight">{activeAlert}</span>
            </div>
          </div>
        </div>
      )}

      <Card className="h-full min-h-[300px] flex flex-col p-5">
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-display font-semibold text-foreground">Volume Distribution</h3>
          {distribution.chartData.length > 0 && (
            <span className="text-[10px] text-emerald-400/80 font-medium uppercase tracking-wider">Live Alert Flow</span>
          )}
        </div>
        <div className="flex-1 w-full min-h-[250px]">
          {distribution.chartData.length > 0 ? (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={distribution.chartData} margin={{ top: 0, right: 0, left: -20, bottom: 0 }}>
                <XAxis 
                  dataKey="symbol" 
                  axisLine={false} 
                  tickLine={false} 
                  tick={{ fill: 'hsl(var(--muted-foreground))', fontSize: 12, fontFamily: 'var(--font-mono)' }} 
                  dy={10}
                />
                <YAxis 
                  axisLine={false} 
                  tickLine={false} 
                  tick={{ fill: 'hsl(var(--muted-foreground))', fontSize: 12, fontFamily: 'var(--font-mono)' }}
                  tickFormatter={(val) => val >= 1000 ? `${(val/1000).toFixed(1)}k` : val}
                />
                <Tooltip cursor={{ fill: 'hsl(var(--muted)/0.5)' }} content={<CustomTooltip />} />
                <Bar dataKey="calls" stackId="a" fill="hsl(var(--success))" radius={[0, 0, 4, 4]}>
                  {distribution.chartData.map((entry, index) => (
                    <Cell 
                      key={`cell-${index}`} 
                      fill={highlightedTrade?.symbol === entry.symbol ? 'hsl(var(--primary))' : 'hsl(var(--success))'} 
                    />
                  ))}
                </Bar>
                <Bar dataKey="puts" stackId="a" fill="hsl(var(--danger))" radius={[4, 4, 0, 0]}>
                  {distribution.chartData.map((entry, index) => (
                    <Cell 
                      key={`cell-${index}`} 
                      fill={highlightedTrade?.symbol === entry.symbol ? 'hsl(var(--primary)/0.8)' : 'hsl(var(--danger))'} 
                    />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          ) : (
            <div className="w-full h-full flex items-center justify-center text-muted-foreground text-sm">
              {distribution.debug.rows > 0
                ? `${distribution.debug.rows} row${distribution.debug.rows === 1 ? "" : "s"} — awaiting call/put volume`
                : "Waiting for live alerts…"}
            </div>
          )}
        </div>
        <div className="mt-2 text-[10px] text-muted-foreground font-mono">
          rows:{distribution.debug.rows} · tickers:{distribution.debug.tickers} · calls total:{distribution.debug.callsTotal.toLocaleString()} · puts total:{distribution.debug.putsTotal.toLocaleString()} · parsed call rows:{distribution.debug.parsedCallRows} · parsed put rows:{distribution.debug.parsedPutRows}
        </div>
      </Card>

      {highlightedTrade && (() => {
        const liveSpot = livePrices?.[highlightedTrade.symbol];
        const spotDisplay = liveSpot ?? Number(highlightedTrade.stockPrice);
        const detailSpot = liveSpot ?? Number(highlightedTrade.stockPrice);
        const detectedStrike = Number(highlightedTrade.strikePrice);
        const pctFromSpot = liveSpot ? ((detectedStrike - liveSpot) / liveSpot * 100) : null;
        const otmLabel = pctFromSpot !== null
          ? `${Math.abs(pctFromSpot).toFixed(1)}% ${pctFromSpot > 0 ? 'OTM' : 'ITM'}`
          : null;
        return (
          <Card className="p-5 flex flex-col gap-4 animate-in fade-in slide-in-from-right-4 duration-300 border-primary/20 bg-primary/5">
            <div className="flex items-center justify-between">
              <div className="space-y-1">
                <h3 className="font-display font-semibold text-lg text-foreground flex items-center gap-2">
                  <Activity className="w-5 h-5 text-primary" />
                  Gamma Distribution · {highlightedTrade.symbol}
                </h3>
                <div className="flex items-center gap-2 flex-wrap">
                  <Badge variant="outline" className="font-mono" data-testid="badge-live-spot">
                    {liveSpot ? '● LIVE' : 'SPOT'} ${spotDisplay.toFixed(2)}
                  </Badge>
                  <Badge variant="outline" className="font-mono text-[10px]" data-testid="badge-detected-strike">
                    Strike ${(() => { const v = detectedStrike; return v % 1 === 0 ? v.toFixed(0) : v.toFixed(2); })()} {highlightedTrade.optionType}
                  </Badge>
                  {otmLabel && (
                    <Badge className="font-mono text-[10px] bg-amber-500/20 text-amber-400 border-none" data-testid="badge-otm">
                      {otmLabel}
                    </Badge>
                  )}
                </div>
              </div>
              <Button
                variant="default"
                size="sm"
                onClick={() => setIsDetailsOpen(true)}
                className="h-9 shadow-lg shadow-primary/20"
                data-testid="button-analyze-trade"
              >
                Analyze Trade
              </Button>
            </div>

            <div className="h-[300px] w-full relative border border-border/50 rounded-lg bg-background/50 overflow-hidden">
              {gammaTrendData.length > 1 ? (
                <ResponsiveContainer width="100%" height="100%">
                <ComposedChart data={gammaTrendData} margin={{ top: 16, right: 24, left: -10, bottom: 28 }}>
                    <defs>
                      <linearGradient id="gammaGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%"  stopColor="hsl(var(--primary))" stopOpacity={0.35}/>
                        <stop offset="95%" stopColor="hsl(var(--primary))" stopOpacity={0}/>
                      </linearGradient>
                    </defs>
                    <XAxis
                      dataKey="strike"
                      type="number"
                      domain={['dataMin - 5', 'dataMax + 5']}
                      axisLine={false}
                      tickLine={false}
                      tick={{ fill: 'hsl(var(--muted-foreground))', fontSize: 10, fontFamily: 'var(--font-mono)' }}
                      tickFormatter={(v) => `$${v}`}
                      label={{ value: 'Strike Price', position: 'insideBottom', offset: -10, fill: 'hsl(var(--muted-foreground))', fontSize: 10 }}
                    />
                    <YAxis
                      yAxisId="vol"
                      orientation="right"
                      axisLine={false}
                      tickLine={false}
                      tick={{ fill: 'hsl(var(--muted-foreground))', fontSize: 9 }}
                      tickFormatter={(v) => v >= 1000 ? `${(v/1000).toFixed(0)}k` : v}
                      width={36}
                    />
                    <YAxis
                      yAxisId="gamma"
                      orientation="left"
                      axisLine={false}
                      tickLine={false}
                      tick={{ fill: 'hsl(var(--muted-foreground))', fontSize: 9 }}
                      tickFormatter={(v) => v.toFixed(3)}
                      width={42}
                    />
                    <Tooltip
                      content={({ active, payload, label }) => {
                        if (!active || !payload?.length) return null;
                        return (
                          <div className="bg-card/95 border border-border p-2 rounded-lg shadow-xl text-[10px] font-mono">
                            <p className="text-muted-foreground mb-1">Strike ${label}</p>
                            {payload.map((p: any) => (
                              <p key={p.name} style={{ color: p.color }}>
                                {p.name === 'volume' ? `Volume: ${Number(p.value).toLocaleString()}` : `Gamma: ${Number(p.value).toFixed(4)}`}
                              </p>
                            ))}
                          </div>
                        );
                      }}
                    />
                    <Bar yAxisId="vol" dataKey="volume" name="volume" fill="hsl(var(--success)/0.25)" radius={[2,2,0,0]}>
                      {gammaTrendData.map((entry, i) => (
                        <Cell
                          key={i}
                          fill={(entry as any).isDetected
                            ? 'hsl(var(--primary)/0.70)'
                            : entry.strike > (liveSpot ?? spotDisplay)
                              ? 'hsl(var(--success)/0.35)'
                              : 'hsl(var(--danger)/0.35)'}
                        />
                      ))}
                    </Bar>
                    <Area
                      yAxisId="gamma"
                      type="monotone"
                      dataKey="gamma"
                      name="gamma"
                      stroke="hsl(var(--primary))"
                      fill="url(#gammaGrad)"
                      strokeWidth={2}
                      dot={false}
                    />
                    {liveSpot && (
                      <ReferenceLine yAxisId="gamma" x={liveSpot} stroke="hsl(var(--primary))" strokeWidth={2}>
                        <Label value="SPOT" position="top" fill="hsl(var(--primary))" fontSize={10} fontWeight="bold" />
                      </ReferenceLine>
                    )}
                    <ReferenceLine yAxisId="gamma" x={detectedStrike} stroke="hsl(var(--warning))" strokeDasharray="4 3" strokeWidth={1.5}>
                      <Label value={`K $${(() => { const v = detectedStrike; return v % 1 === 0 ? v.toFixed(0) : v.toFixed(2); })()}`} position="insideTopRight" fill="hsl(var(--warning))" fontSize={9} />
                    </ReferenceLine>
                  </ComposedChart>
                </ResponsiveContainer>
              ) : (
                <div className="flex flex-col items-center justify-center h-full text-muted-foreground text-xs gap-2">
                  <Activity className="w-6 h-6 opacity-30" />
                  <span>Accumulating flow data for {highlightedTrade.symbol}…</span>
                </div>
              )}
            </div>

            <div className="grid grid-cols-3 gap-3 text-[10px] uppercase tracking-tighter font-semibold border-t border-border/50 pt-3">
              <div className="flex items-center gap-1.5 text-primary">
                <div className="w-3 h-3 rounded-sm bg-primary/30 border border-primary/60" />
                Gamma Exposure
              </div>
              <div className="flex items-center gap-1.5 text-emerald-400">
                <div className="w-3 h-3 rounded-sm bg-emerald-500/35 border border-emerald-500/50" />
                Call Side Vol
              </div>
              <div className="flex items-center gap-1.5 text-red-400">
                <div className="w-3 h-3 rounded-sm bg-red-500/35 border border-red-500/50" />
                Put Side Vol
              </div>
            </div>

            {gammaTrendData.length > 0 && (
              <div className="rounded-lg border border-border/50 bg-background/40 p-3">
                <div className="flex items-center justify-between mb-2">
                  <h4 className="text-[11px] font-black uppercase tracking-widest text-white">
                    Gamma By Strike
                  </h4>
                  <span className="text-[10px] font-mono text-primary">
                    Peak @ ${gammaTrendData.reduce((a, b) => (a.gamma > b.gamma ? a : b)).strike.toFixed(2)}
                  </span>
                </div>
                <div className="overflow-x-auto max-h-44 overflow-y-auto rounded border border-border/40">
                  <table className="w-full text-[10px] font-mono">
                    <thead className="bg-card/80 text-muted-foreground">
                      <tr>
                        <th className="px-2 py-1 text-left">Strike</th>
                        <th className="px-2 py-1 text-right">Gamma</th>
                        <th className="px-2 py-1 text-right">Dist %</th>
                        <th className="px-2 py-1 text-right">Vol</th>
                      </tr>
                    </thead>
                    <tbody>
                      {gammaTrendData.map((g, idx) => {
                        const distPct = detailSpot > 0 ? ((g.strike - detailSpot) / detailSpot) * 100 : 0;
                        return (
                          <tr
                            key={`${g.strike}-${idx}`}
                            className={cn(
                              "border-t border-border/30",
                              g.isDetected && "bg-[hsl(var(--warning))]/10",
                            )}
                          >
                            <td className={cn("px-2 py-1", g.isDetected ? "text-[hsl(var(--warning))] font-bold" : "text-foreground")}>
                              ${g.strike.toFixed(2)}
                            </td>
                            <td className={cn("px-2 py-1 text-right", g.gamma > 0.01 ? "text-emerald-300 font-bold" : "text-muted-foreground")}>
                              {g.gamma.toFixed(4)}
                            </td>
                            <td className={cn("px-2 py-1 text-right", distPct >= 0 ? "text-emerald-400/80" : "text-rose-400/80")}>
                              {distPct >= 0 ? "+" : ""}{distPct.toFixed(2)}%
                            </td>
                            <td className="px-2 py-1 text-right text-muted-foreground">{Number(g.volume).toLocaleString()}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </Card>
        );
      })()}

      <Dialog open={isDetailsOpen} onOpenChange={setIsDetailsOpen}>
        <DialogContent className="w-[calc(100vw-1rem)] sm:w-auto max-w-2xl max-h-[95vh] sm:max-h-[92vh] flex flex-col overflow-hidden bg-card border-border shadow-2xl p-0">
          <DialogHeader className="px-3 sm:px-6 pt-3 sm:pt-4 pb-3 border-b border-border/50 shrink-0">
            <div className="flex items-center justify-between">
              <Badge className="text-xs px-2.5 py-0.5 bg-primary/20 text-primary border-primary/30 uppercase tracking-widest font-bold">
                {highlightedTrade?.symbol} Alert
              </Badge>
              <div className="hidden sm:flex gap-2">
                <Badge variant="outline" className="font-mono text-xs">
                  IV: {(Number(highlightedTrade?.impliedVolatility) * 100).toFixed(1)}%
                </Badge>
                <Badge variant="outline" className="font-mono text-xs">
                  Gamma: {Number(highlightedTrade?.gamma).toFixed(4)}
                </Badge>
                {highlightedTrade?.rankScore != null && highlightedTrade?.rankLabel != null && (
                  <Badge
                    variant="outline"
                    className="font-mono text-xs border-amber-400/40 text-amber-200 bg-amber-400/10"
                    title="Live rank (0–100)"
                  >
                    {highlightedTrade.rankLabel} · {Number(highlightedTrade.rankScore)}
                  </Badge>
                )}
              </div>
            </div>
            <DialogTitle className="text-lg sm:text-2xl font-display font-bold pt-2 flex items-center gap-2 sm:gap-3">
              <span className={highlightedTrade?.optionType === "CALL" ? "text-[hsl(var(--success))]" : "text-[hsl(var(--danger))]"}>
                {highlightedTrade?.optionType}
              </span>
              ${Number(highlightedTrade?.strikePrice).toFixed(2)}
              <span className="hidden sm:inline text-sm font-normal text-muted-foreground ml-1">
                exp{" "}
                <span className="text-foreground font-bold">
                  {(() => {
                    const raw = highlightedTrade?.expirationDate;
                    if (raw && raw.match(/^\d{4}-\d{2}-\d{2}$/)) {
                      return format(new Date(raw + "T12:00:00"), "MMM d, yyyy");
                    }
                    return optionsChain?.tradeExpiry
                      ? format(new Date(optionsChain.tradeExpiry + "T12:00:00"), "MMM d, yyyy")
                      : format(twoWeekExpiryDate, "MMM d, yyyy");
                  })()}
                </span>
              </span>
            </DialogTitle>
          </DialogHeader>

          <div className="overflow-y-auto flex-1 px-3 sm:px-6 pb-4">

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 sm:gap-3 py-2">
            {(() => {
              const scan = highlightedTrade
                ? emitScanMetrics(highlightedTrade as Record<string, unknown>)
                : null;
              return (
            <>
            <div className="space-y-1">
              <p className="text-[10px] text-muted-foreground uppercase tracking-[0.2em] font-bold">Volume</p>
              <p className="text-lg font-mono font-bold leading-none">
                {(scan?.volume ?? 0).toLocaleString()}
                <span className="text-[10px] text-muted-foreground ml-1">Contracts</span>
              </p>
              <p className="text-xs font-bold flex items-center gap-1 text-[hsl(var(--warning))]">
                <TrendingUp className="w-3 h-3" />
                vs OI {(scan?.openInterest ?? 0).toLocaleString()}
                {scan && highlightedTrade?.scanVolume != null ? " at alert" : ""}
              </p>
            </div>
            <div className="space-y-1">
              <p className="text-[10px] text-muted-foreground uppercase tracking-[0.2em] font-bold">Premium</p>
              <div className="flex items-center gap-2">
                <p className="text-lg font-mono font-bold leading-none text-foreground">
                  ${highlightedTrade ? getBestDisplayPrice({
                    premium: Number(highlightedTrade.premium),
                    spreadNetDebit: highlightedTrade.spreadNetDebit != null ? Number(highlightedTrade.spreadNetDebit) : null,
                    bidPrice: highlightedTrade.bidPrice ? Number(highlightedTrade.bidPrice) : null,
                    askPrice: highlightedTrade.askPrice ? Number(highlightedTrade.askPrice) : null,
                    markPrice: highlightedTrade.markPrice ? Number(highlightedTrade.markPrice) : null,
                    fillPrice: highlightedTrade.fillPrice ? Number(highlightedTrade.fillPrice) : null,
                    expectedPrice: highlightedTrade.expectedPrice ? Number(highlightedTrade.expectedPrice) : null,
                    tradeType: highlightedTrade.tradeType as "BUY" | "SELL"
                  }).toFixed(2) : "0.00"}
                </p>
              </div>
              <p className="text-[10px] text-muted-foreground font-medium italic">
                ${highlightedTrade ? (getBestDisplayPrice({
                  premium: Number(highlightedTrade.premium),
                  spreadNetDebit: highlightedTrade.spreadNetDebit != null ? Number(highlightedTrade.spreadNetDebit) : null,
                  bidPrice: highlightedTrade.bidPrice ? Number(highlightedTrade.bidPrice) : null,
                  askPrice: highlightedTrade.askPrice ? Number(highlightedTrade.askPrice) : null,
                  markPrice: highlightedTrade.markPrice ? Number(highlightedTrade.markPrice) : null,
                  fillPrice: highlightedTrade.fillPrice ? Number(highlightedTrade.fillPrice) : null,
                  expectedPrice: highlightedTrade.expectedPrice ? Number(highlightedTrade.expectedPrice) : null,
                  tradeType: highlightedTrade.tradeType as "BUY" | "SELL"
                }) * 100).toLocaleString() : "0"}/unit
                {!highlightedTrade || !hasCompletePricingData({
                  premium: Number(highlightedTrade.premium),
                  bidPrice: highlightedTrade.bidPrice ? Number(highlightedTrade.bidPrice) : null,
                  askPrice: highlightedTrade.askPrice ? Number(highlightedTrade.askPrice) : null,
                  markPrice: highlightedTrade.markPrice ? Number(highlightedTrade.markPrice) : null,
                  fillPrice: highlightedTrade.fillPrice ? Number(highlightedTrade.fillPrice) : null,
                  expectedPrice: highlightedTrade.expectedPrice ? Number(highlightedTrade.expectedPrice) : null,
                  tradeType: highlightedTrade.tradeType as "BUY" | "SELL"
                }) ? " (Est.)" : ""}
              </p>
            </div>
            <div className="space-y-1">
              <p className="text-[10px] text-muted-foreground uppercase tracking-[0.2em] font-bold">Sentiment</p>
              <Badge variant={highlightedTrade?.tradeType === "BUY" ? "success" : "danger"} className="h-6 px-3 text-xs font-black italic">
                {highlightedTrade?.tradeType} SIDE
              </Badge>
              <p className="text-[10px] text-muted-foreground font-bold mt-0.5 uppercase">Aggressive</p>
            </div>
            </>
              );
            })()}
          </div>

          {/* Signal Conditions — 5-condition scorecard */}
          {(() => {
            const t       = highlightedTrade;
            if (!t) return null;
            const row = t as Record<string, unknown>;
            const flags = alertFilterFlags(row);
            const scan = emitScanMetrics(row);
            const spotAtAlert = Number(t.stockPrice);
            const liveSpot = livePrices?.[t.symbol] ?? spotAtAlert;
            const orbH    = Number(t.openingHigh);
            const orbL    = Number(t.openingLow);
            const isCall  = t.optionType?.toUpperCase() === "CALL";
            const orbPassAtAlert = flags.orb;
            const orbPassLive = isCall ? liveSpot > orbH : liveSpot < orbL;
            const volOIPass = flags.volOi;
            const volume = scan.volume;
            const oi = scan.openInterest;
            const notional = scan.notionalUsd;
            const gamma = scan.gamma;
            const bookDepth = scan.bookDepth;

            const conditions = [
              {
                key: "ORB",
                label: "Opening Range Break",
                pass: orbPassAtAlert,
                detail: isCall
                  ? `$${spotAtAlert.toFixed(2)} > $${orbH.toFixed(2)} high (at alert)${
                      Math.abs(spotAtAlert - liveSpot) > 0.008
                        ? ` · live $${liveSpot.toFixed(2)} ${orbPassLive ? "still outside" : "now inside"} ORB`
                        : ""
                    }`
                  : `$${spotAtAlert.toFixed(2)} < $${orbL.toFixed(2)} low (at alert)${
                      Math.abs(spotAtAlert - liveSpot) > 0.008
                        ? ` · live $${liveSpot.toFixed(2)} ${orbPassLive ? "still outside" : "now inside"} ORB`
                        : ""
                    }`,
                color: "orange",
              },
              {
                key: "γ",
                label: "Gamma Level",
                pass: flags.gamma,
                detail: `${gamma.toFixed(4)} ≥ ${COND_GAMMA_MIN}`,
                color: "yellow",
              },
              {
                key: "V/OI",
                label: "Volume / Open Interest",
                pass: volOIPass,
                detail: volOIPass
                  ? `Vol ${volume.toLocaleString()} > OI ${oi.toLocaleString()} (at alert · min vol ${COND_VOL_OI_MIN_ABS_VOL})`
                  : `${volume.toLocaleString()} vol vs ${oi.toLocaleString()} OI at alert — need vol > OI, vol ≥${COND_VOL_OI_MIN_ABS_VOL}, OI ≥${COND_VOL_OI_MIN_ABS_OI}`,
                color: "blue",
              },
              {
                key: "$$$",
                label: "Notional Size",
                pass: flags.notional,
                detail: `$${(notional / 1_000).toFixed(0)}k leg flow (vol × leg prem × 100)`,
                color: "green",
              },
              {
                key: "BLK",
                label: "Block Trade",
                pass: flags.block,
                detail: flags.block
                  ? scan.bookDepthSampled
                    ? `${bookDepth.toLocaleString()} book depth (tape ${volume.toLocaleString()} · ≥ ${COND_BLOCK_MIN})`
                    : `${volume.toLocaleString()} tape vol (book n/a · ≥ ${COND_BLOCK_MIN})`
                  : scan.bookDepthSampled
                    ? `${bookDepth.toLocaleString()} book depth — need ≥ ${COND_BLOCK_MIN} stacked`
                    : `${volume.toLocaleString()} tape vol — need ≥ ${COND_BLOCK_MIN} (book not sampled)`,
                color: "purple",
              },
            ] as const;

            const passCount = flags.totalHits;

            const colorMap: Record<string, string> = {
              orange: "text-orange-400 border-orange-400/30 bg-orange-400/5",
              yellow: "text-yellow-400 border-yellow-400/30 bg-yellow-400/5",
              blue:   "text-blue-400   border-blue-400/30   bg-blue-400/5",
              green:  "text-green-400  border-green-400/30  bg-green-400/5",
              purple: "text-purple-400 border-purple-400/30 bg-purple-400/5",
            };

            return (
              <div className="mb-3 rounded-xl border border-border/50 bg-muted/30 p-3">
                <div className="flex items-center justify-between mb-2">
                  <h4 className="text-[10px] font-black uppercase tracking-widest flex items-center gap-1.5 text-muted-foreground">
                    <ShieldCheck className="w-3.5 h-3.5" /> Signal Conditions
                  </h4>
                  <span className={cn(
                    "text-[10px] font-black font-mono px-2 py-0.5 rounded border",
                    passCount >= 5
                      ? "text-[hsl(var(--warning))] border-[hsl(var(--warning))]/40 bg-[hsl(var(--warning))]/10"
                      : passCount >= 4
                        ? "text-sky-300 border-sky-400/40 bg-sky-400/10"
                        : "text-muted-foreground border-muted/30"
                  )}>
                    {passCount}/5 PASSED
                    {flags.fromSnapshot ? "" : " · est."}
                  </span>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5">
                  {conditions.map(c => (
                    <div
                      key={c.key}
                      className={cn(
                        "flex flex-col items-center gap-0.5 border rounded-lg p-1.5 text-center",
                        c.pass ? colorMap[c.color] : "text-muted-foreground/30 border-muted/15 bg-transparent"
                      )}
                    >
                      <span className="text-[11px] font-black font-mono">{c.key}</span>
                      <span className="text-[8px] font-semibold uppercase leading-tight opacity-80">{c.label}</span>
                      <span className="text-[8px] font-mono opacity-70 mt-0.5">{c.detail}</span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })()}

          {/* Opening Range Breakdown — clickable expandable panel */}
          {(() => {
            const t = highlightedTrade;
            if (!t) return null;
            const spot  = detailSpot;
            const orbH  = Number(t.openingHigh);
            const orbL  = Number(t.openingLow);
            const isCall = t.optionType?.toUpperCase() === "CALL";
            const rangeWidth = ((orbH - orbL) / orbL) * 100;
            const aboveRange = spot > orbH;
            const belowRange = spot < orbL;

            // Clamp position within range for the visual bar (0–100%)
            const barPct = Math.max(0, Math.min(100,
              ((spot - orbL) / (orbH - orbL)) * 100
            ));

            const statusLabel = aboveRange ? "ABOVE RANGE ↑" : belowRange ? "BELOW RANGE ↓" : "INSIDE RANGE";
            const statusColor = aboveRange
              ? "text-emerald-400 border-emerald-400/40 bg-emerald-400/10"
              : belowRange
              ? "text-rose-400 border-rose-400/40 bg-rose-400/10"
              : "text-yellow-400 border-yellow-400/40 bg-yellow-400/10";

            const orbPasses = isCall ? aboveRange : belowRange;

            return (
              <div className="mb-3 rounded-xl border border-orange-400/20 bg-orange-400/5 overflow-hidden">
                <button
                  data-testid="button-orb-expand"
                  className="w-full flex items-center justify-between px-3 py-2.5 hover:bg-orange-400/10 transition-colors"
                  onClick={() => setOrbExpanded(v => !v)}
                >
                  <div className="flex items-center gap-2">
                    <Target className="w-3.5 h-3.5 text-orange-400" />
                    <span className="text-[10px] font-black uppercase tracking-widest text-orange-400">Opening Range Breakdown</span>
                    <span className={cn("text-[9px] font-black font-mono px-1.5 py-0.5 rounded border", statusColor)}>
                      {statusLabel}
                    </span>
                    {orbPasses && <span className="text-[9px] font-black text-orange-400">✓ ORB TRIGGERED</span>}
                  </div>
                  {orbExpanded
                    ? <ChevronUp className="w-3.5 h-3.5 text-orange-400/60" />
                    : <ChevronDown className="w-3.5 h-3.5 text-orange-400/60" />}
                </button>

                {orbExpanded && (
                  <div className="px-3 pb-3 flex flex-col gap-3">
                    {/* Key data grid */}
                    <div className="grid grid-cols-4 gap-2">
                      <div className="flex flex-col gap-0.5">
                        <span className="text-[9px] text-muted-foreground uppercase tracking-widest font-bold">ORB High</span>
                        <span className="text-xs font-mono font-bold text-emerald-400">${orbH.toFixed(2)}</span>
                      </div>
                      <div className="flex flex-col gap-0.5">
                        <span className="text-[9px] text-muted-foreground uppercase tracking-widest font-bold">ORB Low</span>
                        <span className="text-xs font-mono font-bold text-rose-400">${orbL.toFixed(2)}</span>
                      </div>
                      <div className="flex flex-col gap-0.5">
                        <span className="text-[9px] text-muted-foreground uppercase tracking-widest font-bold">Current Price</span>
                        <span className="text-xs font-mono font-bold text-white">${spot.toFixed(2)}</span>
                      </div>
                      <div className="flex flex-col gap-0.5">
                        <span className="text-[9px] text-muted-foreground uppercase tracking-widest font-bold">Range Width</span>
                        <span className="text-xs font-mono font-bold text-orange-400">{rangeWidth.toFixed(2)}%</span>
                      </div>
                    </div>

                    {/* Visual price bar */}
                    <div className="flex flex-col gap-1">
                      <div className="flex justify-between text-[8px] font-mono text-muted-foreground">
                        <span className="text-rose-400">${orbL.toFixed(2)} LOW</span>
                        <span className="text-emerald-400">HIGH ${orbH.toFixed(2)}</span>
                      </div>
                      <div className="relative h-5 rounded-md bg-muted/40 border border-white/10 overflow-visible">
                        {/* ORB zone fill */}
                        <div className="absolute inset-0 rounded-md bg-orange-400/10" />
                        {/* Low marker */}
                        <div className="absolute left-0 top-0 bottom-0 w-0.5 bg-rose-400/60" />
                        {/* High marker */}
                        <div className="absolute right-0 top-0 bottom-0 w-0.5 bg-emerald-400/60" />
                        {/* Price cursor */}
                        <div
                          className={cn(
                            "absolute top-0 bottom-0 w-0.5 transition-all",
                            aboveRange ? "bg-emerald-400" : belowRange ? "bg-rose-400" : "bg-white"
                          )}
                          style={{ left: aboveRange ? "100%" : belowRange ? "0%" : `${barPct}%` }}
                        >
                          <div className={cn(
                            "absolute -top-4 left-1/2 -translate-x-1/2 text-[8px] font-mono font-black whitespace-nowrap px-1 rounded",
                            aboveRange ? "text-emerald-400" : belowRange ? "text-rose-400" : "text-white"
                          )}>
                            ${spot.toFixed(2)}
                          </div>
                        </div>
                      </div>
                      <div className="text-[8px] text-muted-foreground text-center">
                        {aboveRange
                          ? `Price is $${(spot - orbH).toFixed(2)} (+${((spot - orbH) / orbH * 100).toFixed(2)}%) above the opening high`
                          : belowRange
                          ? `Price is $${(orbL - spot).toFixed(2)} (${((spot - orbL) / orbL * 100).toFixed(2)}%) below the opening low`
                          : `Price is inside the opening range · ${((spot - orbL) / (orbH - orbL) * 100).toFixed(0)}% from low`}
                      </div>
                    </div>

                    {/* Strategy hint */}
                    <div className={cn(
                      "rounded-lg border px-2.5 py-1.5 text-[9px] leading-relaxed",
                      orbPasses
                        ? "border-orange-400/30 bg-orange-400/5 text-orange-300"
                        : "border-muted/20 bg-muted/10 text-muted-foreground"
                    )}>
                      {orbPasses
                        ? isCall
                          ? `✓ CALL ORB signal confirmed — price broke above the ${rangeWidth.toFixed(2)}% opening range. Bullish momentum bias.`
                          : `✓ PUT ORB signal confirmed — price broke below the ${rangeWidth.toFixed(2)}% opening range. Bearish momentum bias.`
                        : `ORB not yet triggered. ${isCall ? "Needs price above $" + orbH.toFixed(2) + " to confirm bullish break." : "Needs price below $" + orbL.toFixed(2) + " to confirm bearish break."}`}
                    </div>
                  </div>
                )}
              </div>
            );
          })()}

            <div className="mb-3 h-[180px] w-full border border-border/50 rounded-xl bg-slate-950 p-3 relative overflow-hidden shadow-inner">
            <div className="absolute top-4 left-5 z-10">
              <div className="flex items-center gap-2">
                <span className="text-base font-mono font-black text-white tracking-tighter">${detailSpot.toFixed(2)}</span>
                <Badge className="bg-blue-500 text-white hover:bg-blue-600 text-[10px] font-bold px-2 py-0">SPOT</Badge>
                {ohlcBars && ohlcBars.length > 1 && (() => {
                  const last = ohlcBars[ohlcBars.length - 1];
                  const prev = ohlcBars[ohlcBars.length - 2];
                  const chg = ((last.close - prev.close) / prev.close * 100);
                  return (
                    <span className={`text-[11px] font-bold font-mono ${chg >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
                      {chg >= 0 ? "+" : ""}{chg.toFixed(2)}%
                    </span>
                  );
                })()}
              </div>
            </div>

            {ohlcBars && ohlcBars.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={ohlcBars} margin={{ top: 60, right: 10, left: 10, bottom: 10 }}>
                  <defs>
                    <linearGradient id="priceGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.25}/>
                      <stop offset="95%" stopColor="#3b82f6" stopOpacity={0}/>
                    </linearGradient>
                  </defs>
                  <XAxis dataKey="date" tick={{ fontSize: 9, fill: "#64748b" }} tickFormatter={d => format(new Date(d + "T12:00:00"), "MMM d")} interval="preserveStartEnd" />
                  <YAxis hide domain={["auto", "auto"]} />
                  <Tooltip
                    content={({ active, payload }) => {
                      if (!active || !payload?.length) return null;
                      const d = payload[0].payload;
                      return (
                        <div className="bg-slate-900 border border-slate-700 rounded-lg p-2 text-[10px] font-mono">
                          <p className="text-slate-400 mb-1">{d.date}</p>
                          <p className="text-white">O: ${d.open.toFixed(2)}</p>
                          <p className="text-emerald-400">H: ${d.high.toFixed(2)}</p>
                          <p className="text-rose-400">L: ${d.low.toFixed(2)}</p>
                          <p className="text-blue-400 font-bold">C: ${d.close.toFixed(2)}</p>
                        </div>
                      );
                    }}
                  />
                  <Area type="monotone" dataKey="close" stroke="#3b82f6" strokeWidth={2} fill="url(#priceGrad)" dot={false} isAnimationActive={false} />
                  <ReferenceLine y={Number(highlightedTrade?.strikePrice)} stroke="#f59e0b" strokeDasharray="4 3" strokeWidth={2}>
                    <Label value={`STRIKE $${(() => { const v = Number(highlightedTrade?.strikePrice); return v % 1 === 0 ? v.toFixed(0) : v.toFixed(2); })()}`} position="right" fill="#f59e0b" fontSize={9} fontWeight="bold" />
                  </ReferenceLine>
                </AreaChart>
              </ResponsiveContainer>
            ) : (
              <div className="flex items-center justify-center h-full">
                <Loader2 className="w-5 h-5 animate-spin text-slate-500" />
              </div>
            )}

            <div className="absolute bottom-3 right-5 text-[9px] font-black text-slate-600 uppercase tracking-[0.2em]">
              30-Day Price · Schwab
            </div>
          </div>

          <div className="p-4 rounded-xl bg-muted/40 border border-white/5 backdrop-blur-sm">
            <h4 className="text-[10px] font-black uppercase tracking-widest mb-3 flex items-center gap-2 text-yellow-500">
              <Zap className="w-4 h-4" /> Strategy Breakdown
            </h4>
            {(() => {
              const prem = Number(highlightedTrade?.premium ?? 0);
              const chainReady = !!optionsChain && !isLoadingChain;
              const chainLive = chainReady && optionsChain?.pricingModel?.includes("Schwab");

              const localBullish = highlightedTrade?.optionType === 'CALL';
              const isBullish: boolean = chainReady ? (optionsChain.isBullish ?? localBullish) : localBullish;

              const singleType  = chainReady ? (optionsChain.singleType ?? (isBullish ? 'call' : 'put')) : (isBullish ? 'call' : 'put');
              const creditType  = chainReady ? (optionsChain.creditType  ?? (isBullish ? 'put'  : 'call')) : (isBullish ? 'put'  : 'call');
              const debitType   = chainReady ? (optionsChain.debitType   ?? (isBullish ? 'call' : 'put'))  : (isBullish ? 'call' : 'put');

              const fmtK = (n: number | string) => { const v = Number(n); return v % 1 === 0 ? v.toFixed(0) : v.toFixed(2); };

              const legMid = (leg: { mid?: number; bid?: number; ask?: number } | null | undefined) => {
                if (!leg) return null;
                if (leg.mid != null && Number.isFinite(leg.mid)) return leg.mid;
                if (leg.bid != null && leg.ask != null && leg.bid > 0 && leg.ask > 0) {
                  return (leg.bid + leg.ask) / 2;
                }
                return null;
              };

              const singleMetrics = optionsChain?.singleMetrics;
              const singleCost =
                chainLive && singleMetrics?.ask != null
                  ? singleMetrics.ask
                  : chainLive && singleMetrics?.mid != null
                    ? singleMetrics.mid
                    : chainReady && optionsChain.single
                      ? spreadLegBuyPrice(optionsChain.single)
                      : null;
              const singleTotal = singleCost != null ? singleCost * 100 : null;

              const creditSpread = optionsChain?.creditSpread;
              const soldLeg = chainReady ? spreadLegSellPrice(optionsChain.creditSoldLeg) : null;
              const boughtLeg = chainReady ? spreadLegBuyPrice(optionsChain.creditBoughtLeg) : null;
              const creditWidthFromStrikes =
                optionsChain?.creditSoldStrike != null && optionsChain?.creditBoughtStrike != null
                  ? spreadWidthUsd(
                      Number(optionsChain.creditSoldStrike),
                      Number(optionsChain.creditBoughtStrike),
                    )
                  : 0;
              const creditFromLegs =
                soldLeg != null && boughtLeg != null && creditWidthFromStrikes > 0
                  ? creditSpreadMetrics(creditWidthFromStrikes, Math.max(0, soldLeg - boughtLeg))
                  : null;
              const netCredit =
                chainReady && optionsChain.creditSoldLeg && optionsChain.creditBoughtLeg
                  ? creditSpreadNaturalNet(optionsChain.creditSoldLeg, optionsChain.creditBoughtLeg)
                  : creditFromLegs?.netCredit ??
                    (creditSpread?.legsComplete ? creditSpread.netCredit : null);
              const creditMaxProfit =
                creditSpread?.legsComplete
                  ? creditSpread.maxProfitUsd
                  : creditFromLegs?.maxProfitUsd ?? null;
              const creditMaxLoss =
                creditSpread?.legsComplete
                  ? creditSpread.maxRiskUsd
                  : creditFromLegs?.maxRiskUsd ?? null;

              const debitSpread = optionsChain?.debitSpread;
              const debitBuyLeg = chainReady ? spreadLegBuyPrice(optionsChain.debitBoughtLeg) : null;
              const debitSellLeg = chainReady ? spreadLegSellPrice(optionsChain.debitSoldLeg) : null;
              const debitWidthFromStrikes =
                optionsChain?.debitBoughtStrike != null && optionsChain?.debitSoldStrike != null
                  ? spreadWidthUsd(
                      Number(optionsChain.debitBoughtStrike),
                      Number(optionsChain.debitSoldStrike),
                    )
                  : 0;
              const debitFromLegs =
                debitBuyLeg != null && debitSellLeg != null && debitWidthFromStrikes > 0
                  ? debitSpreadMetrics(debitWidthFromStrikes, Math.max(0, debitBuyLeg - debitSellLeg))
                  : null;
              const netDebit =
                chainReady && optionsChain.debitBoughtLeg && optionsChain.debitSoldLeg
                  ? debitSpreadNaturalNet(optionsChain.debitBoughtLeg, optionsChain.debitSoldLeg)
                  : debitFromLegs?.netDebit ??
                    (debitSpread?.legsComplete ? debitSpread.netDebit : null);
              const debitMaxRisk =
                debitSpread?.legsComplete
                  ? debitSpread.maxRiskUsd
                  : debitFromLegs?.maxRiskUsd ?? null;
              const debitMaxProfit =
                debitSpread?.legsComplete
                  ? debitSpread.maxProfitUsd
                  : debitFromLegs?.maxProfitUsd ?? null;

              const priceLabel = chainLive ? "Natural" : "—";
              const quotedAt = optionsChain?.quotedAt
                ? format(new Date(optionsChain.quotedAt), "HH:mm:ss")
                : null;

              const tradeExpiry = highlightedTrade?.expirationDate;
              const debitExpiry = optionsChain?.debitExpiry;
              const creditExpiryDate = optionsChain?.creditExpiry;

              const creditName = isBullish ? 'Bull Put Spread' : 'Bear Call Spread';
              const debitName  = isBullish ? 'Bull Call Spread'  : 'Bear Put Spread';
              const creditDir  = isBullish ? 'above' : 'below';

              const Unavailable = ({ label }: { label: string }) => (
                <div className="flex items-center gap-2 text-muted-foreground text-xs">
                  {isLoadingChain || isFetchingChain ? (
                    <><Loader2 className="w-3 h-3 animate-spin" /> Fetching Schwab quotes…</>
                  ) : (
                    <span>{label} — Schwab quote unavailable</span>
                  )}
                </div>
              );

              return (
                <div className="grid grid-cols-1 gap-2">
                  {quotedAt && (
                    <p className="text-[9px] font-mono text-right flex items-center justify-end gap-1.5">
                      <span
                        className={cn(
                          "inline-block w-1.5 h-1.5 rounded-full",
                          quoteAgeSec != null && quoteAgeSec <= 3
                            ? "bg-emerald-400 animate-pulse"
                            : isFetchingChain
                              ? "bg-amber-400 animate-pulse"
                              : "bg-muted-foreground",
                        )}
                      />
                      Schwab live · {quotedAt} ET
                      {quoteAgeSec != null ? ` · ${quoteAgeSec}s ago` : ""}
                      {isFetchingChain ? " · updating…" : ""}
                    </p>
                  )}
                  {/* ── Choice 1: Single Option ── */}
                  <div className="p-3 rounded-xl border-2 border-emerald-500/20 bg-emerald-500/5 flex flex-col gap-1.5 shadow-sm">
                    <div className="flex justify-between items-center border-b border-emerald-500/10 pb-1.5">
                      <span className="text-[11px] font-black text-emerald-400 uppercase tracking-wider">Choice 1: Single Option</span>
                      <div className="flex items-center gap-1.5">
                        {tradeExpiry && (
                          <Badge className="bg-amber-500/20 text-amber-400 hover:bg-amber-500/30 text-[9px] border-none font-mono">
                            Exp {format(new Date(tradeExpiry + "T12:00:00"), "MMM d, yyyy")}
                          </Badge>
                        )}
                        <Badge className="bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30 text-[9px] border-none">High Delta</Badge>
                      </div>
                    </div>
                    <div className="py-1">
                      <div className="text-lg font-mono font-bold text-white tracking-tight">
                        <span className="text-emerald-400">BUY</span> {highlightedTrade?.symbol} ${fmtK(highlightedTrade?.strikePrice ?? 0)} {singleType.toUpperCase()}
                      </div>
                    </div>
                    <div className="flex items-center gap-4 pt-1 border-t border-emerald-500/10 mt-1">
                      {singleCost == null || singleTotal == null ? (
                        <Unavailable label="Single leg" />
                      ) : (
                        <>
                          <div>
                            <p className="text-[9px] text-muted-foreground uppercase tracking-widest font-bold">{priceLabel} Cost/Contract</p>
                            <p className="text-base font-mono font-bold text-emerald-400">${singleCost.toFixed(2)} <span className="text-[10px] text-muted-foreground font-normal">(${singleTotal.toFixed(0)} total)</span></p>
                          </div>
                          <div>
                            <p className="text-[9px] text-muted-foreground uppercase tracking-widest font-bold">Max Risk</p>
                            <p className="text-base font-mono font-bold text-rose-400">${singleTotal.toFixed(0)}</p>
                          </div>
                        </>
                      )}
                    </div>
                    <p className="text-[10px] text-muted-foreground leading-relaxed font-medium">
                      Follow the {highlightedTrade?.optionType} flow — long {singleType} position following the detected {highlightedTrade?.optionType?.toLowerCase()} activity.
                    </p>
                  </div>

                  {/* ── Choice 2: Spread Strategy ── */}
                  <div className="p-3 rounded-xl border-2 border-blue-500/20 bg-blue-500/5 flex flex-col gap-1.5 shadow-sm">
                    <div className="flex justify-between items-center border-b border-blue-500/10 pb-1.5">
                      <span className="text-[11px] font-black text-blue-400 uppercase tracking-wider">Choice 2: Spread Strategy</span>
                      <div className="flex items-center gap-1.5">
                        {creditExpiryDate && (
                          <Badge className="bg-amber-500/20 text-amber-400 hover:bg-amber-500/30 text-[9px] border-none font-mono">
                            Exp {format(new Date(creditExpiryDate + "T12:00:00"), "MMM d")} ({optionsChain?.creditDTE}d)
                          </Badge>
                        )}
                        <Badge className="bg-blue-500/20 text-blue-400 hover:bg-blue-500/30 text-[9px] border-none">Income Play</Badge>
                      </div>
                    </div>
                    <div className="py-1 flex flex-col gap-1">
                      <div className="text-base font-mono font-bold text-white tracking-tight flex items-center gap-2">
                        <span className="text-rose-400 w-10">SELL</span> {highlightedTrade?.symbol} ${fmtK(optionsChain?.creditSoldStrike ?? highlightedTrade?.strikePrice ?? 0)} {creditType.toUpperCase()}
                        <span className="text-[10px] text-muted-foreground ml-auto font-normal">{soldLeg != null ? `$${soldLeg.toFixed(2)}` : "—"}</span>
                      </div>
                      <div className="text-base font-mono font-bold text-white tracking-tight flex items-center gap-2">
                        <span className="text-emerald-400 w-10">BUY</span> {highlightedTrade?.symbol} ${fmtK(optionsChain?.creditBoughtStrike ?? 0)} {creditType.toUpperCase()}
                        <span className="text-[10px] text-muted-foreground ml-auto font-normal">{boughtLeg != null ? `$${boughtLeg.toFixed(2)}` : "—"}</span>
                      </div>
                      {(creditFromLegs?.spreadWidth ?? creditSpread?.spreadWidth ?? 0) > 0 && (
                        <p className="text-[9px] text-muted-foreground font-mono">
                          Width ${(creditFromLegs?.spreadWidth ?? creditSpread?.spreadWidth ?? 0).toFixed(2)}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-4 pt-1 border-t border-blue-500/10 mt-1">
                      {netCredit == null || creditMaxLoss == null ? (
                        <Unavailable label="Credit spread" />
                      ) : (
                        <>
                          <div>
                            <p className="text-[9px] text-muted-foreground uppercase tracking-widest font-bold">{priceLabel} Net Credit</p>
                            <p className="text-base font-mono font-bold text-emerald-400">${netCredit.toFixed(2)} <span className="text-[10px] text-muted-foreground font-normal">(${creditMaxProfit!.toFixed(0)} max profit)</span></p>
                          </div>
                          <div>
                            <p className="text-[9px] text-muted-foreground uppercase tracking-widest font-bold">Max Risk</p>
                            <p className="text-base font-mono font-bold text-rose-400">${creditMaxLoss.toFixed(0)}</p>
                          </div>
                        </>
                      )}
                    </div>
                    <p className="text-[10px] text-muted-foreground leading-relaxed font-medium">
                      {creditName} — shortest expiry for maximum decay. Profit if {highlightedTrade?.symbol} stays {creditDir} the sold strike at expiry. Max loss = spread width − credit received.
                    </p>
                  </div>

                  {/* ── Choice 3: Spread Strategy ── */}
                  <div className="p-3 rounded-xl border-2 border-purple-500/20 bg-purple-500/5 flex flex-col gap-1.5 shadow-sm">
                    <div className="flex justify-between items-center border-b border-purple-500/10 pb-1.5">
                      <span className="text-[11px] font-black text-purple-400 uppercase tracking-wider">Choice 3: Spread Strategy</span>
                      <div className="flex items-center gap-1.5">
                        {debitExpiry && (
                          <Badge className="bg-amber-500/20 text-amber-400 hover:bg-amber-500/30 text-[9px] border-none font-mono">
                            Exp {format(new Date(debitExpiry + "T12:00:00"), "MMM d, yyyy")}
                          </Badge>
                        )}
                        <Badge className="bg-purple-500/20 text-purple-400 hover:bg-purple-500/30 text-[9px] border-none">Defined Risk</Badge>
                      </div>
                    </div>
                    <div className="py-1 flex flex-col gap-1">
                      <div className="text-base font-mono font-bold text-white tracking-tight flex items-center gap-2">
                        <span className="text-emerald-400 w-10">BUY</span> {highlightedTrade?.symbol} ${fmtK(optionsChain?.debitBoughtStrike ?? highlightedTrade?.strikePrice ?? 0)} {debitType.toUpperCase()}
                        <span className="text-[10px] text-muted-foreground ml-auto font-normal">{debitBuyLeg != null ? `$${debitBuyLeg.toFixed(2)}` : "—"}</span>
                      </div>
                      <div className="text-base font-mono font-bold text-white tracking-tight flex items-center gap-2">
                        <span className="text-rose-400 w-10">SELL</span> {highlightedTrade?.symbol} ${fmtK(optionsChain?.debitSoldStrike ?? highlightedTrade?.shortStrikePrice ?? 0)} {debitType.toUpperCase()}
                        <span className="text-[10px] text-muted-foreground ml-auto font-normal">{debitSellLeg != null ? `$${debitSellLeg.toFixed(2)}` : "—"}</span>
                      </div>
                      {debitSpread?.spreadWidth > 0 && (
                        <p className="text-[9px] text-muted-foreground font-mono">Width ${debitSpread.spreadWidth.toFixed(2)}</p>
                      )}
                    </div>
                    <div className="flex items-center gap-4 pt-1 border-t border-purple-500/10 mt-1">
                      {netDebit == null || debitMaxRisk == null ? (
                        <Unavailable label="Debit spread" />
                      ) : (
                        <>
                          <div>
                            <p className="text-[9px] text-muted-foreground uppercase tracking-widest font-bold">Natural Net Debit</p>
                            <p className="text-base font-mono font-bold text-rose-400">${netDebit.toFixed(2)} <span className="text-[10px] text-muted-foreground font-normal">(${debitMaxRisk.toFixed(0)} max risk)</span></p>
                          </div>
                          <div>
                            <p className="text-[9px] text-muted-foreground uppercase tracking-widest font-bold">Max Profit</p>
                            <p className="text-base font-mono font-bold text-emerald-400">${debitMaxProfit!.toFixed(0)}</p>
                          </div>
                        </>
                      )}
                    </div>
                    <p className="text-[10px] text-muted-foreground leading-relaxed font-medium">
                      {debitName} — defined-risk directional play following the flow. Pays if price moves {isBullish ? 'above' : 'below'} the bought strike at expiry. Max profit = spread width − net debit.
                    </p>
                  </div>
                </div>
              );
            })()}
          </div>
          
          {/* Pricing Debug Panel */}
          {highlightedTrade && (() => {
            const pricingDebug = createPricingDebugInfo({
              premium: Number(highlightedTrade.premium),
              bidPrice: highlightedTrade.bidPrice ? Number(highlightedTrade.bidPrice) : null,
              askPrice: highlightedTrade.askPrice ? Number(highlightedTrade.askPrice) : null,
              markPrice: highlightedTrade.markPrice ? Number(highlightedTrade.markPrice) : null,
              fillPrice: highlightedTrade.fillPrice ? Number(highlightedTrade.fillPrice) : null,
              expectedPrice: highlightedTrade.expectedPrice ? Number(highlightedTrade.expectedPrice) : null,
              tradeType: highlightedTrade.tradeType as "BUY" | "SELL"
            });

            const hasSlippage = pricingDebug.slippage !== null && pricingDebug.slippage !== 0;

            return (
              <div className="mt-4 p-3 bg-muted/30 rounded-lg border border-border/50">
                <div className="flex items-center gap-2 mb-2">
                  <Target className="w-4 h-4 text-primary" />
                  <h4 className="text-xs font-bold uppercase tracking-wider text-primary">Pricing Debug Data</h4>
                </div>
                <div className="grid grid-cols-2 gap-2 text-xs font-mono">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Bid:</span>
                    <span className={pricingDebug.bidPrice ? "text-foreground" : "text-muted-foreground/50"}>
                      {pricingDebug.bidPrice ? `$${pricingDebug.bidPrice.toFixed(2)}` : "N/A"}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Ask:</span>
                    <span className={pricingDebug.askPrice ? "text-foreground" : "text-muted-foreground/50"}>
                      {pricingDebug.askPrice ? `$${pricingDebug.askPrice.toFixed(2)}` : "N/A"}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Mark:</span>
                    <span className={pricingDebug.markPrice ? "text-foreground" : "text-muted-foreground/50"}>
                      {pricingDebug.markPrice ? `$${pricingDebug.markPrice.toFixed(2)}` : "N/A"}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Mid:</span>
                    <span className={pricingDebug.midPrice ? "text-foreground" : "text-muted-foreground/50"}>
                      {pricingDebug.midPrice ? `$${pricingDebug.midPrice.toFixed(2)}` : "N/A"}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Fill:</span>
                    <span className={pricingDebug.fillPrice ? "text-emerald-400" : "text-muted-foreground/50"}>
                      {pricingDebug.fillPrice ? `$${pricingDebug.fillPrice.toFixed(2)}` : "N/A"}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Expected:</span>
                    <span className={pricingDebug.expectedPrice ? "text-foreground" : "text-muted-foreground/50"}>
                      {pricingDebug.expectedPrice ? `$${pricingDebug.expectedPrice.toFixed(2)}` : "N/A"}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Realistic:</span>
                    <span className="text-blue-400 font-bold">
                      ${pricingDebug.realisticPrice.toFixed(2)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Order Side:</span>
                    <span className={cn(
                      "font-bold",
                      pricingDebug.tradeType === "BUY" ? "text-red-400" : "text-green-400"
                    )}>
                      {pricingDebug.tradeType === "BUY" ? "BUY" : "SELL"}
                    </span>
                  </div>
                </div>
                {hasSlippage && (
                  <div className="mt-2 pt-2 border-t border-border/50">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground">Slippage:</span>
                      <span className={cn(
                        "font-bold",
                        pricingDebug.slippage! > 0 ? "text-red-400" : "text-green-400"
                      )}>
                        {pricingDebug.slippage! > 0 ? "+" : ""}{pricingDebug.slippage!.toFixed(2)}
                        {pricingDebug.slippage! > 0 ? " (unfavorable)" : " (favorable)"}
                      </span>
                    </div>
                  </div>
                )}
                {!hasCompletePricingData({
                  premium: Number(highlightedTrade.premium),
                  bidPrice: highlightedTrade.bidPrice ? Number(highlightedTrade.bidPrice) : null,
                  askPrice: highlightedTrade.askPrice ? Number(highlightedTrade.askPrice) : null,
                  markPrice: highlightedTrade.markPrice ? Number(highlightedTrade.markPrice) : null,
                  fillPrice: highlightedTrade.fillPrice ? Number(highlightedTrade.fillPrice) : null,
                  expectedPrice: highlightedTrade.expectedPrice ? Number(highlightedTrade.expectedPrice) : null,
                  tradeType: highlightedTrade.tradeType as "BUY" | "SELL"
                }) && (
                  <div className="mt-2 text-xs text-amber-400 italic">
                    Limited pricing data - using estimated prices
                  </div>
                )}
              </div>
            );
          })()}
          
          {/* Log Trade section */}
          <div className="mt-4 border-t border-white/5 pt-4">
            {!logFormOpen && !logSaved && (
              <button
                data-testid="button-log-trade"
                onClick={() => setLogFormOpen(true)}
                className="flex items-center gap-2 text-xs font-bold text-primary hover:text-primary/80 transition-colors"
              >
                <BookOpen className="w-3.5 h-3.5" />
                Log This Trade
              </button>
            )}
            {logSaved && (
              <div className="flex items-center gap-2 text-xs font-bold text-[hsl(var(--success))]">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Saved to journal!
                <button
                  onClick={() => { setLogSaved(false); setLogFormOpen(true); }}
                  className="ml-2 text-muted-foreground hover:text-white underline transition-colors"
                >
                  Edit
                </button>
              </div>
            )}
            {logFormOpen && !logSaved && (() => {
              const strategies: Array<{ value: "SINGLE" | "CREDIT_SPREAD" | "DEBIT_SPREAD"; label: string }> = [
                { value: "SINGLE", label: "Single" },
                { value: "CREDIT_SPREAD", label: "Credit Spread" },
                { value: "DEBIT_SPREAD", label: "Debit Spread" },
              ];
              return (
                <div className="space-y-3">
                  <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Log Trade to Journal</p>
                  {/* Strategy selector */}
                  <div className="flex gap-2">
                    {strategies.map((s) => (
                      <button
                        key={s.value}
                        data-testid={`button-log-strategy-${s.value}`}
                        onClick={() => setLogStrategy(s.value)}
                        className={`text-[11px] font-bold px-3 py-1.5 rounded-md border transition-all ${
                          logStrategy === s.value
                            ? "border-primary bg-primary/20 text-primary"
                            : "border-white/10 bg-white/5 text-muted-foreground hover:border-white/20"
                        }`}
                      >
                        {s.label}
                      </button>
                    ))}
                  </div>
                  {/* Contracts & Entry price */}
                  <div className="flex gap-3">
                    <div className="flex flex-col gap-1">
                      <label className="text-[10px] text-muted-foreground uppercase tracking-widest font-bold">Contracts</label>
                      <input
                        data-testid="input-log-contracts"
                        type="number"
                        min={1}
                        value={logContracts}
                        onChange={(e) => setLogContracts(Math.max(1, parseInt(e.target.value) || 1))}
                        className="w-20 bg-white/5 border border-white/10 rounded-md px-2 py-1.5 text-xs font-mono text-white focus:outline-none focus:border-primary"
                      />
                    </div>
                    <div className="flex flex-col gap-1 flex-1">
                      <div className="flex items-center justify-between">
                        <label className="text-[10px] text-muted-foreground uppercase tracking-widest font-bold">Est. Fill Price ($ per share)</label>
                        {logMidPrice && logEntryPrice && logMidPrice !== logEntryPrice && (
                          <span className="text-[9px] font-mono text-orange-400/80">
                            mid ${logMidPrice} → fill ${logEntryPrice} (slippage)
                          </span>
                        )}
                      </div>
                      <input
                        data-testid="input-log-entry-price"
                        type="number"
                        step="0.01"
                        value={logEntryPrice}
                        onChange={(e) => setLogEntryPrice(e.target.value)}
                        className="w-full bg-white/5 border border-white/10 rounded-md px-2 py-1.5 text-xs font-mono text-white focus:outline-none focus:border-primary"
                      />
                    </div>
                  </div>
                  {/* Notes */}
                  <div className="flex flex-col gap-1">
                    <label className="text-[10px] text-muted-foreground uppercase tracking-widest font-bold">Notes (optional)</label>
                    <textarea
                      data-testid="input-log-notes"
                      rows={2}
                      value={logNotes}
                      onChange={(e) => setLogNotes(e.target.value)}
                      placeholder="Trade rationale, setup notes…"
                      className="w-full bg-white/5 border border-white/10 rounded-md px-2 py-1.5 text-xs font-mono text-muted-foreground placeholder:text-muted-foreground/40 focus:outline-none focus:border-primary resize-none"
                    />
                  </div>
                  {/* Actions */}
                  <div className="flex gap-2">
                    <button
                      data-testid="button-log-submit"
                      disabled={logMutation.isPending || !logEntryPrice}
                      onClick={() => {
                        if (!highlightedTrade) return;
                        logMutation.mutate({
                          alertId: highlightedTrade.id,
                          symbol: highlightedTrade.symbol,
                          strikePrice: highlightedTrade.strikePrice,
                          expirationDate: highlightedTrade.expirationDate,
                          optionType: highlightedTrade.optionType,
                          chosenStrategy: logStrategy,
                          contracts: logContracts,
                          entryPrice: logEntryPrice,
                          notes: logNotes || null,
                        });
                      }}
                      className="flex items-center gap-1.5 text-xs font-bold px-3 py-1.5 rounded-md bg-primary text-black hover:bg-primary/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {logMutation.isPending ? <Loader2 className="w-3 h-3 animate-spin" /> : <BookOpen className="w-3 h-3" />}
                      Save to Journal
                    </button>
                    <button
                      onClick={() => setLogFormOpen(false)}
                      className="text-xs text-muted-foreground hover:text-white transition-colors px-2"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              );
            })()}
          </div>

          <div className="flex items-center justify-between pt-3 opacity-50 text-[10px] font-mono font-bold uppercase tracking-widest">
            <span>Detected at {highlightedTrade ? `${formatTimeET(highlightedTrade.timestamp)} ET` : "--:--:-- ET"}</span>
            <span className="flex items-center gap-1"><Radar className="w-3 h-3" /> PROFIT SNIPE</span>
          </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
