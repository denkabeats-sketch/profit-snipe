/**
 * Pre-flight verify: tracker repricing must have Schwab OAuth tokens when open positions exist.
 * Exit 1 = open positions exist but no stored Schwab tokens — repricing will pin flat.
 */
import "dotenv/config";
import pg from "pg";

const { Pool } = pg;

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

function exitMarkFromSchwabQuoteNode(node) {
  if (!node || typeof node !== "object") return 0;
  const q = node.quote ?? node.regular ?? node.extended ?? node;
  const bid = Number(q.bidPrice ?? q.bid ?? q.bestBidPrice);
  const ask = Number(q.askPrice ?? q.ask ?? q.bestAskPrice);
  const last = Number(q.lastPrice ?? q.last ?? q.mark ?? q.markPrice);
  if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0) return (bid + ask) / 2;
  if (Number.isFinite(bid) && bid > 0) return bid;
  if (Number.isFinite(last) && last > 0) return last;
  return 0;
}

async function main() {
  const issues = [];
  if (!process.env.DATABASE_URL) issues.push("DATABASE_URL missing");

  let schwabTokenUsers = 0;
  let schwabQuoteProbe = { ok: false, status: null, note: "no persisted Schwab tokens" };
  let openCount = 0;
  let sampled = 0;
  let schwabNonZeroMarks = 0;
  let allSchwabZero = true;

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

      let accessToken = "";
      if (schwabTokenUsers > 0) {
        const firstTok = await pool.query(
          "select value from app_runtime_state where key like 'schwab_tokens_user_%' limit 1",
        );
        try {
          const parsed = JSON.parse(String(firstTok.rows[0]?.value ?? "{}"));
          accessToken = String(parsed.accessToken ?? "");
        } catch {
          accessToken = "";
        }
      }

      for (const r of opens.rows) {
        sampled++;
        const t = occ(r.symbol, r.strike_price, r.expiration_date, r.option_type);
        if (!t || !accessToken) continue;
        const schSym = occToSchwabSymbol(t);
        if (!schSym) continue;
        const qUrl = `https://api.schwabapi.com/marketdata/v1/quotes?symbols=${encodeURIComponent(schSym)}`;
        try {
          const resp = await fetch(qUrl, {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          if (resp.ok) {
            const js = await resp.json();
            const entry = js[schSym.trim()] ?? Object.values(js).find((v) => v && typeof v === "object") ?? null;
            const mark = exitMarkFromSchwabQuoteNode(entry);
            if (mark > 0) {
              schwabNonZeroMarks++;
              allSchwabZero = false;
            }
          }
        } catch {
          /* ignore */
        }
      }

      if (schwabTokenUsers > 0 && opens.rows.length > 0) {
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
    schwabNonZeroExitMarksInSample: schwabNonZeroMarks,
    schwabPersistedUserCount: schwabTokenUsers,
    schwabMarketDataProbe: schwabQuoteProbe,
    interpretation:
      schwabTokenUsers === 0 && openCount > 0
        ? "FAIL: no stored Schwab tokens — open positions will pin FLAT until OAuth reconnect."
        : schwabTokenUsers > 0 && openCount > 0 && allSchwabZero
          ? "WARN: tokens exist but sampled Schwab quotes returned no usable marks — check entitlement or market hours."
          : "PASS or partial: Schwab repricing path should work for open positions.",
  };

  console.log(JSON.stringify(report, null, 2));

  const fail = issues.length > 0 || (openCount > 0 && schwabTokenUsers === 0);

  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
