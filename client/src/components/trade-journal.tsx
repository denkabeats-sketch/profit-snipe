import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { type TradeLog } from "@shared/schema";
import { format, differenceInDays } from "date-fns";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { BookOpen, Trash2, TrendingUp, DollarSign, FileText, LogOut, Check, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useToast } from "@/hooks/use-toast";

const STRATEGY_LABELS: Record<string, string> = {
  SINGLE: "Single Option",
  CREDIT_SPREAD: "Credit Spread",
  DEBIT_SPREAD: "Debit Spread",
};

interface TradeJournalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function fmt$(n: number) {
  return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtPct(n: number) {
  return (n >= 0 ? "+" : "") + n.toFixed(2) + "%";
}

function computeStats(logs: TradeLog[]) {
  const closed = logs.filter((l) => l.exitPrice != null);
  const winners = closed.filter((l) => Number(l.exitPrice) > Number(l.entryPrice));
  const losers  = closed.filter((l) => Number(l.exitPrice) <= Number(l.entryPrice));

  const gain  = winners.reduce((s, l) => s + (Number(l.exitPrice) - Number(l.entryPrice)) * l.contracts * 100, 0);
  const loss  = losers.reduce ((s, l) => s + (Number(l.exitPrice) - Number(l.entryPrice)) * l.contracts * 100, 0);
  const profit = gain + loss;
  const profitFactor = loss === 0 ? Infinity : Math.abs(gain) / Math.abs(loss);

  const avgWinnerPct = winners.length
    ? winners.reduce((s, l) => s + (Number(l.exitPrice) - Number(l.entryPrice)) / Number(l.entryPrice) * 100, 0) / winners.length
    : null;
  const avgLoserPct = losers.length
    ? losers.reduce((s, l) => s + (Number(l.exitPrice) - Number(l.entryPrice)) / Number(l.entryPrice) * 100, 0) / losers.length
    : null;
  const avgReturnPct = closed.length
    ? closed.reduce((s, l) => s + (Number(l.exitPrice) - Number(l.entryPrice)) / Number(l.entryPrice) * 100, 0) / closed.length
    : null;

  const avgHoldDays = closed.filter((l) => l.exitedAt).length
    ? closed.filter((l) => l.exitedAt).reduce((s, l) => {
        return s + Math.max(0, differenceInDays(new Date(l.exitedAt!), new Date(l.timestamp)));
      }, 0) / closed.filter((l) => l.exitedAt).length
    : null;

  return {
    closed: closed.length,
    winners: winners.length,
    losers: losers.length,
    winPct: closed.length ? (winners.length / closed.length) * 100 : null,
    losePct: closed.length ? (losers.length / closed.length) * 100 : null,
    gain,
    loss,
    profit,
    profitFactor,
    avgWinnerPct,
    avgLoserPct,
    avgReturnPct,
    avgHoldDays,
  };
}

function StatCell({ label, value, color = "white" }: { label: string; value: string; color?: string }) {
  const colorClass =
    color === "green" ? "text-[hsl(var(--success))]" :
    color === "red"   ? "text-[hsl(var(--danger))]"  :
    color === "blue"  ? "text-primary" :
    color === "amber" ? "text-[hsl(var(--warning))]" : "text-white";
  return (
    <div className="flex items-center justify-between py-1 px-2">
      <span className="text-[10px] text-muted-foreground uppercase tracking-widest font-semibold">{label}</span>
      <span className={cn("text-xs font-mono font-bold", colorClass)}>{value}</span>
    </div>
  );
}

export function TradeJournal({ open, onOpenChange }: TradeJournalProps) {
  const { toast } = useToast();
  const [exitInputs, setExitInputs] = useState<Record<number, string>>({});
  const [exitOpen, setExitOpen] = useState<Set<number>>(new Set());

  const { data: logs = [], isLoading } = useQuery<TradeLog[]>({
    queryKey: ["/api/trade-logs"],
    enabled: open,
    staleTime: 5_000,
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/trade-logs/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/trade-logs"] });
      toast({ title: "Entry removed from journal." });
    },
  });

  const exitMutation = useMutation({
    mutationFn: ({ id, exitPrice }: { id: number; exitPrice: string }) =>
      apiRequest("PATCH", `/api/trade-logs/${id}/exit`, { exitPrice }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/trade-logs"] });
      toast({ title: "Exit price recorded." });
    },
  });

  const openExit = (id: number) => {
    setExitOpen((prev) => new Set(prev).add(id));
  };
  const closeExit = (id: number) => {
    setExitOpen((prev) => { const s = new Set(prev); s.delete(id); return s; });
    setExitInputs((prev) => { const c = { ...prev }; delete c[id]; return c; });
  };
  const submitExit = (id: number) => {
    const val = exitInputs[id];
    if (!val || isNaN(parseFloat(val))) {
      toast({ title: "Enter a valid exit price.", variant: "destructive" });
      return;
    }
    exitMutation.mutate({ id, exitPrice: val });
    closeExit(id);
  };

  const stats = computeStats(logs);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-hidden flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <BookOpen className="w-5 h-5 text-primary" />
            Trade Journal
            <Badge className="bg-primary/20 text-primary border-none ml-1">
              {logs.length} {logs.length === 1 ? "entry" : "entries"}
            </Badge>
          </DialogTitle>
        </DialogHeader>

        {logs.length > 0 && stats.closed > 0 && (
          <div className="rounded-lg border border-white/10 bg-muted/30 overflow-hidden">
            <div className="grid grid-cols-3 divide-x divide-white/10">
              <div className="divide-y divide-white/5">
                <StatCell label="Winners"    value={String(stats.winners)}                        color="green" />
                <StatCell label="Losers"     value={String(stats.losers)}                         color="red"   />
                <StatCell label="% Winners"  value={stats.winPct  != null ? stats.winPct.toFixed(1)  + "%" : "—"} color="green" />
                <StatCell label="% Losers"   value={stats.losePct != null ? stats.losePct.toFixed(1) + "%" : "—"} color="red"   />
              </div>
              <div className="divide-y divide-white/5">
                <StatCell label="Gain"         value={stats.gain   >= 0 ? "$" + fmt$(stats.gain)  : "-$" + fmt$(Math.abs(stats.gain))}  color="green" />
                <StatCell label="Loss"         value={stats.loss   <= 0 ? "-$" + fmt$(Math.abs(stats.loss)) : "$" + fmt$(stats.loss)}   color="red"   />
                <StatCell label="Profit"       value={stats.profit >= 0 ? "$" + fmt$(stats.profit) : "-$" + fmt$(Math.abs(stats.profit))} color={stats.profit >= 0 ? "green" : "red"} />
                <StatCell label="Profit Factor" value={stats.profitFactor === Infinity ? "∞" : stats.profitFactor.toFixed(2)} color="blue" />
              </div>
              <div className="divide-y divide-white/5">
                <StatCell label="Avg Winner"         value={stats.avgWinnerPct  != null ? fmtPct(stats.avgWinnerPct)  : "—"} color="green" />
                <StatCell label="Avg Loser"          value={stats.avgLoserPct   != null ? fmtPct(stats.avgLoserPct)   : "—"} color="red"   />
                <StatCell label="Avg Return"         value={stats.avgReturnPct  != null ? fmtPct(stats.avgReturnPct)  : "—"} color={stats.avgReturnPct != null && stats.avgReturnPct >= 0 ? "green" : "red"} />
                <StatCell label="Avg Hold (days)"    value={stats.avgHoldDays   != null ? stats.avgHoldDays.toFixed(1) : "—"} />
              </div>
            </div>
          </div>
        )}

        {logs.length > 0 && stats.closed === 0 && (
          <div className="grid grid-cols-3 gap-3 py-2">
            <div className="rounded-lg bg-muted/40 border border-white/5 p-3">
              <p className="text-[10px] text-muted-foreground uppercase tracking-widest font-bold mb-1">Total Entries</p>
              <p className="text-xl font-display font-bold text-white">{logs.length}</p>
            </div>
            <div className="rounded-lg bg-muted/40 border border-white/5 p-3">
              <p className="text-[10px] text-muted-foreground uppercase tracking-widest font-bold mb-1">Total Capital</p>
              <p className="text-xl font-display font-bold text-[hsl(var(--warning))]">
                ${logs.reduce((s, l) => s + Number(l.entryPrice) * l.contracts * 100, 0).toLocaleString("en-US", { maximumFractionDigits: 0 })}
              </p>
            </div>
            <div className="rounded-lg bg-muted/40 border border-white/5 p-3">
              <p className="text-[10px] text-muted-foreground uppercase tracking-widest font-bold mb-1">Most Recent</p>
              <p className="text-xl font-display font-bold text-white">
                {logs[0] ? format(new Date(logs[0].timestamp), "MMM d") : "—"}
              </p>
            </div>
          </div>
        )}

        <div className="overflow-y-auto flex-1 -mx-6 px-6">
          {isLoading ? (
            <div className="py-12 text-center text-muted-foreground text-sm">Loading journal…</div>
          ) : logs.length === 0 ? (
            <div className="py-16 text-center flex flex-col items-center gap-3">
              <FileText className="w-10 h-10 text-muted-foreground/40" />
              <p className="text-muted-foreground text-sm">No trades logged yet.</p>
              <p className="text-muted-foreground/60 text-xs">Click an alert, then hit "Log Trade" to record your entries.</p>
            </div>
          ) : (
            <div className="flex flex-col divide-y divide-white/5">
              {logs.map((log) => {
                const entry  = Number(log.entryPrice);
                const exit   = log.exitPrice != null ? Number(log.exitPrice) : null;
                const total  = entry * log.contracts * 100;
                const pnl    = exit != null ? (exit - entry) * log.contracts * 100 : null;
                const pnlPct = exit != null ? ((exit - entry) / entry) * 100 : null;
                const isWin  = pnl != null && pnl > 0;
                const isLoss = pnl != null && pnl <= 0;
                const isBullish = log.optionType === "CALL";
                const isExitOpen = exitOpen.has(log.id);

                return (
                  <div
                    key={log.id}
                    data-testid={`journal-entry-${log.id}`}
                    className={cn(
                      "py-4 flex items-start gap-4",
                      isWin  && "bg-[hsl(var(--success))]/5",
                      isLoss && "bg-[hsl(var(--danger))]/5",
                    )}
                  >
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap mb-1.5">
                        <span className="font-display font-bold text-white text-base">{log.symbol}</span>
                        <Badge
                          className={cn(
                            "text-[10px] h-4 px-1.5 border-none",
                            isBullish ? "bg-[hsl(var(--success))]/20 text-[hsl(var(--success))]" : "bg-[hsl(var(--danger))]/20 text-[hsl(var(--danger))]"
                          )}
                        >
                          {log.optionType}
                        </Badge>
                        <span className="font-mono text-sm text-white">
                          ${Number(log.strikePrice) % 1 === 0 ? Number(log.strikePrice).toFixed(0) : Number(log.strikePrice).toFixed(2)}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          exp {format(new Date(log.expirationDate + "T12:00:00"), "MMM d, yyyy")}
                        </span>
                        <Badge className="bg-primary/20 text-primary border-none text-[10px] h-4 px-1.5">
                          {STRATEGY_LABELS[log.chosenStrategy] ?? log.chosenStrategy}
                        </Badge>
                        {exit != null && (
                          <Badge className={cn("text-[10px] h-4 px-1.5 border-none font-mono",
                            isWin ? "bg-[hsl(var(--success))]/20 text-[hsl(var(--success))]" : "bg-[hsl(var(--danger))]/20 text-[hsl(var(--danger))]"
                          )}>
                            {pnl != null && pnl >= 0 ? "+" : ""}${pnl != null ? fmt$(pnl) : "—"} ({pnlPct != null ? fmtPct(pnlPct) : "—"})
                          </Badge>
                        )}
                      </div>

                      <div className="flex items-center gap-4 text-xs font-mono flex-wrap">
                        <span className="text-muted-foreground">
                          <span className="text-white font-bold">{log.contracts}</span> contract{log.contracts !== 1 ? "s" : ""}
                        </span>
                        <span className="flex items-center gap-1 text-muted-foreground">
                          <DollarSign className="w-3 h-3" />
                          <span className="text-white font-bold">${entry.toFixed(2)}</span>/share
                        </span>
                        {exit != null ? (
                          <span className="flex items-center gap-1 text-muted-foreground">
                            <LogOut className="w-3 h-3" />
                            exit <span className={cn("font-bold", isWin ? "text-[hsl(var(--success))]" : "text-[hsl(var(--danger))]")}>${exit.toFixed(2)}</span>/share
                          </span>
                        ) : null}
                        <span className="flex items-center gap-1">
                          <TrendingUp className="w-3 h-3 text-[hsl(var(--warning))]" />
                          <span className="text-[hsl(var(--warning))] font-bold">${fmt$(total)}</span>
                          <span className="text-muted-foreground">invested</span>
                        </span>
                      </div>
                      {exit == null && (
                        <div className="flex items-center gap-3 mt-1 text-[10px] font-mono">
                          <span className="text-emerald-400/60">
                            Target ${(entry * (1 + 0.20)).toFixed(2)}–${(entry * (1 + 0.25)).toFixed(2)}/share
                          </span>
                        </div>
                      )}

                      {exit == null && isExitOpen && (
                        <div className="flex items-center gap-2 mt-2">
                          <Input
                            data-testid={`input-exit-price-${log.id}`}
                            type="number"
                            min="0"
                            step="0.01"
                            placeholder="Exit price per share"
                            value={exitInputs[log.id] ?? ""}
                            onChange={(e) => setExitInputs((prev) => ({ ...prev, [log.id]: e.target.value }))}
                            className="h-7 text-xs font-mono w-44 bg-muted/40 border-white/10"
                            onKeyDown={(e) => { if (e.key === "Enter") submitExit(log.id); if (e.key === "Escape") closeExit(log.id); }}
                            autoFocus
                          />
                          <Button
                            data-testid={`button-confirm-exit-${log.id}`}
                            size="sm"
                            className="h-7 px-2 bg-[hsl(var(--success))]/20 text-[hsl(var(--success))] hover:bg-[hsl(var(--success))]/30 border border-[hsl(var(--success))]/30"
                            onClick={() => submitExit(log.id)}
                            disabled={exitMutation.isPending}
                          >
                            <Check className="w-3 h-3" />
                          </Button>
                          <Button
                            data-testid={`button-cancel-exit-${log.id}`}
                            size="sm"
                            variant="ghost"
                            className="h-7 px-2 text-muted-foreground"
                            onClick={() => closeExit(log.id)}
                          >
                            <X className="w-3 h-3" />
                          </Button>
                        </div>
                      )}

                      {log.notes && (
                        <p className="mt-1.5 text-xs text-muted-foreground/80 italic leading-relaxed">{log.notes}</p>
                      )}
                    </div>

                    <div className="flex flex-col items-end gap-2 shrink-0">
                      <span className="text-[10px] text-muted-foreground font-mono">
                        {format(new Date(log.timestamp), "MMM d, HH:mm")}
                      </span>
                      {exit == null && !isExitOpen && (
                        <Button
                          data-testid={`button-exit-${log.id}`}
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2 text-[10px] text-muted-foreground hover:text-[hsl(var(--warning))] hover:bg-[hsl(var(--warning))]/10 gap-1"
                          onClick={() => openExit(log.id)}
                        >
                          <LogOut className="w-3 h-3" />
                          Exit
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid={`button-delete-log-${log.id}`}
                        className="h-7 w-7 p-0 text-muted-foreground hover:text-[hsl(var(--danger))] hover:bg-[hsl(var(--danger))]/10"
                        onClick={() => deleteMutation.mutate(log.id)}
                        disabled={deleteMutation.isPending}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
