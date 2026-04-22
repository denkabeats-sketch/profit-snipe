import dotenv from "dotenv";
import { pool } from "./server/db";
import { storage } from "./server/storage";

dotenv.config();

async function testApi() {
  console.log("🔍 Testing API endpoints...");
  
  try {
    // Test database connection
    console.log("1. Testing database connection...");
    const dbTest = await pool.query("SELECT COUNT(*) as count FROM option_trades");
    console.log(`   Database connected. Trades in DB: ${dbTest.rows[0].count}`);
    
    // Test storage.getLatestTrades
    console.log("2. Testing storage.getLatestTrades...");
    const trades = await storage.getLatestTrades(10);
    console.log(`   Latest trades count: ${trades.length}`);
    if (trades.length > 0) {
      console.log(`   Latest trade: ${trades[0].symbol} ${trades[0].strikePrice} ${trades[0].expirationDate}`);
    }
    
    // Test memory manager
    console.log("3. Testing memory manager...");
    try {
      const { getBoundedArray, logMemoryStats } = await import("./server/memory-manager");
      const testArray = getBoundedArray("test", 5);
      testArray.push(1, 2, 3, 4, 5, 6, 7);
      console.log(`   Bounded array working: [${testArray.join(", ")}]`);
      logMemoryStats();
    } catch (err) {
      console.error("   Memory manager error:", err);
    }
    
    // Test health endpoint
    console.log("4. Testing health endpoint simulation...");
    const memUsage = process.memoryUsage();
    const health = {
      status: "ok",
      timestamp: new Date().toISOString(),
      database: pool.totalCount > 0 ? "connected" : "disconnected",
      memory: memUsage.heapUsed < 500 * 1024 * 1024 ? "ok" : "high",
      uptime: process.uptime(),
      version: "test"
    };
    console.log("   Health check:", JSON.stringify(health, null, 2));
    
  } catch (err) {
    console.error("❌ API test failed:", err);
  }
}

testApi().then(() => {
  console.log("✅ API test complete");
  process.exit(0);
}).catch((err) => {
  console.error("❌ API test failed:", err);
  process.exit(1);
});
