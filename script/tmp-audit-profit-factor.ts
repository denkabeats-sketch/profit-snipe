import "dotenv/config";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

async function main() {
  const latestDateRes = await pool.query(
    "select max(trade_date) as d from backtest_positions",
  );
  const tradeDate = latestDateRes.rows[0]?.d as string | null;
  if (!tradeDate) {
    console.log(JSON.stringify({ message: "No backtest rows" }, null, 2));
    return;
  }

  const totals = await pool.query(
    `
    select
      count(*)::int as total,
      sum(case when status='OPEN' then 1 else 0 end)::int as open,
      sum(case when status='CLOSED' then 1 else 0 end)::int as closed,
      sum(case when status='CLOSED' and coalesce(pnl_pct::numeric,0) > 0 then 1 else 0 end)::int as wins,
      sum(case when status='CLOSED' and coalesce(pnl_pct::numeric,0) < 0 then 1 else 0 end)::int as losses,
      sum(case when status='CLOSED' and coalesce(pnl_pct::numeric,0) = 0 then 1 else 0 end)::int as flats,
      round(sum(case when status='CLOSED' and coalesce(pnl_pct::numeric,0) > 0
        then ((coalesce(pnl_pct::numeric,0)/100.0) * coalesce(entry_price::numeric,0) * 100.0) else 0 end)::numeric, 2) as gross_gains_dollar,
      round(sum(case when status='CLOSED' and coalesce(pnl_pct::numeric,0) < 0
        then abs((coalesce(pnl_pct::numeric,0)/100.0) * coalesce(entry_price::numeric,0) * 100.0) else 0 end)::numeric, 2) as gross_losses_dollar
    from backtest_positions
    where trade_date = $1
    `,
    [tradeDate],
  );

  const impossibleExpiry = await pool.query(
    `
    select
      sum(case when pnl_pct::numeric > 0 then 1 else 0 end)::int as wins_with_bad_expiry,
      sum(case when pnl_pct::numeric < 0 then 1 else 0 end)::int as losses_with_bad_expiry,
      round(sum(case when pnl_pct::numeric > 0 then ((pnl_pct::numeric/100.0) * coalesce(entry_price::numeric,0) * 100.0) else 0 end)::numeric, 2) as gain_from_bad_expiry,
      round(sum(case when pnl_pct::numeric < 0 then abs((pnl_pct::numeric/100.0) * coalesce(entry_price::numeric,0) * 100.0) else 0 end)::numeric, 2) as loss_from_bad_expiry
    from backtest_positions
    where trade_date = $1 and status='CLOSED' and expiration_date is not null and expiration_date < trade_date
    `,
    [tradeDate],
  );

  const ifExcluded = await pool.query(
    `
    select
      count(*)::int as closed_count,
      sum(case when coalesce(pnl_pct::numeric,0) > 0 then 1 else 0 end)::int as wins,
      sum(case when coalesce(pnl_pct::numeric,0) < 0 then 1 else 0 end)::int as losses,
      round(sum(case when coalesce(pnl_pct::numeric,0) > 0 then ((coalesce(pnl_pct::numeric,0)/100.0) * coalesce(entry_price::numeric,0) * 100.0) else 0 end)::numeric, 2) as gross_gains,
      round(sum(case when coalesce(pnl_pct::numeric,0) < 0 then abs((coalesce(pnl_pct::numeric,0)/100.0) * coalesce(entry_price::numeric,0) * 100.0) else 0 end)::numeric, 2) as gross_losses
    from backtest_positions
    where trade_date = $1 and status='CLOSED' and (expiration_date is null or expiration_date >= trade_date)
    `,
    [tradeDate],
  );

  const outliers = await pool.query(
    `
    select symbol, option_type, strike_price, expiration_date, entry_price, current_price, pnl_pct, status, exit_reason
    from backtest_positions
    where trade_date = $1
      and status='CLOSED'
      and abs(coalesce(pnl_pct::numeric,0)) >= 100
    order by abs(coalesce(pnl_pct::numeric,0)) desc
    limit 25
    `,
    [tradeDate],
  );

  const bad = impossibleExpiry.rows[0];
  const good = ifExcluded.rows[0];
  const grossG = Number(good?.gross_gains ?? 0);
  const grossL = Number(good?.gross_losses ?? 0);
  const pf = grossL > 0 ? (grossG / grossL).toFixed(2) : "∞";

  console.log(
    JSON.stringify(
      {
        tradeDate,
        currentSummary: totals.rows[0],
        rowsWithImpossibleExpiry: bad,
        ifWeExcludeThose: { ...good, profitFactor: pf + "x" },
        extremeClosedSample: outliers.rows.slice(0, 8),
      },
      null,
      2,
    ),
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
