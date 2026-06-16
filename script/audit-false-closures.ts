import "dotenv/config";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

type AuditRow = {
  id: number;
  alertId: number | null;
  symbol: string;
  strategy: string | null;
  optionType: string | null;
  strikePrice: string | null;
  expirationDate: string | null;
  entryPrice: string | null;
  exitPrice: string | null;
  pnlPct: string | null;
  status: string | null;
  exitReason: string | null;
  tradeDate: string | null;
  exitTime: string | null;
  falseCloseReasons: string[];
};

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function normalizeReason(v: unknown): string {
  return String(v ?? "").trim().toUpperCase();
}

function etHourFromIso(iso: string | null): number | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(d);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? NaN);
  return Number.isFinite(h) ? h : null;
}

function falseCloseReasons(row: AuditRow): string[] {
  const reasons: string[] = [];
  const strategy = normalizeReason(row.strategy || "SINGLE");
  const exitReason = normalizeReason(row.exitReason);
  const pnl = num(row.pnlPct);
  const etHour = etHourFromIso(row.exitTime);

  if (strategy !== "SINGLE" && (exitReason === "PROFIT_TARGET" || exitReason === "STOP_LOSS")) {
    reasons.push("spread_strategy_autoclosed_without_leg_pricing");
  }
  if (exitReason === "PROFIT_TARGET" && Number.isFinite(pnl) && pnl < 20) {
    reasons.push("profit_target_closed_below_20pct_threshold");
  }
  if (exitReason === "STOP_LOSS" && Number.isFinite(pnl) && pnl > -35) {
    reasons.push("stop_loss_closed_above_-35pct_threshold");
  }
  if ((exitReason === "PROFIT_TARGET" || exitReason === "STOP_LOSS") && etHour != null && etHour >= 15) {
    reasons.push("autoclosed_after_3pm_et_cutoff");
  }
  if ((exitReason === "PROFIT_TARGET" || exitReason === "STOP_LOSS") && (!Number.isFinite(pnl) || !row.exitPrice)) {
    reasons.push("autoclosed_without_valid_exit_price_or_pnl");
  }

  return reasons;
}

async function main() {
  const rs = await pool.query(
    `
    select
      id,
      alert_id as "alertId",
      symbol,
      strategy,
      option_type as "optionType",
      strike_price as "strikePrice",
      expiration_date as "expirationDate",
      entry_price as "entryPrice",
      exit_price as "exitPrice",
      pnl_pct as "pnlPct",
      status,
      exit_reason as "exitReason",
      trade_date as "tradeDate",
      exit_time as "exitTime"
    from backtest_positions
    where status = 'CLOSED'
    order by exit_time desc nulls last, id desc
    `
  );

  const rows = rs.rows as AuditRow[];
  const flagged = rows
    .map((r) => ({ ...r, falseCloseReasons: falseCloseReasons(r) }))
    .filter((r) => r.falseCloseReasons.length > 0);

  const byReason: Record<string, number> = {};
  for (const row of flagged) {
    for (const reason of row.falseCloseReasons) {
      byReason[reason] = (byReason[reason] ?? 0) + 1;
    }
  }

  console.log(
    JSON.stringify(
      {
        scannedClosedRows: rows.length,
        flaggedFalseClosures: flagged.length,
        countsByReason: byReason,
        flaggedRows: flagged,
      },
      null,
      2
    )
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });

