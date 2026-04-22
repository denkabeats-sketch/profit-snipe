const { Pool } = require('pg');

const pool = new Pool({
  connectionString: 'postgresql://neondb_owner:npg_W9P7nNFrDZKB@ep-raspy-dream-ankzg3zz-pooler.c-6.us-east-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require'
});

async function checkTrades() {
  try {
    console.log("Checking database for trades...");
    
    // Check total trades
    const totalResult = await pool.query("SELECT COUNT(*) as count FROM option_trades");
    console.log(`Total trades in database: ${totalResult.rows[0].count}`);
    
    // Check recent trades
    const recentResult = await pool.query(`
      SELECT symbol, strike_price, expiration_date, premium, created_at 
      FROM option_trades 
      ORDER BY created_at DESC 
      LIMIT 5
    `);
    
    if (recentResult.rows.length > 0) {
      console.log("Recent trades:");
      recentResult.rows.forEach((row, i) => {
        console.log(`${i+1}. ${row.symbol} $${row.strike_price} ${row.expiration_date} - $${row.premium} - ${row.created_at}`);
      });
    } else {
      console.log("No trades found in database");
    }
    
    // Check today's trades
    const todayResult = await pool.query(`
      SELECT COUNT(*) as count 
      FROM option_trades 
      WHERE DATE(created_at) = CURRENT_DATE
    `);
    console.log(`Today's trades: ${todayResult.rows[0].count}`);
    
  } catch (error) {
    console.error("Error checking trades:", error);
  } finally {
    await pool.end();
  }
}

checkTrades();
