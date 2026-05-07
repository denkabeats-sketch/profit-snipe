import crypto from "crypto";
import Stripe from "stripe";
import type { Express, Request, Response } from "express";
import type { Server } from "http";
import passport from "passport";
import { google } from "googleapis";
import { storage } from "./storage";
import {
  computeLiveSignalScore,
  evaluateLiveAlertEmit,
  enqueueLiveSignalBuffer,
  selectBestBufferedSignal,
  getRankThrottleContext,
  getLiveBufferStats,
  recordHourlyRankEmit,
  estimateLiveTradeCapitalUsd,
  countRankedAlertsEtDate,
  getDailyCapitalUsedUsd,
  reserveDailyCapitalForEmit,
  releaseDailyCapitalReservation,
  logAlertControlDecision,
  getDailyCapitalLimitUsd,
  logScannerHealthSnapshot,
  ALERT_SYSTEM_VERSION,
  getSignalFlowMetrics,
  resetSignalFlowMetrics,
  logSignalFlow,
} from "./live-signal-rank";
import { initMemoryManager, boundedPush, MAX_ITEMS, logMemoryStats } from "./memory-manager";
import { api } from "@shared/routes";
import { resolvePositionExitConfig } from "@shared/position-exit-config";
import {
  COND_GAMMA_MIN,
  COND_VOL_OI_MIN_ABS_VOL,
  COND_VOL_OI_MIN_ABS_OI,
  COND_NOTIONAL_MIN,
  COND_BLOCK_MIN,
  conditionsMet,
  contractPassesVolOiFilter,
  alertFilterHitCount,
} from "@shared/scanner-filters";
import { db, pool } from "./db";
import { optionTradeIsVisible } from "./option-trade-visible";
import { registerTradeFeedInvalidator } from "./trade-feed-sync";
import { getTradesFeedDiagnosticsSnapshot, recordTradesApiResponse } from "./trades-feed-diagnostics";
import { lt, desc, asc, inArray, and, eq, gt, gte, sql, max } from "drizzle-orm";
import { optionTrades, backtestPositions, users, brokerPaperOrders, type InsertTradeLog } from "@shared/schema";
import { hashPassword, sessionPlanFromDb, isAdminEmail } from "./auth";
import { startBacktestJob, backtestJob } from "./historical-backtest";
import {
  summarizeBacktestPnlRows,
  type BacktestPnlRowInput,
  type BacktestPerformanceSummary,
} from "@shared/backtest-performance";
import { sanitizeEmail, isValidPassword, sanitizeSymbol, isValidPlan, sanitizeId } from "./security";
import { getSymbolAlertCooldownMs } from "@shared/symbol-alert-cooldown";
import { snapshotSchwabOptionsBooks, type OptionsBookDepth } from "./schwab-options-book-snapshot";

// Live alert symbol universe — mirrors historical-backtest.ts exactly.
// Per-symbol direction filters and parameter tuning are in historical-backtest.ts.
const SYMBOLS = [
  // Mega-cap tech / quality growth
  "AAPL", "MSFT", "AMZN", "NVDA", "META", "GOOGL",
  // Software / cloud
  "ORCL", "CRM", "ADBE", "NOW", "NET", "SNOW",
  // Semiconductors
  "MU", "QCOM", "TXN", "AMD", "AVGO",
  // Consumer / retail
  "COST", "NKE",
  // Healthcare / industrials
  "HON", "JNJ", "UNH",
  // ETFs
  "SPY", "QQQ",
  // High-momentum / growth
  "TSLA", "PLTR", "RCL", "COIN", "UBER", "APP", "ABNB",
  // Entertainment / media
  "NFLX",
  // Cybersecurity
  "CRWD",
  // Other
  "ARM", "PYPL",
];

const LIVE_ALERT_FILTER_HITS_REQUIRED = 5;

type TimedCache<T> = { value: T; expiresAt: number };
let latestTradeCache: TimedCache<any | null> | null = null;
let scannerHealthCache: TimedCache<any> | null = null;

function fromCache<T>(c: TimedCache<T> | null | undefined): T | null {
  if (!c) return null;
  if (Date.now() >= c.expiresAt) return null;
  return c.value;
}

function invalidateTradeCaches(): void {
  latestTradeCache = null;
}

// ── Google Sheets logging (for external trade journal) ─────────────────────────
const SHEETS_ID = process.env.GOOGLE_SHEETS_SPREADSHEET_ID || "1uGogz5G7j2-EETtenGeS3FvKocoMazkwtAqnPeoUZwI";
const SHEETS_TAB = process.env.GOOGLE_SHEETS_TAB_NAME || "Sheet1";

let sheetsClient: ReturnType<typeof google.sheets> | null = null;

async function getSheetsClient() {
  if (sheetsClient) return sheetsClient;
  const clientEmail = process.env.GOOGLE_SHEETS_CLIENT_EMAIL;
  const privateKey = process.env.GOOGLE_SHEETS_PRIVATE_KEY;
  if (!clientEmail || !privateKey || !SHEETS_ID) {
    return null;
  }
  const jwt = new google.auth.JWT({
    email: clientEmail,
    key: privateKey.replace(/\\n/g, "\n"),
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  sheetsClient = google.sheets({ version: "v4", auth: jwt });
  return sheetsClient;
}

async function appendTradeToSheet(row: any[]) {
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return;

    // Best-effort de-duplication: if an open row already exists for this
    // symbol/expiration/strike (blank ExitPrice), skip appending a new entry.
    try {
      const [symbol, expiration, strike] = row;
      if (symbol && expiration && strike) {
        const normSym = (v: any) => String(v).trim().toUpperCase();
        const normExp = (v: any) => {
          const s = String(v).trim();
          if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
          const d = new Date(s);
          return isNaN(d.getTime()) ? s : d.toISOString().slice(0, 10);
        };
        const res = await sheets.spreadsheets.values.get({
          spreadsheetId: SHEETS_ID,
          range: `${SHEETS_TAB}!A2:E`,
        });
        const rows = res.data.values ?? [];
        const hasOpen = rows.some(r => {
          const [sym, exp, strikeCell, _entryPrice, exitPriceCell] = r;
          return (
            normSym(sym) === normSym(symbol) &&
            normExp(exp) === normExp(expiration) &&
            (() => {
              const sheetStrike = parseFloat(String(strikeCell));
              const wantStrike = parseFloat(String(strike));
              if (isFinite(sheetStrike) && isFinite(wantStrike)) {
                return Math.abs(sheetStrike - wantStrike) <= 0.01;
              }
              return String(strikeCell) === String(strike);
            })() &&
            (!exitPriceCell || exitPriceCell === "")
          );
        });
        if (hasOpen) {
          return;
        }
      }
    } catch {
      // If de-duplication fails (Sheets read error), fall through and still append.
    }

    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEETS_ID,
      range: `${SHEETS_TAB}!A1`,
      valueInputOption: "USER_ENTERED",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values: [row] },
    });
  } catch (e) {
    console.error("Sheets append error:", e);
  }
}

// Update an existing trade row (same symbol/expiration/strike/entryTime) with exit data.
// If no matching row is found, falls back to appending a full row so exits are never lost.
async function fillExitOnSheet(params: {
  symbol: string;
  expiration: string;
  strike: string | number;
  entryTime: string;
  entryPrice: string | number;
  exitPrice: string;
  exitTime: string;
  pnlPct: string;
  optionType: string;
  alertId?: number | null;
}) {
  try {
    const sheets = await getSheetsClient();
    if (!sheets) return;

    console.log("Sheets exit fill request:", {
      symbol: params.symbol,
      expiration: params.expiration,
      strike: params.strike,
      entryPrice: params.entryPrice,
      exitPrice: params.exitPrice,
      pnlPct: params.pnlPct,
    });

    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SHEETS_ID,
      range: `${SHEETS_TAB}!A2:J`,
    });
    const rows = res.data.values ?? [];
    let targetRowIndex: number | null = null; // absolute 1-based row index in sheet

    const normSym = (v: any) => String(v).trim().toUpperCase();
    const normExp = (v: any) => {
      const s = String(v).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
      const d = new Date(s);
      return isNaN(d.getTime()) ? s : d.toISOString().slice(0, 10);
    };

    // 1) Strongest key: alertId in column J (10th cell) if present.
    // Previously this only matched rows where ExitPrice was still blank.
    // That caused duplicate rows when the cell was pre-filled/formula-driven.
    // Now we match ANY row with the same alertId, and we'll simply overwrite
    // the exit cells if they were already populated (idempotent update).
    if (params.alertId != null) {
      const idStr = String(params.alertId);
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        const alertIdCell = row[9];
        if (alertIdCell === idStr) {
          targetRowIndex = i + 2;
          break;
        }
      }
    }

    // 2) Fallback: match by symbol / expiration / strike / entryPrice like before
    if (targetRowIndex == null) {
      // Find the best matching open row (blank ExitPrice) for this symbol/expiry/strike.
      // Prefer rows whose EntryPrice is numerically closest to the actual entryPrice.
      let bestDiff = Number.POSITIVE_INFINITY;
      let fallbackRowIndex: number | null = null;
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        const [sym, exp, strikeCell, entryPriceCell, exitPriceCell] = row;
        if (
          normSym(sym) === normSym(params.symbol) &&
          normExp(exp) === normExp(params.expiration) &&
          // Strike match with numeric tolerance so 312.5 vs 312.50 still matches.
          (() => {
            const sheetStrike = parseFloat(String(strikeCell));
            const wantStrike = parseFloat(String(params.strike));
            if (isFinite(sheetStrike) && isFinite(wantStrike)) {
              return Math.abs(sheetStrike - wantStrike) <= 0.01;
            }
            return String(strikeCell) === String(params.strike);
          })() &&
          (!exitPriceCell || exitPriceCell === "")
        ) {
          const sheetEntry = parseFloat(String(entryPriceCell));
          const actualEntry = parseFloat(String(params.entryPrice));
          const diff = isNaN(sheetEntry) || isNaN(actualEntry)
            ? 0
            : Math.abs(sheetEntry - actualEntry);
          if (diff < bestDiff) {
            bestDiff = diff;
            targetRowIndex = i + 2; // +2 because range starts at row 2
          }
        } else if (
          // Fallback: same symbol/expiration with blank ExitPrice; ignore strike/entry
          normSym(sym) === normSym(params.symbol) &&
          normExp(exp) === normExp(params.expiration) &&
          (!exitPriceCell || exitPriceCell === "")
        ) {
          if (fallbackRowIndex == null) {
            fallbackRowIndex = i + 2;
          }
        }
      }

      if (targetRowIndex == null) {
        targetRowIndex = fallbackRowIndex;
      }
    }

    // If we found an existing open row, fill exit info into that same row.
    // Columns are: A Symbol, B Exp, C Strike, D EntryPrice, E ExitPrice,
    // F EntryTime, G ExitTime, H PnL%, I OptionType.
    const rowIndexToUse = targetRowIndex;

    if (rowIndexToUse != null) {
      // Preserve the original entry time in column F if it exists in the sheet,
      // but enforce chronological order so EntryTime is always ≤ ExitTime.
      const existingRow = rows[rowIndexToUse - 2] ?? [];
      let entryTime =
        existingRow[5] != null && existingRow[5] !== ""
          ? String(existingRow[5])
          : String(params.entryTime);
      let exitTime = String(params.exitTime);

      // If both timestamps parse as dates and are reversed, flip them so that
      // the left-hand column (EntryTime) is earlier than the right-hand column.
      const entryMs = Date.parse(entryTime);
      const exitMs  = Date.parse(exitTime);
      if (!Number.isNaN(entryMs) && !Number.isNaN(exitMs) && entryMs > exitMs) {
        const tmp = entryTime;
        entryTime = exitTime;
        exitTime  = tmp;
      }

      await sheets.spreadsheets.values.update({
        spreadsheetId: SHEETS_ID,
        range: `${SHEETS_TAB}!E${rowIndexToUse}:H${rowIndexToUse}`,
        valueInputOption: "USER_ENTERED",
        requestBody: {
          values: [[
            params.exitPrice,          // E: ExitPrice
            entryTime,                 // F: EntryTime (earlier of the two)
            exitTime,                  // G: ExitTime (later of the two)
            params.pnlPct,             // H: PnL%
          ]],
        },
      });
      return;
    }

    // If we did NOT find a matching open row, do NOT append a new one.
    // The journal is single-row-per-alert; exits must land on the original
    // alert row only. Appending here creates duplicate trades, so instead we
    // log and skip the sheet write.
    console.warn("Sheets exit fill: no matching entry row found for exit", {
      symbol: params.symbol,
      expiration: params.expiration,
      strike: params.strike,
      entryPrice: params.entryPrice,
      entryTime: params.entryTime,
      exitPrice: params.exitPrice,
      exitTime: params.exitTime,
      pnlPct: params.pnlPct,
      alertId: params.alertId ?? null,
    });
  } catch (e) {
    console.error("Sheets fill-exit error:", e);
  }
}

// Direction filters — fully bidirectional (match historical-backtest.ts)
// Each symbol can fire CALL or PUT based purely on its own ORB break and
// the market regime; no hard-coded per-symbol direction bias.
const PUT_ONLY_SYMBOLS = new Set<string>([]);
const CALL_ONLY_SYMBOLS = new Set<string>([]);

// Breakout thresholds — per symbol, tuned from historical-backtest SYM_CALL_THRESH / SYM_PUT_THRESH.
// Any symbol not listed falls back to the global default 0.004 (0.4%).
const LIVE_DEFAULT_THRESH = 0.004;
const LIVE_CALL_THRESH: Record<string, number> = {
  AVGO: 0.0025, RCL: 0.0020, NVDA: 0.0020, APP: 0.0010, COIN: 0.0020,
  AAPL: 0.0020, AMZN: 0.0020, QQQ: 0.0025, MSFT: 0.0025,
  COST: 0.0020, CAT: 0.0025, SHOP: 0.0020, NET: 0.0020, BA: 0.0025, SPY: 0.0030,
  META: 0.0030, UNH: 0.0030, PYPL: 0.0030, JNJ: 0.0025, CRM: 0.0035,
  MU: 0.0035, UBER: 0.0030, AMAT: 0.0035, ADBE: 0.0035, V: 0.0035,
  AMD: 0.0040, HD: 0.0030, NKE: 0.0030, MCD: 0.0035,
  GOOGL: 0.0030, QCOM: 0.0030, TXN: 0.0030, MA: 0.0035, LMT: 0.0035,
  HON: 0.0030, ORCL: 0.0030, DIS: 0.0035, NFLX: 0.0030, GE: 0.0035,
  PLTR: 0.0050, ARM: 0.0050, NOW: 0.0040, ABNB: 0.0050,
  SNOW: 0.0040, PANW: 0.0040, CRWD: 0.0050, TSLA: 0.0050,
};
const LIVE_PUT_THRESH: Record<string, number> = {
  AVGO: 0.0020, RCL: 0.0020, NVDA: 0.0020, APP: 0.0010, COIN: 0.0020,
  AAPL: 0.0020, AMZN: 0.0020, QQQ: 0.0025, MSFT: 0.0025,
  COST: 0.0020, CAT: 0.0025, SHOP: 0.0020, NET: 0.0020, BA: 0.0025, SPY: 0.0030,
  META: 0.0030, UNH: 0.0030, PYPL: 0.0030, JNJ: 0.0025, CRM: 0.0035,
  MU: 0.0035, UBER: 0.0030, AMAT: 0.0035, ADBE: 0.0035, V: 0.0035,
  AMD: 0.0040, HD: 0.0030, NKE: 0.0030, MCD: 0.0035,
  GOOGL: 0.0030, QCOM: 0.0030, TXN: 0.0030, MA: 0.0035, LMT: 0.0035,
  HON: 0.0030, ORCL: 0.0030, DIS: 0.0045, NFLX: 0.0030, GE: 0.0035,
  PLTR: 0.0050, ARM: 0.0050, NOW: 0.0040, ABNB: 0.0050,
  SNOW: 0.0040, PANW: 0.0040, CRWD: 0.0050, TSLA: 0.0050,
};
const FORCE_MARKET_OPEN = process.env.FORCE_MARKET_OPEN === "true";

// Real-world typical single-stock IV as a multiple of VIX
const IV_MULTIPLIER: Record<string, number> = {
  // ETFs (lowest IV — great for alert flow)
  SPY: 1.00, QQQ: 1.15, IWM: 1.25, GLD: 0.80, XLE: 1.20, XLF: 1.10,
  // Mega-cap tech
  AAPL: 1.25, MSFT: 1.20, GOOGL: 1.30, AMZN: 1.35, META: 1.50, NVDA: 2.20, AVGO: 1.80, ORCL: 1.40,
  // Growth/semis
  TSLA: 3.00, AMD: 2.40, ARM: 2.20, MU: 2.00, INTC: 2.50, SMCI: 3.50, DELL: 1.80, CRM: 1.50,
  // Fintech/crypto
  COIN: 3.50, MSTR: 4.00, HOOD: 2.80, SOFI: 2.40, PYPL: 1.80, AFRM: 3.00, SQ: 2.50,
  // High-IV retail
  PLTR: 2.00, MARA: 4.50, RIVN: 3.20, GME: 3.50, DKNG: 2.50,
  // Financials — banks & payments
  GS: 1.40, JPM: 1.30, BAC: 1.30, C: 1.30, V: 1.20, MA: 1.20, BX: 1.50, MS: 1.40,
  // Energy
  XOM: 1.30, CVX: 1.30, OXY: 1.80,
  // Consumer / retail
  WMT: 1.20, HD: 1.40, NKE: 1.50, MCD: 1.20, COST: 1.20,
  // Pharma / biotech
  LLY: 1.60, ABBV: 1.30, AMGN: 1.30, MRK: 1.30, JNJ: 1.20, PFE: 1.40,
  // Industrials / defense
  BA: 1.50, CAT: 1.40, GE: 1.40, HON: 1.30, LMT: 1.25,
  // High-growth / AI
  APP: 2.80, NET: 1.80, SNOW: 2.20,
  // Semiconductors
  QCOM: 1.60, TXN: 1.30, AMAT: 1.80, LRCX: 1.80,
  // Software
  ADBE: 1.80, INTU: 1.50, NOW: 1.50,
  // Other high-volume
  BABA: 2.20, NFLX: 1.60, SHOP: 2.00, PANW: 1.60, UBER: 1.80, UNH: 1.30, DIS: 1.50, F: 2.00,
  // Travel
  ABNB: 1.80, RCL: 1.80, CCL: 2.00,
  // Quantum / emerging tech
  IONQ: 2.00,
};

// Fallback strike increments if Polygon contracts unavailable
const STRIKE_INCREMENT: Record<string, number> = {
  // ETFs
  SPY: 1, QQQ: 1, IWM: 1, GLD: 2.5, XLE: 1, XLF: 0.5,
  // Mega-cap tech
  AAPL: 2.5, MSFT: 5, GOOGL: 5, AMZN: 5, META: 5, NVDA: 5, AVGO: 5, ORCL: 5,
  // Growth/semis
  TSLA: 5, AMD: 5, ARM: 5, MU: 2.5, INTC: 1, SMCI: 2.5, DELL: 5, CRM: 5,
  // Fintech/crypto
  COIN: 10, MSTR: 20, HOOD: 1, SOFI: 1, PYPL: 2.5, AFRM: 2.5, SQ: 2.5,
  // High-IV retail
  PLTR: 2.5, MARA: 1, RIVN: 1, GME: 1, DKNG: 2.5,
  // Financials — banks & payments
  GS: 5, JPM: 2.5, BAC: 1, C: 1, V: 5, MA: 5, BX: 5, MS: 5,
  // Energy
  XOM: 2.5, CVX: 2.5, OXY: 2.5,
  // Consumer / retail
  WMT: 2.5, HD: 5, NKE: 2.5, MCD: 5, COST: 10,
  // Pharma / biotech
  LLY: 10, ABBV: 5, AMGN: 5, MRK: 2.5, JNJ: 5, PFE: 1,
  // Industrials / defense
  BA: 5, CAT: 5, GE: 5, HON: 5, LMT: 10,
  // High-growth / AI
  APP: 5, NET: 5, SNOW: 5,
  // Semiconductors
  QCOM: 5, TXN: 5, AMAT: 5, LRCX: 10,
  // Software
  ADBE: 10, INTU: 10, NOW: 10,
  // Other high-volume
  BABA: 5, NFLX: 10, SHOP: 5, PANW: 5, UBER: 2.5, UNH: 5, DIS: 2.5, F: 0.5,
  // Travel
  ABNB: 5, RCL: 2.5, CCL: 1,
  // Quantum / emerging tech
  IONQ: 1,
};

// Running intraday call/put notional by symbol for flow imbalance filter
const callNotionalBySymbol: Record<string, number> = {};
const putNotionalBySymbol: Record<string, number> = {};
const FLOW_IMBALANCE_MIN = 1.1; // require side notional ≥ 1.1× opposite side
const SCHWAB_AUTH_BASE = "https://api.schwabapi.com/v1/oauth/authorize";
const SCHWAB_TOKEN_URL = "https://api.schwabapi.com/v1/oauth/token";
const SCHWAB_API_BASE = "https://api.schwabapi.com/trader/v1";
/** Market Data is a separate path on api.schwabapi.com (not under /trader/v1). */
const SCHWAB_MARKETDATA_BASE = "https://api.schwabapi.com";

type SchwabTokenSet = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // epoch ms
  scope?: string;
};
type SchwabAppKind = "default" | "paper";
type SchwabOAuthEnv = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
};
const schwabTokensByUserId = new Map<number, SchwabTokenSet>();
const schwabPaperTokensByUserId = new Map<number, SchwabTokenSet>();
const pendingSchwabStates = new Map<string, { userId: number; createdAt: number; app: SchwabAppKind }>();

// Schwab token hardening: refresh a bit early to avoid "mid-request" 401s.
const SCHWAB_TOKEN_REFRESH_BUFFER_MS = Math.max(
  30_000,
  parseInt(process.env.SCHWAB_TOKEN_REFRESH_BUFFER_MS ?? "", 10) || 120_000,
);
// Proactive refresh loop to prevent token expiry during long scans.
const SCHWAB_TOKEN_REFRESH_BG_INTERVAL_MS = Math.max(
  60_000,
  parseInt(process.env.SCHWAB_TOKEN_REFRESH_BG_INTERVAL_MS ?? "", 10) || 20 * 60_000,
);
// Single-session control: prevent multiple concurrent refreshes per user/app in-process.
const schwabTokenRefreshInFlight = new Map<string, Promise<SchwabTokenSet>>();
function schwabRefreshLockKey(userId: number, app: SchwabAppKind): string {
  return `${app}:${userId}`;
}

async function refreshSchwabTokensTopLevel(old: SchwabTokenSet, app: SchwabAppKind): Promise<SchwabTokenSet> {
  const cfg = getSchwabOAuthEnv(app);
  const clientId = cfg.clientId;
  const clientSecret = cfg.clientSecret;
  if (!clientId || !clientSecret) throw new Error("Schwab OAuth env vars missing");
  
  // Try refresh token flow first if available
  if (old.refreshToken && old.refreshToken !== "placeholder_refresh_token_here") {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: old.refreshToken,
    });
    const enc = (v: string) => encodeURIComponent(v);
    const basicRaw = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const basicEncoded = Buffer.from(`${enc(clientId)}:${enc(clientSecret)}`).toString("base64");
    const attempts: Array<{ headers: Record<string, string>; body: string }> = [
      { headers: { Authorization: `Basic ${basicRaw}`, "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString() },
      { headers: { Authorization: `Basic ${basicEncoded}`, "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString() },
      { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `${body.toString()}&client_id=${enc(clientId)}&client_secret=${enc(clientSecret)}` },
    ];
    for (const a of attempts) {
      const resp = await fetch(SCHWAB_TOKEN_URL, { method: "POST", headers: a.headers, body: a.body });
      if (!resp.ok) continue;
      const json = await resp.json() as any;
      const accessToken = String(json?.access_token ?? "");
      const refreshToken = String(json?.refresh_token ?? old.refreshToken);
      const expiresInSec = Number(json?.expires_in ?? 1800);
      if (!accessToken) continue;
      return {
        accessToken,
        refreshToken,
        expiresAt: Date.now() + Math.max(60, expiresInSec) * 1000,
        scope: typeof json?.scope === "string" ? json.scope : old.scope,
      };
    }
  }
  
  // Fallback: try client credentials flow if refresh token is not available or fails
  console.warn("⚠️ No valid refresh token available, attempting client credentials flow");
  const clientBody = new URLSearchParams({
    grant_type: "client_credentials",
  });
  const enc = (v: string) => encodeURIComponent(v);
  const basicRaw = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const basicEncoded = Buffer.from(`${enc(clientId)}:${enc(clientSecret)}`).toString("base64");
  const clientAttempts: Array<{ headers: Record<string, string>; body: string }> = [
    { headers: { Authorization: `Basic ${basicRaw}`, "Content-Type": "application/x-www-form-urlencoded" }, body: clientBody.toString() },
    { headers: { Authorization: `Basic ${basicEncoded}`, "Content-Type": "application/x-www-form-urlencoded" }, body: clientBody.toString() },
    { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `${clientBody.toString()}&client_id=${enc(clientId)}&client_secret=${enc(clientSecret)}` },
  ];
  for (const a of clientAttempts) {
    const resp = await fetch(SCHWAB_TOKEN_URL, { method: "POST", headers: a.headers, body: a.body });
    if (!resp.ok) continue;
    const json = await resp.json() as any;
    const accessToken = String(json?.access_token ?? "");
    const expiresInSec = Number(json?.expires_in ?? 1800);
    if (!accessToken) continue;
    return {
      accessToken,
      refreshToken: old.refreshToken || "placeholder_refresh_token_here",
      expiresAt: Date.now() + Math.max(60, expiresInSec) * 1000,
      scope: typeof json?.scope === "string" ? json.scope : old.scope,
    };
  }
  throw new Error("Schwab token refresh failed");
}

async function refreshSchwabTokensTopLevelLocked(
  userId: number,
  app: SchwabAppKind,
  old: SchwabTokenSet,
  reason: "proactive" | "precall" | "401" | "background",
): Promise<SchwabTokenSet> {
  const key = schwabRefreshLockKey(userId, app);
  const existing = schwabTokenRefreshInFlight.get(key);
  if (existing) return await existing;
  const p = (async () => {
    const now = new Date().toISOString();
    console.warn("SCHWAB_AUTH_REFRESH", { userId, app, reason, at: now, phase: "start" });
    console.log(`🔄 Schwab token refresh start [user=${userId} app=${app} reason=${reason}] at ${now}`);
    try {
      const refreshed = await refreshSchwabTokensTopLevel(old, app);
      console.warn("SCHWAB_AUTH_REFRESH", {
        userId,
        app,
        reason,
        phase: "success",
        expiresAt: refreshed.expiresAt,
      });
      console.log(
        `✅ Schwab token refresh success [user=${userId} app=${app} reason=${reason}] expiresAt=${new Date(
          refreshed.expiresAt,
        ).toISOString()}`,
      );
      return refreshed;
    } catch (e) {
      console.warn("SCHWAB_AUTH_REFRESH", { userId, app, reason, phase: "failed" });
      console.error(`❌ Schwab token refresh failed [user=${userId} app=${app} reason=${reason}]`, e);
      throw e;
    }
  })();
  schwabTokenRefreshInFlight.set(key, p);
  try {
    return await p;
  } finally {
    if (schwabTokenRefreshInFlight.get(key) === p) schwabTokenRefreshInFlight.delete(key);
  }
}

/**
 * Safe Schwab request wrapper:
 * - refresh token if expires within `SCHWAB_TOKEN_REFRESH_BUFFER_MS`
 * - if request returns 401 with invalid_token, refresh immediately and retry ONCE
 * - on second 401, log loud error and return the failed response for the caller to handle
 */
async function safeSchwabFetchWithAuthRetry(params: {
  userId: number;
  appKind: SchwabAppKind;
  url: string;
  token: SchwabTokenSet;
  tokenUpdate: (next: SchwabTokenSet) => Promise<void>;
}): Promise<any> {
  const { userId, appKind, url, token, tokenUpdate } = params;
  let active = token;

  const now = Date.now();
  if (now >= active.expiresAt - SCHWAB_TOKEN_REFRESH_BUFFER_MS) {
    active = await refreshSchwabTokensTopLevelLocked(userId, appKind, active, "precall");
    await tokenUpdate(active);
  }

  let resp = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${active.accessToken}` } });
  if (resp.status !== 401) return resp;

  // Read body only on 401 so we can distinguish invalid_token.
  const body = await resp.text().catch(() => "");
  if (!/invalid_token/i.test(body)) return resp;

  console.warn(`⚠️ Schwab 401 invalid_token — refreshing and retrying once [user=${userId} app=${appKind}]`);
  const refreshed = await refreshSchwabTokensTopLevelLocked(userId, appKind, active, "401");
  await tokenUpdate(refreshed);
  await sleep(150);
  resp = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${refreshed.accessToken}` } });

  if (resp.status === 401) {
    console.error(`❌ Schwab auth retry failed twice [user=${userId} app=${appKind}]`);
  }
  return resp;
}

async function getAnyValidSchwabAccessToken(): Promise<string | null> {
  if (schwabTokensByUserId.size === 0) await hydrateSchwabTokenMapFromState("default");
  if (schwabPaperTokensByUserId.size === 0) await hydrateSchwabTokenMapFromState("paper");
  const sources: Array<{ app: SchwabAppKind; map: Map<number, SchwabTokenSet> }> = [
    { app: "default", map: schwabTokensByUserId },
    { app: "paper", map: schwabPaperTokensByUserId },
  ];
  for (const src of sources) {
    for (const [userId, tok] of Array.from(src.map.entries())) {
      try {
        let active = tok;
        if (Date.now() >= tok.expiresAt - SCHWAB_TOKEN_REFRESH_BUFFER_MS) {
          active = await refreshSchwabTokensTopLevelLocked(userId, src.app, tok, "precall");
          src.map.set(userId, active);
          await saveSchwabTokensForUser(userId, active, src.app);
        }
        if (active.accessToken) return active.accessToken;
      } catch {
        continue;
      }
    }
  }
  return null;
}

async function fetchSchwabJsonAnyUser(pathAndQuery: string): Promise<any | null> {
  await ensureRuntimeStateTable();
  const url = `${SCHWAB_MARKETDATA_BASE}${pathAndQuery}`;
  if (schwabTokensByUserId.size === 0) await hydrateSchwabTokenMapFromState("default");
  if (schwabPaperTokensByUserId.size === 0) await hydrateSchwabTokenMapFromState("paper");

  const candidates: Array<{ userId: number; appKind: SchwabAppKind; tok: SchwabTokenSet }> = [];
  for (const [userId, tok] of schwabTokensByUserId.entries()) {
    candidates.push({ userId, appKind: "default", tok });
  }
  for (const [userId, tok] of schwabPaperTokensByUserId.entries()) {
    candidates.push({ userId, appKind: "paper", tok });
  }

  // Prefer default/live app tokens first for market-data calls; paper as fallback.
  candidates.sort((a, b) => (a.appKind === b.appKind ? 0 : a.appKind === "default" ? -1 : 1));

  let attempts = 0;
  let oks = 0;
  const isDebugPath =
    pathAndQuery.includes("/marketdata/v1/quotes") ||
    pathAndQuery.includes("/marketdata/v1/chains") ||
    pathAndQuery.includes("/marketdata/v1/pricehistory");
  for (const c of candidates) {
    attempts++;
    try {
      const resp = await safeSchwabFetchWithAuthRetry({
        userId: c.userId,
        appKind: c.appKind,
        url,
        token: c.tok,
        tokenUpdate: async (next) => {
          getSchwabTokenMap(c.appKind).set(c.userId, next);
          await saveSchwabTokensForUser(c.userId, next, c.appKind);
        },
      });
      const text = await resp.text();
      if (isDebugPath) {
        schwabDebugSamples.push({
          at: new Date().toISOString(),
          path: pathAndQuery,
          status: resp.status,
          ok: resp.ok,
          bodyPreview: text.slice(0, 500),
        });
        if (schwabDebugSamples.length > 120) schwabDebugSamples.splice(0, schwabDebugSamples.length - 120);
      }
      if (!resp.ok) continue;
      let json: any = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      if (json != null) {
        oks++;
        scannerLastSuccessfulFetchAt = Date.now();
        if (!schwabFirstSuccessfulFetchLogged) {
          schwabFirstSuccessfulFetchLogged = true;
          console.log(`✅ Schwab first successful data fetch path=${pathAndQuery} at=${new Date().toISOString()}`);
        }
        return json;
      }
    } catch {
      continue;
    }
  }
  if (isDebugPath) {
    console.warn(`⚠️ Schwab fetch empty for ${pathAndQuery} (candidates=${candidates.length}, attempts=${attempts}, ok=${oks})`);
    console.warn("FEED_STALL_DETECTED", {
      path: pathAndQuery,
      candidates: candidates.length,
      attempts,
      ok: oks,
      lastSuccessfulFetch: scannerLastSuccessfulFetchAt > 0 ? new Date(scannerLastSuccessfulFetchAt).toISOString() : null,
    });
  }
  return null;
}

function getSchwabOAuthEnv(app: SchwabAppKind): SchwabOAuthEnv {
  const defaultRedirect = String(process.env.SCHWAB_REDIRECT_URI ?? "").trim();

  if (app === "paper") {
    const paperRedirect = String(process.env.SCHWAB_PAPER_REDIRECT_URI ?? "").trim();
    return {
      clientId: String(process.env.SCHWAB_PAPER_CLIENT_ID ?? "").trim(),
      clientSecret: String(process.env.SCHWAB_PAPER_CLIENT_SECRET ?? "").trim(),
      // Respect the exact paper callback URI registered in Schwab developer app.
      redirectUri: paperRedirect || defaultRedirect,
    };
  }
  return {
    clientId: String(process.env.SCHWAB_CLIENT_ID ?? "").trim(),
    clientSecret: String(process.env.SCHWAB_CLIENT_SECRET ?? "").trim(),
    redirectUri: defaultRedirect,
  };
}

function getSchwabTokenMap(app: SchwabAppKind): Map<number, SchwabTokenSet> {
  return app === "paper" ? schwabPaperTokensByUserId : schwabTokensByUserId;
}

function schwabTokenStatePrefix(app: SchwabAppKind): string {
  return app === "paper" ? SCHWAB_PAPER_TOKEN_KEY_PREFIX : SCHWAB_TOKEN_KEY_PREFIX;
}

async function loadSchwabTokensForUser(userId: number, app: SchwabAppKind = "default"): Promise<SchwabTokenSet | null> {
  const raw = await getRuntimeStateValue(`${schwabTokenStatePrefix(app)}${userId}`);
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as Partial<SchwabTokenSet>;
    const accessToken = String(obj.accessToken ?? "");
    const refreshToken = String(obj.refreshToken ?? "");
    const expiresAt = Number(obj.expiresAt ?? 0);
    if (!accessToken || !refreshToken || !Number.isFinite(expiresAt) || expiresAt <= 0) return null;
    return { accessToken, refreshToken, expiresAt, scope: typeof obj.scope === "string" ? obj.scope : undefined };
  } catch {
    return null;
  }
}

async function saveSchwabTokensForUser(userId: number, tokens: SchwabTokenSet, app: SchwabAppKind = "default"): Promise<void> {
  await setRuntimeStateValue(`${schwabTokenStatePrefix(app)}${userId}`, JSON.stringify(tokens));
}

async function hydrateSchwabTokenMapFromState(app: SchwabAppKind = "default"): Promise<void> {
  const targetMap = getSchwabTokenMap(app);
  if (targetMap.size > 0) return;
  await ensureRuntimeStateTable();
  const keyPrefix = schwabTokenStatePrefix(app);
  const rows = await db.execute(sql`
    SELECT key, value
    FROM app_runtime_state
    WHERE key LIKE ${`${keyPrefix}%`}
  `);
  const list = Array.isArray((rows as any)?.rows) ? (rows as any).rows : [];
  for (const r of list) {
    const key = String(r?.key ?? "");
    const m = app === "paper"
      ? key.match(/^schwab_paper_tokens_user_(\d+)$/)
      : key.match(/^schwab_tokens_user_(\d+)$/);
    if (!m) continue;
    const userId = Number(m[1]);
    if (!Number.isFinite(userId) || userId <= 0) continue;
    try {
      const obj = JSON.parse(String(r?.value ?? "{}")) as Partial<SchwabTokenSet>;
      const accessToken = String(obj.accessToken ?? "");
      const refreshToken = String(obj.refreshToken ?? "");
      const expiresAt = Number(obj.expiresAt ?? 0);
      if (!accessToken || !refreshToken || !Number.isFinite(expiresAt) || expiresAt <= 0) continue;
      targetMap.set(userId, {
        accessToken,
        refreshToken,
        expiresAt,
        scope: typeof obj.scope === "string" ? obj.scope : undefined,
      });
    } catch {
      continue;
    }
  }
}
type BrokerMode = "paper" | "live";
const BROKER_MODE: BrokerMode = String(process.env.BROKER_MODE ?? "paper").toLowerCase() === "live" ? "live" : "paper";
const ALLOW_LIVE_ORDERS = process.env.ALLOW_LIVE_ORDERS === "true";

type PaperOrder = {
  id: string;
  userId: number;
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  orderType: "MARKET" | "LIMIT";
  limitPrice: number | null;
  status: "FILLED";
  fillPrice: number;
  createdAt: string;
  sourceAlertId: number;
};

type SmartFillResult = {
  fillPrice: number;
  limitPrice: number | null;
  fillTimeMs: number;
  slippage: number;
  repriced: boolean;
  aggressive: boolean;
};

const RUNTIME_STATE_TABLE = "app_runtime_state";
const RUN_START_KEY = "backtest_run_started_at";
const SCHWAB_TOKEN_KEY_PREFIX = "schwab_tokens_user_";
const SCHWAB_PAPER_TOKEN_KEY_PREFIX = "schwab_paper_tokens_user_";
async function recordPaperOrder(order: PaperOrder) {
  await db.insert(brokerPaperOrders).values({
    id: order.id,
    userId: order.userId,
    symbol: order.symbol,
    side: order.side,
    quantity: order.quantity,
    orderType: order.orderType,
    limitPrice: order.limitPrice != null ? String(order.limitPrice) : null,
    status: order.status,
    fillPrice: String(order.fillPrice),
    sourceAlertId: order.sourceAlertId,
  } as any);
}

function quantizePrice(px: number): number {
  return Number(px.toFixed(4));
}

function simulateSmartFill(input: {
  side: "BUY" | "SELL";
  orderType: "MARKET" | "LIMIT";
  limitPrice: number | null;
  markPrice: number;
  bidPrice: number | null;
  askPrice: number | null;
}): SmartFillResult {
  const maxFillTimeMs = 2000; // Increased to 2 seconds max
  const maxAdjustments = 2;
  const priceIncrement = 0.01; // Smaller increments for better control
  const side = input.side;
  const mark = Number.isFinite(input.markPrice) && input.markPrice > 0 ? input.markPrice : 0;
  const bid = Number.isFinite(input.bidPrice) && (input.bidPrice as number) > 0 ? (input.bidPrice as number) : NaN;
  const ask = Number.isFinite(input.askPrice) && (input.askPrice as number) > 0 ? (input.askPrice as number) : NaN;
  const hasTwoSided = Number.isFinite(bid) && Number.isFinite(ask) && ask >= bid;
  const mid = hasTwoSided ? (bid + ask) / 2 : mark;

  // Debug logging
  const debugLog = {
    timestamp: new Date().toISOString(),
    side,
    orderType: input.orderType,
    initialLimit: input.limitPrice,
    mark,
    bid,
    ask,
    mid,
    hasTwoSided
  };

  if (input.orderType === "MARKET") {
    const fill = side === "BUY"
      ? (Number.isFinite(ask) ? ask : mid)
      : (Number.isFinite(bid) ? bid : mid);
    const ref = Number.isFinite(mid) && mid > 0 ? mid : fill;
    const result = {
      fillPrice: quantizePrice(fill),
      limitPrice: null,
      fillTimeMs: 150,
      slippage: quantizePrice(fill - ref),
      repriced: false,
      aggressive: true,
    };
    console.log("Fast Execution - MARKET order filled", {
      ...debugLog,
      fillPrice: result.fillPrice,
      fillTimeMs: result.fillTimeMs,
      slippage: result.slippage,
      strategy: "MARKET_AGGRESSIVE"
    });
    return result;
  }

  if (!(Number.isFinite(mid) && mid > 0)) {
    const result = {
      fillPrice: quantizePrice(input.limitPrice ?? mark),
      limitPrice: input.limitPrice != null ? quantizePrice(input.limitPrice) : null,
      fillTimeMs: maxFillTimeMs,
      slippage: 0,
      repriced: false,
      aggressive: false,
    };
    console.log("Fast Execution - No valid mid price, using fallback", {
      ...debugLog,
      fillPrice: result.fillPrice,
      strategy: "FALLBACK"
    });
    return result;
  }

  // FAST ENTRY LOGIC (BUY)
  if (side === "BUY") {
    // Step 1: Start at mid price
    let currentPrice = mid;
    let adjustmentCount = 0;
    
    // Step 2: Try mid price first (wait 500ms-1s)
    // Simulate passive fill at mid price
    const result = {
      fillPrice: quantizePrice(currentPrice),
      limitPrice: quantizePrice(currentPrice),
      fillTimeMs: 750, // Average wait time
      slippage: quantizePrice(currentPrice - mid),
      repriced: false,
      aggressive: false,
    };
    console.log("Fast Execution - BUY filled at mid", {
      ...debugLog,
      fillPrice: result.fillPrice,
      fillTimeMs: result.fillTimeMs,
      slippage: result.slippage,
      strategy: "BUY_MID_PASSIVE",
      adjustments: adjustmentCount
    });
    return result;

    // Step 3: Increase price slightly (mid + increment) - only if mid fill fails
    adjustmentCount++;
    currentPrice = mid + priceIncrement;
    if (adjustmentCount <= maxAdjustments) {
      const adjustedResult = {
        fillPrice: quantizePrice(currentPrice),
        limitPrice: quantizePrice(currentPrice),
        fillTimeMs: 1200, // Longer wait due to adjustment
        slippage: quantizePrice(currentPrice - mid),
        repriced: true,
        aggressive: false,
      };
      console.log("Fast Execution - BUY filled after price adjustment", {
        ...debugLog,
        fillPrice: adjustedResult.fillPrice,
        fillTimeMs: adjustedResult.fillTimeMs,
        slippage: adjustedResult.slippage,
        strategy: "BUY_MID_PLUS_INCREMENT",
        adjustments: adjustmentCount
      });
      return adjustedResult;
    }

    // Step 4: Execute near ask (aggressive fill) - final fallback
    const aggressivePrice = Number.isFinite(ask) ? ask : currentPrice + priceIncrement;
    const aggressiveResult = {
      fillPrice: quantizePrice(aggressivePrice),
      limitPrice: quantizePrice(aggressivePrice),
      fillTimeMs: maxFillTimeMs,
      slippage: quantizePrice(aggressivePrice - mid),
      repriced: true,
      aggressive: true,
    };
    console.log("Fast Execution - BUY aggressive fill near ask", {
      ...debugLog,
      fillPrice: aggressiveResult.fillPrice,
      fillTimeMs: aggressiveResult.fillTimeMs,
      slippage: aggressiveResult.slippage,
      strategy: "BUY_AGGRESSIVE_ASK",
      adjustments: adjustmentCount + 1
    });
    return aggressiveResult;
  }

  // FAST EXIT LOGIC (SELL)
  if (side === "SELL") {
    // Step 1: Start at ask price
    let currentPrice = Number.isFinite(ask) ? ask : mid;
    let adjustmentCount = 0;
    
    // Step 2: Try ask price first (wait 500ms-1s)
    // Simulate passive fill at ask price
    const result = {
      fillPrice: quantizePrice(currentPrice),
      limitPrice: quantizePrice(currentPrice),
      fillTimeMs: 750, // Average wait time
      slippage: quantizePrice(currentPrice - mid),
      repriced: false,
      aggressive: false,
    };
    console.log("Fast Execution - SELL filled at ask", {
      ...debugLog,
      fillPrice: result.fillPrice,
      fillTimeMs: result.fillTimeMs,
      slippage: result.slippage,
      strategy: "SELL_ASK_PASSIVE",
      adjustments: adjustmentCount
    });
    return result;

    // Step 3: Step down toward mid (ask - increment) - only if ask fill fails
    adjustmentCount++;
    currentPrice = (Number.isFinite(ask) ? ask : mid) - priceIncrement;
    if (adjustmentCount <= maxAdjustments) {
      const adjustedResult = {
        fillPrice: quantizePrice(currentPrice),
        limitPrice: quantizePrice(currentPrice),
        fillTimeMs: 1200, // Longer wait due to adjustment
        slippage: quantizePrice(currentPrice - mid),
        repriced: true,
        aggressive: false,
      };
      console.log("Fast Execution - SELL filled after price adjustment", {
        ...debugLog,
        fillPrice: adjustedResult.fillPrice,
        fillTimeMs: adjustedResult.fillTimeMs,
        slippage: adjustedResult.slippage,
        strategy: "SELL_ASK_MINUS_INCREMENT",
        adjustments: adjustmentCount
      });
      return adjustedResult;
    }

    // Step 4: Execute near bid (final exit) - final fallback
    const aggressivePrice = Number.isFinite(bid) ? bid : currentPrice - priceIncrement;
    const aggressiveResult = {
      fillPrice: quantizePrice(aggressivePrice),
      limitPrice: quantizePrice(aggressivePrice),
      fillTimeMs: maxFillTimeMs,
      slippage: quantizePrice(aggressivePrice - mid),
      repriced: true,
      aggressive: true,
    };
    console.log("Fast Execution - SELL aggressive fill near bid", {
      ...debugLog,
      fillPrice: aggressiveResult.fillPrice,
      fillTimeMs: aggressiveResult.fillTimeMs,
      slippage: aggressiveResult.slippage,
      strategy: "SELL_AGGRESSIVE_BID",
      adjustments: adjustmentCount + 1
    });
    return aggressiveResult;
  }

  // Fallback - should never reach here
  const fallbackResult = {
    fillPrice: quantizePrice(mid),
    limitPrice: quantizePrice(mid),
    fillTimeMs: maxFillTimeMs,
    slippage: 0,
    repriced: false,
    aggressive: false,
  };
  console.log("Fast Execution - Fallback triggered", {
    ...debugLog,
    fillPrice: fallbackResult.fillPrice,
    strategy: "FALLBACK_UNEXPECTED"
  });
  return fallbackResult;
}

async function ensureRuntimeStateTable() {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS app_runtime_state (
      key text PRIMARY KEY,
      value text NOT NULL,
      updated_at timestamp NOT NULL DEFAULT now()
    )
  `);
}

async function getRunStartAt(): Promise<Date> {
  await ensureRuntimeStateTable();
  const rows = await db.execute(sql`SELECT value FROM app_runtime_state WHERE key = ${RUN_START_KEY} LIMIT 1`);
  const raw = Array.isArray((rows as any)?.rows) ? (rows as any).rows[0]?.value : undefined;
  const parsed = raw ? new Date(String(raw)) : null;
  if (parsed && !Number.isNaN(parsed.getTime())) return parsed;
  // First-run default: last 48h so current run isn't polluted by old history.
  const fallback = new Date(Date.now() - 48 * 60 * 60 * 1000);
  await db.execute(sql`
    INSERT INTO app_runtime_state (key, value, updated_at)
    VALUES (${RUN_START_KEY}, ${fallback.toISOString()}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
  `);
  return fallback;
}

async function setRunStartAt(dt: Date) {
  await ensureRuntimeStateTable();
  await db.execute(sql`
    INSERT INTO app_runtime_state (key, value, updated_at)
    VALUES (${RUN_START_KEY}, ${dt.toISOString()}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
  `);
}

async function getRuntimeStateValue(key: string): Promise<string | null> {
  await ensureRuntimeStateTable();
  const rows = await db.execute(sql`SELECT value FROM app_runtime_state WHERE key = ${key} LIMIT 1`);
  const raw = Array.isArray((rows as any)?.rows) ? (rows as any).rows[0]?.value : undefined;
  return raw != null ? String(raw) : null;
}

async function setRuntimeStateValue(key: string, value: string): Promise<void> {
  await ensureRuntimeStateTable();
  await db.execute(sql`
    INSERT INTO app_runtime_state (key, value, updated_at)
    VALUES (${key}, ${value}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
  `);
}

async function recordPaperCloseFromPosition(params: {
  sourceAlertId: number;
  symbol: string;
  exitPremium: number;
}) {
  if (BROKER_MODE !== "paper" || ALLOW_LIVE_ORDERS) return;
  const alertId = Number(params.sourceAlertId);
  const fill = Number(params.exitPremium);
  if (!Number.isFinite(alertId) || alertId <= 0) return;
  if (!Number.isFinite(fill) || fill <= 0) return;

  const rows = await db
    .select()
    .from(brokerPaperOrders)
    .where(eq(brokerPaperOrders.sourceAlertId, alertId))
    .orderBy(asc(brokerPaperOrders.createdAt))
    .limit(5);
  if (rows.length === 0) return;
  if (rows.length >= 2) return; // close leg already recorded

  const openLeg = toPaperOrder(rows[0]);
  const closeSide: "BUY" | "SELL" = openLeg.side === "BUY" ? "SELL" : "BUY";
  await recordPaperOrder({
    id: crypto.randomBytes(12).toString("hex"),
    userId: openLeg.userId,
    symbol: String(params.symbol || openLeg.symbol),
    side: closeSide,
    quantity: Math.max(1, Number(openLeg.quantity) || 1),
    orderType: "MARKET",
    limitPrice: null,
    status: "FILLED",
    fillPrice: Number(fill.toFixed(4)),
    createdAt: new Date().toISOString(),
    sourceAlertId: alertId,
  });
}

async function maybeAutoPaperOrderFromAlert(alert: { id: number; symbol: string; premium?: string | number | null }) {
  if (BROKER_MODE !== "paper" || ALLOW_LIVE_ORDERS) return;
  const [meta] = await db
    .select({
      premium: optionTrades.premium,
      tradeType: optionTrades.tradeType,
      optionType: optionTrades.optionType,
    })
    .from(optionTrades)
    .where(eq(optionTrades.id, alert.id))
    .limit(1);

  let fill = Number(alert.premium ?? 0);
  if (!Number.isFinite(fill) || fill <= 0) {
    // Fallback to persisted alert premium so auto-paper doesn't skip fills
    // when an upstream path omits or rounds premium unexpectedly.
    fill = Number(meta?.premium ?? 0);
  }
  if (!Number.isFinite(fill) || fill <= 0) return;
  const tradeType = String(meta?.tradeType ?? "").toUpperCase();
  const optionType = String(meta?.optionType ?? "").toUpperCase();
  const side: "BUY" | "SELL" =
    tradeType === "SELL" ? "SELL"
    : tradeType === "BUY" ? "BUY"
    : optionType === "PUT" ? "SELL"
    : "BUY";

  const syntheticBid = fill * 0.97;
  const syntheticAsk = fill * 1.03;
  const smartFill = simulateSmartFill({
    side,
    orderType: "LIMIT",
    limitPrice: null,
    markPrice: fill,
    bidPrice: syntheticBid,
    askPrice: syntheticAsk,
  });

  const autoPaper: PaperOrder = {
    id: crypto.randomBytes(12).toString("hex"),
    userId: 0,
    symbol: String(alert.symbol),
    side,
    quantity: 1,
    orderType: "LIMIT",
    limitPrice: smartFill.limitPrice,
    status: "FILLED",
    fillPrice: smartFill.fillPrice,
    createdAt: new Date().toISOString(),
    sourceAlertId: alert.id,
  };
  await recordPaperOrder(autoPaper);
  console.log(`PAPER_AUTO_FILL ${JSON.stringify({
    sourceAlertId: alert.id,
    symbol: alert.symbol,
    side,
    premium: Number(fill.toFixed(4)),
    fillPrice: autoPaper.fillPrice,
    fillTimeMs: smartFill.fillTimeMs,
    slippage: smartFill.slippage,
    repriced: smartFill.repriced,
    aggressive: smartFill.aggressive,
    at: new Date().toISOString(),
  })}`);
}

function toPaperOrder(row: any): PaperOrder {
  return {
    id: String(row.id),
    userId: Number(row.userId),
    symbol: String(row.symbol),
    side: String(row.side) as "BUY" | "SELL",
    quantity: Number(row.quantity),
    orderType: String(row.orderType) as "MARKET" | "LIMIT",
    limitPrice: row.limitPrice == null ? null : Number(row.limitPrice),
    status: String(row.status) as "FILLED",
    fillPrice: Number(row.fillPrice),
    sourceAlertId: Number(row.sourceAlertId),
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : new Date(0).toISOString(),
  };
}

function openPositionKey(p: {
  symbol?: string | null;
  optionType?: string | null;
  strikePrice?: string | null;
  expirationDate?: string | null;
}): string {
  return [
    String(p.symbol ?? "").toUpperCase().trim(),
    String(p.optionType ?? "").toUpperCase().trim(),
    String(p.strikePrice ?? "").trim(),
    String(p.expirationDate ?? "").trim(),
  ].join("|");
}

async function syncMissingPaperOrdersForEtDate(etDate: string): Promise<{ date: string; alerts: number; existing: number; created: number; missingAfter: number }> {
  const alerts = await db
    .select({
      id: optionTrades.id,
      symbol: optionTrades.symbol,
      premium: optionTrades.premium,
    })
    .from(optionTrades)
    .where(and(sql`DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York')) = ${etDate}`, optionTradeIsVisible()));

  if (alerts.length === 0) {
    return { date: etDate, alerts: 0, existing: 0, created: 0, missingAfter: 0 };
  }

  const alertIds = alerts.map((a) => Number(a.id)).filter((id) => Number.isFinite(id) && id > 0);
  const existingRows = await db
    .select({ sourceAlertId: brokerPaperOrders.sourceAlertId })
    .from(brokerPaperOrders)
    .where(inArray(brokerPaperOrders.sourceAlertId, alertIds));
  const existingSet = new Set(existingRows.map((r) => Number(r.sourceAlertId)));

  let created = 0;
  for (const a of alerts) {
    const alertId = Number(a.id);
    if (!Number.isFinite(alertId) || alertId <= 0) continue;
    if (existingSet.has(alertId)) continue;
    await maybeAutoPaperOrderFromAlert({ id: alertId, symbol: String(a.symbol), premium: a.premium });
    created++;
  }

  const refreshedRows = await db
    .select({ sourceAlertId: brokerPaperOrders.sourceAlertId })
    .from(brokerPaperOrders)
    .where(inArray(brokerPaperOrders.sourceAlertId, alertIds));
  const refreshedSet = new Set(refreshedRows.map((r) => Number(r.sourceAlertId)));
  const missingAfter = alertIds.filter((id) => !refreshedSet.has(id)).length;

  return {
    date: etDate,
    alerts: alerts.length,
    existing: existingSet.size,
    created,
    missingAfter,
  };
}

// ---------------------------------------------------------------------------
// VIX
// ---------------------------------------------------------------------------
let cachedVix = 0.20;

// Session-open prices — captured once at 9:30 AM ET and held fixed for the trading day.
let sessionOpenPrices: Record<string, number> = {};

// Real intraday prices — Schwab quotes; used with ORB breakout detection.
// realSessHigh/Low: session high/low from real price updates (for session-high/low gates).
const realSessHigh:  Record<string, number> = {};
const realSessLow:   Record<string, number> = {};
const lockedOrbHigh: Record<string, number> = {};  // ORB high — Schwab 1m bars (9:30–9:45 ET)
const lockedOrbLow:  Record<string, number> = {};  // ORB low  — Schwab 1m bars (9:30–9:45 ET)
let realOrbFetched = false; // only fetch ORB once per session

// Consecutive-tick breakout counters — price must stay outside ORB for 2+ ticks
// before an alert fires. Prevents one-tick false breakouts from triggering alerts.
const ticksAboveOrb: Record<string, number> = {};
const ticksBelowOrb: Record<string, number> = {};

// Process memory mirror of last live insert (direction lock). Symbol cooldown is enforced in DB too
// so multiple Render instances cannot bypass the per-ticker cooldown.
const lastAlertTime: Record<string, number> = {};

// Production log throttle: noisy per-tick warnings (REPEAT_BLOCK, etc.) emit
// only 1-of-N in production to bound string-allocation pressure. In dev mode
// every call still emits so debugging stays full-fidelity. Set
// LOG_VERBOSE=1 in env to force every call through in production too.
let throttledLogCounter = 0;
const PROD_LOG_SAMPLE_RATE = 50; // emit 1 of every 50 in production
function throttledWarn(msg: string): void {
  if (process.env.NODE_ENV !== "production" || process.env.LOG_VERBOSE === "1") {
    console.warn(msg);
    return;
  }
  if (++throttledLogCounter % PROD_LOG_SAMPLE_RATE === 0) {
    console.warn(`${msg} [sampled 1/${PROD_LOG_SAMPLE_RATE}]`);
  }
}
/** Per-symbol min gap between alerts — DB-backed so all tabs / Render instances share the same lock. */
const ALERT_COOLDOWN_MS = getSymbolAlertCooldownMs();
let duplicateAlertsBlockedCount = 0;

const SYMBOL_COOLDOWN_LOG_THROTTLE_MS = 60 * 1000;
const lastSymbolCooldownLogAt: Record<string, number> = {};

function logSymbolCooldownSkip(symbol: string, remainMin: number, source: string): void {
  const now = Date.now();
  const key = `${symbol}:${source}`;
  const prev = lastSymbolCooldownLogAt[key];
  if (prev !== undefined && now - prev < SYMBOL_COOLDOWN_LOG_THROTTLE_MS) return;
  lastSymbolCooldownLogAt[key] = now;
  console.warn(`${symbol} skipped - cooldown active (${remainMin}m remaining)`);
}

/** Same order of magnitude as storage `ORB_ROUNDING_EPS` — live spot vs locked ORB can tie at 2 decimals. */
const SCANNER_ORB_LIVE_EPS = 0.0005;

// Directional lock: once a symbol fires CALL, block PUT on that symbol for 15 min and vice versa.
// Prevents the same stock from firing opposing directions within the same trend window
// (e.g., DIS CALL at 6:49 PM then DIS PUT at 6:52 PM — that was today's primary loss pattern).
const lastAlertDirection: Record<string, "CALL" | "PUT"> = {};
const DIRECTION_LOCK_MS = 15 * 60 * 1000;

async function evaluateDuplicateAlertGate(trade: any, _score: number, atMs: number): Promise<{ blocked: boolean; reason?: string }> {
  const symbol = String(trade.symbol ?? "").toUpperCase();
  const direction = String(trade.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
  const cooldownKey = `${symbol}_${direction}`;
  const symbolCutoff = new Date(atMs - ALERT_COOLDOWN_MS);

  const recentSymbol = await db
    .select({ timestamp: optionTrades.timestamp })
    .from(optionTrades)
    .where(and(
      eq(optionTrades.symbol, symbol),
      eq(optionTrades.optionType, direction),
      gt(optionTrades.timestamp, symbolCutoff),
      optionTradeIsVisible(),
    ))
    .orderBy(desc(optionTrades.timestamp))
    .limit(1);

  if (recentSymbol.length > 0) {
    const lastTs = new Date(recentSymbol[0]!.timestamp as Date).getTime();
    const elapsed = atMs - lastTs;
    const remainMin = Math.max(1, Math.ceil((ALERT_COOLDOWN_MS - elapsed) / 60_000));
    logSymbolCooldownSkip(cooldownKey, remainMin, "duplicate_gate");
    return { blocked: true, reason: "symbol_cooldown" };
  }

  return { blocked: false };
}

/** Rotate who is "first" among symbols tied on cooldown so every ticker gets regular priority. */
let scannerRotationCursor = 0;

/** Set `SCANNER_IGNORE_MARKET_REGIME=true` on the server to allow PUTs in BULL / CALLs in BEAR (per-symbol ORB still applies). */
const SCANNER_IGNORE_MARKET_REGIME =
  process.env.SCANNER_IGNORE_MARKET_REGIME === "1" ||
  process.env.SCANNER_IGNORE_MARKET_REGIME === "true";

async function fetchVix(): Promise<number> {
  try {
    const res = await fetch(
      "https://query1.finance.yahoo.com/v8/finance/chart/%5EVIX?interval=1d&range=1d",
      { headers: { "User-Agent": "Mozilla/5.0 (compatible; GammaScout/1.0)" } }
    );
    if (!res.ok) return cachedVix;
    const json = await res.json() as any;
    const vixVal = json?.chart?.result?.[0]?.meta?.regularMarketPrice;
    if (typeof vixVal === "number" && vixVal > 0) {
      cachedVix = vixVal / 100;
      console.log(`  VIX: ${vixVal.toFixed(2)} → IV baseline ${(cachedVix * 100).toFixed(1)}%`);
    }
  } catch {
    console.warn("VIX fetch failed, using cached value");
  }
  return cachedVix;
}

function symbolIV(symbol: string): number {
  const mult = IV_MULTIPLIER[symbol] ?? 1.5;
  const noise = 1 + (Math.random() * 0.2 - 0.1);
  return Math.max(0.05, Math.min(1.5, cachedVix * mult * noise));
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const SCHWAB_REQUEST_TIMEOUT_MS = 8_000;

function countActiveHandlesSafe(): number | null {
  try {
    const getter = (process as any)._getActiveHandles;
    if (typeof getter !== "function") return null;
    const handles = getter.call(process);
    return Array.isArray(handles) ? handles.length : null;
  } catch {
    return null;
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = SCHWAB_REQUEST_TIMEOUT_MS,
): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// In-memory only: return fresh Polygon quotes, never reboot-stale disk values.
let livePrices: Record<string, number> = {};
let livePriceUpdatedAt: Record<string, number> = {};
const schwabDebugSamples: Array<{
  at: string;
  path: string;
  status: number;
  ok: boolean;
  bodyPreview: string;
}> = [];
let schwabFirstSuccessfulFetchLogged = false;

let lastPriceFetch = 0;
// ~15s so scanner + dashboard see fresh spots without hammering Polygon (full refresh ~5s).
const PRICE_TTL = 15_000;
const PRICE_MAX_AGE_MS = 45_000;
let isFetchingPrices = false;
let scannerIntervalHandle: NodeJS.Timeout | null = null;
let scannerLastTickStartAt = 0;
let scannerLastTickCompleteAt = Date.now();
let scannerLastSuccessfulFetchAt = 0;
let scannerSuccessfulChainFetches = 0;
let scannerFailedChainFetches = 0;

function logScannerInfra(event: string, payload: Record<string, unknown> = {}): void {
  console.warn(event, payload);
}

// Schwab-only stock snapshot path.
async function fetchPriceForSymbol(symbol: string): Promise<number | null> {
  const js = await fetchSchwabJsonAnyUser(`/marketdata/v1/quotes?symbols=${encodeURIComponent(symbol)}&fields=quote`);
  if (!js || typeof js !== "object") return null;
  const node = (js[symbol] ?? js[String(symbol).toUpperCase()] ?? Object.values(js)[0]) as any;
  if (!node || typeof node !== "object") return null;
  const q = node.quote ?? node.regular ?? node.extended ?? node;
  const bid = toQuoteNum(q.bidPrice ?? q.bid ?? q.bestBidPrice);
  const ask = toQuoteNum(q.askPrice ?? q.ask ?? q.bestAskPrice);
  const last = toQuoteNum(
    q.lastPrice ??
    q.last ??
    q.mark ??
    q.markPrice ??
    q.regularMarketLastPrice ??
    q.regularMarketTradePrice ??
    q.closePrice,
  );
  const mid =
    Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0
      ? (bid + ask) / 2
      : NaN;
  if (Number.isFinite(mid) && mid > 0) return mid;
  if (Number.isFinite(last) && last > 0) return last;
  if (Number.isFinite(bid) && bid > 0) return bid;
  if (Number.isFinite(ask) && ask > 0) return ask;
  return null;
}

function priceFromSchwabQuoteNode(node: any): number | null {
  if (!node || typeof node !== "object") return null;
  const q = node.quote ?? node.regular ?? node.extended ?? node;
  const bid = toQuoteNum(q.bidPrice ?? q.bid ?? q.bestBidPrice);
  const ask = toQuoteNum(q.askPrice ?? q.ask ?? q.bestAskPrice);
  const last = toQuoteNum(
    q.lastPrice ??
    q.last ??
    q.mark ??
    q.markPrice ??
    q.regularMarketLastPrice ??
    q.regularMarketTradePrice ??
    q.closePrice,
  );
  const mid = Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0 ? (bid + ask) / 2 : NaN;
  if (Number.isFinite(mid) && mid > 0) return mid;
  if (Number.isFinite(last) && last > 0) return last;
  if (Number.isFinite(bid) && bid > 0) return bid;
  if (Number.isFinite(ask) && ask > 0) return ask;
  return null;
}

async function fetchLivePricesBatch(symbols: string[]): Promise<Record<string, number>> {
  if (!symbols.length) return {};
  const joined = symbols.map((s) => s.toUpperCase()).join(",");
  const js = await fetchSchwabJsonAnyUser(`/marketdata/v1/quotes?symbols=${encodeURIComponent(joined)}&fields=quote`);
  if (!js || typeof js !== "object") return {};
  const out: Record<string, number> = {};
  for (const sym of symbols) {
    const node = (js[sym] ?? js[sym.toUpperCase()] ?? null) as any;
    const px = priceFromSchwabQuoteNode(node);
    if (px && Number.isFinite(px) && px > 0) out[sym] = px;
  }
  return out;
}

async function fetchLivePrices(): Promise<Record<string, number>> {
  const now = Date.now();
  if (now - lastPriceFetch < PRICE_TTL && Object.keys(livePrices).length > 0) {
    const freshOnly: Record<string, number> = {};
    for (const [sym, px] of Object.entries(livePrices)) {
      const ts = livePriceUpdatedAt[sym] ?? 0;
      if (ts > 0 && now - ts <= PRICE_MAX_AGE_MS) freshOnly[sym] = px;
    }
    livePrices = freshOnly;
    return livePrices;
  }
  if (isFetchingPrices) { while (isFetchingPrices) await sleep(500); return livePrices; }

  isFetchingPrices = true;
  console.log("Fetching live market prices...");

  // NOTE: Do not reseed from DB historical stock prices during runtime.
  // Old rows can be stale and cause incorrect spot pricing in strategy cards.

  try {
    let schwabHits = 0;
    const batched = await fetchLivePricesBatch(SYMBOLS);
    for (const [sym, px] of Object.entries(batched)) {
      livePrices[sym] = px;
      livePriceUpdatedAt[sym] = now;
      schwabHits++;
      console.log(`  ${sym}: $${px.toFixed(2)}`);
    }

    // Fallback fetch for any symbols missing from batch payload.
    const missing = SYMBOLS.filter((s) => !(s in batched));
    for (const sym of missing) {
      try {
        const price = await fetchPriceForSymbol(sym);
        if (!price) continue;
        livePrices[sym] = price;
        livePriceUpdatedAt[sym] = now;
        schwabHits++;
      } catch {
        // Keep last successful live value for this symbol.
      }
      await sleep(120);
    }
    const liveHits = schwabHits;
    console.log(`  ✓ Schwab: ${schwabHits}, SymbolsWithPrices: ${liveHits}`);
    // Purge stale symbols so API never serves old carried-forward values as "live".
    const cutoff = Date.now() - PRICE_MAX_AGE_MS;
    for (const sym of Object.keys(livePrices)) {
      if ((livePriceUpdatedAt[sym] ?? 0) < cutoff) {
        delete livePrices[sym];
      }
    }
    lastPriceFetch = Date.now();
  } finally {
    isFetchingPrices = false;
  }
  return livePrices;
}

// ---------------------------------------------------------------------------
// Polygon options contracts cache — real strikes + real expiry dates
// ---------------------------------------------------------------------------
interface ContractCache {
  expiries: string[];                      // sorted upcoming expiry date strings
  strikesByExpiry: Record<string, number[]>; // sorted strikes per expiry
  allStrikes: number[];                    // union of all strikes, sorted
}

const contractCache: Record<string, ContractCache> = {};
let contractCacheBuilt = false;

async function fetchSchwabContractsForSymbol(symbol: string): Promise<ContractCache> {
  const today = new Date().toISOString().split("T")[0];
  const future = new Date();
  future.setMonth(future.getMonth() + 3);
  const futureStr = future.toISOString().split("T")[0];
  const params = new URLSearchParams({
    symbol: symbol.toUpperCase(),
    contractType: "CALL",
    fromDate: today,
    toDate: futureStr,
    strikeCount: "200",
    includeQuotes: "FALSE",
    strategy: "SINGLE",
  });
  const json = await fetchSchwabJsonAnyUser(`/marketdata/v1/chains?${params.toString()}`);
  if (!json || typeof json !== "object") throw new Error("No Schwab chain response");

  const strikesByExpiry: Record<string, Set<number>> = {};
  const map = json.callExpDateMap ?? {};
  for (const [expKey, byStrike] of Object.entries(map as Record<string, any>)) {
    const exp = String(expKey).split(":")[0];
    const dteFromKey = Number(String(expKey).split(":")[1] ?? NaN);
    if (!isIsoDate(exp)) continue;
    if (!strikesByExpiry[exp]) strikesByExpiry[exp] = new Set();
    for (const strikeKey of Object.keys((byStrike ?? {}) as Record<string, any>)) {
      const strike = Number(strikeKey);
      if (Number.isFinite(strike) && strike > 0) strikesByExpiry[exp].add(strike);
    }
  }

  const expiries = Object.keys(strikesByExpiry).sort();
  const strikesByExpiryArrays: Record<string, number[]> = {};
  const allStrikesSet: Record<number, true> = {};
  for (const exp of expiries) {
    const sorted = Array.from(strikesByExpiry[exp]).sort((a, b) => a - b);
    strikesByExpiryArrays[exp] = sorted;
    for (const s of sorted) allStrikesSet[s] = true;
  }
  const allStrikes = Object.keys(allStrikesSet).map(k => Number(k)).sort((a, b) => a - b);

  return { expiries, strikesByExpiry: strikesByExpiryArrays, allStrikes };
}

async function buildContractCache() {
  console.log("Fetching options contract lists from Schwab...");
  for (const symbol of SYMBOLS) {
    try {
      contractCache[symbol] = await fetchSchwabContractsForSymbol(symbol);
      const e = contractCache[symbol].expiries.length;
      const s = contractCache[symbol].allStrikes.length;
      console.log(`  ${symbol}: ${e} expiries, ${s} unique strikes`);
    } catch (err) {
      console.warn(`  ${symbol}: contract fetch failed (${(err as Error).message})`);
      contractCache[symbol] = { expiries: [], strikesByExpiry: {}, allStrikes: [] };
    }
    await sleep(200);
  }
  contractCacheBuilt = true;
}

// ---------------------------------------------------------------------------
// Schwab Option Chain Snapshot — real market data for live flow
// ---------------------------------------------------------------------------
interface OptionChainContract {
  ticker: string;
  strikePrice: number;
  expirationDate: string;
  daysToExpiration: number;
  contractType: "call" | "put";
  volume: number;
  openInterest: number;
  gamma: number;
  premium: number;
  impliedVolatility: number;
}

const SCHWAB_OPTIONS_DEBUG = false;

function toQuoteNum(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

/** Legacy name: bid/ask shape used by some snapshot helpers (live chain uses Schwab fields directly). */
function pickLiveOptionPremium(snapshotRow: any): number {
  const q = snapshotRow?.last_quote ?? {};
  const bid = toQuoteNum(q.bid ?? q.bid_price ?? q.bp);
  const ask = toQuoteNum(q.ask ?? q.ask_price ?? q.ap);
  const quoteMid =
    Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0
      ? (bid + ask) / 2
      : NaN;
  if (Number.isFinite(quoteMid) && quoteMid > 0) return quoteMid;
  if (Number.isFinite(ask) && ask > 0) return ask;
  if (Number.isFinite(bid) && bid > 0) return bid;

  const lastTrade = toQuoteNum(snapshotRow?.last_trade?.price ?? snapshotRow?.last_trade?.p);
  if (Number.isFinite(lastTrade) && lastTrade > 0) return lastTrade;

  const day = snapshotRow?.day ?? {};
  // Display fallback: prefer intraday average first, then close/open.
  const dayVwap = toQuoteNum(day.vwap ?? day.vw);
  if (Number.isFinite(dayVwap) && dayVwap > 0) return dayVwap;
  const dayClose = toQuoteNum(day.close ?? day.c);
  if (Number.isFinite(dayClose) && dayClose > 0) return dayClose;
  const dayOpen = toQuoteNum(day.open ?? day.o);
  if (Number.isFinite(dayOpen) && dayOpen > 0) return dayOpen;

  return 0;
}

/**
 * Debit / buy-side display: anchor to real prints when quotes disagree.
 * Raw ask alone is often stale or absurd vs last trade on options (wide spreads).
 */
function pickEntryPremium(snapshotRow: any): number {
  const q = snapshotRow?.last_quote ?? {};
  const bid = toQuoteNum(q.bid ?? q.bid_price ?? q.bp);
  const ask = toQuoteNum(q.ask ?? q.ask_price ?? q.ap);
  const mid =
    Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0
      ? (bid + ask) / 2
      : NaN;
  // Entry / buy pricing: ask first, then mid. Never use bid for buys.
  if (Number.isFinite(ask) && ask > 0) return ask;
  if (Number.isFinite(mid) && mid > 0) return mid;
  return 0;
}

function pickExitPremium(snapshotRow: any): number {
  const q = snapshotRow?.last_quote ?? {};
  const bid = toQuoteNum(q.bid ?? q.bid_price ?? q.bp);
  const ask = toQuoteNum(q.ask ?? q.ask_price ?? q.ap);
  const mid =
    Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0
      ? (bid + ask) / 2
      : NaN;
  // Exit / sell pricing: mid first, then bid. Never use ask for exits.
  if (Number.isFinite(mid) && mid > 0) return mid;
  if (Number.isFinite(bid) && bid > 0) return bid;
  return 0;
}

/**
 * Mark for repricing one contract from Polygon snapshot.
 * For exits: mid/bid from NBBO, else last trade if present (real print — not day close).
 */
function pickOptionSnapshotMark(snapshotRow: any): number {
  const q = snapshotRow?.last_quote ?? {};
  const bid = toQuoteNum(q.bid ?? q.bid_price ?? q.bp);
  const ask = toQuoteNum(q.ask ?? q.ask_price ?? q.ap);
  const hasNbbo = (Number.isFinite(bid) && bid > 0) || (Number.isFinite(ask) && ask > 0);
  if (hasNbbo) {
    const px = pickExitPremium(snapshotRow);
    if (px > 0) return px;
  }
  const last = toQuoteNum(snapshotRow?.last_trade?.price ?? snapshotRow?.last_trade?.p);
  if (Number.isFinite(last) && last > 0) return last;
  return 0;
}

function isIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** Schwab `/chains` strike cells are usually `[contract]` but may be a single contract object. */
function schwabChainStrikeRow(cell: unknown): any | null {
  if (Array.isArray(cell)) return cell[0] && typeof cell[0] === "object" ? cell[0] : null;
  if (cell && typeof cell === "object") return cell as any;
  return null;
}

function schwabOptionVolumeAndOi(row: any, quote: any): { vol: number; oi: number } {
  const q = quote && typeof quote === "object" ? quote : {};
  const vol = toQuoteNum(
    row.totalVolume ?? row.TotalVolume ?? row.volume ?? row.tradeVolume ?? row.tradeVolumeInDouble
      ?? row.dayVolume ?? row.dayTradingVolume ?? q.totalVolume ?? q.volume ?? q.tradeVolume,
  );
  const oi = toQuoteNum(
    row.openInterest ?? row.OpenInterest ?? row.open_interest
      ?? q.openInterest ?? q.OpenInterest,
  );
  return {
    vol: Number.isFinite(vol) && vol >= 0 ? vol : 0,
    oi: Number.isFinite(oi) && oi >= 0 ? oi : 0,
  };
}

const chainParseSampleLastLogAtBySymbol = new Map<string, number>();
const CHAIN_PARSE_SAMPLE_LOG_THROTTLE_MS = 60_000;

function normalizeLikelyCentsToDollars(value: number, anchors: number[]): number {
  if (!Number.isFinite(value) || value <= 0) return NaN;
  // Some chain payloads occasionally return prices in cents (e.g. 70 for $0.70).
  if (value >= 20) {
    for (const a of anchors) {
      if (!Number.isFinite(a) || a <= 0) continue;
      const cents = value / 100;
      const relErr = Math.abs(cents - a) / Math.max(a, 0.01);
      if (relErr <= 0.5) return cents;
    }
  }
  return value;
}

function pickSchwabChainPremium(raw: {
  bid: number;
  ask: number;
  mark: number;
  last: number;
  close: number;
}): { premium: number; source: string } {
  const baseAnchors = [raw.mark, raw.last, raw.bid, raw.ask].filter((v) => Number.isFinite(v) && v > 0);
  const bid = normalizeLikelyCentsToDollars(raw.bid, baseAnchors);
  const ask = normalizeLikelyCentsToDollars(raw.ask, baseAnchors);
  const mark = normalizeLikelyCentsToDollars(raw.mark, baseAnchors);
  const last = normalizeLikelyCentsToDollars(raw.last, baseAnchors);
  const close = normalizeLikelyCentsToDollars(raw.close, baseAnchors);
  const mid =
    Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0
      ? (bid + ask) / 2
      : NaN;

  if (Number.isFinite(mark) && mark > 0) return { premium: mark, source: "mark" };
  if (Number.isFinite(mid) && mid > 0) return { premium: mid, source: "mid" };
  if (Number.isFinite(ask) && ask > 0) return { premium: ask, source: "ask" };
  if (Number.isFinite(last) && last > 0) return { premium: last, source: "last" };
  if (Number.isFinite(close) && close > 0) return { premium: close, source: "close" };
  return { premium: NaN, source: "none" };
}

async function fetchSchwabOptionChain(
  symbol: string,
  contractType: "call" | "put",
  expirationDateGte: string,
  expirationDateLte: string,
  strikePriceGte?: number,
  strikePriceLte?: number
): Promise<OptionChainContract[]> {
  const params = new URLSearchParams({
    symbol: symbol.toUpperCase(),
    contractType: contractType.toUpperCase(),
    fromDate: expirationDateGte,
    toDate: expirationDateLte,
    strikeCount: "50",
    includeQuotes: "TRUE",
    strategy: "SINGLE",
  });
  if (strikePriceGte != null) params.set("strike", String(strikePriceGte));
  const js = await fetchSchwabJsonAnyUser(`/marketdata/v1/chains?${params.toString()}`);
  if (!js || typeof js !== "object") return [];
  const map = contractType === "call" ? js.callExpDateMap : js.putExpDateMap;
  if (!map || typeof map !== "object") return [];
  const out: OptionChainContract[] = [];
  for (const [expKey, byStrike] of Object.entries(map as Record<string, any>)) {
    const exp = String(expKey).split(":")[0];
    const dteFromKey = Number(String(expKey).split(":")[1] ?? NaN);
    if (!isIsoDate(exp)) continue;
    if (exp < expirationDateGte || exp > expirationDateLte) continue;
    if (!byStrike || typeof byStrike !== "object") continue;
    for (const [strikeKey, arr] of Object.entries(byStrike as Record<string, any>)) {
      const strike = Number(strikeKey);
      if (!Number.isFinite(strike) || strike <= 0) continue;
      if (strikePriceGte != null && strike < strikePriceGte) continue;
      if (strikePriceLte != null && strike > strikePriceLte) continue;
      const row = schwabChainStrikeRow(arr);
      if (!row || typeof row !== "object") continue;
      const q = row.quote && typeof row.quote === "object" ? row.quote : {};
      const rawBid = toQuoteNum(row.bid ?? row.bidPrice ?? q.bidPrice ?? q.bid);
      const rawAsk = toQuoteNum(row.ask ?? row.askPrice ?? q.askPrice ?? q.ask);
      const rawMark = toQuoteNum(
        row.mark ?? row.markPrice ?? row.markChange ?? q.mark ?? q.markPrice ?? q.markChange,
      );
      const rawLast = toQuoteNum(
        row.last ?? row.lastPrice ?? row.lastTradePrice ?? q.last ?? q.lastPrice ?? q.regularMarketLastPrice,
      );
      const rawClose = toQuoteNum(row.closePrice ?? row.close ?? q.closePrice ?? q.close);
      const picked = pickSchwabChainPremium({
        bid: rawBid,
        ask: rawAsk,
        mark: rawMark,
        last: rawLast,
        close: rawClose,
      });
      const premium = picked.premium;
      if (!Number.isFinite(premium) || premium <= 0) continue;
      const normalizedSymbol = String(symbol).toUpperCase();
      const nowLog = Date.now();
      const lastLogAt = chainParseSampleLastLogAtBySymbol.get(normalizedSymbol) ?? 0;
      if (nowLog - lastLogAt >= CHAIN_PARSE_SAMPLE_LOG_THROTTLE_MS) {
        chainParseSampleLastLogAtBySymbol.set(normalizedSymbol, nowLog);
        if (normalizedSymbol === "APP") {
          console.warn("CHAIN_PARSE_SAMPLE", {
            symbol: normalizedSymbol,
            contractType,
            strikePrice: strike,
            bid: rawBid,
            ask: rawAsk,
            mark: rawMark,
            last: rawLast,
            closePrice: rawClose,
            quote: {
              bid: toQuoteNum(q.bid ?? q.bidPrice),
              ask: toQuoteNum(q.ask ?? q.askPrice),
              mark: toQuoteNum(q.mark ?? q.markPrice),
              lastPrice: toQuoteNum(q.last ?? q.lastPrice ?? q.regularMarketLastPrice),
              closePrice: toQuoteNum(q.closePrice ?? q.close),
            },
            premiumUsedByScanner: premium,
            premiumSource: picked.source,
          });
        }
      }
      const ivRaw = toQuoteNum(row.volatility ?? row.iv ?? q.volatility);
      const iv = Number.isFinite(ivRaw) && ivRaw > 0 ? (ivRaw > 1 ? ivRaw / 100 : ivRaw) : 0.25;
      const { vol, oi } = schwabOptionVolumeAndOi(row, q);
      const gamma = gammaFromSchwabChainRow({ ...row, greeks: row.greeks ?? q.greeks });
      const contractSym = String(
        row.symbol ?? row.Symbol ?? row.optionSymbol ?? row.underlyingSymbol ?? row.optionDeliverablesList?.[0]?.symbol ?? "",
      ).trim();
      if (!contractSym) continue;
      out.push({
        ticker: contractSym,
        strikePrice: strike,
        expirationDate: exp,
        daysToExpiration: Number.isFinite(dteFromKey) ? Math.floor(dteFromKey) : Math.floor((Date.parse(`${exp}T20:00:00Z`) - Date.now()) / 86400000),
        contractType,
        volume: Number.isFinite(vol) ? vol : 0,
        openInterest: Number.isFinite(oi) ? oi : 0,
        gamma: Number.isFinite(gamma) ? gamma : 0,
        premium,
        impliedVolatility: iv,
      });
    }
  }
  if (SCHWAB_OPTIONS_DEBUG) console.log(`[DEBUG] Schwab chain ${symbol} ${contractType}: ${out.length} rows`);
  return out;
}

function gammaFromSchwabChainRow(row: any): number {
  if (!row || typeof row !== "object") return 0;
  const direct = toQuoteNum(row.gamma ?? row.Gamma);
  if (Number.isFinite(direct) && direct !== 0) return direct;
  const nested = row.greeks ?? row.Greek ?? row.optionGreeks ?? row.quote?.greeks;
  if (nested && typeof nested === "object") {
    const g = toQuoteNum((nested as any).gamma ?? (nested as any).Gamma);
    if (Number.isFinite(g)) return g;
  }
  const again = toQuoteNum(row.raw?.gamma);
  return Number.isFinite(again) ? again : 0;
}

/** OCC option key for Schwab quote lookups (shared by scanner + API routes). */
function buildOccTicker(symbol: string, strike: number, expiry: string, optionType: string): string {
  const ym = String(expiry ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  let y: string;
  let mo: string;
  let day: string;
  if (ym) {
    y = ym[1].slice(-2);
    mo = ym[2];
    day = ym[3];
  } else {
    const d = new Date(`${expiry}T12:00:00Z`);
    y = String(d.getUTCFullYear()).slice(-2);
    mo = String(d.getUTCMonth() + 1).padStart(2, "0");
    day = String(d.getUTCDate()).padStart(2, "0");
  }
  const cp = (optionType ?? "CALL").toUpperCase().startsWith("C") ? "C" : "P";
  const strStrike = String(Math.round(strike * 1000)).padStart(8, "0");
  return `O:${symbol}${y}${mo}${day}${cp}${strStrike}`;
}

function occToSchwabOptionSymbol(occTicker: string): string | null {
  const m = String(occTicker ?? "").trim().match(/^O:([A-Z]+)(\d{6}[CP]\d{8})$/i);
  if (!m) return null;
  const root = m[1].toUpperCase().padEnd(6, " ");
  return `${root}${m[2]}`;
}

function normalizeSchwabSymbolKey(s: string): string {
  return String(s ?? "").replace(/\s+/g, " ").trim().toUpperCase();
}

function findSchwabQuotesPayloadEntry(json: any, schwabSymbol: string): any {
  if (!json || typeof json !== "object") return null;
  const want = normalizeSchwabSymbolKey(schwabSymbol);
  for (const [k, v] of Object.entries(json)) {
    if (k === "errors" || k === "error" || k === "message") continue;
    if (normalizeSchwabSymbolKey(k) === want) return v;
  }
  for (const [k, v] of Object.entries(json)) {
    if (k === "errors" || k === "error") continue;
    return v;
  }
  return null;
}

function extractGammaFromSchwabQuoteNode(node: any): number | null {
  if (!node || typeof node !== "object") return null;
  const buckets = [node.quote, node.regular, node.extended, node];
  for (const q of buckets) {
    if (!q || typeof q !== "object") continue;
    const g = toQuoteNum(
      (q as any).gamma ?? (q as any).Gamma ?? (q as any).greeks?.gamma ?? (q as any).greeks?.Gamma,
    );
    if (Number.isFinite(g) && g !== 0) return g;
  }
  const top = toQuoteNum((node as any).gamma ?? (node as any).greeks?.gamma);
  if (Number.isFinite(top) && top !== 0) return top;
  return null;
}

/** Schwab chains often omit greeks; quotes payload usually includes gamma for the same contract. */
async function fetchSchwabOptionGammaFromQuotes(occTicker: string): Promise<number | null> {
  const schwabSymbol = occToSchwabOptionSymbol(occTicker);
  if (!schwabSymbol) return null;
  const path = `/marketdata/v1/quotes?symbols=${encodeURIComponent(schwabSymbol)}&fields=quote`;
  try {
    const json = (await fetchSchwabJsonAnyUser(path)) as any;
    if (!json) return null;
    const entry = findSchwabQuotesPayloadEntry(json, schwabSymbol);
    return extractGammaFromSchwabQuoteNode(entry);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Polygon OHLC (30-day daily bars, real price history for charts)
// ---------------------------------------------------------------------------
interface OHLCBar { date: string; open: number; high: number; low: number; close: number; volume: number; }

const ohlcCache: Record<string, { bars: OHLCBar[]; ts: number }> = {};
const OHLC_TTL = 60 * 60_000; // 1 hour

async function fetchSchwabOHLC(symbol: string): Promise<OHLCBar[]> {
  const now = Date.now();
  if (ohlcCache[symbol] && now - ohlcCache[symbol].ts < OHLC_TTL) return ohlcCache[symbol].bars;

  const startDate = now - 35 * 86400000;
  const params = new URLSearchParams({
    symbol: symbol.toUpperCase(),
    periodType: "month",
    period: "2",
    frequencyType: "daily",
    frequency: "1",
    needExtendedHoursData: "false",
    startDate: String(startDate),
    endDate: String(now),
  });
  const json = await fetchSchwabJsonAnyUser(`/marketdata/v1/pricehistory?${params.toString()}`);
  const candles = (json?.candles ?? json?.results) as Array<{ datetime?: number; t?: number; open?: number; o?: number; high?: number; h?: number; low?: number; l?: number; close?: number; c?: number; volume?: number; v?: number }> | undefined;
  if (!candles?.length) throw new Error("No OHLC results");
  const bars: OHLCBar[] = candles.map((r: any) => ({
    date: new Date(Number(r.datetime ?? r.t ?? 0)).toISOString().split("T")[0],
    open: Number(r.open ?? r.o),
    high: Number(r.high ?? r.h),
    low: Number(r.low ?? r.l),
    close: Number(r.close ?? r.c),
    volume: Number(r.volume ?? r.v ?? 0),
  })).filter((b) => b.date && Number.isFinite(b.open) && Number.isFinite(b.high) && Number.isFinite(b.low) && Number.isFinite(b.close));

  ohlcCache[symbol] = { bars, ts: now };
  return bars;
}

// ---------------------------------------------------------------------------
// Expiry helpers — use real Polygon dates from contractCache when available
// ---------------------------------------------------------------------------

// Returns true if dateStr is the 3rd Friday of its month (standard monthly expiry).
function is3rdFriday(dateStr: string): boolean {
  const d = new Date(dateStr + "T12:00:00");
  if (d.getDay() !== 5) return false;
  const dom = d.getDate();
  return dom >= 15 && dom <= 21;
}

// Returns true if dateStr is the Wednesday in the same week as a 3rd-Friday monthly expiry.
// Brokers do not list this Wednesday — in the monthly-expiry week only Mon + Fri are active.
function isWednesdayInMonthlyWeek(dateStr: string): boolean {
  const d = new Date(dateStr + "T12:00:00");
  if (d.getDay() !== 3) return false; // not a Wednesday
  const friday = new Date(d);
  friday.setDate(friday.getDate() + 2);
  return is3rdFriday(friday.toISOString().split("T")[0]);
}

// Future expiry dates for a symbol from the Polygon cache (today excluded).
// Requires >= 10 strikes and excludes Wednesdays in the standard monthly-expiry week.
function getRealExpiries(symbol: string): string[] {
  const today = new Date().toISOString().split("T")[0];
  const cached = contractCache[symbol];
  if (!cached) return [];
  return cached.expiries.filter(e => {
    if (e <= today) return false;
    const strikes = cached.strikesByExpiry[e] ?? [];
    if (strikes.length < 10) return false;
    if (isWednesdayInMonthlyWeek(e)) return false;
    return true;
  });
}

// Generate real monthly options expiration dates (3rd Friday of each month).
// These are guaranteed-real for any optionable stock.
// SPY/QQQ also have weeklies but the 3rd Friday is always valid for all symbols.
function getRealMonthlyExpiries(monthsAhead = 6): string[] {
  const today = new Date().toISOString().split("T")[0];
  const results: string[] = [];
  const now = new Date();
  for (let m = 0; m < monthsAhead; m++) {
    const year  = now.getFullYear() + Math.floor((now.getMonth() + m) / 12);
    const month = (now.getMonth() + m) % 12;
    const first = new Date(year, month, 1);
    while (first.getDay() !== 5) first.setDate(first.getDate() + 1);
    const thirdFri = new Date(first);
    thirdFri.setDate(first.getDate() + 14);
    const dateStr = thirdFri.toISOString().split("T")[0];
    if (dateStr > today) results.push(dateStr);
  }
  return results;
}

/** Snapshot-safe expiration range. Uses today as expGte (includes weeklies) and broad expLte. */
function getSnapshotExpirationRange(): { expGte: string; expLte: string } {
  const today = new Date().toISOString().split("T")[0];
  const expiries = getRealMonthlyExpiries(6);
  const expGte = today;
  const expLte =
    expiries.length > 0
      ? expiries[expiries.length - 1]
      : new Date(Date.now() + 60 * 86400000).toISOString().split("T")[0];
  return { expGte, expLte };
}

// Nearest real expiry to `targetDays` from now — uses Polygon cache, falls back to real 3rd Fridays
function getExpiryNearDays(symbol: string, targetDays: number): string {
  const now = new Date();
  const targetMs = now.getTime() + targetDays * 86400000;
  const expiries = getRealExpiries(symbol);

  // Use Polygon real expiries when available
  const pool = expiries.length ? expiries : getRealMonthlyExpiries(6);

  return pool.reduce((best, exp) => {
    const bMs = new Date(best + "T12:00:00").getTime();
    const eMs = new Date(exp  + "T12:00:00").getTime();
    return Math.abs(eMs - targetMs) < Math.abs(bMs - targetMs) ? exp : best;
  });
}

// Very next real expiry after today (for short-dated credit spreads)
function getNextExpiry(symbol: string): { date: string; dte: number } {
  const expiries = getRealExpiries(symbol);
  const date = expiries[0] ?? getExpiryNearDays(symbol, 3);
  const dte = Math.max(1, Math.round((new Date(date + "T12:00:00").getTime() - Date.now()) / 86400000));
  return { date, dte };
}

// Find the next real strike above `price` for spread legs
function getStrikeAbove(symbol: string, price: number, expiry?: string): number {
  const cache = contractCache[symbol];
  const strikes = expiry
    ? (cache?.strikesByExpiry?.[expiry] ?? cache?.allStrikes ?? [])
    : (cache?.allStrikes ?? []);
  const above = strikes.filter(s => s > price);
  if (above.length) return above[0];
  // Fallback: next increment
  const inc = STRIKE_INCREMENT[symbol] ?? 5;
  return Math.ceil((price + 0.01) / inc) * inc;
}

function getStrikeBelow(symbol: string, price: number, expiry?: string): number {
  const cache = contractCache[symbol];
  const strikes = expiry
    ? (cache?.strikesByExpiry?.[expiry] ?? cache?.allStrikes ?? [])
    : (cache?.allStrikes ?? []);
  const below = strikes.filter(s => s < price);
  if (below.length) return below[below.length - 1];
  const inc = STRIKE_INCREMENT[symbol] ?? 5;
  return Math.floor((price - 0.01) / inc) * inc;
}

// Pick a real near-ATM strike for trade generation
// ---------------------------------------------------------------------------
// Market bias — use SPY intraday direction to align CALL/PUT with trend.
// Prevents firing CALL alerts in a falling market and vice-versa.
// ---------------------------------------------------------------------------
let sessionOpenSPY: number | null = null;   // SPY price recorded at startup
let currentBias: "bullish" | "bearish" | "neutral" = "neutral";
const BIAS_THRESHOLD = 0.0010; // 0.10% SPY move required to declare a trend

function updateMarketBias(prices: Record<string, number>): void {
  const spy = prices["SPY"];
  if (!spy) return;
  if (sessionOpenSPY === null) {
    sessionOpenSPY = spy;
    console.log(`  Market bias: session open SPY = $${spy.toFixed(2)}`);
    return;
  }
  const move = (spy - sessionOpenSPY) / sessionOpenSPY;
  const prev = currentBias;
  if      (move >=  BIAS_THRESHOLD) currentBias = "bullish";
  else if (move <= -BIAS_THRESHOLD) currentBias = "bearish";
  else                               currentBias = "neutral";
  if (currentBias !== prev) {
    console.log(`  Market bias changed → ${currentBias} (SPY ${move >= 0 ? "+" : ""}${(move * 100).toFixed(2)}% vs session open)`);
  }
}

/** Pick CALL/PUT based on current market bias.
 *  bullish → CALL only, bearish → PUT only, neutral → 50/50 random */
function biasedOptionType(): "CALL" | "PUT" {
  if (currentBias === "bullish") return "CALL";
  if (currentBias === "bearish") return "PUT";
  const spy = livePrices["SPY"] ?? 0;
  const spyMove = sessionOpenSPY ? (spy - sessionOpenSPY) / sessionOpenSPY : 0;
  if (spyMove > 0.0005) return "CALL";
  if (spyMove < -0.0005) return "PUT";
  return Math.random() < 0.5 ? "CALL" : "PUT";
}

// ---------------------------------------------------------------------------
// Real intraday price engine (Option A)
// Uses live prices from Polygon for ORB breakout detection. ORB high/low
// come from real Polygon 15-min bars (9:30–10:00 AM ET).
// ---------------------------------------------------------------------------
function getMarketMinutesSinceOpen(): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit", minute: "2-digit", hour12: false,
  });
  const parts = fmt.formatToParts(new Date());
  const h = parseInt(parts.find(p => p.type === "hour")?.value  ?? "0");
  const m = parseInt(parts.find(p => p.type === "minute")?.value ?? "0");
  return (h - 9) * 60 + m - 30; // negative before 9:30 ET
}

function todayET(): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const yyyy = parts.find((p) => p.type === "year")?.value ?? "0000";
  const mm = parts.find((p) => p.type === "month")?.value ?? "01";
  const dd = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${yyyy}-${mm}-${dd}`;
}

function etDateOffset(daysOffset: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const y = Number(parts.find((p) => p.type === "year")?.value ?? "0");
  const m = Number(parts.find((p) => p.type === "month")?.value ?? "1");
  const d = Number(parts.find((p) => p.type === "day")?.value ?? "1");
  const baseUtc = Date.UTC(y, m - 1, d);
  const shifted = new Date(baseUtc + daysOffset * 24 * 60 * 60 * 1000);
  const yy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

/** ~calendar months back in ET (ISO date) for tracker windows. */
function etDateMonthsAgo(months: number): string {
  const safe = Math.max(1, Math.min(60, Math.round(months)));
  return etDateOffset(-Math.ceil(safe * 30.437));
}

function selectedBacktestDate(raw: unknown): string {
  const v = String(raw ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  return todayET();
}

function toNum(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** CLOSED rows: P&L% from entry vs exit so the tracker never disagrees with the price columns. */
function normalizeClosedPositionDisplayPnl(p: any): any {
  if (String(p?.status ?? "") !== "CLOSED") return p;
  if (String(p.exitReason ?? "").toUpperCase() === "EXPIRED") return p;
  const entry = toNum(p.entryPrice);
  const exit = toNum(p.exitPrice ?? p.currentPrice);
  if (entry <= 0 || !Number.isFinite(exit)) return p;
  const pnl = ((exit - entry) / entry) * 100;
  return { ...p, pnlPct: pnl.toFixed(2) };
}

function summarizeTodayBacktest(positions: any[]) {
  const openPos = positions.filter((p) => p.status === "OPEN");
  const closed = positions.filter((p) => p.status === "CLOSED");
  const winTrades = closed.filter((p) => toNum(p.pnlPct) > 0);
  const lossTrades = closed.filter((p) => toNum(p.pnlPct) < 0);
  const flatTrades = closed.filter((p) => toNum(p.pnlPct) === 0);

  const wins = winTrades.length;
  const losses = lossTrades.length;
  const decisive = wins + losses;
  const winRate = decisive ? (wins / decisive) * 100 : 0;
  const lossRate = decisive ? (losses / decisive) * 100 : 0;

  const CAP_WIN_PCT = 100; // Calibrated cap to suppress corrupted outlier wins and keep totals realistic
  const grossGainsPct = winTrades.reduce((s, p) => s + Math.min(toNum(p.pnlPct), CAP_WIN_PCT), 0);
  const grossLossesPct = lossTrades.reduce((s, p) => s + Math.abs(toNum(p.pnlPct)), 0);
  const avgWin = wins ? grossGainsPct / wins : 0;
  const avgLoss = losses ? -(grossLossesPct / losses) : 0;

  const dollarPnl = (p: any): number => {
    const pct = toNum(p.pnlPct) / 100;
    const entry = toNum(p.entryPrice);
    return pct * entry * 100;
  };
  const dollarPnlCapped = (p: any): number => {
    const pct = Math.min(toNum(p.pnlPct), CAP_WIN_PCT) / 100;
    const entry = toNum(p.entryPrice);
    return Math.max(0, pct * entry * 100);
  };
  const grossGainsDollar = winTrades.reduce((s, p) => s + dollarPnlCapped(p), 0);
  const grossLossesDollar = lossTrades.reduce((s, p) => s + Math.abs(Math.min(0, dollarPnl(p))), 0);
  const totalDollar = grossGainsDollar - grossLossesDollar;
  const profitFactor = grossLossesDollar > 0 ? grossGainsDollar / grossLossesDollar : wins > 0 ? Infinity : 0;

  const openUp = openPos.filter((p) => toNum(p.pnlPct) >= 0);
  const openDown = openPos.filter((p) => toNum(p.pnlPct) < 0);
  const avgOpenUp = openUp.length ? openUp.reduce((s, p) => s + toNum(p.pnlPct), 0) / openUp.length : 0;
  const avgOpenDown = openDown.length ? openDown.reduce((s, p) => s + toNum(p.pnlPct), 0) / openDown.length : 0;

  /** Option debit for 1 contract: premium/sh × 100. Same sizing as $ P&L rows. */
  const investAtEntry = (p: any): number => {
    const entry = toNum(p.entryPrice);
    return entry > 0 ? entry * 100 : 0;
  };
  const totalInvestedDollar = positions.reduce((s, p) => s + investAtEntry(p), 0);
  const investedOpenDollar = openPos.reduce((s, p) => s + investAtEntry(p), 0);
  const investedClosedDollar = closed.reduce((s, p) => s + investAtEntry(p), 0);
  const investedByTradeDate: Record<string, number> = {};
  for (const p of positions) {
    const d = String(p.tradeDate ?? "").trim();
    if (!d) continue;
    investedByTradeDate[d] = (investedByTradeDate[d] ?? 0) + investAtEntry(p);
  }

  return {
    total: positions.length,
    open: openPos.length,
    closed: closed.length,
    flat: flatTrades.length,
    wins,
    losses,
    decisive,
    winRate,
    lossRate,
    avgWin,
    avgLoss,
    totalDollar,
    grossGainsDollar,
    grossLossesDollar,
    profitFactor,
    openUp: openUp.length,
    openDown: openDown.length,
    avgOpenUp,
    avgOpenDown,
    totalInvestedDollar,
    investedOpenDollar,
    investedClosedDollar,
    investedByTradeDate,
  };
}

// Date to fetch ORB bars — use last US trading day on weekends or before 9:30 ET
function getOrbFetchDate(): string {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(now);
  const wk = parts.find(p => p.type === "weekday")?.value ?? "";
  const h = parseInt(parts.find(p => p.type === "hour")?.value ?? "0", 10);
  const m = parseInt(parts.find(p => p.type === "minute")?.value ?? "0", 10);
  let d = new Date(now);
  if (wk === "Sat") d.setDate(d.getDate() - 1);
  else if (wk === "Sun") d.setDate(d.getDate() - 2);
  else if (wk === "Mon" && (h < 9 || (h === 9 && m < 30))) d.setDate(d.getDate() - 3);
  else if ((wk === "Tue" || wk === "Wed" || wk === "Thu" || wk === "Fri") && (h < 9 || (h === 9 && m < 30))) d.setDate(d.getDate() - 1);
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(d).replace(/(\d+)\/(\d+)\/(\d+)/, "$3-$1-$2");
}

// Convert a UTC millisecond timestamp to ET hour/minute, DST-safe.
function getEtHourMinute(ms: number): { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(ms));
  const h = parseInt(parts.find(p => p.type === "hour")?.value ?? "0", 10);
  const m = parseInt(parts.find(p => p.type === "minute")?.value ?? "0", 10);
  return { hour: h, minute: m };
}

/**
 * Wall clock in America/New_York for a calendar date (YYYY-MM-DD) → UTC epoch ms.
 * Avoids hardcoding -04:00 / -05:00 so ORB requests align with RTH in both EST and EDT.
 */
function etWallTimeToUtcMs(ymd: string, hour: number, minute: number): number {
  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  const base = `${ymd}T${hh}:${mm}:00`;
  for (const off of ["-05:00", "-04:00"] as const) {
    const d = new Date(`${base}${off}`);
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(d);
    const h = parseInt(parts.find((p) => p.type === "hour")?.value ?? "-1", 10);
    const mi = parseInt(parts.find((p) => p.type === "minute")?.value ?? "-1", 10);
    if (h === hour && mi === minute) return d.getTime();
  }
  return new Date(`${base}-05:00`).getTime();
}

// Last 5-minute intraday bar for a symbol (today, ET).
// Used to confirm that a full 5-minute candle has CLOSED outside the ORB
// before we fire an alert.
interface FiveMinBar {
  close: number;
  high: number;
  low: number;
}

interface FiveMinBarExt extends FiveMinBar {
  t: number;
  volume: number;
}

/** Schwab price history usually uses epoch ms; some clients return seconds — normalize so closed-bar logic works. */
function normalizeSchwabCandleTimeMs(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return NaN;
  if (raw < 1e12) return raw * 1000;
  return raw;
}

async function getLastFiveMinuteBar(symbol: string): Promise<FiveMinBar | null> {
  const end = Date.now();
  const start = end - 24 * 60 * 60 * 1000;
  const params = new URLSearchParams({
    symbol: symbol.toUpperCase(),
    periodType: "day",
    period: "1",
    frequencyType: "minute",
    frequency: "5",
    needExtendedHoursData: "false",
    startDate: String(start),
    endDate: String(end),
  });
  const data = await fetchSchwabJsonAnyUser(`/marketdata/v1/pricehistory?${params.toString()}`);
  try {
    const bars = (data?.candles ?? data?.results) as Array<{ datetime?: number; t?: number; close?: number; c?: number; high?: number; h?: number; low?: number; l?: number }> | undefined;
    if (!bars?.length) return null;

    const now = Date.now();
    const FIVE_MIN_MS = 5 * 60 * 1000;
    const withT = bars
      .map((b) => ({
        t: normalizeSchwabCandleTimeMs(Number(b.datetime ?? b.t ?? 0)),
        b,
      }))
      .filter((x) => Number.isFinite(x.t) && x.t > 0);
    withT.sort((a, b) => a.t - b.t);
    const closedBars = withT.filter((x) => x.t < now - FIVE_MIN_MS);
    if (closedBars.length === 0) return null;
    const last = closedBars[closedBars.length - 1].b;
    const close = Number(last.close ?? last.c);
    const high = Number(last.high ?? last.h);
    const low = Number(last.low ?? last.l);
    if (!Number.isFinite(close) || !Number.isFinite(high) || !Number.isFinite(low)) return null;
    return { close, high, low };
  } catch {
    return null;
  }
}

const SIDEWAYS_RANGE_MAX = 0.01; // <1% range over recent window
const SIDEWAYS_VWAP_DIST_MAX = 0.004; // within 0.4% of VWAP
const SIDEWAYS_ORB_BREAK_MAX = 0.003; // no >0.3% strong breakout
const SIDEWAYS_MIN_SCORE = 80;
const SIDEWAYS_MIN_ORB_EXTENSION = 0.0035; // require >=0.35% extension in sideways mode
const SIDEWAYS_CACHE_TTL_MS = 60_000;

type SidewaysSnapshot = {
  marketCondition: "SIDEWAYS" | "TRENDING";
  rangePct: number;
  vwapDistPct: number;
  orbBreakPct: number;
  checkedAt: number;
};

const sidewaysBySymbolCache = new Map<string, { snapshot: SidewaysSnapshot; expiresAt: number }>();

async function getRecentFiveMinuteBars(symbol: string, lookbackMinutes = 60): Promise<FiveMinBarExt[]> {
  const normalizedSymbol = String(symbol ?? "").trim().toUpperCase();
  if (!normalizedSymbol) return [];
  const end = Date.now();
  const start = end - 24 * 60 * 60 * 1000;
  const params = new URLSearchParams({
    symbol: normalizedSymbol,
    periodType: "day",
    period: "1",
    frequencyType: "minute",
    frequency: "5",
    needExtendedHoursData: "false",
    startDate: String(start),
    endDate: String(end),
  });
  const data = await fetchSchwabJsonAnyUser(`/marketdata/v1/pricehistory?${params.toString()}`);
  const bars = (data?.candles ?? data?.results) as Array<{
    datetime?: number;
    t?: number;
    close?: number;
    c?: number;
    high?: number;
    h?: number;
    low?: number;
    l?: number;
    volume?: number;
    v?: number;
  }> | undefined;
  if (!bars?.length) return [];
  const cutoff = end - lookbackMinutes * 60_000;
  const out = bars
    .map((b) => ({
      t: normalizeSchwabCandleTimeMs(Number(b.datetime ?? b.t ?? 0)),
      close: Number(b.close ?? b.c),
      high: Number(b.high ?? b.h),
      low: Number(b.low ?? b.l),
      volume: Number(b.volume ?? b.v ?? 0),
    }))
    .filter((b) => Number.isFinite(b.t) && b.t >= cutoff && b.t < end - 5 * 60_000)
    .filter((b) => Number.isFinite(b.close) && Number.isFinite(b.high) && Number.isFinite(b.low))
    .sort((a, b) => a.t - b.t);
  return out;
}

function calcApproxVwap(bars: FiveMinBarExt[]): number | null {
  let pxVol = 0;
  let vol = 0;
  for (const b of bars) {
    const typ = (b.high + b.low + b.close) / 3;
    const v = Math.max(0, b.volume || 0);
    if (!Number.isFinite(typ) || typ <= 0) continue;
    if (v <= 0) continue;
    pxVol += typ * v;
    vol += v;
  }
  if (vol <= 0) return null;
  return pxVol / vol;
}

async function isSidewaysMarket(symbol: string): Promise<SidewaysSnapshot> {
  const normalizedSymbol = String(symbol ?? "").trim().toUpperCase();
  if (!normalizedSymbol) {
    return {
      marketCondition: "TRENDING",
      rangePct: NaN,
      vwapDistPct: NaN,
      orbBreakPct: NaN,
      checkedAt: Date.now(),
    };
  }
  const cached = sidewaysBySymbolCache.get(normalizedSymbol);
  const now = Date.now();
  if (cached && cached.expiresAt > now) return cached.snapshot;

  const bars = await getRecentFiveMinuteBars(normalizedSymbol, 60);
  if (bars.length < 6) {
    const fallback: SidewaysSnapshot = {
      marketCondition: "TRENDING",
      rangePct: NaN,
      vwapDistPct: NaN,
      orbBreakPct: NaN,
      checkedAt: now,
    };
    sidewaysBySymbolCache.set(normalizedSymbol, { snapshot: fallback, expiresAt: now + SIDEWAYS_CACHE_TTL_MS });
    return fallback;
  }

  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  const lastClose = bars[bars.length - 1].close;
  const maxH = Math.max(...highs);
  const minL = Math.min(...lows);
  const denom = Math.max(1, lastClose);
  const rangePct = (maxH - minL) / denom;

  const vwap = calcApproxVwap(bars);
  const vwapDistPct = vwap && vwap > 0 ? Math.abs(lastClose - vwap) / vwap : Number.POSITIVE_INFINITY;

  const orbHigh = lockedOrbHigh[normalizedSymbol] ?? 0;
  const orbLow = lockedOrbLow[normalizedSymbol] ?? 0;
  let orbBreakPct = 0;
  if (orbHigh > 0 && orbLow > 0) {
    for (const b of bars) {
      const up = Math.max(0, (Math.max(b.high, b.close) - orbHigh) / orbHigh);
      const dn = Math.max(0, (orbLow - Math.min(b.low, b.close)) / orbLow);
      orbBreakPct = Math.max(orbBreakPct, up, dn);
    }
  }

  const sideways =
    rangePct < SIDEWAYS_RANGE_MAX &&
    vwapDistPct <= SIDEWAYS_VWAP_DIST_MAX &&
    orbBreakPct < SIDEWAYS_ORB_BREAK_MAX;

  const snapshot: SidewaysSnapshot = {
    marketCondition: sideways ? "SIDEWAYS" : "TRENDING",
    rangePct,
    vwapDistPct,
    orbBreakPct,
    checkedAt: now,
  };
  sidewaysBySymbolCache.set(normalizedSymbol, { snapshot, expiresAt: now + SIDEWAYS_CACHE_TTL_MS });
  console.log(`MARKET_CONDITION ${JSON.stringify({ symbol, ...snapshot, at: new Date(now).toISOString() })}`);
  return snapshot;
}

function orbExtensionPct(trade: {
  optionType?: string | null;
  stockPrice?: string | number | null;
  openingHigh?: string | number | null;
  openingLow?: string | number | null;
}): number {
  const isCall = String(trade.optionType ?? "").toUpperCase().startsWith("C");
  const spot = Number(trade.stockPrice ?? 0);
  const h = Number(trade.openingHigh ?? 0);
  const l = Number(trade.openingLow ?? 0);
  if (!Number.isFinite(spot) || spot <= 0) return 0;
  if (isCall && Number.isFinite(h) && h > 0) return Math.max(0, (spot - h) / h);
  if (!isCall && Number.isFinite(l) && l > 0) return Math.max(0, (l - spot) / l);
  return 0;
}

function hasTwoClosedBarsOutsideOrb(
  bars: FiveMinBarExt[],
  optionType: string,
  orbHigh: number,
  orbLow: number,
): { ok: boolean; snappedBack: boolean } {
  if (bars.length < 3) return { ok: false, snappedBack: false };
  const isCall = String(optionType ?? "").toUpperCase().startsWith("C");
  const last = bars[bars.length - 1];
  const prev1 = bars[bars.length - 2];
  const prev2 = bars[bars.length - 3];
  if (isCall) {
    const ok = prev1.close > orbHigh && prev2.close > orbHigh;
    const snappedBack = last.close <= orbHigh;
    return { ok, snappedBack };
  }
  const ok = prev1.close < orbLow && prev2.close < orbLow;
  const snappedBack = last.close >= orbLow;
  return { ok, snappedBack };
}

async function evaluateSidewaysPreTradeFilter(params: {
  trade: {
    symbol: string;
    optionType: string;
    stockPrice: string | number;
    openingHigh: string | number;
    openingLow: string | number;
  };
  score: number;
  alertsSentToday: number;
}): Promise<{ blocked: boolean; reason?: string; marketCondition: "SIDEWAYS" | "TRENDING" }> {
  const { trade, score, alertsSentToday } = params;
  const snap = await isSidewaysMarket(trade.symbol);
  if (snap.marketCondition !== "SIDEWAYS") return { blocked: false, marketCondition: "TRENDING" };

  if (score < SIDEWAYS_MIN_SCORE) {
    return { blocked: true, reason: "sideways_min_score", marketCondition: "SIDEWAYS" };
  }

  // Reduce alert flow by ~50% while chop persists.
  if (alertsSentToday % 2 === 1) {
    return { blocked: true, reason: "sideways_alert_throttle", marketCondition: "SIDEWAYS" };
  }

  const ext = orbExtensionPct(trade);
  if (ext < SIDEWAYS_MIN_ORB_EXTENSION) {
    return { blocked: true, reason: "sideways_weak_orb_extension", marketCondition: "SIDEWAYS" };
  }

  const orbHigh = Number(trade.openingHigh ?? 0);
  const orbLow = Number(trade.openingLow ?? 0);
  if (orbHigh > 0 && orbLow > 0) {
    const bars = await getRecentFiveMinuteBars(trade.symbol, 60);
    const conf = hasTwoClosedBarsOutsideOrb(bars, trade.optionType, orbHigh, orbLow);
    if (!conf.ok) {
      return { blocked: true, reason: "sideways_orb_not_held_2_candles", marketCondition: "SIDEWAYS" };
    }
    if (conf.snappedBack) {
      return { blocked: true, reason: "sideways_orb_snapback", marketCondition: "SIDEWAYS" };
    }
  }

  return { blocked: false, marketCondition: "SIDEWAYS" };
}

async function fetchAndLockRealOrb(): Promise<number> {
  const etDate = getOrbFetchDate();
  const start = etWallTimeToUtcMs(etDate, 9, 25);
  const end = etWallTimeToUtcMs(etDate, 10, 35);
  let locked = 0;
  for (const symbol of SYMBOLS) {
    if (lockedOrbHigh[symbol]) continue;
    try {
      const params = new URLSearchParams({
        symbol: symbol.toUpperCase(),
        periodType: "day",
        period: "1",
        frequencyType: "minute",
        frequency: "1",
        needExtendedHoursData: "false",
        startDate: String(start),
        endDate: String(end),
      });
      const data = await fetchSchwabJsonAnyUser(`/marketdata/v1/pricehistory?${params.toString()}`);
      const candles = (data?.candles ?? data?.results) as Array<{ datetime?: number; t?: number; high?: number; h?: number; low?: number; l?: number }> | undefined;
      if (!candles?.length) continue;
      // Opening range: first 15 min — 9:30–9:45 ET (bars 9:30, 9:31, … 9:44)
      const orbBars = candles.filter((b: any) => {
        const tms = normalizeSchwabCandleTimeMs(Number(b.datetime ?? b.t ?? 0));
        if (!Number.isFinite(tms)) return false;
        const { hour, minute } = getEtHourMinute(tms);
        return hour === 9 && minute >= 30 && minute < 45;
      });
      if (orbBars.length > 0) {
        const orbH = Math.max(...orbBars.map((b: any) => Number(b.high ?? b.h)));
        const orbL = Math.min(...orbBars.map((b: any) => Number(b.low ?? b.l)));
        if (orbL < orbH) {
          lockedOrbHigh[symbol] = orbH;
          lockedOrbLow[symbol]  = orbL;
          locked++;
        }
      }
      await sleep(150);
    } catch {}
  }
  if (locked > 0) console.log(`📐 ORB locked from Schwab for ${locked} symbols (first 15 min: 9:30–9:45 ET)`);
  return locked;
}

async function updateRealPriceState(): Promise<void> {
  const minutesSinceOpen = getMarketMinutesSinceOpen();
  if (minutesSinceOpen < 0) return;

  const prices = await fetchLivePrices();

  for (const symbol of SYMBOLS) {
    const price = prices[symbol];
    const open = sessionOpenPrices[symbol];
    if (!price || !open) continue;

    // Track session high/low from real prices
    realSessHigh[symbol] = Math.max(realSessHigh[symbol] ?? open, price);
    realSessLow[symbol]  = Math.min(realSessLow[symbol] ?? open, price);
  }

  // Lock ORB from Schwab 1m history (9:30–9:45 ET). Keep retrying for symbols
  // that are not locked yet.
  if (minutesSinceOpen >= 15) {
    try {
      const updated = await fetchAndLockRealOrb();
      logScannerInfra("ORB_UPDATES", { updatedSymbols: updated, lockedSymbols: Object.keys(lockedOrbHigh).length });
      realOrbFetched = Object.keys(lockedOrbHigh).length >= SYMBOLS.length;
    } catch (err) {
      logScannerInfra("ORB_UPDATE_FAILED", {
        error: err instanceof Error ? err.message : String(err),
        lockedSymbols: Object.keys(lockedOrbHigh).length,
      });
    }
  }

  // Safety fallback: if Schwab ORB is still unavailable for a symbol, use
  // session range from live prices for that symbol only so scanning does not stall.
  // Never overrides already-locked ORB values.
  if (minutesSinceOpen >= 15) {
    for (const symbol of SYMBOLS) {
      if (lockedOrbHigh[symbol] && lockedOrbLow[symbol]) continue;
      const h = realSessHigh[symbol];
      const l = realSessLow[symbol];
      const open = sessionOpenPrices[symbol];
      if (!h || !l || !open) continue;
      const orbH = Math.max(h, open * 1.001);
      const orbL = Math.min(l, open * 0.999);
      if (orbH > orbL) {
        lockedOrbHigh[symbol] = orbH;
        lockedOrbLow[symbol] = orbL;
      }
    }
  }

  // Update consecutive-tick breakout counters from real prices
  for (const symbol of SYMBOLS) {
    const orbH = lockedOrbHigh[symbol];
    const orbL = lockedOrbLow[symbol];
    const p = prices[symbol];
    if (!orbH || !orbL || !p) continue;
    if (p > orbH) {
      ticksAboveOrb[symbol] = (ticksAboveOrb[symbol] ?? 0) + 1;
      ticksBelowOrb[symbol] = 0;
    } else if (p < orbL) {
      ticksBelowOrb[symbol] = (ticksBelowOrb[symbol] ?? 0) + 1;
      ticksAboveOrb[symbol] = 0;
    } else {
      ticksAboveOrb[symbol] = 0;
      ticksBelowOrb[symbol] = 0;
    }
  }
}

// ---------------------------------------------------------------------------
// Scanner Logic — 5 filters total (ORB, Γ, V/OI, $$$, BLK), require >= 3/5.
// Thresholds: @shared/scanner-filters
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Trade generator — only emits a trade when at least 3 of 5 conditions are satisfied.
// Tries up to MAX_ATTEMPTS candidates per interval; skips cycle if none qualify.
// ---------------------------------------------------------------------------
const MAX_ATTEMPTS = 20;

// Quality thresholds — compromise between strict backtest settings and the
// more active behavior you liked this morning.
const MIN_DELTA        = 0.40;
const MIN_DTE          = 3;
const MAX_DTE          = 7;
const MAX_IV           = 0.60;
const MIN_PREMIUM      = 0.30;
const MIN_PREMIUM_RELAXED = 0.25;
const PREFERRED_MAX_PREMIUM = 1.00;
const MAX_PREMIUM      = 1.20;
const MIN_CONTRACT_VOLUME = 700;
const MIN_CONTRACT_OI = 150;
const MIN_ATM_DISTANCE = 0.01;
const MAX_ATM_DISTANCE = 0.03;
const MIN_STOCK_PRICE  = 25.00;
const MIN_BREAKOUT_PCT = 0.005;
let lastScannerDiagLogAt = 0;
let scannerRankDiagEtDate = "";
let lastScannerHealthLogAt = 0;
const SCANNER_HEALTH_LOG_MS = 120_000;
let putPathDiagnosticsCyclesRemaining = 1;
let scannerIterationDiagnosticsCyclesRemaining = 1;
// Throttle for the MEMORY_PRESSURE warning emitted from /api/scanner/health.
// Without throttling, a sustained pressure event would flood logs (the panel
// polls every 10s).
let lastMemoryPressureLogAt = 0;
const scannerDiagnostics: {
  lastRunAt: number;
  activeSymbols: number;
  blocked: Record<string, number>;
  lastOutcome: "no_active_symbols" | "blocked" | "qualified" | "rank_blocked" | "capital_blocked";
  lastQualifiedTrade: null | { symbol: string; optionType: string; premium: number; expirationDate: string; strikePrice: number; at: number };
  rank: {
    qualifiedCandidates: number;
    blockedByRank: number;
    blockedReasonCounts: Record<string, number>;
    lastBlockReason: string | null;
    lastScore: number | null;
    lastLabel: string | null;
    sentTodayAtLastDecision: number | null;
    floorAtLastDecision: number | null;
    bufferSize: number;
    bufferMaxScore: number | null;
    bufferMaxCapacity: number | null;
    capitalUsedUsd: number | null;
    capitalRemainingUsd: number | null;
    lastTradeCostUsd: number | null;
    lastCapitalReason: string | null;
  };
} = {
  lastRunAt: 0,
  activeSymbols: 0,
  blocked: {},
  lastOutcome: "blocked",
  lastQualifiedTrade: null,
  rank: {
    qualifiedCandidates: 0,
    blockedByRank: 0,
    blockedReasonCounts: {},
    lastBlockReason: null,
    lastScore: null,
    lastLabel: null,
    sentTodayAtLastDecision: null,
    floorAtLastDecision: null,
    bufferSize: 0,
    bufferMaxScore: null,
    bufferMaxCapacity: null,
    capitalUsedUsd: null,
    capitalRemainingUsd: null,
    lastTradeCostUsd: null,
    lastCapitalReason: null,
  },
};

function bumpRankBlockReason(reason: string | null | undefined): void {
  if (!reason) return;
  const k = String(reason);
  scannerDiagnostics.rank.blockedReasonCounts[k] =
    (scannerDiagnostics.rank.blockedReasonCounts[k] ?? 0) + 1;
}

// Rolling sample of buffer→emit delays (ms) for the diagnostics panel.
const alertEmitDelaySamplesMs: number[] = [];
const ALERT_DELAY_SAMPLE_MAX = 50;
function recordAlertEmitDelayMs(ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  alertEmitDelaySamplesMs.push(ms);
  while (alertEmitDelaySamplesMs.length > ALERT_DELAY_SAMPLE_MAX) {
    alertEmitDelaySamplesMs.shift();
  }
}
function getAlertEmitDelayStatsMs(): { avg: number | null; p50: number | null; p95: number | null; samples: number } {
  const n = alertEmitDelaySamplesMs.length;
  if (n === 0) return { avg: null, p50: null, p95: null, samples: 0 };
  const sorted = [...alertEmitDelaySamplesMs].sort((a, b) => a - b);
  const avg = sorted.reduce((a, b) => a + b, 0) / n;
  const idx50 = Math.min(n - 1, Math.floor(n * 0.5));
  const idx95 = Math.min(n - 1, Math.floor(n * 0.95));
  return { avg: Math.round(avg), p50: sorted[idx50] ?? null, p95: sorted[idx95] ?? null, samples: n };
}

// ── MARKET REGIME DETECTOR ──────────────────────────────────────────────────
// Computes the average intraday drift across all priced symbols vs. session open.
// BULL  = avg > +band → only CALL alerts fire
// BEAR  = avg < -band → only PUT alerts fire
// NEUTRAL = in between → both directions allowed (band 0.5% vs old 0.2% → more time in NEUTRAL, more alerts)
function getMarketRegime(): "BULL" | "BEAR" | "NEUTRAL" {
  const tracked = SYMBOLS.filter(s => sessionOpenPrices[s] > 0 && livePrices[s]);
  if (tracked.length === 0) return "NEUTRAL";
  const drifts = tracked.map(s => (livePrices[s] - sessionOpenPrices[s]) / sessionOpenPrices[s]);
  const avg = drifts.reduce((a, b) => a + b, 0) / drifts.length;
  const band = 0.005;
  if (avg < -band) return "BEAR";
  if (avg > band) return "BULL";
  return "NEUTRAL";
}

function scannerFilterHits(c: OptionChainContract): number {
  return alertFilterHitCount({
    orbBreakout: true,
    gamma: c.gamma ?? 0,
    volume: c.volume ?? 0,
    openInterest: c.openInterest ?? 0,
    premium: c.premium ?? 0,
  });
}

function failedScannerConditions(c: OptionChainContract): string[] {
  const out: string[] = [];
  if (!(c.gamma >= COND_GAMMA_MIN)) out.push("highGamma");
  if (!contractPassesVolOiFilter(c)) out.push("highVolOI");
  if (!((c.volume * c.premium * 100) >= COND_NOTIONAL_MIN)) out.push("highNotional");
  if (!(c.volume >= COND_BLOCK_MIN)) out.push("blockTrade");
  return out;
}

function dteFromNow(expirationDate: string): number {
  const ms = Date.parse(`${expirationDate}T20:00:00Z`) - Date.now();
  return Number.isFinite(ms) ? Math.floor(ms / 86400000) : -1;
}

function contractDte(c: OptionChainContract): number {
  if (Number.isFinite(c.daysToExpiration)) return Math.floor(c.daysToExpiration);
  return dteFromNow(c.expirationDate);
}

async function hasMomentumConfirmation(
  symbol: string,
  optionType: "CALL" | "PUT",
  orbHigh: number,
  orbLow: number,
): Promise<boolean> {
  const bars = await getRecentFiveMinuteBars(symbol, 20);
  if (bars.length < 2) return false;
  const last = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const holdBuffer = 0.0005; // 0.05%
  if (optionType === "CALL") {
    const held = prev.close > orbHigh * (1 + holdBuffer) && last.close > orbHigh * (1 + holdBuffer);
    const reversal = last.low <= orbHigh;
    return held && !reversal;
  }
  const held = prev.close < orbLow * (1 - holdBuffer) && last.close < orbLow * (1 - holdBuffer);
  const reversal = last.high >= orbLow;
  return held && !reversal;
}

async function getLossStreakPauseRemainingMs(nowMs: number): Promise<number> {
  const rows = await db
    .select({
      pnlPct: backtestPositions.pnlPct,
      exitTime: backtestPositions.exitTime,
    })
    .from(backtestPositions)
    .where(eq(backtestPositions.status, "CLOSED"))
    .orderBy(desc(backtestPositions.exitTime))
    .limit(3);
  if (rows.length < 3) return 0;
  const allLosses = rows.every((r) => Number(r.pnlPct) < 0 && r.exitTime);
  if (!allLosses) return 0;
  const latestLossMs = new Date(String(rows[0].exitTime)).getTime();
  if (!Number.isFinite(latestLossMs) || latestLossMs <= 0) return 0;
  return Math.max(0, 60 * 60 * 1000 - (nowMs - latestLossMs));
}

function pickContractForAlert(qualifying: OptionChainContract[], spot: number): OptionChainContract {
  const scored = qualifying.map((c) => {
    const hits = scannerFilterHits(c);
    const premium = Number(c.premium ?? 0);
    const atmDist = Math.abs((c.strikePrice - spot) / Math.max(spot, 1));
    const premiumPenalty =
      premium < MIN_PREMIUM ? (MIN_PREMIUM - premium) * 2 :
      premium > MAX_PREMIUM ? (premium - MAX_PREMIUM) * 5 :
      premium > PREFERRED_MAX_PREMIUM ? (premium - PREFERRED_MAX_PREMIUM) :
      0;
    const distancePenalty =
      atmDist < MIN_ATM_DISTANCE ? (MIN_ATM_DISTANCE - atmDist) * 10 :
      atmDist > MAX_ATM_DISTANCE ? (atmDist - MAX_ATM_DISTANCE) * 10 :
      0;
    return {
      c,
      hits,
      premium,
      premiumPenalty,
      distancePenalty,
      atmDist,
      notional: (c.volume ?? 0) * premium * 100,
    };
  });
  scored.sort((a, b) => {
    if (a.premiumPenalty !== b.premiumPenalty) return a.premiumPenalty - b.premiumPenalty;
    if (a.distancePenalty !== b.distancePenalty) return a.distancePenalty - b.distancePenalty;
    if (b.hits !== a.hits) return b.hits - a.hits;
    if (Math.abs(a.atmDist - b.atmDist) > 0.0001) return a.atmDist - b.atmDist;
    if (Math.abs(a.notional - b.notional) > 1) return b.notional - a.notional;
    return (b.c.gamma ?? 0) - (a.c.gamma ?? 0);
  });
  return scored[0]?.c ?? qualifying[0];
}

// === CONTROLLED FALLBACK SYSTEM (GLOBAL SCOPE) ===
// These variables must be defined before generateQualifiedTrade to be accessible

let lastAlertTimestamp: number | null = null;
let fallbackAlertsThisHour: number = 0;
let fallbackModeActive: boolean = false;
let currentHourKey: string = "";
let signalsRejectedCount: number = 0;
const SAME_SYMBOL_ALERT_COOLDOWN_MS = 60 * 60 * 1000;
const sameSymbolAlertCooldownUntilMs = new Map<string, number>();

// Fallback mode configuration
const ALERT_DROUGHT_THRESHOLD_MS = 90 * 60 * 1000; // 90 minutes
const MAX_FALLBACK_ALERTS_PER_HOUR = 3;
const CRITICAL_CONDITIONS = ["orbBreakout", "gamma", "volume"]; // These can't be missing in fallback mode

function shouldAcceptFallbackAlert(filterHits: number, failedConditions: string[]): boolean {
  try {
    if (!fallbackModeActive) return false;
    if (filterHits < 4) return false; // Must have at least 4/5
    if (fallbackAlertsThisHour >= MAX_FALLBACK_ALERTS_PER_HOUR) return false;
    
    // Check if missing condition is critical
    const missingConditions = failedConditions.filter(cond => !CRITICAL_CONDITIONS.includes(cond));
    return missingConditions.length > 0; // At least one non-critical condition can be missing
  } catch (err) {
    console.error("Fallback logic error:", err);
    return false; // fail-safe: never crash system
  }
}

// === CHEAPER CONTRACT PRIORITIZATION FOR FALLBACK MODE ===
function pickCheaperContractForFallback(qualifying: OptionChainContract[], S: number): OptionChainContract {
  try {
    // In fallback mode, prioritize cheaper contracts to reduce risk
    return qualifying
      .filter(c => c.premium <= PREFERRED_MAX_PREMIUM) // Prefer cheaper premium
      .sort((a, b) => {
        // Primary sort: lower premium
        const premiumDiff = a.premium - b.premium;
        if (Math.abs(premiumDiff) > 0.01) return premiumDiff;
        
        // Secondary sort: closer to ATM (for better delta)
        const aDist = Math.abs(a.strikePrice - S);
        const bDist = Math.abs(b.strikePrice - S);
        return aDist - bDist;
      })[0] || qualifying[0]; // Fallback to original if no cheaper options
  } catch (err) {
    console.error("Error picking cheaper contract for fallback:", err);
    return qualifying[0]; // fail-safe: return original
  }
}

async function generateQualifiedTrade() {
  scannerDiagnostics.lastRunAt = Date.now();
  const now = Date.now();
  const candidatesThisTick: Array<{ symbol: string; contracts: number }> = [];
  const cooldownCutoff = new Date(now - ALERT_COOLDOWN_MS);
  let symbolsInCooldown = new Set<string>();
  let cooldownLastEmitBySymbol = new Map<string, number>();
  try {
    const cooldownRows = await db
      .select({
        symbol: optionTrades.symbol,
        optionType: optionTrades.optionType,
        lastTs: max(optionTrades.timestamp),
      })
      .from(optionTrades)
      .where(and(gt(optionTrades.timestamp, cooldownCutoff), optionTradeIsVisible()))
      .groupBy(optionTrades.symbol, optionTrades.optionType);
    cooldownLastEmitBySymbol = new Map(
      cooldownRows.map((r) => [
        `${String(r.symbol).toUpperCase()}_${String(r.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL"}`,
        new Date(r.lastTs as Date).getTime(),
      ]),
    );
    symbolsInCooldown = new Set(cooldownRows.map((r) =>
      `${String(r.symbol).toUpperCase()}_${String(r.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL"}`,
    ));
  } catch (e) {
    console.error("Alert cooldown DB query failed:", e);
    for (const s of SYMBOLS) {
      if (lastAlertTime[s] && now - lastAlertTime[s] < ALERT_COOLDOWN_MS) {
        const fallbackDirection = String(lastAlertDirection[s] ?? "CALL").toUpperCase().startsWith("P") ? "PUT" : "CALL";
        symbolsInCooldown.add(`${s}_${fallbackDirection}`);
      }
    }
  }

  const activeSymbols = SYMBOLS.filter(s => lockedOrbHigh[s] && lockedOrbLow[s]);
  scannerDiagnostics.activeSymbols = activeSymbols.length;
  logScannerInfra("ACTIVE_SYMBOL_COUNT", { count: activeSymbols.length });
  if (activeSymbols.length === 0) {
    scannerDiagnostics.lastOutcome = "no_active_symbols";
    scannerDiagnostics.blocked = { noActiveSymbols: 1 };
    if (Date.now() % 60000 < 20000) console.log("⚠️ generateQualifiedTrade: 0 active symbols (ORB not locked or no prices)");
    return null;
  }

  for (const k of Object.keys(callNotionalBySymbol)) delete callNotionalBySymbol[k];
  for (const k of Object.keys(putNotionalBySymbol)) delete putNotionalBySymbol[k];

  // Fair scan order: prioritize symbols that have waited longest since their last alert (including never),
  // then rotate starting index so the same "AAPL-first" tie does not starve the rest indefinitely.
  const sortedActive = [...activeSymbols].sort((a, b) => {
    const ta = lastAlertTime[a] ?? 0;
    const tb = lastAlertTime[b] ?? 0;
    if (ta !== tb) return ta - tb;
    return a.localeCompare(b);
  });
  const nAct = sortedActive.length;
  const rot = nAct > 0 ? scannerRotationCursor % nAct : 0;
  scannerRotationCursor++;
  const symbolScanOrder =
    nAct === 0 ? [] : [...sortedActive.slice(rot), ...sortedActive.slice(0, rot)];
  logScannerInfra("ACTIVE_SYMBOLS_PROCESSED", { planned: symbolScanOrder.length });
  console.warn("SYMBOL_LOOP", symbolScanOrder.length);
  console.warn("SCANNER_TICK", {
    time: Date.now(),
    symbolsProcessed: symbolScanOrder.length,
  });
  const recentAlertCutoff = new Date(now - 90 * 60 * 1000);
  let recentAlerts = 0;
  try {
    const [recentCount] = await db
      .select({ c: sql<number>`count(*)::int` })
      .from(optionTrades)
      .where(and(gt(optionTrades.timestamp, recentAlertCutoff), optionTradeIsVisible()));
    recentAlerts = Number(recentCount?.c ?? 0);
  } catch {
    recentAlerts = 0;
  }
  const dynamicMinPremium = recentAlerts < 2 ? MIN_PREMIUM_RELAXED : MIN_PREMIUM;
  const blocked = {
    noBar: 0,
    insideOrb: 0,
    cooldown: 0,
    directionLock: 0,
    regime: 0,
    minStock: 0,
    noContracts: 0,
    noQualifying: 0,
    imbalance: 0,
    finalGate: 0,
    dte: 0,
    zeroDte: 0,
    liquidity: 0,
    atmDistance: 0,
    premium: 0,
    momentum: 0,
  };
  let callCandidatesThisCycle = 0;
  let putCandidatesThisCycle = 0;
  const putDiagThisCycle = putPathDiagnosticsCyclesRemaining > 0;
  const iterationDiagThisCycle = scannerIterationDiagnosticsCyclesRemaining > 0;
  if (putDiagThisCycle) {
    console.warn("PUT_DIAGNOSTICS_CYCLE_START", { at: new Date().toISOString() });
  }
  if (iterationDiagThisCycle) {
    console.warn("SCANNER_SYMBOL_TOTAL", { total: symbolScanOrder.length });
  }

  let selectedTradeForCycle: {
    symbol: string;
    strikePrice: string;
    expirationDate: string;
    optionType: "CALL" | "PUT";
    volume: number;
    openInterest: number;
    impliedVolatility: string;
    gamma: string;
    premium: string;
    tradeType: "BUY" | "SELL";
    stockPrice: string;
    openingHigh: string;
    openingLow: string;
    filterHits: number;
  } | null = null;

  for (const symbol of symbolScanOrder) {
    const scanStatus = {
      symbol,
      callsChecked: false,
      putsChecked: false,
      orbEvaluated: false,
      contractsParsed: 0,
    };
    if (iterationDiagThisCycle) {
      console.warn("SCANNER_SYMBOL_BEGIN", symbol);
    }
    console.warn("SYMBOL_SCAN_START", { symbol });
    console.warn("PROCESSING_SYMBOL", symbol);
    console.warn("SCAN_PASS", symbol);
    try {

    // ── ORB GATE: already guaranteed by activeSymbols filter above ──
    const orbHigh = lockedOrbHigh[symbol]!;
    const orbLow  = lockedOrbLow[symbol]!;

    // ── PRICE GATE: prefer last CLOSED 5m bar; if Schwab returns none but spot is valid, use spot as OHLC (ORB already locked).
    let lastClosedBar = await getLastFiveMinuteBar(symbol);
    let S: number | undefined = livePrices[symbol];
    if (!Number.isFinite(S) || S == null || S <= 0) {
      const fetched = await fetchPriceForSymbol(symbol);
      if (fetched != null && fetched > 0) {
        livePrices[symbol] = fetched;
        S = fetched;
      }
    }
    if (!lastClosedBar && Number.isFinite(S) && S != null && S > 0) {
      lastClosedBar = { close: S, high: S, low: S };
    }
    if (!lastClosedBar) { blocked.noBar++; continue; }
    if (!Number.isFinite(S) || S == null || S <= 0) {
      blocked.noBar++;
      continue;
    }
    const close5m = lastClosedBar.close;
    const high5m = lastClosedBar.high;
    const low5m = lastClosedBar.low;
    scanStatus.orbEvaluated = true;
    if (iterationDiagThisCycle) {
      const hasOpeningRange = Number.isFinite(orbHigh) && Number.isFinite(orbLow) && orbHigh > orbLow;
      const aboveOrb = hasOpeningRange && (close5m > orbHigh || high5m > orbHigh);
      const belowOrb = hasOpeningRange && (close5m < orbLow || low5m < orbLow);
      const insideRange = hasOpeningRange && !aboveOrb && !belowOrb;
      console.warn("ORB_STATUS", {
        ticker: symbol,
        hasOpeningRange,
        aboveOrb,
        belowOrb,
        insideRange,
      });
    }

    let isCall: boolean;
    let breakPct: number;

    const callLevel = orbHigh;
    const putLevel = orbLow;
    // Use wick or close — requiring only the 5m *close* outside ORB suppressed most real breakouts.
    const callBreakout = close5m > callLevel || high5m > callLevel;
    const putBreakout = close5m < putLevel || low5m < putLevel;
    scanStatus.callsChecked = true;
    scanStatus.putsChecked = true;

    if (callBreakout && !putBreakout) {
      isCall = true;
      breakPct = Math.max(
        (close5m - orbHigh) / orbHigh,
        (high5m - orbHigh) / orbHigh,
      );
    } else if (putBreakout && !callBreakout) {
      isCall = false;
      if (putDiagThisCycle) {
        console.warn("PUT_SCAN_TRIGGER", { symbol, close5m, low5m, putLevel });
      }
      breakPct = Math.max(
        (orbLow - close5m) / orbLow,
        (orbLow - low5m) / orbLow,
      );
    } else if (callBreakout && putBreakout) {
      const up = Math.max((high5m - orbHigh) / orbHigh, (close5m - orbHigh) / orbHigh);
      const dn = Math.max((orbLow - low5m) / orbLow, (orbLow - close5m) / orbLow);
      if (up >= dn) {
        isCall = true;
        breakPct = up;
      } else {
        isCall = false;
        breakPct = dn;
      }
    } else {
      blocked.insideOrb++;
      // bypass ORB for test
      // if (!orbBreakout) return;
      isCall = close5m >= (orbHigh + orbLow) / 2;
      breakPct = 0;
    }

    // Primary ORB signal is the last closed 5m breakout candle.
    // Keep a loose live spot sanity check only to reject fully reversed moves,
    // not tiny re-tests that were suppressing valid alerts.
    const ORB_REVERSAL_TOL = 0.0025; // 0.25%
    if (isCall) {
      const reversed = S < orbHigh * (1 - ORB_REVERSAL_TOL);
      if (reversed) { blocked.insideOrb++; continue; }
    } else {
      const reversed = S > orbLow * (1 + ORB_REVERSAL_TOL);
      if (reversed) { blocked.insideOrb++; continue; }
    }

    // DIRECTIONAL LOCK: if the last alert on this symbol was in the opposite direction
    // within the past 15 minutes, skip. Prevents CALL then PUT on same stock within
    // one trend window (the DIS CALL→PUT pattern that drove today's losses).
    const lastDir = lastAlertDirection[symbol];
    const thisDir: "CALL" | "PUT" = isCall ? "CALL" : "PUT";
    if (lastDir && lastDir !== thisDir && lastAlertTime[symbol] && now - lastAlertTime[symbol] < DIRECTION_LOCK_MS) { blocked.directionLock++; continue; }

    if (!Number.isFinite(breakPct)) continue;

    // Regime filter: BULL→CALL only, BEAR→PUT only, NEUTRAL→both (optional bypass via env).
    const regime = SCANNER_IGNORE_MARKET_REGIME ? ("NEUTRAL" as const) : getMarketRegime();
    if (regime === "BULL" && !isCall) { blocked.regime++; continue; }
    if (regime === "BEAR" && isCall) { blocked.regime++; continue; }

    const minStock = symbol === "APP" ? 15 : MIN_STOCK_PRICE;
    if (close5m < minStock) { blocked.minStock++; continue; }

    const optionType: "CALL" | "PUT" = isCall ? "CALL" : "PUT";
    const cooldownKey = `${String(symbol).toUpperCase()}_${optionType}`;
    // Per-symbol+direction cooldown from DB (any strike/expiry) — survives multi-instance and restarts.
    if (symbolsInCooldown.has(cooldownKey)) {
      blocked.cooldown++;
      const lastTs = cooldownLastEmitBySymbol.get(cooldownKey);
      if (lastTs !== undefined) {
        const remainMin = Math.max(1, Math.ceil((ALERT_COOLDOWN_MS - (now - (lastTs ?? now))) / 60_000));
        logSymbolCooldownSkip(cooldownKey, remainMin, "scanner");
        console.warn("SYMBOL_SKIPPED_COOLDOWN", { symbol, direction: optionType, cooldownKey, remainingMinutes: remainMin });
      }
      continue;
    }
    if (optionType === "CALL") callCandidatesThisCycle++;
    else putCandidatesThisCycle++;

    // ── LIVE OPTION FLOW: Schwab option chains (includeQuotes=true) ──
    const { expGte, expLte } = getSnapshotExpirationRange();

    let contracts: OptionChainContract[] = [];
    try {
      contracts = await fetchSchwabOptionChain(symbol, isCall ? "call" : "put", expGte, expLte);
      scannerSuccessfulChainFetches += 1;
      logScannerInfra("SUCCESSFUL_CHAIN_FETCHES", { total: scannerSuccessfulChainFetches, symbol });
      if (iterationDiagThisCycle) console.warn("CHAIN_FETCH_SUCCESS", symbol);
      if (!isCall && putDiagThisCycle) {
        console.warn("PUT_CHAIN_FETCHED", { symbol, contractCount: contracts.length });
        console.warn("PUT_CONTRACTS_PARSED", { symbol, parsed: contracts.length });
      }
      scanStatus.contractsParsed = contracts.length;
    } catch (e) {
      scannerFailedChainFetches += 1;
      logScannerInfra("FAILED_CHAIN_FETCHES", {
        total: scannerFailedChainFetches,
        symbol,
        error: e instanceof Error ? e.message : String(e),
      });
      if (iterationDiagThisCycle) console.warn("CHAIN_FETCH_FAILED", symbol);
      if (Date.now() % 90000 < 5000) console.log(`⚠️ Schwab option chain fetch failed ${symbol}:`, String(e));
      blocked.noContracts++;
      continue;
    }
    console.warn("CANDIDATE_CHECK", {
      symbol,
      contracts: contracts.length,
    });
    candidatesThisTick.push({ symbol, contracts: contracts.length });
    console.warn("DATA_CHECK", {
      symbol,
      hasPrice: Number.isFinite(S) && S > 0,
      hasChain: contracts?.length > 0,
    });
    console.warn("CHAIN_LENGTH", {
      symbol,
      contracts: contracts.length,
    });
    console.warn("CHAIN_CHECK", {
      symbol,
      contracts: contracts.length,
    });
    const rawCandidate = contracts[0];
    console.warn("RAW_CANDIDATE", {
      symbol,
      premium: rawCandidate?.premium ?? null,
      gamma: rawCandidate?.gamma ?? null,
      volume: rawCandidate?.volume ?? null,
      oi: rawCandidate?.openInterest ?? null,
    });

    if (contracts.length === 0 && Date.now() % 90000 < 5000) {
      console.log(`⚠️ BREAKOUT ${symbol} ${optionType} — 0 contracts (Schwab chain)`);
    }

    // Contract selection guardrails (signal logic unchanged): 3-7 DTE, no 0DTE, budget-friendly premium.
    const basicOk = (c: OptionChainContract) =>
      c.premium >= dynamicMinPremium && c.premium <= MAX_PREMIUM &&
      contractDte(c) >= MIN_DTE && contractDte(c) <= MAX_DTE &&
      Math.abs(c.strikePrice - S) / S >= MIN_ATM_DISTANCE &&
      Math.abs(c.strikePrice - S) / S <= MAX_ATM_DISTANCE &&
      c.volume >= MIN_CONTRACT_VOLUME &&
      c.openInterest >= MIN_CONTRACT_OI &&
      c.impliedVolatility <= MAX_IV && c.impliedVolatility >= 0.05;

    // Keep existing condition calculation exactly the same; strict enforcement is applied at final gate.
    const qualifying = contracts.filter((c) => {
      const dte = contractDte(c);
      if (dte === 0) {
        blocked.zeroDte++;
        return false;
      }
      if (dte < MIN_DTE || dte > MAX_DTE) {
        blocked.dte++;
        return false;
      }
      if (c.premium < dynamicMinPremium || c.premium > MAX_PREMIUM) {
        blocked.premium++;
        return false;
      }
      const atmDist = Math.abs(c.strikePrice - S) / S;
      if (atmDist < MIN_ATM_DISTANCE || atmDist > MAX_ATM_DISTANCE) {
        blocked.atmDistance++;
        return false;
      }
      if (c.volume < MIN_CONTRACT_VOLUME || c.openInterest < MIN_CONTRACT_OI) {
        blocked.liquidity++;
        return false;
      }
      if (!basicOk(c)) return false;
      const score = {
        orb: true,
        highGamma:  c.gamma >= COND_GAMMA_MIN,
        highVolOI:  contractPassesVolOiFilter(c),
        highNotional: (c.volume * c.premium * 100) >= COND_NOTIONAL_MIN,
        blockTrade: c.volume >= COND_BLOCK_MIN,
      };
      return conditionsMet(score);
    });

    if (qualifying.length === 0) {
      if (!isCall && putDiagThisCycle) {
        console.warn("PUT_FILTER_FAIL_REASON", {
          symbol,
          contracts: contracts.length,
          blockedSnapshot: { ...blocked },
        });
      }
      console.warn("FILTER_FAIL", {
        symbol,
        gamma: rawCandidate?.gamma ?? null,
        volume: rawCandidate?.volume ?? null,
        oi: rawCandidate?.openInterest ?? null,
        notional:
          rawCandidate &&
          Number.isFinite(rawCandidate.volume) &&
          Number.isFinite(rawCandidate.premium)
            ? rawCandidate.volume * rawCandidate.premium * 100
            : null,
        premium: rawCandidate?.premium ?? null,
      });
      blocked.noQualifying++;
      if (Date.now() % 90000 < 5000 && contracts.length > 0) {
        let failGamma = 0, failVolOI = 0, failNotional = 0, failBlock = 0;
        for (const c of contracts) {
          const g  = c.gamma ?? 0;
          const v  = c.volume ?? 0;
          const prem = c.premium ?? 0;
          const notional = v * prem * 100;
          if (g < COND_GAMMA_MIN) failGamma++;
          if (!contractPassesVolOiFilter(c)) failVolOI++;
          if (notional < COND_NOTIONAL_MIN) failNotional++;
          if (v < COND_BLOCK_MIN) failBlock++;
        }
        console.log(
          `⚠️ FLOW REJECT ${symbol} ${optionType} — ${contracts.length} contracts, 0 passed filters`,
          {
            dteRange: `${MIN_DTE}-${MAX_DTE}`,
            premiumTarget: `${dynamicMinPremium.toFixed(2)}-${PREFERRED_MAX_PREMIUM.toFixed(2)} hardMax=${MAX_PREMIUM.toFixed(2)}`,
            atmDistanceRange: `${(MIN_ATM_DISTANCE * 100).toFixed(1)}%-${(MAX_ATM_DISTANCE * 100).toFixed(1)}%`,
            minVolume: MIN_CONTRACT_VOLUME,
            minOpenInterest: MIN_CONTRACT_OI,
            gammaMin: COND_GAMMA_MIN,
            volOIMustExceedOI: true,
            volOIMinAbsVol: COND_VOL_OI_MIN_ABS_VOL,
            volOIMinAbsOI: COND_VOL_OI_MIN_ABS_OI,
            notionalMin: COND_NOTIONAL_MIN,
            blockMin: COND_BLOCK_MIN,
            failGamma,
            failVolOI,
            failNotional,
            failBlock,
          },
        );
      }
      continue;
    }

    // Hard live-alert requirement: public/live alerts must be 5/5 only.
    const withHits = qualifying.map((c) => ({
      c,
      hits: alertFilterHitCount({
        orbBreakout: true,
        gamma: c.gamma,
        volume: c.volume,
        openInterest: c.openInterest,
        premium: c.premium,
      }),
    }));
    const fiveHits = withHits.filter((x) => x.hits >= LIVE_ALERT_FILTER_HITS_REQUIRED);
    if (fiveHits.length === 0) {
      blocked.finalGate++;
      signalsRejectedCount++;
      const bestHits = withHits.reduce((m, x) => Math.max(m, x.hits), 0);
      console.warn(`BLOCKED ALERT ${symbol} ${optionType} - reason=require_5_of_5 got_best=${bestHits}/5`);
      continue;
    }
    // Too-strict fallback within 5/5-only model: use the cheapest liquid 5/5 contract.
    const selectedBest = [...fiveHits]
      .sort((a, b) => {
        if (a.c.premium !== b.c.premium) return a.c.premium - b.c.premium;
        const liqA = Math.min(a.c.volume, a.c.openInterest);
        const liqB = Math.min(b.c.volume, b.c.openInterest);
        return liqB - liqA;
      })[0].c;
    if (!isCall && putDiagThisCycle) {
      console.warn("PUT_CANDIDATE_CREATED", {
        symbol,
        selectedContract: selectedBest.ticker,
        premium: selectedBest.premium,
        gamma: selectedBest.gamma,
        volume: selectedBest.volume,
        openInterest: selectedBest.openInterest,
      });
    }
    const finalHits = LIVE_ALERT_FILTER_HITS_REQUIRED;

    const originalCandidate = [...contracts]
      .sort((a, b) => Math.abs(a.strikePrice - S) - Math.abs(b.strikePrice - S))[0] ?? null;
    const selectedDte = contractDte(selectedBest);

    // Cooldown + direction are applied after a successful DB insert (live scanner).

    // Chains often omit greeks; quotes usually have gamma — persist for UI honesty (4/5 can skip γ).
    let gammaPersist = selectedBest.gamma;
    if (!Number.isFinite(gammaPersist) || gammaPersist <= 0) {
      try {
        const occ = buildOccTicker(symbol, selectedBest.strikePrice, selectedBest.expirationDate, optionType);
        const gQ = await fetchSchwabOptionGammaFromQuotes(occ);
        if (gQ != null && Number.isFinite(gQ) && gQ > 0) gammaPersist = gQ;
      } catch { /* ignore */ }
    }

    console.log(`✅ SELECTED CONTRACT ${symbol} ${optionType}`, {
      originalContract: originalCandidate?.ticker ?? null,
      originalPremium: originalCandidate ? Number(originalCandidate.premium.toFixed(2)) : null,
      originalDistancePct: originalCandidate ? Number((Math.abs(originalCandidate.strikePrice - S) / S * 100).toFixed(2)) : null,
      selectedContract: selectedBest.ticker,
      selectedStrike: Number(selectedBest.strikePrice.toFixed(2)),
      selectedExpirationDate: selectedBest.expirationDate,
      selectedDte: selectedDte,
      selectedPremium: Number(selectedBest.premium.toFixed(2)),
      selectedDistancePct: Number((Math.abs(selectedBest.strikePrice - S) / S * 100).toFixed(2)),
      filterHits: finalHits,
    });
    logScannerInfra("CANDIDATE_GENERATION_COUNTS", {
      symbolsWithCandidates: candidatesThisTick.length,
      symbol,
      contractsForSymbol: contracts.length,
    });
    if (iterationDiagThisCycle) {
      console.warn("CALL_CANDIDATES", callCandidatesThisCycle);
      console.warn("PUT_CANDIDATES", putCandidatesThisCycle);
      scannerIterationDiagnosticsCyclesRemaining = Math.max(0, scannerIterationDiagnosticsCyclesRemaining - 1);
    }

    if (!selectedTradeForCycle) {
      selectedTradeForCycle = {
      symbol,
      strikePrice:       selectedBest.strikePrice.toFixed(2),
      expirationDate:    selectedBest.expirationDate,
      optionType,
      volume:            selectedBest.volume,
      openInterest:      selectedBest.openInterest,
      impliedVolatility: selectedBest.impliedVolatility.toFixed(2),
      gamma:             gammaPersist.toFixed(4),
      premium:           selectedBest.premium.toFixed(2),
      tradeType:         isCall ? "BUY" : "SELL",
      stockPrice:        S.toFixed(2),
      openingHigh:       orbHigh.toFixed(2),
      openingLow:        orbLow.toFixed(2),
      filterHits:        finalHits,
      };
    }
    continue;
    } catch (err) {
      logScannerInfra("SYMBOL_PROCESSING_FAILED", {
        symbol,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    } finally {
      console.warn("SYMBOL_SCAN_COMPLETE", { symbol });
      if (iterationDiagThisCycle) {
        console.warn("SYMBOL_SCAN_STATUS", scanStatus);
      }
      if (iterationDiagThisCycle) {
        console.warn("SCANNER_SYMBOL_END", symbol);
      }
    }
  }

  if (now - lastScannerDiagLogAt > 60_000) {
    lastScannerDiagLogAt = now;
    console.log("ℹ️ Scanner blocked breakdown:", blocked);
  }
  scannerDiagnostics.lastOutcome = "blocked";
  scannerDiagnostics.blocked = { ...blocked };
  if (iterationDiagThisCycle) {
    console.warn("CALL_CANDIDATES", callCandidatesThisCycle);
    console.warn("PUT_CANDIDATES", putCandidatesThisCycle);
    scannerIterationDiagnosticsCyclesRemaining = Math.max(0, scannerIterationDiagnosticsCyclesRemaining - 1);
  }
  logScannerInfra("CANDIDATE_GENERATION_COUNTS", {
    symbolsWithCandidates: candidatesThisTick.length,
    blocked,
  });
  return selectedTradeForCycle;
}

// ---------------------------------------------------------------------------
// Simulate intraday exit from 5-min bars using shared POSITION_* exit config.
// Stop-loss, optional trailing (activate % / drawdown pp), no hidden fixed TP.
// ---------------------------------------------------------------------------
function simulateIntradayExit(
  symbol: string,
  entryBarTime: number,
  sortedTs: number[],
  barBySymAndT: Record<string, Record<number, { t: number; o: number; h: number; l: number; c: number }>>,
  K: number,
  iv: number,
  expiry: string,
  entryPremium: number,
  isCall: boolean
): { exitPremium: number; pnlPct: number; exitReason: "STOP_LOSS" | "PROFIT_TARGET" | "MAX_HOLD"; exitBarTime: number } {
  const cfg = resolvePositionExitConfig();
  const symBars = barBySymAndT[symbol];
  const HIGH_TRIGGER = cfg.trailActivatePct / 100;
  const TRAIL_PCT = cfg.trailDrawdownPct / 100;
  const STOP_LOSS_PCT = cfg.stopLossPct / 100;
  const EPS = 1e-9;

  const subsequentTs = sortedTs.filter(t => t > entryBarTime);
  let lastBarTime = entryBarTime;
  let lastClosePremium = entryPremium;
  let peakPnl = 0;

  if (symBars) {
    for (const t of subsequentTs) {
      const bar = symBars[t];
      if (!bar) continue;
      lastBarTime = t;
      const favorablePrice = isCall ? bar.h : bar.l;
      const unfavorablePrice = isCall ? bar.l : bar.h;
      const favPnl = (Math.max(0.01, favorablePrice - entryPremium) - entryPremium) / entryPremium;
      const unfavPnl = (Math.max(0.01, unfavorablePrice) - entryPremium) / entryPremium;
      if (favPnl > peakPnl) peakPnl = favPnl;

      lastClosePremium = Math.max(0.01, bar.c);
      const closePnl = (lastClosePremium - entryPremium) / entryPremium;

      if (unfavPnl <= STOP_LOSS_PCT + EPS) {
        const exitVal = entryPremium * (1 + STOP_LOSS_PCT);
        return { exitPremium: exitVal, pnlPct: STOP_LOSS_PCT * 100, exitReason: "STOP_LOSS", exitBarTime: t };
      }

      if (!cfg.trailingDisabled && peakPnl + EPS >= HIGH_TRIGGER) {
        if (closePnl <= peakPnl - TRAIL_PCT + EPS) {
          const exitPnl = peakPnl - TRAIL_PCT;
          const exitVal = entryPremium * (1 + exitPnl);
          return { exitPremium: exitVal, pnlPct: exitPnl * 100, exitReason: "PROFIT_TARGET", exitBarTime: t };
        }
        continue;
      }

      if (cfg.fixedTakeProfitPct != null) {
        const ftp = cfg.fixedTakeProfitPct / 100;
        if (peakPnl + EPS >= ftp && closePnl <= ftp + EPS) {
          const exitVal = entryPremium * (1 + ftp);
          return {
            exitPremium: exitVal,
            pnlPct: cfg.fixedTakeProfitPct,
            exitReason: "PROFIT_TARGET",
            exitBarTime: t,
          };
        }
      }
    }
  }

  const eodPnl = (lastClosePremium - entryPremium) / entryPremium;
  const exitReason: "PROFIT_TARGET" | "MAX_HOLD" = eodPnl >= 0 ? "PROFIT_TARGET" : "MAX_HOLD";
  const exitPremium = lastClosePremium;
  const pnlPct = ((exitPremium - entryPremium) / entryPremium) * 100;
  return { exitPremium, pnlPct, exitReason, exitBarTime: lastBarTime };
}

// ---------------------------------------------------------------------------
// Backfill today's alerts — replay 5-min bars and insert all qualifying breakouts
// ---------------------------------------------------------------------------
function etSessionWindowMs(etDate: string): { start: number; end: number } {
  const m = String(etDate ?? "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) {
    const end = Date.now();
    return { start: end - 24 * 60 * 60 * 1000, end };
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  // 9:30–16:00 ET as UTC (DST-aware enough for current deployment windows).
  const start = Date.UTC(y, mo - 1, d, 13, 30, 0, 0);
  const end = Date.UTC(y, mo - 1, d, 20, 0, 0, 0);
  return { start, end };
}

async function fetchTodayFiveMinBars(symbol: string, etDate: string): Promise<Array<{ t: number; o: number; h: number; l: number; c: number }>> {
  const { start, end } = etSessionWindowMs(etDate);
  const params = new URLSearchParams({
    symbol: symbol.toUpperCase(),
    periodType: "day",
    period: "1",
    frequencyType: "minute",
    frequency: "5",
    needExtendedHoursData: "false",
    startDate: String(start),
    endDate: String(end),
  });
  const data = await fetchSchwabJsonAnyUser(`/marketdata/v1/pricehistory?${params.toString()}`);
  const candles = (data?.candles ?? data?.results) as Array<{ datetime?: number; t?: number; open?: number; o?: number; high?: number; h?: number; low?: number; l?: number; close?: number; c?: number }> | undefined;
  if (!candles?.length) return [];
  return candles
    .map((b) => ({
      t: Number(b.datetime ?? b.t ?? 0),
      o: Number(b.open ?? b.o ?? NaN),
      h: Number(b.high ?? b.h ?? NaN),
      l: Number(b.low ?? b.l ?? NaN),
      c: Number(b.close ?? b.c ?? NaN),
    }))
    .filter((b) => Number.isFinite(b.t) && Number.isFinite(b.o) && Number.isFinite(b.h) && Number.isFinite(b.l) && Number.isFinite(b.c));
}

type BackfillResult = {
  inserted: number;
  errors: string[];
  insertedByDate: Record<string, number>;
  skippedByCapitalCap: number;
};

async function getBackfillAllocatedByDate(etDate: string): Promise<number> {
  const [row] = await db
    .select({
      s: sql<number>`coalesce(sum((${optionTrades.premium})::numeric * 100), 0)::float`,
    })
    .from(optionTrades)
    .where(and(sql`DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York')) = ${etDate}`, optionTradeIsVisible()));
  return Number(row?.s ?? 0);
}

async function backfillTodaysAlerts(targetEtDate?: string): Promise<BackfillResult> {
  const errors: string[] = [];
  const inserted: Array<{ symbol: string; optionType: string; barTime: number }> = [];
  const insertedByDate: Record<string, number> = {};
  let skippedByCapitalCap = 0;
  const dailyCapitalUsed = new Map<string, number>();

  const etDate = targetEtDate && /^\d{4}-\d{2}-\d{2}$/.test(targetEtDate) ? targetEtDate : getOrbFetchDate();
  dailyCapitalUsed.set(etDate, await getBackfillAllocatedByDate(etDate));

  if (schwabTokensByUserId.size === 0) await hydrateSchwabTokenMapFromState("default");
  if (schwabPaperTokensByUserId.size === 0) await hydrateSchwabTokenMapFromState("paper");
  const hasSchwabToken = schwabTokensByUserId.size > 0 || schwabPaperTokensByUserId.size > 0;
  if (!hasSchwabToken) {
    return { inserted: 0, errors: ["Schwab tokens not connected"], insertedByDate: {}, skippedByCapitalCap: 0 };
  }

  // 1. Fetch 5-min bars for all symbols
  const barsBySymbol: Record<string, Array<{ t: number; o: number; h: number; l: number; c: number }>> = {};
  for (const symbol of SYMBOLS) {
    barsBySymbol[symbol] = await fetchTodayFiveMinBars(symbol, etDate);
    await sleep(120);
  }

  // 2. Build ORB and session open per symbol
  const orbHigh: Record<string, number> = {};
  const orbLow: Record<string, number> = {};
  const sessionOpen: Record<string, number> = {};
  for (const symbol of SYMBOLS) {
    const bars = barsBySymbol[symbol];
    if (!bars?.length) continue;
    const orbBars = bars.filter(b => {
      const { hour, minute } = getEtHourMinute(b.t);
      // Opening range: first 15 min — 9:30–9:45 ET (bars at 9:30, 9:35, 9:40)
      return hour === 9 && minute >= 30 && minute < 45;
    });
    if (orbBars.length > 0) {
      orbHigh[symbol] = Math.max(...orbBars.map(b => b.h));
      orbLow[symbol] = Math.min(...orbBars.map(b => b.l));
      if (orbLow[symbol]! >= orbHigh[symbol]!) continue;
    }
    sessionOpen[symbol] = bars[0].o;
  }

  // 3. Collect timestamps after OR closes (9:45 ET onward) — can fire anytime including re-entries
  const timestamps = new Set<number>();
  for (const bars of Object.values(barsBySymbol)) {
    for (const b of bars) {
      const { hour, minute } = getEtHourMinute(b.t);
      if (hour > 9 || (hour === 9 && minute >= 45)) timestamps.add(b.t);
    }
  }
  const sortedTs = Array.from(timestamps).sort((a, b) => a - b);
  const barBySymAndT: Record<string, Record<number, { t: number; o: number; h: number; l: number; c: number }>> = {};
  for (const symbol of SYMBOLS) {
    barBySymAndT[symbol] = {};
    for (const b of barsBySymbol[symbol] ?? []) barBySymAndT[symbol][b.t] = b;
  }

  const sessHigh: Record<string, number> = {};
  const sessLow: Record<string, number> = {};
  const lastAlertBarTime: Record<string, number> = {};
  const { expGte, expLte } = getSnapshotExpirationRange();

  for (const T of sortedTs) {
    const barEnd = T + 5 * 60 * 1000;
    const symbolsAtT = SYMBOLS.filter(s => barBySymAndT[s]?.[T]);

    // Update session high/low
    for (const symbol of symbolsAtT) {
      const bar = barBySymAndT[symbol][T];
      const open = sessionOpen[symbol] ?? bar.o;
      sessHigh[symbol] = Math.max(sessHigh[symbol] ?? open, bar.h);
      sessLow[symbol] = Math.min(sessLow[symbol] ?? open, bar.l);
    }

    // Regime from avg drift
    const drifts = symbolsAtT
      .map(s => {
        const open = sessionOpen[s];
        const close = barBySymAndT[s][T].c;
        return open > 0 ? (close - open) / open : 0;
      })
      .filter(() => true);
    const avgDrift = drifts.length ? drifts.reduce((a, b) => a + b, 0) / drifts.length : 0;
    const regime: "BULL" | "BEAR" | "NEUTRAL" = avgDrift < -0.002 ? "BEAR" : avgDrift > 0.002 ? "BULL" : "NEUTRAL";

    for (const symbol of symbolsAtT) {
      const bar = barBySymAndT[symbol][T];
      const orbH = orbHigh[symbol];
      const orbL = orbLow[symbol];
      if (!orbH || !orbL) continue;
      const S = bar.c;
      if (S < MIN_STOCK_PRICE) continue;

      const ORB_BUF = 0.10;
      const callLev = orbH + ORB_BUF;
      const putLev  = orbL - ORB_BUF;
      let isCall: boolean;
      let breakPct: number;
      if (S > callLev) {
        isCall = true;
        breakPct = (S - orbH) / orbH;
      } else if (S < putLev) {
        isCall = false;
        breakPct = (orbL - S) / orbL;
      } else continue;

      // Backfill: also treat any true ORB break as sufficient.
      if (breakPct <= 0) continue;
      const minStockBackfill = symbol === "APP" ? 15 : MIN_STOCK_PRICE;
      if (S < minStockBackfill) continue;

      // Regime filter: BULL→CALL only, BEAR→PUT only
      if (regime === "BULL" && !isCall) continue;
      if (regime === "BEAR" && isCall) continue;

      if (lastAlertBarTime[symbol] && barEnd - lastAlertBarTime[symbol] < ALERT_COOLDOWN_MS) continue;

      let contracts: OptionChainContract[] = [];
      try {
        contracts = await fetchSchwabOptionChain(symbol, isCall ? "call" : "put", expGte, expLte);
        await sleep(200);
      } catch {
        continue;
      }

      const basicOkBackfill = (c: OptionChainContract) =>
        c.premium >= MIN_PREMIUM && c.premium <= MAX_PREMIUM &&
        contractDte(c) >= MIN_DTE && contractDte(c) <= MAX_DTE &&
        Math.abs(c.strikePrice - S) / S >= MIN_ATM_DISTANCE &&
        Math.abs(c.strikePrice - S) / S <= MAX_ATM_DISTANCE &&
        c.volume >= MIN_CONTRACT_VOLUME &&
        c.openInterest >= MIN_CONTRACT_OI &&
        c.impliedVolatility <= 0.90 && c.impliedVolatility >= 0.05;

      const qualifying = contracts.filter((c) => {
        const dte = contractDte(c);
        if (dte === 0 || dte < MIN_DTE || dte > MAX_DTE) return false;
        if (!basicOkBackfill(c)) return false;
        const score = {
          orb: true,
          highGamma: c.gamma >= COND_GAMMA_MIN,
          highVolOI: contractPassesVolOiFilter(c),
          highNotional: (c.volume * c.premium * 100) >= COND_NOTIONAL_MIN,
          blockTrade: c.volume >= COND_BLOCK_MIN,
        };
        return conditionsMet(score);
      });
      const pool = qualifying;
      if (pool.length === 0) continue;

      const best = pickContractForAlert(pool, S);
      const originalCandidate = [...contracts]
        .sort((a, b) => Math.abs(a.strikePrice - S) - Math.abs(b.strikePrice - S))[0] ?? null;
      const bestDte = contractDte(best);
      if (bestDte === 0 || bestDte < MIN_DTE || bestDte > MAX_DTE) {
        console.warn(`🚫 BLOCKED BACKFILL ${symbol} ${isCall ? "CALL" : "PUT"} reason=dte_rule`, {
          expirationDate: best.expirationDate,
          dte: bestDte,
        });
        continue;
      }
      const momentumOk = await hasMomentumConfirmation(symbol, isCall ? "CALL" : "PUT", orbH, orbL);
      if (!momentumOk) {
        console.warn(`🚫 BLOCKED BACKFILL ${symbol} ${isCall ? "CALL" : "PUT"} reason=breakout_not_held`);
        continue;
      }

      // Final safety gate for backfill too: require strict 5/5 total filters.
      const finalHits = alertFilterHitCount({
        orbBreakout: true,
        gamma: best.gamma,
        volume: best.volume,
        openInterest: best.openInterest,
        premium: best.premium,
      });
      if (finalHits < LIVE_ALERT_FILTER_HITS_REQUIRED) {
        const failed = failedScannerConditions(best);
        console.warn(
          `🚫 BLOCKED BACKFILL ${symbol} ${isCall ? "CALL" : "PUT"} — ${finalHits}/5 reason=not_all_conditions_met`,
          {
            filterHits: finalHits,
            failedConditions: failed,
            gamma: best.gamma,
            volume: best.volume,
            openInterest: best.openInterest,
            premium: best.premium,
          },
        );
        continue;
      }
      console.log(`✅ SELECTED BACKFILL CONTRACT ${symbol} ${isCall ? "CALL" : "PUT"}`, {
        originalContract: originalCandidate?.ticker ?? null,
        originalPremium: originalCandidate ? Number(originalCandidate.premium.toFixed(2)) : null,
        originalDistancePct: originalCandidate ? Number((Math.abs(originalCandidate.strikePrice - S) / S * 100).toFixed(2)) : null,
        selectedContract: best.ticker,
        selectedPremium: Number(best.premium.toFixed(2)),
        selectedDistancePct: Number((Math.abs(best.strikePrice - S) / S * 100).toFixed(2)),
        selectedDte: bestDte,
        filterHits: finalHits,
      });

      lastAlertBarTime[symbol] = barEnd;

      let gammaRow = best.gamma;
      if (!Number.isFinite(gammaRow) || gammaRow <= 0) {
        try {
          const occ = buildOccTicker(symbol, best.strikePrice, best.expirationDate, isCall ? "CALL" : "PUT");
          const gQ = await fetchSchwabOptionGammaFromQuotes(occ);
          if (gQ != null && Number.isFinite(gQ) && gQ > 0) gammaRow = gQ;
        } catch { /* ignore */ }
      }

      try {
        const tradeDate = etDate;
        const tradeCost = Number(best.premium) * 100;
        const alreadyUsed = dailyCapitalUsed.get(tradeDate) ?? 0;
        if (alreadyUsed + tradeCost > 2_000) {
          skippedByCapitalCap++;
          console.warn(`🚫 BLOCKED BACKFILL ${symbol} ${isCall ? "CALL" : "PUT"} reason=capital_limit used=${alreadyUsed.toFixed(2)} cost=${tradeCost.toFixed(2)} limit=2000`);
          continue;
        }

        // Skip if an identical alert already exists (symbol + expiry + strike)
        const existing = await db.select({ id: optionTrades.id }).from(optionTrades).where(
          and(
            eq(optionTrades.symbol, symbol),
            eq(optionTrades.expirationDate, best.expirationDate),
            eq(optionTrades.strikePrice, String(best.strikePrice.toFixed(2))),
            eq(optionTrades.optionType, isCall ? "CALL" : "PUT"),
            eq(optionTrades.timestamp, new Date(barEnd)),
          ),
        ).limit(1);
        if (existing.length > 0) continue;

        // Insert via storage so the global 3-filter guard is always enforced.
        const row = await storage.insertTrade({
          symbol,
          strikePrice: String(best.strikePrice.toFixed(2)),
          expirationDate: best.expirationDate,
          optionType: isCall ? "CALL" : "PUT",
          volume: best.volume,
          openInterest: best.openInterest,
          impliedVolatility: String(best.impliedVolatility.toFixed(2)),
          gamma: String(gammaRow.toFixed(4)),
          premium: String(best.premium.toFixed(2)),
          tradeType: isCall ? "BUY" : "SELL",
          stockPrice: String(S.toFixed(2)),
          openingHigh: String(orbH.toFixed(2)),
          openingLow: String(orbL.toFixed(2)),
          filterHits: finalHits,
          timestamp: new Date(barEnd),
        } as any);
        if (row) {
          await maybeAutoPaperOrderFromAlert({ id: row.id, symbol, premium: String(best.premium.toFixed(2)) });
          const existsOpen = await db.select({ id: backtestPositions.id })
            .from(backtestPositions)
            .where(and(
              eq(backtestPositions.status, "OPEN"),
              eq(backtestPositions.symbol, symbol),
              eq(backtestPositions.optionType, isCall ? "CALL" : "PUT"),
              eq(backtestPositions.strikePrice, String(best.strikePrice.toFixed(2))),
              eq(backtestPositions.expirationDate, best.expirationDate),
            ))
            .limit(1);
          if (existsOpen.length === 0) {
            await storage.insertBacktestPosition({
              alertId: row.id,
              symbol,
              direction: "LONG",
              strategy: "SINGLE",
              strikePrice: String(best.strikePrice.toFixed(2)),
              optionIV: String(best.impliedVolatility.toFixed(2)),
              expirationDate: best.expirationDate,
              optionType: isCall ? "CALL" : "PUT",
              stockEntryPrice: String(S.toFixed(2)),
              entryPrice: String(best.premium.toFixed(2)),
              currentPrice: String(best.premium.toFixed(2)),
              exitPrice: null,
              exitTime: null,
              exitReason: null,
              pnlPct: "0",
              status: "OPEN",
              tradeDate,
            } as any);
          }
          dailyCapitalUsed.set(tradeDate, alreadyUsed + tradeCost);
          insertedByDate[tradeDate] = (insertedByDate[tradeDate] ?? 0) + 1;
          inserted.push({ symbol, optionType: isCall ? "CALL" : "PUT", barTime: barEnd });
        }
      } catch (e) {
        errors.push(`${symbol} ${isCall ? "CALL" : "PUT"} @ ${new Date(barEnd).toISOString()}: ${String(e)}`);
      }
    }
  }

  return { inserted: inserted.length, errors, insertedByDate, skippedByCapitalCap };
}

// ---------------------------------------------------------------------------
// Route registration
// ---------------------------------------------------------------------------
/** Prevents duplicate timers + stacked Express handlers if registerRoutes were called twice (502 / memory risk). */
let routesRegistrationComplete = false;

export async function registerRoutes(httpServer: Server, app: Express): Promise<Server> {
  if (routesRegistrationComplete) {
    console.warn("registerRoutes: duplicate invocation ignored (single-flight guard)");
    return httpServer;
  }

  registerTradeFeedInvalidator(invalidateTradeCaches);

  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS filter_hits integer`).catch((e) => {
    console.warn("Could not ensure option_trades.filter_hits column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS bid_price numeric`).catch((e) => {
    console.warn("Could not ensure option_trades.bid_price column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS ask_price numeric`).catch((e) => {
    console.warn("Could not ensure option_trades.ask_price column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS mark_price numeric`).catch((e) => {
    console.warn("Could not ensure option_trades.mark_price column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS fill_price numeric`).catch((e) => {
    console.warn("Could not ensure option_trades.fill_price column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS expected_price numeric`).catch((e) => {
    console.warn("Could not ensure option_trades.expected_price column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS rank_score integer`).catch((e) => {
    console.warn("Could not ensure option_trades.rank_score column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS rank_label text`).catch((e) => {
    console.warn("Could not ensure option_trades.rank_label column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS archived boolean NOT NULL DEFAULT false`).catch((e) => {
    console.warn("Could not ensure option_trades.archived column:", String(e));
  });
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_option_trades_timestamp ON option_trades(timestamp DESC)`).catch((e) => {
    console.warn("Could not ensure option_trades.timestamp index:", String(e));
  });
  await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_option_trades_symbol ON option_trades(symbol)`).catch((e) => {
    console.warn("Could not ensure option_trades.symbol index:", String(e));
  });
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS broker_paper_orders (
      id text PRIMARY KEY,
      user_id integer NOT NULL,
      symbol text NOT NULL,
      side text NOT NULL,
      quantity integer NOT NULL,
      order_type text NOT NULL,
      limit_price numeric,
      status text NOT NULL DEFAULT 'FILLED',
      fill_price numeric NOT NULL,
      source_alert_id integer NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )
  `);
  await ensureRuntimeStateTable();

  // Schwab token proactively refresh loop (keeps long-running scanners stable).
  // Refreshes only when tokens are within `SCHWAB_TOKEN_REFRESH_BUFFER_MS` of expiry.
  setInterval(() => {
    // Fire-and-forget, but we still log failures.
    void (async () => {
      try {
        await hydrateSchwabTokenMapFromState("default");
        await hydrateSchwabTokenMapFromState("paper");
        const now = Date.now();
        const sources: Array<{ app: SchwabAppKind; map: Map<number, SchwabTokenSet> }> = [
          { app: "default", map: schwabTokensByUserId },
          { app: "paper", map: schwabPaperTokensByUserId },
        ];
        for (const src of sources) {
          for (const [userId, tok] of src.map.entries()) {
            if (!tok.refreshToken) continue;
            if (now < tok.expiresAt - SCHWAB_TOKEN_REFRESH_BUFFER_MS) continue;
            const refreshed = await refreshSchwabTokensTopLevelLocked(userId, src.app, tok, "background");
            src.map.set(userId, refreshed);
            await saveSchwabTokensForUser(userId, refreshed, src.app);
            await sleep(120);
          }
        }
      } catch (err) {
        console.error("Schwab background token refresh failed:", err);
      }
    })();
  }, SCHWAB_TOKEN_REFRESH_BG_INTERVAL_MS);

  /** Render/proxy liveness — no DB, no auth; avoids false 502 when app is up but heavy routes time out. */
  app.get("/api/healthz", (_req, res) => {
    res.status(200).json({
      ok: true,
      service: "profit-snipe",
      alertSystemVersion: ALERT_SYSTEM_VERSION,
      uptimeSec: Math.round(process.uptime()),
    });
  });

  app.use((req, res, next) => {
    if (!req.path.startsWith("/api")) return next();
    if (req.path === "/api/healthz") return next();
    if (req.path.startsWith("/api/auth")) return next();
    if (req.path === "/api/stripe/webhook") return next();
    if (req.path.startsWith("/api/debug/")) return next(); // Allow debug endpoints in production for diagnostics
    if (req.path === "/api/trades") return next(); // Allow trades endpoint with safe fallback for unauthenticated users
    if (req.isAuthenticated?.()) return next();
    res.status(401).json({ message: "Please log in" });
  });

  app.post("/api/auth/register", async (req, res) => {
    const { email, password } = req.body ?? {};
    const trimmed = sanitizeEmail(email);
    if (!trimmed) return res.status(400).json({ message: "Valid email required" });
    if (!isValidPassword(password)) return res.status(400).json({ message: "Password must be 8–256 characters" });
    const pass = String(password).trim();
    try {
      const [existing] = await db.select().from(users).where(eq(users.email, trimmed));
      if (existing) return res.status(409).json({ message: "Email already registered" });
      await db.insert(users).values({ email: trimmed, passwordHash: hashPassword(pass), plan: null });
      res.json({ ok: true, message: "Account created. Please log in." });
    } catch (err) {
      console.error("Register error:", err);
      res.status(500).json({ message: "Registration failed" });
    }
  });

  app.post("/api/auth/login", (req, res, next) => {
    passport.authenticate("local", (err: unknown, user: unknown, info: { message?: string }) => {
      if (err) return next(err);
      if (!user) return res.status(401).json({ message: info?.message ?? "Invalid email or password" });
      req.login(user as Express.User, (loginErr) => {
        if (loginErr) return next(loginErr);
        const u = user as { id: number; email: string; plan?: string | null };
        const plan = sessionPlanFromDb(u.email, u.plan ?? null);
        res.json({ ok: true, user: { id: u.id, email: u.email, plan } });
      });
    })(req, res, next);
  });

  app.post("/api/auth/logout", (req, res, next) => {
    req.logout((err) => {
      if (err) return next(err);
      res.json({ ok: true });
    });
  });

  app.get("/api/auth/me", (req, res) => {
    if (!req.isAuthenticated?.()) return res.status(401).json({ message: "Not logged in" });
    const u = req.user as { id: number; email: string; plan?: string | null };
    const plan = sessionPlanFromDb(u.email, u.plan ?? null);
    res.json({ user: { id: u.id, email: u.email, plan, isAdmin: isAdminEmail(u.email) } });
  });

  app.get("/api/strategy/exit-settings", (req, res) => {
    if (!req.isAuthenticated?.()) return res.status(401).json({ ok: false, message: "Not logged in" });
    const c = resolvePositionExitConfig();
    res.json({
      ok: true,
      stopLossPct: c.stopLossPct,
      trailActivatePct: c.trailActivatePct,
      trailDrawdownPct: c.trailDrawdownPct,
      fixedTakeProfitPct: c.fixedTakeProfitPct,
      maxHoldDays: c.maxHoldDays,
      trailingDisabled: c.trailingDisabled,
    });
  });

  // Safe OAuth env diagnostics (no secrets) for production troubleshooting.
  app.get("/api/auth/schwab/env-check", (req, res) => {
    if (!req.isAuthenticated?.()) return res.status(401).json({ message: "Please log in" });
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });

    const mk = getSchwabOAuthEnv("default");
    const pp = getSchwabOAuthEnv("paper");
    const maskId = (v: string) =>
      v ? `${v.slice(0, 6)}...${v.slice(-4)} (len=${v.length})` : "";
    const hasSecret = (v: string) => Boolean(v && v.trim().length >= 8);

    res.json({
      marketData: {
        clientId: maskId(mk.clientId),
        hasClientSecret: hasSecret(mk.clientSecret),
        redirectUri: mk.redirectUri,
      },
      paper: {
        clientId: maskId(pp.clientId),
        hasClientSecret: hasSecret(pp.clientSecret),
        redirectUri: pp.redirectUri,
      },
      callbackRoutes: {
        api: "/api/auth/schwab/callback",
        alias: "/auth/schwab/callback",
      },
    });
  });

  async function exchangeSchwabCodeForTokens(code: string, app: SchwabAppKind = "default"): Promise<SchwabTokenSet> {
    const { clientId, clientSecret, redirectUri } = getSchwabOAuthEnv(app);
    if (!clientId || !clientSecret || !redirectUri) {
      const missing = [
        !clientId ? (app === "paper" ? "SCHWAB_PAPER_CLIENT_ID" : "SCHWAB_CLIENT_ID") : null,
        !clientSecret ? (app === "paper" ? "SCHWAB_PAPER_CLIENT_SECRET" : "SCHWAB_CLIENT_SECRET") : null,
        !redirectUri ? (app === "paper" ? "SCHWAB_PAPER_REDIRECT_URI" : "SCHWAB_REDIRECT_URI") : null,
      ].filter(Boolean).join(", ");
      throw new Error(`Schwab OAuth env vars missing: ${missing}`);
    }
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
    });
    const enc = (v: string) => encodeURIComponent(v);
    const basicRaw = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const basicEncoded = Buffer.from(`${enc(clientId)}:${enc(clientSecret)}`).toString("base64");
    const attempts: Array<{ name: string; headers: Record<string, string>; body: string }> = [
      {
        name: "basic-raw",
        headers: { Authorization: `Basic ${basicRaw}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      },
      {
        name: "basic-raw-plus-client-id",
        headers: { Authorization: `Basic ${basicRaw}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: `${body.toString()}&client_id=${enc(clientId)}`,
      },
      {
        name: "basic-urlencoded-creds",
        headers: { Authorization: `Basic ${basicEncoded}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      },
      {
        name: "client-creds-in-body",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `${body.toString()}&client_id=${enc(clientId)}&client_secret=${enc(clientSecret)}`,
      },
    ];

    let json: any = null;
    const errors: string[] = [];
    for (const a of attempts) {
      const resp = await fetch(SCHWAB_TOKEN_URL, { method: "POST", headers: a.headers, body: a.body });
      if (resp.ok) {
        json = await resp.json() as any;
        break;
      }
      const text = await resp.text().catch(() => "");
      errors.push(`${a.name}:${resp.status}:${text.slice(0, 180)}`);
      // Stop early on explicit invalid_client to avoid tripping edge firewalls with extra retries.
      if (/invalid_client/i.test(text)) break;
    }
    if (!json) {
      throw new Error(
        `Schwab token exchange failed (${errors.join(" | ")}) | redirect_uri=${redirectUri} | client_id_len=${clientId.length}`,
      );
    }
    const accessToken = String(json?.access_token ?? "");
    const refreshToken = String(json?.refresh_token ?? "");
    const expiresInSec = Number(json?.expires_in ?? 1800);
    if (!accessToken || !refreshToken) throw new Error("Schwab token payload missing access/refresh token");
    return {
      accessToken,
      refreshToken,
      expiresAt: Date.now() + Math.max(60, expiresInSec) * 1000,
      scope: typeof json?.scope === "string" ? json.scope : undefined,
    };
  }

  async function refreshSchwabTokens(old: SchwabTokenSet, app: SchwabAppKind = "default"): Promise<SchwabTokenSet> {
    const { clientId, clientSecret } = getSchwabOAuthEnv(app);
    if (!clientId || !clientSecret) throw new Error("Schwab OAuth env vars missing");
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: old.refreshToken,
    });
    const enc = (v: string) => encodeURIComponent(v);
    const basicRaw = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const basicEncoded = Buffer.from(`${enc(clientId)}:${enc(clientSecret)}`).toString("base64");
    const attempts: Array<{ name: string; headers: Record<string, string>; body: string }> = [
      {
        name: "basic-raw",
        headers: { Authorization: `Basic ${basicRaw}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      },
      {
        name: "basic-raw-plus-client-id",
        headers: { Authorization: `Basic ${basicRaw}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: `${body.toString()}&client_id=${enc(clientId)}`,
      },
      {
        name: "basic-urlencoded-creds",
        headers: { Authorization: `Basic ${basicEncoded}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      },
      {
        name: "client-creds-in-body",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `${body.toString()}&client_id=${enc(clientId)}&client_secret=${enc(clientSecret)}`,
      },
    ];
    let json: any = null;
    const errors: string[] = [];
    for (const a of attempts) {
      const resp = await fetch(SCHWAB_TOKEN_URL, { method: "POST", headers: a.headers, body: a.body });
      if (resp.ok) {
        json = await resp.json() as any;
        break;
      }
      const text = await resp.text().catch(() => "");
      errors.push(`${a.name}:${resp.status}:${text.slice(0, 180)}`);
      if (/invalid_client/i.test(text)) break;
    }
    if (!json) throw new Error(`Schwab token refresh failed (${errors.join(" | ")})`);
    const accessToken = String(json?.access_token ?? "");
    const refreshToken = String(json?.refresh_token ?? old.refreshToken);
    const expiresInSec = Number(json?.expires_in ?? 1800);
    if (!accessToken) throw new Error("Schwab refresh payload missing access token");
    return {
      accessToken,
      refreshToken,
      expiresAt: Date.now() + Math.max(60, expiresInSec) * 1000,
      scope: typeof json?.scope === "string" ? json.scope : old.scope,
    };
  }

  async function getValidSchwabTokensForUser(userId: number, app: SchwabAppKind = "default"): Promise<SchwabTokenSet> {
    const map = getSchwabTokenMap(app);
    let current = map.get(userId);
    if (!current) {
      const stored = await loadSchwabTokensForUser(userId, app);
      if (stored) {
        map.set(userId, stored);
        current = stored;
      }
    }
    if (!current) throw new Error("Schwab not connected for this user");
    if (Date.now() < current.expiresAt - SCHWAB_TOKEN_REFRESH_BUFFER_MS) return current;

    const refreshed = await refreshSchwabTokensTopLevelLocked(userId, app, current, "precall");
    map.set(userId, refreshed);
    await saveSchwabTokensForUser(userId, refreshed, app);
    return refreshed;
  }

  function occToSchwabOptionSymbol(occTicker: string): string | null {
    // OCC input: O:SPY260331C00648000 -> Schwab symbol: "SPY   260331C00648000"
    const m = String(occTicker ?? "").trim().match(/^O:([A-Z]+)(\d{6}[CP]\d{8})$/i);
    if (!m) return null;
    const root = m[1].toUpperCase().padEnd(6, " ");
    return `${root}${m[2]}`;
  }

  function normalizeSchwabSymbolKey(s: string): string {
    return String(s ?? "").replace(/\s+/g, " ").trim().toUpperCase();
  }

  function findSchwabQuotesPayloadEntry(json: any, schwabSymbol: string): any {
    if (!json || typeof json !== "object") return null;
    const want = normalizeSchwabSymbolKey(schwabSymbol);
    for (const [k, v] of Object.entries(json)) {
      if (k === "errors" || k === "error" || k === "message") continue;
      if (normalizeSchwabSymbolKey(k) === want) return v;
    }
    for (const [k, v] of Object.entries(json)) {
      if (k === "errors" || k === "error") continue;
      return v;
    }
    return null;
  }

  function extractBidAskFromSchwabQuoteNode(node: any): { bid: number | null; ask: number | null } {
    if (!node || typeof node !== "object") return { bid: null, ask: null };
    const q = node.quote ?? node.regular ?? node.extended ?? node;
    const bid = toQuoteNum(q.bidPrice ?? q.bid ?? q.bid_price ?? q.bestBidPrice);
    const ask = toQuoteNum(q.askPrice ?? q.ask ?? q.ask_price ?? q.bestAskPrice);
    const last = toQuoteNum(q.lastPrice ?? q.last ?? q.mark ?? q.markPrice);
    let outBid = Number.isFinite(bid) && bid > 0 ? bid : null;
    let outAsk = Number.isFinite(ask) && ask > 0 ? ask : null;
    if (outBid == null && outAsk == null && Number.isFinite(last) && last > 0) {
      return { bid: last, ask: last };
    }
    return { bid: outBid, ask: outAsk };
  }

  async function fetchSchwabOptionQuoteAnyUser(occTicker: string): Promise<{ bid: number | null; ask: number | null } | null> {
    if (schwabTokensByUserId.size === 0) await hydrateSchwabTokenMapFromState("default");
    if (schwabPaperTokensByUserId.size === 0) await hydrateSchwabTokenMapFromState("paper");
    if (schwabTokensByUserId.size === 0 && schwabPaperTokensByUserId.size === 0) return null;
    const schwabSymbol = occToSchwabOptionSymbol(occTicker);
    if (!schwabSymbol) return null;

    const sources: Array<{ app: SchwabAppKind; userId: number; tok: SchwabTokenSet }> = [
      ...Array.from(schwabTokensByUserId.entries()).map(([userId, tok]) => ({ app: "default" as const, userId, tok })),
      ...Array.from(schwabPaperTokensByUserId.entries()).map(([userId, tok]) => ({ app: "paper" as const, userId, tok })),
    ];

    for (const source of sources) {
      const { app, userId, tok } = source;
      const map = getSchwabTokenMap(app);
      let tokens = tok;
      try {
        const qUrl = `${SCHWAB_MARKETDATA_BASE}/marketdata/v1/quotes?symbols=${encodeURIComponent(schwabSymbol)}`;
        const resp = await safeSchwabFetchWithAuthRetry({
          userId,
          appKind: app,
          url: qUrl,
          token: tokens,
          tokenUpdate: async (next) => {
            tokens = next;
            map.set(userId, next);
            await saveSchwabTokensForUser(userId, next, app);
          },
        });
        if (!resp.ok) continue;

        const json = await resp.json() as any;
        const entry = findSchwabQuotesPayloadEntry(json, schwabSymbol);
        const { bid: outBid, ask: outAsk } = extractBidAskFromSchwabQuoteNode(entry);
        if (outBid == null && outAsk == null) continue;
        return { bid: outBid, ask: outAsk };
      } catch {
        continue;
      }
    }
    return null;
  }

  app.get("/api/auth/schwab/login", (req, res) => {
    if (!req.isAuthenticated?.()) return res.status(401).json({ message: "Please log in" });
    const { clientId, redirectUri } = getSchwabOAuthEnv("default");
    if (!clientId || !redirectUri) {
      const missing = [
        !clientId ? "SCHWAB_CLIENT_ID" : null,
        !redirectUri ? "SCHWAB_REDIRECT_URI" : null,
      ].filter(Boolean);
      return res.status(500).json({ message: "Schwab OAuth env not configured", missing });
    }
    const userId = (req.user as { id: number }).id;
    const state = crypto.randomBytes(24).toString("hex");
    pendingSchwabStates.set(state, { userId, createdAt: Date.now(), app: "default" });
    const url = new URL(SCHWAB_AUTH_BASE);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    res.redirect(url.toString());
  });

  app.get("/api/auth/schwab-paper/login", (req, res) => {
    if (!req.isAuthenticated?.()) return res.status(401).json({ message: "Please log in" });
    const { clientId, redirectUri } = getSchwabOAuthEnv("paper");
    if (!clientId || !redirectUri) {
      const missing = [
        !clientId ? "SCHWAB_PAPER_CLIENT_ID" : null,
        !redirectUri ? "SCHWAB_PAPER_REDIRECT_URI" : null,
      ].filter(Boolean);
      return res.status(500).json({ message: "Schwab paper OAuth env not configured", missing });
    }
    const userId = (req.user as { id: number }).id;
    const state = crypto.randomBytes(24).toString("hex");
    pendingSchwabStates.set(state, { userId, createdAt: Date.now(), app: "paper" });
    const url = new URL(SCHWAB_AUTH_BASE);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    res.redirect(url.toString());
  });

  app.get("/api/auth/schwab/callback", async (req, res) => {
    const code = String(req.query.code ?? "").trim();
    const state = String(req.query.state ?? "").trim();
    if (!code || !state) {
      return res.status(400).json({
        message: "Use /api/auth/schwab/login to begin authentication",
      });
    }
    const pending = pendingSchwabStates.get(state);
    pendingSchwabStates.delete(state);
    if (!pending || Date.now() - pending.createdAt > 10 * 60_000) {
      return res.status(400).json({ message: "Invalid/expired Schwab state" });
    }
    try {
      // Keep Schwab apps strictly separated: authorization codes are app-specific
      // and must be exchanged with the same app credentials that created them.
      const appUsed: SchwabAppKind = pending.app;
      const tokens = await exchangeSchwabCodeForTokens(code, appUsed);
      const map = getSchwabTokenMap(appUsed);
      map.set(pending.userId, tokens);
      await saveSchwabTokensForUser(pending.userId, tokens, appUsed);
      const base = (process.env.APP_URL || "https://profitsnipe.net").replace(/\/$/, "");
      const param = appUsed === "paper" ? "schwab_paper" : "schwab";
      res.redirect(`${base}/?${param}=connected`);
    } catch (e) {
      console.error("Schwab callback error:", e);
      res.status(500).json({
        message: String((e as Error)?.message ?? e),
        app: pending.app,
      });
    }
  });

  app.get("/api/broker/accounts", async (req, res) => {
    if (!req.isAuthenticated?.()) return res.status(401).json({ message: "Please log in" });
    const userId = (req.user as { id: number }).id;
    const appKind: SchwabAppKind =
      String(req.query.app ?? "").toLowerCase() === "paper" ? "paper" : "default";
    try {
      const tokens = await getValidSchwabTokensForUser(userId, appKind);
      const call = async (path: string) => fetch(`${SCHWAB_API_BASE}${path}`, {
        headers: { Authorization: `Bearer ${tokens.accessToken}` },
      });

      let resp = await call("/accounts/accountNumbers");
      if (resp.status === 401) {
        const body = await resp.text().catch(() => "");
        const isInvalidToken = /invalid_token/i.test(body);
        if (!isInvalidToken) {
          // Leave resp as-is; caller will surface error.
          resp = resp;
        } else {
        const refreshed = await refreshSchwabTokensTopLevelLocked(userId, appKind, tokens, "401");
        getSchwabTokenMap(appKind).set(userId, refreshed);
        await saveSchwabTokensForUser(userId, refreshed, appKind);
        resp = await fetch(`${SCHWAB_API_BASE}/accounts/accountNumbers`, {
          headers: { Authorization: `Bearer ${refreshed.accessToken}` },
        });
        if (resp.status === 401) {
          console.error(`❌ Schwab accounts auth retry failed twice [user=${userId} app=${appKind}]`);
        }
        }
      }
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        return res.status(resp.status).json({ message: "Schwab accounts request failed", detail: text.slice(0, 300) });
      }
      const accountNumbers = await resp.json();
      res.json({ connected: true, accountNumbers });
    } catch (e) {
      res.status(400).json({ connected: false, message: String((e as Error)?.message ?? e) });
    }
  });

  // Broker execution mode/status (paper is default and safest mode).
  app.get("/api/broker/mode", (req, res) => {
    if (!req.isAuthenticated?.()) return res.status(401).json({ message: "Please log in" });
    res.json({ mode: BROKER_MODE, allowLiveOrders: ALLOW_LIVE_ORDERS });
  });

  // Paper order simulation endpoint: records simulated fills only.
  app.post("/api/broker/orders", async (req, res) => {
    if (!req.isAuthenticated?.()) return res.status(401).json({ message: "Please log in" });
    if (BROKER_MODE !== "paper" || ALLOW_LIVE_ORDERS) {
      return res.status(403).json({
        message: "Live order placement is disabled in this build. Set BROKER_MODE=paper and ALLOW_LIVE_ORDERS=false.",
      });
    }

    const userId = (req.user as { id: number }).id;
    const symbol = sanitizeSymbol(req.body?.symbol);
    const sideRaw = String(req.body?.side ?? "").toUpperCase();
    const typeRaw = String(req.body?.orderType ?? "MARKET").toUpperCase();
    const qty = Number(req.body?.quantity);
    const limit = req.body?.limitPrice == null ? null : Number(req.body?.limitPrice);
    const mark = Number(req.body?.markPrice);
    const bid = req.body?.bidPrice == null ? null : Number(req.body?.bidPrice);
    const ask = req.body?.askPrice == null ? null : Number(req.body?.askPrice);
    const sourceAlertId = Number(req.body?.sourceAlertId);

    if (!symbol) return res.status(400).json({ message: "symbol is required" });
    if (sideRaw !== "BUY" && sideRaw !== "SELL") return res.status(400).json({ message: "side must be BUY or SELL" });
    if (typeRaw !== "MARKET" && typeRaw !== "LIMIT") return res.status(400).json({ message: "orderType must be MARKET or LIMIT" });
    if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ message: "quantity must be > 0" });
    if (typeRaw === "LIMIT" && (!Number.isFinite(limit) || (limit as number) <= 0)) {
      return res.status(400).json({ message: "limitPrice must be > 0 for LIMIT orders" });
    }
    if (!Number.isFinite(sourceAlertId) || sourceAlertId <= 0) {
      return res.status(400).json({ message: "sourceAlertId is required to track alert-to-order mapping" });
    }
    const [alert] = await db.select({
      id: optionTrades.id,
      symbol: optionTrades.symbol,
      optionType: optionTrades.optionType,
      strikePrice: optionTrades.strikePrice,
      expirationDate: optionTrades.expirationDate,
      premium: optionTrades.premium,
      timestamp: optionTrades.timestamp,
    }).from(optionTrades).where(eq(optionTrades.id, sourceAlertId)).limit(1);
    if (!alert) return res.status(404).json({ message: `Alert ${sourceAlertId} not found` });

    const smartFill = simulateSmartFill({
      side: sideRaw as "BUY" | "SELL",
      orderType: typeRaw as "MARKET" | "LIMIT",
      limitPrice: typeRaw === "LIMIT" ? (limit as number) : null,
      markPrice: mark,
      bidPrice: bid,
      askPrice: ask,
    });
    if (!Number.isFinite(smartFill.fillPrice) || smartFill.fillPrice <= 0) {
      return res.status(400).json({ message: "markPrice is required for MARKET paper fills" });
    }

    const paperOrder: PaperOrder = {
      id: crypto.randomBytes(12).toString("hex"),
      userId,
      symbol,
      side: sideRaw as "BUY" | "SELL",
      quantity: Math.round(qty),
      orderType: typeRaw as "MARKET" | "LIMIT",
      limitPrice: smartFill.limitPrice,
      status: "FILLED",
      fillPrice: smartFill.fillPrice,
      createdAt: new Date().toISOString(),
      sourceAlertId,
    };

    await recordPaperOrder(paperOrder);
    console.log(`PAPER_FILL ${JSON.stringify({
      sourceAlertId,
      symbol,
      side: sideRaw,
      fillPrice: paperOrder.fillPrice,
      fillTimeMs: smartFill.fillTimeMs,
      slippage: smartFill.slippage,
      repriced: smartFill.repriced,
      aggressive: smartFill.aggressive,
      at: new Date().toISOString(),
    })}`);
    res.status(201).json({
      mode: "paper",
      order: paperOrder,
      alert,
      fillMeta: {
        maxFillTimeMs: 1000,
        fillTimeMs: smartFill.fillTimeMs,
        slippage: smartFill.slippage,
        repriced: smartFill.repriced,
        aggressive: smartFill.aggressive,
      },
    });
  });

  app.get("/api/broker/orders", async (req, res) => {
    if (!req.isAuthenticated?.()) return res.status(401).json({ message: "Please log in" });
    const userId = (req.user as { id: number }).id;
    if (BROKER_MODE === "paper") {
      try {
        await syncMissingPaperOrdersForEtDate(todayET());
      } catch (e) {
        console.warn("Paper order sync-today failed:", String(e));
      }
    }
    const includeAll = String(req.query?.all ?? "").toLowerCase() === "1" || String(req.query?.all ?? "").toLowerCase() === "true";
    const scopeRun = String(req.query?.scope ?? "").toLowerCase() === "run";
    const rawLimit = Number(req.query?.limit ?? 2000);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(10000, Math.floor(rawLimit))) : 2000;
    const conditions: any[] = [];
    if (!(includeAll || BROKER_MODE === "paper")) {
      conditions.push(inArray(brokerPaperOrders.userId, [userId, 0]));
    }
    if (scopeRun) {
      const runStartAt = await getRunStartAt();
      conditions.push(gte(brokerPaperOrders.createdAt, runStartAt));
    }
    const whereClause =
      conditions.length === 0
        ? undefined
        : conditions.length === 1
          ? conditions[0]
          : and(...conditions);
    const rows = await db
      .select()
      .from(brokerPaperOrders)
      .where(whereClause as any)
      .orderBy(desc(brokerPaperOrders.createdAt))
      .limit(limit);
    const orders: PaperOrder[] = rows.map(toPaperOrder);
    const ids = Array.from(new Set(orders.map(o => o.sourceAlertId))).filter((n) => Number.isFinite(n) && n > 0);
    const alerts = ids.length > 0
      ? await db.select({
          id: optionTrades.id,
          symbol: optionTrades.symbol,
          optionType: optionTrades.optionType,
          strikePrice: optionTrades.strikePrice,
          expirationDate: optionTrades.expirationDate,
          premium: optionTrades.premium,
          timestamp: optionTrades.timestamp,
        }).from(optionTrades).where(inArray(optionTrades.id, ids))
      : [];
    const linkedPositions = ids.length > 0
      ? await db.select({
          alertId: backtestPositions.alertId,
          symbol: backtestPositions.symbol,
          status: backtestPositions.status,
          strikePrice: backtestPositions.strikePrice,
          expirationDate: backtestPositions.expirationDate,
          optionType: backtestPositions.optionType,
          optionIV: backtestPositions.optionIV,
          entryPrice: backtestPositions.entryPrice,
          pnlPct: backtestPositions.pnlPct,
          exitReason: backtestPositions.exitReason,
          exitPrice: backtestPositions.exitPrice,
          currentPrice: backtestPositions.currentPrice,
        }).from(backtestPositions).where(inArray(backtestPositions.alertId, ids))
      : [];
    const alertById = new Map(alerts.map((a) => [a.id, a]));
    const rawPosByAlertId = new Map(linkedPositions.map((p) => [Number(p.alertId), p]));
    const posPairs = await Promise.all(
      Array.from(rawPosByAlertId.entries()).map(async ([alertId, pos]) => {
        let out: any = { ...pos };
        if (String(pos.status) === "CLOSED") {
          out = normalizeClosedPositionDisplayPnl(out);
        } else if (
          String(pos.status) === "OPEN" &&
          pos.strikePrice &&
          pos.expirationDate &&
          pos.symbol
        ) {
          try {
            const { currentPremium, pnlPct } = await repriceOptionPositionAsync({
              entryPrice: pos.entryPrice != null ? String(pos.entryPrice) : null,
              strikePrice: pos.strikePrice != null ? String(pos.strikePrice) : null,
              optionIV: pos.optionIV != null ? String(pos.optionIV) : null,
              expirationDate: pos.expirationDate != null ? String(pos.expirationDate) : null,
              optionType: pos.optionType != null ? String(pos.optionType) : null,
              symbol: String(pos.symbol),
            });
            out = {
              ...out,
              currentPrice: currentPremium.toFixed(2),
              pnlPct: pnlPct.toFixed(2),
            };
          } catch {
            /* keep raw */
          }
        }
        return [alertId, out] as const;
      }),
    );
    const posByAlertId = new Map(posPairs);
    const linked = orders.map((o) => {
      const pos = posByAlertId.get(o.sourceAlertId) ?? null;
      const pnlPct = pos?.pnlPct != null ? Number(pos.pnlPct) : null;
      const outcome =
        !pos ? "UNTRACKED"
        : String(pos.status) === "OPEN" ? "OPEN"
        : (pnlPct ?? 0) > 0 ? "WIN"
        : (pnlPct ?? 0) < 0 ? "LOSS"
        : "FLAT";
      return {
        ...o,
        alert: alertById.get(o.sourceAlertId) ?? null,
        position: pos ? {
          status: String(pos.status),
          strikePrice: pos.strikePrice != null ? String(pos.strikePrice) : null,
          expirationDate: pos.expirationDate ? String(pos.expirationDate) : null,
          pnlPct,
          exitReason: pos.exitReason ? String(pos.exitReason) : null,
          exitPrice: pos.exitPrice != null ? Number(pos.exitPrice) : null,
          currentPrice: pos.currentPrice != null ? Number(pos.currentPrice) : null,
          outcome,
        } : null,
      };
    });
    res.json({ mode: "paper", total: linked.length, orders: linked });
  });

  app.post("/api/broker/orders/sync-today", async (req, res) => {
    if (!req.isAuthenticated?.()) return res.status(401).json({ message: "Please log in" });
    if (BROKER_MODE !== "paper") {
      return res.status(400).json({ message: "sync-today is only available in paper mode" });
    }
    try {
      const date = selectedBacktestDate(req.body?.date ?? req.query?.date);
      const stats = await syncMissingPaperOrdersForEtDate(date);
      res.json({ ok: true, ...stats });
    } catch (e) {
      res.status(500).json({ ok: false, message: "Failed to sync today's paper orders", error: String(e) });
    }
  });

  app.get("/api/broker/orders/by-alert/:alertId", async (req, res) => {
    if (!req.isAuthenticated?.()) return res.status(401).json({ message: "Please log in" });
    const userId = (req.user as { id: number }).id;
    const alertId = Number(req.params.alertId);
    if (!Number.isFinite(alertId) || alertId <= 0) return res.status(400).json({ message: "Invalid alertId" });
    const rows = await db
      .select()
      .from(brokerPaperOrders)
      .where(and(inArray(brokerPaperOrders.userId, [userId, 0]), eq(brokerPaperOrders.sourceAlertId, alertId)))
      .orderBy(desc(brokerPaperOrders.createdAt))
      .limit(500);
    const orders: PaperOrder[] = rows.map(toPaperOrder);
    res.json({ mode: "paper", alertId, total: orders.length, orders });
  });

  // Backward-compatible aliases (older docs/links)
  app.get("/auth/schwab/login", (_req, res) => {
    res.redirect("/api/auth/schwab/login");
  });
  app.get("/auth/schwab/callback", (req, res) => {
    const qs = new URLSearchParams(req.query as Record<string, string>).toString();
    res.redirect(`/api/auth/schwab/callback${qs ? `?${qs}` : ""}`);
  });

  const PLAN_RANK = { starter: 1, pro: 2, premium: 3 } as const;

  app.patch("/api/auth/plan", async (req, res) => {
    const expectedSecret = process.env.STRIPE_WEBHOOK_SECRET;
    const webhookSecret = req.headers["x-webhook-secret"];
    if (!expectedSecret || typeof webhookSecret !== "string") {
      return res.status(403).json({ message: "Plan updates require payment verification" });
    }
    try {
      const a = Buffer.from(expectedSecret, "utf8");
      const b = Buffer.from(webhookSecret, "utf8");
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return res.status(403).json({ message: "Plan updates require payment verification" });
      }
    } catch {
      return res.status(403).json({ message: "Plan updates require payment verification" });
    }
    const userId = sanitizeId(req.body?.userId ?? req.body?.user_id);
    const planRaw = req.body?.plan;
    if (!userId || !isValidPlan(planRaw)) {
      return res.status(400).json({ message: "userId and plan (starter|pro|premium) required" });
    }
    const plan = String(planRaw).toLowerCase();
    try {
      const [user] = await db.select({ plan: users.plan }).from(users).where(eq(users.id, userId));
      if (!user) return res.status(404).json({ message: "User not found" });
      const currentRank = user.plan ? (PLAN_RANK[user.plan as keyof typeof PLAN_RANK] ?? 0) : 0;
      const newRank = PLAN_RANK[plan as keyof typeof PLAN_RANK];
      if (newRank <= currentRank) {
        return res.status(400).json({ message: "Downgrades not allowed. Purchase required to upgrade." });
      }
      await db.update(users).set({ plan }).where(eq(users.id, userId));
      res.json({ ok: true, plan });
    } catch { res.status(500).json({ message: "Failed to update plan" }); }
  });

  const STRIPE_PRODUCTS: Record<string, string | undefined> = {
    starter: process.env.STRIPE_PRODUCT_STARTER,
    pro: process.env.STRIPE_PRODUCT_PRO,
    premium: process.env.STRIPE_PRODUCT_PREMIUM,
  };

  app.post("/api/checkout/create-session", async (req, res) => {
    if (!req.isAuthenticated?.()) return res.status(401).json({ message: "Please log in" });
    const planRaw = req.body?.plan;
    if (!isValidPlan(planRaw)) return res.status(400).json({ message: "Invalid plan" });
    const plan = String(planRaw).toLowerCase();
    const productId = STRIPE_PRODUCTS[plan];
    const sk = process.env.STRIPE_SECRET_KEY;
    if (!sk || !productId) {
      return res.status(503).json({ message: "Checkout is not configured. Set Stripe keys and STRIPE_PRODUCT_* in .env" });
    }
    const uid = (req.user as { id: number }).id;
    const port = process.env.PORT || "5000";
    const baseUrl = (process.env.APP_URL || `http://localhost:${port}`).replace(/\/$/, "");

    try {
      const stripe = new Stripe(sk);
      const prices = await stripe.prices.list({ product: productId, active: true, limit: 5 });
      const recurring = prices.data.find((p) => p.type === "recurring");
      const priceId = recurring?.id ?? prices.data[0]?.id;
      if (!priceId) {
        return res.status(500).json({ message: "No active price found for this product in Stripe" });
      }

      const session = await stripe.checkout.sessions.create({
        mode: "subscription",
        line_items: [{ price: priceId, quantity: 1 }],
        success_url: `${baseUrl}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/pricing`,
        metadata: { userId: String(uid), plan },
        client_reference_id: String(uid),
      });

      if (!session.url) return res.status(500).json({ message: "No checkout URL returned" });
      res.json({ url: session.url });
    } catch (e) {
      console.error("Stripe checkout session error:", e);
      res.status(500).json({ message: "Could not start checkout" });
    }
  });

  const destructiveClearEnabled = process.env.ALLOW_DESTRUCTIVE_CLEAR === "true";
  const requireDestructiveClear = (res: any) => {
    if (destructiveClearEnabled) return true;
    res.status(403).json({
      message: "Clear endpoint disabled. Set ALLOW_DESTRUCTIVE_CLEAR=true to enable.",
    });
    return false;
  };

  // Preserve all prior trades/positions across restarts.
  // Manual cleanup remains available via /api/trades/clear.

  // Allow multiple OPEN positions per symbol over time. New alerts for the same ticker
  // are limited to once per ALERT_COOLDOWN_MS using the option_trades table (symbol-wide).
  void db.execute(
    sql`DROP INDEX IF EXISTS uniq_backtest_open_symbol`
  ).catch((e) => {
    console.warn("Could not drop legacy unique OPEN symbol index:", String(e));
  });

  // Keep a non-unique helper index for faster status/symbol scans.
  void db.execute(
    sql`CREATE INDEX IF NOT EXISTS idx_backtest_open_symbol
        ON backtest_positions (symbol)
        WHERE status = 'OPEN'`
  ).catch((e) => {
    console.warn("Could not ensure OPEN backtest helper index:", String(e));
  });

  // Kick off price + contract initialization in background so the HTTP port
  // opens immediately (avoids startup timeout from external rate limits).
  let prices: Record<string, number> = {};
  (async () => {
    try {
      const [p] = await Promise.all([
        fetchLivePrices(),
        fetchVix(),
      ]);
      prices = p;

      // Record session-open SPY price to anchor the market bias baseline
      updateMarketBias(prices);

      // Capture session-open prices at startup (best-effort; refreshed at 9:30 AM ET)
      sessionOpenPrices = { ...prices };
      console.log(`📌 Session-open prices captured: ${Object.keys(sessionOpenPrices).length} symbols`);

      // Initialize real session high/low from current prices.
      // If we're already >15 min into the market, updateRealPriceState will lock ORB from Polygon.
      const minsElapsed = getMarketMinutesSinceOpen();
      for (const symbol of SYMBOLS) {
        const open = prices[symbol];
        if (!open) continue;
        realSessHigh[symbol] = open;
        realSessLow[symbol]  = open;
      }
      if (minsElapsed >= 15) {
        updateRealPriceState().then(() =>
          console.log(`📐 ORB initialized from real bars for ${SYMBOLS.length} symbols (${Math.round(minsElapsed)} min into session)`));
      }
      // Delay heavyweight options contract cache warmup so live scanner/ORB data
      // gets first priority and avoids startup market-data throttling.
      setTimeout(() => {
        void buildContractCache().catch((e) =>
          console.warn("Contract cache warmup failed:", String(e)),
        );
      }, 90_000);
    } catch (err) {
      console.error("Startup price init error:", err);
    }
  })();

  // Every minute: if it's exactly 9:30 AM ET on a weekday, re-anchor session-open prices
  setInterval(async () => {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
    });
    const parts = fmt.formatToParts(new Date());
    const weekday = parts.find(p => p.type === "weekday")?.value ?? "";
    const h = parseInt(parts.find(p => p.type === "hour")?.value ?? "0");
    const m = parseInt(parts.find(p => p.type === "minute")?.value ?? "0");
    if (!["Sat","Sun"].includes(weekday) && h === 9 && m === 30) {
      const fresh = await fetchLivePrices();
      sessionOpenPrices = { ...fresh };
      console.log(`📌 9:30 AM ET — session-open prices refreshed for ${Object.keys(sessionOpenPrices).length} symbols`);

      // Auto-reset daily: clear ONLY in-memory session state so today starts fresh
      // (do NOT delete option_trades or backtest_positions intraday)
      // Cooldowns & counters
      Object.keys(lastAlertTime).forEach(k => delete lastAlertTime[k]);
      Object.keys(lastAlertDirection).forEach(k => delete lastAlertDirection[k]);
      Object.keys(ticksAboveOrb).forEach(k => delete ticksAboveOrb[k]);
      Object.keys(ticksBelowOrb).forEach(k => delete ticksBelowOrb[k]);
      // ORB state — MUST be cleared so today's 15-min range builds fresh
      // (without this, yesterday's locked ORB levels persist and no breakouts fire)
      Object.keys(lockedOrbHigh).forEach(k => delete lockedOrbHigh[k]);
      Object.keys(lockedOrbLow).forEach(k => delete lockedOrbLow[k]);
      realOrbFetched = false;
      Object.keys(realSessHigh).forEach(k => delete realSessHigh[k]);
      Object.keys(realSessLow).forEach(k => delete realSessLow[k]);
      console.log(`🔔 9:30 AM ET — daily reset complete: alerts + ORB + real price state cleared for fresh session`);
    }
  }, 60_000);

  // Refresh VIX hourly
  setInterval(fetchVix, 60 * 60_000);

  // Refresh contracts every 12 hours
  setInterval(buildContractCache, 12 * 60 * 60_000);

  // Returns true during regular US market hours (9:30–16:00 ET, Mon–Fri)
  // Uses Intl.DateTimeFormat to reliably extract ET time parts regardless of server timezone.
  function isMarketOpen(): boolean {
    if (FORCE_MARKET_OPEN) return true;
    const now = new Date();
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const parts = fmt.formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    const weekday = get("weekday");
    const hour = parseInt(get("hour"), 10);
    const minute = parseInt(get("minute"), 10);
    if (["Sat", "Sun"].includes(weekday)) return false;
    const totalMins = hour * 60 + minute;
    return totalMins >= 9 * 60 + 30 && totalMins < 16 * 60;
  }

  // Market status endpoint — frontend polls this so it always matches server truth
  app.get("/api/market-status", (_req, res) => {
    const now = new Date();
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const parts = fmt.formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    const weekday = get("weekday");
    const hour = parseInt(get("hour"), 10);
    const minute = parseInt(get("minute"), 10);
    const second = parseInt(get("second"), 10);
    const isWeekday = !["Sat", "Sun"].includes(weekday);
    const totalMins = hour * 60 + minute;
    const open = isWeekday && totalMins >= 9 * 60 + 30 && totalMins < 16 * 60;

    // Compute seconds until next 9:30 AM ET open
    let secondsUntilOpen = 0;
    if (!open) {
      const currentTotalSecs = hour * 3600 + minute * 60 + second;
      const openSecs = 9 * 3600 + 30 * 60;
      const dayOrder = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
      const dayIdx = dayOrder.indexOf(weekday);
      if (isWeekday && currentTotalSecs < openSecs) {
        // Before open today
        secondsUntilOpen = openSecs - currentTotalSecs;
      } else {
        // After close, or weekend — find next weekday open
        const secsLeftToday = 86400 - currentTotalSecs;
        let daysAhead = 1;
        let nextDay = (dayIdx + 1) % 7;
        while (nextDay === 0 || nextDay === 6) { daysAhead++; nextDay = (dayIdx + daysAhead) % 7; }
        secondsUntilOpen = secsLeftToday + (daysAhead - 1) * 86400 + openSecs;
      }
    }

    const regime = getMarketRegime();
    res.json({ open, currentTimeET: `${get("hour")}:${get("minute")} ET`, secondsUntilOpen, regime });
  });

  // ORB status endpoint — fetch real 30-min bars and calculate actual ORB (pro/premium only)
  app.get("/api/orb-status", async (req, res) => {
    const plan = sessionPlanFromDb(
      (req.user as { email?: string })?.email,
      (req.user as { plan?: string | null })?.plan ?? null
    );
    if (!plan || !["pro", "premium"].includes(plan)) {
      return res.status(403).json({ message: "ORB panel requires Pro or Premium plan" });
    }
    try {
      await updateRealPriceState();
      // Force a fresh price fetch for every ORB status request so the UI
      // cards always reflect current prices, even if the cached prices
      // are still within PRICE_TTL from other server activity.
      lastPriceFetch = 0;
      const currentPrices = await fetchLivePrices();
      
      const etDate = getOrbFetchDate();
      
      const result = [];
      
      for (const symbol of SYMBOLS) {
        const current = currentPrices[symbol] ?? null;
        let orbHigh = 0;
        let orbLow = 999999;
        
        try {
          // Fetch 1-min bars from Schwab price history for ORB precision
          // Use ET wall-time conversion so ORB status remains correct in both EST and EDT.
          const start = etWallTimeToUtcMs(etDate, 9, 30);
          const end = etWallTimeToUtcMs(etDate, 10, 30);
          const params = new URLSearchParams({
            symbol: symbol.toUpperCase(),
            periodType: "day",
            period: "1",
            frequencyType: "minute",
            frequency: "1",
            needExtendedHoursData: "false",
            startDate: String(start),
            endDate: String(end),
          });
          const data = await fetchSchwabJsonAnyUser(`/marketdata/v1/pricehistory?${params.toString()}`);
          const candles = (data?.candles ?? data?.results) as Array<{ datetime?: number; t?: number; high?: number; h?: number; low?: number; l?: number }> | undefined;
          if (candles?.length) {
            // Filter to first 15 min (9:30–9:45 ET) — bars 9:30, 9:31, … 9:44
            const orbBars = candles.filter((b: any) => {
              const tms = normalizeSchwabCandleTimeMs(Number(b.datetime ?? b.t ?? 0));
              if (!Number.isFinite(tms)) return false;
              const { hour, minute } = getEtHourMinute(tms);
              return hour === 9 && minute >= 30 && minute < 45;
            });
            
            if (orbBars.length > 0) {
              orbHigh = Math.max(...orbBars.map((b: any) => Number(b.high ?? b.h)));
              orbLow  = Math.min(...orbBars.map((b: any) => Number(b.low ?? b.l)));
            }
          }
        } catch (_e) {
          // Keep ORB unresolved here; only real ORB values are accepted.
        }

        // Fallback to server-locked ORB if available (still real source),
        // but never synthesize fake ±1% ranges.
        if ((orbLow === 999999 || orbHigh === 0) && lockedOrbHigh[symbol] && lockedOrbLow[symbol]) {
          orbHigh = lockedOrbHigh[symbol];
          orbLow = lockedOrbLow[symbol];
        }
        if (orbLow === 999999 || orbHigh === 0 || orbHigh <= orbLow) {
          continue;
        }

        const refPrice = current;
        const currentDisplay = current ?? null;
        const status: "ABOVE" | "BELOW" | "INSIDE" =
          refPrice == null      ? "INSIDE"
          : refPrice > orbHigh  ? "ABOVE"
          : refPrice < orbLow   ? "BELOW"
          : "INSIDE";

        const distPct = refPrice == null ? 0
          : refPrice > orbHigh ? ((refPrice - orbHigh) / orbHigh) * 100
          : refPrice < orbLow  ? ((orbLow - refPrice) / orbLow) * 100
          : Math.min(((orbHigh - refPrice) / orbHigh) * 100, ((refPrice - orbLow) / orbLow) * 100);
        
        result.push({
          symbol, current: currentDisplay,
          orbHigh: parseFloat(orbHigh.toFixed(2)),
          orbLow:  parseFloat(orbLow.toFixed(2)),
          iv: parseFloat((cachedVix).toFixed(1)),
          status,
          distPct: parseFloat(distPct.toFixed(2)),
        });
      }
      
      result.sort((a, b) => {
        const order = { ABOVE: 0, BELOW: 1, INSIDE: 2 };
        if (order[a.status] !== order[b.status]) return order[a.status] - order[b.status];
        return b.distPct - a.distPct;
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ message: "Failed to fetch ORB status" });
    }
  });

  // Manually trigger ORB fetch and lock (from today's 9:30–10:00 Polygon bars) — pro/premium only
  app.post("/api/orb/lock", async (req, res) => {
    const plan = sessionPlanFromDb(
      (req.user as { email?: string })?.email,
      (req.user as { plan?: string | null })?.plan ?? null
    );
    if (!plan || !["pro", "premium"].includes(plan)) {
      return res.status(403).json({ message: "ORB panel requires Pro or Premium plan" });
    }
    try {
      const mins = getMarketMinutesSinceOpen();
      if (mins < 15) {
        return res.json({ ok: false, message: "ORB needs first 15 min (9:30–9:45); wait until after 9:45 AM ET" });
      }
      realOrbFetched = false; // allow fetch
      await updateRealPriceState();
      const count = Object.keys(lockedOrbHigh).length;
      res.json({ ok: true, locked: count, message: `ORB locked for ${count} symbols` });
    } catch (err) {
      res.status(500).json({ ok: false, message: (err as Error).message });
    }
  });

  // Prevent overlapping scanner runs (setInterval does not await async work).
  let scannerTickRunning = false;
  let backtestMonitorRunning = false;

// === CONTROLLED FALLBACK SYSTEM (GLOBAL SCOPE) ===
let lastAlertTimestamp: number | null = null;
let fallbackAlertsThisHour: number = 0;
let fallbackModeActive: boolean = false;
let currentHourKey: string = "";
let signalsRejectedCount: number = 0;

// Fallback mode configuration
const ALERT_DROUGHT_THRESHOLD_MS = 90 * 60 * 1000; // 90 minutes
const MAX_FALLBACK_ALERTS_PER_HOUR = 3;
const CRITICAL_CONDITIONS = ["orbBreakout", "gamma", "volume"]; // These can't be missing in fallback mode

// === CONTROLLED FALLBACK SYSTEM HELPER FUNCTIONS ===
// These functions must be defined after global variables to be accessible

function shouldAcceptFallbackAlert(filterHits: number, failedConditions: string[]): boolean {
  try {
    if (!fallbackModeActive) return false;
    if (filterHits < 4) return false; // Must have at least 4/5
    if (fallbackAlertsThisHour >= MAX_FALLBACK_ALERTS_PER_HOUR) return false;
    
    // Check if missing condition is critical
    const missingConditions = failedConditions.filter(cond => !CRITICAL_CONDITIONS.includes(cond));
    return missingConditions.length > 0; // At least one non-critical condition can be missing
  } catch (err) {
    console.error("Fallback logic error:", err);
    return false; // fail-safe: never crash system
  }
}

// === SIDEWAYS MARKET DETECTION ===
function isSidewaysRegime(): boolean {
  try {
    // Check VIX for low volatility (sideways market indicator)
    const vix = cachedVix;
    if (vix < 15) return true; // Low VIX indicates sideways market
    
    // Check if we're in a range-bound regime
    const regime = getMarketRegime();
    if (regime === "NEUTRAL") return true;
    
    return false;
  } catch (err) {
    console.error("Sideways market detection error:", err);
    return false; // fail-safe: never crash system
  }
}

// === CHEAPER CONTRACT PRIORITIZATION FOR FALLBACK MODE ===
function pickCheaperContractForFallback(qualifying: OptionChainContract[], S: number): OptionChainContract {
  try {
    // In fallback mode, prioritize cheaper contracts to reduce risk
    return qualifying
      .filter(c => c.premium <= PREFERRED_MAX_PREMIUM) // Prefer cheaper premium
      .sort((a, b) => {
        // Primary sort: lower premium
        const premiumDiff = a.premium - b.premium;
        if (Math.abs(premiumDiff) > 0.01) return premiumDiff;
        
        // Secondary sort: closer to ATM (for better delta)
        const aDist = Math.abs(a.strikePrice - S);
        const bDist = Math.abs(b.strikePrice - S);
        return aDist - bDist;
      })[0] || qualifying[0]; // Fallback to original if no cheaper options
  } catch (err) {
    console.error("Cheaper contract selection error:", err);
    return qualifying[0]; // fail-safe: return first contract
  }
}

  function getHourKey(): string {
    return new Date().toISOString().slice(0, 13); // YYYY-MM-DDTHH
  }

  function updateAlertDroughtTracking(): void {
    const now = Date.now();
    const hourKey = getHourKey();
    
    // Reset hourly counter if new hour
    if (hourKey !== currentHourKey) {
      currentHourKey = hourKey;
      fallbackAlertsThisHour = 0;
    }
    
    // Check if we should activate fallback mode
    const timeSinceLastAlert = lastAlertTimestamp ? now - lastAlertTimestamp : Infinity;
    const shouldActivateFallback = timeSinceLastAlert > ALERT_DROUGHT_THRESHOLD_MS && !fallbackModeActive;
    
    if (shouldActivateFallback) {
      fallbackModeActive = true;
      console.log(`=== FALLBACK MODE ACTIVATED ===`);
      console.log(`Time since last alert: ${Math.round(timeSinceLastAlert / 60000)} minutes`);
      console.log(`Signals rejected: ${signalsRejectedCount}`);
      console.log(`Will accept 4/5 conditions (missing non-critical only)`);
    }
  }

  
  function recordAlertSent(isFallback: boolean): void {
    lastAlertTimestamp = Date.now();
    if (isFallback) {
      fallbackAlertsThisHour++;
    } else {
      // Any 5/5 alert immediately disables fallback mode
      fallbackModeActive = false;
      console.log(`=== FALLBACK MODE DEACTIVATED ===`);
      console.log(`5/5 alert received, reverting to strict mode`);
    }
  }

  
  /** Persist alert + paper/backtest hooks (shared by buffer winner and LIVE_RANK_DISABLED path). */
  async function commitLiveRankedAlert(
    trade: any,
    rankScore: number,
    rankLabel: string,
    source: "buffer" | "immediate",
    isFallback: boolean = false,
    queuedAtMs?: number,
  ) {
    const symbol = String(trade?.symbol ?? "").toUpperCase();
    if (!symbol) return;
    const optionDirection = String(trade?.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
    const cooldownKey = `${symbol}_${optionDirection}`;
    const nowMs = Date.now();
    const cooldownUntilMs = sameSymbolAlertCooldownUntilMs.get(cooldownKey) ?? 0;
    if (cooldownUntilMs > nowMs) {
      const remainingMinutes = Math.max(1, Math.ceil((cooldownUntilMs - nowMs) / 60_000));
      console.warn("COOLDOWN_BLOCKED", { symbol, direction: optionDirection, cooldownKey, remainingMinutes });
      scannerDiagnostics.rank.lastBlockReason = "same_symbol_cooldown";
      bumpRankBlockReason("same_symbol_cooldown");
      scannerDiagnostics.lastOutcome = "rank_blocked";
      scannerDiagnostics.rank.blockedByRank += 1;
      return;
    }
    console.warn("COOLDOWN_ALLOWED", { symbol, direction: optionDirection, cooldownKey });
    const strictHits = Number(trade?.filterHits ?? 0);
    if (!Number.isFinite(strictHits) || strictHits < LIVE_ALERT_FILTER_HITS_REQUIRED) {
      console.warn(`BLOCKED ALERT ${trade?.symbol ?? "UNKNOWN"} reason=require_5_of_5_on_emit filterHits=${strictHits}`);
      return;
    }
    const alertLabel = isFallback ? "FALLBACK MODE" : "HIGH CONFIDENCE";
    const filterHits = trade.filterHits || 5;

    // Freshness: re-quote the option immediately before insert so the row's premium
    // reflects current Schwab market, not the buffered snapshot from up to ~window minutes ago.
    let freshPremium: number | null = null;
    try {
      const strikeNum = parseFloat(String(trade.strikePrice));
      const expiry = trade.expirationDate;
      const optionType = trade.optionType as "CALL" | "PUT";
      if (Number.isFinite(strikeNum) && expiry) {
        const occTicker = buildOccTicker(trade.symbol, strikeNum, expiry, optionType);
        const quote = await fetchLiveOptionPrice(trade.symbol, occTicker, "entry");
        if (quote != null && quote > 0) freshPremium = quote;
      }
    } catch (e) {
      console.warn(`Premium refresh failed for ${trade?.symbol}: ${(e as Error).message}`);
    }
    const tradeForInsert = freshPremium != null
      ? { ...trade, premium: freshPremium.toFixed(2) }
      : trade;

    let inserted: { id: number };
    try {
      inserted = await storage.insertTrade({
        ...tradeForInsert,
        rankScore,
        rankLabel,
        alertMode: alertLabel, // Add alert mode labeling
      });
    } catch (err) {
      logScannerInfra("DB_INSERT_FAILED", {
        stage: "insertTrade",
        symbol: symbol ?? null,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    const nextCooldownUntil = Date.now() + SAME_SYMBOL_ALERT_COOLDOWN_MS;
    sameSymbolAlertCooldownUntilMs.set(cooldownKey, nextCooldownUntil);
    console.warn("COOLDOWN_SET", {
      symbol,
      direction: optionDirection,
      cooldownKey,
      cooldownUntil: new Date(nextCooldownUntil).toISOString(),
    });

    if (typeof queuedAtMs === "number" && queuedAtMs > 0) {
      const delayMs = Math.max(0, Date.now() - queuedAtMs);
      recordAlertEmitDelayMs(delayMs);
    }
    lastAlertTime[trade.symbol] = Date.now();
    lastAlertDirection[trade.symbol] = trade.optionType.toUpperCase().startsWith("C") ? "CALL" : "PUT";
    
    // Record alert for fallback tracking
    recordAlertSent(isFallback);
    
    console.log(
      `Alert (${source}): ${trade.symbol} ${trade.optionType} $${trade.strikePrice} - ${filterHits}/5 filters · ${alertLabel} · rank ${rankLabel} ${rankScore}`,
    );

    try {
      const etDate = todayET();
      const [alertsSentToday, dailyCapitalUsed] = await Promise.all([
        countRankedAlertsEtDate(db, etDate),
        getDailyCapitalUsedUsd(db, etDate),
      ]);
      logAlertControlDecision({
        symbol: trade.symbol,
        score: rankScore,
        label: rankLabel,
        tradeCost: estimateLiveTradeCapitalUsd(trade),
        dailyCapitalUsed,
        alertsSentToday,
        decision: "SENT",
        reason: "accepted",
      });
    } catch (e) {
      console.warn("ALERT_CONTROL post-insert log failed:", e);
    }

    const direction = "LONG";
    const livePrices = await fetchLivePrices();
    const realStockNow = livePrices[trade.symbol] ?? parseFloat(trade.stockPrice);

    // Reuse the freshPremium already fetched for the row insert above; falls back to
    // the buffered snapshot premium if Schwab declined to quote.
    const rawEntryPremium = freshPremium != null
      ? freshPremium
      : (tradeForInsert.premium != null ? parseFloat(String(tradeForInsert.premium)) : NaN);

    const entryPremiumNumber = !Number.isNaN(rawEntryPremium) && rawEntryPremium > 0
      ? rawEntryPremium
      : 1.0;

    const entryPremium = entryPremiumNumber.toFixed(2);
    await maybeAutoPaperOrderFromAlert({ id: inserted.id, symbol: trade.symbol, premium: entryPremium });

    void appendTradeToSheet([
      trade.symbol,
      trade.expirationDate,
      trade.strikePrice,
      entryPremium,
      "",
      new Date().toISOString(),
      "",
      "",
      trade.optionType,
      inserted.id,
    ]);

    const existingOpenSameContract = await db.select({ id: backtestPositions.id })
      .from(backtestPositions)
      .where(and(
        eq(backtestPositions.status, "OPEN"),
        eq(backtestPositions.symbol, trade.symbol),
        eq(backtestPositions.optionType, trade.optionType),
        eq(backtestPositions.strikePrice, trade.strikePrice),
        eq(backtestPositions.expirationDate, trade.expirationDate),
      ))
      .limit(1);
    if (existingOpenSameContract.length > 0) {
      console.warn(`↩️ Skipping duplicate OPEN insert for ${trade.symbol} ${trade.optionType} ${trade.strikePrice} ${trade.expirationDate}`);
    } else {
      try {
        await storage.insertBacktestPosition({
          alertId: inserted.id,
          symbol: trade.symbol,
          direction,
          strategy: "SINGLE",
          strikePrice: trade.strikePrice,
          optionIV: trade.impliedVolatility,
          expirationDate: trade.expirationDate,
          optionType: trade.optionType,
          stockEntryPrice: String(realStockNow),
          entryPrice: entryPremium,
          currentPrice: entryPremium,
          exitPrice: null,
          exitTime: null,
          exitReason: null,
          pnlPct: "0",
          status: "OPEN",
          tradeDate: todayET(),
        });
        console.log(
          `📊 Backtest opened (live): ${direction} ${trade.symbol} ${trade.optionType} @ $${entryPremium} (stock $${realStockNow.toFixed(2)})`,
        );
      } catch (err) {
        logScannerInfra("DB_INSERT_FAILED", {
          stage: "insertBacktestPosition",
          symbol: trade?.symbol ?? null,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // Initialize memory manager for leak prevention
  initMemoryManager();

  // Limit logging in production to prevent memory bloat
  if (process.env.NODE_ENV === 'production') {
    const originalLog = console.log;
    console.log = (...args: any[]) => {
      // Only allow critical logs in production
      const msg = args.join(' ');
      if (msg.includes('ERROR') || msg.includes('WARN') || msg.includes('CRITICAL') || msg.includes('MEMORY')) {
        originalLog(...args);
      }
    };
  }

  // Scan every 10s — qualifies candidates; with ranking on, enqueues into a rolling window and emits the best mature signal.
  const runScannerCycle = async () => {
    if (!isMarketOpen()) return;
    if (scannerTickRunning) return;
    scannerTickRunning = true;
    scannerLastTickStartAt = Date.now();
    logScannerInfra("SCANNER_CYCLE_START", {
      at: new Date(scannerLastTickStartAt).toISOString(),
      successfulChainFetches: scannerSuccessfulChainFetches,
      failedChainFetches: scannerFailedChainFetches,
      lastSuccessfulFetch: scannerLastSuccessfulFetchAt > 0 ? new Date(scannerLastSuccessfulFetchAt).toISOString() : null,
    });
    try {
      await updateRealPriceState(); // refresh live prices, lock ORB, update ticks
      
      // Update alert drought tracking and fallback mode
      updateAlertDroughtTracking();
      const etNow = todayET();
      const pauseRemainingMs = await getLossStreakPauseRemainingMs(Date.now());
      if (pauseRemainingMs > 0) {
        scannerDiagnostics.lastOutcome = "blocked";
        scannerDiagnostics.blocked = { lossStreakPause: 1 };
        console.warn(`🚫 SCANNER_PAUSED reason=loss_streak_3 pauseRemainingMs=${pauseRemainingMs}`);
        return;
      }
      if (etNow !== scannerRankDiagEtDate) {
        scannerRankDiagEtDate = etNow;
        scannerDiagnostics.rank.qualifiedCandidates = 0;
        scannerDiagnostics.rank.blockedByRank = 0;
      }

      const trade = await generateQualifiedTrade();
      if (putPathDiagnosticsCyclesRemaining > 0) {
        putPathDiagnosticsCyclesRemaining = Math.max(0, putPathDiagnosticsCyclesRemaining - 1);
        console.warn("PUT_DIAGNOSTICS_CYCLE_COMPLETE", { at: new Date().toISOString() });
      }
      const rankDisabled = process.env.LIVE_RANK_DISABLED === "1";

      if (trade) {
        scannerDiagnostics.lastOutcome = "qualified";
        scannerDiagnostics.lastQualifiedTrade = {
          symbol: trade.symbol,
          optionType: trade.optionType,
          premium: Number(trade.premium),
          expirationDate: trade.expirationDate,
          strikePrice: Number(trade.strikePrice),
          at: Date.now(),
        };
        scannerDiagnostics.rank.qualifiedCandidates += 1;
      }

      if (rankDisabled) {
        if (!trade) return;
        const cutoff = new Date(Date.now() - ALERT_COOLDOWN_MS);
        const direction = String(trade.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
        const recentSameSymbol = await db
          .select({ timestamp: optionTrades.timestamp })
          .from(optionTrades)
          .where(and(
            eq(optionTrades.symbol, trade.symbol),
            eq(optionTrades.optionType, direction),
            gt(optionTrades.timestamp, cutoff),
            optionTradeIsVisible(),
          ))
          .orderBy(desc(optionTrades.timestamp))
          .limit(1);
        if (recentSameSymbol.length > 0) {
          const nowRankOff = Date.now();
          const lastTs = new Date(recentSameSymbol[0]!.timestamp as Date).getTime();
          const remainMin = Math.max(1, Math.ceil((ALERT_COOLDOWN_MS - (nowRankOff - lastTs)) / 60_000));
          logSymbolCooldownSkip(String(trade.symbol).toUpperCase(), remainMin, "rank_disabled_precheck");
          return;
        }

        const atMs = Date.now();
        const ranked = computeLiveSignalScore(trade, atMs);
        const tctx = await getRankThrottleContext(db, etNow, atMs);
        const sideways = await evaluateSidewaysPreTradeFilter({
          trade: trade as any,
          score: ranked.score,
          alertsSentToday: tctx.sentToday,
        });
        if (sideways.blocked) {
          console.warn("GLOBAL_SUPPRESSION_CHECK", {
            incomingTicker: trade.symbol,
            blockedBy: "sideways_filter",
            suppressionReason: `sideways_filter:${sideways.reason}`,
          });
          logAlertControlDecision({
            symbol: trade.symbol,
            score: ranked.score,
            label: ranked.label,
            tradeCost: estimateLiveTradeCapitalUsd(trade),
            dailyCapitalUsed: tctx.dailyCapitalUsed,
            alertsSentToday: tctx.sentToday,
            decision: "BLOCKED",
            reason: `sideways_filter:${sideways.reason}`,
          });
          scannerDiagnostics.rank.lastBlockReason = `sideways_filter:${sideways.reason}`;
          bumpRankBlockReason(`sideways_filter:${sideways.reason}`);
          scannerDiagnostics.lastOutcome = "rank_blocked";
          scannerDiagnostics.rank.blockedByRank += 1;
          return;
        }
        const ev = await evaluateLiveAlertEmit(
          db,
          etNow,
          { ...trade, symbol: trade.symbol },
          ranked.score,
          ranked.label,
          atMs,
          tctx,
        );
        scannerDiagnostics.rank.lastScore = ranked.score;
        scannerDiagnostics.rank.lastLabel = ranked.label;
        scannerDiagnostics.rank.sentTodayAtLastDecision = ev.alertsSentToday;
        scannerDiagnostics.rank.floorAtLastDecision = ev.floor;
        scannerDiagnostics.rank.bufferSize = 0;
        scannerDiagnostics.rank.bufferMaxScore = null;
        scannerDiagnostics.rank.bufferMaxCapacity = null;

        if (!ev.ok) {
          console.warn("GLOBAL_SUPPRESSION_CHECK", {
            incomingTicker: trade.symbol,
            blockedBy: "rank_capital_gate",
            suppressionReason: ev.reason,
          });
          scannerDiagnostics.rank.lastBlockReason = ev.reason;
          bumpRankBlockReason(ev.reason);
          scannerDiagnostics.rank.capitalUsedUsd = ev.dailyCapitalUsed;
          scannerDiagnostics.rank.lastTradeCostUsd = ev.tradeCost;
          scannerDiagnostics.rank.capitalRemainingUsd = Math.max(
            0,
            getDailyCapitalLimitUsd() - ev.dailyCapitalUsed,
          );
          if (ev.reason === "capital_limit") {
            scannerDiagnostics.lastOutcome = "capital_blocked";
          } else {
            scannerDiagnostics.lastOutcome = "rank_blocked";
            scannerDiagnostics.rank.blockedByRank += 1;
          }
          return;
        }

        const duplicateGateImmediate = await evaluateDuplicateAlertGate(trade as any, ranked.score, atMs);
        if (duplicateGateImmediate.blocked) {
          console.warn("GLOBAL_SUPPRESSION_CHECK", {
            incomingTicker: trade.symbol,
            blockedBy: String(trade.symbol ?? "").toUpperCase(),
            suppressionReason: duplicateGateImmediate.reason ?? "duplicate",
          });
          console.warn("SYMBOL_SKIPPED_DUPLICATE", {
            symbol: String(trade.symbol ?? "").toUpperCase(),
            reason: duplicateGateImmediate.reason ?? "duplicate",
          });
          duplicateAlertsBlockedCount += 1;
          scannerDiagnostics.rank.lastBlockReason = duplicateGateImmediate.reason ?? "duplicate";
          bumpRankBlockReason(duplicateGateImmediate.reason ?? "duplicate");
          scannerDiagnostics.lastOutcome = "rank_blocked";
          scannerDiagnostics.rank.blockedByRank += 1;
          return;
        }

        scannerDiagnostics.rank.capitalUsedUsd = ev.dailyCapitalUsed;
        scannerDiagnostics.rank.capitalRemainingUsd = ev.remainingAfter;
        scannerDiagnostics.rank.lastTradeCostUsd = ev.tradeCost;
        scannerDiagnostics.rank.lastCapitalReason = null;
        scannerDiagnostics.rank.lastBlockReason = null;

        const reservation = await reserveDailyCapitalForEmit(db, etNow, ev.tradeCost);
        if (!reservation.ok) {
          logAlertControlDecision({
            symbol: trade.symbol,
            score: ranked.score,
            label: ranked.label,
            tradeCost: ev.tradeCost,
            dailyCapitalUsed: reservation.alreadyAllocatedUsd + reservation.pendingReservedUsd,
            alertsSentToday: ev.alertsSentToday,
            decision: "BLOCKED",
            reason: "capital_limit",
          });
          scannerDiagnostics.lastOutcome = "capital_blocked";
          return;
        }
        try {
          await commitLiveRankedAlert(trade as any, ranked.score, ranked.label, "immediate", (trade.filterHits || 5) < 5, atMs);
        } finally {
          releaseDailyCapitalReservation(etNow, ev.tradeCost);
        }
        return;
      }

      if (trade) {
        const atMs = Date.now();
        const ranked = computeLiveSignalScore(trade, atMs);
        const tctx = await getRankThrottleContext(db, etNow, atMs);
        const sideways = await evaluateSidewaysPreTradeFilter({
          trade: trade as any,
          score: ranked.score,
          alertsSentToday: tctx.sentToday,
        });
        if (sideways.blocked) {
          console.warn("GLOBAL_SUPPRESSION_CHECK", {
            incomingTicker: trade.symbol,
            blockedBy: "sideways_filter",
            suppressionReason: `sideways_filter:${sideways.reason}`,
          });
          logAlertControlDecision({
            symbol: trade.symbol,
            score: ranked.score,
            label: ranked.label,
            tradeCost: estimateLiveTradeCapitalUsd(trade),
            dailyCapitalUsed: tctx.dailyCapitalUsed,
            alertsSentToday: tctx.sentToday,
            decision: "BLOCKED",
            reason: `sideways_filter:${sideways.reason}`,
          });
          bumpRankBlockReason(`sideways_filter:${sideways.reason}`);
        } else {
          const enqueueOutcome = enqueueLiveSignalBuffer(trade as any, ranked.score, ranked.label, atMs);
          if (enqueueOutcome === "rejected_low_score") {
            console.warn("GLOBAL_SUPPRESSION_CHECK", {
              incomingTicker: trade.symbol,
              blockedBy: "buffer_prune",
              suppressionReason: "low_score_buffer_prune",
            });
            // B-band signal rejected at the buffer door; record so the diagnostics panel
            // attributes it correctly and we don't log a noisy emit-attempt downstream.
            bumpRankBlockReason("low_score_buffer_prune");
          } else if (enqueueOutcome === "rejected_buffer_key_cap") {
            bumpRankBlockReason("buffer_key_cap");
          }
        }
      }

      const buf = getLiveBufferStats();
      scannerDiagnostics.rank.bufferSize = buf.size;
      scannerDiagnostics.rank.bufferMaxScore = buf.maxScore;
      scannerDiagnostics.rank.bufferMaxCapacity = buf.maxCapacity;

      const nowMs = Date.now();
      const selected = await selectBestBufferedSignal(db, etNow, nowMs, ALERT_COOLDOWN_MS);
      if (!selected) return;

      const tctx = await getRankThrottleContext(db, etNow, nowMs);
      scannerDiagnostics.rank.lastScore = selected.score;
      scannerDiagnostics.rank.lastLabel = selected.label;
      scannerDiagnostics.rank.sentTodayAtLastDecision = tctx.sentToday;
      scannerDiagnostics.rank.floorAtLastDecision = tctx.floor;
      scannerDiagnostics.rank.lastBlockReason = null;
      scannerDiagnostics.rank.capitalUsedUsd = selected.capital.used;
      scannerDiagnostics.rank.capitalRemainingUsd = selected.capital.remaining;
      scannerDiagnostics.rank.lastTradeCostUsd = selected.capital.cost;
      scannerDiagnostics.rank.lastCapitalReason = null;

      const sidewaysSelected = await evaluateSidewaysPreTradeFilter({
        trade: selected.trade as any,
        score: selected.score,
        alertsSentToday: tctx.sentToday,
      });
      if (sidewaysSelected.blocked) {
        console.warn("GLOBAL_SUPPRESSION_CHECK", {
          incomingTicker: selected.trade.symbol,
          blockedBy: "sideways_filter",
          suppressionReason: `sideways_filter:${sidewaysSelected.reason}`,
        });
        logAlertControlDecision({
          symbol: selected.trade.symbol,
          score: selected.score,
          label: selected.label,
          tradeCost: selected.capital.cost,
          dailyCapitalUsed: tctx.dailyCapitalUsed,
          alertsSentToday: tctx.sentToday,
          decision: "BLOCKED",
          reason: `sideways_filter:${sidewaysSelected.reason}`,
        });
        scannerDiagnostics.rank.lastBlockReason = `sideways_filter:${sidewaysSelected.reason}`;
        bumpRankBlockReason(`sideways_filter:${sidewaysSelected.reason}`);
        scannerDiagnostics.lastOutcome = "rank_blocked";
        scannerDiagnostics.rank.blockedByRank += 1;
        return;
      }

      const duplicateGateBuffered = await evaluateDuplicateAlertGate(selected.trade as any, selected.score, nowMs);
      if (duplicateGateBuffered.blocked) {
        console.warn("GLOBAL_SUPPRESSION_CHECK", {
          incomingTicker: selected.trade.symbol,
          blockedBy: String(selected.trade.symbol ?? "").toUpperCase(),
          suppressionReason: duplicateGateBuffered.reason ?? "duplicate",
        });
        console.warn("SYMBOL_SKIPPED_DUPLICATE", {
          symbol: String(selected.trade.symbol ?? "").toUpperCase(),
          reason: duplicateGateBuffered.reason ?? "duplicate",
        });
        duplicateAlertsBlockedCount += 1;
        scannerDiagnostics.rank.lastBlockReason = duplicateGateBuffered.reason ?? "duplicate";
        bumpRankBlockReason(duplicateGateBuffered.reason ?? "duplicate");
        scannerDiagnostics.lastOutcome = "rank_blocked";
        scannerDiagnostics.rank.blockedByRank += 1;
        return;
      }

      const reservation = await reserveDailyCapitalForEmit(db, etNow, selected.capital.cost);
      if (!reservation.ok) {
        console.warn("GLOBAL_SUPPRESSION_CHECK", {
          incomingTicker: selected.trade.symbol,
          blockedBy: "trade_cost_cap",
          suppressionReason: "capital_limit",
        });
        logAlertControlDecision({
          symbol: selected.trade.symbol,
          score: selected.score,
          label: selected.label,
          tradeCost: selected.capital.cost,
          dailyCapitalUsed: reservation.alreadyAllocatedUsd + reservation.pendingReservedUsd,
          alertsSentToday: tctx.sentToday,
          decision: "BLOCKED",
          reason: "capital_limit",
        });
        scannerDiagnostics.lastOutcome = "capital_blocked";
        return;
      }
      try {
        await commitLiveRankedAlert(selected.trade as any, selected.score, selected.label, "buffer", (selected.trade.filterHits || 5) < 5, selected.queuedAt);
      } finally {
        releaseDailyCapitalReservation(etNow, selected.capital.cost);
      }
      recordHourlyRankEmit(Date.now());
    } catch (err) {
      console.error("Error inserting qualified trade:", err);
    } finally {
      scannerTickRunning = false;
      scannerLastTickCompleteAt = Date.now();
      logScannerInfra("SCANNER_CYCLE_COMPLETE", {
        durationMs: scannerLastTickCompleteAt - scannerLastTickStartAt,
        successfulChainFetches: scannerSuccessfulChainFetches,
        failedChainFetches: scannerFailedChainFetches,
      });
      logScannerInfra("LAST_SUCCESSFUL_FETCH", {
        at: scannerLastSuccessfulFetchAt > 0 ? new Date(scannerLastSuccessfulFetchAt).toISOString() : null,
      });
      logScannerInfra("SCANNER_HEARTBEAT", {
        tickRunning: scannerTickRunning,
        lastCycleCompleteAt: new Date(scannerLastTickCompleteAt).toISOString(),
      });
      const sinceLastFetchMs = scannerLastSuccessfulFetchAt > 0 ? Date.now() - scannerLastSuccessfulFetchAt : Infinity;
      if (sinceLastFetchMs > 60_000) {
        logScannerInfra("FEED_STALL_DETECTED", {
          sinceLastFetchMs,
          failedChainFetches: scannerFailedChainFetches,
          successfulChainFetches: scannerSuccessfulChainFetches,
        });
      }
      try {
        const hn = Date.now();
        if (hn - lastScannerHealthLogAt >= SCANNER_HEALTH_LOG_MS) {
          lastScannerHealthLogAt = hn;
          const etH = todayET();
          const [sentH, usedH] = await Promise.all([
            countRankedAlertsEtDate(db, etH),
            getDailyCapitalUsedUsd(db, etH),
          ]);
          logScannerHealthSnapshot({
            alertsSentToday: sentH,
            dailyCapitalUsedUsd: usedH,
          });
        }
      } catch {
        /* health logging is best-effort */
      }
    }
  };
  scannerIntervalHandle = setInterval(runScannerCycle, 10_000);
  setInterval(() => {
    const now = Date.now();
    const usage = process.memoryUsage();
    logScannerInfra("MEMORY_HEARTBEAT", {
      heapUsedMb: Math.round((usage.heapUsed / 1024 / 1024) * 100) / 100,
      rssMb: Math.round((usage.rss / 1024 / 1024) * 100) / 100,
      scannerDurationMs: scannerLastTickCompleteAt - scannerLastTickStartAt,
      activeTimers: countActiveHandlesSafe(),
      activeListeners: process.listenerCount("uncaughtException") + process.listenerCount("unhandledRejection"),
    });
    const stalledForMs = now - Math.max(scannerLastTickStartAt, scannerLastTickCompleteAt);
    if (stalledForMs > 60_000) {
      logScannerInfra("FEED_STALL_DETECTED", {
        stalledForMs,
        scannerTickRunning,
        lastTickStartAt: scannerLastTickStartAt > 0 ? new Date(scannerLastTickStartAt).toISOString() : null,
        lastTickCompleteAt: new Date(scannerLastTickCompleteAt).toISOString(),
      });
      if (scannerIntervalHandle) {
        clearInterval(scannerIntervalHandle);
      }
      scannerTickRunning = false;
      scannerIntervalHandle = setInterval(runScannerCycle, 10_000);
    }
  }, 60_000);

  async function fetchSchwabOptionSnapshotRow(optionContract: string): Promise<any | null> {
    const q = await fetchSchwabOptionQuoteAnyUser(optionContract);
    if (!q) return null;
    return {
      last_quote: {
        bid: q.bid,
        ask: q.ask,
      },
    };
  }

  // Single-contract mark for repricing / live option fetch (Schwab only).
  async function fetchLiveOptionPrice(
    underlying: string,
    optionContract: string,
    mode: "entry" | "exit" = "exit",
  ): Promise<number | null> {
    const r = await fetchSchwabOptionSnapshotRow(optionContract);
    if (!r) return null;
    try {
      const price =
        mode === "entry"
          ? pickEntryPremium(r)
          : pickOptionSnapshotMark(r);
      return price > 0 ? price : null;
    } catch { /* ignore */ }
    return null;
  }

  // Fetch live option quote (bid/ask/last) from Schwab for a specific contract.
  async function fetchLiveOptionQuote(underlying: string, optionContract: string): Promise<{ bid: number | null; ask: number | null; last: number | null } | null> {
    const q = await fetchSchwabOptionQuoteAnyUser(optionContract);
    if (!q) return null;
    try {
      const bidN = toQuoteNum(q.bid);
      const askN = toQuoteNum(q.ask);
      const lastN = Number.isFinite(bidN) && Number.isFinite(askN) && bidN > 0 && askN > 0
        ? (bidN + askN) / 2
        : NaN;
      const bid = bidN > 0 ? bidN : null;
      const ask = askN > 0 ? askN : null;
      const last = lastN > 0 ? lastN : null;
      if (bid === null && ask === null && last === null) return null;
      return { bid, ask, last };
    } catch {
      return null;
    }
  }

  // Reprice an option position: use live Schwab option quote only.
  async function repriceOptionPositionAsync(pos: {
    entryPrice: string | null;
    strikePrice?: string | null;
    optionIV?: string | null;
    expirationDate?: string | null;
    optionType?: string | null;
    symbol?: string | null;
    direction?: string | null;
  }): Promise<{ currentPremium: number; pnlPct: number; fromLive: boolean }> {
    const entryPremium = parseFloat(pos.entryPrice as string);
    const strike = parseFloat(pos.strikePrice as string);
    const iv = parseFloat(pos.optionIV as string);
    const expiry = pos.expirationDate as string;
    const symbol = pos.symbol as string;
    if (!strike || !expiry || isNaN(entryPremium) || !symbol) {
      return { currentPremium: entryPremium, pnlPct: 0, fromLive: false };
    }

    const ticker = buildOccTicker(symbol, strike, expiry, pos.optionType as string);
    const livePrice = await fetchLiveOptionPrice(symbol, ticker);
    if (livePrice != null) {
      // P&L for this strategy is always based on a long option premium:
      // profit when premium increases, loss when premium decreases.
      const pnlLongPct = ((livePrice - entryPremium) / entryPremium) * 100;
      const pnlPct = pnlLongPct;
      return { currentPremium: livePrice, pnlPct, fromLive: true };
    }

    // No fallback marks: if no Polygon quote/last is available, keep at entry (flat).
    return { currentPremium: entryPremium, pnlPct: 0, fromLive: false };
  }

  // Sync version for callers that already have stock price (no model fallback)
  function repriceOptionPosition(pos: {
    entryPrice: string | null;
    strikePrice?: string | null;
    optionIV?: string | null;
    expirationDate?: string | null;
    optionType?: string | null;
  }, currentStockPrice: number): { currentPremium: number; pnlPct: number } {
    const entryPremium = parseFloat(pos.entryPrice as string);
    const strike = parseFloat(pos.strikePrice as string);
    const iv = parseFloat(pos.optionIV as string);
    const expiry = pos.expirationDate as string;
    // If missing repricing data, or no live quote path here, keep position flat.
    if (!strike || !expiry || isNaN(entryPremium)) {
      return { currentPremium: entryPremium, pnlPct: 0 };
    }

    return { currentPremium: entryPremium, pnlPct: 0 };
  }

  const peakPnlByPosId: Record<number, number> = {};

  // Live position monitor — uses shared POSITION_* env config (see GET /api/strategy/exit-settings).
  setInterval(async () => {
    if (!isMarketOpen()) return;
    if (backtestMonitorRunning) return;
    backtestMonitorRunning = true;
    try {
      await updateRealPriceState();
      let open = await storage.getOpenBacktestPositions();
      if (open.length === 0) {
        // No open positions — drop any leftover peak entries from prior closes.
        for (const k of Object.keys(peakPnlByPosId)) delete peakPnlByPosId[Number(k)];
        return;
      }

      // Stale-key cleanup (memory hardening 2026-05-01): with no fixed take-profit,
      // positions can stay open indefinitely. Drop peakPnlByPosId entries whose
      // position id is no longer in the OPEN set so the map stays bounded by
      // the live position count.
      const openIdSet = new Set<number>(open.map((p) => Number(p.id)));
      for (const k of Object.keys(peakPnlByPosId)) {
        if (!openIdSet.has(Number(k))) delete peakPnlByPosId[Number(k)];
      }

      // Active dedupe for OPEN rows: keep newest row per exact contract key.
      const byContract = new Map<string, typeof open>();
      for (const p of open) {
        const k = openPositionKey(p as any);
        if (!byContract.has(k)) byContract.set(k, []);
        byContract.get(k)!.push(p);
      }
      for (const [k, positions] of byContract.entries()) {
        if (positions.length <= 1) continue;
        const sorted = [...positions].sort((a, b) => {
          const ta = new Date((a.entryTime as any) ?? 0).getTime();
          const tb = new Date((b.entryTime as any) ?? 0).getTime();
          return tb - ta;
        });
        const keep = sorted[0];
        const closeDupes = sorted.slice(1);
        console.warn(`⚠️ Duplicate OPEN contract ${k}: ${positions.length}. Keeping id=${keep.id}, closing ${closeDupes.length} duplicates.`);
        for (const dup of closeDupes) {
          delete peakPnlByPosId[dup.id];
          await db.delete(backtestPositions).where(eq(backtestPositions.id, dup.id));
        }
      }
      open = await storage.getOpenBacktestPositions();
      if (open.length === 0) return;

      const exitCfg = resolvePositionExitConfig();
      const now = new Date();
      const etToday = todayET();
      // Rules match shared/position-exit-config.ts (defaults: stop -50%, trail arms ≥25%, trail width 5pp).
      const HIGH_TRIGGER = exitCfg.trailActivatePct;
      const TRAIL_PCT = exitCfg.trailDrawdownPct;
      const STOP_LOSS_PCT = exitCfg.stopLossPct;
      // Epsilon-tolerant comparison: pnlPct = ((cur-entry)/entry)*100 has FP
      // noise up to ~1e-13. Without epsilon, peak=41.999... and pnl=37.000...007
      // miss the exit threshold by 1 ULP. 1e-9 is well below any tradable
      // price granularity but absorbs the FP error.
      const EPS = 1e-9;

      for (const pos of open) {
        const exp = String(pos.expirationDate ?? "").slice(0, 10);
        if (exp && /^\d{4}-\d{2}-\d{2}$/.test(exp) && exp < etToday) {
          delete peakPnlByPosId[pos.id];
          await storage.updateBacktestPosition(pos.id, {
            currentPrice: "0.00",
            exitPrice: "0.00",
            exitTime: now,
            exitReason: "EXPIRED",
            pnlPct: "0.00",
            status: "CLOSED",
          });
          await recordPaperCloseFromPosition({
            sourceAlertId: Number(pos.alertId ?? 0),
            symbol: String(pos.symbol),
            // close leg marker for expired contracts
            exitPremium: 0.01,
          });
          continue;
        }
        const { currentPremium, pnlPct } = await repriceOptionPositionAsync(pos);
        if (!(pos.id in peakPnlByPosId)) peakPnlByPosId[pos.id] = pnlPct;
        const peak = Math.max(peakPnlByPosId[pos.id], pnlPct);
        peakPnlByPosId[pos.id] = peak;

        const inTrailingRegime =
          !exitCfg.trailingDisabled && peak + EPS >= HIGH_TRIGGER;

        if (pnlPct <= STOP_LOSS_PCT + EPS) {
          delete peakPnlByPosId[pos.id];
          await storage.updateBacktestPosition(pos.id, {
            currentPrice: currentPremium.toFixed(2),
            exitPrice: currentPremium.toFixed(2),
            exitTime: now,
            exitReason: "STOP_LOSS",
            pnlPct: pnlPct.toFixed(2),
            status: "CLOSED",
          });
          void fillExitOnSheet({
            symbol: pos.symbol,
            expiration: pos.expirationDate as string,
            strike: pos.strikePrice as string,
            entryPrice: pos.entryPrice as string,
            entryTime: (pos.entryTime as any)?.toString() ?? "",
            exitPrice: currentPremium.toFixed(2),
            exitTime: now.toISOString(),
            pnlPct: pnlPct.toFixed(2),
            optionType: pos.optionType as string,
            alertId: pos.alertId ?? null,
          });
          await recordPaperCloseFromPosition({
            sourceAlertId: Number(pos.alertId ?? 0),
            symbol: String(pos.symbol),
            exitPremium: Number(currentPremium),
          });
          console.log(`🔴 Backtest stopped out ${pos.optionType} ${pos.symbol}: ${pnlPct.toFixed(1)}% (≤ ${STOP_LOSS_PCT}%)`);
        } else if (inTrailingRegime && pnlPct <= peak - TRAIL_PCT + EPS) {
          delete peakPnlByPosId[pos.id];
          await storage.updateBacktestPosition(pos.id, {
            currentPrice: currentPremium.toFixed(2),
            exitPrice: currentPremium.toFixed(2),
            exitTime: now,
            exitReason: "PROFIT_TARGET",
            pnlPct: pnlPct.toFixed(2),
            status: "CLOSED",
          });
          void fillExitOnSheet({
            symbol: pos.symbol,
            expiration: pos.expirationDate as string,
            strike: pos.strikePrice as string,
            entryPrice: pos.entryPrice as string,
            entryTime: (pos.entryTime as any)?.toString() ?? "",
            exitPrice: currentPremium.toFixed(2),
            exitTime: now.toISOString(),
            pnlPct: pnlPct.toFixed(2),
            optionType: pos.optionType as string,
            alertId: pos.alertId ?? null,
          });
          await recordPaperCloseFromPosition({
            sourceAlertId: Number(pos.alertId ?? 0),
            symbol: String(pos.symbol),
            exitPremium: Number(currentPremium),
          });
          console.log(`✅ Backtest closed ${pos.optionType} ${pos.symbol}: ${pnlPct.toFixed(1)}% (trail from ${peak.toFixed(1)}%)`);
        } else if (
          !inTrailingRegime &&
          exitCfg.fixedTakeProfitPct != null &&
          peak + EPS >= exitCfg.fixedTakeProfitPct &&
          pnlPct <= exitCfg.fixedTakeProfitPct + EPS
        ) {
          delete peakPnlByPosId[pos.id];
          const entryPrem = parseFloat(String(pos.entryPrice ?? ""));
          const tgtPct = exitCfg.fixedTakeProfitPct;
          const bankPx =
            Number.isFinite(entryPrem) && entryPrem > 0 ? entryPrem * (1 + tgtPct / 100) : currentPremium;
          const bankStr = bankPx.toFixed(2);
          await storage.updateBacktestPosition(pos.id, {
            currentPrice: bankStr,
            exitPrice: bankStr,
            exitTime: now,
            exitReason: "PROFIT_TARGET",
            pnlPct: tgtPct.toFixed(2),
            status: "CLOSED",
          });
          void fillExitOnSheet({
            symbol: pos.symbol,
            expiration: pos.expirationDate as string,
            strike: pos.strikePrice as string,
            entryPrice: pos.entryPrice as string,
            entryTime: (pos.entryTime as any)?.toString() ?? "",
            exitPrice: bankStr,
            exitTime: now.toISOString(),
            pnlPct: tgtPct.toFixed(2),
            optionType: pos.optionType as string,
            alertId: pos.alertId ?? null,
          });
          await recordPaperCloseFromPosition({
            sourceAlertId: Number(pos.alertId ?? 0),
            symbol: String(pos.symbol),
            exitPremium: Number(bankPx),
          });
          console.log(`✅ Fixed take-profit bank ${pos.optionType} ${pos.symbol}: ${tgtPct}%`);
        } else {
          await storage.updateBacktestPosition(pos.id, {
            currentPrice: currentPremium.toFixed(2),
            pnlPct: pnlPct.toFixed(2),
          });
        }
      }
    } catch (err) {
      console.error("Backtest monitor error:", err);
    } finally {
      backtestMonitorRunning = false;
    }
  }, 30_000);

  // EOD auto-close intentionally disabled:
  // positions remain OPEN until strategy exits or manual clear.

  // --- Backtest API endpoints ---
  app.get("/api/backtest/today", async (req, res) => {
    try {
      const scopeAll = String(req.query.scope ?? "").toLowerCase() === "all";
      const scopeRecent2 = String(req.query.scope ?? "").toLowerCase() === "recent2";
      const date = selectedBacktestDate(req.query.date);
      let positions: any[] = [];
      if (scopeAll) {
        const runStartAt = await getRunStartAt();
        positions = await db.select().from(backtestPositions)
          .where(gte(backtestPositions.entryTime, runStartAt))
          .orderBy(desc(backtestPositions.entryTime))
          .limit(5000);
      } else if (scopeRecent2) {
        const d0 = etDateOffset(0);
        const d1 = etDateOffset(-1);
        positions = await db.select().from(backtestPositions)
          .where(inArray(backtestPositions.tradeDate, [d0, d1]))
          .orderBy(desc(backtestPositions.entryTime))
          .limit(5000);
      } else {
        const dated = await storage.getBacktestPositionsByDate(date);
        const openAllDates = await storage.getOpenBacktestPositions();
        // Always include currently open positions even if they were opened on a prior date.
        const byId = new Map<number, any>();
        for (const p of dated) byId.set(Number(p.id), p);
        for (const p of openAllDates) byId.set(Number(p.id), p);
        positions = Array.from(byId.values());
      }

      // Defensive duplicate detection (non-destructive): report only.
      const openBySymbol = new Map<string, typeof positions>();
      for (const p of positions) {
        if (p.status !== "OPEN") continue;
        if (!openBySymbol.has(p.symbol)) openBySymbol.set(p.symbol, []);
        openBySymbol.get(p.symbol)!.push(p);
      }
      for (const [symbol, rows] of openBySymbol.entries()) {
        if (rows.length <= 1) continue;
        console.warn(`⚠️ Duplicate OPEN positions detected in /api/backtest/today for ${symbol}: ${rows.length}.`);
      }

      // Keep positions OPEN after market close; no forced EOD finalization.

      // Reprice remaining open positions for display (live Polygon price when available)
      positions = positions.filter((p: any) => String(p.exitReason ?? "").toUpperCase() !== "VOID");
      const enriched = await Promise.all(positions.map(async (p) => {
        if (p.status === "CLOSED") return normalizeClosedPositionDisplayPnl(p);
        if (p.status === "OPEN" && p.strikePrice && p.expirationDate) {
          try {
            const { currentPremium, pnlPct } = await repriceOptionPositionAsync(p);
            return { ...p, currentPrice: currentPremium.toFixed(2), pnlPct: pnlPct.toFixed(2) };
          } catch {
            // Historical rows should still render even if repricing fails.
            return p;
          }
        }
        return p;
      }));
      res.json(enriched);
    } catch (err) {
      res.status(500).json({ message: "Failed to fetch backtest positions" });
    }
  });

  // Server source-of-truth summary for today's live backtest cards.
  // Includes restored rows and any newly inserted valid trades.
  app.get("/api/backtest/today-summary", async (req, res) => {
    try {
      const scopeAll = String(req.query.scope ?? "").toLowerCase() === "all";
      const scopeRecent2 = String(req.query.scope ?? "").toLowerCase() === "recent2";
      const date = selectedBacktestDate(req.query.date);
      let positions: any[] = [];
      if (scopeAll) {
        const runStartAt = await getRunStartAt();
        positions = await db.select().from(backtestPositions)
          .where(gte(backtestPositions.entryTime, runStartAt))
          .orderBy(desc(backtestPositions.entryTime))
          .limit(5000);
      } else if (scopeRecent2) {
        const d0 = etDateOffset(0);
        const d1 = etDateOffset(-1);
        positions = await db.select().from(backtestPositions)
          .where(inArray(backtestPositions.tradeDate, [d0, d1]))
          .orderBy(desc(backtestPositions.entryTime))
          .limit(5000);
      } else {
        const dated = await storage.getBacktestPositionsByDate(date);
        const openAllDates = await storage.getOpenBacktestPositions();
        // Summary must include open positions globally so the UI mirrors "Open Positions".
        const byId = new Map<number, any>();
        for (const p of dated) byId.set(Number(p.id), p);
        for (const p of openAllDates) byId.set(Number(p.id), p);
        positions = Array.from(byId.values());
      }

      // Keep positions OPEN after market close; no forced EOD finalization.

      positions = positions.filter((p: any) => String(p.exitReason ?? "").toUpperCase() !== "VOID");
      const enriched = await Promise.all(positions.map(async (p) => {
        if (p.status === "CLOSED") return normalizeClosedPositionDisplayPnl(p);
        if (p.status === "OPEN" && p.strikePrice && p.expirationDate) {
          try {
            const { currentPremium, pnlPct } = await repriceOptionPositionAsync(p);
            return { ...p, currentPrice: currentPremium.toFixed(2), pnlPct: pnlPct.toFixed(2) };
          } catch {
            return p;
          }
        }
        return p;
      }));

      res.json(summarizeTodayBacktest(enriched as any[]));
    } catch (_err) {
      res.status(500).json({ message: "Failed to fetch backtest summary" });
    }
  });

  // Reset a full multi-day test run into a clean slate.
  app.post("/api/backtest/reset-test-run", async (req, res) => {
    if (!requireDestructiveClear(res)) return;
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });
    try {
      const [positions, alerts, broker] = await Promise.all([
        db.delete(backtestPositions).returning({ id: backtestPositions.id }),
        db.delete(optionTrades).returning({ id: optionTrades.id }),
        db.delete(brokerPaperOrders).returning({ id: brokerPaperOrders.id }),
      ]);
      await setRunStartAt(new Date());
      Object.keys(lastAlertTime).forEach((k) => delete lastAlertTime[k]);
      Object.keys(lastAlertDirection).forEach((k) => delete lastAlertDirection[k]);
      res.json({
        ok: true,
        deleted: {
          positions: positions.length,
          alerts: alerts.length,
          brokerOrders: broker.length,
        },
      });
    } catch (e) {
      res.status(500).json({ ok: false, message: "Failed to reset test run", error: String(e) });
    }
  });

  // Clear backtest positions by date (admin only; defaults to today ET)
  app.post("/api/backtest/clear", async (req, res) => {
    if (!requireDestructiveClear(res)) return;
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) {
      return res.status(403).json({ message: "Admin only" });
    }
    try {
      const date = selectedBacktestDate(req.body?.date);
      const count = await storage.clearBacktestPositions(date);
      res.json({ cleared: count, date });
    } catch (err) {
      res.status(500).json({ message: String(err) });
    }
  });

  // Historical backtest — starts background job, returns immediately
  app.post("/api/backtest/historical", async (req, res) => {
    try {
      const userId = Number((req.user as any)?.id ?? 0);
      const months = Math.min(60, Math.max(1, parseInt((req.query.months as string) ?? "24") || 24));
      if (backtestJob.status === "running") {
        return res.json({ status: "running", progress: backtestJob.progress, symbolsDone: backtestJob.symbolsDone, symbolsTotal: backtestJob.symbolsTotal });
      }
      const probe = await fetchSchwabJsonForUser(userId, `/marketdata/v1/quotes?symbols=${encodeURIComponent("SPY")}`);
      if (!probe) {
        return res.status(503).json({ message: "Schwab market data not connected. Reconnect Schwab and try again." });
      }
      startBacktestJob(months, (p) => fetchSchwabJsonForUser(userId, p));
      res.json({ status: "started", symbolsTotal: backtestJob.symbolsTotal, estimatedMinutes: Math.min(45, 8 + Math.ceil(months / 3)) });
    } catch (err) {
      console.error("Historical backtest error:", err);
      res.status(500).json({ message: "Historical backtest failed" });
    }
  });

  // Historical backtest status — poll this after starting the job
  app.get("/api/backtest/historical/status", (_req, res) => {
    const j = backtestJob;
    if (j.status === "done" && j.result) {
      return res.json({ status: "done", progress: 100, symbolsDone: j.symbolsDone, symbolsTotal: j.symbolsTotal, result: j.result });
    }
    if (j.status === "error") {
      return res.json({ status: "error", error: j.error });
    }
    res.json({ status: j.status, progress: j.progress, symbolsDone: j.symbolsDone, symbolsTotal: j.symbolsTotal });
  });

  // Live prices endpoint
  app.get("/api/prices", async (_req, res) => {
    try { res.json(await fetchLivePrices()); }
    catch { res.status(500).json({ message: "Failed to fetch live prices" }); }
  });

  app.get("/api/scanner/health", async (_req, res) => {
    try {
      const cached = fromCache(scannerHealthCache);
      if (cached) return res.json(cached);
      const prices = await fetchLivePrices();
      const locked = SYMBOLS.filter((s) => Boolean(lockedOrbHigh[s] && lockedOrbLow[s])).length;
      const priced = Object.keys(prices).length;
      const connectedUsers = schwabTokensByUserId.size + schwabPaperTokensByUserId.size;
      const flow = getSignalFlowMetrics();
      const etDate = todayET();
      const [tradesSavedToday, fiveOfFiveSavedToday, alertsSentToday] = await Promise.all([
        db
          .select({ c: sql<number>`count(*)::int` })
          .from(optionTrades)
          .where(and(sql`DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York')) = ${etDate}`, optionTradeIsVisible()))
          .then((rows) => Number(rows[0]?.c ?? 0)),
        db
          .select({ c: sql<number>`count(*)::int` })
          .from(optionTrades)
          .where(and(
            sql`DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York')) = ${etDate}`,
            sql`coalesce(${optionTrades.filterHits}, 0) >= 5`,
            optionTradeIsVisible(),
          ))
          .then((rows) => Number(rows[0]?.c ?? 0)),
        countRankedAlertsEtDate(db, etDate),
      ]);
      const rowsRenderedHint = await storage.getLatestTrades(50).then((rows) => rows.length).catch(() => 0);
      const volumeRowsUsed = await storage.getLatestTrades(600).then((rows) => {
        const set = new Set<string>();
        for (const r of rows) {
          const symbol = String((r as any).symbol ?? "").toUpperCase();
          if (!symbol) continue;
          const vol = Number((r as any).volume ?? 0);
          if (vol > 0) set.add(symbol);
        }
        return set.size;
      }).catch(() => 0);
      const latestTrade = await storage.getLatestTrades(1).then((rows) => rows[0] ?? null).catch(() => null);
      const memUsage = process.memoryUsage();
      const delayStats = getAlertEmitDelayStatsMs();
      const liveBuf = getLiveBufferStats();
      const heapMb = Math.round(memUsage.heapUsed / 1024 / 1024);
      const rssMb = Math.round(memUsage.rss / 1024 / 1024);
      const heapTotalMb = Math.round(memUsage.heapTotal / 1024 / 1024);
      const arrayBuffersMb = Math.round((memUsage.arrayBuffers ?? 0) / 1024 / 1024);
      const externalMb = Math.round((memUsage.external ?? 0) / 1024 / 1024);
      // Node 17+ exposes the active handle/resource list. Use it best-effort
      // so a regression that leaks intervals or open sockets surfaces here.
      let activeIntervals = 0;
      let activeTimers = 0;
      let activeSockets = 0;
      try {
        const fn = (process as any).getActiveResourcesInfo as undefined | (() => string[]);
        if (typeof fn === "function") {
          const list = fn();
          for (const r of list) {
            if (r === "Immediate" || r === "Timeout") activeTimers++;
            else if (r === "TCPServerWrap" || r === "TCPSocketWrap" || r === "TCPWRAP") activeSockets++;
            else if (r === "TickObject") { /* noise, skip */ }
          }
          // Intervals are reported as "Timeout" by Node — we cannot distinguish
          // setInterval from setTimeout via this API. activeTimers is the union.
          activeIntervals = activeTimers;
        }
      } catch { /* best-effort only */ }
      // Memory pressure thresholds (tunable via env). Defaults sized for a 512 MB
      // Render plan: warn at 380 MB heap and 460 MB rss so we still have ~50 MB
      // breathing room before the platform OOM-kills the process.
      const heapWarnMb = Number(process.env.MEMORY_HEAP_WARN_MB ?? 380);
      const rssWarnMb = Number(process.env.MEMORY_RSS_WARN_MB ?? 460);
      const memoryPressure = heapMb >= heapWarnMb || rssMb >= rssWarnMb;
      if (memoryPressure) {
        // Throttle: only warn every 60s so we don't fill logs while pressure
        // is sustained.
        const nowMs = Date.now();
        if (nowMs - lastMemoryPressureLogAt > 60_000) {
          lastMemoryPressureLogAt = nowMs;
          console.warn(`MEMORY_PRESSURE heap=${heapMb}MB (warn>=${heapWarnMb}) rss=${rssMb}MB (warn>=${rssWarnMb}) heapTotal=${heapTotalMb}MB external=${externalMb}MB uptime=${Math.round(process.uptime())}s`);
        }
      }
      const out = {
        ok: true,
        marketOpen: isMarketOpen(),
        pricedSymbols: priced,
        orbLockedSymbols: locked,
        connectedSchwabUsers: connectedUsers,
        diagnostics: scannerDiagnostics,
        debug: {
          signalsScannedToday: flow.signalsGenerated,
          fiveOfFiveCandidatesFound: fiveOfFiveSavedToday,
          alertsSent: flow.alertsSent,
          rankedAlertsSentToday: alertsSentToday,
          duplicatesBlocked: duplicateAlertsBlockedCount,
          tradesSaved: tradesSavedToday,
          tradesReturnedByApi: rowsRenderedHint,
          volumeRowsUsed,
          uiRowsRenderedHint: rowsRenderedHint,
          lastTradeSymbol: latestTrade?.symbol ?? null,
          lastTradeTime: latestTrade?.timestamp ?? null,
          activeTab: "ALL/CALLS/PUTS",
          // Operations diagnostics panel:
          memory: {
            heapUsedMb: heapMb,
            heapTotalMb,
            rssMb,
            externalMb,
            arrayBuffersMb,
            uptimeSec: Math.round(process.uptime()),
            pressure: memoryPressure,
            heapWarnMb,
            rssWarnMb,
            activeIntervals,
            activeTimers,
            activeSockets,
            // Buffer/cache sizes that could grow unboundedly. Each one capped or
            // bounded by symbol set; surfaced here so a leak is visible early.
            bufferSizes: {
              liveSignalBuffer: liveBuf.size,
              liveSignalBufferMax: liveBuf.maxCapacity,
              alertEmitDelaySamples: alertEmitDelaySamplesMs.length,
              contractCacheSymbols: Object.keys(contractCache).length,
              ohlcCacheSymbols: Object.keys(ohlcCache).length,
              sidewaysCacheSymbols: sidewaysBySymbolCache.size,
              lastAlertTimeKeys: Object.keys(lastAlertTime).length,
              schwabTokenUsers: schwabTokensByUserId.size,
              schwabPaperTokenUsers: schwabPaperTokensByUserId.size,
              scannerBlockReasonKeys: Object.keys(scannerDiagnostics.rank.blockedReasonCounts).length,
            },
          },
          alertDelayMs: delayStats,
          blockedReasonCounts: scannerDiagnostics.rank.blockedReasonCounts,
          lastTickAt: scannerDiagnostics.lastRunAt,
          feedHealth: {
            schwabUsers: connectedUsers,
            pricedSymbols: priced,
            orbLockedSymbols: locked,
            marketOpen: isMarketOpen(),
          },
        },
      };
      scannerHealthCache = { value: out, expiresAt: Date.now() + 5_000 };
      res.json(out);
    } catch (err) {
      res.status(500).json({ ok: false, message: "scanner health failed", error: String(err) });
    }
  });

  // Daily summary: per-ET-date aggregate over the last N sessions for multi-day validation.
  // Used by the dashboard diagnostics panel + by humans comparing trend / sideways / volatile / news days.
  let dailySummaryCache: { value: any; expiresAt: number } | null = null;
  app.get("/api/daily-summary", async (req, res) => {
    try {
      if (dailySummaryCache && dailySummaryCache.expiresAt > Date.now()) {
        return res.json(dailySummaryCache.value);
      }
      const reqDays = Number(req.query?.days);
      const days = Number.isFinite(reqDays) && reqDays > 0 ? Math.min(30, Math.floor(reqDays)) : 5;
      // Aggregate every ranked alert for the last `days` sessions in ET. Capital used is
      // sum(premium * 100) per row (one contract per alert is the system's working assumption).
      const rows: Array<{
        et_date: string;
        alerts: number;
        avg_score: number | null;
        max_score: number | null;
        min_score: number | null;
        avg_premium: number | null;
        capital_usd: number | null;
        unique_symbols: number;
        top_symbol: string | null;
        top_symbol_share: number | null;
        a_plus_count: number;
        a_count: number;
        first_alert_at: Date | null;
        last_alert_at: Date | null;
      }> = await db.execute(sql`
        WITH per_day AS (
          SELECT
            DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York'))::text AS et_date,
            ${optionTrades.symbol}                                              AS symbol,
            ${optionTrades.rankScore}::numeric                                  AS score,
            ${optionTrades.rankLabel}                                           AS label,
            ${optionTrades.premium}::numeric                                    AS premium,
            ${optionTrades.timestamp}                                           AS ts
          FROM ${optionTrades}
          WHERE ${optionTrades.rankScore} IS NOT NULL
            AND coalesce(${optionTrades.archived}, false) = false
            AND DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York'))
                >= (CURRENT_DATE AT TIME ZONE 'America/New_York' - (${days}::int - 1) * INTERVAL '1 day')::date
        ),
        per_symbol AS (
          SELECT et_date, symbol, COUNT(*)::int AS n
          FROM per_day GROUP BY et_date, symbol
        ),
        top_symbol AS (
          SELECT DISTINCT ON (et_date) et_date, symbol AS top_symbol, n AS top_symbol_count
          FROM per_symbol ORDER BY et_date, n DESC, symbol ASC
        )
        SELECT
          d.et_date,
          COUNT(*)::int                                                AS alerts,
          ROUND(AVG(d.score)::numeric, 1)::float8                      AS avg_score,
          MAX(d.score)::float8                                         AS max_score,
          MIN(d.score)::float8                                         AS min_score,
          ROUND(AVG(d.premium)::numeric, 2)::float8                    AS avg_premium,
          ROUND((SUM(d.premium) * 100)::numeric, 0)::float8            AS capital_usd,
          COUNT(DISTINCT d.symbol)::int                                AS unique_symbols,
          MAX(t.top_symbol)                                            AS top_symbol,
          ROUND((MAX(t.top_symbol_count)::numeric / COUNT(*)) * 100, 1)::float8 AS top_symbol_share,
          SUM(CASE WHEN d.label = 'A+' THEN 1 ELSE 0 END)::int         AS a_plus_count,
          SUM(CASE WHEN d.label = 'A' THEN 1 ELSE 0 END)::int          AS a_count,
          MIN(d.ts)                                                    AS first_alert_at,
          MAX(d.ts)                                                    AS last_alert_at
        FROM per_day d
        LEFT JOIN top_symbol t ON t.et_date = d.et_date
        GROUP BY d.et_date
        ORDER BY d.et_date DESC
      `).then((r) => (r as any).rows ?? r);

      const formatted = (rows || []).map((r) => ({
        date: r.et_date,
        alerts: Number(r.alerts ?? 0),
        avgScore: r.avg_score != null ? Number(r.avg_score) : null,
        maxScore: r.max_score != null ? Number(r.max_score) : null,
        minScore: r.min_score != null ? Number(r.min_score) : null,
        avgPremium: r.avg_premium != null ? Number(r.avg_premium) : null,
        capitalUsd: r.capital_usd != null ? Number(r.capital_usd) : null,
        uniqueSymbols: Number(r.unique_symbols ?? 0),
        topSymbol: r.top_symbol ?? null,
        topSymbolSharePct: r.top_symbol_share != null ? Number(r.top_symbol_share) : null,
        aPlus: Number(r.a_plus_count ?? 0),
        a: Number(r.a_count ?? 0),
        firstAlertAt: r.first_alert_at,
        lastAlertAt: r.last_alert_at,
      }));

      const out = {
        ok: true,
        days,
        sessions: formatted,
        // Convenience aggregate across the window (last `days` sessions).
        rollup: {
          alerts: formatted.reduce((a, b) => a + b.alerts, 0),
          capitalUsd: formatted.reduce((a, b) => a + (b.capitalUsd ?? 0), 0),
          avgScore: formatted.length
            ? Number(
                (
                  formatted.reduce((a, b) => a + ((b.avgScore ?? 0) * b.alerts), 0) /
                  Math.max(1, formatted.reduce((a, b) => a + b.alerts, 0))
                ).toFixed(1),
              )
            : null,
          aPlus: formatted.reduce((a, b) => a + b.aPlus, 0),
          a: formatted.reduce((a, b) => a + b.a, 0),
        },
      };
      dailySummaryCache = { value: out, expiresAt: Date.now() + 30_000 };
      res.json(out);
    } catch (err) {
      console.error("daily-summary error:", err);
      res.status(500).json({ ok: false, message: "daily summary failed", error: String(err) });
    }
  });

  // -------------------- PROFITABILITY + CAPITAL EFFICIENCY --------------------
  // Read-only analytics endpoints over optionTrades JOIN backtestPositions.
  // Do NOT change emit policy, sizing, or core scoring without explicit data evidence.

  let pnlSummaryCache: { value: any; expiresAt: number } | null = null;
  app.get("/api/pnl-summary", async (req, res) => {
    try {
      if (pnlSummaryCache && pnlSummaryCache.expiresAt > Date.now()) {
        return res.json(pnlSummaryCache.value);
      }
      const reqDays = Number(req.query?.days);
      const days = Number.isFinite(reqDays) && reqDays > 0 ? Math.min(60, Math.floor(reqDays)) : 5;

      // Per-alert P/L join. backtest_positions.alert_id → option_trades.id.
      // hold_minutes is NULL while OPEN; computed on close.
      // Using existing columns only — no MFE/peak persistence in this iteration.
      const rows: any = await db.execute(sql`
        SELECT
          DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York'))::text  AS et_date,
          ${optionTrades.id}                                                   AS alert_id,
          ${optionTrades.symbol}                                               AS symbol,
          ${optionTrades.optionType}                                           AS option_type,
          ${optionTrades.rankScore}::numeric                                   AS score,
          ${optionTrades.rankLabel}                                            AS label,
          ${optionTrades.timestamp}                                            AS alerted_at,
          bp.entry_price::numeric                                              AS entry_premium,
          bp.exit_price::numeric                                               AS exit_premium,
          bp.pnl_pct::numeric                                                  AS pnl_pct,
          bp.exit_reason                                                       AS exit_reason,
          bp.status                                                            AS status,
          bp.entry_time                                                        AS entry_time,
          bp.exit_time                                                         AS exit_time,
          CASE WHEN bp.exit_time IS NOT NULL AND bp.entry_time IS NOT NULL
               THEN EXTRACT(EPOCH FROM (bp.exit_time - bp.entry_time)) / 60.0
               ELSE NULL END                                                   AS hold_minutes
        FROM ${optionTrades}
        LEFT JOIN backtest_positions bp ON bp.alert_id = ${optionTrades.id}
        WHERE ${optionTrades.rankScore} IS NOT NULL
          AND coalesce(${optionTrades.archived}, false) = false
          AND DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York'))
              >= (CURRENT_DATE AT TIME ZONE 'America/New_York' - (${days}::int - 1) * INTERVAL '1 day')::date
        ORDER BY ${optionTrades.timestamp} DESC
      `).then((r: any) => r.rows ?? r);

      type Row = {
        et_date: string;
        alert_id: number;
        symbol: string;
        option_type: string;
        score: string | number | null;
        label: string | null;
        alerted_at: string;
        entry_premium: string | number | null;
        exit_premium: string | number | null;
        pnl_pct: string | number | null;
        exit_reason: string | null;
        status: string | null;
        entry_time: string | null;
        exit_time: string | null;
        hold_minutes: string | number | null;
      };
      const items: Row[] = rows ?? [];
      const num = (v: any): number | null => {
        if (v == null) return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };

      // Per-day rollup
      const byDate = new Map<string, Row[]>();
      for (const r of items) {
        if (!byDate.has(r.et_date)) byDate.set(r.et_date, []);
        byDate.get(r.et_date)!.push(r);
      }
      const sessions = [...byDate.entries()]
        .sort((a, b) => (a[0] < b[0] ? 1 : -1))
        .map(([date, rs]) => {
          const closed = rs.filter((r) => (r.status ?? "") === "CLOSED" && num(r.pnl_pct) != null);
          const wins = closed.filter((r) => (num(r.pnl_pct) ?? 0) > 0);
          const losses = closed.filter((r) => (num(r.pnl_pct) ?? 0) < 0);
          const flats = closed.length - wins.length - losses.length;
          const open = rs.filter((r) => (r.status ?? "") === "OPEN").length;
          const sumPnl = closed.reduce((a, r) => a + (num(r.pnl_pct) ?? 0), 0);
          const avgPnlPct = closed.length ? sumPnl / closed.length : null;
          const avgWinPct = wins.length
            ? wins.reduce((a, r) => a + (num(r.pnl_pct) ?? 0), 0) / wins.length
            : null;
          const avgLossPct = losses.length
            ? losses.reduce((a, r) => a + (num(r.pnl_pct) ?? 0), 0) / losses.length
            : null;
          const avgHoldMin = closed.length
            ? closed.reduce((a, r) => a + (num(r.hold_minutes) ?? 0), 0) / closed.length
            : null;
          return {
            date,
            alerts: rs.length,
            closed: closed.length,
            open,
            wins: wins.length,
            losses: losses.length,
            flats,
            winRatePct: closed.length ? Math.round((wins.length / closed.length) * 1000) / 10 : null,
            avgPnlPct: avgPnlPct != null ? Math.round(avgPnlPct * 10) / 10 : null,
            avgWinPct: avgWinPct != null ? Math.round(avgWinPct * 10) / 10 : null,
            avgLossPct: avgLossPct != null ? Math.round(avgLossPct * 10) / 10 : null,
            avgHoldMin: avgHoldMin != null ? Math.round(avgHoldMin * 10) / 10 : null,
          };
        });

      // Top-line + tails
      const allClosed = items.filter((r) => (r.status ?? "") === "CLOSED" && num(r.pnl_pct) != null);
      const sortedByPnl = [...allClosed].sort((a, b) => (num(b.pnl_pct) ?? 0) - (num(a.pnl_pct) ?? 0));
      const top = sortedByPnl.slice(0, 5).map((r) => ({
        date: r.et_date,
        symbol: r.symbol,
        optionType: r.option_type,
        score: num(r.score),
        label: r.label,
        entryPremium: num(r.entry_premium),
        exitPremium: num(r.exit_premium),
        pnlPct: num(r.pnl_pct),
        holdMin: num(r.hold_minutes),
        exitReason: r.exit_reason,
      }));
      const worst = [...sortedByPnl].reverse().slice(0, 5).map((r) => ({
        date: r.et_date,
        symbol: r.symbol,
        optionType: r.option_type,
        score: num(r.score),
        label: r.label,
        entryPremium: num(r.entry_premium),
        exitPremium: num(r.exit_premium),
        pnlPct: num(r.pnl_pct),
        holdMin: num(r.hold_minutes),
        exitReason: r.exit_reason,
      }));

      const out = {
        ok: true,
        days,
        totals: {
          alerts: items.length,
          closed: allClosed.length,
          open: items.filter((r) => (r.status ?? "") === "OPEN").length,
          wins: allClosed.filter((r) => (num(r.pnl_pct) ?? 0) > 0).length,
          losses: allClosed.filter((r) => (num(r.pnl_pct) ?? 0) < 0).length,
          winRatePct: allClosed.length
            ? Math.round((allClosed.filter((r) => (num(r.pnl_pct) ?? 0) > 0).length / allClosed.length) * 1000) / 10
            : null,
          avgPnlPct: allClosed.length
            ? Math.round((allClosed.reduce((a, r) => a + (num(r.pnl_pct) ?? 0), 0) / allClosed.length) * 10) / 10
            : null,
        },
        sessions,
        topProfitOpportunities: top,
        worstPerformers: worst,
        sampleSizeWarning: allClosed.length < 30
          ? `n=${allClosed.length} closed trades; statistical confidence is low until n≥30. Treat as directional only.`
          : null,
      };
      pnlSummaryCache = { value: out, expiresAt: Date.now() + 30_000 };
      res.json(out);
    } catch (err) {
      console.error("pnl-summary error:", err);
      res.status(500).json({ ok: false, message: "pnl summary failed", error: String(err) });
    }
  });

  let scoreBucketsCache: { value: any; expiresAt: number } | null = null;
  app.get("/api/score-buckets", async (req, res) => {
    try {
      if (scoreBucketsCache && scoreBucketsCache.expiresAt > Date.now()) {
        return res.json(scoreBucketsCache.value);
      }
      const reqDays = Number(req.query?.days);
      const days = Number.isFinite(reqDays) && reqDays > 0 ? Math.min(60, Math.floor(reqDays)) : 5;

      // optionTrades.timestamp is `timestamp without time zone` storing UTC wall-clock;
      // convert via AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York' so HOUR/DOW are
      // ET-local (e.g. 14:17 UTC trade -> ET hour 10).
      const rows: any = await db.execute(sql`
        SELECT
          ${optionTrades.symbol}                                              AS symbol,
          ${optionTrades.rankLabel}                                           AS label,
          ${optionTrades.rankScore}::numeric                                  AS score,
          ${optionTrades.timestamp}                                           AS alerted_at,
          EXTRACT(DOW  FROM (${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York'))::int AS dow,
          EXTRACT(HOUR FROM (${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York'))::int AS hour_et,
          bp.pnl_pct::numeric                                                 AS pnl_pct,
          bp.status                                                           AS status
        FROM ${optionTrades}
        LEFT JOIN backtest_positions bp ON bp.alert_id = ${optionTrades.id}
        WHERE ${optionTrades.rankScore} IS NOT NULL
          AND coalesce(${optionTrades.archived}, false) = false
          AND DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York'))
              >= (CURRENT_DATE AT TIME ZONE 'America/New_York' - (${days}::int - 1) * INTERVAL '1 day')::date
      `).then((r: any) => r.rows ?? r);

      const num = (v: any): number | null => {
        if (v == null) return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };
      type R = { symbol: string; label: string | null; score: any; dow: number; hour_et: number; pnl_pct: any; status: string | null };
      const items: R[] = rows ?? [];

      const closed = items.filter((r) => (r.status ?? "") === "CLOSED" && num(r.pnl_pct) != null);
      function bucketStats(filter: (r: R) => boolean) {
        const subset = closed.filter(filter);
        const wins = subset.filter((r) => (num(r.pnl_pct) ?? 0) > 0);
        const losses = subset.filter((r) => (num(r.pnl_pct) ?? 0) < 0);
        const totalAlerts = items.filter(filter).length;
        const sum = subset.reduce((a, r) => a + (num(r.pnl_pct) ?? 0), 0);
        return {
          alerts: totalAlerts,
          closed: subset.length,
          wins: wins.length,
          losses: losses.length,
          winRatePct: subset.length ? Math.round((wins.length / subset.length) * 1000) / 10 : null,
          avgPnlPct: subset.length ? Math.round((sum / subset.length) * 10) / 10 : null,
        };
      }

      const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      const out = {
        ok: true,
        days,
        byLabel: {
          "A+": bucketStats((r) => r.label === "A+"),
          A: bucketStats((r) => r.label === "A"),
        },
        bySymbol: [...new Set(items.map((r) => r.symbol))]
          .map((sym) => ({ symbol: sym, ...bucketStats((r) => r.symbol === sym) }))
          .sort((a, b) => b.alerts - a.alerts),
        byWeekday: [0, 1, 2, 3, 4, 5, 6]
          .map((dow) => ({ dow, name: dayNames[dow]!, ...bucketStats((r) => r.dow === dow) }))
          .filter((d) => d.alerts > 0),
        byHourEt: Array.from({ length: 24 }, (_, h) => h)
          .map((hr) => ({ hour: hr, ...bucketStats((r) => r.hour_et === hr) }))
          .filter((h) => h.alerts > 0),
        sampleSizeWarning: closed.length < 30
          ? `n=${closed.length} closed trades; per-bucket win rates are advisory only until n≥30 per bucket.`
          : null,
      };
      scoreBucketsCache = { value: out, expiresAt: Date.now() + 30_000 };
      res.json(out);
    } catch (err) {
      console.error("score-buckets error:", err);
      res.status(500).json({ ok: false, message: "score buckets failed", error: String(err) });
    }
  });

  // Sizing recommendation derived from real per-label win rate. Returns multipliers,
  // never modifies the live emit/order path. Honors current MAX_TRADE_COST and DAILY_CAPITAL.
  app.get("/api/sizing-recommendation", async (req, res) => {
    try {
      const reqDays = Number(req.query?.days);
      const days = Number.isFinite(reqDays) && reqDays > 0 ? Math.min(60, Math.floor(reqDays)) : 10;

      const rows: any = await db.execute(sql`
        SELECT
          ${optionTrades.rankLabel}     AS label,
          bp.pnl_pct::numeric           AS pnl_pct,
          bp.entry_price::numeric       AS entry_premium,
          bp.status                     AS status
        FROM ${optionTrades}
        LEFT JOIN backtest_positions bp ON bp.alert_id = ${optionTrades.id}
        WHERE ${optionTrades.rankScore} IS NOT NULL
          AND coalesce(${optionTrades.archived}, false) = false
          AND DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York'))
              >= (CURRENT_DATE AT TIME ZONE 'America/New_York' - (${days}::int - 1) * INTERVAL '1 day')::date
      `).then((r: any) => r.rows ?? r);

      const dailyCapUsd = getDailyCapitalLimitUsd();
      const num = (v: any): number | null => {
        if (v == null) return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };
      const items = (rows ?? []) as Array<{ label: string; pnl_pct: any; entry_premium: any; status: string | null }>;
      const closed = items.filter((r) => (r.status ?? "") === "CLOSED" && num(r.pnl_pct) != null);
      function bucket(label: "A+" | "A") {
        const subset = closed.filter((r) => r.label === label);
        const wins = subset.filter((r) => (num(r.pnl_pct) ?? 0) > 0).length;
        const winRate = subset.length ? wins / subset.length : null;
        const avg = subset.length
          ? subset.reduce((a, r) => a + (num(r.pnl_pct) ?? 0), 0) / subset.length
          : null;
        const expectancy = avg; // average % per closed trade in this bucket
        return { label, n: subset.length, winRate, expectancy };
      }
      const aPlus = bucket("A+");
      const a = bucket("A");

      // Multiplier policy:
      //  - Default 1.0 when sample is too small (n<30 per bucket).
      //  - When sample sufficient and expectancy positive, scale up to a cap.
      //  - Never propose >2.0x (hard ceiling for safety even with great data).
      const SAMPLE_FLOOR = 30;
      const HARD_CEIL = 2.0;
      function multiplier(b: { n: number; winRate: number | null; expectancy: number | null }): number {
        if (b.n < SAMPLE_FLOOR) return 1.0;
        const wr = b.winRate ?? 0;
        const ex = b.expectancy ?? 0;
        if (ex <= 0 || wr <= 0.5) return 1.0;
        // scale: 1.0 baseline; +0.25 per +5pp winRate above 50%; +0.25 per +10% expectancy above 0
        let mult = 1.0 + Math.max(0, (wr - 0.5) / 0.05) * 0.25 + Math.max(0, ex / 10) * 0.25;
        if (mult > HARD_CEIL) mult = HARD_CEIL;
        return Math.round(mult * 100) / 100;
      }

      const aPlusMult = multiplier(aPlus);
      const aMult = multiplier(a);

      // Project capital usage if recommended sizing applied and fully consumed daily cap.
      // We do NOT change anything on the live path — this is advisory output.
      const out = {
        ok: true,
        days,
        dailyCapUsd,
        buckets: {
          "A+": {
            sampleSize: aPlus.n,
            winRatePct: aPlus.winRate != null ? Math.round(aPlus.winRate * 1000) / 10 : null,
            avgPnlPct: aPlus.expectancy != null ? Math.round(aPlus.expectancy * 10) / 10 : null,
            sizingMultiplier: aPlusMult,
          },
          A: {
            sampleSize: a.n,
            winRatePct: a.winRate != null ? Math.round(a.winRate * 1000) / 10 : null,
            avgPnlPct: a.expectancy != null ? Math.round(a.expectancy * 10) / 10 : null,
            sizingMultiplier: aMult,
          },
        },
        applied: false,
        applyNote:
          "Advisory only. The live emit and paper-order paths are unchanged. " +
          "Recommendation requires n>=30 closed trades per bucket before any code change.",
        sampleSizeWarning: closed.length < SAMPLE_FLOOR
          ? `n=${closed.length} closed trades total; per-bucket multipliers are pinned to 1.0 until n>=${SAMPLE_FLOOR} per bucket.`
          : null,
      };
      res.json(out);
    } catch (err) {
      console.error("sizing-recommendation error:", err);
      res.status(500).json({ ok: false, message: "sizing recommendation failed", error: String(err) });
    }
  });

  // Consolidated per-day session review for the 5-session data-collection window.
  // Read-only join across optionTrades + backtestPositions. Does NOT affect emit
  // policy, sizing, or any live behavior. Designed so the same endpoint URL is
  // queried at the end of each session and the array grows by one row per day.
  let sessionReviewCache: { value: any; expiresAt: number } | null = null;
  app.get("/api/session-review", async (req, res) => {
    try {
      if (sessionReviewCache && sessionReviewCache.expiresAt > Date.now()) {
        return res.json(sessionReviewCache.value);
      }
      const reqDays = Number(req.query?.days);
      const days = Number.isFinite(reqDays) && reqDays > 0 ? Math.min(60, Math.floor(reqDays)) : 5;

      const rows: any = await db.execute(sql`
        SELECT
          DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York'))::text AS et_date,
          EXTRACT(HOUR FROM (${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York'))::int AS hour_et,
          ${optionTrades.symbol}                                              AS symbol,
          ${optionTrades.optionType}                                          AS option_type,
          ${optionTrades.rankLabel}                                           AS label,
          ${optionTrades.rankScore}::numeric                                  AS score,
          ${optionTrades.premium}::numeric                                    AS premium,
          bp.entry_price::numeric                                             AS entry_premium,
          bp.exit_price::numeric                                              AS exit_premium,
          bp.pnl_pct::numeric                                                 AS pnl_pct,
          bp.exit_reason                                                      AS exit_reason,
          bp.status                                                           AS status,
          bp.entry_time                                                       AS entry_time,
          bp.exit_time                                                        AS exit_time
        FROM ${optionTrades}
        LEFT JOIN backtest_positions bp ON bp.alert_id = ${optionTrades.id}
        WHERE ${optionTrades.rankScore} IS NOT NULL
          AND coalesce(${optionTrades.archived}, false) = false
          AND DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York'))
              >= (CURRENT_DATE AT TIME ZONE 'America/New_York' - (${days}::int - 1) * INTERVAL '1 day')::date
        ORDER BY ${optionTrades.timestamp} DESC
      `).then((r: any) => r.rows ?? r);

      type Row = {
        et_date: string;
        hour_et: number;
        symbol: string;
        option_type: string;
        label: string | null;
        score: any;
        premium: any;
        entry_premium: any;
        exit_premium: any;
        pnl_pct: any;
        exit_reason: string | null;
        status: string | null;
        entry_time: string | null;
        exit_time: string | null;
      };
      const items: Row[] = rows ?? [];
      const num = (v: any): number | null => {
        if (v == null) return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };

      // Group by ET date
      const byDate = new Map<string, Row[]>();
      for (const r of items) {
        if (!byDate.has(r.et_date)) byDate.set(r.et_date, []);
        byDate.get(r.et_date)!.push(r);
      }

      const dailyRecords = [...byDate.entries()]
        .sort((a, b) => (a[0] < b[0] ? 1 : -1))
        .map(([date, rs]) => {
          const closed = rs.filter((r) => (r.status ?? "") === "CLOSED" && num(r.pnl_pct) != null);
          const open = rs.filter((r) => (r.status ?? "") === "OPEN");
          const wins = closed.filter((r) => (num(r.pnl_pct) ?? 0) > 0);
          const losses = closed.filter((r) => (num(r.pnl_pct) ?? 0) < 0);
          const aPlus = rs.filter((r) => r.label === "A+");
          const aBand = rs.filter((r) => r.label === "A");
          const aPlusClosed = aPlus.filter((r) => (r.status ?? "") === "CLOSED" && num(r.pnl_pct) != null);
          const aBandClosed = aBand.filter((r) => (r.status ?? "") === "CLOSED" && num(r.pnl_pct) != null);

          // Symbol concentration
          const bySymbol = new Map<string, number>();
          for (const r of rs) bySymbol.set(r.symbol, (bySymbol.get(r.symbol) ?? 0) + 1);
          const sortedSyms = [...bySymbol.entries()].sort((a, b) => b[1] - a[1]);
          const topSymbol = sortedSyms[0]?.[0] ?? null;
          const topSymbolShare = sortedSyms[0] ? (sortedSyms[0][1] / rs.length) * 100 : null;

          // Best hour ET (highest win rate among hours that closed >=1 trade;
          // if multiple tied, take the one with most closed trades)
          const byHour = new Map<number, Row[]>();
          for (const r of rs) {
            if (!byHour.has(r.hour_et)) byHour.set(r.hour_et, []);
            byHour.get(r.hour_et)!.push(r);
          }
          let bestHour: { hour: number; winRatePct: number; closed: number } | null = null;
          for (const [hr, hrs] of byHour.entries()) {
            const c = hrs.filter((r) => (r.status ?? "") === "CLOSED" && num(r.pnl_pct) != null);
            if (c.length === 0) continue;
            const w = c.filter((r) => (num(r.pnl_pct) ?? 0) > 0).length;
            const wr = (w / c.length) * 100;
            if (
              !bestHour ||
              wr > bestHour.winRatePct ||
              (wr === bestHour.winRatePct && c.length > bestHour.closed)
            ) {
              bestHour = { hour: hr, winRatePct: Math.round(wr * 10) / 10, closed: c.length };
            }
          }

          // Capital used: premium * 100 * 1 contract per alert
          const capitalUsd = rs.reduce((a, r) => a + (num(r.premium) ?? 0) * 100, 0);

          // Max drawdown: worst single closed pnl% on the day
          let maxDrawdownPct: number | null = null;
          for (const r of closed) {
            const p = num(r.pnl_pct);
            if (p == null) continue;
            if (maxDrawdownPct == null || p < maxDrawdownPct) maxDrawdownPct = p;
          }

          const sumPnl = closed.reduce((a, r) => a + (num(r.pnl_pct) ?? 0), 0);
          const avgPnlPct = closed.length ? sumPnl / closed.length : null;
          const winRatePct = closed.length ? (wins.length / closed.length) * 100 : null;
          const aPlusWinRate = aPlusClosed.length
            ? (aPlusClosed.filter((r) => (num(r.pnl_pct) ?? 0) > 0).length / aPlusClosed.length) * 100
            : null;
          const aBandWinRate = aBandClosed.length
            ? (aBandClosed.filter((r) => (num(r.pnl_pct) ?? 0) > 0).length / aBandClosed.length) * 100
            : null;
          const aPlusAvgPnl = aPlusClosed.length
            ? aPlusClosed.reduce((a, r) => a + (num(r.pnl_pct) ?? 0), 0) / aPlusClosed.length
            : null;
          const aBandAvgPnl = aBandClosed.length
            ? aBandClosed.reduce((a, r) => a + (num(r.pnl_pct) ?? 0), 0) / aBandClosed.length
            : null;

          return {
            date,
            alertsSent: rs.length,
            closedTrades: closed.length,
            openPositions: open.length,
            wins: wins.length,
            losses: losses.length,
            winRatePct: winRatePct != null ? Math.round(winRatePct * 10) / 10 : null,
            avgPnlPct: avgPnlPct != null ? Math.round(avgPnlPct * 10) / 10 : null,
            maxDrawdownPct: maxDrawdownPct != null ? Math.round(maxDrawdownPct * 10) / 10 : null,
            aPlus: {
              alerts: aPlus.length,
              closed: aPlusClosed.length,
              winRatePct: aPlusWinRate != null ? Math.round(aPlusWinRate * 10) / 10 : null,
              avgPnlPct: aPlusAvgPnl != null ? Math.round(aPlusAvgPnl * 10) / 10 : null,
            },
            a: {
              alerts: aBand.length,
              closed: aBandClosed.length,
              winRatePct: aBandWinRate != null ? Math.round(aBandWinRate * 10) / 10 : null,
              avgPnlPct: aBandAvgPnl != null ? Math.round(aBandAvgPnl * 10) / 10 : null,
            },
            topSymbol,
            topSymbolSharePct: topSymbolShare != null ? Math.round(topSymbolShare * 10) / 10 : null,
            bestHourEt: bestHour,
            capitalUsd: Math.round(capitalUsd),
          };
        });

      // Window-level rollup across all sessions captured so far
      const allClosed = items.filter((r) => (r.status ?? "") === "CLOSED" && num(r.pnl_pct) != null);
      const allWins = allClosed.filter((r) => (num(r.pnl_pct) ?? 0) > 0);
      const winRatePct = allClosed.length ? (allWins.length / allClosed.length) * 100 : null;
      const avgPnlPct = allClosed.length
        ? allClosed.reduce((a, r) => a + (num(r.pnl_pct) ?? 0), 0) / allClosed.length
        : null;
      const sessionsCaptured = dailyRecords.length;
      const sessionsTarget = 5;

      const out = {
        ok: true,
        days,
        sessionsCaptured,
        sessionsTarget,
        sessionsRemaining: Math.max(0, sessionsTarget - sessionsCaptured),
        readyForReview: sessionsCaptured >= sessionsTarget,
        dailyRecords,
        rollup: {
          alerts: items.length,
          closed: allClosed.length,
          wins: allWins.length,
          losses: allClosed.length - allWins.length,
          winRatePct: winRatePct != null ? Math.round(winRatePct * 10) / 10 : null,
          avgPnlPct: avgPnlPct != null ? Math.round(avgPnlPct * 10) / 10 : null,
        },
        sampleSizeWarning: allClosed.length < 30
          ? `n=${allClosed.length} closed trades across ${sessionsCaptured} session(s). ` +
            `Per the data-collection mission, no logic changes until n>=30 closed trades and >=5 sessions.`
          : null,
        notes: [
          "All metrics derived from optionTrades JOIN backtest_positions only.",
          "max_drawdown_pct = worst single closed trade pnl% for the day (negative number).",
          "best_hour_et = ET hour with highest win rate (tie-break: most closed trades).",
          "capital_used = sum(premium * 100) over all alerts that day; sizing currently 1 contract.",
          "Crashes/memory: live snapshot at /api/scanner/health; crash counts via Render logs.",
        ],
      };
      sessionReviewCache = { value: out, expiresAt: Date.now() + 30_000 };
      res.json(out);
    } catch (err) {
      console.error("session-review error:", err);
      res.status(500).json({ ok: false, message: "session review failed", error: String(err) });
    }
  });

  app.get("/api/debug/system-proof", async (_req, res) => {
    if (process.env.NODE_ENV !== "development") {
      return res.status(403).json({ message: "Debug endpoint is development-only" });
    }
    try {
      const latestTrades = await storage.getLatestTrades(10);
      const latestPositions = await db
        .select()
        .from(backtestPositions)
        .orderBy(desc(backtestPositions.entryTime))
        .limit(10);
      const orbSample = SYMBOLS.slice(0, 8).map((symbol) => {
        const current = livePrices[symbol] ?? null;
        const orbHigh = lockedOrbHigh[symbol] ?? null;
        const orbLow = lockedOrbLow[symbol] ?? null;
        const status =
          current == null || orbHigh == null || orbLow == null
            ? "UNKNOWN"
            : current > orbHigh
              ? "ABOVE"
              : current < orbLow
                ? "BELOW"
                : "INSIDE";
        return { symbol, current, orbHigh, orbLow, status };
      });
      const optionsFlowAgeMs = Date.now() - (optionsFlowCache.ts || 0);
      const optionsFlowSample = Object.entries(optionsFlowCache.data)
        .slice(0, 8)
        .map(([symbol, row]) => ({
          symbol,
          callVol: row.callVol,
          putVol: row.putVol,
          largeCallCount: row.largeCallCount,
          largePutCount: row.largePutCount,
        }));
      const flowTapeSample = largeFlowTapeCache.data.slice(0, 8);
      return res.json({
        phase1_raw_samples: schwabDebugSamples.slice(-12),
        phase2_pipeline: {
          alert_system_version: ALERT_SYSTEM_VERSION,
          parsed_live_prices_count: Object.keys(livePrices).length,
          parsed_live_prices_sample: Object.entries(livePrices).slice(0, 8).map(([symbol, price]) => ({ symbol, price })),
          cached_options_flow_age_ms: optionsFlowAgeMs,
          cached_options_flow_sample: optionsFlowSample,
          cached_flow_tape_sample: flowTapeSample,
          ui_orb_payload_sample: orbSample,
          ui_trades_payload_sample: latestTrades,
          stored_backtest_positions_sample: latestPositions,
          scanner_diagnostics: scannerDiagnostics,
        },
      });
    } catch (err) {
      res.status(500).json({ message: "debug proof failed", error: String(err) });
    }
  });

  type LargeFlowOrder = {
    ticker: string;
    optionType: "call" | "put";
    strikePrice: number;
    expirationDate: string;
    volume: number;
    openInterest: number;
    premium: number;
    notional: number;
    volOi: number;
    /** Largest bid depth seen on OPTIONS_BOOK (contracts), if streamed. */
    bookBidDepth?: number;
    /** Largest ask depth seen on OPTIONS_BOOK (contracts), if streamed. */
    bookAskDepth?: number;
  };
  type OptionsFlowRow = {
    callVol: number;
    putVol: number;
    largeCallCount: number;
    largePutCount: number;
    topLargeCalls: LargeFlowOrder[];
    topLargePuts: LargeFlowOrder[];
  };
  // Real option flow (call + put volume + large-lot proxies) per symbol.
  const optionsFlowCache: { data: Record<string, OptionsFlowRow>; ts: number } = { data: {}, ts: 0 };
  const largeFlowTapeCache: { data: Array<{ symbol: string } & LargeFlowOrder>; ts: number } = { data: [], ts: 0 };
  const OPTIONS_FLOW_TTL = 10 * 1000; // 10s (near real-time)
  const LARGE_FLOW_NOTIONAL_MIN = 25_000;
  const LARGE_FLOW_BLOCK_MIN = 100;
  const LARGE_FLOW_MIN_VOL_OI = 1.2;

  async function fetchOptionsFlow(): Promise<Record<string, OptionsFlowRow>> {
    const { expGte, expLte } = getSnapshotExpirationRange();
    const symbolsToFetch = ["SPY", "QQQ", "AAPL", "MSFT", "NVDA", "META", "TSLA", "AMD", "PLTR", "AMZN", "GOOGL", "COIN"];
    const flow: Record<string, OptionsFlowRow> = {};
    type FlowAcc = {
      symbol: string;
      calls: OptionChainContract[];
      puts: OptionChainContract[];
      largeCalls: OptionChainContract[];
      largePuts: OptionChainContract[];
    };
    const accs: FlowAcc[] = [];

    for (const symbol of symbolsToFetch) {
      try {
        const [calls, puts] = await Promise.all([
          fetchSchwabOptionChain(symbol, "call", expGte, expLte),
          fetchSchwabOptionChain(symbol, "put", expGte, expLte),
        ]);
        const largeCalls = calls
          .filter((c) => {
            const volume = Number(c.volume ?? 0);
            const oi = Number(c.openInterest ?? 0);
            const premium = Number(c.premium ?? 0);
            const notional = volume * premium * 100;
            const volOi = oi > 0 ? volume / oi : Infinity;
            return (notional >= LARGE_FLOW_NOTIONAL_MIN || volume >= LARGE_FLOW_BLOCK_MIN) && volOi >= LARGE_FLOW_MIN_VOL_OI;
          })
          .sort((a, b) => (b.volume * b.premium * 100) - (a.volume * a.premium * 100))
          .slice(0, 8);
        const largePuts = puts
          .filter((p) => {
            const volume = Number(p.volume ?? 0);
            const oi = Number(p.openInterest ?? 0);
            const premium = Number(p.premium ?? 0);
            const notional = volume * premium * 100;
            const volOi = oi > 0 ? volume / oi : Infinity;
            return (notional >= LARGE_FLOW_NOTIONAL_MIN || volume >= LARGE_FLOW_BLOCK_MIN) && volOi >= LARGE_FLOW_MIN_VOL_OI;
          })
          .sort((a, b) => (b.volume * b.premium * 100) - (a.volume * a.premium * 100))
          .slice(0, 8);
        accs.push({ symbol, calls, puts, largeCalls, largePuts });
      } catch {
        flow[symbol] = {
          callVol: 0,
          putVol: 0,
          largeCallCount: 0,
          largePutCount: 0,
          topLargeCalls: [],
          topLargePuts: [],
        };
      }
    }

    const normOpt = (t: string) => String(t ?? "").replace(/\s+/g, " ").trim().toUpperCase();
    const bookTicks: string[] = [];
    for (const a of accs) {
      for (const c of a.largeCalls) bookTicks.push(c.ticker);
      for (const p of a.largePuts) bookTicks.push(p.ticker);
    }
    let bookMap = new Map<string, OptionsBookDepth>();
    const bookToken = await getAnyValidSchwabAccessToken();
    if (bookToken && bookTicks.length > 0) {
      try {
        bookMap = await snapshotSchwabOptionsBooks(bookToken, bookTicks, { waitDataMs: 3500, chunkSize: 16 });
      } catch (e) {
        console.warn("OPTIONS_BOOK snapshot failed:", String(e));
      }
    }

    const rankScore = (contract: OptionChainContract): number => {
      const d = bookMap.get(normOpt(contract.ticker));
      const depth = d ? Math.max(d.maxBidContracts, d.maxAskContracts) : 0;
      const prem = Number(contract.premium ?? 0);
      const chainScore = Number(contract.volume ?? 0) * prem * 100;
      const bookScore = depth * prem * 100;
      return bookScore > 0 ? bookScore : chainScore;
    };

    const toLargeRow = (c: OptionChainContract, optionType: "call" | "put"): LargeFlowOrder => {
      const d = bookMap.get(normOpt(c.ticker));
      const bidD = d?.maxBidContracts ?? 0;
      const askD = d?.maxAskContracts ?? 0;
      const depth = Math.max(bidD, askD);
      const prem = Number(c.premium ?? 0);
      const chainNotional = Number(c.volume ?? 0) * prem * 100;
      const bookNotional = depth * prem * 100;
      const notional = bookNotional > 0 ? bookNotional : chainNotional;
      return {
        ticker: c.ticker,
        optionType,
        strikePrice: c.strikePrice,
        expirationDate: c.expirationDate,
        volume: c.volume,
        openInterest: c.openInterest,
        premium: prem,
        notional,
        volOi: c.openInterest > 0 ? c.volume / c.openInterest : Infinity,
        bookBidDepth: bidD || undefined,
        bookAskDepth: askD || undefined,
      };
    };

    const tape: Array<{ symbol: string } & LargeFlowOrder> = [];
    for (const a of accs) {
      const sortedCalls = [...a.largeCalls].sort((x, y) => rankScore(y) - rankScore(x)).slice(0, 8);
      const sortedPuts = [...a.largePuts].sort((x, y) => rankScore(y) - rankScore(x)).slice(0, 8);
      flow[a.symbol] = {
        callVol: a.calls.reduce((s, c) => s + (c.volume ?? 0), 0),
        putVol: a.puts.reduce((s, p) => s + (p.volume ?? 0), 0),
        largeCallCount: sortedCalls.length,
        largePutCount: sortedPuts.length,
        topLargeCalls: sortedCalls.map((c) => toLargeRow(c, "call")),
        topLargePuts: sortedPuts.map((p) => toLargeRow(p, "put")),
      };
      for (const r of flow[a.symbol].topLargeCalls) tape.push({ symbol: a.symbol, ...r });
      for (const r of flow[a.symbol].topLargePuts) tape.push({ symbol: a.symbol, ...r });
    }

    largeFlowTapeCache.data = tape.sort((a, b) => b.notional - a.notional).slice(0, 100);
    largeFlowTapeCache.ts = Date.now();
    return flow;
  }

  app.get("/api/options-flow", async (_req, res) => {
    try {
      const now = Date.now();
      if (Object.keys(optionsFlowCache.data).length > 0 && now - optionsFlowCache.ts < OPTIONS_FLOW_TTL) {
        return res.json(optionsFlowCache.data);
      }
      const flow = await fetchOptionsFlow();
      optionsFlowCache.data = flow;
      optionsFlowCache.ts = now;
      res.json(flow);
    } catch (err) {
      console.error("Options flow fetch error:", err);
      res.status(500).json({ message: "Failed to fetch options flow" });
    }
  });

  // Large orders: Schwab OPTIONS_BOOK depth when available; chain snapshot fallback.
  app.get("/api/options-flow/large-orders", async (_req, res) => {
    try {
      const now = Date.now();
      if (largeFlowTapeCache.data.length > 0 && now - largeFlowTapeCache.ts < OPTIONS_FLOW_TTL) {
        return res.json(largeFlowTapeCache.data);
      }
      // Recompute through primary flow path so both endpoints stay consistent.
      await fetchOptionsFlow();
      return res.json(largeFlowTapeCache.data);
    } catch (err) {
      console.error("Large orders flow fetch error:", err);
      res.status(500).json({ message: "Failed to fetch large orders flow" });
    }
  });

  // Warm options-flow cache on startup so Volume Distribution has data
  setTimeout(async () => {
    try {
      const flow = await fetchOptionsFlow();
      optionsFlowCache.data = flow;
      optionsFlowCache.ts = Date.now();
      console.log("📊 Options flow cache warmed for Volume Distribution");
    } catch (e) {
      console.warn("Options flow warm failed:", String(e));
    }
  }, 20_000);

  const fetchSchwabJsonForUser = async (
    userId: number,
    pathAndQuery: string,
  ): Promise<any | null> => {
    const candidates: Array<{ userId: number; appKind: "default" | "paper" }> = [];
    if (Number.isFinite(userId) && userId > 0) {
      candidates.push({ userId, appKind: "default" }, { userId, appKind: "paper" });
    }

    // Always include hydrated global fallback candidates when session user id and token owner diverge.
    await hydrateSchwabTokenMapFromState("default");
    await hydrateSchwabTokenMapFromState("paper");
    for (const [uid] of schwabTokensByUserId.entries()) {
      candidates.push({ userId: uid, appKind: "default" });
    }
    for (const [uid] of schwabPaperTokensByUserId.entries()) {
      candidates.push({ userId: uid, appKind: "paper" });
    }

    const seen = new Set<string>();
    for (const c of candidates) {
      const key = `${c.userId}:${c.appKind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const tokens = await getValidSchwabTokensForUser(c.userId, c.appKind);
        const url = `${SCHWAB_MARKETDATA_BASE}${pathAndQuery}`;
        let resp = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${tokens.accessToken}` } });
        if (resp.status === 401) {
          const body = await resp.text().catch(() => "");
          const isInvalidToken = /invalid_token/i.test(body);
          if (!isInvalidToken) {
            console.warn(`⚠️ Schwab 401 non invalid_token — skipping candidate [user=${c.userId} app=${c.appKind}]`);
            continue;
          }
          console.warn(`⚠️ Schwab 401 invalid_token — refreshing and retrying once [user=${c.userId} app=${c.appKind}]`);
          const refreshed = await refreshSchwabTokensTopLevelLocked(c.userId, c.appKind, tokens, "401");
          getSchwabTokenMap(c.appKind).set(c.userId, refreshed);
          await saveSchwabTokensForUser(c.userId, refreshed, c.appKind);
          await sleep(150);
          resp = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${refreshed.accessToken}` } });
          if (resp.status === 401) {
            console.error(`❌ Schwab auth retry failed twice [user=${c.userId} app=${c.appKind}] — skipping candidate`);
            // "trigger alert" = emit a loud log line; external alerting can hook into logs.
          }
        }
        if (!resp.ok) continue;
        return await resp.json();
      } catch {
        continue;
      }
    }
    return await fetchSchwabJsonAnyUser(pathAndQuery);
  };

  app.get("/api/ohlc", async (req, res) => {
    const symbol = sanitizeSymbol(req.query.symbol);
    if (!symbol || !SYMBOLS.includes(symbol)) {
      return res.status(400).json({ message: "Invalid or missing symbol" });
    }
    try {
      const bars = await fetchSchwabOHLC(symbol);
      res.json(bars);
    } catch (err) {
      console.error("OHLC fetch error:", err);
      res.status(500).json({ message: "Failed to fetch OHLC data" });
    }
  });

  // Options pricing via live Polygon quotes + real spread strikes from Polygon
  app.get("/api/options-chain", async (req, res) => {
    const symbol = sanitizeSymbol(req.query.symbol);
    const strike = String(req.query.strike ?? "").trim();
    const type = String(req.query.type ?? "").trim().toLowerCase();
    const ivParam = req.query.iv as string | undefined;
    const tradeTypeParam = req.query.tradeType as string | undefined;
    const expiryParam = req.query.expiry as string | undefined;
    if (!symbol || !strike || !type || !["call", "put"].includes(type)) {
      return res.status(400).json({ message: "Missing or invalid symbol, strike, or type (call|put)" });
    }

    try {
      const prices = await fetchLivePrices();
      const S = prices[symbol];
      if (!S) return res.status(404).json({ message: `No live price for ${symbol}` });

      const K = Number(strike);
      if (!Number.isFinite(K) || K <= 0 || K > 1e6) return res.status(400).json({ message: "Invalid strike price" });
      const ivNum = ivParam ? Number(ivParam) : 0.25;
      const iv = Number.isFinite(ivNum) && ivNum > 0 && ivNum < 5 ? ivNum : 0.25;
      const contractType = type as "call" | "put";
      const tradeType = tradeTypeParam?.toUpperCase() === "SELL" ? "SELL" : "BUY";

      // Option TYPE drives strategy direction: CALL flow → call strategies, PUT flow → put strategies.
      // The BUY/SELL side reflects who was the aggressor (market sentiment) but the strategy
      // always follows the option type — unusual CALL activity means trade the call side.
      const isBullish = contractType === "call";

      const expiry = (typeof expiryParam === "string" && expiryParam.length <= 10 && expiryParam.match(/^\d{4}-\d{2}-\d{2}$/))
        ? expiryParam
        : null;

      const singleType  = isBullish ? "call" : "put";
      const creditType  = isBullish ? "put"  : "call";  // Bull Put Credit / Bear Call Credit
      const debitType   = isBullish ? "call" : "put";   // Bull Call Debit / Bear Put Debit

      // Credit spread: very next real expiry from Polygon (shortest theta decay)
      const { date: creditExpiry, dte: creditDTE } = getNextExpiry(symbol);

      // Single option: use the detected trade's own expiry
      const tradeExpiry = expiry ?? getExpiryNearDays(symbol, 14);
      const tradeDTE = Math.max(1, Math.round(
        (new Date(tradeExpiry + "T12:00:00").getTime() - Date.now()) / 86400000
      ));

      // Debit spread: real Polygon date closest to 2 weeks out (independent of trade expiry)
      const debitExpiry = getExpiryNearDays(symbol, 14);
      const debitDTE = Math.max(1, Math.round(
        (new Date(debitExpiry + "T12:00:00").getTime() - Date.now()) / 86400000
      ));

      // Spread strikes via Polygon contract cache
      const creditSoldStrike   = K;
      const creditBoughtStrike = isBullish
        ? getStrikeBelow(symbol, K)
        : getStrikeAbove(symbol, K);

      const debitBoughtStrike = K;
      const debitSoldStrike   = isBullish
        ? getStrikeAbove(symbol, K)
        : getStrikeBelow(symbol, K);

      // Build all legs purely from live Polygon quotes when available; if a quote is
      // missing, leave that leg undefined so the frontend can treat it as unavailable.
      const singleTicker = buildOccTicker(symbol, K, tradeExpiry, singleType);
      const debitBuyTicker = buildOccTicker(symbol, debitBoughtStrike, debitExpiry, debitType);
      const debitSellTicker = buildOccTicker(symbol, debitSoldStrike, debitExpiry, debitType);
      const creditSoldTicker = buildOccTicker(symbol, creditSoldStrike, creditExpiry, creditType);
      const creditBoughtTicker = buildOccTicker(symbol, creditBoughtStrike, creditExpiry, creditType);

      const [singleQ, debitBuyQ, debitSellQ, creditSoldQ, creditBoughtQ] = await Promise.all([
        fetchLiveOptionQuote(symbol, singleTicker),
        fetchLiveOptionQuote(symbol, debitBuyTicker),
        fetchLiveOptionQuote(symbol, debitSellTicker),
        fetchLiveOptionQuote(symbol, creditSoldTicker),
        fetchLiveOptionQuote(symbol, creditBoughtTicker),
      ]);

      const buildLeg = (q: { bid: number | null; ask: number | null; last: number | null } | null) => {
        if (!q) return null;
        if (q.bid == null || q.ask == null || q.bid <= 0 || q.ask <= 0) return null;
        const mid = (q.bid + q.ask) / 2;
        const last = q.last ?? mid;
        return {
          bid: q.bid,
          ask: q.ask,
          last,
          iv,
          delta: 0,
          gamma: 0,
        };
      };

      const mainLeg        = buildLeg(singleQ);
      const debitBoughtLeg = buildLeg(debitBuyQ);
      const debitSoldLeg   = buildLeg(debitSellQ);
      const creditSoldLeg  = buildLeg(creditSoldQ);
      const creditBoughtLeg= buildLeg(creditBoughtQ);

      res.json({
        single:           mainLeg,
        creditSoldLeg,
        creditBoughtLeg,
        debitBoughtLeg,
        debitSoldLeg,
        spotPrice:        S,
        tradeExpiry,
        debitExpiry,
        creditExpiry,
        creditDTE,
        creditSoldStrike,
        creditBoughtStrike,
        debitBoughtStrike,
        debitSoldStrike,
        isBullish,
        singleType,
        creditType,
        debitType,
        pricingModel: "Live Polygon quotes (spread strikes)",
      });
    } catch (err) {
      console.error("Options pricing error:", err);
      res.status(500).json({ message: "Failed to price options" });
    }
  });

  /** Same as `ORB_ROUNDING_EPS` in storage `getFilterFlags` — without this, .toFixed(2) spot vs ORB can tie and alerts disappear from GET /api/trades while rows exist in DB. */
  const DISPLAY_ORB_EPS = 0.0005;
  const ALERTS_VISIBLE_LIMITS = { starter: 3, pro: 10, premium: 999 } as const;
  let lastDashboardTelemetryAt = 0;
  const serveTradesList = async (req: any, res: any) => {
    try {
      if (!req.isAuthenticated?.() || !req.user) {
        return res.status(401).json({
          ok: false,
          code: "LOGIN_REQUIRED",
          message: "Authentication required for live trades feed",
        });
      }

      const user = req.user as { email?: string; plan?: string | null };
      const plan = sessionPlanFromDb(user?.email, user?.plan ?? null);

      const limit =
        plan && ALERTS_VISIBLE_LIMITS[plan as keyof typeof ALERTS_VISIBLE_LIMITS] != null
          ? ALERTS_VISIBLE_LIMITS[plan as keyof typeof ALERTS_VISIBLE_LIMITS]
          : 3;

      const reqLimitRaw = Number(req.query?.limit);
      const reqPageRaw = Number(req.query?.page);
      const page = Number.isFinite(reqPageRaw) && reqPageRaw > 0 ? Math.floor(reqPageRaw) : 1;
      const pageSize = Number.isFinite(reqLimitRaw)
        ? Math.max(1, Math.min(100, Math.floor(reqLimitRaw)))
        : Math.max(3, Math.min(100, limit));
      const offset = (page - 1) * pageSize;

      const dbFetchLimit = Math.min(100, Math.max((offset + pageSize) * 2, 20));
      const trades = await storage.getLatestTrades(dbFetchLimit);
      const out = trades.slice(offset, offset + pageSize);

      recordTradesApiResponse(out);

      if (Date.now() - lastDashboardTelemetryAt > 30_000) {
        lastDashboardTelemetryAt = Date.now();
        console.warn(
          `DASHBOARD_FEED trades_count=${out.length} db_count=${trades.length} page=${page} page_size=${pageSize}`,
        );
      }

      res.json(out);
    } catch (err) {
      const msg = String(err instanceof Error ? err.message : err);
      console.error("GET /api/trades failed:", msg);
      recordTradesApiResponse([], msg);
      res.status(500).json({
        ok: false,
        code: "TRADES_FEED_ERROR",
        message: "Failed to load trades",
        error: msg,
      });
    }
  };

  app.get(api.trades.list.path, serveTradesList);
  // Backward-compatible alias for legacy clients/diagnostics expecting this path.
  app.get("/api/live-trades", serveTradesList);

  /** Admin: proves insert id vs last GET /api/trades top id (detects feed regressions). */
  app.get("/api/debug/trades-feed", async (req, res) => {
    const email = (req.user as { email?: string })?.email ?? "";
    if (!req.isAuthenticated?.() || !isAdminEmail(email)) {
      return res.status(403).json({ ok: false, message: "Admin only" });
    }
    res.json({
      ok: true,
      ...getTradesFeedDiagnosticsSnapshot(),
      scannerLastRunAt: scannerDiagnostics.lastRunAt ?? null,
      scannerLastTickAgeMs:
        scannerDiagnostics.lastRunAt != null ? Date.now() - scannerDiagnostics.lastRunAt : null,
    });
  });

  app.get("/api/volume-distribution", async (_req, res) => {
    try {
      // Use the same persisted live-trade feed that drives dashboard/backtest so
      // volume distribution cannot drift onto stale/deprecated flow snapshots.
      const today = todayET();
      const trades = await storage.getLatestTrades(600);
      const bySymbol: Record<string, { callVolume: number; putVolume: number }> = {};
      for (const t of trades) {
        const symbol = String((t as any).symbol ?? "").toUpperCase();
        if (!symbol) continue;
        const ts = new Date((t as any).timestamp as any);
        if (Number.isNaN(ts.getTime())) continue;
        const parts = new Intl.DateTimeFormat("en-US", {
          timeZone: "America/New_York",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).formatToParts(ts);
        const yyyy = parts.find((p) => p.type === "year")?.value ?? "";
        const mm = parts.find((p) => p.type === "month")?.value ?? "";
        const dd = parts.find((p) => p.type === "day")?.value ?? "";
        const tsEt = `${yyyy}-${mm}-${dd}`;
        if (tsEt !== today) continue;
        const vol = Number((t as any).volume ?? 0);
        if (!Number.isFinite(vol) || vol <= 0) continue;
        if (!bySymbol[symbol]) bySymbol[symbol] = { callVolume: 0, putVolume: 0 };
        const side = String((t as any).optionType ?? "").toUpperCase();
        if (side === "CALL") bySymbol[symbol].callVolume += vol;
        else if (side === "PUT") bySymbol[symbol].putVolume += vol;
      }

      const out = Object.entries(bySymbol)
        .map(([symbol, row]) => {
          const totalVolume = row.callVolume + row.putVolume;
          return {
            symbol,
            callVolume: row.callVolume,
            putVolume: row.putVolume,
            totalVolume,
          };
        })
        .filter((row) => row.totalVolume > 0)
        .sort((a, b) => b.totalVolume - a.totalVolume);

      if (Date.now() - lastDashboardTelemetryAt > 30_000) {
        lastDashboardTelemetryAt = Date.now();
        const jsonSize = Buffer.byteLength(JSON.stringify(out), "utf8");
        console.warn(`DASHBOARD_FEED volume_rows=${out.length} payload_bytes=${jsonSize}`);
      }
      res.json(out);
    } catch (err) {
      console.error("Volume distribution error:", err);
      res.status(500).json({ message: "Failed to compute volume distribution" });
    }
  });

  app.get(api.trades.latest.path, async (_req, res) => {
    try {
      const cached = fromCache(latestTradeCache);
      if (cached) return res.json(cached);
      const trades = await storage.getLatestTrades(15);
      const latestValid = trades[0];
      if (!latestValid) return res.status(404).json({ message: "No trades found" });
      latestTradeCache = { value: latestValid, expiresAt: Date.now() + 5_000 };
      res.json(latestValid);
    } catch { res.status(500).json({ message: "Failed to fetch latest trade" }); }
  });

  const WATCHLIST_LIMITS = { starter: 3, pro: 10, premium: 999 } as const;

  app.get("/api/watchlist", async (req, res) => {
    const uid = (req.user as { id: number })?.id;
    if (!uid) return res.status(401).json({ message: "Please log in" });
    try { res.json(await storage.getWatchlist(uid)); }
    catch { res.status(500).json({ message: "Failed to fetch watchlist" }); }
  });

  app.post("/api/watchlist", async (req, res) => {
    const uid = (req.user as { id: number })?.id;
    if (!uid) return res.status(401).json({ message: "Please log in" });
    const symbol = sanitizeSymbol(req.body?.symbol);
    if (!symbol) return res.status(400).json({ message: "Valid stock symbol required (1–5 letters)" });
    try {
      const plan = sessionPlanFromDb(
        (req.user as { email?: string })?.email,
        (req.user as { plan?: string | null })?.plan ?? null
      );
      const limit = plan && WATCHLIST_LIMITS[plan as keyof typeof WATCHLIST_LIMITS] != null
        ? WATCHLIST_LIMITS[plan as keyof typeof WATCHLIST_LIMITS]
        : 0;
      const current = await storage.getWatchlist(uid);
      if (current.length >= limit && !current.some((w: { symbol: string }) => w.symbol === symbol)) {
        return res.status(403).json({ message: `Watchlist limit (${limit}) reached. Upgrade to add more.` });
      }
      res.json(await storage.addToWatchlist(uid, symbol));
    } catch { res.status(500).json({ message: "Failed to add to watchlist" }); }
  });

  app.delete("/api/watchlist/:symbol", async (req, res) => {
    const uid = (req.user as { id: number })?.id;
    if (!uid) return res.status(401).json({ message: "Please log in" });
    const symbol = sanitizeSymbol(req.params.symbol);
    if (!symbol) return res.status(400).json({ message: "Valid stock symbol required" });
    try { await storage.removeFromWatchlist(uid, symbol); res.sendStatus(200); }
    catch { res.status(500).json({ message: "Failed to remove from watchlist" }); }
  });

  // ── Trade Journal endpoints (user-scoped) ─────────────────────────────────
  app.get("/api/trade-logs", async (req, res) => {
    const uid = (req.user as { id: number })?.id;
    if (!uid) return res.status(401).json({ message: "Please log in" });
    try { res.json(await storage.getTradeLogs(uid)); }
    catch { res.status(500).json({ message: "Failed to fetch trade logs" }); }
  });

  app.post("/api/trade-logs", async (req, res) => {
    const uid = (req.user as { id: number })?.id;
    if (!uid) return res.status(401).json({ message: "Please log in" });
    try {
      const { insertTradeLogSchema } = await import("@shared/schema");
      const body = { ...req.body };
      delete (body as Record<string, unknown>).userId;
      const parsed = insertTradeLogSchema.safeParse(body);
      if (!parsed.success) return res.status(400).json({ message: "Invalid trade log data", errors: parsed.error.flatten() });
      const { userId: _u, ...log } = parsed.data as InsertTradeLog & { userId?: unknown };
      if (!sanitizeSymbol(log.symbol)) return res.status(400).json({ message: "Invalid symbol" });
      res.status(201).json(await storage.insertTradeLog(uid, log));
    } catch { res.status(500).json({ message: "Failed to save trade log" }); }
  });

  app.patch("/api/trade-logs/:id/exit", async (req, res) => {
    const uid = (req.user as { id: number })?.id;
    if (!uid) return res.status(401).json({ message: "Please log in" });
    try {
      const id = sanitizeId(req.params.id);
      if (!id) return res.status(400).json({ message: "Invalid trade log id" });
      const exitPrice = String(req.body?.exitPrice ?? "").trim();
      const num = parseFloat(exitPrice);
      if (!exitPrice || !Number.isFinite(num) || num < 0) return res.status(400).json({ message: "Valid exitPrice required" });
      const updated = await storage.updateTradeLog(uid, id, { exitPrice, exitedAt: new Date() });
      res.json(updated);
    } catch { res.status(500).json({ message: "Failed to update trade log" }); }
  });

  app.delete("/api/trade-logs/:id", async (req, res) => {
    const uid = (req.user as { id: number })?.id;
    if (!uid) return res.status(401).json({ message: "Please log in" });
    const id = sanitizeId(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid trade log id" });
    try { await storage.deleteTradeLog(uid, id); res.sendStatus(200); }
    catch { res.status(500).json({ message: "Failed to delete trade log" }); }
  });

  // Backfill today's alerts — replay 5-min bars from last trading day, insert qualifying breakouts
  app.post("/api/backfill-todays-alerts", async (_req, res) => {
    try {
      const etDate = selectedBacktestDate((_req as any)?.query?.date);
      console.log(`📥 Backfill starting — fetching 5-min bars for ${etDate} (last trading day)`);
      const result = await backfillTodaysAlerts(etDate);
      console.log(`📥 Backfill done: ${result.inserted} alerts inserted${result.errors.length ? `, ${result.errors.length} errors` : ""}`);
      res.json({ ...result, message: `Inserted ${result.inserted} alerts from ${etDate}` });
    } catch (e) {
      console.error("Backfill error:", e);
      res.status(500).json({ message: "Backfill failed", error: String(e) });
    }
  });

  app.get("/api/backfill/stats", async (req, res) => {
    try {
      const daysRaw = Number(req.query?.days ?? 7);
      const days = Number.isFinite(daysRaw) ? Math.max(1, Math.min(60, Math.floor(daysRaw))) : 7;
      const startEt = etDateOffset(-(days - 1));
      const rows = await db.execute(sql`
        SELECT
          DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York'))::text AS trade_date,
          COUNT(*)::int AS alerts,
          COALESCE(SUM((${optionTrades.premium})::numeric * 100), 0)::float AS deployed_usd
        FROM ${optionTrades}
        WHERE coalesce(${optionTrades.archived}, false) = false
          AND DATE((${optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York')) >= ${startEt}
        GROUP BY 1
        ORDER BY 1 DESC
      `);
      const stats = Array.isArray((rows as any)?.rows) ? (rows as any).rows : [];
      res.json({ days, startEt, stats });
    } catch (err) {
      res.status(500).json({ message: "Failed to load backfill stats", error: String(err) });
    }
  });

  // ── Debug: manual test alert (disabled in production) ─────────────────────────
  app.post("/api/debug/test-alert", async (req, res) => {
    if (process.env.NODE_ENV === "production") {
      return res.status(404).json({ message: "Not found" });
    }
    try {
      const now = new Date();
      const symbol = "TEST";
      const expiration = todayET(); // yyyy-mm-dd
      const strike = "100.00";
      const optionType: "CALL" | "PUT" = "CALL";
      const entryPremium = "3.50";

      const inserted = await storage.insertTrade({
        // minimal InsertOptionTrade shape
        symbol,
        strikePrice: strike,
        expirationDate: expiration,
        optionType,
        volume: 300,
        openInterest: 100,
        impliedVolatility: "0.30",
        gamma: "0.0100",
        premium: entryPremium,
        tradeType: "BUY",
        strategy: "SINGLE",
        stockPrice: "100.00",
        openingHigh: "100.00",
        openingLow: "100.00",
        timestamp: now,
      } as any);
      await maybeAutoPaperOrderFromAlert({ id: (inserted as any).id, symbol, premium: entryPremium });

      // Log to Sheets (if configured)
      await appendTradeToSheet([
        symbol,            // A: Symbol
        expiration,        // B: Expiration
        strike,            // C: Strike
        entryPremium,      // D: EntryPrice
        "",                // E: ExitPrice
        now.toISOString(), // F: EntryTime
        "",                // G: ExitTime
        "",                // H: PnL%
        optionType,        // I: CALL or PUT
        (inserted as any).id, // J: alertId
      ]);

      // Insert simple backtest position so Backtest → Today's Live sees it
      const existsOpen = await db.select({ id: backtestPositions.id })
        .from(backtestPositions)
        .where(and(
          eq(backtestPositions.status, "OPEN"),
          eq(backtestPositions.symbol, symbol),
          eq(backtestPositions.optionType, optionType),
          eq(backtestPositions.strikePrice, strike),
          eq(backtestPositions.expirationDate, expiration),
        ))
        .limit(1);
      if (existsOpen.length === 0) {
        await storage.insertBacktestPosition({
          alertId: (inserted as any).id,
          symbol,
          direction: "LONG",
          strategy: "SINGLE",
          strikePrice: strike,
          optionIV: "0.30",
          expirationDate: expiration,
          optionType,
          stockEntryPrice: "100.00",
          entryPrice: entryPremium,
          currentPrice: entryPremium,
          exitPrice: null,
          exitTime: null,
          exitReason: null,
          pnlPct: "0",
          status: "OPEN",
          tradeDate: todayET(),
        } as any);
      }

      res.json({ ok: true });
    } catch (err) {
      console.error("Test alert error:", err);
      res.status(500).json({ ok: false, message: String(err) });
    }
  });

  // Soft-hide live scanner alert rows (admin only). Does not DELETE (avoids FK churn / huge RETURNING blobs).
  // Scanner intervals and Schwab tokens are untouched.
  app.post("/api/trades/clear", async (req, res) => {
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) {
      return res.status(403).json({ message: "Admin only" });
    }
    const feedsConnected =
      schwabTokensByUserId.size + schwabPaperTokensByUserId.size > 0;
    const lastRunAt = scannerDiagnostics.lastRunAt;
    const lastTickAgeMs =
      typeof lastRunAt === "number" ? Date.now() - lastRunAt : null;
    const scannerStillRunning =
      lastTickAgeMs != null && lastTickAgeMs < 180_000;

    console.log(
      JSON.stringify({
        event: "CLEAR_ALERTS_START",
        feedsConnected,
        scannerStillRunning,
        lastTickAgeMs,
      }),
    );

    let rowsArchived = 0;
    try {
      const q = await pool.query(
        `UPDATE option_trades SET archived = true WHERE coalesce(archived, false) = false`,
      );
      rowsArchived = q.rowCount ?? 0;
    } catch (err) {
      console.error(
        JSON.stringify({
          event: "CLEAR_ALERTS_FAILED",
          error: String(err),
          feedsConnected,
          scannerStillRunning,
        }),
      );
      return res.status(500).json({
        message: "Failed to clear trades",
        error: String(err),
      });
    }

    Object.keys(lastAlertTime).forEach((k) => delete lastAlertTime[k]);
    Object.keys(lastAlertDirection).forEach((k) => delete lastAlertDirection[k]);
    duplicateAlertsBlockedCount = 0;

    invalidateTradeCaches();
    scannerHealthCache = null;
    dailySummaryCache = null;
    pnlSummaryCache = null;
    scoreBucketsCache = null;
    sessionReviewCache = null;

    console.log(
      JSON.stringify({
        event: "CLEAR_ALERTS_DONE",
        rowsRemoved: rowsArchived,
        rowsArchived,
        feedsConnected,
        scannerStillRunning,
      }),
    );

    res.json({
      archived: rowsArchived,
      deleted: rowsArchived,
      message:
        "Live alert history hidden (archived). Scanner and broker connections unchanged.",
    });
  });

  // Keep backtest isolated from live scanner by default.
  // Enable auto-runs only when explicitly requested.
  const enableAutoBacktest = String(process.env.ENABLE_AUTO_BACKTEST ?? "").toLowerCase() === "true";
  if (enableAutoBacktest) {
    setTimeout(() => {
      if (backtestJob.status === "idle") {
        console.log("🤖 Auto-starting 24-month historical backtest (Schwab data)...");
        startBacktestJob(24, fetchSchwabJsonAnyUser);
      }
    }, 45_000);

    const scheduleDailyBacktest = () => {
      const now  = new Date();
      const next = new Date();
      next.setHours(6, 5, 0, 0); // 6:05 AM ET daily
      if (next <= now) next.setDate(next.getDate() + 1);
      const msUntil = next.getTime() - now.getTime();
      setTimeout(() => {
        console.log("🔄 Daily 6 AM backtest refresh starting...");
        if (backtestJob.status !== "running") startBacktestJob(24, fetchSchwabJsonAnyUser);
        scheduleDailyBacktest();
      }, msUntil);
    };
    scheduleDailyBacktest();
  } else {
    console.log("ℹ️ Auto historical backtest disabled (set ENABLE_AUTO_BACKTEST=true to enable).");
  }

  // Health check endpoint for frontend connection validation
  app.get("/api/health", (req, res) => {
    try {
      // Check database connection
      const dbStatus = pool && pool.totalCount > 0 ? "connected" : "disconnected";
      
      // Check memory usage
      const memUsage = process.memoryUsage();
      const memStatus = memUsage.heapUsed < 500 * 1024 * 1024 ? "ok" : "high"; // < 500MB
      
      res.json({
        status: "ok",
        timestamp: new Date().toISOString(),
        database: dbStatus,
        memory: memStatus,
        uptime: process.uptime(),
        version: ALERT_SYSTEM_VERSION
      });
    } catch (err) {
      console.error("Health check error:", err);
      res.status(500).json({
        status: "error",
        message: "Health check failed",
        timestamp: new Date().toISOString()
      });
    }
  });

  // Debug endpoint to check scanner state
  app.get("/api/debug/scanner", (req, res) => {
    try {
      const now = new Date();
      const etNow = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
      const minutesSinceOpen = getMarketMinutesSinceOpen();
      const isMarketOpenNow = isMarketOpen();
      
      const activeSymbols = SYMBOLS.filter(s => lockedOrbHigh[s] && lockedOrbLow[s]);
      const pricedSymbols = Object.keys(prices).length;
      const orbLocked = Object.keys(lockedOrbHigh).length;
      
      const scannerState = {
        timestamp: now.toISOString(),
        etTime: etNow.toISOString(),
        minutesSinceMarketOpen: minutesSinceOpen,
        isMarketOpen: isMarketOpenNow,
        symbols: {
          total: SYMBOLS.length,
          withPrices: pricedSymbols,
          withOrbLocked: orbLocked,
          activeForScanning: activeSymbols.length
        },
        orbStatus: {
          locked: orbLocked,
          required: minutesSinceOpen >= 15,
          canScan: activeSymbols.length > 0
        },
        diagnostics: scannerDiagnostics,
        lastScannerRun: scannerDiagnostics.lastRunAt ? new Date(scannerDiagnostics.lastRunAt).toISOString() : null,
        recentTrades: 0 // Will be populated if needed
      };
      
      console.log("SCANNER DEBUG:", JSON.stringify(scannerState, null, 2));
      res.json(scannerState);
    } catch (err) {
      console.error("Scanner debug error:", err);
      res.status(500).json({
        error: "Failed to get scanner state",
        message: (err as Error).message,
        timestamp: new Date().toISOString()
      });
    }
  });

  // Schwab API connectivity test endpoint
  app.get("/api/debug/schwab", async (req, res) => {
    try {
      console.log("=== SCHWAB API CONNECTIVITY TEST ===");
      
      // Test environment variables
      const envStatus = {
        SCHWAB_CLIENT_ID: process.env.SCHWAB_CLIENT_ID ? "SET" : "MISSING",
        SCHWAB_CLIENT_SECRET: process.env.SCHWAB_CLIENT_SECRET ? "SET" : "MISSING",
        SCHWAB_AUTH_BASE: process.env.SCHWAB_AUTH_BASE ? "SET" : "MISSING",
        SCHWAB_TOKEN_URL: process.env.SCHWAB_TOKEN_URL ? "SET" : "MISSING",
        SCHWAB_API_BASE: process.env.SCHWAB_API_BASE ? "SET" : "MISSING",
        SCHWAB_MARKETDATA_BASE: process.env.SCHWAB_MARKETDATA_BASE ? "SET" : "MISSING"
      };
      
      console.log("Schwab env status:", envStatus);
      
      // Test basic API connectivity
      const testResults: { timestamp: string; environment: typeof envStatus; tests: Record<string, any> } = {
        timestamp: new Date().toISOString(),
        environment: envStatus,
        tests: {}
      };
      
      // Test quotes endpoint with real authenticated fetch
      try {
        const sampleSymbol = "AAPL";
        const quotesPath = `/marketdata/v1/quotes?symbols=${encodeURIComponent(sampleSymbol)}&fields=quote`;
        const quotesUrl = `${process.env.SCHWAB_MARKETDATA_BASE}${quotesPath}`;
        console.log(`Testing quotes endpoint: ${quotesUrl}`);
        const quotes = await fetchSchwabJsonAnyUser(quotesPath);
        const quotesOk = !!quotes && typeof quotes === "object" && Object.keys(quotes).length > 0;
        testResults.tests.quotes_endpoint = {
          url: quotesUrl,
          status: quotesOk ? "ok" : "empty",
          symbols: quotesOk ? Object.keys(quotes).slice(0, 3) : [],
        };
      } catch (err) {
        testResults.tests.quotes_endpoint = {
          status: "error",
          error: (err as Error).message
        };
      }
      
      // Test option chain endpoint with real authenticated fetch
      try {
        const optionChainPath = `/marketdata/v1/chains?symbol=AAPL&contractType=ALL&includeQuotes=FALSE&range=OTM&strategy=SINGLE`;
        const optionChainUrl = `${process.env.SCHWAB_MARKETDATA_BASE}${optionChainPath}`;
        console.log(`Testing option chain endpoint: ${optionChainUrl}`);
        const chain = await fetchSchwabJsonAnyUser(optionChainPath);
        const hasCalls = !!chain?.callExpDateMap && Object.keys(chain.callExpDateMap).length > 0;
        const hasPuts = !!chain?.putExpDateMap && Object.keys(chain.putExpDateMap).length > 0;
        testResults.tests.option_chain_endpoint = {
          url: optionChainUrl,
          status: hasCalls || hasPuts ? "ok" : "empty",
          hasCalls,
          hasPuts,
        };
      } catch (err) {
        testResults.tests.option_chain_endpoint = {
          status: "error",
          error: (err as Error).message
        };
      }
      
      console.log("SCHWAB API TEST RESULTS:", JSON.stringify(testResults, null, 2));
      res.json(testResults);
      
    } catch (err) {
      console.error("Schwab API test error:", err);
      res.status(500).json({
        error: "Schwab API test failed",
        message: (err as Error).message,
        timestamp: new Date().toISOString()
      });
    }
  });

  routesRegistrationComplete = true;
  console.log(`Routes registered (alert/capital bundle ${ALERT_SYSTEM_VERSION})`);
  return httpServer;
}

// render trigger 2026-04-22T20:47:44+07:00
