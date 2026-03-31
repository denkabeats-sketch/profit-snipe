import "dotenv/config";
import pg from "pg";

const { Pool } = pg;

function occTicker(symbol, strike, expirationDate, optionType) {
  const m = String(expirationDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const yy = m[1].slice(2);
  const mm = m[2];
  const dd = m[3];
  const cp = String(optionType).toUpperCase() === "PUT" ? "P" : "C";
  const strikeNum = Number(strike);
  if (!Number.isFinite(strikeNum) || strikeNum <= 0) return null;
  const strike8 = String(Math.round(strikeNum * 1000)).padStart(8, "0");
  return `O:${String(symbol).toUpperCase()}${yy}${mm}${dd}${cp}${strike8}`;
}

async function polygonContractExists(apiKey, underlying, occ) {
  const url = `https://api.polygon.io/v3/reference/options/contracts/${encodeURIComponent(occ)}?apiKey=${apiKey}`;
  const res = await fetch(url, { headers: { "User-Agent": "ProfitSnipeAudit/1.0" } });
  if (!res.ok) return false;
  const json = await res.json().catch(() => ({}));
  const result = json?.results ?? json?.result ?? null;
  if (!result) return false;
  const u = String(result.underlying_ticker ?? "").toUpperCase();
  return u === String(underlying).toUpperCase();
}

async function main() {
  const apiKey = process.env.POLYGON_API_KEY;
  if (!apiKey) throw new Error("POLYGON_API_KEY is not set");
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const rows = await pool.query(`
      select distinct symbol, strike_price, expiration_date, option_type
      from option_trades
      where timestamp >= now() - interval '14 days'
      order by symbol, expiration_date, strike_price
      limit 1200
    `);

    let checked = 0;
    const bad = [];
    for (const r of rows.rows) {
      const occ = occTicker(r.symbol, r.strike_price, r.expiration_date, r.option_type);
      if (!occ) {
        bad.push({ ...r, reason: "invalid_occ_build" });
        continue;
      }
      checked++;
      const ok = await polygonContractExists(apiKey, r.symbol, occ);
      if (!ok) bad.push({ ...r, occ, reason: "not_found_in_polygon_reference" });
      if (checked % 100 === 0) {
        console.log(`checked ${checked}/${rows.rowCount}`);
      }
    }

    console.log(
      JSON.stringify(
        {
          scannedDistinctContracts: rows.rowCount ?? 0,
          checkedWithPolygon: checked,
          invalidContracts: bad.length,
          invalidSamples: bad.slice(0, 100),
        },
        null,
        2
      )
    );
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
