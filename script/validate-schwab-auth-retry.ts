import { safeSchwabFetchWithAuthRetry, type SchwabTokenSet } from "../server/schwab-auth-safe";

function makeToken(overrides: Partial<SchwabTokenSet>): SchwabTokenSet {
  return {
    accessToken: overrides.accessToken ?? "access_1",
    refreshToken: overrides.refreshToken ?? "refresh_1",
    expiresAt: overrides.expiresAt ?? Date.now() + 60_000,
    scope: overrides.scope,
  };
}

async function main() {
  console.log("=== Schwab auth retry validation (mocked) ===");

  // Case 1: token expired -> proactive refresh -> first fetch returns 401 invalid_token -> refresh+retry -> OK
  {
    let refreshCalls = 0;
    let updateCalls = 0;
    let fetchCalls = 0;
    let currentToken = makeToken({ expiresAt: Date.now() - 60_000, accessToken: "expired_access" });

    const refreshFn = async (tok: SchwabTokenSet, reason: "precall" | "401") => {
      refreshCalls++;
      currentToken = makeToken({
        accessToken: `access_${refreshCalls}`,
        expiresAt: Date.now() + 60 * 60_000,
        refreshToken: tok.refreshToken,
      });
      console.log(`refreshFn called (#${refreshCalls}) reason=${reason}`);
      return currentToken;
    };

    const tokenUpdate = async (next: SchwabTokenSet) => {
      updateCalls++;
      currentToken = next;
    };

    const fetchFn = async (url: string, _init: { headers: { Authorization: string } }) => {
      fetchCalls++;
      if (fetchCalls === 1) {
        return {
          status: 401,
          ok: false,
          text: async () => "OAuth error: invalid_token",
        };
      }
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ ok: true, url }),
      };
    };

    const resp = await safeSchwabFetchWithAuthRetry({
      userId: 123,
      appKind: "paper",
      url: "https://api.schwabapi.com/v1/marketdata/test",
      token: currentToken,
      tokenUpdate,
      fetchFn,
      refreshFn,
      bufferMs: 120_000,
      log: (level, msg) => {
        if (level === "warn") console.warn(msg);
        else if (level === "error") console.error(msg);
        else console.log(msg);
      },
      sleepMs: 1,
    });

    if (resp.status !== 200) throw new Error(`FAIL: expected status=200, got ${resp.status}`);
    if (fetchCalls !== 2) throw new Error(`FAIL: expected fetchCalls=2, got ${fetchCalls}`);
    if (refreshCalls < 2) throw new Error(`FAIL: expected refreshCalls >= 2 (precall+401), got ${refreshCalls}`);
    if (updateCalls < refreshCalls) throw new Error(`FAIL: expected tokenUpdate called on each refresh`);

    console.log("Case 1 OK");
  }

  // Case 2: first fetch 401 invalid_token, second fetch also 401 -> wrapper returns 401 but does not throw
  {
    let fetchCalls = 0;
    const token = makeToken({ expiresAt: Date.now() + 60_000, accessToken: "access_ok" });

    const refreshFn = async (_tok: SchwabTokenSet) => {
      return makeToken({ accessToken: "access_refreshed", expiresAt: Date.now() + 60_000 });
    };
    const tokenUpdate = async () => {};

    const fetchFn = async () => {
      fetchCalls++;
      return {
        status: 401,
        ok: false,
        text: async () => "invalid_token",
      };
    };

    const resp = await safeSchwabFetchWithAuthRetry({
      userId: 123,
      appKind: "default",
      url: "https://api.schwabapi.com/v1/marketdata/test",
      token,
      tokenUpdate,
      fetchFn,
      refreshFn,
      bufferMs: 120_000,
      sleepMs: 1,
    });

    if (resp.status !== 401) throw new Error(`FAIL: expected status=401, got ${resp.status}`);
    if (fetchCalls !== 2) throw new Error(`FAIL: expected fetchCalls=2, got ${fetchCalls}`);
    console.log("Case 2 OK");
  }

  console.log("Schwab auth retry validation OK.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

