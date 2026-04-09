import dotenv from "dotenv";
import { Client } from "pg";
import { TRACKER_MATRIX_SYMBOLS } from "../shared/tracker-symbols";
import { getOrRunTrackerSimulation, TRACKER_WINDOW_MIN_TRADES } from "../server/tracker-simulation";

dotenv.config();

type TokenState = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
};

type TokenRow = { key: string; value: string };

const TOKEN_URL = String(process.env.SCHWAB_TOKEN_URL ?? "https://api.schwabapi.com/v1/oauth/token");

function parseAppKind(key: string): "default" | "paper" {
  const k = String(key || "").toLowerCase();
  return k.includes("paper") ? "paper" : "default";
}

function oauthForKind(kind: "default" | "paper") {
  if (kind === "paper") {
    return {
      clientId: String(process.env.SCHWAB_PAPER_CLIENT_ID ?? "").trim(),
      clientSecret: String(process.env.SCHWAB_PAPER_CLIENT_SECRET ?? "").trim(),
    };
  }
  return {
    clientId: String(process.env.SCHWAB_CLIENT_ID ?? "").trim(),
    clientSecret: String(process.env.SCHWAB_CLIENT_SECRET ?? "").trim(),
  };
}

async function loadTokenCandidates(): Promise<Array<{ key: string; appKind: "default" | "paper"; token: TokenState }>> {
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  const q = await client.query<TokenRow>(
    "select key, value from app_runtime_state where key like 'schwab%tokens%user_%' order by updated_at desc",
  );
  await client.end();
  const out: Array<{ key: string; appKind: "default" | "paper"; token: TokenState }> = [];
  for (const row of q.rows) {
    try {
      const p = JSON.parse(row.value ?? "{}");
      if (!p?.accessToken) continue;
      out.push({
        key: row.key,
        appKind: parseAppKind(row.key),
        token: {
          accessToken: String(p.accessToken),
          refreshToken: p.refreshToken ? String(p.refreshToken) : undefined,
          expiresAt: Number.isFinite(Number(p.expiresAt)) ? Number(p.expiresAt) : undefined,
        },
      });
    } catch {
      continue;
    }
  }
  return out;
}

async function refreshToken(
  appKind: "default" | "paper",
  refreshTok: string,
): Promise<string | null> {
  const o = oauthForKind(appKind);
  if (!o.clientId || !o.clientSecret) return null;
  const auth = Buffer.from(`${o.clientId}:${o.clientSecret}`).toString("base64");
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshTok,
  });
  const r = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });
  if (!r.ok) return null;
  const j = (await r.json()) as any;
  const next = String(j?.access_token ?? "");
  return next || null;
}

async function createSchwabFetch(): Promise<(pathAndQuery: string) => Promise<any | null>> {
  const cands = await loadTokenCandidates();
  if (cands.length === 0) throw new Error("No Schwab tokens found in app_runtime_state");
  return async (pathAndQuery: string): Promise<any | null> => {
    for (const c of cands) {
      let access = c.token.accessToken;
      const url = `https://api.schwabapi.com${pathAndQuery}`;
      let resp = await fetch(url, { headers: { Authorization: `Bearer ${access}` } });
      if (resp.status === 401 && c.token.refreshToken) {
        const refreshed = await refreshToken(c.appKind, c.token.refreshToken);
        if (refreshed) {
          access = refreshed;
          c.token.accessToken = refreshed;
          resp = await fetch(url, { headers: { Authorization: `Bearer ${access}` } });
        }
      }
      if (!resp.ok) continue;
      return await resp.json();
    }
    return null;
  };
}

async function main() {
  const schwabFetch = await createSchwabFetch();
  const probe = await schwabFetch("/marketdata/v1/quotes?symbols=SPY&fields=quote");
  console.log("rawProbe", JSON.stringify({ ok: !!probe, keys: probe ? Object.keys(probe).slice(0, 3) : [] }));

  const only = String(process.env.VALIDATE_ONLY ?? "").trim().toUpperCase();
  const firstN = parseInt(process.env.VALIDATE_FIRST_N ?? "0", 10);
  const symbols = only
    ? TRACKER_MATRIX_SYMBOLS.filter((s) => s.toUpperCase() === only)
    : firstN > 0
      ? TRACKER_MATRIX_SYMBOLS.slice(0, firstN)
      : [...TRACKER_MATRIX_SYMBOLS];
  if (only && symbols.length === 0) throw new Error(`VALIDATE_ONLY=${only} not in tracker matrix`);

  const per: Array<{ symbol: string; count: number; relaxId?: string; sample: any[] }> = [];
  for (const symbol of symbols) {
    const sim = await getOrRunTrackerSimulation({
      symbol,
      months: 3,
      minTrades: TRACKER_WINDOW_MIN_TRADES,
      schwabFetch,
    });
    const rows = sim.trades.filter(
      (t) =>
        t.tradeDate &&
        t.expirationDate &&
        t.entryPrice > 0 &&
        t.exitPrice > 0 &&
        Number.isFinite(t.pnlPct) &&
        (t.optionType === "CALL" || t.optionType === "PUT"),
    );
    per.push({
      symbol,
      count: rows.length,
      relaxId: sim.backtestRelaxId,
      sample: rows.slice(0, 2),
    });
    console.log(`${symbol}: ${rows.length} (${sim.backtestRelaxId ?? "?"})`);
  }

  const below = per
    .filter((r) => r.count < TRACKER_WINDOW_MIN_TRADES)
    .map((r) => `${r.symbol}:${r.count}`);
  console.log(`below${TRACKER_WINDOW_MIN_TRADES}`, below.join(", "));
  console.log(
    "summary",
    JSON.stringify({
      totalSymbols: per.length,
      minCount: Math.min(...per.map((p) => p.count)),
      allPass: below.length === 0,
    }),
  );
  console.log("samples", JSON.stringify(per.slice(0, 5), null, 2));
  if (below.length > 0) process.exit(2);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

