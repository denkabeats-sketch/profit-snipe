/**
 * Audit most recent live Schwab order from production DB + Schwab API.
 */
import pg from "pg";
import dotenv from "dotenv";

dotenv.config();

const TRADER = "https://api.schwabapi.com/trader/v1";

function mask(id) {
  if (!id) return "(unset)";
  return id.length <= 12 ? id : `${id.slice(0, 8)}...${id.slice(-4)}`;
}

async function refreshTokens(refreshToken, clientId, clientSecret) {
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const resp = await fetch("https://api.schwabapi.com/v1/oauth/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }).toString(),
  });
  const text = await resp.text();
  if (!resp.ok) throw new Error(`refresh ${resp.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

async function main() {
  const userId = Number(process.argv[2] ?? process.env.SCHWAB_EXEC_USER_ID ?? 9);
  const traderApp = String(process.env.SCHWAB_TRADER_APP ?? process.env.SCHWAB_ORDER_APP ?? "paper").trim().toLowerCase() === "default" ? "default" : "paper";
  const clientId = traderApp === "paper" ? process.env.SCHWAB_PAPER_CLIENT_ID.trim() : process.env.SCHWAB_CLIENT_ID.trim();
  const clientSecret = traderApp === "paper" ? process.env.SCHWAB_PAPER_CLIENT_SECRET.trim() : process.env.SCHWAB_CLIENT_SECRET.trim();
  const tokenKey = traderApp === "paper" ? `schwab_paper_tokens_user_${userId}` : `schwab_tokens_user_${userId}`;

  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();

  const orders = await client.query(
    `SELECT id, user_id, symbol, side, quantity, order_type, limit_price, status, fill_price, source_alert_id, created_at
     FROM broker_paper_orders
     WHERE user_id = $1
     ORDER BY created_at DESC
     LIMIT 5`,
    [userId],
  );

  const tokenRow = await client.query("SELECT value FROM app_runtime_state WHERE key=$1", [tokenKey]);
  await client.end();

  console.log("=== RECENT broker_paper_orders (user_id=" + userId + ") ===");
  console.log(JSON.stringify(orders.rows, null, 2));

  if (!orders.rows.length) {
    console.log("No broker_paper_orders found for user", userId);
    process.exit(1);
  }

  const latest = orders.rows[0];
  const schwabOrderId = latest.id;
  const alertId = latest.source_alert_id;

  if (!tokenRow.rows[0]) {
    console.log("No token at", tokenKey);
    process.exit(1);
  }
  let tokens = JSON.parse(tokenRow.rows[0].value);
  let accessToken = tokens.accessToken;

  const acctUrl = `${TRADER}/accounts/accountNumbers`;
  let acctResp = await fetch(acctUrl, { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } });
  if (acctResp.status === 401) {
    const json = await refreshTokens(tokens.refreshToken, clientId, clientSecret);
    accessToken = json.access_token;
    acctResp = await fetch(acctUrl, { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } });
  }
  const acctText = await acctResp.text();
  const accountHash = acctResp.ok ? JSON.parse(acctText)[0]?.hashValue : null;

  let orderStatus = null;
  let orderStatusHttp = null;
  let orderStatusBody = null;
  if (accountHash && /^\d+$/.test(schwabOrderId)) {
    const statusUrl = `${TRADER}/accounts/${encodeURIComponent(accountHash)}/orders/${encodeURIComponent(schwabOrderId)}`;
    let statusResp = await fetch(statusUrl, { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } });
    orderStatusHttp = statusResp.status;
    orderStatusBody = await statusResp.text();
    if (statusResp.ok) {
      try {
        orderStatus = JSON.parse(orderStatusBody);
      } catch {
        orderStatus = null;
      }
    }
  }

  console.log("\n=== AUDIT SUMMARY ===");
  console.log(JSON.stringify({
    alertId,
    schwabOrderId,
    accountHash,
    accountNumbersHttpStatus: acctResp.status,
    accountNumbersBody: acctText,
    traderApp,
    traderClientId: clientId,
    traderClientIdMasked: mask(clientId),
    tokenSourceKey: tokenKey,
    brokerPaperOrderRecorded: true,
    brokerPaperOrderRow: latest,
    schwabOrderStatusHttp: orderStatusHttp,
    schwabOrderStatusBody: orderStatusBody?.slice(0, 2000) ?? null,
    schwabOrderStatus: orderStatus ? { status: orderStatus.status, orderId: orderStatus.orderId ?? schwabOrderId } : null,
  }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
