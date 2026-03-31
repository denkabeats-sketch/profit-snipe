import "dotenv/config";
import pg from "pg";

const { Pool } = pg;

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not set");
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const malformedExpTrades = await pool.query(
      "select id,symbol,expiration_date,strike_price,premium from option_trades where expiration_date is null or expiration_date !~ '^\\d{4}-\\d{2}-\\d{2}$' order by id desc limit 100"
    );
    const malformedExpPos = await pool.query(
      "select id,symbol,expiration_date,strike_price,entry_price,current_price,status from backtest_positions where expiration_date is null or expiration_date !~ '^\\d{4}-\\d{2}-\\d{2}$' order by id desc limit 100"
    );
    const badPricesTrades = await pool.query(
      "select id,symbol,expiration_date,strike_price,premium from option_trades where premium is null or premium::numeric <= 0 order by id desc limit 100"
    );
    const badEntryPos = await pool.query(
      "select id,symbol,expiration_date,strike_price,entry_price,status from backtest_positions where entry_price is null or entry_price::numeric <= 0 order by id desc limit 100"
    );

    console.log(
      JSON.stringify(
        {
          malformedExpTradesCount: malformedExpTrades.rowCount ?? 0,
          malformedExpPosCount: malformedExpPos.rowCount ?? 0,
          badPricesTradesCount: badPricesTrades.rowCount ?? 0,
          badEntryPosCount: badEntryPos.rowCount ?? 0,
          malformedExpTrades: malformedExpTrades.rows,
          malformedExpPos: malformedExpPos.rows,
          badPricesTrades: badPricesTrades.rows,
          badEntryPos: badEntryPos.rows,
        },
        null,
        2
      )
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
