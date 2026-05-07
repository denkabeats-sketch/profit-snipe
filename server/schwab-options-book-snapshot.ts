/**
 * One-shot OPTIONS_BOOK (level-2-style) depth snapshot via Schwab streaming API.
 * Requires a user-linked OAuth token with streaming / L2 entitlements.
 */
import WebSocket from "ws";

const TRADER_V1 = "https://api.schwabapi.com/trader/v1";
const SCHWAB_STREAM_CONNECT_TIMEOUT_MS = 8_000;
const MIN_RECONNECT_DEBOUNCE_MS = 5_000;

export type OptionsBookDepth = {
  schwabSymbol: string;
  maxBidContracts: number;
  maxAskContracts: number;
  bestBidPrice?: number;
  bestAskPrice?: number;
};

function num(x: unknown): number {
  const n = typeof x === "number" ? x : typeof x === "string" ? Number(x) : NaN;
  return Number.isFinite(n) ? n : 0;
}

function levelVolume(level: any): number {
  if (!level || typeof level !== "object") return 0;
  return num(level["1"] ?? level.TOTAL_VOLUME ?? level.totalVolume);
}

function levelBidPrice(level: any): number {
  if (!level || typeof level !== "object") return 0;
  return num(level["0"] ?? level.BID_PRICE ?? level.bidPrice);
}

function levelAskPrice(level: any): number {
  if (!level || typeof level !== "object") return 0;
  return num(level["0"] ?? level.ASK_PRICE ?? level.askPrice);
}

export function parseOptionsBookContent(content: any): OptionsBookDepth | null {
  const key = String(content?.key ?? content?.SYMBOL ?? "").trim();
  if (!key) return null;
  let maxBid = 0;
  let maxAsk = 0;
  let bestBid = 0;
  let bestAsk = 0;
  const bids = content?.BIDS ?? content?.["2"];
  if (Array.isArray(bids)) {
    for (const b of bids) maxBid = Math.max(maxBid, levelVolume(b));
    if (bids[0]) bestBid = levelBidPrice(bids[0]);
  }
  const asks = content?.ASKS ?? content?.["3"];
  if (Array.isArray(asks)) {
    for (const a of asks) maxAsk = Math.max(maxAsk, levelVolume(a));
    if (asks[0]) bestAsk = levelAskPrice(asks[0]);
  }
  return {
    schwabSymbol: key,
    maxBidContracts: maxBid,
    maxAskContracts: maxAsk,
    bestBidPrice: bestBid || undefined,
    bestAskPrice: bestAsk || undefined,
  };
}

function normalizeSchwabOptionKey(s: string): string {
  return String(s ?? "").replace(/\s+/g, " ").trim().toUpperCase();
}

type StreamerInfo = {
  streamerSocketUrl: string;
  schwabClientCustomerId: string;
  schwabClientCorrelId: string;
  schwabClientChannel: string;
  schwabClientFunctionId: string;
};

function makeStreamRequest(
  requestid: number,
  customerId: string,
  correlId: string,
  service: string,
  command: string,
  parameters: Record<string, string>,
) {
  return {
    service,
    requestid: String(requestid),
    command,
    SchwabClientCustomerId: customerId,
    SchwabClientCorrelId: correlId,
    parameters,
  };
}

/**
 * Opens one WebSocket, logs in, SUBS OPTIONS_BOOK in batches, collects book payloads for `waitDataMs`.
 */
export async function snapshotSchwabOptionsBooks(
  accessToken: string,
  optionSymbols: string[],
  opts?: { waitDataMs?: number; chunkSize?: number; hardCapMs?: number },
): Promise<Map<string, OptionsBookDepth>> {
  const waitDataMs = opts?.waitDataMs ?? 4000;
  const chunkSize = opts?.chunkSize ?? 18;
  const hardCapMs = opts?.hardCapMs ?? waitDataMs + 25_000;
  const out = new Map<string, OptionsBookDepth>();

  const uniq = Array.from(new Set(optionSymbols.map(normalizeSchwabOptionKey).filter(Boolean)));
  if (uniq.length === 0) return out;

  const prefAbort = new AbortController();
  const prefTimer = setTimeout(() => prefAbort.abort(), SCHWAB_STREAM_CONNECT_TIMEOUT_MS);
  const prefRes = await fetch(`${TRADER_V1}/userPreference`, {
    headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
    signal: prefAbort.signal,
  }).finally(() => clearTimeout(prefTimer));
  if (!prefRes.ok) return out;
  const pref = (await prefRes.json()) as { streamerInfo?: StreamerInfo[] };
  const info = pref?.streamerInfo?.[0];
  if (
    !info?.streamerSocketUrl ||
    !info.schwabClientCustomerId ||
    !info.schwabClientCorrelId
  ) {
    return out;
  }

  const customerId = String(info.schwabClientCustomerId);
  const correlId = String(info.schwabClientCorrelId);
  const channel = String(info.schwabClientChannel ?? "");
  const functionId = String(info.schwabClientFunctionId ?? "");
  const wssUrl = String(info.streamerSocketUrl);

  const chunks: string[][] = [];
  for (let i = 0; i < uniq.length; i += chunkSize) {
    chunks.push(uniq.slice(i, i + chunkSize));
  }

  return await new Promise((resolve) => {
    const ws = new WebSocket(wssUrl);
    let requestId = 0;
    let subsAcks = 0;
    let finished = false;
    let dataTimer: NodeJS.Timeout | null = null;
    let settled = false;
    let lastReconnectAttemptAt = 0;

    const resolveOnce = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(out);
    };

    const finish = () => {
      if (finished) return;
      finished = true;
      if (dataTimer) clearTimeout(dataTimer);
      try {
        if (ws.readyState === WebSocket.OPEN) {
          const logout = makeStreamRequest(requestId++, customerId, correlId, "ADMIN", "LOGOUT", {});
          ws.send(JSON.stringify({ requests: [logout] }));
        }
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }, 100);
    };

    const hardTimer = setTimeout(() => {
      finish();
    }, hardCapMs);

    ws.on("error", () => {
      const now = Date.now();
      if (now - lastReconnectAttemptAt >= MIN_RECONNECT_DEBOUNCE_MS) {
        lastReconnectAttemptAt = now;
        console.warn("WEBSOCKET_RECONNECT", { at: new Date(now).toISOString(), reason: "error" });
      }
      finish();
    });

    ws.on("close", () => {
      const now = Date.now();
      if (now - lastReconnectAttemptAt >= MIN_RECONNECT_DEBOUNCE_MS) {
        lastReconnectAttemptAt = now;
        console.warn("WEBSOCKET_RECONNECT", { at: new Date(now).toISOString(), reason: "close" });
      }
      resolveOnce();
    });

    function sendSubsBatch(batchIndex: number) {
      if (batchIndex >= chunks.length) return;
      const keys = chunks[batchIndex].join(",");
      const req = makeStreamRequest(requestId++, customerId, correlId, "OPTIONS_BOOK", "SUBS", {
        keys,
        fields: "0,1,2,3",
      });
      ws.send(JSON.stringify({ requests: [req] }));
    }

    ws.on("open", () => {
      const login = makeStreamRequest(requestId++, customerId, correlId, "ADMIN", "LOGIN", {
        Authorization: accessToken,
        SchwabClientChannel: channel,
        SchwabClientFunctionId: functionId,
      });
      ws.send(JSON.stringify({ requests: [login] }));
    });

    ws.on("message", (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }

      if (Array.isArray(msg.response)) {
        for (const r of msg.response) {
          const code = r?.content?.code;
          const cmd = String(r?.command ?? "");
          const svc = String(r?.service ?? "");
          if (cmd === "LOGIN" && svc === "ADMIN") {
            if (code === 0) sendSubsBatch(0);
            else finish();
            continue;
          }
          if (cmd === "SUBS" && svc === "OPTIONS_BOOK") {
            if (code === 0) {
              subsAcks++;
              if (subsAcks < chunks.length) {
                sendSubsBatch(subsAcks);
              } else {
                dataTimer = setTimeout(() => finish(), waitDataMs);
              }
            }
            continue;
          }
        }
        return;
      }

      if (Array.isArray(msg.data)) {
        for (const d of msg.data) {
          if (d?.service !== "OPTIONS_BOOK") continue;
          const contents = d.content;
          if (!Array.isArray(contents)) continue;
          for (const c of contents) {
            const parsed = parseOptionsBookContent(c);
            if (parsed) {
              out.set(normalizeSchwabOptionKey(parsed.schwabSymbol), parsed);
            }
          }
        }
      }
    });
  });
}
