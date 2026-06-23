/**
 * Traces the live Schwab order path with the same HTTP calls as production code.
 * Usage: node script/trace-schwab-order-path.mjs [alertId] [userId]
 */
import pg from "pg";
import dotenv from "dotenv";

dotenv.config();

const TRADER = "https://api.schwabapi.com/trader/v1";
const TOKEN = "https://api.schwabapi.com/v1/oauth/token";

function mask(id) {
  if (!id) return "(unset)";
  return id.length <= 12 ? id : `${id.slice(0, 8)}...${id.slice(-4)}`;
}

function trace(step, fields) {
  console.log(`SCHWAB_ORDER_TRACE ${step} ${JSON.stringify(fields)}`);
}

async function refreshTokens(refreshToken, clientId, clientSecret) {
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const resp = await fetch(TOKEN, {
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

async function traderFetch(url, accessToken, init = {}) {
  return fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      ...(init.headers ?? {}),
    },
  });
}

async function traderFetchWithAuthRetry(userId, appKind, url, tokens, clientId, clientSecret, init) {
  let accessToken = tokens.accessToken;
  let resp = await traderFetch(url, accessToken, init);
  if (resp.status !== 401) return resp;
  const errBody = await resp.text();
  trace("trader 401 refresh retry", { userId, appKind, body: errBody.slice(0, 200) });
  const json = await refreshTokens(tokens.refreshToken, clientId, clientSecret);
  accessToken = json.access_token;
  resp = await traderFetch(url, accessToken, init);
  return resp;
}

async function main() {
  const alertId = Number(process.argv[2] ?? 7620);
  const userId = Number(process.argv[3] ?? process.env.SCHWAB_EXEC_USER_ID ?? 9);
  const traderApp = String(process.env.SCHWAB_TRADER_APP ?? process.env.SCHWAB_ORDER_APP ?? "paper").trim().toLowerCase() === "default" ? "default" : "paper";
  const clientId = traderApp === "paper" ? process.env.SCHWAB_PAPER_CLIENT_ID.trim() : process.env.SCHWAB_CLIENT_ID.trim();
  const clientSecret = traderApp === "paper" ? process.env.SCHWAB_PAPER_CLIENT_SECRET.trim() : process.env.SCHWAB_CLIENT_SECRET.trim();
  const tokenKey = traderApp === "paper" ? `schwab_paper_tokens_user_${userId}` : `schwab_tokens_user_${userId}`;
  const redirectUri = traderApp === "paper" ? (process.env.SCHWAB_PAPER_REDIRECT_URI || process.env.SCHWAB_REDIRECT_URI).trim() : process.env.SCHWAB_REDIRECT_URI.trim();

  trace("TRADER_APP_SELECTED", { traderApp, clientId: mask(clientId), redirectUri, tokenKey });

  trace("ENTER maybeAutoPaperOrderFromAlert", {
    alertId,
    userId,
    mode: process.env.BROKER_MODE ?? "paper",
    liveSchwabOrdersEnabled:
      process.env.BROKER_MODE === "live" && process.env.ALLOW_LIVE_ORDERS === "true",
  });

  trace("ENTER submitSchwabVerticalDebitSpreadOrder", {
    alertId,
    userId,
    appKind: traderApp,
    clientId: mask(clientId),
  });

  trace("ENTER resolveSchwabAccountHash", {
    alertId,
    userId,
    appKind: traderApp,
    clientId: mask(clientId),
    tokenSource: tokenKey,
  });

  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  const row = await client.query("SELECT value FROM app_runtime_state WHERE key=$1", [tokenKey]);
  await client.end();
  if (!row.rows[0]) throw new Error(`No token at ${tokenKey}`);
  const tokens = JSON.parse(row.rows[0].value);

  const accountNumbersUrl = `${TRADER}/accounts/accountNumbers`;
  trace("BEFORE accountNumbers request", {
    alertId,
    userId,
    appKind: traderApp,
    clientId: mask(clientId),
    requestUrl: accountNumbersUrl,
  });

  const acctResp = await traderFetchWithAuthRetry(
    userId,
    traderApp,
    accountNumbersUrl,
    tokens,
    clientId,
    clientSecret,
  );
  const acctText = await acctResp.text();
  trace("AFTER accountNumbers request", {
    alertId,
    userId,
    appKind: traderApp,
    clientId: mask(clientId),
    requestUrl: accountNumbersUrl,
    httpStatus: acctResp.status,
    responseBody: acctText.slice(0, 500),
  });

  if (!acctResp.ok) {
    console.error("\nFIRST STOP: resolveSchwabAccountHash throw — POST /orders never reached");
    process.exit(1);
  }

  const accountHash = JSON.parse(acctText)[0]?.hashValue;
  const postUrl = `${TRADER}/accounts/${encodeURIComponent(accountHash)}/orders`;
  trace("BEFORE Schwab order POST", {
    alertId,
    userId,
    appKind: traderApp,
    clientId: mask(clientId),
    accountHash: `${accountHash.slice(0, 8)}...`,
    requestUrl: postUrl,
  });

  const postResp = await traderFetchWithAuthRetry(
    userId,
    traderApp,
    postUrl,
    tokens,
    clientId,
    clientSecret,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orderType: "NET_DEBIT",
        session: "NORMAL",
        duration: "DAY",
        price: 1.0,
        orderStrategyType: "SINGLE",
        complexOrderStrategyType: "VERTICAL",
        orderLegCollection: [],
      }),
    },
  );
  const postText = await postResp.text();
  trace("AFTER Schwab order POST", {
    alertId,
    userId,
    appKind: traderApp,
    clientId: mask(clientId),
    accountHash: `${accountHash.slice(0, 8)}...`,
    requestUrl: postUrl,
    httpStatus: postResp.status,
    responseBody: postText.slice(0, 500),
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
