/**
 * Pre-flight verify: tracker repricing must have at least one real price path
 * for open positions (Polygon NBBO/last, or Schwab after OAuth with stored tokens).
 * Exit 1 = would all pin flat for sampled opens — do not ship or tell user "done" without fixing.
 */
import "dotenv/config";
import pg from "pg";

const { Pool } = pg;

function nn(v) {
  const x = Number(v);
  return Number.isFinite(x) ? x : NaN;
}

function occ(symbol, strike, exp, optType) {
  const m = String(exp || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const yy = m[1].slice(2);
  const cp = String(optType || "").toUpperCase().startsWith("P") ? "P" : "C";
  const k = Number(strike);
  if (!Number.isFinite(k) || k <= 0) return null;
  return `O:${String(symbol).toUpperCase()}${yy}${m[2]}${m[3]}${cp}${String(Math.round(k * 1000)).padStart(8, "0")}`;
}

function occToSchwabSymbol(occTicker) {
  const m = String(occTicker ?? "").trim().match(/^O:([A-Z]+)(\d{6}[CP]\d{8})$/i);
  if (!m) return null;
  return `${m[1].toUpperCase().padEnd(6, " ")}${m[2]}`;
}

/** Same idea as server routes: exit mark = mid/bid from NBBO, else last_trade. */
function productionExitMarkFromPolygonSnapshot(z) {
  if (!z) return 0;
  const q = z.last_quote ?? {};
  const bid = nn(q.bid ?? q.bid_price ?? q.bp);
  const ask = nn(q.ask ?? q.ask_price ?? q.ap);
  const hasNbbo =
    (Number.isFinite(bid) && bid > 0) || (Number.isFinite(ask) && ask > 0);
  if (hasNbbo) {
    const mid =
      Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0
        ? (bid + ask) / 2
        : NaN;
    if (Number.isFinite(mid) && mid > 0) return mid;
    if (Number.isFinite(bid) && bid > 0) return bid;
  }
  const last = nn(z.last_trade?.price ?? z.last_trade?.p);
  if (Number.isFinite(last) && last > 0) return last;
  return 0;
}

async function main() {
  const issues = [];
  if (!process.env.DATABASE_URL) issues.push("DATABASE_URL missing");
  if (!process.env.POLYGON_API_KEY) issues.push("POLYGON_API_KEY missing");

  let schwabTokenUsers = 0;
  let schwabQuoteProbe = { ok: false, status: null, note: "no persisted Schwab tokens" };
  let openCount = 0;
  let sampled = 0;
  let polygonNonZeroMarks = 0;
  let allPolygonZero = true;

  if (!issues.length) {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const tokRows = await pool.query(
      "select key from app_runtime_state where key like 'schwab_tokens_user_%' limit 50",
      );
      schwabTokenUsers = tokRows.rowCount ?? 0;

      const opens = await pool.query(`
        select symbol, option_type, strike_price, expiration_date
        from backtest_positions
        where status = 'OPEN'
        order by entry_time desc
        limit 15
      `);
      openCount = opens.rowCount ?? 0;

      const key = process.env.POLYGON_API_KEY;
      for (const r of opens.rows) {
        sampled++;
        const t = occ(r.symbol, r.strike_price, r.expiration_date, r.option_type);
        if (!t) continue;
        const url = `https://api.polygon.io/v3/snapshot/options/${encodeURIComponent(r.symbol)}/${encodeURIComponent(t)}?apiKey=${key}`;
        let mark = 0;
        try {
          const res = await fetch(url, { headers: { "User-Agent": "ProfitSnipeVerify/1.0" } });
          if (res.ok) {
            const js = await res.json();
            const z = Array.isArray(js.results) ? js.results[0] : js.results;
            mark = productionExitMarkFromPolygonSnapshot(z);
          }
        } catch {
          /* ignore */
        }
        if (mark > 0) {
          polygonNonZeroMarks++;
          allPolygonZero = false;
        }
      }

      if (schwabTokenUsers > 0 && opens.rows.length > 0) {
        const firstTok = await pool.query(
          "select value from app_runtime_state where key like 'schwab_tokens_user_%' limit 1",
        );
        let accessToken = "";
        try {
          const parsed = JSON.parse(String(firstTok.rows[0]?.value ?? "{}"));
          accessToken = String(parsed.accessToken ?? "");
        } catch {
          accessToken = "";
        }
        const r0 = opens.rows[0];
        const occT = occ(r0.symbol, r0.strike_price, r0.expiration_date, r0.option_type);
        const schSym = occT ? occToSchwabSymbol(occT) : null;
        if (accessToken && schSym) {
          const qUrl = `https://api.schwabapi.com/marketdata/v1/quotes?symbols=${encodeURIComponent(schSym)}`;
          try {
            const resp = await fetch(qUrl, {
              headers: { Authorization: `Bearer ${accessToken}` },
            });
            schwabQuoteProbe = { ok: resp.ok, status: resp.status, note: resp.ok ? "response ok" : "request failed" };
          } catch (e) {
            schwabQuoteProbe = { ok: false, status: null, note: String(e).slice(0, 120) };
          }
        } else {
          schwabQuoteProbe = { ok: false, status: null, note: "no accessToken or symbol" };
        }
      }
    } finally {
      await pool.end();
    }
  }

  const report = {
    okConfig: issues.length === 0,
    issues,
    openPositionCount: openCount,
    sampledOpenRows: sampled,
    polygonNonZeroExitMarksInSample: polygonNonZeroMarks,
    schwabPersistedUserCount: schwabTokenUsers,
    schwabMarketDataProbe: schwabQuoteProbe,
    interpretation:
      schwabTokenUsers === 0 && openCount > 0 && allPolygonZero
        ? "FAIL: no stored Schwab tokens and Polygon gave no NBBO/last for sampled opens — UI will pin FLAT until reconnect or data returns."
        : schwabTokenUsers > 0 && !schwabQuoteProbe.ok
          ? "WARN: tokens exist but Schwab quotes probe failed — refresh OAuth or check entitlement."
          : "PASS or partial: at least one price path should work for repricing.",
  };

  console.log(JSON.stringify(report, null, 2));

  const fail =
    issues.length > 0 ||
    (openCount > 0 &&
      allPolygonZero &&
      schwabTokenUsers === 0);

  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
