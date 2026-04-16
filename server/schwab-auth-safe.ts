export type SchwabAppKind = "default" | "paper";

export type SchwabTokenSet = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // epoch ms
  scope?: string;
};

export type FetchResponseLike = {
  status: number;
  ok: boolean;
  text: () => Promise<string>;
};

export type SchwabFetchFn = (url: string, init: { headers: { Authorization: string } }) => Promise<FetchResponseLike>;

export type TokenUpdateFn = (next: SchwabTokenSet) => Promise<void>;

export type RefreshFn = (
  currentToken: SchwabTokenSet,
  reason: "precall" | "401",
) => Promise<SchwabTokenSet>;

const DEFAULT_SLEEP_MS = 150;

function isInvalidTokenBody(bodyText: string): boolean {
  return /invalid_token/i.test(bodyText);
}

/**
 * Testable Schwab auth wrapper.
 * - refresh if token expires within `bufferMs`
 * - if request 401s with `invalid_token`, refresh and retry ONCE
 */
export async function safeSchwabFetchWithAuthRetry(params: {
  userId: number;
  appKind: SchwabAppKind;
  url: string;
  token: SchwabTokenSet;
  tokenUpdate: TokenUpdateFn;
  fetchFn: SchwabFetchFn;
  refreshFn: RefreshFn;
  bufferMs: number;
  sleepMs?: number;
  log?: (level: "warn" | "error" | "info", msg: string) => void;
}): Promise<FetchResponseLike> {
  const {
    userId,
    appKind,
    url,
    token,
    tokenUpdate,
    fetchFn,
    refreshFn,
    bufferMs,
    sleepMs = DEFAULT_SLEEP_MS,
    log,
  } = params;

  let active = token;

  const now = Date.now();
  if (now >= active.expiresAt - bufferMs) {
    log?.("info", `🔄 Schwab token refresh start [user=${userId} app=${appKind} reason=precall]`);
    active = await refreshFn(active, "precall");
    await tokenUpdate(active);
  }

  let resp = await fetchFn(url, { headers: { Authorization: `Bearer ${active.accessToken}` } });
  if (resp.status !== 401) return resp;

  const body = await resp.text().catch(() => "");
  if (!isInvalidTokenBody(body)) return resp;

  log?.("warn", `⚠️ Schwab 401 invalid_token — refreshing and retrying once [user=${userId} app=${appKind}]`);

  active = await refreshFn(active, "401");
  await tokenUpdate(active);
  await new Promise<void>((r) => setTimeout(r, sleepMs));

  resp = await fetchFn(url, { headers: { Authorization: `Bearer ${active.accessToken}` } });
  if (resp.status === 401) {
    log?.("error", `❌ Schwab auth retry failed twice [user=${userId} app=${appKind}]`);
  }

  return resp;
}

