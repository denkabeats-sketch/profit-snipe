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
  getRankThrottleContext,
  estimateLiveTradeCapitalUsd,
  computeAlertContractQty,
  countRankedAlertsEtDate,
  getDailyCapitalUsedUsd,
  reserveDailyCapitalForEmit,
  releaseDailyCapitalReservation,
  logAlertControlDecision,
  getDailyCapitalLimitUsd,
  clearPendingCapitalReservations,
  ALERT_SYSTEM_VERSION,
  maxEmitsPerScannerTick,
  isRankedAlertSpacingBlocked,
  minMsBetweenRankedAlerts,
  MIN_CAPITAL_TARGET_USD,
  minutesSinceMarketOpenEt,
  type LiveSignalScoreComponents,
} from "./live-signal-rank";
import {
  creditSpreadMetrics,
  debitSpreadMetrics,
  legMid,
  spreadWidthUsd,
  debitSpreadNaturalNet,
  creditSpreadNaturalNet,
  debitSpreadMidNet,
  debitSpreadLiveMark,
  debitSpreadJournalMark,
  debitSpreadRepriceMark,
  debitSpreadIntrinsicAtSpot,
  validateSpreadOpenQuote,
} from "@shared/spread-math";
import { api } from "@shared/routes";
import { resolvePositionExitConfig, minTakeProfitExitPct } from "@shared/position-exit-config";
import {
  COND_MIN_PREMIUM,
  LIVE_SPREAD_MIN_NET_DEBIT,
  COND_GAMMA_MIN,
  COND_VOL_OI_MIN_ABS_VOL,
  COND_VOL_OI_MIN_ABS_OI,
  COND_NOTIONAL_MIN,
  COND_BLOCK_MIN,
  conditionsMet,
  contractPassesVolOiFilter,
  alertFilterHitCount,
  buildAlertFilterSnapshot,
  alertSnapshotToDbColumns,
  type AlertFilterSnapshot,
  contractFlowPickScore,
  pickBestFlowContract,
  passesLiveQualityEmitGate,
  openingRangeWidthPct,
  LIVE_MAX_ORB_WIDTH_PCT,
  contractInEmitSweetSpot,
  LIVE_EMIT_MIN_FILTER_HITS,
  LIVE_EMIT_SYMBOL_BLOCKLIST,
} from "@shared/scanner-filters";
import {
  SCANNER_MAX_CLOSED_BAR_AGE_MS,
  LIVE_BREAKOUT_MIN_LIVE_TICKS,
  isClosedBarFreshForLiveEmit,
  liveTicksConfirmOrbBreakout,
} from "@shared/live-emit-guards";
import {
  getEtClockParts,
  getNyseHolidayName,
  getNyseSessionKindForYmd,
  isNyseRegularSessionOpen,
  isNyseTradingDayYmd,
  previousNyseTradingDayYmd,
  secondsUntilNyseSessionOpen,
} from "@shared/nyse-calendar";
import { mapPool } from "./async-pool";
import { db, pool } from "./db";
import { optionTradeIsVisible } from "./option-trade-visible";
import {
  archiveAndDeleteRows,
  newArchiveBatchId,
  listArchiveBatches,
  restoreArchiveBatch,
} from "./row-archive";
import { buildCompletenessReport } from "./capture-completeness";
import {
  startDailyCaptureReportScheduler,
  runCaptureReportNow,
  getCaptureReportSchedulerStatus,
} from "./capture-completeness-scheduler";
import { buildMondayReadinessReport } from "./live-readiness";
import { startNightlyBackupScheduler, runBackupNow, getLastBackupStatus } from "./db-backup";
import { runResearchEngine } from "./research-engine";
import {
  listResearchRunSummaries,
  getResearchRun,
  analyzeStability,
  runDailyResearchNow,
  saveResearchRun,
  startDailyResearchScheduler,
  getResearchSchedulerStatus,
} from "./research-history";
import { registerTradeFeedInvalidator } from "./trade-feed-sync";
import { lt, desc, asc, inArray, and, eq, gt, gte, sql, max, isNull } from "drizzle-orm";
import {
  optionTrades,
  backtestPositions,
  users,
  brokerPaperOrders,
  scannerCandidates,
  ivHistory,
  type InsertScannerCandidate,
  type InsertIvHistory,
  type InsertTradeLog,
} from "@shared/schema";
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
/**
 * Scan universe. Removed after the Aug 3 – Oct 7 2026 live book (188 closed) — every one of these
 * was a net loser: SPY 5W/6L, ORCL 4W/6L, GDX 2W/3L, QCOM 1W/3L, UBER 1W/2L, MSTR 0W/1L, PYPL 0W/1L.
 * XLE is out after the Nov 2 2026 trade: that ETF does not get another options alert.
 * They are not scanned, not ORB-locked, and cannot emit. SPY is still quoted separately
 * (`MARKET_BIAS_SYMBOL`) because the CALL/PUT bias check reads its intraday move.
 */
const SYMBOLS = [
  // Mega-cap tech / quality growth
  "AAPL", "MSFT", "AMZN", "NVDA", "META", "GOOGL",
  // Software / cloud
  "CRM", "ADBE", "NOW", "NET", "SNOW",
  // Semiconductors
  "MU", "TXN", "AMD", "AVGO", "ASML", "TSM", "SMCI",
  // Consumer / retail
  "COST", "NKE",
  // Healthcare / industrials
  "HON", "JNJ", "UNH",
  // Broad market & index ETFs / proxies
  "QQQ", "IWM", "DIA", "SPX", "XSP", "RUT", "NDX",
  // SpaceX (Space Exploration Technologies — NASDAQ: SPCX)
  "SPCX",
  // Sector / thematic ETFs
  "XLK", "XLF", "XLU", "SMH", "TLT", "GLD", "HYG", "EEM",
  // High-momentum / growth
  "TSLA", "PLTR", "RCL", "COIN", "APP", "ABNB",
  "HOOD", "RDDT", "SOFI", "RBLX", "RKLB", "HIMS",
  // Entertainment / media
  "NFLX",
  // Cybersecurity
  "CRWD", "PANW",
  // Other
  "ARM",
];
/** Quoted for the market-bias check only — not in SYMBOLS, never scanned or emitted. */
const MARKET_BIAS_SYMBOL = "SPY";

/** Live scanner + emit: 4/5 signal conditions + $150k notional (LIVE_EMIT_MIN_FILTER_HITS).
 * Rank/capital thresholds in `evaluateLiveAlertEmit`. Storage insert min ALERT_MIN_FILTER_HITS=3.
 * Sideways emit suppression: ON by default. Set LIVE_SIDEWAYS_EMIT_GUARD=0 to disable.
 */
const LIVE_ALERT_FILTER_HITS_REQUIRED = LIVE_EMIT_MIN_FILTER_HITS;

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
  SPCX: 3.50,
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
  expiresAt: number; // epoch ms — access-token expiry
  scope?: string;
  /** First successful OAuth authorize (epoch ms). Used for health / re-auth warnings. */
  authorizedAt?: number;
  /** Last successful refresh or authorize (epoch ms). */
  lastRefreshedAt?: number;
  /** When Schwab last issued a new refresh token (rolling grant anchor). */
  refreshRotatedAt?: number;
};
type SchwabAppKind = "default" | "paper";
type SchwabOAuthEnv = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
};
const schwabTokensByUserId = new Map<number, SchwabTokenSet>();
const schwabPaperTokensByUserId = new Map<number, SchwabTokenSet>();
/** Cached trader account hash per user+app — avoids repeat accountNumbers calls on every order. */
const schwabAccountHashByUserId = new Map<string, string>();
const pendingSchwabStates = new Map<string, { userId: number; createdAt: number; app: SchwabAppKind }>();

// Schwab token hardening: refresh a bit early to avoid "mid-request" 401s.
const SCHWAB_TOKEN_REFRESH_BUFFER_MS = Math.max(
  30_000,
  parseInt(process.env.SCHWAB_TOKEN_REFRESH_BUFFER_MS ?? "", 10) || 120_000,
);
// Proactive refresh loop — poll every 3 min; actual rotation cadence is KEEPALIVE (15 min).
const SCHWAB_TOKEN_REFRESH_BG_INTERVAL_MS = Math.max(
  60_000,
  parseInt(process.env.SCHWAB_TOKEN_REFRESH_BG_INTERVAL_MS ?? "", 10) || 3 * 60_000,
);
/**
 * Lumibot-style rolling grant: refresh the refresh-token often (default 15 min) so Schwab
 * keeps issuing new tokens and the session stays alive indefinitely while the process runs.
 * A 25-min cadence + a grant-anchor bug let the 7-day window expire on Aug 24.
 */
const SCHWAB_TOKEN_KEEPALIVE_MS = Math.max(
  10 * 60_000,
  parseInt(process.env.SCHWAB_TOKEN_KEEPALIVE_MS ?? "", 10) || 15 * 60_000,
);
/** Schwab refresh grants roll forward on each successful refresh — anchor from last refresh. */
const SCHWAB_REFRESH_GRANT_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
/** In-memory tokens waiting for a successful DB persist after Schwab rotated the refresh token. */
const schwabPersistRetryByKey = new Map<string, SchwabTokenSet>();
/** Session health for live-order gating. Cleared on successful refresh; set on hard auth failure. */
let schwabSessionUnhealthyReason: string | null = null;
let schwabSessionLastOkAt = 0;
let schwabSessionLastFailAt = 0;

function markSchwabSessionOk(detail: string): void {
  schwabSessionUnhealthyReason = null;
  schwabSessionLastOkAt = Date.now();
  if (detail) {
    // quiet success path — only log when recovering
  }
}

function markSchwabSessionUnhealthy(reason: string): void {
  schwabSessionUnhealthyReason = reason;
  schwabSessionLastFailAt = Date.now();
  console.error(`❌ SCHWAB_SESSION_UNHEALTHY ${reason}`);
}

function isSchwabSessionHealthyForLiveEntries(): boolean {
  return schwabSessionUnhealthyReason == null;
}

function schwabAuthFailureLooksTerminal(err: unknown): boolean {
  const msg = String((err as any)?.message ?? err ?? "").toLowerCase();
  return (
    msg.includes("invalid_grant") ||
    msg.includes("invalid_client") ||
    msg.includes("refresh token invalid") ||
    (msg.includes("refresh_token") && msg.includes("invalid")) ||
    msg.includes("status=400") ||
    msg.includes("status=401")
  );
}
// Single-session control: prevent multiple concurrent refreshes per user/app in-process.
const schwabTokenRefreshInFlight = new Map<string, Promise<SchwabTokenSet>>();
function schwabRefreshLockKey(userId: number, app: SchwabAppKind): string {
  return `${app}:${userId}`;
}

// Node's fetch applies no request deadline, so a stalled Schwab socket would hang the
// scanner tick and the position monitor indefinitely. Every read is bounded here.
// Order POSTs are deliberately excluded: aborting a submit leaves it unknown whether
// Schwab accepted the order, which risks a duplicate on retry.
const SCHWAB_HTTP_TIMEOUT_MS = Math.max(
  2_000,
  parseInt(process.env.SCHWAB_HTTP_TIMEOUT_MS ?? "", 10) || 12_000,
);

async function schwabFetch(
  url: string,
  init?: RequestInit,
  timeoutMs: number = SCHWAB_HTTP_TIMEOUT_MS,
): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (e) {
    if ((e as { name?: string })?.name === "AbortError") {
      throw new Error(`SCHWAB_TIMEOUT after ${timeoutMs}ms: ${url}`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function maskSchwabClientId(clientId: string): string {
  const id = String(clientId ?? "").trim();
  if (!id) return "(unset)";
  return id.length <= 12 ? id : `${id.slice(0, 8)}...${id.slice(-4)}`;
}

function schwabOrderTrace(step: string, fields: Record<string, unknown>): void {
  console.warn(`SCHWAB_ORDER_TRACE ${step} ${JSON.stringify(fields)}`);
}

/** Trader API (accountNumbers, orders) — separate from Market Data default app. */
function resolveSchwabTraderAppKind(): SchwabAppKind {
  const raw = String(process.env.SCHWAB_TRADER_APP ?? process.env.SCHWAB_ORDER_APP ?? "paper").trim().toLowerCase();
  return raw === "default" ? "default" : "paper";
}

/** Market Data (quotes, chains, pricehistory) — always SCHWAB_CLIENT_ID; never paper. */
function resolveSchwabMarketDataAppKind(): "default" {
  return "default";
}

function schwabAccountHashCacheKey(userId: number, app: SchwabAppKind): string {
  return `${app}:${userId}`;
}

function schwabTraderCredentialTrace(app: SchwabAppKind, userId: number, endpoint: string): void {
  const cfg = getSchwabOAuthEnv(app);
  schwabOrderTrace("TRADER_CREDENTIALS", {
    userId,
    oauthApp: app,
    clientId: maskSchwabClientId(cfg.clientId),
    redirectUri: cfg.redirectUri,
    tokenSource: `${schwabTokenStatePrefix(app)}${userId}`,
    endpoint,
  });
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
    let lastStatus = 0;
    let lastBody = "";
    for (const a of attempts) {
      const resp = await schwabFetch(SCHWAB_TOKEN_URL, { method: "POST", headers: a.headers, body: a.body }, 15_000);
      lastStatus = resp.status;
      if (!resp.ok) {
        lastBody = await resp.text().catch(() => "");
        continue;
      }
      const json = await resp.json() as any;
      const accessToken = String(json?.access_token ?? "");
      const refreshToken = String(json?.refresh_token ?? old.refreshToken);
      const expiresInSec = Number(json?.expires_in ?? 1800);
      if (!accessToken) continue;
      const nowMs = Date.now();
      return {
        accessToken,
        refreshToken,
        expiresAt: nowMs + Math.max(60, expiresInSec) * 1000,
        scope: typeof json?.scope === "string" ? json.scope : old.scope,
        authorizedAt: old.authorizedAt ?? nowMs,
        lastRefreshedAt: nowMs,
        // CRITICAL: advance grant anchor on EVERY successful refresh, not only when the
        // refresh_token string changes. Schwab often returns the same string while still
        // extending the rolling 7-day grant — the old `rotated ? nowMs : old.refreshRotatedAt`
        // logic left the anchor stuck at first-login time so the grant expired on day 7
        // even though keep-alive was firing every 25 minutes (Aug 17 → Aug 24 death).
        refreshRotatedAt: nowMs,
      };
    }
    throw new Error(
      `Schwab token refresh failed for app=${app} status=${lastStatus} body=${lastBody.slice(0, 220)}`,
    );
  }

  throw new Error(`Schwab token refresh failed for app=${app}: no refresh token`);
}

/**
 * Single-flight refresh that always starts from the latest DB refresh token.
 * Prevents deploy/race logouts where memory still holds an already-rotated (dead) refresh token.
 */
async function refreshSchwabTokensTopLevelLocked(
  userId: number,
  app: SchwabAppKind,
  old: SchwabTokenSet,
  reason: "proactive" | "precall" | "401" | "background" | "keepalive",
): Promise<SchwabTokenSet> {
  const key = schwabRefreshLockKey(userId, app);
  const existing = schwabTokenRefreshInFlight.get(key);
  if (existing) return await existing;
  const p = (async () => {
    const now = new Date().toISOString();
    // Prefer DB copy — another instance may have rotated the refresh token already.
    let base = old;
    try {
      const fromDb = await loadSchwabTokensForUser(userId, app);
      if (fromDb?.refreshToken) {
        if (fromDb.refreshToken !== old.refreshToken) {
          console.warn(
            `⚠️ Schwab DB refresh token newer than memory [user=${userId} app=${app} reason=${reason}] — using DB`,
          );
        }
        base = {
          ...fromDb,
          authorizedAt: fromDb.authorizedAt ?? old.authorizedAt,
        };
      }
    } catch (e) {
      console.warn(`Schwab DB reload before refresh failed [user=${userId} app=${app}]:`, e);
    }

    console.log(`🔄 Schwab token refresh start [user=${userId} app=${app} reason=${reason}] at ${now}`);
    try {
      const refreshed = await refreshSchwabTokensTopLevel(base, app);
      getSchwabTokenMap(app).set(userId, refreshed);
      await saveSchwabTokensForUser(userId, refreshed, app);
      if (schwabSessionUnhealthyReason) {
        console.warn(`✅ SCHWAB_SESSION_RECOVERED after: ${schwabSessionUnhealthyReason}`);
      }
      markSchwabSessionOk(`refresh:${reason}`);
      console.log(
        `✅ Schwab token refresh success [user=${userId} app=${app} reason=${reason}] expiresAt=${new Date(
          refreshed.expiresAt,
        ).toISOString()} grantExpiresAt=${new Date(
          schwabGrantAnchorMs(refreshed) + SCHWAB_REFRESH_GRANT_LIFETIME_MS,
        ).toISOString()} lastRefreshedAt=${new Date(refreshed.lastRefreshedAt ?? Date.now()).toISOString()}`,
      );
      return refreshed;
    } catch (e) {
      console.error(`❌ Schwab token refresh failed [user=${userId} app=${app} reason=${reason}]`, e);
      if (schwabAuthFailureLooksTerminal(e)) {
        markSchwabSessionUnhealthy(
          `refresh_failed user=${userId} app=${app} reason=${reason} err=${String((e as any)?.message ?? e).slice(0, 180)}`,
        );
      }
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

  let resp = await schwabFetch(url, { headers: { Authorization: `Bearer ${active.accessToken}` } });
  if (resp.status !== 401) return resp;

  // Read body only on 401 so we can distinguish invalid_token.
  const body = await resp.text().catch(() => "");
  if (!/invalid_token/i.test(body)) return resp;

  console.warn(`⚠️ Schwab 401 invalid_token — refreshing and retrying once [user=${userId} app=${appKind}]`);
  const refreshed = await refreshSchwabTokensTopLevelLocked(userId, appKind, active, "401");
  await tokenUpdate(refreshed);
  await sleep(150);
  resp = await schwabFetch(url, { headers: { Authorization: `Bearer ${refreshed.accessToken}` } });

  if (resp.status === 401) {
    console.error(`❌ Schwab auth retry failed twice [user=${userId} app=${appKind}]`);
  }
  return resp;
}

/** Market-data bearer only — default app (SCHWAB_CLIENT_ID), never SCHWAB_PAPER_CLIENT_ID. */
async function getAnyValidSchwabAccessToken(): Promise<string | null> {
  const app: SchwabAppKind = resolveSchwabMarketDataAppKind();
  if (schwabTokensByUserId.size === 0) await hydrateSchwabTokenMapFromState(app);
  for (const [userId, tok] of Array.from(schwabTokensByUserId.entries())) {
    try {
      let active = tok;
      if (Date.now() >= tok.expiresAt - SCHWAB_TOKEN_REFRESH_BUFFER_MS) {
        active = await refreshSchwabTokensTopLevelLocked(userId, app, tok, "precall");
        schwabTokensByUserId.set(userId, active);
        await saveSchwabTokensForUser(userId, active, app);
      }
      if (active.accessToken) return active.accessToken;
    } catch {
      continue;
    }
  }
  return null;
}

async function fetchSchwabJsonAnyUser(pathAndQuery: string): Promise<any | null> {
  await ensureRuntimeStateTable();
  const url = `${SCHWAB_MARKETDATA_BASE}${pathAndQuery}`;
  const appKind = resolveSchwabMarketDataAppKind();
  const mdOAuth = getSchwabOAuthEnv(appKind);
  if (schwabTokensByUserId.size === 0) await hydrateSchwabTokenMapFromState(appKind);

  let attempts = 0;
  let oks = 0;
  const isDebugPath =
    pathAndQuery.includes("/marketdata/v1/quotes") ||
    pathAndQuery.includes("/marketdata/v1/chains") ||
    pathAndQuery.includes("/marketdata/v1/pricehistory");
  for (const [userId, tok] of schwabTokensByUserId.entries()) {
    attempts++;
    try {
      const resp = await safeSchwabFetchWithAuthRetry({
        userId,
        appKind,
        url,
        token: tok,
        tokenUpdate: async (next) => {
          schwabTokensByUserId.set(userId, next);
          await saveSchwabTokensForUser(userId, next, appKind);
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
        if (!schwabFirstSuccessfulFetchLogged) {
          schwabFirstSuccessfulFetchLogged = true;
          console.warn(
            `✅ Schwab first successful market-data fetch oauthApp=${appKind} clientId=${maskSchwabClientId(mdOAuth.clientId)} ` +
              `path=${pathAndQuery} at=${new Date().toISOString()}`,
          );
        }
        return json;
      }
    } catch {
      continue;
    }
  }
  if (isDebugPath) {
    console.warn(
      `⚠️ Schwab market-data fetch empty path=${pathAndQuery} oauthApp=${appKind} ` +
        `clientId=${maskSchwabClientId(mdOAuth.clientId)} candidates=${schwabTokensByUserId.size} attempts=${attempts} ok=${oks}`,
    );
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

function parseSchwabTokenSet(raw: unknown): SchwabTokenSet | null {
  try {
    const obj = (typeof raw === "string" ? JSON.parse(raw) : raw) as Partial<SchwabTokenSet>;
    const accessToken = String(obj?.accessToken ?? "");
    const refreshToken = String(obj?.refreshToken ?? "");
    const expiresAt = Number(obj?.expiresAt ?? 0);
    if (!accessToken || !refreshToken || !Number.isFinite(expiresAt) || expiresAt <= 0) return null;
    const authorizedAt = Number(obj?.authorizedAt ?? 0);
    const lastRefreshedAt = Number(obj?.lastRefreshedAt ?? 0);
    const refreshRotatedAt = Number(obj?.refreshRotatedAt ?? 0);
    return {
      accessToken,
      refreshToken,
      expiresAt,
      scope: typeof obj?.scope === "string" ? obj.scope : undefined,
      authorizedAt: Number.isFinite(authorizedAt) && authorizedAt > 0 ? authorizedAt : undefined,
      lastRefreshedAt: Number.isFinite(lastRefreshedAt) && lastRefreshedAt > 0 ? lastRefreshedAt : undefined,
      refreshRotatedAt: Number.isFinite(refreshRotatedAt) && refreshRotatedAt > 0 ? refreshRotatedAt : undefined,
    };
  } catch {
    return null;
  }
}

async function loadSchwabTokensForUser(userId: number, app: SchwabAppKind = "default"): Promise<SchwabTokenSet | null> {
  const raw = await getRuntimeStateValue(`${schwabTokenStatePrefix(app)}${userId}`);
  if (!raw) return null;
  return parseSchwabTokenSet(raw);
}

async function saveSchwabTokensForUser(userId: number, tokens: SchwabTokenSet, app: SchwabAppKind = "default"): Promise<void> {
  // Schwab invalidates the previous refresh token on every refresh, so losing this write
  // leaves the stored token dead and forces the user to re-authorize. Retry hard + verify
  // read-back so we never silently keep a dead token in DB.
  const key = `${schwabTokenStatePrefix(app)}${userId}`;
  const payload = JSON.stringify(tokens);
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      await setRuntimeStateValue(key, payload);
      const verifyRaw = await getRuntimeStateValue(key);
      const verified = parseSchwabTokenSet(verifyRaw);
      if (verified?.refreshToken === tokens.refreshToken && verified.accessToken === tokens.accessToken) {
        schwabPersistRetryByKey.delete(key);
        return;
      }
      lastErr = new Error("persist verify mismatch");
    } catch (e) {
      lastErr = e;
    }
    if (attempt < 6) await sleep(attempt * 400);
  }
  // Keep serving from memory and retry forever in the background — this is what
  // caused "random logout after DB blip" when the rotated refresh token was lost.
  schwabPersistRetryByKey.set(key, tokens);
  getSchwabTokenMap(app).set(userId, tokens);
  console.error(
    `❌ SCHWAB_TOKEN_PERSIST_FAILED key=${key} — queued for background retry; ` +
      `process memory still has the live token: ${String((lastErr as any)?.message ?? lastErr)}`,
  );
}

async function flushSchwabPersistRetries(): Promise<void> {
  if (schwabPersistRetryByKey.size === 0) return;
  for (const [key, tokens] of Array.from(schwabPersistRetryByKey.entries())) {
    const paperMatch = key.match(/^schwab_paper_tokens_user_(\d+)$/);
    const defaultMatch = key.match(/^schwab_tokens_user_(\d+)$/);
    const userId = Number((paperMatch ?? defaultMatch)?.[1] ?? NaN);
    const app: SchwabAppKind = paperMatch ? "paper" : "default";
    if (!Number.isFinite(userId) || userId <= 0) {
      schwabPersistRetryByKey.delete(key);
      continue;
    }
    try {
      await saveSchwabTokensForUser(userId, tokens, app);
      if (!schwabPersistRetryByKey.has(key)) {
        console.warn(`✅ SCHWAB_TOKEN_PERSIST_RECOVERED key=${key}`);
      }
    } catch (e) {
      console.error(`Schwab persist retry still failing key=${key}:`, e);
    }
  }
}

async function hydrateSchwabTokenMapFromState(app: SchwabAppKind = "default"): Promise<void> {
  const targetMap = getSchwabTokenMap(app);
  // Always merge from DB so a fresh deploy / second instance picks up the latest rotated refresh token.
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
    const parsed = parseSchwabTokenSet(r?.value);
    if (!parsed) continue;
    const mem = targetMap.get(userId);
    // Prefer DB when it has a newer refresh rotation (or memory is empty).
    if (
      !mem ||
      (parsed.lastRefreshedAt ?? 0) >= (mem.lastRefreshedAt ?? 0) ||
      parsed.refreshToken !== mem.refreshToken
    ) {
      targetMap.set(userId, parsed);
    }
  }
}

function schwabGrantAnchorMs(tok: SchwabTokenSet): number {
  // Prefer lastRefreshedAt — updated on every successful refresh — so the displayed
  // grant-expiry and panic-refresh windows track reality even if refreshRotatedAt was
  // stale from the pre-Aug-24 bug.
  return tok.lastRefreshedAt ?? tok.refreshRotatedAt ?? tok.authorizedAt ?? 0;
}

function schwabTokenKeepAliveNeeded(tok: SchwabTokenSet, now = Date.now()): boolean {
  if (now >= tok.expiresAt - SCHWAB_TOKEN_REFRESH_BUFFER_MS) return true;
  const anchor = schwabGrantAnchorMs(tok);
  if (!anchor) return true;
  // Rolling grant: rotate refresh token on a short cadence (default 25 min).
  if (now - anchor >= SCHWAB_TOKEN_KEEPALIVE_MS) return true;
  // Last-chance refresh in the final 12h of the 7-day grant window.
  if (now - anchor >= SCHWAB_REFRESH_GRANT_LIFETIME_MS - 12 * 60 * 60 * 1000) return true;
  return false;
}

function schwabTokenHealthSummary(tok: SchwabTokenSet | null | undefined): {
  connected: boolean;
  accessExpiresInSec: number | null;
  lastRefreshedAt: string | null;
  authorizedAt: string | null;
  ageDays: number | null;
  grantExpiresAt: string | null;
  grantExpiresInHours: number | null;
  keepAliveDue: boolean;
} {
  if (!tok?.refreshToken) {
    return {
      connected: false,
      accessExpiresInSec: null,
      lastRefreshedAt: null,
      authorizedAt: null,
      ageDays: null,
      grantExpiresAt: null,
      grantExpiresInHours: null,
      keepAliveDue: false,
    };
  }
  const now = Date.now();
  const authorizedAt = tok.authorizedAt ?? null;
  const anchor = schwabGrantAnchorMs(tok);
  const grantExpiresMs = anchor > 0 ? anchor + SCHWAB_REFRESH_GRANT_LIFETIME_MS : 0;
  return {
    connected: true,
    accessExpiresInSec: Math.max(0, Math.round((tok.expiresAt - now) / 1000)),
    lastRefreshedAt: tok.lastRefreshedAt ? new Date(tok.lastRefreshedAt).toISOString() : null,
    authorizedAt: authorizedAt ? new Date(authorizedAt).toISOString() : null,
    ageDays: anchor > 0 ? Number(((now - anchor) / 86_400_000).toFixed(2)) : null,
    grantExpiresAt: grantExpiresMs > 0 ? new Date(grantExpiresMs).toISOString() : null,
    grantExpiresInHours: grantExpiresMs > 0 ? Number(((grantExpiresMs - now) / 3_600_000).toFixed(1)) : null,
    keepAliveDue: schwabTokenKeepAliveNeeded(tok, now),
  };
}

/** Refresh every stored Schwab token — market-data + trader, all users. */
async function runSchwabTokenGuardianPass(reason: "boot" | "interval" | "panic"): Promise<void> {
  await flushSchwabPersistRetries();
  await hydrateSchwabTokenMapFromState("default");
  await hydrateSchwabTokenMapFromState("paper");
  const sources: Array<{ app: SchwabAppKind; map: Map<number, SchwabTokenSet> }> = [
    { app: "default", map: schwabTokensByUserId },
    { app: "paper", map: schwabPaperTokensByUserId },
  ];
  for (const src of sources) {
    for (const [userId, tok] of src.map.entries()) {
      if (!tok.refreshToken) continue;
      const anchor = schwabGrantAnchorMs(tok);
      const grantRemainingMs = anchor > 0 ? anchor + SCHWAB_REFRESH_GRANT_LIFETIME_MS - Date.now() : 0;
      const grantUrgent = grantRemainingMs > 0 && grantRemainingMs < 48 * 60 * 60 * 1000;
      // Never skip when grant is inside 48h, on panic, or when routine keep-alive is due.
      if (reason !== "panic" && !grantUrgent && !schwabTokenKeepAliveNeeded(tok)) continue;
      const refreshReason =
        reason === "panic" || grantUrgent
          ? "keepalive"
          : Date.now() >= tok.expiresAt - SCHWAB_TOKEN_REFRESH_BUFFER_MS
            ? "background"
            : "keepalive";
      try {
        await refreshSchwabTokensTopLevelLocked(userId, src.app, tok, refreshReason);
      } catch (err) {
        console.error(`Schwab guardian refresh failed user=${userId} app=${src.app} reason=${reason}:`, err);
      }
      await sleep(150);
    }
  }
}
const IS_PRODUCTION_DEPLOY = process.env.NODE_ENV === "production";
type BrokerMode = "paper" | "live";
/**
 * Master kill switch. Off = no Schwab order POST and no paper fills.
 * Alerts and market data stay on. On = live debit-spread orders go to Schwab in production.
 */
const BROKER_ORDER_DISPATCH_ENABLED = true;
/** Production would otherwise force live mode; dispatch flag below still blocks every order POST. */
const BROKER_MODE: BrokerMode = IS_PRODUCTION_DEPLOY
  ? "live"
  : String(process.env.BROKER_MODE ?? "paper").toLowerCase() === "live"
    ? "live"
    : "paper";
const ALLOW_LIVE_ORDERS = IS_PRODUCTION_DEPLOY || process.env.ALLOW_LIVE_ORDERS === "true";
/** Live Schwab order path — requires the kill switch. Dispatch off means this is always false. */
const LIVE_SCHWAB_ORDERS_ENABLED =
  BROKER_ORDER_DISPATCH_ENABLED && BROKER_MODE === "live" && ALLOW_LIVE_ORDERS;
/** Live broker contract count — defaults to 1; alert book sizing must not flow to Schwab. */
const SCHWAB_ORDER_CONTRACTS = Math.max(
  1,
  Math.min(30, Math.floor(Number(process.env.SCHWAB_ORDER_CONTRACTS ?? 1) || 1)),
);

const SCHWAB_TRADER_APP_KIND = resolveSchwabTraderAppKind();
const SCHWAB_TRADER_OAUTH = getSchwabOAuthEnv(SCHWAB_TRADER_APP_KIND);
const SCHWAB_MARKETDATA_APP_KIND = resolveSchwabMarketDataAppKind();
const SCHWAB_MARKETDATA_OAUTH = getSchwabOAuthEnv(SCHWAB_MARKETDATA_APP_KIND);

console.warn(
  `BROKER_CONFIG mode=${BROKER_MODE} allowLiveOrders=${ALLOW_LIVE_ORDERS} liveSchwabOrdersEnabled=${LIVE_SCHWAB_ORDERS_ENABLED} ` +
    `schwabExecUserId=${process.env.SCHWAB_EXEC_USER_ID ?? "(unset)"} ` +
    `schwabAccountHash=${String(process.env.SCHWAB_ACCOUNT_HASH ?? "").trim() ? "(set)" : "(unset)"} ` +
    `schwabMarketDataApp=${SCHWAB_MARKETDATA_APP_KIND} schwabMarketDataClientId=${maskSchwabClientId(SCHWAB_MARKETDATA_OAUTH.clientId)} ` +
    `schwabTraderApp=${SCHWAB_TRADER_APP_KIND} schwabTraderClientId=${maskSchwabClientId(SCHWAB_TRADER_OAUTH.clientId)} ` +
    `schwabTraderRedirect=${SCHWAB_TRADER_OAUTH.redirectUri || "(unset)"} schwabOrderContracts=${SCHWAB_ORDER_CONTRACTS} ` +
    `orderDispatchEnabled=${BROKER_ORDER_DISPATCH_ENABLED}`,
);

type PaperOrder = {
  id: string;
  userId: number;
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  orderType: "MARKET" | "LIMIT" | "STOP" | "TRAILING_STOP" | "GTC_PROFIT" | "GTC_STOP" | "GTC_TRAIL";
  limitPrice: number | null;
  status: string;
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
/** YYYY-MM-DD (America/New_York) for which we already ran the destructive ET session reset — shared across dynos. */
const SESSION_ET_RESET_KEY = "last_et_session_reset_ymd";
/** Persisted ORB high/low per symbol for the ET session — survives deploy restarts. */
const ORB_SNAPSHOT_KEY = "orb_snapshot_v1";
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

function schwabOrderPrice(px: number): number {
  return Number(px.toFixed(2));
}

/** Buy limit at or under the Thinkorswim mark. Rounding up would pay through the mark and open red. */
function markLimitDebit(mark: number): number {
  if (!Number.isFinite(mark) || mark <= 0) return NaN;
  return Math.floor(mark * 100) / 100;
}

const filledBuyAlertIds = new Set<number>();

async function buyFillIsBooked(alertId: number): Promise<boolean> {
  if (!Number.isFinite(alertId) || alertId <= 0) return false;
  if (filledBuyAlertIds.has(alertId)) return true;
  const rows = await db
    .select({ status: brokerPaperOrders.status, side: brokerPaperOrders.side })
    .from(brokerPaperOrders)
    .where(eq(brokerPaperOrders.sourceAlertId, alertId));
  const filled = rows.some(
    (row) =>
      String(row.side ?? "").toUpperCase() === "BUY" &&
      String(row.status ?? "").toUpperCase() === "FILLED",
  );
  if (filled) filledBuyAlertIds.add(alertId);
  return filled;
}

/**
 * Thinkorswim position mark (long mark − short mark), in cents, floored.
 * This is the only debit we will bid. The natural ask sits above it and opens the trade red.
 */
async function freshDebitSpreadTosMark(input: {
  symbol: string;
  optionType: "CALL" | "PUT";
  longStrike: number;
  shortStrike: number;
  expirationDate: string;
}): Promise<number | null> {
  const occLong = buildOccTicker(input.symbol, input.longStrike, input.expirationDate, input.optionType);
  const occShort = buildOccTicker(input.symbol, input.shortStrike, input.expirationDate, input.optionType);
  const batch = await fetchSchwabOptionQuotesBatch([occLong, occShort]);
  const mark = debitSpreadLiveMark(batch.get(occLong) ?? null, batch.get(occShort) ?? null);
  const limit = markLimitDebit(mark ?? NaN);
  return Number.isFinite(limit) && limit > 0 ? limit : null;
}

/**
 * A working buy is not a loss, and the first seconds after a fill stay on the fill.
 * The live mark takes over after that, so a real drop still shows. A gap through −50% is never hidden.
 */
async function openCardMark(input: {
  alertId: number;
  entryTime?: Date | string | null;
  entry: number;
  mark: number;
  pnlPct: number;
}): Promise<{ premium: number; pnlPct: number }> {
  const real = { premium: input.mark, pnlPct: input.pnlPct };
  if (!(input.entry > 0) || !(input.pnlPct < 0) || input.pnlPct <= -50) return real;
  if (!(await buyFillIsBooked(input.alertId))) return { premium: input.entry, pnlPct: 0 };
  const opened = input.entryTime ? new Date(input.entryTime).getTime() : NaN;
  const age = Number.isFinite(opened) ? Date.now() - opened : Number.POSITIVE_INFINITY;
  if (age >= 0 && age < 20_000) return { premium: input.entry, pnlPct: 0 };
  return real;
}

/**
 * Credit floor for a protective close. A NET_CREDIT limit is the minimum credit Schwab may fill,
 * so a stop has to sit under the live mark or the order just rests while the spread keeps falling.
 * Price improvement fills it at the bid when the bid is better than this floor.
 */
function marketableProtectiveCredit(exitReason: string, exitPremium: number): number {
  const mark = Number.isFinite(exitPremium) && exitPremium > 0 ? exitPremium : 0.01;
  const protective =
    exitReason === "STOP_LOSS" || exitReason === "EXPIRED" || exitReason === "BREAKEVEN";
  if (!protective) return schwabOrderPrice(Math.max(0.01, mark));
  return schwabOrderPrice(Math.max(0.01, mark - 0.05));
}

/** Dollar credit at the -50% stop. A limit above the live mark will not fill. */
function stopLossCredit(entryPrice: string | null | undefined): number | null {
  const entry = parseFloat(String(entryPrice ?? ""));
  if (!Number.isFinite(entry) || entry <= 0) return null;
  const stopPct = resolvePositionExitConfig().stopLossPct;
  return schwabOrderPrice(Math.max(0.01, entry * (1 + stopPct / 100)));
}

/**
 * Credit to send for a stop. The -50% price is the most we insist on.
 * Once the spread has traded through that price, a limit parked there just rests
 * (GLD sat working at $0.67 while the mark was $0.43). $0.01 takes the bid.
 */
function stopExitLimitCredit(entryPrice: string | null | undefined, liveMark: number): number {
  const cap = stopLossCredit(entryPrice);
  const marketable = marketableProtectiveCredit("STOP_LOSS", liveMark);
  if (cap == null) return marketable;
  // At the stop, a limit at the -50% price sits above the bid and never fills.
  if (Number.isFinite(liveMark) && liveMark <= cap + 0.001) return schwabOrderPrice(0.01);
  return schwabOrderPrice(Math.max(0.01, Math.min(cap, marketable)));
}

async function getValidSchwabTokensForUserGlobal(
  userId: number,
  app: SchwabAppKind = "default",
): Promise<SchwabTokenSet> {
  if (schwabTokensByUserId.size === 0 && app === "default") await hydrateSchwabTokenMapFromState("default");
  if (schwabPaperTokensByUserId.size === 0 && app === "paper") await hydrateSchwabTokenMapFromState("paper");
  const map = getSchwabTokenMap(app);
  let current = map.get(userId);
  if (!current) {
    const stored = await loadSchwabTokensForUser(userId, app);
    if (stored) {
      map.set(userId, stored);
      current = stored;
    }
  }
  if (!current) throw new Error(`Schwab not connected for user ${userId} (${app})`);
  if (Date.now() < current.expiresAt - SCHWAB_TOKEN_REFRESH_BUFFER_MS) return current;
  const refreshed = await refreshSchwabTokensTopLevelLocked(userId, app, current, "precall");
  map.set(userId, refreshed);
  await saveSchwabTokensForUser(userId, refreshed, app);
  return refreshed;
}

async function resolveSchwabExecUserIdAsync(): Promise<number> {
  const execId = schwabExecUserIdFromEnv();
  if (execId != null) return execId;
  const traderApp = resolveSchwabTraderAppKind();
  await hydrateSchwabTokenMapFromState(traderApp);
  const map = getSchwabTokenMap(traderApp);
  for (const userId of map.keys()) {
    if (Number.isFinite(userId) && userId > 0) return userId;
  }
  return 0;
}

function schwabExecUserIdFromEnv(): number | null {
  const envRaw = Number(process.env.SCHWAB_EXEC_USER_ID ?? "");
  if (Number.isFinite(envRaw) && envRaw > 0) return Math.floor(envRaw);
  return null;
}

/** Schwab OAuth (MD + trader apps) is server-side only — not customer self-serve. */
function canUserConnectSchwabOAuth(user: { id?: number; email?: string | null }): boolean {
  const execId = schwabExecUserIdFromEnv();
  if (execId != null) return Number(user.id) === execId;
  return isAdminEmail(user.email ?? "");
}

/** Warm every stored Schwab session on boot — restores the "login once, stay alive" behavior. */
async function warmAllSchwabTokensOnStartup(): Promise<void> {
  for (const app of ["default", "paper"] as SchwabAppKind[]) {
    await hydrateSchwabTokenMapFromState(app);
    const map = getSchwabTokenMap(app);
    for (const [userId, tok] of Array.from(map.entries())) {
      if (!tok?.refreshToken) continue;
      try {
        const refreshed = await refreshSchwabTokensTopLevelLocked(userId, app, tok, "proactive");
        console.warn(
          `Schwab token warm ok user=${userId} app=${app} expiresAt=${new Date(refreshed.expiresAt).toISOString()}`,
        );
      } catch (err) {
        console.error(`Schwab token warm failed user=${userId} app=${app}:`, err);
      }
      await sleep(120);
    }
  }
  await flushSchwabPersistRetries();
}

async function resolveSchwabAccountHash(
  userId: number,
  app: SchwabAppKind = resolveSchwabTraderAppKind(),
  sourceAlertId?: number,
): Promise<string> {
  const clientId = getSchwabOAuthEnv(app).clientId;
  const redirectUri = getSchwabOAuthEnv(app).redirectUri;
  schwabOrderTrace("ENTER resolveSchwabAccountHash", {
    alertId: sourceAlertId ?? null,
    userId,
    oauthApp: app,
    clientId: maskSchwabClientId(clientId),
    redirectUri,
    tokenSource: `${schwabTokenStatePrefix(app)}${userId}`,
  });
  const fromEnv = String(process.env.SCHWAB_ACCOUNT_HASH ?? "").trim();
  if (fromEnv) {
    schwabOrderTrace("resolveSchwabAccountHash env hash", {
      alertId: sourceAlertId ?? null,
      userId,
      oauthApp: app,
      accountHash: `${fromEnv.slice(0, 8)}...`,
    });
    return fromEnv;
  }
  const cacheKey = schwabAccountHashCacheKey(userId, app);
  const cached = schwabAccountHashByUserId.get(cacheKey);
  if (cached) {
    schwabOrderTrace("resolveSchwabAccountHash cache hit", {
      alertId: sourceAlertId ?? null,
      userId,
      oauthApp: app,
      accountHash: `${cached.slice(0, 8)}...`,
    });
    return cached;
  }
  const url = `${SCHWAB_API_BASE}/accounts/accountNumbers`;
  schwabTraderCredentialTrace(app, userId, "GET /accounts/accountNumbers");
  schwabOrderTrace("BEFORE accountNumbers request", {
    alertId: sourceAlertId ?? null,
    userId,
    oauthApp: app,
    clientId: maskSchwabClientId(clientId),
    redirectUri,
    requestUrl: url,
  });
  const resp = await schwabTraderFetchWithAuthRetry({ userId, appKind: app, url, timeoutMs: SCHWAB_HTTP_TIMEOUT_MS });
  const text = await resp.text().catch(() => "");
  schwabOrderTrace("AFTER accountNumbers request", {
    alertId: sourceAlertId ?? null,
    userId,
    oauthApp: app,
    clientId: maskSchwabClientId(clientId),
    redirectUri,
    requestUrl: url,
    httpStatus: resp.status,
    responseBody: text.slice(0, 500),
  });
  if (!resp.ok) {
    throw new Error(`Schwab accountNumbers failed (${resp.status}): ${text.slice(0, 300)}`);
  }
  let rows: Array<{ hashValue?: string; accountNumber?: string }> = [];
  try {
    rows = text ? JSON.parse(text) : [];
  } catch {
    throw new Error(`Schwab accountNumbers invalid JSON: ${text.slice(0, 200)}`);
  }
  const hash = rows?.[0]?.hashValue;
  if (!hash) throw new Error("No Schwab account hash — link Schwab and set SCHWAB_ACCOUNT_HASH if needed");
  schwabAccountHashByUserId.set(cacheKey, hash);
  schwabOrderTrace("resolveSchwabAccountHash resolved", {
    alertId: sourceAlertId ?? null,
    userId,
    oauthApp: app,
    accountHash: `${hash.slice(0, 8)}...`,
  });
  return hash;
}

async function schwabTraderFetchWithAuthRetry(input: {
  userId: number;
  appKind: SchwabAppKind;
  url: string;
  init?: RequestInit;
  /** Left undefined for order submits, where an abort would hide whether Schwab accepted it. */
  timeoutMs?: number;
}): Promise<globalThis.Response> {
  schwabTraderCredentialTrace(input.appKind, input.userId, input.init?.method ? `${input.init.method} ${input.url}` : `GET ${input.url}`);
  const map = getSchwabTokenMap(input.appKind);
  let tokens = await getValidSchwabTokensForUserGlobal(input.userId, input.appKind);

  const doFetch = (tok: SchwabTokenSet) => {
    const init: RequestInit = {
      ...input.init,
      headers: {
        Authorization: `Bearer ${tok.accessToken}`,
        Accept: "application/json",
        ...(input.init?.headers ?? {}),
      },
    };
    return input.timeoutMs === undefined
      ? fetch(input.url, init)
      : schwabFetch(input.url, init, input.timeoutMs);
  };

  let resp = await doFetch(tokens);
  if (resp.status !== 401) return resp;

  const errBody = await resp.text().catch(() => "");
  console.warn(
    `⚠️ Schwab trader 401 — refreshing and retrying once [user=${input.userId} app=${input.appKind}] ${errBody.slice(0, 120)}`,
  );
  tokens = await refreshSchwabTokensTopLevelLocked(input.userId, input.appKind, tokens, "401");
  map.set(input.userId, tokens);
  await saveSchwabTokensForUser(input.userId, tokens, input.appKind);
  await new Promise<void>((r) => setTimeout(r, 150));
  resp = await doFetch(tokens);
  if (resp.status === 401) {
    console.error(`❌ Schwab trader auth retry failed twice [user=${input.userId} app=${input.appKind}]`);
  }
  return resp;
}

function buildSchwabVerticalDebitSpreadOrder(input: {
  symbol: string;
  optionType: "CALL" | "PUT";
  longStrike: number;
  shortStrike: number;
  expirationDate: string;
  quantity: number;
  limitNetDebit: number;
}) {
  const opt = input.optionType;
  const occLong = buildOccTicker(input.symbol, input.longStrike, input.expirationDate, opt);
  const occShort = buildOccTicker(input.symbol, input.shortStrike, input.expirationDate, opt);
  const symLong = occToSchwabOptionSymbol(occLong);
  const symShort = occToSchwabOptionSymbol(occShort);
  if (!symLong || !symShort) {
    throw new Error(`Invalid spread OCC legs ${occLong} / ${occShort}`);
  }
  const qty = Math.max(1, Math.min(SCHWAB_ORDER_CONTRACTS, Math.round(input.quantity)));
  const price = schwabOrderPrice(input.limitNetDebit);
  const putSpread = input.optionType === "PUT";
  const buyLeg = {
    orderLegType: "OPTION",
    legId: putSpread ? 2 : 1,
    instruction: "BUY_TO_OPEN",
    quantity: qty,
    positionEffect: "OPENING",
    instrument: { symbol: symLong, assetType: "OPTION" },
  };
  const sellLeg = {
    orderLegType: "OPTION",
    legId: putSpread ? 1 : 2,
    instruction: "SELL_TO_OPEN",
    quantity: qty,
    positionEffect: "OPENING",
    instrument: { symbol: symShort, assetType: "OPTION" },
  };
  return {
    orderType: "NET_DEBIT",
    session: "NORMAL",
    duration: "DAY",
    price,
    orderStrategyType: "SINGLE",
    complexOrderStrategyType: "VERTICAL",
    orderLegCollection: putSpread ? [sellLeg, buyLeg] : [buyLeg, sellLeg],
  };
}

type SchwabOrderSubmitResult = {
  ok: boolean;
  orderId: string;
  status: string;
  limitPrice: number;
  detail?: string;
};

const SCHWAB_REJECTED_ORDER_STATUSES = new Set([
  "REJECTED",
  "CANCELED",
  "CANCELLED",
  "EXPIRED",
  "REPLACED",
]);
/** Accepted/working/filled at Schwab — never VOID these; they still need stop/trail closes. */
const SCHWAB_LIVE_ORDER_STATUSES = new Set([
  "FILLED",
  "WORKING",
  "SUBMITTED",
  "QUEUED",
  "ACCEPTED",
  "PENDING_ACTIVATION",
  "AWAITING_PARENT_ORDER",
  "AWAITING_MANUAL_REVIEW",
  "AWAITING_CONDITION",
  "PENDING_CANCEL",
  "PENDING_REPLACE",
]);

function isLiveBrokerStatus(status: string | null | undefined): boolean {
  return SCHWAB_LIVE_ORDER_STATUSES.has(String(status ?? "").toUpperCase());
}

function isUnfilledBrokerStatus(status: string | null | undefined): boolean {
  return SCHWAB_REJECTED_ORDER_STATUSES.has(String(status ?? "").toUpperCase());
}

type LiveSchwabCloseResult = {
  ok: boolean;
  kind:
    | "already_filled"
    | "already_working"
    | "posted"
    | "failed"
    | "no_open"
    | "open_rejected"
    | "missing_legs"
    | "no_user"
    | "skipped";
  /** Net credit Schwab actually filled, when the order payload includes it. */
  fillPrice?: number;
};

type SchwabOrderPayload = {
  status?: string;
  price?: number;
  orderLegCollection?: Array<{
    legId?: number;
    instruction?: string;
    instrument?: { symbol?: string };
  }>;
  orderActivityCollection?: Array<{
    executionLegs?: Array<{ legId?: number; price?: number; quantity?: number }>;
  }>;
};

/** Net credit of a filled vertical: price sold minus price paid, from Schwab execution legs. */
function schwabVerticalFillCredit(json: SchwabOrderPayload): number | null {
  const legs = json.orderLegCollection ?? [];
  const sellLeg = legs.find((leg) => String(leg.instruction ?? "").toUpperCase().includes("SELL"));
  const buyLeg = legs.find((leg) => String(leg.instruction ?? "").toUpperCase().includes("BUY"));
  const exec = (json.orderActivityCollection ?? []).flatMap((activity) => activity.executionLegs ?? []);
  const avg = (legId: number | undefined): number | null => {
    if (legId == null) return null;
    let qty = 0;
    let notional = 0;
    for (const leg of exec) {
      if (Number(leg.legId) !== Number(legId)) continue;
      const px = Number(leg.price);
      if (!Number.isFinite(px) || px <= 0) continue;
      const q = Number(leg.quantity) > 0 ? Number(leg.quantity) : 1;
      qty += q;
      notional += px * q;
    }
    return qty > 0 ? notional / qty : null;
  };
  const sellPx = avg(sellLeg?.legId);
  const buyPx = avg(buyLeg?.legId);
  if (sellPx == null || buyPx == null) return null;
  const opening = legs.some((leg) => String(leg.instruction ?? "").toUpperCase().includes("OPEN"));
  // Open is the debit paid (buy minus sell). Close is the credit received (sell minus buy).
  // SPCX on Nov 4 filled at a $1.32 debit against a $1.39 limit; booking the limit showed a $24 win instead of $31.
  const net = opening ? buyPx - sellPx : sellPx - buyPx;
  return Number.isFinite(net) && net > 0 ? schwabOrderPrice(net) : null;
}

/** Write the Schwab execution onto the order and the tracker so P&L is cash, not the limit. */
async function applySchwabExecutionToPosition(input: {
  orderId: string;
  alertId: number;
  side: "BUY" | "SELL";
  premium: number;
}): Promise<void> {
  const px = schwabOrderPrice(input.premium);
  if (!(px > 0) || !Number.isFinite(input.alertId) || input.alertId <= 0) return;
  await db
    .update(brokerPaperOrders)
    .set({ status: "FILLED", fillPrice: px.toFixed(2) })
    .where(eq(brokerPaperOrders.id, input.orderId));
  const [pos] = await db
    .select()
    .from(backtestPositions)
    .where(eq(backtestPositions.alertId, input.alertId))
    .limit(1);
  if (!pos) return;
  if (input.side === "BUY") {
    const closed = String(pos.status ?? "").toUpperCase() === "CLOSED";
    filledBuyAlertIds.add(input.alertId);
    if (!closed) {
      // Open at the fill. Keeping a lower quote here is what printed a loss on the first tick.
      await db
        .update(backtestPositions)
        .set({
          entryPrice: px.toFixed(2),
          currentPrice: px.toFixed(2),
          pnlPct: "0.00",
        })
        .where(eq(backtestPositions.id, pos.id));
      return;
    }
    const exitPx = parseFloat(String(pos.exitPrice ?? pos.currentPrice ?? ""));
    const pnl = Number.isFinite(exitPx) ? ((exitPx - px) / px) * 100 : 0;
    await db
      .update(backtestPositions)
      .set({
        entryPrice: px.toFixed(2),
        pnlPct: pnl.toFixed(2),
      })
      .where(eq(backtestPositions.id, pos.id));
    return;
  }
  const entry = parseFloat(String(pos.entryPrice ?? ""));
  const pnl = Number.isFinite(entry) && entry > 0 ? ((px - entry) / entry) * 100 : 0;
  await db
    .update(backtestPositions)
    .set({
      exitPrice: px.toFixed(2),
      currentPrice: px.toFixed(2),
      pnlPct: pnl.toFixed(2),
      status: "CLOSED",
      exitReason: pos.exitReason ?? "MANUAL",
      exitTime: pos.exitTime ?? new Date(),
    })
    .where(eq(backtestPositions.id, pos.id));
}

async function fetchSchwabOrderStatus(
  userId: number,
  orderId: string,
): Promise<{ status: string; filled: boolean; rejected: boolean; fillPrice: number | null } | null> {
  if (!orderId || !/^\d+$/.test(orderId)) return null;
  try {
    const app = resolveSchwabTraderAppKind();
    const accountHash = await resolveSchwabAccountHash(userId, app);
    const url = `${SCHWAB_API_BASE}/accounts/${encodeURIComponent(accountHash)}/orders/${encodeURIComponent(orderId)}`;
    const resp = await schwabTraderFetchWithAuthRetry({ userId, appKind: app, url, timeoutMs: SCHWAB_HTTP_TIMEOUT_MS });
    if (!resp.ok) return null;
    const json = (await resp.json()) as SchwabOrderPayload;
    const status = String(json?.status ?? "").toUpperCase();
    if (!status) return null;
    const filled = status === "FILLED";
    return {
      status,
      filled,
      rejected: SCHWAB_REJECTED_ORDER_STATUSES.has(status),
      fillPrice: filled ? schwabVerticalFillCredit(json) : null,
    };
  } catch {
    return null;
  }
}

const schwabExecutionSyncedOrderIds = new Set<string>();
let lastExecutionSyncMs = 0;

/**
 * A restart drops the in-memory fill watcher. A buy that fills after that has an order
 * and no tracker row, so the position sync never sees it. PLTR 8122 sat WORKING for that reason.
 */
async function bookLateBuyFills(userId: number): Promise<void> {
  const rows = await db
    .select()
    .from(brokerPaperOrders)
    .where(and(
      eq(brokerPaperOrders.side, "BUY"),
      inArray(brokerPaperOrders.status, [
        "WORKING",
        "SUBMITTED",
        "QUEUED",
        "ACCEPTED",
        "PENDING_ACTIVATION",
      ]),
      sql`${brokerPaperOrders.createdAt} > now() - interval '2 days'`,
    ));
  for (const row of rows) {
    const orderId = String(row.id);
    if (!/^\d+$/.test(orderId)) continue;
    const polled = await fetchSchwabOrderStatus(userId, orderId);
    if (!polled) continue;
    const alertId = Number(row.sourceAlertId);
    if (polled.filled) {
      const px = polled.fillPrice ?? Number(row.limitPrice);
      if (!(px > 0)) continue;
      await db
        .update(brokerPaperOrders)
        .set({ status: "FILLED", fillPrice: px.toFixed(2) })
        .where(eq(brokerPaperOrders.id, orderId));
      await ensureOpenTrackerForFilledBuy(alertId, px);
      if (polled.fillPrice != null) {
        await applySchwabExecutionToPosition({
          orderId,
          alertId,
          side: "BUY",
          premium: polled.fillPrice,
        });
      }
      console.warn(`SCHWAB_LATE_FILL_BOOKED order=${orderId} alert=${alertId} premium=${px.toFixed(2)}`);
      continue;
    }
    if (polled.rejected) {
      await db
        .update(brokerPaperOrders)
        .set({ status: polled.status || "CANCELED" })
        .where(eq(brokerPaperOrders.id, orderId));
    }
  }
}

/** Replace limit prices with Schwab's actual spread fills so tracker dollars match the account. */
async function syncSchwabExecutionPrices(): Promise<void> {
  if (!LIVE_SCHWAB_ORDERS_ENABLED) return;
  const now = Date.now();
  if (now - lastExecutionSyncMs < 20_000) return;
  lastExecutionSyncMs = now;
  const userId = await resolveSchwabExecUserIdAsync();
  if (!userId) return;
  await bookLateBuyFills(userId);
  const positions = await db.select({ alertId: backtestPositions.alertId }).from(backtestPositions);
  const alertIds = positions.map((p) => Number(p.alertId)).filter((id) => Number.isFinite(id) && id > 0);
  if (alertIds.length === 0) return;
  const orders = await db
    .select()
    .from(brokerPaperOrders)
    .where(inArray(brokerPaperOrders.sourceAlertId, alertIds));
  const ranked = [...orders].sort((a, b) => {
    const aBuy = String(a.side ?? "").toUpperCase() === "BUY" ? 0 : 1;
    const bBuy = String(b.side ?? "").toUpperCase() === "BUY" ? 0 : 1;
    return aBuy - bBuy;
  });
  for (const row of ranked) {
    const orderId = String(row.id);
    if (!/^\d+$/.test(orderId) || schwabExecutionSyncedOrderIds.has(orderId)) continue;
    const st = String(row.status ?? "").toUpperCase();
    if (st === "REJECTED" || st === "CANCELED" || st === "CANCELLED" || st === "EXPIRED") {
      schwabExecutionSyncedOrderIds.add(orderId);
      continue;
    }
    const polled = await fetchSchwabOrderStatus(userId, orderId);
    if (!polled) continue;
    if (!polled.filled || polled.fillPrice == null) {
      if (polled.rejected) schwabExecutionSyncedOrderIds.add(orderId);
      continue;
    }
    const side = String(row.side ?? "").toUpperCase() === "SELL" ? "SELL" : "BUY";
    await applySchwabExecutionToPosition({
      orderId,
      alertId: Number(row.sourceAlertId),
      side,
      premium: polled.fillPrice,
    });
    schwabExecutionSyncedOrderIds.add(orderId);
    console.warn(
      `SCHWAB_FILL_SYNC order=${orderId} alert=${row.sourceAlertId} side=${side} premium=${polled.fillPrice.toFixed(2)}`,
    );
  }
}

function schwabSymbolKey(symbol: string | null | undefined): string {
  return String(symbol ?? "").replace(/\s+/g, "").toUpperCase();
}

type SchwabPositionRow = {
  instrument?: { symbol?: string; assetType?: string };
  longQuantity?: number;
  shortQuantity?: number;
};

/** Holdings currently at Schwab. Null means the read failed — do not treat that as a flat account. */
async function fetchSchwabAccountPositions(userId: number): Promise<SchwabPositionRow[] | null> {
  try {
    const app = resolveSchwabTraderAppKind();
    const accountHash = await resolveSchwabAccountHash(userId, app);
    const url = `${SCHWAB_API_BASE}/accounts/${encodeURIComponent(accountHash)}?fields=positions`;
    const resp = await schwabTraderFetchWithAuthRetry({
      userId,
      appKind: app,
      url,
      timeoutMs: SCHWAB_HTTP_TIMEOUT_MS,
    });
    if (!resp.ok) return null;
    const json = await resp.json() as { securitiesAccount?: { positions?: SchwabPositionRow[] } };
    const account = json?.securitiesAccount;
    if (!account) return null;
    return Array.isArray(account.positions) ? account.positions : [];
  } catch (e) {
    console.error(`SCHWAB_POSITIONS_FAIL ${(e as Error).message}`);
    return null;
  }
}

type SchwabListedOrder = SchwabOrderPayload & {
  orderId?: number | string;
  status?: string;
  price?: number;
  enteredTime?: string;
  closeTime?: string;
  orderLegCollection?: Array<{
    legId?: number;
    instruction?: string;
    positionEffect?: string;
    instrument?: { symbol?: string };
  }>;
};

async function fetchSchwabOrdersEnteredSince(
  userId: number,
  fromMs: number,
): Promise<SchwabListedOrder[] | null> {
  try {
    const app = resolveSchwabTraderAppKind();
    const accountHash = await resolveSchwabAccountHash(userId, app);
    const from = new Date(fromMs).toISOString();
    const to = new Date(Date.now() + 60_000).toISOString();
    const url =
      `${SCHWAB_API_BASE}/accounts/${encodeURIComponent(accountHash)}/orders` +
      `?fromEnteredTime=${encodeURIComponent(from)}&toEnteredTime=${encodeURIComponent(to)}`;
    const resp = await schwabTraderFetchWithAuthRetry({
      userId,
      appKind: app,
      url,
      timeoutMs: SCHWAB_HTTP_TIMEOUT_MS,
    });
    if (!resp.ok) return null;
    const json = await resp.json();
    return Array.isArray(json) ? json as SchwabListedOrder[] : [];
  } catch (e) {
    console.error(`SCHWAB_ORDERS_LIST_FAIL ${(e as Error).message}`);
    return null;
  }
}

async function submitSchwabVerticalDebitSpreadOrder(input: {
  userId: number;
  symbol: string;
  optionType: "CALL" | "PUT";
  longStrike: number;
  shortStrike: number;
  expirationDate: string;
  quantity: number;
  limitNetDebit: number;
  sourceAlertId: number;
}): Promise<SchwabOrderSubmitResult> {
  if (!BROKER_ORDER_DISPATCH_ENABLED) {
    console.warn(`SCHWAB_ORDER_SKIP alert=${input.sourceAlertId} reason=dispatch_disconnected`);
    return { ok: false, orderId: "", status: "SKIPPED", limitPrice: input.limitNetDebit, detail: "dispatch_disconnected" };
  }
  const app = resolveSchwabTraderAppKind();
  const userId = input.userId;
  const cfg = getSchwabOAuthEnv(app);
  schwabOrderTrace("ENTER submitSchwabVerticalDebitSpreadOrder", {
    alertId: input.sourceAlertId,
    userId,
    oauthApp: app,
    clientId: maskSchwabClientId(cfg.clientId),
    redirectUri: cfg.redirectUri,
    tokenSource: `${schwabTokenStatePrefix(app)}${userId}`,
    symbol: input.symbol,
  });
  const accountHash = await resolveSchwabAccountHash(userId, app, input.sourceAlertId);
  const body = buildSchwabVerticalDebitSpreadOrder(input);
  const url = `${SCHWAB_API_BASE}/accounts/${encodeURIComponent(accountHash)}/orders`;
  console.warn(
    `SCHWAB_ORDER_SUBMIT alert=${input.sourceAlertId} symbol=${input.symbol} ${input.optionType} ` +
      `${input.longStrike}/${input.shortStrike} qty=${body.orderLegCollection[0].quantity} limit=${body.price} ` +
      `oauthApp=${app} clientId=${maskSchwabClientId(cfg.clientId)} tokenSource=${schwabTokenStatePrefix(app)}${userId}`,
  );
  schwabOrderTrace("BEFORE Schwab order POST", {
    alertId: input.sourceAlertId,
    userId,
    oauthApp: app,
    clientId: maskSchwabClientId(cfg.clientId),
    redirectUri: cfg.redirectUri,
    accountHash: `${accountHash.slice(0, 8)}...`,
    requestUrl: url,
  });
  const postResp = await schwabTraderFetchWithAuthRetry({
    userId,
    appKind: app,
    url,
    init: {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  });
  const location = postResp.headers.get("location") ?? "";
  const orderIdMatch = location.match(/orders\/(\d+)/i);
  const orderId = orderIdMatch?.[1] ?? "";
  const responseText = await postResp.text().catch(() => "");
  console.warn(
    `SCHWAB_API_RESPONSE alert=${input.sourceAlertId} http=${postResp.status} orderId=${orderId || "(none)"} ` +
      `oauthApp=${app} clientId=${maskSchwabClientId(cfg.clientId)} body=${responseText.slice(0, 500)}`,
  );
  schwabOrderTrace("AFTER Schwab order POST", {
    alertId: input.sourceAlertId,
    userId,
    oauthApp: app,
    clientId: maskSchwabClientId(cfg.clientId),
    redirectUri: cfg.redirectUri,
    accountHash: `${accountHash.slice(0, 8)}...`,
    requestUrl: url,
    httpStatus: postResp.status,
    orderId: orderId || null,
    responseBody: responseText.slice(0, 500),
  });
  if (!postResp.ok) {
    console.error(
      `SCHWAB_ORDER_REJECTED alert=${input.sourceAlertId} status=${postResp.status} body=${responseText.slice(0, 500)}`,
    );
    return {
      ok: false,
      orderId,
      status: "REJECTED",
      limitPrice: body.price,
      detail: responseText.slice(0, 500),
    };
  }
  if (!orderId) {
    console.error(
      `SCHWAB_ORDER_ACCEPTED_NO_ID alert=${input.sourceAlertId} status=${postResp.status} location=${location} body=${responseText.slice(0, 200)}`,
    );
    return {
      ok: false,
      orderId: "",
      status: "SUBMITTED_NO_ID",
      limitPrice: body.price,
      detail: responseText.slice(0, 200) || location,
    };
  }
  console.warn(
    `SCHWAB_ORDER_ACCEPTED alert=${input.sourceAlertId} orderId=${orderId} status=${postResp.status} location=${location}`,
  );
  return {
    ok: true,
    orderId,
    status: postResp.status === 201 ? "WORKING" : "SUBMITTED",
    limitPrice: body.price,
    detail: responseText.slice(0, 200) || location,
  };
}

/** One close attempt per alert — prevents stop/trail monitor from spamming Schwab. */
const schwabCloseSubmittedAlertIds = new Set<number>();
const schwabCloseInFlightByAlertId = new Map<number, Promise<LiveSchwabCloseResult>>();

async function hydrateSchwabCloseSubmittedAlertIds(): Promise<void> {
  try {
    const rows = await db
      .select({
        sourceAlertId: brokerPaperOrders.sourceAlertId,
        side: brokerPaperOrders.side,
        status: brokerPaperOrders.status,
      })
      .from(brokerPaperOrders);
    for (const r of rows) {
      const id = Number(r.sourceAlertId);
      if (!Number.isFinite(id) || id <= 0) continue;
      if (String(r.side ?? "").toUpperCase() !== "SELL") continue;
      if (isLiveBrokerStatus(r.status)) schwabCloseSubmittedAlertIds.add(id);
    }
  } catch (e) {
    console.error("hydrateSchwabCloseSubmittedAlertIds failed:", e);
  }
}

function schwabVerticalCloseLegs(input: {
  symbol: string;
  optionType: "CALL" | "PUT";
  longStrike: number;
  shortStrike: number;
  expirationDate: string;
  quantity: number;
}) {
  const opt = input.optionType;
  const occLong = buildOccTicker(input.symbol, input.longStrike, input.expirationDate, opt);
  const occShort = buildOccTicker(input.symbol, input.shortStrike, input.expirationDate, opt);
  const symLong = occToSchwabOptionSymbol(occLong);
  const symShort = occToSchwabOptionSymbol(occShort);
  if (!symLong || !symShort) {
    throw new Error(`Invalid spread OCC legs ${occLong} / ${occShort}`);
  }
  const qty = Math.max(1, Math.min(SCHWAB_ORDER_CONTRACTS, Math.round(input.quantity)));
  const putSpread = input.optionType === "PUT";
  const closeLongLeg = {
    orderLegType: "OPTION",
    legId: putSpread ? 2 : 1,
    instruction: "SELL_TO_CLOSE",
    quantity: qty,
    positionEffect: "CLOSING",
    instrument: { symbol: symLong, assetType: "OPTION" },
  };
  const closeShortLeg = {
    orderLegType: "OPTION",
    legId: putSpread ? 1 : 2,
    instruction: "BUY_TO_CLOSE",
    quantity: qty,
    positionEffect: "CLOSING",
    instrument: { symbol: symShort, assetType: "OPTION" },
  };
  return {
    qty,
    orderLegCollection: putSpread ? [closeShortLeg, closeLongLeg] : [closeLongLeg, closeShortLeg],
  };
}

function buildSchwabVerticalDebitSpreadCloseOrder(input: {
  symbol: string;
  optionType: "CALL" | "PUT";
  longStrike: number;
  shortStrike: number;
  expirationDate: string;
  quantity: number;
  limitNetCredit: number;
  duration?: "DAY" | "GOOD_TILL_CANCEL";
}) {
  const { orderLegCollection } = schwabVerticalCloseLegs(input);
  return {
    orderType: "NET_CREDIT",
    session: "NORMAL",
    duration: input.duration ?? "GOOD_TILL_CANCEL",
    price: schwabOrderPrice(Math.max(0.01, input.limitNetCredit)),
    orderStrategyType: "SINGLE",
    complexOrderStrategyType: "VERTICAL",
    orderLegCollection,
  };
}

const gtcProtectiveLastAttemptMs = new Map<number, number>();
const gtcStopLastAttemptMs = new Map<number, number>();
const gtcProtectiveInFlight = new Set<number>();
/** After the user deletes a working order, do not send a replacement until this time. */
const MANUAL_CANCEL_HOLD_MS = 60_000;
const manualCancelHoldUntilMs = new Map<number, number>();
/** Order ids this process asked Schwab to cancel. A later CANCELED status on these is not a manual delete. */
const appCanceledSchwabOrderIds = new Set<string>();

function noteAppCanceledSchwabOrder(orderId: string): void {
  appCanceledSchwabOrderIds.add(String(orderId));
}

function clearAppCanceledSchwabOrder(orderId: string): void {
  appCanceledSchwabOrderIds.delete(String(orderId));
}

function armManualCancelHold(alertId: number): void {
  manualCancelHoldUntilMs.set(alertId, Date.now() + MANUAL_CANCEL_HOLD_MS);
  console.warn(
    `SCHWAB_MANUAL_CANCEL_HOLD alert=${alertId} seconds=60 — no replacement, so the working order can be closed by hand`,
  );
}

function manualCancelHoldActive(alertId: number): boolean {
  const until = manualCancelHoldUntilMs.get(alertId) ?? 0;
  if (until <= Date.now()) {
    if (until) manualCancelHoldUntilMs.delete(alertId);
    return false;
  }
  return true;
}

/** True only when a still-live sell disappears at Schwab without this process canceling it. */
function isExternalManualCancel(
  orderId: string,
  previousDbStatus: string | null | undefined,
  polledStatus: string | null | undefined,
): boolean {
  const status = String(polledStatus ?? "").toUpperCase();
  if (status !== "CANCELED" && status !== "CANCELLED") return false;
  if (appCanceledSchwabOrderIds.has(String(orderId))) return false;
  return isLiveBrokerStatus(previousDbStatus);
}

/** No open trade is exempt from the hard stop. */
const HOLD_TO_EXPIRY_ALERT_IDS = new Set<number>([]);
const HOLD_TO_EXPIRY_POSITION_IDS = new Set<number>([]);
function isHoldToExpiryTrade(alertId: number, positionId?: number | null): boolean {
  return HOLD_TO_EXPIRY_ALERT_IDS.has(Number(alertId)) || HOLD_TO_EXPIRY_POSITION_IDS.has(Number(positionId));
}
const schwabFilledCloseAlertIds = new Set<number>();

async function postSchwabJsonOrder(input: {
  userId: number;
  sourceAlertId: number;
  body: Record<string, unknown>;
  logLabel: string;
}): Promise<SchwabOrderSubmitResult> {
  const app = resolveSchwabTraderAppKind();
  const accountHash = await resolveSchwabAccountHash(input.userId, app, input.sourceAlertId);
  const url = `${SCHWAB_API_BASE}/accounts/${encodeURIComponent(accountHash)}/orders`;
  const price = Number((input.body as { price?: number; stopPrice?: number }).price
    ?? (input.body as { stopPrice?: number }).stopPrice
    ?? 0);
  console.warn(
    `SCHWAB_ORDER_POST alert=${input.sourceAlertId} label=${input.logLabel} type=${String(input.body.orderType ?? "")} duration=${String(input.body.duration ?? "")}`,
  );
  const postResp = await schwabTraderFetchWithAuthRetry({
    userId: input.userId,
    appKind: app,
    url,
    init: {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input.body),
    },
  });
  const location = postResp.headers.get("location") ?? "";
  const orderIdMatch = location.match(/orders\/(\d+)/i);
  const orderId = orderIdMatch?.[1] ?? "";
  const responseText = await postResp.text().catch(() => "");
  console.warn(
    `SCHWAB_ORDER_POST_RESPONSE alert=${input.sourceAlertId} label=${input.logLabel} http=${postResp.status} orderId=${orderId || "(none)"} body=${responseText.slice(0, 500)}`,
  );
  if (!postResp.ok) {
    return { ok: false, orderId, status: "REJECTED", limitPrice: price, detail: responseText.slice(0, 500) };
  }
  if (!orderId) {
    return { ok: false, orderId: "", status: "SUBMITTED_NO_ID", limitPrice: price, detail: responseText.slice(0, 200) || location };
  }
  return {
    ok: true,
    orderId,
    status: postResp.status === 201 ? "WORKING" : "SUBMITTED",
    limitPrice: price,
    detail: responseText.slice(0, 200) || location,
  };
}

/** Cancel one working Schwab order. Used only so a hard stop can replace a profit limit that cannot fill. */
async function cancelSchwabOrder(userId: number, orderId: string, sourceAlertId: number): Promise<boolean> {
  if (!orderId || !/^\d+$/.test(orderId)) return false;
  noteAppCanceledSchwabOrder(orderId);
  try {
    const app = resolveSchwabTraderAppKind();
    const accountHash = await resolveSchwabAccountHash(userId, app, sourceAlertId);
    const url = `${SCHWAB_API_BASE}/accounts/${encodeURIComponent(accountHash)}/orders/${encodeURIComponent(orderId)}`;
    const resp = await schwabTraderFetchWithAuthRetry({
      userId,
      appKind: app,
      url,
      init: { method: "DELETE" },
    });
    const body = await resp.text().catch(() => "");
    if (resp.ok || resp.status === 404) {
      console.warn(
        `SCHWAB_ORDER_CANCELED alert=${sourceAlertId} orderId=${orderId} http=${resp.status} — cleared so the protective exit can go out`,
      );
      return true;
    }
    clearAppCanceledSchwabOrder(orderId);
    console.error(
      `SCHWAB_ORDER_CANCEL_FAIL alert=${sourceAlertId} orderId=${orderId} http=${resp.status} body=${body.slice(0, 300)}`,
    );
    return false;
  } catch (e) {
    clearAppCanceledSchwabOrder(orderId);
    console.error(
      `SCHWAB_ORDER_CANCEL_FAIL alert=${sourceAlertId} orderId=${orderId} ${(e as Error).message}`,
    );
    return false;
  }
}

async function recordLiveSellOrder(input: {
  orderId: string;
  userId: number;
  symbol: string;
  quantity: number;
  orderType: PaperOrder["orderType"];
  limitPrice: number;
  status: string;
  sourceAlertId: number;
}): Promise<void> {
  await recordPaperOrder({
    id: input.orderId,
    userId: input.userId,
    symbol: input.symbol,
    side: "SELL",
    quantity: input.quantity,
    orderType: input.orderType,
    limitPrice: input.limitPrice,
    status: input.status,
    fillPrice: input.limitPrice,
    createdAt: new Date().toISOString(),
    sourceAlertId: input.sourceAlertId,
  });
}

/**
 * Working sells for open spreads.
 * A resting floor sell fills the moment the bid touches +20%, so the trade is gone
 * before the +25% trail can arm. Do not park that order.
 * The monitor banks +20% only after a retrace from below +25%, and after +25%
 * the trail sells a 5-point giveback and will not sell under +20%.
 * A floor order that is already working is canceled so price can trade through it.
 * Once the peak has reached the trail arm, any leftover profit sell is canceled too.
 */
/** Rest the -50% sell at Schwab as soon as the buy fills. The monitor replaces it with a bid take if price gaps through. */
async function ensureWorkingHardStop(input: {
  userId: number;
  sourceAlertId: number;
  symbol: string;
  optionType: "CALL" | "PUT";
  longStrike: number;
  shortStrike: number;
  expirationDate: string;
  quantity: number;
  entryDebit: number;
  peakPnlPct?: number;
}): Promise<void> {
  const alertId = Number(input.sourceAlertId);
  if (!Number.isFinite(alertId) || alertId <= 0) return;
  if (manualCancelHoldActive(alertId)) return;
  if (isHoldToExpiryTrade(alertId)) return;
  const credit = stopLossCredit(String(input.entryDebit));
  if (credit == null) return;
  const peak = Number(input.peakPnlPct ?? 0);
  const stopPct = resolvePositionExitConfig().stopLossPct;
  if (Number.isFinite(peak) && peak <= stopPct) return;
  const nowMs = Date.now();
  if (nowMs - (gtcStopLastAttemptMs.get(alertId) ?? 0) < 15_000) return;
  gtcStopLastAttemptMs.set(alertId, nowMs);
  try {
    const rows = await db
      .select()
      .from(brokerPaperOrders)
      .where(eq(brokerPaperOrders.sourceAlertId, alertId));
    const buyFilled = rows.some(
      (r) =>
        String(r.side ?? "").toUpperCase() === "BUY" &&
        String(r.status ?? "").toUpperCase() === "FILLED",
    );
    if (!buyFilled) return;
    const liveSell = rows.some(
      (r) =>
        String(r.side ?? "").toUpperCase() === "SELL" &&
        isLiveBrokerStatus(r.status),
    );
    if (liveSell) return;
    const placed = await submitSchwabVerticalDebitSpreadCloseOrder({
      userId: input.userId,
      symbol: input.symbol,
      optionType: input.optionType,
      longStrike: input.longStrike,
      shortStrike: input.shortStrike,
      expirationDate: input.expirationDate,
      quantity: input.quantity,
      limitNetCredit: credit,
      sourceAlertId: alertId,
      exitReason: "STOP_LOSS",
      duration: "GOOD_TILL_CANCEL",
    });
    if (placed.orderId) {
      await recordPaperOrder({
        id: placed.orderId,
        userId: input.userId,
        symbol: input.symbol,
        side: "SELL",
        quantity: input.quantity,
        orderType: "GTC_STOP",
        limitPrice: placed.limitPrice,
        status: placed.ok ? placed.status : "REJECTED",
        fillPrice: placed.limitPrice,
        createdAt: new Date().toISOString(),
        sourceAlertId: alertId,
      });
    }
    if (!placed.ok) {
      console.error(
        `SCHWAB_GTC_STOP_FAIL alert=${alertId} symbol=${input.symbol} credit=${credit} status=${placed.status}`,
      );
      return;
    }
    console.warn(
      `SCHWAB_GTC_STOP_WORKING alert=${alertId} symbol=${input.symbol} orderId=${placed.orderId} credit=${credit}`,
    );
  } catch (e) {
    console.error(`SCHWAB_GTC_STOP_FAIL alert=${alertId} ${(e as Error).message}`);
  }
}

async function ensureSchwabGtcProtectives(input: {
  userId: number;
  sourceAlertId: number;
  symbol: string;
  optionType: "CALL" | "PUT";
  longStrike: number;
  shortStrike: number;
  expirationDate: string;
  quantity: number;
  entryDebit: number;
  peakPnlPct?: number;
}): Promise<void> {
  if (!BROKER_ORDER_DISPATCH_ENABLED || !LIVE_SCHWAB_ORDERS_ENABLED) return;
  const alertId = Number(input.sourceAlertId);
  if (!Number.isFinite(alertId) || alertId <= 0) return;
  const entry = Number(input.entryDebit);
  if (!Number.isFinite(entry) || entry <= 0) return;
  if (manualCancelHoldActive(alertId)) return;
  if (gtcProtectiveInFlight.has(alertId)) return;

  const cfgEarly = resolvePositionExitConfig();
  const peakNow = Number(input.peakPnlPct ?? 0);
  // No profit order until the spread has actually printed +20%. Parking one at entry
  // is not the rule, and canceling it at +25% left the trail with nothing working.
  // The -50% stop is separate and has to be working at Schwab the whole time.
  if (peakNow + 1e-9 < cfgEarly.spreadPreTrailTakeProfitPct) {
    await ensureWorkingHardStop(input);
    return;
  }

  const now = Date.now();
  const last = gtcProtectiveLastAttemptMs.get(alertId) ?? 0;
  if (now - last < 15_000) return;
  gtcProtectiveLastAttemptMs.set(alertId, now);
  gtcProtectiveInFlight.add(alertId);
  try {
    const rows = await db
      .select()
      .from(brokerPaperOrders)
      .where(eq(brokerPaperOrders.sourceAlertId, alertId));
    const sellRows = rows.filter((r) => String(r.side ?? "").toUpperCase() === "SELL");
    const buyFilled = rows.some(
      (r) =>
        String(r.side ?? "").toUpperCase() === "BUY" &&
        String(r.status ?? "").toUpperCase() === "FILLED",
    );
    if (!buyFilled) return;
    if (isHoldToExpiryTrade(alertId)) {
      for (const sell of sellRows) {
        if (!/^\d+$/.test(String(sell.id))) continue;
        const dbStatus = String(sell.status ?? "").toUpperCase();
        if (dbStatus === "FILLED") {
          schwabFilledCloseAlertIds.add(alertId);
          return;
        }
        const polled = await fetchSchwabOrderStatus(input.userId, String(sell.id));
        if (polled?.filled) {
          await db
            .update(brokerPaperOrders)
            .set({ status: "FILLED" })
            .where(eq(brokerPaperOrders.id, String(sell.id)));
          schwabFilledCloseAlertIds.add(alertId);
          return;
        }
        if (dbStatus === "WORKING" || (polled && !polled.rejected && isLiveBrokerStatus(polled.status))) {
          return;
        }
      }
      console.warn(
        `SCHWAB_GTC_HOLD_SKIP alert=${alertId} symbol=${input.symbol} — profit order is left alone, no new order will be sent`,
      );
      return;
    }
    const cfg = cfgEarly;
    const peak = peakNow;
    const floorPct = cfg.spreadPreTrailTakeProfitPct;
    const trailArmed = peak + 1e-9 >= cfg.spreadTrailActivatePct;
    // At +25% the working sell is the trail: 5 points under the peak, never under +20%.
    const exitPct = trailArmed ? Math.max(floorPct, peak - cfg.trailDrawdownPct) : floorPct;
    const targetCredit = schwabOrderPrice(Math.max(0.01, entry * (1 + exitPct / 100)));
    const profitOrderType = trailArmed ? "GTC_TRAIL" : "GTC_PROFIT";
    for (const sell of sellRows) {
      if (!/^\d+$/.test(String(sell.id))) continue;
      if (String(sell.status ?? "").toUpperCase() === "FILLED") {
        schwabFilledCloseAlertIds.add(alertId);
        return;
      }
      const polled = await fetchSchwabOrderStatus(input.userId, String(sell.id));
      if (polled?.filled) {
        await db
          .update(brokerPaperOrders)
          .set({ status: "FILLED" })
          .where(eq(brokerPaperOrders.id, String(sell.id)));
        schwabFilledCloseAlertIds.add(alertId);
        return;
      }
      if (!polled) continue;
      if (polled.rejected) {
        const prevStatus = String(sell.status ?? "");
        const externalCancel = isExternalManualCancel(String(sell.id), prevStatus, polled.status);
        if (prevStatus.toUpperCase() !== "REJECTED" && prevStatus.toUpperCase() !== "CANCELED") {
          await db
            .update(brokerPaperOrders)
            .set({ status: "CANCELED" })
            .where(eq(brokerPaperOrders.id, String(sell.id)));
        }
        if (externalCancel) {
          armManualCancelHold(alertId);
          return;
        }
        continue;
      }
      const limit = Number(sell.limitPrice);
      const orderType = String(sell.orderType ?? "").toUpperCase();
      const profitOrder =
        orderType === "GTC_PROFIT" ||
        orderType === "GTC_TRAIL" ||
        (Number.isFinite(limit) && limit + 0.01 >= entry);
      // A sell parked at the entry price is a breakeven order. It is not a rule.
      // Cancel it so the +30% profit order can go back out.
      const flatExit =
        Number.isFinite(limit) && limit <= entry + 0.05 && limit + 0.05 < targetCredit;
      if (flatExit) {
        const canceled = await cancelSchwabOrder(input.userId, String(sell.id), alertId);
        if (!canceled) {
          console.error(
            `SCHWAB_FLAT_EXIT_STUCK alert=${alertId} orderId=${sell.id} limit=${String(sell.limitPrice)} entry=${entry}`,
          );
          return;
        }
        await db
          .update(brokerPaperOrders)
          .set({ status: "CANCELED" })
          .where(eq(brokerPaperOrders.id, String(sell.id)));
        console.warn(
          `SCHWAB_FLAT_EXIT_CANCELED alert=${alertId} symbol=${input.symbol} orderId=${sell.id} limit=${String(sell.limitPrice)} — breakeven order removed, trade stays open for the trail`,
        );
        continue;
      }
      if (profitOrder && Number.isFinite(limit) && limit + 0.01 < targetCredit) {
        const canceled = await cancelSchwabOrder(input.userId, String(sell.id), alertId);
        if (!canceled) {
          console.error(
            `SCHWAB_PROFIT_CAP_STUCK alert=${alertId} orderId=${sell.id} limit=${String(sell.limitPrice)} target=${targetCredit}`,
          );
          return;
        }
        await db
          .update(brokerPaperOrders)
          .set({ status: "CANCELED" })
          .where(eq(brokerPaperOrders.id, String(sell.id)));
        console.warn(
          `SCHWAB_PROFIT_CAP_CANCELED alert=${alertId} symbol=${input.symbol} orderId=${sell.id} limit=${String(sell.limitPrice)} target=${targetCredit}`,
        );
        continue;
      }
      await db
        .update(brokerPaperOrders)
        .set({ status: polled.status || "WORKING" })
        .where(eq(brokerPaperOrders.id, String(sell.id)));
      console.warn(
        `SCHWAB_GTC_KEEP alert=${alertId} symbol=${input.symbol} orderId=${sell.id} limit=${String(sell.limitPrice)} status=${polled.status}`,
      );
      return;
    }

    const placed = await submitSchwabVerticalDebitSpreadCloseOrder({
      userId: input.userId,
      symbol: input.symbol,
      optionType: input.optionType,
      longStrike: input.longStrike,
      shortStrike: input.shortStrike,
      expirationDate: input.expirationDate,
      quantity: input.quantity,
      limitNetCredit: targetCredit,
      sourceAlertId: alertId,
      exitReason: "PROFIT_TARGET",
      duration: "GOOD_TILL_CANCEL",
    });
    if (placed.orderId) {
      await recordPaperOrder({
        id: placed.orderId,
        userId: input.userId,
        symbol: input.symbol,
        side: "SELL",
        quantity: input.quantity,
        orderType: profitOrderType,
        limitPrice: placed.limitPrice,
        status: placed.ok ? placed.status : "REJECTED",
        fillPrice: placed.limitPrice,
        createdAt: new Date().toISOString(),
        sourceAlertId: alertId,
      });
    }
    if (!placed.ok) {
      console.error(
        `SCHWAB_GTC_PROFIT_FAIL alert=${alertId} symbol=${input.symbol} floor=${targetCredit} status=${placed.status}`,
      );
      return;
    }
    console.warn(
      `SCHWAB_GTC_PROFIT_WORKING alert=${alertId} symbol=${input.symbol} orderId=${placed.orderId} limit=${targetCredit} exitPct=${exitPct.toFixed(2)} peak=${peak.toFixed(2)}`,
    );
  } catch (e) {
    console.error(`SCHWAB_GTC_PROTECT_FAIL alert=${alertId} ${(e as Error).message}`);
  } finally {
    gtcProtectiveInFlight.delete(alertId);
  }
}

async function submitSchwabVerticalDebitSpreadCloseOrder(input: {
  userId: number;
  symbol: string;
  optionType: "CALL" | "PUT";
  longStrike: number;
  shortStrike: number;
  expirationDate: string;
  quantity: number;
  limitNetCredit: number;
  sourceAlertId: number;
  exitReason: string;
  duration?: "DAY" | "GOOD_TILL_CANCEL";
}): Promise<SchwabOrderSubmitResult> {
  if (!BROKER_ORDER_DISPATCH_ENABLED) {
    console.warn(`SCHWAB_CLOSE_SKIP alert=${input.sourceAlertId} reason=dispatch_disconnected`);
    return { ok: false, orderId: "", status: "SKIPPED", limitPrice: input.limitNetCredit, detail: "dispatch_disconnected" };
  }
  const app = resolveSchwabTraderAppKind();
  const userId = input.userId;
  const cfg = getSchwabOAuthEnv(app);
  const accountHash = await resolveSchwabAccountHash(userId, app, input.sourceAlertId);
  const protectiveExit =
    input.exitReason === "STOP_LOSS" ||
    input.exitReason === "EXPIRED" ||
    input.exitReason === "BREAKEVEN";
  const body = buildSchwabVerticalDebitSpreadCloseOrder({
    ...input,
    duration: input.duration ?? (protectiveExit ? "GOOD_TILL_CANCEL" : "DAY"),
  });
  const url = `${SCHWAB_API_BASE}/accounts/${encodeURIComponent(accountHash)}/orders`;
  console.warn(
    `SCHWAB_CLOSE_SUBMIT alert=${input.sourceAlertId} reason=${input.exitReason} symbol=${input.symbol} ${input.optionType} ` +
      `${input.longStrike}/${input.shortStrike} qty=${body.orderLegCollection[0].quantity} limit=${body.price}`,
  );
  const postResp = await schwabTraderFetchWithAuthRetry({
    userId,
    appKind: app,
    url,
    init: {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  });
  const location = postResp.headers.get("location") ?? "";
  const orderIdMatch = location.match(/orders\/(\d+)/i);
  const orderId = orderIdMatch?.[1] ?? "";
  const responseText = await postResp.text().catch(() => "");
  console.warn(
    `SCHWAB_CLOSE_API_RESPONSE alert=${input.sourceAlertId} http=${postResp.status} orderId=${orderId || "(none)"} ` +
      `body=${responseText.slice(0, 500)}`,
  );
  if (!postResp.ok) {
    console.error(
      `SCHWAB_CLOSE_REJECTED alert=${input.sourceAlertId} status=${postResp.status} body=${responseText.slice(0, 500)}`,
    );
    return {
      ok: false,
      orderId,
      status: "REJECTED",
      limitPrice: body.price,
      detail: responseText.slice(0, 500),
    };
  }
  if (!orderId) {
    console.error(
      `SCHWAB_CLOSE_ACCEPTED_NO_ID alert=${input.sourceAlertId} status=${postResp.status} location=${location}`,
    );
    return {
      ok: false,
      orderId: "",
      status: "SUBMITTED_NO_ID",
      limitPrice: body.price,
      detail: responseText.slice(0, 200) || location,
    };
  }
  console.warn(
    `SCHWAB_CLOSE_ACCEPTED alert=${input.sourceAlertId} orderId=${orderId} status=${postResp.status} reason=${input.exitReason}`,
  );
  return {
    ok: true,
    orderId,
    status: postResp.status === 201 ? "WORKING" : "SUBMITTED",
    limitPrice: body.price,
    detail: responseText.slice(0, 200) || location,
  };
}

async function submitLiveSchwabCloseFromPosition(input: {
  sourceAlertId: number;
  positionId: number;
  symbol: string;
  optionType: "CALL" | "PUT";
  longStrike: number;
  shortStrike: number;
  expirationDate: string;
  limitNetCredit: number;
  exitReason: string;
  quantity?: number;
}): Promise<LiveSchwabCloseResult> {
  if (!BROKER_ORDER_DISPATCH_ENABLED || !LIVE_SCHWAB_ORDERS_ENABLED) {
    return { ok: false, kind: "skipped" };
  }
  const alertId = Number(input.sourceAlertId);
  if (!Number.isFinite(alertId) || alertId <= 0) return { ok: false, kind: "failed" };

  const existing = schwabCloseInFlightByAlertId.get(alertId);
  if (existing) return existing.catch(() => ({ ok: false, kind: "failed" as const }));

  const job = (async (): Promise<LiveSchwabCloseResult> => {
    if (
      isHoldToExpiryTrade(alertId, input.positionId) &&
      (input.exitReason === "STOP_LOSS" || input.exitReason === "BREAKEVEN" || input.exitReason === "EXPIRED")
    ) {
      console.warn(
        `SCHWAB_CLOSE_SKIP alert=${alertId} position=${input.positionId} reason=hold_to_expiry exit=${input.exitReason} — profit order stays working`,
      );
      return { ok: false, kind: "skipped" };
    }
    if (manualCancelHoldActive(alertId)) {
      console.warn(
        `SCHWAB_CLOSE_SKIP alert=${alertId} position=${input.positionId} reason=manual_cancel_hold`,
      );
      return { ok: false, kind: "skipped" };
    }
    if (
      !Number.isFinite(input.longStrike) ||
      !Number.isFinite(input.shortStrike) ||
      input.shortStrike <= 0 ||
      !input.expirationDate
    ) {
      console.warn(
        `SCHWAB_CLOSE_SKIP alert=${alertId} position=${input.positionId} reason=missing_spread_legs`,
      );
      return { ok: false, kind: "missing_legs" };
    }

    const brokerRows = await db
      .select()
      .from(brokerPaperOrders)
      .where(eq(brokerPaperOrders.sourceAlertId, alertId))
      .orderBy(asc(brokerPaperOrders.createdAt));
    const buys = brokerRows.filter((r) => String(r.side ?? "").toUpperCase() === "BUY");
    const sells = brokerRows.filter((r) => String(r.side ?? "").toUpperCase() === "SELL");
    const openRow = buys[0] ?? brokerRows[0];
    const hasFilledBuy = buys.some((r) => String(r.status ?? "").toUpperCase() === "FILLED")
      || brokerRows.some((r) => String(r.status ?? "").toUpperCase() === "FILLED" && String(r.side ?? "").toUpperCase() !== "SELL");

    const userId = await resolveSchwabExecUserIdAsync();
    if (!userId) {
      console.error(`SCHWAB_CLOSE_SKIP alert=${alertId} reason=no_schwab_user`);
      return { ok: false, kind: "no_user" };
    }

    const liveSells = sells.filter((s) => isLiveBrokerStatus(s.status));
    for (const sell of liveSells) {
      if (!/^\d+$/.test(String(sell.id))) continue;
      const polled = await fetchSchwabOrderStatus(userId, String(sell.id));
      if (!polled) continue;
      const prevStatus = String(sell.status ?? "");
      await db
        .update(brokerPaperOrders)
        .set({ status: polled.rejected ? "REJECTED" : polled.filled ? "FILLED" : polled.status })
        .where(eq(brokerPaperOrders.id, String(sell.id)));
      console.warn(
        `SCHWAB_CLOSE_POLL alert=${alertId} orderId=${sell.id} type=${String(sell.orderType ?? "")} status=${polled.status}`,
      );
      if (isExternalManualCancel(String(sell.id), prevStatus, polled.status)) {
        armManualCancelHold(alertId);
        console.warn(
          `SCHWAB_CLOSE_SKIP alert=${alertId} orderId=${sell.id} reason=manual_cancel_hold`,
        );
        return { ok: false, kind: "skipped" };
      }
      if (polled.filled) {
        schwabCloseSubmittedAlertIds.add(alertId);
        const limitFallback = Number(sell.limitPrice);
        const fillPrice = polled.fillPrice
          ?? (Number.isFinite(limitFallback) && limitFallback > 0 ? schwabOrderPrice(limitFallback) : undefined);
        if (fillPrice != null) {
          await db
            .update(brokerPaperOrders)
            .set({ fillPrice: fillPrice.toFixed(2) })
            .where(eq(brokerPaperOrders.id, String(sell.id)));
        }
        return { ok: true, kind: "already_filled", fillPrice };
      }
    }
    const sellsNow = await db
      .select()
      .from(brokerPaperOrders)
      .where(eq(brokerPaperOrders.sourceAlertId, alertId))
      .orderBy(asc(brokerPaperOrders.createdAt));
    const sellRows = sellsNow.filter((r) => String(r.side ?? "").toUpperCase() === "SELL");
    const filledSell = [...sellRows].reverse().find((s) => String(s.status ?? "").toUpperCase() === "FILLED");
    if (filledSell) {
      schwabCloseSubmittedAlertIds.add(alertId);
      let fillPrice = Number(filledSell.limitPrice);
      if (/^\d+$/.test(String(filledSell.id))) {
        const polledFill = await fetchSchwabOrderStatus(userId, String(filledSell.id));
        if (polledFill?.fillPrice != null) fillPrice = polledFill.fillPrice;
      }
      return {
        ok: true,
        kind: "already_filled",
        fillPrice: Number.isFinite(fillPrice) && fillPrice > 0 ? schwabOrderPrice(fillPrice) : undefined,
      };
    }
    const workingSells = sellRows.filter((s) => {
      const st = String(s.status ?? "").toUpperCase();
      return st !== "FILLED" && isLiveBrokerStatus(st);
    });
    if (workingSells.length > 0) {
      const protectiveExit =
        input.exitReason === "STOP_LOSS" ||
        input.exitReason === "EXPIRED" ||
        input.exitReason === "BREAKEVEN";
      const neededCredit = schwabOrderPrice(Math.max(0.01, input.limitNetCredit));
      // A profit GTC sits far above a stop. Leaving it "working" means the −50% exit never reaches Schwab.
      const trailReplacesCap =
        input.exitReason === "PROFIT_TARGET" &&
        !isHoldToExpiryTrade(alertId, input.positionId);
      const blocking = protectiveExit
        ? workingSells.filter((s) => {
            const limit = Number(s.limitPrice);
            return !Number.isFinite(limit) || limit > neededCredit + 0.01;
          })
        : trailReplacesCap
          ? workingSells.filter((s) => {
              const limit = Number(s.limitPrice);
              return !Number.isFinite(limit) || limit > neededCredit + 0.05;
            })
          : [];
      if (blocking.length === 0) {
        schwabCloseSubmittedAlertIds.add(alertId);
        console.warn(
          `SCHWAB_CLOSE_KEEP_WORKING alert=${alertId} orders=${workingSells.length} reason=${input.exitReason} neededCredit=${neededCredit}`,
        );
        return { ok: true, kind: "already_working" };
      }
      for (const sell of blocking) {
        const canceled = await cancelSchwabOrder(userId, String(sell.id), alertId);
        if (!canceled) {
          console.error(
            `SCHWAB_STOP_BLOCKED alert=${alertId} orderId=${sell.id} limit=${String(sell.limitPrice)} neededCredit=${neededCredit} — profit order is still working, stop was not sent`,
          );
          return { ok: false, kind: "failed" };
        }
        const afterCancel = await fetchSchwabOrderStatus(userId, String(sell.id));
        if (afterCancel?.filled) {
          schwabCloseSubmittedAlertIds.add(alertId);
          const limitFallback = Number(sell.limitPrice);
          return {
            ok: true,
            kind: "already_filled",
            fillPrice: afterCancel.fillPrice
              ?? (Number.isFinite(limitFallback) && limitFallback > 0 ? schwabOrderPrice(limitFallback) : undefined),
          };
        }
        if (
          afterCancel &&
          !afterCancel.rejected &&
          isLiveBrokerStatus(afterCancel.status)
        ) {
          console.error(
            `SCHWAB_STOP_BLOCKED alert=${alertId} orderId=${sell.id} status=${afterCancel.status} — cancel did not clear the working order`,
          );
          return { ok: false, kind: "failed" };
        }
        await db
          .update(brokerPaperOrders)
          .set({ status: "CANCELED" })
          .where(eq(brokerPaperOrders.id, String(sell.id)));
        console.warn(
          `SCHWAB_STOP_REPLACES_PROFIT alert=${alertId} canceledOrder=${sell.id} oldLimit=${String(sell.limitPrice)} stopCredit=${neededCredit}`,
        );
      }
    }

    if (!openRow || !/^\d+$/.test(String(openRow.id))) {
      console.warn(
        `SCHWAB_CLOSE_SKIP alert=${alertId} position=${input.positionId} reason=no_schwab_open_order`,
      );
      return { ok: false, kind: "no_open" };
    }
    const openSt = String(openRow.status ?? "").toUpperCase();
    if (isUnfilledBrokerStatus(openSt) && !hasFilledBuy) {
      console.warn(
        `SCHWAB_CLOSE_SKIP alert=${alertId} position=${input.positionId} reason=open_order_rejected`,
      );
      return { ok: false, kind: "open_rejected" };
    }
    if (!isLiveBrokerStatus(openSt) && !hasFilledBuy) {
      console.warn(
        `SCHWAB_CLOSE_SKIP alert=${alertId} position=${input.positionId} reason=open_not_live status=${openSt}`,
      );
      return { ok: false, kind: "open_rejected" };
    }

    const qty = Math.max(
      1,
      Math.min(
        SCHWAB_ORDER_CONTRACTS,
        Number(input.quantity ?? openRow.quantity ?? SCHWAB_ORDER_CONTRACTS) || 1,
      ),
    );

    try {
      const result = await submitSchwabVerticalDebitSpreadCloseOrder({
        userId,
        symbol: input.symbol,
        optionType: input.optionType,
        longStrike: input.longStrike,
        shortStrike: input.shortStrike,
        expirationDate: input.expirationDate,
        quantity: qty,
        limitNetCredit: input.limitNetCredit,
        sourceAlertId: alertId,
        exitReason: input.exitReason,
      });
      if (result.orderId) {
        await recordPaperOrder({
          id: result.orderId,
          userId,
          symbol: input.symbol,
          side: "SELL",
          quantity: qty,
          orderType: "LIMIT",
          limitPrice: result.limitPrice,
          status: result.ok ? result.status : "REJECTED",
          fillPrice: result.limitPrice,
          createdAt: new Date().toISOString(),
          sourceAlertId: alertId,
        });
      }
      if (!result.ok) {
        schwabCloseSubmittedAlertIds.delete(alertId);
        console.error(
          `SCHWAB_CLOSE_RETRY_ARMED alert=${alertId} position=${input.positionId} status=${result.status}`,
        );
        return { ok: false, kind: "failed" };
      }
      schwabCloseSubmittedAlertIds.add(alertId);
      const polled = await fetchSchwabOrderStatus(userId, result.orderId);
      if (polled) {
        await db
          .update(brokerPaperOrders)
          .set({ status: polled.rejected ? "REJECTED" : polled.filled ? "FILLED" : polled.status })
          .where(eq(brokerPaperOrders.id, result.orderId));
        console.warn(
          `SCHWAB_CLOSE_POLL alert=${alertId} orderId=${result.orderId} status=${polled.status}`,
        );
        if (polled.filled) {
          const limitFallback = Number(result.limitPrice);
          return {
            ok: true,
            kind: "already_filled",
            fillPrice: polled.fillPrice
              ?? (Number.isFinite(limitFallback) && limitFallback > 0 ? schwabOrderPrice(limitFallback) : undefined),
          };
        }
        if (polled.rejected) {
          schwabCloseSubmittedAlertIds.delete(alertId);
          return { ok: false, kind: "failed" };
        }
      }
      return { ok: true, kind: "posted" };
    } catch (e) {
      schwabCloseSubmittedAlertIds.delete(alertId);
      console.error(`SCHWAB_CLOSE_FAIL alert=${alertId} position=${input.positionId} ${(e as Error).message}`);
      return { ok: false, kind: "failed" };
    }
  })();

  schwabCloseInFlightByAlertId.set(alertId, job);
  try {
    return await job;
  } finally {
    if (schwabCloseInFlightByAlertId.get(alertId) === job) schwabCloseInFlightByAlertId.delete(alertId);
  }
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

let runtimeStateTableReady: Promise<void> | null = null;
/** Memoized: this was issuing a DDL round-trip on every market-data call. */
async function ensureRuntimeStateTable(): Promise<void> {
  if (runtimeStateTableReady) return runtimeStateTableReady;
  const pending = (async () => {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS app_runtime_state (
        key text PRIMARY KEY,
        value text NOT NULL,
        updated_at timestamp NOT NULL DEFAULT now()
      )
    `);
  })();
  runtimeStateTableReady = pending;
  try {
    await pending;
  } catch (e) {
    runtimeStateTableReady = null;
    throw e;
  }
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

/** Hide a live alert + OPEN tracker row when Schwab never fills (rejected / submit fail). */
async function dropUnfilledLiveTracker(alertId: number, reason: string): Promise<void> {
  if (!LIVE_SCHWAB_ORDERS_ENABLED) return;
  const id = Number(alertId);
  if (!Number.isFinite(id) || id <= 0) return;
  try {
    const brokerRows = await db
      .select({ status: brokerPaperOrders.status, side: brokerPaperOrders.side })
      .from(brokerPaperOrders)
      .where(eq(brokerPaperOrders.sourceAlertId, id));
    if (brokerRows.some((r) => isLiveBrokerStatus(r.status))) {
      console.warn(
        `TRACKER_DROP_SKIP_LIVE_ORDER alert=${id} reason=${reason} — filled/working Schwab orders stay on tracker for stop/trail`,
      );
      return;
    }
    const voided = {
      status: "CLOSED" as const,
      exitReason: "VOID" as const,
      exitTime: new Date(),
      exitPrice: null,
      pnlPct: "0",
    };
    const closed = await db
      .update(backtestPositions)
      .set(voided)
      .where(and(eq(backtestPositions.alertId, id), eq(backtestPositions.status, "OPEN")))
      .returning({ id: backtestPositions.id });
    const phantom = await db
      .update(backtestPositions)
      .set(voided)
      .where(and(
        eq(backtestPositions.alertId, id),
        eq(backtestPositions.status, "CLOSED"),
        sql`upper(coalesce(${backtestPositions.exitReason}, '')) <> 'VOID'`,
      ))
      .returning({ id: backtestPositions.id });
    await db.update(optionTrades).set({ archived: true }).where(eq(optionTrades.id, id));
    console.warn(
      `TRACKER_DROP_UNFILLED alert=${id} reason=${reason} voided=${closed.length + phantom.length}`,
    );
  } catch (e) {
    console.error(`TRACKER_DROP_UNFILLED_FAIL alert=${id} ${(e as Error).message}`);
  }
}

/** True unless this alert has a FILLED buy. A working or rejected order is not a position. */
async function liveBrokerDidNotFill(alertId: number): Promise<boolean> {
  if (!LIVE_SCHWAB_ORDERS_ENABLED) return false;
  return !(await buyFillIsBooked(alertId));
}

/**
 * A buy that fills after the alert path returned still needs a tracker row.
 * A closed row with no filled sell was a fake win and comes back OPEN at the fill.
 */
async function ensureOpenTrackerForFilledBuy(alertId: number, fillPrice: number): Promise<void> {
  const id = Number(alertId);
  const px = schwabOrderPrice(fillPrice);
  if (!Number.isFinite(id) || id <= 0 || !(px > 0)) return;
  const existing = await db
    .select()
    .from(backtestPositions)
    .where(eq(backtestPositions.alertId, id))
    .limit(1);
  if (existing.length > 0) {
    const pos = existing[0];
    if (String(pos.status ?? "").toUpperCase() !== "CLOSED") return;
    const sells = await db
      .select({ id: brokerPaperOrders.id })
      .from(brokerPaperOrders)
      .where(and(
        eq(brokerPaperOrders.sourceAlertId, id),
        eq(brokerPaperOrders.side, "SELL"),
        eq(brokerPaperOrders.status, "FILLED"),
      ))
      .limit(1);
    if (sells.length > 0) return;
    await db
      .update(backtestPositions)
      .set({
        status: "OPEN",
        exitReason: null,
        exitPrice: null,
        exitTime: null,
        entryPrice: px.toFixed(2),
        currentPrice: px.toFixed(2),
        pnlPct: "0.00",
      })
      .where(eq(backtestPositions.id, pos.id));
    await db.update(optionTrades).set({ archived: false }).where(eq(optionTrades.id, id));
    console.warn(`TRACKER_REOPEN_ON_FILL alert=${id} position=${pos.id} fill=${px.toFixed(2)}`);
    return;
  }
  const [trade] = await db.select().from(optionTrades).where(eq(optionTrades.id, id)).limit(1);
  if (!trade) return;
  const stock = parseFloat(String(trade.stockPrice ?? ""));
  if (!Number.isFinite(stock) || stock <= 0) return;
  const shortK = parseFloat(String(trade.shortStrikePrice ?? ""));
  const spread = Number.isFinite(shortK) && shortK > 0;
  await storage.insertBacktestPosition({
    alertId: id,
    symbol: trade.symbol,
    direction: "LONG",
    strategy: spread ? "DEBIT_SPREAD" : String(trade.strategy || "SINGLE"),
    strikePrice: String(trade.strikePrice),
    shortStrikePrice: spread ? shortK.toFixed(2) : null,
    optionIV: String(trade.impliedVolatility),
    expirationDate: trade.expirationDate,
    optionType: trade.optionType,
    stockEntryPrice: String(stock),
    entryPrice: px.toFixed(2),
    currentPrice: px.toFixed(2),
    exitPrice: null,
    exitTime: null,
    exitReason: null,
    pnlPct: "0.00",
    status: "OPEN",
    tradeDate: todayET(),
  });
  await db.update(optionTrades).set({ archived: false }).where(eq(optionTrades.id, id));
  console.warn(`TRACKER_BOOKED_ON_FILL alert=${id} fill=${px.toFixed(2)}`);
}

/** Already-closed rows whose buy never filled are not wins. Working orders are left alone. */
async function voidClosedUnfilledTrackers(): Promise<void> {
  if (!LIVE_SCHWAB_ORDERS_ENABLED) return;
  const result = await db.execute(sql`
    UPDATE backtest_positions p
    SET status = 'CLOSED',
        exit_reason = 'VOID',
        pnl_pct = '0',
        exit_price = NULL,
        current_price = p.entry_price
    WHERE coalesce(p.exit_reason, '') <> 'VOID'
      AND EXISTS (
        SELECT 1 FROM broker_paper_orders o
        WHERE o.source_alert_id = p.alert_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM broker_paper_orders o
        WHERE o.source_alert_id = p.alert_id
          AND upper(o.side) = 'BUY'
          AND upper(o.status) = 'FILLED'
      )
      AND NOT EXISTS (
        SELECT 1 FROM broker_paper_orders o
        WHERE o.source_alert_id = p.alert_id
          AND upper(o.status) IN (
            'FILLED','WORKING','SUBMITTED','QUEUED','ACCEPTED',
            'PENDING_ACTIVATION','AWAITING_PARENT_ORDER','AWAITING_MANUAL_REVIEW',
            'AWAITING_CONDITION','PENDING_CANCEL','PENDING_REPLACE'
          )
      )
    RETURNING p.id
  `);
  const n = Array.isArray((result as any)?.rows) ? (result as any).rows.length : 0;
  if (n > 0) console.warn(`TRACKER_VOID_UNFILLED_CLOSED count=${n}`);
}

/** A filled buy with no filled sell is still open. Booking the mark as a win is how IWM printed +5.65%. */
async function reopenUnsoldCloses(): Promise<void> {
  if (!LIVE_SCHWAB_ORDERS_ENABLED) return;
  const result = await db.execute(sql`
    UPDATE backtest_positions p
    SET status = 'OPEN',
        exit_reason = NULL,
        exit_price = NULL,
        exit_time = NULL,
        pnl_pct = '0',
        current_price = p.entry_price
    WHERE p.status = 'CLOSED'
      AND upper(coalesce(p.exit_reason, '')) = 'MANUAL'
      AND p.entry_time > now() - interval '2 days'
      AND EXISTS (
        SELECT 1 FROM broker_paper_orders o
        WHERE o.source_alert_id = p.alert_id
          AND upper(o.side) = 'BUY'
          AND upper(o.status) = 'FILLED'
      )
      AND NOT EXISTS (
        SELECT 1 FROM broker_paper_orders o
        WHERE o.source_alert_id = p.alert_id
          AND upper(o.side) = 'SELL'
          AND upper(o.status) = 'FILLED'
      )
    RETURNING p.id, p.symbol
  `);
  const rows = Array.isArray((result as any)?.rows) ? (result as any).rows : [];
  if (rows.length > 0) console.warn(`TRACKER_REOPEN_UNSOLD count=${rows.length}`);
}

/** Hide a tracker row when Schwab has an order for it and that buy is not FILLED. */
async function hidePositionsWithoutFilledBuy(positions: any[]): Promise<any[]> {
  if (!LIVE_SCHWAB_ORDERS_ENABLED || positions.length === 0) return positions;
  const alertIds = [
    ...new Set(
      positions.map((p) => Number(p.alertId)).filter((id) => Number.isFinite(id) && id > 0),
    ),
  ];
  if (alertIds.length === 0) return positions;
  const rows = await db
    .select({
      sourceAlertId: brokerPaperOrders.sourceAlertId,
      status: brokerPaperOrders.status,
      side: brokerPaperOrders.side,
    })
    .from(brokerPaperOrders)
    .where(inArray(brokerPaperOrders.sourceAlertId, alertIds));
  const hasOrder = new Set<number>();
  const filledBuy = new Set<number>();
  for (const row of rows) {
    const id = Number(row.sourceAlertId);
    if (!Number.isFinite(id) || id <= 0) continue;
    hasOrder.add(id);
    if (
      String(row.side ?? "").toUpperCase() === "BUY" &&
      String(row.status ?? "").toUpperCase() === "FILLED"
    ) {
      filledBuy.add(id);
    }
  }
  return positions.filter((p) => {
    const id = Number(p.alertId);
    if (!hasOrder.has(id)) return true;
    return filledBuy.has(id);
  });
}

async function sweepUnfilledOpenTracker<T extends { alertId?: number | null }>(
  open: T[],
): Promise<T[]> {
  if (!LIVE_SCHWAB_ORDERS_ENABLED || open.length === 0) return open;
  const alertIds = [
    ...new Set(
      open.map((p) => Number(p.alertId)).filter((id) => Number.isFinite(id) && id > 0),
    ),
  ];
  if (alertIds.length === 0) return open;
  const rows = await db
    .select({
      sourceAlertId: brokerPaperOrders.sourceAlertId,
      status: brokerPaperOrders.status,
    })
    .from(brokerPaperOrders)
    .where(inArray(brokerPaperOrders.sourceAlertId, alertIds));
  const byAlert = new Map<number, { live: boolean; unfilled: boolean }>();
  for (const row of rows) {
    const id = Number(row.sourceAlertId);
    if (!Number.isFinite(id) || id <= 0) continue;
    const rec = byAlert.get(id) ?? { live: false, unfilled: false };
    if (isLiveBrokerStatus(row.status)) rec.live = true;
    if (isUnfilledBrokerStatus(row.status)) rec.unfilled = true;
    byAlert.set(id, rec);
  }
  const dropIds = new Set<number>();
  for (const [id, rec] of byAlert) {
    if (rec.unfilled && !rec.live) dropIds.add(id);
  }
  if (dropIds.size === 0) return open;
  for (const id of dropIds) {
    await dropUnfilledLiveTracker(id, "monitor_sweep_unfilled");
  }
  return open.filter((p) => !dropIds.has(Number(p.alertId)));
}

async function recordPaperCloseFromPosition(params: {
  sourceAlertId: number;
  symbol: string;
  exitPremium: number;
}) {
  if (!BROKER_ORDER_DISPATCH_ENABLED || BROKER_MODE !== "paper" || ALLOW_LIVE_ORDERS || LIVE_SCHWAB_ORDERS_ENABLED) return;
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

async function maybeAutoPaperOrderFromAlert(alert: {
  id: number;
  symbol: string;
  premium?: string | number | null;
  orderLimitDebit?: string | number | null;
  longStrike?: string | number | null;
  shortStrike?: string | number | null;
  expirationDate?: string | null;
  optionType?: string | null;
  contracts?: number | null;
}): Promise<void> {
  schwabOrderTrace("ENTER maybeAutoPaperOrderFromAlert", {
    alertId: alert.id,
    symbol: alert.symbol,
    mode: BROKER_MODE,
    liveSchwabOrdersEnabled: LIVE_SCHWAB_ORDERS_ENABLED,
  });
  console.warn(
    `BROKER_ORDER_ATTEMPT alert=${alert.id} symbol=${alert.symbol} mode=${BROKER_MODE} live=${LIVE_SCHWAB_ORDERS_ENABLED}`,
  );
  if (!BROKER_ORDER_DISPATCH_ENABLED) {
    console.warn(`SCHWAB_ORDER_SKIP alert=${alert.id} reason=dispatch_disconnected`);
    return;
  }
  const [meta] = await db
    .select({
      premium: optionTrades.premium,
      spreadNetDebit: optionTrades.spreadNetDebit,
      strategy: optionTrades.strategy,
      tradeType: optionTrades.tradeType,
      optionType: optionTrades.optionType,
      strikePrice: optionTrades.strikePrice,
      shortStrikePrice: optionTrades.shortStrikePrice,
      expirationDate: optionTrades.expirationDate,
      contracts: optionTrades.contracts,
    })
    .from(optionTrades)
    .where(eq(optionTrades.id, alert.id))
    .limit(1);

  let fill = Number(alert.orderLimitDebit ?? alert.premium ?? 0);
  if (!Number.isFinite(fill) || fill <= 0) {
    const strat = String(meta?.strategy ?? "").toUpperCase();
    if (strat === "DEBIT_SPREAD") {
      fill = Number(meta?.spreadNetDebit ?? 0);
    }
    if (!Number.isFinite(fill) || fill <= 0) {
      fill = Number(meta?.premium ?? 0);
    }
  }
  if (!Number.isFinite(fill) || fill <= 0) {
    console.warn(`SCHWAB_ORDER_SKIP alert=${alert.id} reason=bad_fill premium=${String(alert.premium)}`);
    return;
  }

  const strat = String(meta?.strategy ?? "").toUpperCase();
  const isSpread = strat === "DEBIT_SPREAD" || strat === "CREDIT_SPREAD";

  if (BROKER_MODE === "live") {
    if (!LIVE_SCHWAB_ORDERS_ENABLED) {
      console.error(
        `SCHWAB_ORDER_SKIP alert=${alert.id} reason=live_mode_misconfigured set ALLOW_LIVE_ORDERS=true`,
      );
      return;
    }
    if (!isSpread) {
      console.warn(`SCHWAB_ORDER_SKIP alert=${alert.id} reason=single_leg_not_supported`);
      return;
    }
    if (!isSchwabSessionHealthyForLiveEntries()) {
      console.error(
        `SCHWAB_ORDER_SKIP alert=${alert.id} reason=schwab_session_unhealthy detail=${schwabSessionUnhealthyReason ?? "unknown"} — reconnect Schwab before new live entries`,
      );
      return;
    }
    await hydrateSchwabTokenMapFromState(resolveSchwabTraderAppKind());
    const userId = await resolveSchwabExecUserIdAsync();
    if (!userId) {
      console.error(`SCHWAB_ORDER_SKIP alert=${alert.id} reason=no_schwab_user set SCHWAB_EXEC_USER_ID`);
      return;
    }
    // Force a fresh token immediately before any live money leaves the building.
    try {
      await getValidSchwabTokensForUserGlobal(userId, resolveSchwabTraderAppKind());
    } catch (e) {
      console.error(
        `SCHWAB_ORDER_SKIP alert=${alert.id} reason=token_refresh_failed err=${String((e as any)?.message ?? e).slice(0, 180)}`,
      );
      return;
    }
    const longK = parseFloat(String(alert.longStrike ?? meta?.strikePrice ?? ""));
    const shortK = parseFloat(String(alert.shortStrike ?? meta?.shortStrikePrice ?? ""));
    const expiry = String(alert.expirationDate ?? meta?.expirationDate ?? "").trim();
    const opt = String(alert.optionType ?? meta?.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
    const alertBookQty = Math.max(1, Number(alert.contracts ?? meta?.contracts ?? 1) || 1);
    const qty = SCHWAB_ORDER_CONTRACTS;
    if (alertBookQty !== qty) {
      console.warn(
        `SCHWAB_ORDER_QTY alert=${alert.id} broker=${qty} alert_book=${alertBookQty} (live broker uses SCHWAB_ORDER_CONTRACTS, not alert sizing)`,
      );
    }
    if (!Number.isFinite(longK) || !Number.isFinite(shortK) || shortK <= 0 || !expiry) {
      console.warn(
        `SCHWAB_ORDER_SKIP alert=${alert.id} reason=missing_spread_legs long=${longK} short=${shortK} expiry=${expiry} strat=${strat}`,
      );
      return;
    }
    const tosLimit = await freshDebitSpreadTosMark({
      symbol: String(alert.symbol),
      optionType: opt as "CALL" | "PUT",
      longStrike: longK,
      shortStrike: shortK,
      expirationDate: expiry,
    });
    if (tosLimit == null) {
      console.warn(`SCHWAB_ORDER_SKIP alert=${alert.id} reason=no_tos_mark — not buying above the Thinkorswim mark`);
      return;
    }
    fill = tosLimit;
    try {
      const result = await submitSchwabVerticalDebitSpreadOrder({
        userId,
        symbol: String(alert.symbol),
        optionType: opt as "CALL" | "PUT",
        longStrike: longK,
        shortStrike: shortK,
        expirationDate: expiry,
        quantity: qty,
        limitNetDebit: fill,
        sourceAlertId: alert.id,
      });
      if (result.orderId) {
        await recordPaperOrder({
          id: result.orderId,
          userId,
          symbol: String(alert.symbol),
          side: "BUY",
          quantity: qty,
          orderType: "LIMIT",
          limitPrice: result.limitPrice,
          status: result.ok ? result.status : "REJECTED",
          fillPrice: result.limitPrice,
          createdAt: new Date().toISOString(),
          sourceAlertId: alert.id,
        });
      }
      if (result.ok) {
        console.warn(
          `SCHWAB_AUTO_ORDER alert=${alert.id} ok=true orderId=${result.orderId} status=${result.status} limit=${result.limitPrice}`,
        );
        const placeProtectivesIfFilled = async (entryDebit: number) => {
          if (!(entryDebit > 0)) return;
          await ensureSchwabGtcProtectives({
            userId,
            sourceAlertId: alert.id,
            symbol: String(alert.symbol),
            optionType: opt as "CALL" | "PUT",
            longStrike: longK,
            shortStrike: shortK,
            expirationDate: expiry,
            quantity: qty,
            entryDebit,
          });
        };
        const pullIfMarkDropped = async (): Promise<"keep" | "filled" | "canceled"> => {
          const markNow = await freshDebitSpreadTosMark({
            symbol: String(alert.symbol),
            optionType: opt as "CALL" | "PUT",
            longStrike: longK,
            shortStrike: shortK,
            expirationDate: expiry,
          });
          if (markNow == null || !(fill - markNow > 0.01)) return "keep";
          const canceled = await cancelSchwabOrder(userId, result.orderId, alert.id);
          if (!canceled) return "keep";
          const again = await fetchSchwabOrderStatus(userId, result.orderId);
          if (again?.filled) return "filled";
          await db
            .update(brokerPaperOrders)
            .set({ status: "CANCELED" })
            .where(eq(brokerPaperOrders.id, result.orderId));
          await dropUnfilledLiveTracker(alert.id, "mark_below_buy_limit");
          console.warn(
            `SCHWAB_BUY_CANCELED_ABOVE_MARK alert=${alert.id} limit=${fill.toFixed(2)} mark=${markNow.toFixed(2)}`,
          );
          return "canceled";
        };
        let terminal = false;
        for (let i = 0; i < 8; i++) {
          await new Promise<void>((r) => setTimeout(r, 1000));
          const polled = await fetchSchwabOrderStatus(userId, result.orderId);
          if (!polled) continue;
          if (!polled.filled && !polled.rejected && i > 0) {
            const pulled = await pullIfMarkDropped();
            if (pulled === "canceled") {
              terminal = true;
              break;
            }
          }
          if (polled.rejected || polled.filled) {
            await db
              .update(brokerPaperOrders)
              .set({ status: polled.rejected ? "REJECTED" : "FILLED" })
              .where(eq(brokerPaperOrders.id, result.orderId));
            console.warn(
              `SCHWAB_ORDER_POLL alert=${alert.id} orderId=${result.orderId} status=${polled.status}`,
            );
            if (polled.rejected) {
              await dropUnfilledLiveTracker(alert.id, `schwab_rejected:${polled.status}`);
            } else {
              const booked = polled.fillPrice ?? fill;
              await ensureOpenTrackerForFilledBuy(alert.id, booked);
              if (polled.fillPrice != null) {
                await applySchwabExecutionToPosition({
                  orderId: result.orderId,
                  alertId: alert.id,
                  side: "BUY",
                  premium: polled.fillPrice,
                });
              }
              await placeProtectivesIfFilled(booked);
            }
            terminal = true;
            break;
          }
        }
        if (!terminal) {
          void (async () => {
            for (let i = 0; i < 120; i++) {
              await new Promise<void>((r) => setTimeout(r, 15_000));
              let polled = await fetchSchwabOrderStatus(userId, result.orderId);
              if (!polled) continue;
              if (!polled.filled && !polled.rejected) {
                const pulled = await pullIfMarkDropped();
                if (pulled === "canceled") return;
                if (pulled !== "filled") continue;
                const again = await fetchSchwabOrderStatus(userId, result.orderId);
                if (!again?.filled) continue;
                polled = again;
              }
              if (polled.filled) {
                await db
                  .update(brokerPaperOrders)
                  .set({ status: "FILLED" })
                  .where(eq(brokerPaperOrders.id, result.orderId));
                const booked = polled.fillPrice ?? fill;
                await ensureOpenTrackerForFilledBuy(alert.id, booked);
                if (polled.fillPrice != null) {
                  await applySchwabExecutionToPosition({
                    orderId: result.orderId,
                    alertId: alert.id,
                    side: "BUY",
                    premium: polled.fillPrice,
                  });
                }
                await placeProtectivesIfFilled(booked);
                return;
              }
              if (polled.rejected) {
                await db
                  .update(brokerPaperOrders)
                  .set({ status: "REJECTED" })
                  .where(eq(brokerPaperOrders.id, result.orderId));
                await dropUnfilledLiveTracker(alert.id, `schwab_rejected:${polled.status}`);
                return;
              }
            }
          })();
        }
      } else {
        console.error(
          `SCHWAB_AUTO_ORDER alert=${alert.id} ok=false status=${result.status} detail=${result.detail ?? ""}`,
        );
        await dropUnfilledLiveTracker(alert.id, `submit_failed:${result.status}`);
      }
    } catch (e) {
      console.error(`SCHWAB_AUTO_ORDER_FAIL alert=${alert.id} ${(e as Error).message}`);
      await dropUnfilledLiveTracker(alert.id, "submit_exception");
    }
    return;
  }

  if (BROKER_MODE !== "paper") return;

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
    status: String(row.status),
    fillPrice: Number(row.fillPrice),
    sourceAlertId: Number(row.sourceAlertId),
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : new Date(0).toISOString(),
  };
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
/** True once Schwab history has successfully written ORB for that symbol today (allows retry until then). */
const lockedOrbSchwab: Record<string, boolean> = {};
/** First 15 minutes (live quotes): accumulates true opening range before lock at minute 15. */
const orbOpenHigh: Record<string, number> = {};
const orbOpenLow: Record<string, number> = {};
let realOrbFetched = false; // all symbols have a finite ORB lock (any source)
let lastOrbLockLogged: { t: number; sig: string } = { t: 0, sig: "" };
/** `todayET()` we last performed the opening session reset (ORB + tick counters + memory cooldown mirrors). */
let lastSessionEtResetDate: string | null = null;
/** Ensures only one ET reset runs at a time (scanner + orb-status HTTP must not interleave clear vs lock ORB). */
let etSessionResetTail: Promise<void> = Promise.resolve();

// Consecutive-tick breakout counters — price must stay outside ORB for 2+ ticks
// before an alert fires. Prevents one-tick false breakouts from triggering alerts.
const ticksAboveOrb: Record<string, number> = {};
const ticksBelowOrb: Record<string, number> = {};

// Process memory mirror of last live insert (direction lock). Symbol cooldown is enforced in DB too
// so multiple Render instances cannot bypass the per-ticker cooldown.
const lastAlertTime: Record<string, number> = {};

/** Synchronous emit lock — survives DB lag / multi-tab races (key = SYMBOL_CALL|PUT). */
const lastEmitAtByCooldownKey = new Map<string, number>();
/** One alert per ORB breakout bar per symbol+direction (barEndMs). */
const lastEmitBarEndByCooldownKey = new Map<string, number>();
/** In-flight commit guard (symbol_direction_strike_expiry). */
const liveEmitInFlight = new Set<string>();

/** Per-symbol min gap between alerts — DB-backed so all tabs / Render instances share the same lock. */
const ALERT_COOLDOWN_MS = getSymbolAlertCooldownMs();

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

// ---------------------------------------------------------------------------
// Volatility regime capture (Phase 13) — stamped on every alert, read by nothing.
//
// Deliberately separate from `fetchVix`/`cachedVix`, which drive the UI IV baseline. This
// provider only fills capture columns, so it must never block a scan or throw into one:
// refreshes happen in the background and `getVixContext()` returns null until one succeeds.
// ---------------------------------------------------------------------------
type VixContext = {
  level: number;
  change1d: number | null;
  change5d: number | null;
  /** Date of the latest daily bar used, YYYY-MM-DD. */
  asOf: string;
  fetchedAtMs: number;
};

let vixContext: VixContext | null = null;
let vixContextInFlight: Promise<void> | null = null;
const VIX_CONTEXT_TTL_MS = 10 * 60 * 1000;

function getVixContext(): VixContext | null {
  return vixContext;
}

async function refreshVixContext(): Promise<void> {
  if (vixContext && Date.now() - vixContext.fetchedAtMs < VIX_CONTEXT_TTL_MS) return;
  if (vixContextInFlight) return vixContextInFlight;
  vixContextInFlight = (async () => {
    try {
      const res = await fetch(
        "https://query1.finance.yahoo.com/v8/finance/chart/%5EVIX?interval=1d&range=1mo",
        { headers: { "User-Agent": "Mozilla/5.0 (compatible; GammaScout/1.0)" } },
      );
      if (!res.ok) return;
      const json = (await res.json()) as any;
      const result = json?.chart?.result?.[0];
      const stamps = result?.timestamp;
      const closesRaw = result?.indicators?.quote?.[0]?.close;
      if (!Array.isArray(stamps) || !Array.isArray(closesRaw)) return;
      const series: Array<{ t: number; c: number }> = [];
      for (let i = 0; i < stamps.length; i++) {
        const t = Number(stamps[i]);
        const c = Number(closesRaw[i]);
        if (Number.isFinite(t) && t > 0 && Number.isFinite(c) && c > 0) series.push({ t: t * 1000, c });
      }
      if (series.length === 0) return;
      const live = Number(result?.meta?.regularMarketPrice);
      const last = series[series.length - 1]!;
      const level = Number.isFinite(live) && live > 0 ? live : last.c;
      const closeNBack = (n: number): number | null => {
        const idx = series.length - 1 - n;
        return idx >= 0 ? series[idx]!.c : null;
      };
      const prev1 = closeNBack(1);
      const prev5 = closeNBack(5);
      vixContext = {
        level,
        change1d: prev1 != null ? level - prev1 : null,
        change5d: prev5 != null ? level - prev5 : null,
        asOf: new Date(last.t).toISOString().slice(0, 10),
        fetchedAtMs: Date.now(),
      };
    } catch {
      /* capture-only: a missing VIX context leaves the columns null */
    } finally {
      vixContextInFlight = null;
    }
  })();
  return vixContextInFlight;
}

// ---------------------------------------------------------------------------
// Write-only capture tables (Phase 14 + 16).
//
// Both writers are called after the scan decision is already final and are always invoked
// fire-and-forget. They swallow their own errors: a failed observability insert must never
// surface as a scanner error, delay a tick, or block an alert.
// ---------------------------------------------------------------------------

/** One row per candidate per closed 5m bar — not per tick, or a sustained breakout floods the table. */
const scannerCandidateBatchesWritten = new Map<string, number>();
const SCANNER_CANDIDATE_MAX_ROWS_PER_BATCH = 20;

function shouldWriteCandidateBatch(key: string): boolean {
  if (scannerCandidateBatchesWritten.has(key)) return false;
  scannerCandidateBatchesWritten.set(key, Date.now());
  if (scannerCandidateBatchesWritten.size > 400) {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [k, at] of scannerCandidateBatchesWritten) {
      if (at < cutoff) scannerCandidateBatchesWritten.delete(k);
    }
  }
  return true;
}

async function recordScannerCandidates(rows: InsertScannerCandidate[]): Promise<void> {
  if (rows.length === 0) return;
  try {
    await db.insert(scannerCandidates).values(rows.slice(0, SCANNER_CANDIDATE_MAX_ROWS_PER_BATCH));
  } catch (e) {
    if (Date.now() % 300_000 < 10_000) {
      console.warn(`SCANNER_CANDIDATE_CAPTURE_FAIL ${String((e as Error)?.message ?? e)}`);
    }
  }
}

/** Stamps the emitted alert id onto the batch this alert came from, for later joins. */
async function linkScannerCandidateBatch(batchKey: string, alertId: number): Promise<void> {
  try {
    await db
      .update(scannerCandidates)
      .set({ emittedAlertId: alertId })
      .where(eq(scannerCandidates.scanBatchId, batchKey));
  } catch {
    /* capture-only: the batch remains queryable by symbol + scan_at_ms */
  }
}

/** IV Rank/Percentile need months of history and cannot be backfilled — start the series now. */
const ivSampleLastAtBySymbol = new Map<string, number>();
const IV_SAMPLE_INTERVAL_MS = 10 * 60 * 1000;

async function recordIvObservations(rows: InsertIvHistory[]): Promise<void> {
  if (rows.length === 0) return;
  try {
    await db.insert(ivHistory).values(rows);
  } catch (e) {
    if (Date.now() % 300_000 < 10_000) {
      console.warn(`IV_HISTORY_CAPTURE_FAIL ${String((e as Error)?.message ?? e)}`);
    }
  }
}

/**
 * Periodic per-symbol IV sample taken from a chain the scanner already fetched.
 * Throttled to one observation per symbol per 10 minutes; adds no API calls.
 */
function sampleChainIvHistory(
  symbol: string,
  contracts: OptionChainContract[],
  spot: number,
  optionType: "CALL" | "PUT",
): void {
  const sym = symbol.toUpperCase();
  const last = ivSampleLastAtBySymbol.get(sym);
  const now = Date.now();
  if (last != null && now - last < IV_SAMPLE_INTERVAL_MS) return;
  const usable = contracts.filter((c) => Number.isFinite(c.impliedVolatility) && c.impliedVolatility > 0);
  if (usable.length === 0) return;
  ivSampleLastAtBySymbol.set(sym, now);
  const atm = usable.reduce((best, c) =>
    Math.abs(c.strikePrice - spot) < Math.abs(best.strikePrice - spot) ? c : best,
  );
  const vix = getVixContext();
  void recordIvObservations([
    {
      symbol: sym,
      tradeDate: todayET(),
      observedAtMs: String(now),
      occSymbol: atm.ticker,
      optionType,
      strikePrice: atm.strikePrice.toFixed(2),
      expirationDate: atm.expirationDate,
      daysToExpiration: Math.round(atm.daysToExpiration),
      impliedVolatility: atm.impliedVolatility.toFixed(6),
      atmImpliedVolatility: atm.impliedVolatility.toFixed(6),
      stockPrice: spot.toFixed(4),
      vixLevel: vix != null ? vix.level.toFixed(4) : null,
      source: "sample",
    },
  ]);
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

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

// Schwab-only stock snapshot path.
async function fetchPriceForSymbol(symbol: string): Promise<number | null> {
  const js = await fetchSchwabJsonAnyUser(`/marketdata/v1/quotes?symbols=${encodeURIComponent(symbol)}&fields=quote`);
  if (!js || typeof js !== "object") return null;
  // Keyed lookup only — a positional fallback could return a different symbol's quote.
  const node = (js[symbol] ?? js[String(symbol).toUpperCase()]) as any;
  if (!node || typeof node !== "object") return null;
  return priceFromSchwabQuoteNode(node);
}

function priceFromSchwabQuoteNode(node: any): number | null {
  if (!node || typeof node !== "object") return null;
  const q = node.quote ?? node.regular ?? node.extended ?? node;
  const bid = toQuoteNum(q.bidPrice ?? q.bid ?? q.bestBidPrice);
  const ask = toQuoteNum(q.askPrice ?? q.ask ?? q.bestAskPrice);
  // Midpoint only, and only when both sides came from this same quote. No last/mark/close
  // substitution — a prior-session print must never stand in for a live spot price.
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0) return null;
  const mid = (bid + ask) / 2;
  return mid > 0 ? mid : null;
}

async function fetchLivePricesBatch(symbols: string[]): Promise<Record<string, number>> {
  if (!symbols.length) return {};
  /** Schwab quote batches can truncate or omit symbols when too many tickers share one URL — chunk + merge. */
  const CHUNK = 15;
  const out: Record<string, number> = {};
  for (let i = 0; i < symbols.length; i += CHUNK) {
    const slice = symbols.slice(i, i + CHUNK);
    const joined = slice.map((s) => s.toUpperCase()).join(",");
    const js = await fetchSchwabJsonAnyUser(`/marketdata/v1/quotes?symbols=${encodeURIComponent(joined)}&fields=quote`);
    if (js && typeof js === "object") {
      for (const sym of slice) {
        const node = (js[sym] ?? js[sym.toUpperCase()] ?? null) as any;
        const px = priceFromSchwabQuoteNode(node);
        if (px && Number.isFinite(px) && px > 0) out[sym] = px;
      }
    }
    if (i + CHUNK < symbols.length) await sleep(40);
  }
  return out;
}

async function fetchLivePrices(): Promise<Record<string, number>> {
  const now = Date.now();
  if (now - lastPriceFetch < PRICE_TTL && Object.keys(livePrices).length > 0) {
    const freshOnly: Record<string, number> = {};
    for (const [sym, px] of Object.entries(livePrices)) {
      let ts = livePriceUpdatedAt[sym] ?? 0;
      // Symbols must never sit in livePrices without a timestamp: the TTL fast-path
      // silently dropped them → ORB skipped those tickers entirely (ORB_INIT/OR_UPDATE starvation).
      if (!(ts > 0)) {
        ts = lastPriceFetch > 0 ? lastPriceFetch : now;
        livePriceUpdatedAt[sym] = ts;
      }
      if (now - ts <= PRICE_MAX_AGE_MS) freshOnly[sym] = px;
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
    const batched = await fetchLivePricesBatch([...SYMBOLS, MARKET_BIAS_SYMBOL]);
    for (const [sym, px] of Object.entries(batched)) {
      livePrices[sym] = px;
      livePriceUpdatedAt[sym] = now;
      schwabHits++;
      console.log(`  ${sym}: $${px.toFixed(2)}`);
    }

    // Fallback fetch for any symbols missing from batch payload.
    const missing = [...SYMBOLS, MARKET_BIAS_SYMBOL].filter((s) => !(s in batched));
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
    strikeCount: "40",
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
  // Lazy per-symbol via ensureContractCacheForSymbol — bulk preload OOMs on Render free tier.
  contractCacheBuilt = true;
}

/** Lazy-load Schwab strike/expiry cache for one symbol (options-chain / spread legs). */
async function ensureContractCacheForSymbol(symbol: string): Promise<void> {
  const sym = String(symbol ?? "").trim().toUpperCase();
  if (!sym) return;
  if (contractCache[sym]?.expiries?.length) return;
  try {
    contractCache[sym] = await fetchSchwabContractsForSymbol(sym);
  } catch (e) {
    console.warn(`ensureContractCacheForSymbol ${sym}: ${String(e)}`);
    contractCache[sym] = { expiries: [], strikesByExpiry: {}, allStrikes: [] };
  }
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
  /**
   * Everything else Schwab already sends back on each chain row (Phase 13).
   *
   * Capture only. No filter, threshold, ranking, pick, or emit gate reads this object —
   * `volume`, `openInterest`, `gamma`, `premium`, and `impliedVolatility` above remain the
   * sole decision inputs. Fields are `null` when Schwab omitted them; nothing is inferred.
   */
  capture?: OptionChainContractCapture;
}

type OptionChainContractCapture = {
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  rho: number | null;
  bid: number | null;
  ask: number | null;
  mark: number | null;
  bidSize: number | null;
  askSize: number | null;
  spread: number | null;
  spreadPct: number | null;
  intrinsicValue: number | null;
  extrinsicValue: number | null;
  theoreticalOptionValue: number | null;
  theoreticalVolatility: number | null;
  inTheMoney: boolean | null;
  /** Resting depth from the OPTIONS_BOOK stream; null when the book was not sampled. */
  bookDepth: number | null;
  bookSampled: boolean;
};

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

async function enrichContractsWithOptionsBook(contracts: OptionChainContract[]): Promise<void> {
  if (contracts.length === 0) return;
  const token = await getAnyValidSchwabAccessToken();
  if (!token) return;
  const norm = (t: string) => String(t ?? "").replace(/\s+/g, " ").trim().toUpperCase();
  const candidates = [...contracts]
    .filter((c) => {
      const vol = Number(c.volume ?? 0);
      const prem = Number(c.premium ?? 0);
      return vol * prem * 100 >= 25_000 || vol >= 100;
    })
    .sort((a, b) => b.volume * b.premium - a.volume * a.premium)
    .slice(0, 16);
  if (candidates.length === 0) return;
  try {
    const bookMap = await snapshotSchwabOptionsBooks(
      token,
      candidates.map((c) => c.ticker),
      { waitDataMs: 2800, chunkSize: 16 },
    );
    for (const c of contracts) {
      const d = bookMap.get(norm(c.ticker));
      if (!d) continue;
      // Resting book depth is not traded volume. Overwriting volume with it fabricated the
      // input to the V/OI, notional, and block-size gates, so only the ask is refreshed here.
      if (d.bestAskPrice != null && d.bestAskPrice > 0) {
        const ask = d.bestAskPrice;
        if (ask <= (c.premium ?? 0) * 1.08) c.premium = ask;
      }
      if (c.capture) {
        c.capture.bookDepth = Math.max(d.maxBidContracts ?? 0, d.maxAskContracts ?? 0);
        c.capture.bookSampled = true;
      }
    }
  } catch (e) {
    if (Date.now() % 60_000 < 10_000) {
      console.warn("SCANNER_OPTIONS_BOOK_ENRICH_FAIL:", String(e));
    }
  }
}

/** Schwab chain width for scanner/flow (full chain API keeps wider default). */
const SCHWAB_SCANNER_STRIKE_COUNT = Math.max(
  12,
  Math.min(60, Number(process.env.SCHWAB_SCANNER_STRIKE_COUNT ?? 28) || 28),
);

/**
 * Wider strike window used only when quoting debit spreads. The scanner picks an OTM long
 * strike that can sit near the edge of the spot-centered scanner window (e.g. QQQ long 724 vs
 * spot 736), leaving no strikes beyond it to form the short leg. A larger count guarantees
 * strikes past the long strike so a real >= COND_MIN_PREMIUM net-debit spread can be built.
 */
const SPREAD_QUOTE_STRIKE_COUNT = 60;

function slimChainContract(c: OptionChainContract): OptionChainContract {
  return {
    ticker: c.ticker,
    strikePrice: c.strikePrice,
    expirationDate: c.expirationDate,
    daysToExpiration: c.daysToExpiration,
    contractType: c.contractType,
    volume: c.volume,
    openInterest: c.openInterest,
    gamma: c.gamma,
    premium: c.premium,
    impliedVolatility: c.impliedVolatility,
    capture: c.capture,
  };
}

/** `null` unless Schwab sent a finite number — a missing greek must not read as 0. */
function captureNum(v: unknown): number | null {
  const n = toQuoteNum(v);
  return Number.isFinite(n) ? n : null;
}

function captureBool(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  if (v === "true") return true;
  if (v === "false") return false;
  return null;
}

/**
 * Pulls every remaining field off a Schwab `/chains` row (Phase 13).
 *
 * Purely additive: the caller's decision inputs are already computed before this runs and
 * are not passed back through here. Schwab quotes greeks per share and IV in percent.
 */
function buildChainContractCapture(
  row: any,
  q: any,
  bid: number,
  ask: number,
): OptionChainContractCapture {
  const g = (row?.greeks && typeof row.greeks === "object" ? row.greeks : null)
    ?? (q?.greeks && typeof q.greeks === "object" ? q.greeks : null)
    ?? {};
  const bidOk = Number.isFinite(bid) && bid > 0;
  const askOk = Number.isFinite(ask) && ask > 0;
  const spread = bidOk && askOk ? ask - bid : null;
  const theoVolRaw = captureNum(row?.theoreticalVolatility ?? q?.theoreticalVolatility);
  return {
    delta: captureNum(row?.delta ?? g.delta ?? q?.delta),
    gamma: captureNum(row?.gamma ?? g.gamma ?? q?.gamma),
    theta: captureNum(row?.theta ?? g.theta ?? q?.theta),
    vega: captureNum(row?.vega ?? g.vega ?? q?.vega),
    rho: captureNum(row?.rho ?? g.rho ?? q?.rho),
    bid: bidOk ? bid : null,
    ask: askOk ? ask : null,
    mark: captureNum(row?.mark ?? row?.markPrice ?? q?.mark ?? q?.markPrice),
    bidSize: captureNum(row?.bidSize ?? q?.bidSize),
    askSize: captureNum(row?.askSize ?? q?.askSize),
    spread,
    spreadPct: spread != null && askOk ? spread / ask : null,
    intrinsicValue: captureNum(row?.intrinsicValue ?? q?.intrinsicValue),
    extrinsicValue: captureNum(row?.extrinsicValue ?? q?.extrinsicValue),
    theoreticalOptionValue: captureNum(row?.theoreticalOptionValue ?? q?.theoreticalOptionValue),
    // Schwab reports this in percent like `volatility`; store it on the same 0–1 scale as IV.
    theoreticalVolatility:
      theoVolRaw != null && theoVolRaw > 0 ? (theoVolRaw > 1 ? theoVolRaw / 100 : theoVolRaw) : null,
    inTheMoney: captureBool(row?.inTheMoney ?? q?.inTheMoney),
    bookDepth: null,
    bookSampled: false,
  };
}

async function fetchSchwabOptionChain(
  symbol: string,
  contractType: "call" | "put",
  expirationDateGte: string,
  expirationDateLte: string,
  strikePriceGte?: number,
  strikePriceLte?: number,
  strikeCount: number = SCHWAB_SCANNER_STRIKE_COUNT,
): Promise<OptionChainContract[]> {
  const params = new URLSearchParams({
    symbol: symbol.toUpperCase(),
    contractType: contractType.toUpperCase(),
    fromDate: expirationDateGte,
    toDate: expirationDateLte,
    strikeCount: String(Math.max(12, Math.min(100, strikeCount))),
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
      const bid = toQuoteNum(row.bid ?? row.bidPrice ?? q.bidPrice ?? q.bid);
      const ask = toQuoteNum(row.ask ?? row.askPrice ?? q.askPrice ?? q.ask);
      // Entry is paid at the ask, so the premium feeding premium/notional gates must be the ask.
      // A mid substitution understates cost and passes contracts on a price we cannot fill.
      const premium = Number.isFinite(ask) && ask > 0 ? ask : NaN;
      if (!Number.isFinite(premium) || premium <= 0) continue;
      // No assumed IV. A fabricated 25% silently satisfies the IV band gate.
      const ivRaw = toQuoteNum(row.volatility ?? row.iv ?? q.volatility);
      const iv = Number.isFinite(ivRaw) && ivRaw > 0 ? (ivRaw > 1 ? ivRaw / 100 : ivRaw) : NaN;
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
        capture: buildChainContractCapture(row, q, bid, ask),
      });
    }
  }
  if (SCHWAB_OPTIONS_DEBUG) console.log(`[DEBUG] Schwab chain ${symbol} ${contractType}: ${out.length} rows`);
  return out;
}

const scannerChainCache = new Map<string, { at: number; data: OptionChainContract[] }>();
const SCANNER_CHAIN_CACHE_MS = 25_000;
const SCANNER_CHAIN_CACHE_MAX = 10;

async function fetchScannerOptionChain(
  symbol: string,
  contractType: "call" | "put",
  expirationDateGte: string,
  expirationDateLte: string,
  strikePriceGte?: number,
  strikePriceLte?: number,
  strikeCount: number = SCHWAB_SCANNER_STRIKE_COUNT,
): Promise<OptionChainContract[]> {
  const key = `${symbol.toUpperCase()}_${contractType}_${expirationDateGte}_${expirationDateLte}_${strikeCount}`;
  const hit = scannerChainCache.get(key);
  const now = Date.now();
  if (hit && now - hit.at < SCANNER_CHAIN_CACHE_MS) return hit.data;
  const raw = await fetchSchwabOptionChain(
    symbol,
    contractType,
    expirationDateGte,
    expirationDateLte,
    strikePriceGte,
    strikePriceLte,
    strikeCount,
  );
  const data = raw.map(slimChainContract);
  scannerChainCache.set(key, { at: now, data });
  while (scannerChainCache.size > SCANNER_CHAIN_CACHE_MAX) {
    const oldest = [...scannerChainCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (!oldest) break;
    scannerChainCache.delete(oldest[0]);
  }
  return data;
}

function chainExpirationMatches(chainExp: string, targetExpiration: string): boolean {
  return chainExp.trim().slice(0, 10) === String(targetExpiration).trim().slice(0, 10);
}

/**
 * Auto-execution matches the journal "Debit Spread" choice: size entries/prices as a vertical debit
 * when chain+quotes resolve (same long strike as the scanner alert). Set LIVE_DEBIT_SPREAD_EXECUTION=0
 * to size single-leg from the long quote only.
 */
function liveDebitSpreadExecutionEnabled(): boolean {
  const v = process.env.LIVE_DEBIT_SPREAD_EXECUTION;
  if (v == null || v === "") return true;
  return v !== "0" && String(v).toLowerCase() !== "false";
}

/**
 * Book opens only as a quoted debit vertical (no single-leg fallback).
 * Set LIVE_OPEN_SINGLE_POSITIONS=1 to allow SINGLE when spread quote fails (legacy).
 */
function liveOpenDebitSpreadOnly(): boolean {
  const legacySingles = process.env.LIVE_OPEN_SINGLE_POSITIONS;
  if (legacySingles === "1" || String(legacySingles).toLowerCase() === "true") return false;
  const spreadOnly = process.env.LIVE_OPEN_DEBIT_SPREAD_ONLY;
  if (spreadOnly === "0" || String(spreadOnly).toLowerCase() === "false") return false;
  return true;
}

/**
 * Ordered short-leg candidates for a vertical debit (same expiry). Tries tighter wings first, then fallbacks.
 * Opening net uses long ask − short (sell) mark — see commitLiveRankedAlert.
 */
function collectDebitSpreadShortStrikeCandidates(
  contracts: OptionChainContract[],
  targetExpiration: string,
  longStrike: number,
  underlyingSpot: number,
  dir: "CALL" | "PUT",
  maxN = 8,
): OptionChainContract[] {
  const rows = contracts.filter(
    (c) => chainExpirationMatches(String(c.expirationDate), targetExpiration) && Number.isFinite(c.strikePrice),
  );
  if (rows.length === 0 || !Number.isFinite(longStrike) || longStrike <= 0 || !(underlyingSpot > 0)) return [];

  const strikes = [...new Set(rows.map((r) => r.strikePrice))].sort((a, b) => a - b);
  let spacing = Infinity;
  for (let i = 1; i < strikes.length; i++) {
    spacing = Math.min(spacing, strikes[i] - strikes[i - 1]);
  }
  if (!Number.isFinite(spacing) || spacing <= 0) spacing = underlyingSpot >= 250 ? 2.5 : 1;

  const volMinShort = Math.max(200, Math.floor(MIN_CONTRACT_VOLUME * 0.45));
  const oiMinShort = Math.max(80, Math.floor(MIN_CONTRACT_OI * 0.45));
  /** One strike step minimum — do not use % of spot (blocked SPY/QQQ $1-wide weeklies). */
  const minWingUsd = Math.min(Math.max(spacing * 0.85, 0.2), 8);
  const maxWingUsd = Math.min(Math.max(underlyingSpot * 0.055, spacing * 2.5), 40);

  const scoreLiquidity = (row: OptionChainContract) =>
    (row.volume >= volMinShort && row.openInterest >= oiMinShort ? 1_000_000 : 0) + row.volume + row.openInterest;

  const wingOf = (k: number) => (dir === "CALL" ? k - longStrike : longStrike - k);

  const sortCands = (cands: OptionChainContract[]) =>
    [...cands].sort((a, b) => {
      const wa = wingOf(a.strikePrice);
      const wb = wingOf(b.strikePrice);
      if (Math.abs(wa - wb) > 1e-9) return wa - wb;
      return scoreLiquidity(b) - scoreLiquidity(a);
    });

  const primary: OptionChainContract[] = [];
  const wide: OptionChainContract[] = [];

  if (dir === "CALL") {
    const aboveSorted = [...new Set(strikes.filter((k) => k > longStrike))].sort((a, b) => a - b);
    for (const k of aboveSorted) {
      const wing = k - longStrike;
      if (wing < minWingUsd - 1e-6) continue;
      if (wing > maxWingUsd + 1e-6) break;
      const row = rows.find((r) => r.strikePrice === k);
      if (row) primary.push(row);
    }
    for (const k of aboveSorted) {
      if (k - longStrike < spacing * 1.05 - 1e-6) continue;
      if (k - longStrike > maxWingUsd + 1e-6) continue;
      const row = rows.find((r) => r.strikePrice === k);
      if (row && !primary.some((p) => p.strikePrice === k)) wide.push(row);
    }
  } else {
    const belowSorted = [...new Set(strikes.filter((k) => k < longStrike))].sort((a, b) => b - a);
    for (const k of belowSorted) {
      const wing = longStrike - k;
      if (wing < minWingUsd - 1e-6) continue;
      if (wing > maxWingUsd + 1e-6) break;
      const row = rows.find((r) => r.strikePrice === k);
      if (row) primary.push(row);
    }
    for (const k of belowSorted) {
      if (longStrike - k < spacing * 1.05 - 1e-6) continue;
      if (longStrike - k > maxWingUsd + 1e-6) continue;
      const row = rows.find((r) => r.strikePrice === k);
      if (row && !primary.some((p) => p.strikePrice === k)) wide.push(row);
    }
  }

  const ordered = [...sortCands(primary), ...sortCands(wide)];
  const seen = new Set<number>();
  const out: OptionChainContract[] = [];
  for (const row of ordered) {
    if (seen.has(row.strikePrice)) continue;
    seen.add(row.strikePrice);
    out.push(row);
    if (out.length >= maxN) break;
  }
  return out;
}

/** @deprecated Prefer collectDebitSpreadShortStrikeCandidates when quoting; kept for single-strike callers. */
function pickDebitSpreadShortContract(
  contracts: OptionChainContract[],
  targetExpiration: string,
  longStrike: number,
  underlyingSpot: number,
  dir: "CALL" | "PUT",
): OptionChainContract | null {
  const c = collectDebitSpreadShortStrikeCandidates(contracts, targetExpiration, longStrike, underlyingSpot, dir, 1);
  return c[0] ?? null;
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
  // No positional fallback: returning the first entry can hand back a different contract's
  // quote, which would price a position off the wrong option entirely.
  return null;
}

function extractBidAskFromSchwabQuoteNode(node: any): { bid: number | null; ask: number | null } {
  if (!node || typeof node !== "object") return { bid: null, ask: null };
  const q = node.quote ?? node.regular ?? node.extended ?? node;
  const bid = toQuoteNum(q.bidPrice ?? q.bid ?? q.bid_price ?? q.bestBidPrice);
  const ask = toQuoteNum(q.askPrice ?? q.ask ?? q.ask_price ?? q.bestAskPrice);
  const outBid = Number.isFinite(bid) && bid > 0 ? bid : null;
  const outAsk = Number.isFinite(ask) && ask > 0 ? ask : null;
  return { bid: outBid, ask: outAsk };
}

/**
 * Schwab's own published mark for a quote node — this is the exact value the brokerage account uses
 * for position valuation and unrealized P/L. Marking off this (instead of our own (bid+ask)/2 mid)
 * keeps the backtest in lock-step with the live Schwab account. Returns null when Schwab omits it,
 * in which case callers fall back to the NBBO mid.
 */
function extractMarkFromSchwabQuoteNode(node: any): number | null {
  if (!node || typeof node !== "object") return null;
  const q = node.quote ?? node.regular ?? node.extended ?? node;
  const mark = toQuoteNum(q.mark ?? q.markPrice ?? q.mark_price);
  return Number.isFinite(mark) && mark > 0 ? mark : null;
}

/**
 * Real exchange/broker update time for a Schwab quote node (epoch ms), or null when absent.
 * Used to detect lagging/frozen option data so the position monitor never closes a trade on a
 * stale quote (e.g., the prior session's values replayed during the first minutes of a new day
 * before the ORB range is set and fresh option quotes resume).
 */
function extractQuoteTimeMsFromSchwabQuoteNode(node: any): number | null {
  if (!node || typeof node !== "object") return null;
  const buckets = [node.quote, node.regular, node.extended, node];
  let best = 0;
  for (const q of buckets) {
    if (!q || typeof q !== "object") continue;
    const candidates = [
      (q as any).quoteTimeInLong,
      (q as any).tradeTimeInLong,
      (q as any).quoteTime,
      (q as any).tradeTime,
    ];
    for (const c of candidates) {
      let n = Number(c);
      if (!Number.isFinite(n) || n <= 0) continue;
      // Normalize epoch seconds → ms so a seconds-valued timestamp never looks "ancient"
      // (which would otherwise mark every quote stale and silently stop all exits).
      if (n < 1e12) n *= 1000;
      if (n > best) best = n;
    }
  }
  return best > 0 ? best : null;
}

/**
 * Max age (vs the quote's own broker timestamp) before an option quote is treated as stale/frozen.
 * Stale quotes must not drive close decisions. Override with OPTION_QUOTE_MAX_AGE_MS.
 */
const OPTION_QUOTE_MAX_AGE_MS = Math.max(
  30_000,
  parseInt(process.env.OPTION_QUOTE_MAX_AGE_MS ?? "", 10) || 600_000,
);

/**
 * Fresh only when Schwab supplied a broker quote timestamp within OPTION_QUOTE_MAX_AGE_MS.
 * A missing timestamp cannot be assumed current — treating it as fresh would let a frozen or
 * prior-session quote look live.
 */
function isOptionQuoteFresh(brokerQuoteTimeMs: number | null | undefined, nowMs: number = Date.now()): boolean {
  if (brokerQuoteTimeMs == null || !Number.isFinite(brokerQuoteTimeMs) || brokerQuoteTimeMs <= 0) {
    return false;
  }
  return nowMs - brokerQuoteTimeMs <= OPTION_QUOTE_MAX_AGE_MS;
}

type SchwabLegQuote = { bid: number | null; ask: number | null; mark: number | null; quotedAtMs: number; brokerQuoteTimeMs: number | null; greeks?: SchwabQuoteGreeks | null };

/**
 * Greeks off a `/marketdata/v1/quotes` option node (Phase 17) — display/capture only.
 *
 * Pricing, repricing, and stop-loss decisions read `bid`/`ask`/`mark` only; this field is
 * additive so `delta` stops being reported as a hardcoded zero. `MIN_DELTA` remains unused:
 * making delta real is not the same as filtering on it.
 */
type SchwabQuoteGreeks = {
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  rho: number | null;
};

function extractGreeksFromSchwabQuoteNode(node: any): SchwabQuoteGreeks | null {
  if (!node || typeof node !== "object") return null;
  for (const bucket of [node.quote, node.greeks, node.regular, node]) {
    if (!bucket || typeof bucket !== "object") continue;
    const g: SchwabQuoteGreeks = {
      delta: captureNum(bucket.delta),
      gamma: captureNum(bucket.gamma),
      theta: captureNum(bucket.theta),
      vega: captureNum(bucket.vega),
      rho: captureNum(bucket.rho),
    };
    if (g.delta != null || g.gamma != null || g.theta != null || g.vega != null) return g;
  }
  return null;
}

/** Batch Schwab option NBBO — single snapshot for all legs (module scope: backfill + live). */
async function fetchSchwabOptionQuotesBatch(
  occTickers: string[],
): Promise<Map<string, SchwabLegQuote>> {
  const out = new Map<string, SchwabLegQuote>();
  const unique = [...new Set(occTickers.map((t) => String(t ?? "").trim()).filter(Boolean))];
  if (unique.length === 0) return out;

  const pairs = unique
    .map((occ) => ({ occ, schwab: occToSchwabOptionSymbol(occ) }))
    .filter((p): p is { occ: string; schwab: string } => !!p.schwab);

  const CHUNK = 24;
  for (let i = 0; i < pairs.length; i += CHUNK) {
    const chunk = pairs.slice(i, i + CHUNK);
    const quotedAtMs = Date.now();
    const symbols = chunk.map((p) => p.schwab).join(",");
    const json = await fetchSchwabJsonAnyUser(
      `/marketdata/v1/quotes?symbols=${encodeURIComponent(symbols)}`,
    );
    if (!json) continue;
    for (const { occ, schwab } of chunk) {
      const entry = findSchwabQuotesPayloadEntry(json, schwab);
      const { bid, ask } = extractBidAskFromSchwabQuoteNode(entry);
      const mark = extractMarkFromSchwabQuoteNode(entry);
      if (bid == null && ask == null && mark == null) continue;
      const brokerQuoteTimeMs = extractQuoteTimeMsFromSchwabQuoteNode(entry);
      out.set(occ, {
        bid,
        ask,
        mark,
        quotedAtMs,
        brokerQuoteTimeMs,
        greeks: extractGreeksFromSchwabQuoteNode(entry),
      });
    }
  }
  return out;
}

/** Quote debit spread for alert emit + commit + backfill. */
/**
 * The short leg of a committed debit spread (Phase 18) — capture only.
 *
 * Only `spreadCommitShortK` was ever persisted, which made the risk actually taken on a
 * vertical unreconstructable after the fact. Recording the wing does not change how it is
 * chosen: the selection loop below is untouched.
 */
type SpreadShortLegCapture = {
  occSymbol: string;
  strikePrice: number;
  contract: OptionChainContractCapture | null;
  impliedVolatility: number | null;
  gamma: number | null;
  volume: number | null;
  openInterest: number | null;
  quoteBid: number | null;
  quoteAsk: number | null;
  quoteMark: number | null;
};

async function quoteDebitSpreadForAlert(trade: {
  symbol: string;
  strikePrice: string | number;
  expirationDate: string;
  optionType: string;
  stockPrice?: string | number;
  premium?: string | number;
  shortStrikePrice?: string | number;
}): Promise<{
  usedDebitSpread: boolean;
  netDebitQuoted: number | null;
  /** Mid−mid spread at quote time. */
  netDebitMid: number | null;
  /** Thinkorswim position mark: long mark − short mark. This is the buy limit. */
  tosMark: number | null;
  spreadCommitShortK: number | null;
  spreadCommitExpiry: string | null;
  /** Capture only (Phase 18) — the short wing that previously survived as a bare strike. */
  shortLegCapture: SpreadShortLegCapture | null;
}> {
  const strikeNum = parseFloat(String(trade.strikePrice));
  const expiry = String(trade.expirationDate ?? "").trim();
  const optionType = (
    String(trade.optionType ?? "").toUpperCase().startsWith("C") ? "CALL" : "PUT"
  ) as "CALL" | "PUT";
  let usedDebitSpread = false;
  let spreadCommitShortK: number | null = null;
  let spreadCommitExpiry: string | null = null;
  let netDebitQuoted: number | null = null;
  let netDebitMid: number | null = null;
  let tosMark: number | null = null;
  let shortLegCapture: SpreadShortLegCapture | null = null;

  if (!liveDebitSpreadExecutionEnabled() || !Number.isFinite(strikeNum) || strikeNum <= 0 || !expiry) {
    return { usedDebitSpread, netDebitQuoted, netDebitMid, tosMark, spreadCommitShortK, spreadCommitExpiry, shortLegCapture };
  }

  try {
    const spotFallback = parseFloat(String(trade.stockPrice));
    const { expGte, expLte } = getSnapshotExpirationRange();
    const chain = await fetchScannerOptionChain(
      trade.symbol,
      optionType === "CALL" ? "call" : "put",
      expGte,
      expLte,
      undefined,
      undefined,
      SPREAD_QUOTE_STRIKE_COUNT,
    );
    // The underlying spot must be real. Substituting the strike puts the spread at the money by
    // definition and silently selects the wrong short wing.
    if (!Number.isFinite(spotFallback) || spotFallback <= 0) {
      console.warn(`SPREAD_QUOTE_DATA_UNAVAILABLE symbol=${trade.symbol} missing=stock_price`);
      return { usedDebitSpread, netDebitQuoted, netDebitMid, tosMark, spreadCommitShortK, spreadCommitExpiry, shortLegCapture };
    }
    const spot = spotFallback;
    const shortLegCandidates = collectDebitSpreadShortStrikeCandidates(
      chain,
      expiry,
      strikeNum,
      spot,
      optionType,
      8,
    );
    const alertShortK = parseFloat(String(trade.shortStrikePrice ?? ""));
    let orderedShorts = [...shortLegCandidates];
    if (Number.isFinite(alertShortK) && alertShortK > 0 && Math.abs(alertShortK - strikeNum) > 1e-6) {
      const alertFirst = orderedShorts.filter((c) => Math.abs(c.strikePrice - alertShortK) < 1e-6);
      const rest = orderedShorts.filter((c) => Math.abs(c.strikePrice - alertShortK) >= 1e-6);
      if (alertFirst.length === 0) {
        orderedShorts = [{ strikePrice: alertShortK } as OptionChainContract, ...rest];
      } else {
        orderedShorts = [...alertFirst, ...rest];
      }
    }

    const longOcc = buildOccTicker(trade.symbol, strikeNum, expiry, optionType);
    const shortOccs = orderedShorts
      .filter((c) => Number.isFinite(c.strikePrice) && Math.abs(c.strikePrice - strikeNum) > 1e-6)
      .map((c) => buildOccTicker(trade.symbol, c.strikePrice, expiry, optionType));
    const quoteMap = await fetchSchwabOptionQuotesBatch([longOcc, ...shortOccs]);
    const longLegQ = quoteMap.get(longOcc) ?? null;

    for (const shortPick of orderedShorts) {
      if (!Number.isFinite(shortPick.strikePrice) || Math.abs(shortPick.strikePrice - strikeNum) <= 1e-6) {
        continue;
      }
      const shortK = shortPick.strikePrice;
      const occShort = buildOccTicker(trade.symbol, shortK, expiry, optionType);
      const shortLegQ = quoteMap.get(occShort) ?? null;
      const nd = debitSpreadNaturalNet(longLegQ, shortLegQ);
      const mid = debitSpreadMidNet(longLegQ, shortLegQ);
      const tos = debitSpreadLiveMark(longLegQ, shortLegQ);
      const openOk = validateSpreadOpenQuote({
        naturalNet: nd,
        midNet: mid,
        minPremium: LIVE_SPREAD_MIN_NET_DEBIT,
      });
      if (openOk.ok && tos != null && tos > 0) {
        netDebitQuoted = openOk.naturalNet;
        netDebitMid = openOk.midNet;
        tosMark = tos;
        usedDebitSpread = true;
        spreadCommitShortK = shortK;
        spreadCommitExpiry = expiry;
        shortLegCapture = {
          occSymbol: occShort,
          strikePrice: shortK,
          contract: shortPick.capture ?? null,
          impliedVolatility: Number.isFinite(shortPick.impliedVolatility) ? shortPick.impliedVolatility : null,
          gamma: Number.isFinite(shortPick.gamma) ? shortPick.gamma : null,
          volume: Number.isFinite(shortPick.volume) ? shortPick.volume : null,
          openInterest: Number.isFinite(shortPick.openInterest) ? shortPick.openInterest : null,
          quoteBid: captureNum((shortLegQ as any)?.bid),
          quoteAsk: captureNum((shortLegQ as any)?.ask),
          quoteMark: captureNum((shortLegQ as any)?.mark),
        };
        break;
      }
    }
    if (!usedDebitSpread && orderedShorts.length > 0) {
      console.warn(
        `DEBIT_SPREAD_QUOTE_FAIL symbol=${trade.symbol} long=${strikeNum} expiry=${expiry} tried_shorts=${shortLegCandidates.map((c) => c.strikePrice).join(",")}`,
      );
    }
  } catch (e) {
    console.warn(`DEBIT_SPREAD_SETUP_SKIP symbol=${trade?.symbol}: ${(e as Error).message}`);
  }

  return { usedDebitSpread, netDebitQuoted, netDebitMid, tosMark, spreadCommitShortK, spreadCommitExpiry, shortLegCapture };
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
async function enrichContractGammaFromQuotes(
  symbol: string,
  optionType: "CALL" | "PUT",
  contracts: OptionChainContract[],
  limit = 12,
): Promise<void> {
  const needGamma = contracts
    .filter((c) => !Number.isFinite(c.gamma) || c.gamma < COND_GAMMA_MIN)
    .sort((a, b) => b.volume * b.premium - a.volume * a.premium)
    .slice(0, limit);
  if (needGamma.length === 0) return;
  await Promise.all(
    needGamma.map(async (c) => {
      try {
        const occ = buildOccTicker(symbol, c.strikePrice, c.expirationDate, optionType);
        const gQ = await fetchSchwabOptionGammaFromQuotes(occ);
        if (gQ != null && Number.isFinite(gQ) && gQ > 0) c.gamma = gQ;
      } catch {
        /* non-fatal */
      }
    }),
  );
}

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

// Find the adjacent spread wing strike (never skip to a distant strike from allStrikes union).
function nearestStrikeAbove(strikes: number[], price: number, symbol: string): number {
  const sorted = [...strikes].filter((s) => s > price).sort((a, b) => a - b);
  if (sorted.length) return sorted[0];
  const inc = STRIKE_INCREMENT[symbol] ?? 1;
  return Math.ceil((price + 0.001) / inc) * inc;
}

function nearestStrikeBelow(strikes: number[], price: number, symbol: string): number {
  const sorted = [...strikes].filter((s) => s < price).sort((a, b) => b - a);
  if (sorted.length) return sorted[0];
  const inc = STRIKE_INCREMENT[symbol] ?? 1;
  return Math.floor((price - 0.001) / inc) * inc;
}

/** Load sorted strikes for one expiry (cache → on-demand Schwab chain). */
async function getStrikesForSymbolExpiry(symbol: string, expiry: string): Promise<number[]> {
  await ensureContractCacheForSymbol(symbol);
  const sym = symbol.toUpperCase();
  let list = contractCache[sym]?.strikesByExpiry?.[expiry] ?? [];
  if (list.length >= 2) return list;

  try {
    const params = new URLSearchParams({
      symbol: sym,
      contractType: "ALL",
      fromDate: expiry,
      toDate: expiry,
      strikeCount: "100",
      includeQuotes: "FALSE",
      strategy: "SINGLE",
    });
    const json = await fetchSchwabJsonAnyUser(`/marketdata/v1/chains?${params.toString()}`);
    const strikes = new Set<number>();
    for (const map of [json?.callExpDateMap, json?.putExpDateMap]) {
      if (!map || typeof map !== "object") continue;
      for (const [expKey, byStrike] of Object.entries(map as Record<string, unknown>)) {
        if (!String(expKey).startsWith(expiry)) continue;
        for (const k of Object.keys((byStrike ?? {}) as Record<string, unknown>)) {
          const s = Number(k);
          if (Number.isFinite(s) && s > 0) strikes.add(s);
        }
      }
    }
    list = [...strikes].sort((a, b) => a - b);
    if (list.length && contractCache[sym]) {
      contractCache[sym].strikesByExpiry[expiry] = list;
      if (!contractCache[sym].expiries.includes(expiry)) {
        contractCache[sym].expiries = [...contractCache[sym].expiries, expiry].sort();
      }
    }
  } catch (e) {
    console.warn(`getStrikesForSymbolExpiry ${sym} ${expiry}: ${String(e)}`);
  }
  return list;
}

// Find the next real strike above `price` for spread legs
function getStrikeAbove(symbol: string, price: number, expiry?: string): number {
  const cache = contractCache[symbol];
  const inc = STRIKE_INCREMENT[symbol] ?? 1;
  if (expiry) {
    const forExp = cache?.strikesByExpiry?.[expiry];
    if (forExp?.length) return nearestStrikeAbove(forExp, price, symbol);
  }
  const all = cache?.allStrikes ?? [];
  if (all.length && !expiry) {
    const above = all.filter((s) => s > price);
    if (above.length) return above[0];
  }
  return Math.ceil((price + 0.001) / inc) * inc;
}

function getStrikeBelow(symbol: string, price: number, expiry?: string): number {
  const cache = contractCache[symbol];
  const inc = STRIKE_INCREMENT[symbol] ?? 1;
  if (expiry) {
    const forExp = cache?.strikesByExpiry?.[expiry];
    if (forExp?.length) return nearestStrikeBelow(forExp, price, symbol);
  }
  const all = cache?.allStrikes ?? [];
  if (all.length && !expiry) {
    const below = all.filter((s) => s < price);
    if (below.length) return below[below.length - 1];
  }
  return Math.floor((price - 0.001) / inc) * inc;
}

/** Debit spread legs — same selection as GET /api/options-chain strategy card (not scanner chain resolver). */
function resolveDisplayDebitSpreadLegs(
  symbol: string,
  longStrike: number,
  optionType: "CALL" | "PUT",
): { longStrike: number; shortStrike: number; expiry: string } {
  const isBullish = optionType === "CALL";
  const debitExpiry = getExpiryNearDays(symbol, 21);
  const shortStrike = isBullish
    ? getStrikeAbove(symbol, longStrike, debitExpiry)
    : getStrikeBelow(symbol, longStrike, debitExpiry);
  return { longStrike, shortStrike, expiry: debitExpiry };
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
  // A missing SPY price must not be read as a −100% move, which would force PUT on every trade.
  const spy = livePrices["SPY"];
  if (Number.isFinite(spy) && spy > 0 && sessionOpenSPY != null && sessionOpenSPY > 0) {
    const spyMove = (spy - sessionOpenSPY) / sessionOpenSPY;
    if (spyMove > 0.0005) return "CALL";
    if (spyMove < -0.0005) return "PUT";
  }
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

/** Calendar session date (YYYY-MM-DD) in America/New_York for a timestamp. */
function toEtYmd(value: string | Date | null | undefined): string | null {
  if (value == null || value === "") return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const yyyy = parts.find((p) => p.type === "year")?.value;
  const mm = parts.find((p) => p.type === "month")?.value;
  const dd = parts.find((p) => p.type === "day")?.value;
  if (!yyyy || !mm || !dd) return null;
  return `${yyyy}-${mm}-${dd}`;
}

/** Session row for $ P&L: only closed trades, on exit day ET (never entry-day unrealized). */
function sessionDateForPositionPnl(p: {
  status?: string | null;
  tradeDate?: string | null;
  exitTime?: string | Date | null;
  entryTime?: string | Date | null;
}): string | null {
  const status = String(p.status ?? "").toUpperCase();
  if (status !== "CLOSED") return null;
  const exitYmd = toEtYmd(p.exitTime);
  if (exitYmd) return exitYmd;
  return String(p.tradeDate ?? "").trim() || toEtYmd(p.entryTime);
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
  const pnlByTradeDate: Record<string, number> = {};
  for (const p of positions) {
    const entrySession =
      String(p.tradeDate ?? "").trim() || toEtYmd(p.entryTime) || "";
    if (entrySession) {
      investedByTradeDate[entrySession] =
        (investedByTradeDate[entrySession] ?? 0) + investAtEntry(p);
    }
    const pnlSession = sessionDateForPositionPnl(p);
    if (!pnlSession) continue;
    pnlByTradeDate[pnlSession] = (pnlByTradeDate[pnlSession] ?? 0) + dollarPnl(p);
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
    pnlByTradeDate,
  };
}

/** Calendar shift for YYYY-MM-DD strings (UTC midnight stepping; stable vs server local TZ). */
function addCalendarDaysToIsoYmd(ymd: string, deltaDays: number): string {
  const [y, mo, d] = ymd.split("-").map((x) => parseInt(x, 10));
  if (!Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(d)) return ymd;
  const shifted = new Date(Date.UTC(y, mo - 1, d) + deltaDays * 86400000);
  const yy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

// Date to fetch ORB bars — use last NYSE trading day (weekends + holidays + before 9:30 ET).
function getOrbFetchDate(): string {
  const et = getEtClockParts();
  const beforeOpen = et.totalMinutes < 9 * 60 + 30;
  if (!isNyseTradingDayYmd(et.ymd) || beforeOpen) {
    return previousNyseTradingDayYmd(et.ymd);
  }
  return et.ymd;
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
  /** When set: candle end time (ms). Used to drop stale history when the API omits recent bars. */
  barEndMs?: number;
  /** Capture only (Phase 15) — breakout candle body/volume. No signal logic reads these. */
  open?: number;
  volume?: number;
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

const closedFiveMinBarCache: Record<string, { bar: FiveMinBar; ts: number }> = {};
/** Closed 5m bar only changes every 5m — cache to avoid 24h history pulls each scanner tick. */
const FIVE_MIN_BAR_CACHE_MS = 4 * 60 * 1000;

async function getLastFiveMinuteBar(symbol: string): Promise<FiveMinBar | null> {
  const bars = await getRecentFiveMinuteBars(symbol, 420);
  const last = bars[bars.length - 1];
  if (!last) return null;
  const FIVE_MIN_MS = 5 * 60 * 1000;
  return {
    close: last.close,
    high: last.high,
    low: last.low,
    barEndMs: last.t + FIVE_MIN_MS,
    ...(last.open != null && Number.isFinite(last.open) ? { open: last.open } : {}),
    ...(Number.isFinite(last.volume) ? { volume: last.volume } : {}),
  };
}

const SIDEWAYS_RANGE_MAX = 0.01; // <1% range over recent window
const SIDEWAYS_VWAP_DIST_MAX = 0.004; // within 0.4% of VWAP
const SIDEWAYS_ORB_BREAK_MAX = 0.003; // no >0.3% strong breakout
// Sideways guard should align with A-tier handling so quality is preserved
// without choking the ranking / emit stages.
const SIDEWAYS_MIN_SCORE = 68;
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

function pruneLiveEmitMemory(nowMs: number = Date.now()): void {
  const emitMaxAge = ALERT_COOLDOWN_MS * 2;
  for (const [k, ts] of lastEmitAtByCooldownKey) {
    if (nowMs - ts > emitMaxAge) lastEmitAtByCooldownKey.delete(k);
  }
  if (lastEmitBarEndByCooldownKey.size > SYMBOLS.length * 2 + 8) {
    lastEmitBarEndByCooldownKey.clear();
  }
  if (sidewaysBySymbolCache.size > 48) {
    const sorted = [...sidewaysBySymbolCache.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
    for (let i = 0; i < sorted.length - 32; i++) sidewaysBySymbolCache.delete(sorted[i]![0]);
  }
  for (const [sym, row] of Object.entries(closedFiveMinBarCache)) {
    if (nowMs - row.ts > FIVE_MIN_BAR_CACHE_MS * 2) delete closedFiveMinBarCache[sym];
  }
  for (const [k, row] of scannerChainCache) {
    if (nowMs - row.at > SCANNER_CHAIN_CACHE_MS * 3) scannerChainCache.delete(k);
  }
}

const recentFiveMinBarsCache = new Map<string, { at: number; bars: FiveMinBarExt[] }>();
const RECENT_FIVE_MIN_BARS_CACHE_MS = 45_000;

async function getRecentFiveMinuteBars(symbol: string, lookbackMinutes = 60): Promise<FiveMinBarExt[]> {
  const normalizedSymbol = String(symbol ?? "").trim().toUpperCase();
  if (!normalizedSymbol) return [];
  const end = Date.now();
  const cacheKey = `${normalizedSymbol}_${lookbackMinutes}`;
  const cached = recentFiveMinBarsCache.get(cacheKey);
  if (cached && end - cached.at < RECENT_FIVE_MIN_BARS_CACHE_MS) return cached.bars;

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
    open?: number;
    o?: number;
    volume?: number;
    v?: number;
  }> | undefined;
  if (!bars?.length) return [];
  const cutoff = end - lookbackMinutes * 60_000;
  const out = bars
    .map((b) => {
      const open = Number(b.open ?? b.o);
      return {
        t: normalizeSchwabCandleTimeMs(Number(b.datetime ?? b.t ?? 0)),
        close: Number(b.close ?? b.c),
        high: Number(b.high ?? b.h),
        low: Number(b.low ?? b.l),
        volume: Number(b.volume ?? b.v ?? 0),
        ...(Number.isFinite(open) ? { open } : {}),
      };
    })
    .filter((b) => Number.isFinite(b.t) && b.t >= cutoff && b.t < end - 5 * 60_000)
    .filter((b) => Number.isFinite(b.close) && Number.isFinite(b.high) && Number.isFinite(b.low))
    .sort((a, b) => a.t - b.t);
  recentFiveMinBarsCache.set(cacheKey, { at: end, bars: out });
  if (recentFiveMinBarsCache.size > 160) {
    const oldest = [...recentFiveMinBarsCache.entries()].sort((a, b) => a[1].at - b[1].at);
    for (let i = 0; i < oldest.length - 140; i++) recentFiveMinBarsCache.delete(oldest[i]![0]);
  }
  return out;
}

/**
 * Earliest 5-minute bar today that starts at or after 9:45 ET and closes outside the ORB.
 * That first close is the alert, whether it prints at 9:50 or later, until 11:30 AM ET.
 */
function firstPostOrbCloseBreak(
  bars: FiveMinBarExt[],
  orbHigh: number,
  orbLow: number,
  etDate: string,
): { callStartMs: number | null; putStartMs: number | null } {
  let callStartMs: number | null = null;
  let putStartMs: number | null = null;
  for (const b of bars) {
    if (getEtClockParts(new Date(b.t)).ymd !== etDate) continue;
    const { hour, minute } = getEtHourMinute(b.t);
    if (hour < 9 || (hour === 9 && minute < 45)) continue;
    if (callStartMs == null && b.close > orbHigh) callStartMs = b.t;
    if (putStartMs == null && b.close < orbLow) putStartMs = b.t;
    if (callStartMs != null && putStartMs != null) break;
  }
  return { callStartMs, putStartMs };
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

async function evaluateSidewaysPreTradeFilter(params: {
  trade: {
    symbol: string;
    optionType: string;
    stockPrice: string | number;
    openingHigh: string | number;
    openingLow: string | number;
  };
  score: number;
}): Promise<{ blocked: boolean; reason?: string; marketCondition: "SIDEWAYS" | "TRENDING" }> {
  const { trade, score } = params;
  /** Sideways veto — ON by default (set LIVE_SIDEWAYS_EMIT_GUARD=0 to disable). */
  if (process.env.LIVE_SIDEWAYS_EMIT_GUARD === "0") {
    return { blocked: false, marketCondition: "TRENDING" };
  }

  const snap = await isSidewaysMarket(trade.symbol);
  if (snap.marketCondition !== "SIDEWAYS") return { blocked: false, marketCondition: "TRENDING" };

  const block = (reason: string): { blocked: boolean; reason: string; marketCondition: "SIDEWAYS" } => ({
    blocked: true,
    reason,
    marketCondition: "SIDEWAYS",
  });

  if (score < SIDEWAYS_MIN_SCORE) {
    return block("sideways_min_score");
  }

  const ext = orbExtensionPct(trade);
  if (ext < SIDEWAYS_MIN_ORB_EXTENSION) {
    return block("sideways_weak_orb_extension");
  }

  return { blocked: false, marketCondition: "SIDEWAYS" };
}

/**
 * Once per ET weekday session after the 9:30 open: clear in-memory ORB / tick / cooldown mirrors and
 * re-anchor session opens from live quotes. Serialized + DB-backed so concurrent callers cannot wipe ORB
 * after another finished locking it; persisted date aligns multiple Render instances.
 */
async function performEtSessionResetIfNeeded(): Promise<void> {
  const etDate = todayET();
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date());
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? "";
  if (["Sat", "Sun"].includes(weekday)) return;
  if (getMarketMinutesSinceOpen() < 0) return;

  const job = etSessionResetTail.then(async () => {
    try {
      if (lastSessionEtResetDate === etDate) return;

      let persisted: string | null = null;
      try {
        persisted = await getRuntimeStateValue(SESSION_ET_RESET_KEY);
      } catch (e) {
        console.warn(`ET_SESSION_RESET db read failed (non-fatal): ${String(e)}`);
      }
      if (persisted === etDate) {
        lastSessionEtResetDate = etDate;
        if (Object.keys(sessionOpenPrices).length === 0) {
          try {
            clearPendingCapitalReservations();
            sidewaysBySymbolCache.clear();
            const keptOpen = await loadSessionOpenSnapshot(etDate);
            const freshRecover = await fetchLivePrices();
            if (!keptOpen) {
              void restoreSessionOpensHeldForDay(etDate);
            }
            for (const sym of Object.keys(freshRecover)) {
              const px = freshRecover[sym];
              if (typeof px === "number" && Number.isFinite(px) && px > 0) {
                livePrices[sym] = px;
                livePriceUpdatedAt[sym] = Date.now();
              }
            }
            console.warn(
              `STARTUP_RESET_COMPLETE cold_start_db_et_match=1 et=${etDate} anchored_symbols=${Object.keys(sessionOpenPrices).length} reason=rehydrate_after_restart`,
            );
          } catch (e) {
            console.error(`STARTUP_REHYDRATE_FAILURE ${String(e)}`);
          }
        }
        await restoreOrbSnapshotFromDb(getOrbFetchDate());
        return;
      }

      clearPendingCapitalReservations();
      sidewaysBySymbolCache.clear();

      const fresh = await fetchLivePrices();
      if (getMarketMinutesSinceOpen() <= 2) {
        sessionOpenPrices = { ...fresh };
        await saveSessionOpenSnapshot(etDate);
      } else {
        void restoreSessionOpensHeldForDay(etDate);
      }
      for (const sym of Object.keys(fresh)) {
        const px = fresh[sym];
        if (typeof px === "number" && Number.isFinite(px) && px > 0) {
          livePrices[sym] = px;
          livePriceUpdatedAt[sym] = Date.now();
        }
      }

      Object.keys(lastAlertTime).forEach((k) => delete lastAlertTime[k]);
      Object.keys(lastAlertDirection).forEach((k) => delete lastAlertDirection[k]);
      lastEmitAtByCooldownKey.clear();
      lastEmitBarEndByCooldownKey.clear();
      liveEmitInFlight.clear();
      Object.keys(ticksAboveOrb).forEach((k) => delete ticksAboveOrb[k]);
      Object.keys(ticksBelowOrb).forEach((k) => delete ticksBelowOrb[k]);
      Object.keys(lockedOrbHigh).forEach((k) => delete lockedOrbHigh[k]);
      Object.keys(lockedOrbLow).forEach((k) => delete lockedOrbLow[k]);
      Object.keys(lockedOrbSchwab).forEach((k) => delete lockedOrbSchwab[k]);
      Object.keys(orbOpenHigh).forEach((k) => delete orbOpenHigh[k]);
      Object.keys(orbOpenLow).forEach((k) => delete orbOpenLow[k]);
      realOrbFetched = false;
      Object.keys(realSessHigh).forEach((k) => delete realSessHigh[k]);
      Object.keys(realSessLow).forEach((k) => delete realSessLow[k]);

      try {
        await setRuntimeStateValue(ORB_SNAPSHOT_KEY, JSON.stringify({ etDate, symbols: {} } satisfies OrbSnapshotPayload));
      } catch (e) {
        console.warn(`ORB_SNAPSHOT_CLEAR_FAIL ${String(e)}`);
      }

      try {
        await setRuntimeStateValue(SESSION_ET_RESET_KEY, etDate);
      } catch (e) {
        console.warn(`ET_SESSION_RESET db write failed (non-fatal): ${String(e)}`);
      }
      lastSessionEtResetDate = etDate;

      console.warn(
        `STARTUP_RESET_COMPLETE full_daily_reset et=${etDate} anchored_symbols=${Object.keys(sessionOpenPrices).length} path=performEtSessionReset`,
      );
    } catch (e) {
      console.error(`ET_SESSION_RESET_FAILURE ${String(e)}`);
    }
  });
  etSessionResetTail = job;
  await job;
}

function isOrbLockedSymbol(symbol: string): boolean {
  const h = lockedOrbHigh[symbol];
  const l = lockedOrbLow[symbol];
  return (
    typeof h === "number" &&
    typeof l === "number" &&
    Number.isFinite(h) &&
    Number.isFinite(l) &&
    h > 0 &&
    l > 0 &&
    h >= l
  );
}

type OrbSnapshotPayload = {
  etDate: string;
  symbols: Record<string, { high: number; low: number; schwab: true; metrics?: OrbMetrics }>;
};

/**
 * Structure of the 9:30–9:44 ET opening range (Phase 15) — capture only.
 *
 * Derived from the same 1-minute candles already fetched to lock the ORB high/low, so it
 * costs no extra API calls. `getOrbBoundsForScanner` remains the only thing the scanner
 * reads; nothing here feeds a gate.
 */
type OrbMetrics = {
  width: number;
  widthPct: number;
  volume: number;
  barCount: number;
  touchesHigh: number;
  touchesLow: number;
};

const orbMetricsBySymbol: Record<string, OrbMetrics> = {};

/** 9:30–9:44 ET. Matches the bar window used to lock the range. */
const ORB_WINDOW_MINUTES = 15;

/**
 * Consecutive closed 5m bars that held outside the ORB, from already-cached bars only.
 *
 * Returns null when this symbol's bars are not in cache — this runs inside the scan loop,
 * so it must never trigger a price-history fetch and slow the tick or burn rate limit.
 */
function countCachedBarsOutsideOrb(
  symbol: string,
  isCall: boolean,
  orbHigh: number,
  orbLow: number,
): number | null {
  let bars: FiveMinBarExt[] | null = null;
  for (const [key, row] of recentFiveMinBarsCache) {
    if (key.startsWith(`${symbol.toUpperCase()}_`)) {
      bars = row.bars;
      break;
    }
  }
  if (!bars || bars.length === 0) return null;
  let streak = 0;
  for (let i = bars.length - 1; i >= 0; i--) {
    const c = bars[i]!.close;
    const outside = isCall ? c > orbHigh : c < orbLow;
    if (!outside) break;
    streak++;
  }
  return streak;
}

/** A bar "touches" an extreme when it comes within 5% of the range's width of it. */
function computeOrbMetrics(
  bars: Array<{ high: number; low: number; volume: number }>,
  high: number,
  low: number,
): OrbMetrics | null {
  if (bars.length === 0 || !(high > 0) || !(low > 0) || high < low) return null;
  const width = high - low;
  const mid = (high + low) / 2;
  const eps = width * 0.05;
  let touchesHigh = 0;
  let touchesLow = 0;
  let volume = 0;
  for (const b of bars) {
    if (Number.isFinite(b.high) && b.high >= high - eps) touchesHigh++;
    if (Number.isFinite(b.low) && b.low <= low + eps) touchesLow++;
    if (Number.isFinite(b.volume) && b.volume > 0) volume += b.volume;
  }
  return {
    width,
    widthPct: mid > 0 ? (width / mid) * 100 : 0,
    volume,
    barCount: bars.length,
    touchesHigh,
    touchesLow,
  };
}

function isSchwabOrbLocked(symbol: string): boolean {
  return lockedOrbSchwab[symbol] === true && isOrbLockedSymbol(symbol);
}

function applyOrbBounds(symbol: string, high: number, low: number, fromSchwab = false): void {
  if (!Number.isFinite(high) || !Number.isFinite(low) || high <= 0 || low <= 0 || high < low) return;
  lockedOrbHigh[symbol] = high;
  lockedOrbLow[symbol] = low;
  if (fromSchwab) lockedOrbSchwab[symbol] = true;
}

async function restoreOrbSnapshotFromDb(etDate: string): Promise<number> {
  try {
    const raw = await getRuntimeStateValue(ORB_SNAPSHOT_KEY);
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as OrbSnapshotPayload;
    if (parsed.etDate !== etDate || !parsed.symbols) return 0;
    let n = 0;
    for (const [sym, bounds] of Object.entries(parsed.symbols)) {
      if (!bounds || bounds.schwab !== true) continue;
      if (!Number.isFinite(bounds.high) || !Number.isFinite(bounds.low)) continue;
      if (bounds.high <= 0 || bounds.low <= 0 || bounds.high < bounds.low) continue;
      applyOrbBounds(sym, bounds.high, bounds.low, true);
      if (bounds.metrics) orbMetricsBySymbol[sym] = bounds.metrics;
      n++;
    }
    if (n > 0) {
      console.warn(`ORB_RESTORE from_db et=${etDate} symbols=${n}`);
    }
    return n;
  } catch (e) {
    console.warn(`ORB_RESTORE_FAIL ${String(e)}`);
    return 0;
  }
}

let lastOrbPersistAt = 0;
async function persistOrbSnapshotToDb(etDate: string, force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - lastOrbPersistAt < 30_000) return;
  const symbols: OrbSnapshotPayload["symbols"] = {};
  for (const s of SYMBOLS) {
    if (!isSchwabOrbLocked(s)) continue;
    symbols[s] = {
      high: lockedOrbHigh[s]!,
      low: lockedOrbLow[s]!,
      schwab: true,
      ...(orbMetricsBySymbol[s] ? { metrics: orbMetricsBySymbol[s] } : {}),
    };
  }
  if (Object.keys(symbols).length === 0) return;
  try {
    const payload: OrbSnapshotPayload = { etDate, symbols };
    await setRuntimeStateValue(ORB_SNAPSHOT_KEY, JSON.stringify(payload));
    lastOrbPersistAt = now;
  } catch (e) {
    console.warn(`ORB_PERSIST_FAIL ${String(e)}`);
  }
}

/** Rehydrate in-memory ORB from DB only (fast — safe on HTTP hot paths). */
async function restoreOrbBoundsFast(etDate: string): Promise<number> {
  return restoreOrbSnapshotFromDb(etDate);
}

let orbSchwabFetchTail: Promise<void> = Promise.resolve();
let lastFullOrbSchwabSweepAt = 0;

/** Background Schwab ORB lock — rate-limited; never block orb-status / scanner on full 80-symbol sweep. */
function scheduleOrbSchwabHydration(etDate: string, maxSymbols = 10): void {
  const locked = SYMBOLS.filter((s) => isSchwabOrbLocked(s)).length;
  if (locked >= SYMBOLS.length) return;
  const now = Date.now();
  const fullSweepDue = now - lastFullOrbSchwabSweepAt > 90_000;
  const batchCap = fullSweepDue ? SYMBOLS.length : maxSymbols;
  orbSchwabFetchTail = orbSchwabFetchTail.then(async () => {
    try {
      const mins = getMarketMinutesSinceOpen();
      if (mins < 15) return;
      const added = await fetchAndLockRealOrb(batchCap);
      if (added > 0 || fullSweepDue) {
        await persistOrbSnapshotToDb(etDate, added > 0);
      }
      if (fullSweepDue) lastFullOrbSchwabSweepAt = Date.now();
    } catch (e) {
      console.warn(`ORB_SCHWAB_HYDRATE_FAIL ${String(e)}`);
    }
  });
}

/** Scanner + alerts: Schwab 9:30–9:44 ET candles only — no tick/session fallbacks. */
function getOrbBoundsForScanner(symbol: string): { high: number; low: number } | null {
  if (!isSchwabOrbLocked(symbol)) return null;
  return { high: lockedOrbHigh[symbol]!, low: lockedOrbLow[symbol]! };
}

async function fetchSchwabOpeningRangeHlForTracker(symbol: string, etDate: string): Promise<{ high: number; low: number } | null> {
  try {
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
    if (!candles?.length) return null;
    const orbBars = candles.filter((b: any) => {
      const tms = normalizeSchwabCandleTimeMs(Number(b.datetime ?? b.t ?? 0));
      if (!Number.isFinite(tms)) return false;
      const { hour, minute } = getEtHourMinute(tms);
      return hour === 9 && minute >= 30 && minute < 45;
    });
    if (orbBars.length === 0) return null;
    const orbH = Math.max(...orbBars.map((b: any) => Number(b.high ?? b.h)));
    const orbL = Math.min(...orbBars.map((b: any) => Number(b.low ?? b.l)));
    if (!Number.isFinite(orbH) || !Number.isFinite(orbL) || orbL <= 0 || orbH <= 0 || orbH < orbL) return null;
    return { high: orbH, low: orbL };
  } catch {
    return null;
  }
}

async function resolveOrbBoundsForOrbTracker(symbol: string, etDate: string): Promise<{ high: number; low: number } | null> {
  if (isSchwabOrbLocked(symbol)) {
    return { high: lockedOrbHigh[symbol]!, low: lockedOrbLow[symbol]! };
  }
  const schwab = await fetchSchwabOpeningRangeHlForTracker(symbol, etDate);
  if (schwab) {
    applyOrbBounds(symbol, schwab.high, schwab.low, true);
    void persistOrbSnapshotToDb(etDate);
    return schwab;
  }
  return null;
}

async function fetchAndLockRealOrb(maxSymbols = SYMBOLS.length): Promise<number> {
  const etDate = getOrbFetchDate();
  const start = etWallTimeToUtcMs(etDate, 9, 25);
  const end = etWallTimeToUtcMs(etDate, 10, 35);
  let locked = 0;
  let attempted = 0;
  for (const symbol of SYMBOLS) {
    if (locked >= maxSymbols) break;
    if (isSchwabOrbLocked(symbol)) continue;
    if (lockedOrbSchwab[symbol]) continue;
    attempted++;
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
      const candles = (data?.candles ?? data?.results) as Array<{ datetime?: number; t?: number; high?: number; h?: number; low?: number; l?: number; volume?: number; v?: number }> | undefined;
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
        if (
          Number.isFinite(orbH) &&
          Number.isFinite(orbL) &&
          orbH > 0 &&
          orbL > 0 &&
          orbL <= orbH
        ) {
          applyOrbBounds(symbol, orbH, orbL, true);
          const metrics = computeOrbMetrics(
            orbBars.map((b: any) => ({
              high: Number(b.high ?? b.h),
              low: Number(b.low ?? b.l),
              volume: Number(b.volume ?? b.v ?? 0),
            })),
            orbH,
            orbL,
          );
          if (metrics) orbMetricsBySymbol[symbol] = metrics;
          locked++;
        }
      }
      await sleep(150);
    } catch {}
  }
  if (locked > 0) {
    void persistOrbSnapshotToDb(etDate);
  }
  if (attempted > 0 && locked === 0) {
    console.warn(`ORB_SCHWAB_BATCH attempted=${attempted} locked=0 et=${etDate}`);
  }
  return locked;
}

async function updateRealPriceState(): Promise<void> {
  const minutesSinceOpen = getMarketMinutesSinceOpen();
  if (minutesSinceOpen < 0) return;

  await performEtSessionResetIfNeeded();
  const etDate = getOrbFetchDate();
  if (Object.keys(sessionOpenPrices).length === 0 && minutesSinceOpen > 2) {
    await restoreSessionOpensHeldForDay(etDate);
  }
  await restoreOrbBoundsFast(etDate);

  const prices = await fetchLivePrices();

  const inOpeningRangeWindow =
    typeof minutesSinceOpen === "number" &&
    Number.isFinite(minutesSinceOpen) &&
    minutesSinceOpen >= 0 &&
    minutesSinceOpen <= 14;

  for (const symbol of SYMBOLS) {
    const price = prices[symbol];
    const open = sessionOpenPrices[symbol];
    if (!price || !open) continue;

    // Track session high/low from real prices
    realSessHigh[symbol] = Math.max(realSessHigh[symbol] ?? open, price);
    realSessLow[symbol]  = Math.min(realSessLow[symbol] ?? open, price);

    if (
      inOpeningRangeWindow &&
      typeof price === "number" &&
      typeof open === "number" &&
      Number.isFinite(price) &&
      Number.isFinite(open) &&
      price > 0 &&
      open > 0
    ) {
      if (orbOpenHigh[symbol] === undefined) {
        orbOpenHigh[symbol] = price;
        orbOpenLow[symbol] = price;
      } else {
        orbOpenHigh[symbol] = Math.max(orbOpenHigh[symbol]!, price);
        orbOpenLow[symbol] = Math.min(orbOpenLow[symbol]!, price);
      }
    }
  }

  // Lock ORB from Schwab 9:30–9:44 ET candles only.
  if (minutesSinceOpen >= 15) {
    await fetchAndLockRealOrb(8);
    const lockedCount = SYMBOLS.filter((s) => isSchwabOrbLocked(s)).length;
    realOrbFetched = lockedCount >= SYMBOLS.length;
    const sig = `${lockedCount}`;
    const tNow = Date.now();
    if (sig !== lastOrbLockLogged.sig || tNow - lastOrbLockLogged.t > 120_000) {
      lastOrbLockLogged = { t: tNow, sig };
      console.warn(`ORB_LOCK locked=${lockedCount}/${SYMBOLS.length}`);
    }
    void persistOrbSnapshotToDb(etDate);
    scheduleOrbSchwabHydration(etDate, 12);
  }

  // Update consecutive-tick breakout counters from real prices
  for (const symbol of SYMBOLS) {
    const orbH = lockedOrbHigh[symbol];
    const orbL = lockedOrbLow[symbol];
    const p = prices[symbol];
    if (!isSchwabOrbLocked(symbol) || !p) continue;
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
// ---------------------------------------------------------------------------

// Quality thresholds — compromise between strict backtest settings and the
// more active behavior you liked this morning.
const MIN_DELTA        = 0.40;
/** 1–28 days. Same-day options stay blocked in the zero_dte check. Tomorrow’s expiration is where the volume is. */
const MIN_DTE          = 1;
const MAX_DTE          = 28;
/** 80% so a liquid breakout is not thrown out. HOOD was ~76% and SPCX ~63% on Oct 29. Names over 80% still fail. */
const MAX_IV           = 0.80;
const MIN_PREMIUM      = COND_MIN_PREMIUM;
const MIN_PREMIUM_RELAXED = COND_MIN_PREMIUM;
const PREFERRED_MAX_PREMIUM = 2.50;
const MAX_PREMIUM      = 5.00;
const MIN_CONTRACT_VOLUME = COND_VOL_OI_MIN_ABS_VOL;
const MIN_CONTRACT_OI = COND_VOL_OI_MIN_ABS_OI;
/** 0–3% from the stock. The strike the stock just crossed is allowed. */
const MIN_ATM_DISTANCE = 0;
const MAX_ATM_DISTANCE = 0.03;
const MIN_STOCK_PRICE  = 25.00;
const MIN_BREAKOUT_PCT = 0.005;
let lastScannerCycleAt = 0;
/** Last scan pipeline tally — exposed on /api/debug/scanner so we can see why alerts are silent. */
let lastScannerDiag: {
  at: number;
  qualified: number;
  symbols: string;
  blocks: Record<string, number>;
} | null = null;
/** Last emit-loop rejects — why qualified symbols never become alerts. */
let lastEmitDiag: {
  at: number;
  qualified: number;
  emitted: number;
  rejects: Record<string, number>;
  detail: string[];
} | null = null;
/** Rotates which symbol is processed first each scan so `SYMBOLS` order does not always favor the front of the list. */
let scannerSymbolOrderRotation = 0;
/** When admin archives alerts via /api/trades/clear — used to block stale/synthetic bar replay. */
let lastLiveAlertsClearAtMs = 0;
/** After clear, do not use spot-only synthetic "bar" for this long (stops immediate duplicate junk emits). */
const POST_CLEAR_SYNTHETIC_BAR_BLOCK_MS = 15 * 60 * 1000;

// ── MARKET REGIME DETECTOR ──────────────────────────────────────────────────
// Computes the average intraday drift across all priced symbols vs. session open.
// BULL  = avg > +band → only CALL alerts fire
// BEAR  = avg < -band → only PUT alerts fire
// NEUTRAL = in between → both directions allowed (band 0.5% vs old 0.2% → more time in NEUTRAL, more alerts)
const SESSION_OPEN_SNAPSHOT_KEY = "session_open_prices_v1";
let sessionOpenRestoreInFlight: Promise<void> | null = null;

async function saveSessionOpenSnapshot(etDate: string): Promise<void> {
  const prices: Record<string, number> = {};
  for (const [sym, px] of Object.entries(sessionOpenPrices)) {
    if (typeof px === "number" && px > 0) prices[sym] = px;
  }
  if (Object.keys(prices).length === 0) return;
  await setRuntimeStateValue(SESSION_OPEN_SNAPSHOT_KEY, JSON.stringify({ etDate, prices }));
}

async function loadSessionOpenSnapshot(etDate: string): Promise<boolean> {
  try {
    const raw = await getRuntimeStateValue(SESSION_OPEN_SNAPSHOT_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { etDate?: string; prices?: Record<string, number> };
    if (parsed.etDate !== etDate || !parsed.prices) return false;
    const next: Record<string, number> = {};
    for (const [sym, px] of Object.entries(parsed.prices)) {
      const n = Number(px);
      if (n > 0) next[sym] = n;
    }
    if (Object.keys(next).length === 0) return false;
    sessionOpenPrices = next;
    return true;
  } catch {
    return false;
  }
}

function nineThirtyCandleOpen(candles: Array<{ datetime?: number; t?: number; open?: number; o?: number }>): number | null {
  const bar = candles.find((b) => {
    const tms = normalizeSchwabCandleTimeMs(Number(b.datetime ?? b.t ?? 0));
    if (!Number.isFinite(tms)) return false;
    const { hour, minute } = getEtHourMinute(tms);
    return hour === 9 && minute === 30;
  });
  const open = Number(bar?.open ?? bar?.o);
  return Number.isFinite(open) && open > 0 ? open : null;
}

/** The regime compares each name to the price at the open. A restart was writing the current quote over that. */
async function restoreSessionOpensHeldForDay(etDate: string): Promise<void> {
  if (sessionOpenRestoreInFlight) return sessionOpenRestoreInFlight;
  sessionOpenRestoreInFlight = (async () => {
    if (await loadSessionOpenSnapshot(etDate)) return;
    if (getMarketMinutesSinceOpen() <= 2) return;
    const start = etWallTimeToUtcMs(etDate, 9, 30);
    const end = etWallTimeToUtcMs(etDate, 9, 32);
    const opens: Record<string, number> = {};
    for (const symbol of SYMBOLS) {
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
        const candles = (data?.candles ?? data?.results) as Array<{ datetime?: number; t?: number; open?: number; o?: number }> | undefined;
        const open = nineThirtyCandleOpen(candles ?? []);
        if (open != null) opens[symbol] = open;
      } catch {
        /* one missing name does not change the rest of the average */
      }
      await sleep(150);
    }
    if (Object.keys(opens).length === 0) return;
    sessionOpenPrices = opens;
    await saveSessionOpenSnapshot(etDate);
    console.warn(`SESSION_OPEN_RESTORED et=${etDate} symbols=${Object.keys(opens).length}`);
  })().finally(() => {
    sessionOpenRestoreInFlight = null;
  });
  return sessionOpenRestoreInFlight;
}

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
    const flowScore = contractFlowPickScore({
      volume: c.volume ?? 0,
      openInterest: c.openInterest ?? 0,
      premium,
      filterHits: hits,
    });
    return {
      c,
      hits,
      premium,
      premiumPenalty,
      distancePenalty,
      atmDist,
      flowScore,
    };
  });
  scored.sort((a, b) => {
    if (a.premiumPenalty !== b.premiumPenalty) return a.premiumPenalty - b.premiumPenalty;
    if (a.distancePenalty !== b.distancePenalty) return a.distancePenalty - b.distancePenalty;
    if (b.flowScore !== a.flowScore) return b.flowScore - a.flowScore;
    if (Math.abs(a.atmDist - b.atmDist) > 0.0001) return a.atmDist - b.atmDist;
    return (b.c.gamma ?? 0) - (a.c.gamma ?? 0);
  });
  return scored[0]?.c ?? qualifying[0];
}

type ScannerQualifiedTrade = {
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
  /** Closed 5m bar end (ms) that triggered this signal — dedupe + freshness. */
  breakoutBarEndMs: number;
  /** Immutable filter snapshot at qualification (single-leg premium, enriched volume, booleans). */
  emitSnapshot: AlertFilterSnapshot;
  /** Capture-only context (Phase 13/15/16). Stripped before insert into decision columns. */
  capture: ScannerTradeCapture;
};

/**
 * Everything measurable at qualification that the scanner does not act on (Phase 13/15/16).
 *
 * Assembled after every gate has already run, from values the pipeline had anyway. Carried
 * on the qualified trade purely so `commitLiveRankedAlert` can persist it.
 */
type ScannerTradeCapture = {
  contract: OptionChainContractCapture | null;
  occSymbol: string;
  daysToExpiration: number;
  orb: OrbMetrics | null;
  breakoutBar: {
    open: number | null;
    high: number;
    low: number;
    close: number;
    size: number | null;
    sizePct: number | null;
    volume: number | null;
  };
  minutesSinceOpen: number;
  minutesAfterOrb: number;
  confirmationTicksOutsideOrb: number;
  confirmationBarsOutsideOrb: number | null;
  vix: VixContext | null;
};

/** Qualify every active symbol each tick when possible; emits flow fans out from this list. */
const SCANNER_SYMBOL_CONCURRENCY = 2;

async function generateQualifiedTrades(): Promise<ScannerQualifiedTrade[]> {
  lastScannerCycleAt = Date.now();
  const now = Date.now();
  pruneLiveEmitMemory(now);
  // Capture-only VIX refresh; deliberately not awaited so it cannot delay or fail a scan.
  void refreshVixContext();
  await restoreOrbBoundsFast(getOrbFetchDate());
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
    for (const [k, ts] of lastEmitAtByCooldownKey) {
      if (now - ts < ALERT_COOLDOWN_MS) symbolsInCooldown.add(k);
    }
  } catch (e) {
    console.error("Alert cooldown DB query failed:", e);
    for (const s of SYMBOLS) {
      if (lastAlertTime[s] && now - lastAlertTime[s] < ALERT_COOLDOWN_MS) {
        const fallbackDirection = String(lastAlertDirection[s] ?? "CALL").toUpperCase().startsWith("P") ? "PUT" : "CALL";
        symbolsInCooldown.add(`${s}_${fallbackDirection}`);
      }
    }
  }

  const activeSymbols = SYMBOLS.filter(
    (s) => getOrbBoundsForScanner(s) != null && !LIVE_EMIT_SYMBOL_BLOCKLIST.has(s),
  );
  if (activeSymbols.length === 0) {
    if (Date.now() % 60000 < 20000) console.log("⚠️ generateQualifiedTrades: 0 active symbols (no ORB bounds yet)");
    return [];
  }

  for (const k of Object.keys(callNotionalBySymbol)) delete callNotionalBySymbol[k];
  for (const k of Object.keys(putNotionalBySymbol)) delete putNotionalBySymbol[k];

  // Stable ring: `SYMBOLS` order, rotated each tick so megacaps at the front do not monopolize every 10s cycle.
  const nAct = activeSymbols.length;
  const rot = nAct > 0 ? scannerSymbolOrderRotation++ % nAct : 0;
  const symbolScanOrder = nAct > 0 ? [...activeSymbols.slice(rot), ...activeSymbols.slice(0, rot)] : [];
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
  const dynamicMinPremium = MIN_PREMIUM;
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
    lateBreak: 0,
    wideOrb: 0,
  };

  const trades: ScannerQualifiedTrade[] = [];

  type ScannerBlockTally = typeof blocked;
  const emptyScannerBlockTally = (): ScannerBlockTally => ({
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
    lateBreak: 0,
    wideOrb: 0,
  });
  const mergeScannerBlockTally = (into: ScannerBlockTally, from: ScannerBlockTally) => {
    (Object.keys(into) as (keyof ScannerBlockTally)[]).forEach((k) => {
      into[k] += from[k];
    });
  };

  const scanOneSymbol = async (symbol: string) => {
      const b = emptyScannerBlockTally();
      let sigDelta = 0;

    // ── ORB GATE: Schwab locked 9:30–9:44 bounds only (same as tracker).
    const ob = getOrbBoundsForScanner(symbol);
    if (!ob || !(ob.high > 0) || !(ob.low > 0) || ob.high < ob.low) {
      b.noBar++;
      return { trade: null, b, sigDelta };
    }
    const orbHigh = ob.high;
    const orbLow = ob.low;
    // A wide 9:30–9:44 range already is the move. A later close through it is the end, not the start.
    if (openingRangeWidthPct(orbHigh, orbLow) > LIVE_MAX_ORB_WIDTH_PCT) {
      b.wideOrb++;
      return { trade: null, b, sigDelta };
    }

    // ── PRICE GATE: prefer last CLOSED 5m bar; if Schwab returns none but spot is valid, use spot as OHLC (ORB already locked).
    let lastClosedBar = await getLastFiveMinuteBar(symbol);
    let S: number | undefined = livePrices[symbol];
    if (!Number.isFinite(S) || S == null || S <= 0) {
      const fetched = await fetchPriceForSymbol(symbol);
      if (fetched != null && fetched > 0) {
        livePrices[symbol] = fetched;
        livePriceUpdatedAt[symbol] = Date.now();
        S = fetched;
      }
    }
    if (!lastClosedBar) {
      b.noBar++;
      return { trade: null, b, sigDelta };
    }
    const beMsRaw = lastClosedBar.barEndMs;
    if (!Number.isFinite(beMsRaw) || (beMsRaw as number) <= 0 || !isClosedBarFreshForLiveEmit(beMsRaw as number, now)) {
      b.noBar++;
      return { trade: null, b, sigDelta };
    }
    const breakoutBarEndMs = beMsRaw as number;
    if (!Number.isFinite(S) || S == null || S <= 0) {
      b.noBar++;
      return { trade: null, b, sigDelta };
    }
    const close5m = lastClosedBar.close;
    const high5m = lastClosedBar.high;
    const low5m = lastClosedBar.low;

    let isCall: boolean;
    let breakPct: number;

    const callLevel = orbHigh;
    const putLevel = orbLow;
    // The candle must CLOSE outside the opening range. A wick is not a breakout.
    const callBreakout = close5m > callLevel;
    const putBreakout = close5m < putLevel;

    if (callBreakout) {
      isCall = true;
      breakPct = (close5m - orbHigh) / orbHigh;
    } else if (putBreakout) {
      isCall = false;
      breakPct = (orbLow - close5m) / orbLow;
    } else {
      b.insideOrb++;
      return { trade: null, b, sigDelta };
    }

    // First close through the range, at any time until 11:30 AM ET. A later candle
    // does not alert if an earlier one already closed outside.
    const sessionBars = await getRecentFiveMinuteBars(symbol, 420);
    const barStartMs = breakoutBarEndMs - 5 * 60 * 1000;
    const etDate = getEtClockParts(new Date(barStartMs)).ymd;
    const firstBreak = firstPostOrbCloseBreak(sessionBars, orbHigh, orbLow, etDate);
    const firstStartMs = isCall ? firstBreak.callStartMs : firstBreak.putStartMs;
    if (firstStartMs == null || Math.abs(barStartMs - firstStartMs) >= 15_000) {
      b.lateBreak++;
      return { trade: null, b, sigDelta };
    }

    // Keep a loose live spot sanity check only to reject fully reversed moves,
    // not tiny re-tests that were suppressing valid alerts.
    const ORB_REVERSAL_TOL = 0.0025; // 0.25%
    if (isCall) {
      const reversed = S < orbHigh * (1 - ORB_REVERSAL_TOL);
      if (reversed) { b.insideOrb++; return { trade: null, b, sigDelta }; }
    } else {
      const reversed = S > orbLow * (1 + ORB_REVERSAL_TOL);
      if (reversed) { b.insideOrb++; return { trade: null, b, sigDelta }; }
    }

    if (!Number.isFinite(breakPct)) return { trade: null, b, sigDelta };

    const optionTypePre: "CALL" | "PUT" = isCall ? "CALL" : "PUT";
    const cooldownKeyPre = `${String(symbol).toUpperCase()}_${optionTypePre}`;
    const lastBarForKey = lastEmitBarEndByCooldownKey.get(cooldownKeyPre);
    if (lastBarForKey != null && lastBarForKey === breakoutBarEndMs) {
      b.cooldown++;
      return { trade: null, b, sigDelta };
    }

    if (
      !liveTicksConfirmOrbBreakout({
        isCall,
        ticksAboveOrb: ticksAboveOrb[symbol] ?? 0,
        ticksBelowOrb: ticksBelowOrb[symbol] ?? 0,
        spot: S,
        orbHigh,
        orbLow,
        minTicks: LIVE_BREAKOUT_MIN_LIVE_TICKS,
        eps: SCANNER_ORB_LIVE_EPS,
      })
    ) {
      b.momentum++;
      return { trade: null, b, sigDelta };
    }

    // Regime filter: BULL→CALL only, BEAR→PUT only, NEUTRAL→both (optional bypass via env).
    const regime = SCANNER_IGNORE_MARKET_REGIME ? ("NEUTRAL" as const) : getMarketRegime();
    if (regime === "BULL" && !isCall) { b.regime++; return { trade: null, b, sigDelta }; }
    if (regime === "BEAR" && isCall) { b.regime++; return { trade: null, b, sigDelta }; }

    if (close5m < MIN_STOCK_PRICE) { b.minStock++; return { trade: null, b, sigDelta }; }

    const optionType: "CALL" | "PUT" = isCall ? "CALL" : "PUT";
    const cooldownKey = `${String(symbol).toUpperCase()}_${optionType}`;
    // Per-symbol+direction cooldown from DB (any strike/expiry) — survives multi-instance and restarts.
    if (symbolsInCooldown.has(cooldownKey)) {
      b.cooldown++;
      const lastTs = cooldownLastEmitBySymbol.get(cooldownKey);
      if (lastTs !== undefined) {
        const remainMin = Math.max(1, Math.ceil((ALERT_COOLDOWN_MS - (now - lastTs)) / 60_000));
        logSymbolCooldownSkip(cooldownKey, remainMin, "scanner");
      }
      return { trade: null, b, sigDelta };
    }

    // ── LIVE OPTION FLOW: Schwab option chains (includeQuotes=true) ──
    const { expGte, expLte } = getSnapshotExpirationRange();

    let contracts: OptionChainContract[] = [];
    try {
      contracts = await fetchScannerOptionChain(symbol, isCall ? "call" : "put", expGte, expLte);
      await enrichContractsWithOptionsBook(contracts);
    } catch (e) {
      if (Date.now() % 90000 < 5000) console.log(`⚠️ Schwab option chain fetch failed ${symbol}:`, String(e));
      b.noContracts++;
      return { trade: null, b, sigDelta };
    }

    if (contracts.length === 0 && Date.now() % 90000 < 5000) {
      console.log(`⚠️ BREAKOUT ${symbol} ${optionType} — 0 contracts (Schwab chain)`);
    }

    // Contract selection: 1–28 DTE, no same-day, strike within 3% of the stock, IV at most 80%, $1–$5 premium.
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
        b.zeroDte++;
        return false;
      }
      if (dte < MIN_DTE || dte > MAX_DTE) {
        b.dte++;
        return false;
      }
      if (c.premium < dynamicMinPremium || c.premium > MAX_PREMIUM) {
        b.premium++;
        return false;
      }
      const atmDist = Math.abs(c.strikePrice - S) / S;
      if (atmDist < MIN_ATM_DISTANCE || atmDist > MAX_ATM_DISTANCE) {
        b.atmDistance++;
        return false;
      }
      if (c.volume < MIN_CONTRACT_VOLUME || c.openInterest < MIN_CONTRACT_OI) {
        b.liquidity++;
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

    sampleChainIvHistory(symbol, contracts, S, optionType);

    /**
     * First stage that excluded a contract, in the same order the pipeline applies them.
     * Pure re-evaluation of predicates already run above — it mutates nothing and its result
     * is never consulted by the scanner.
     */
    const candidateRejectReason = (c: OptionChainContract): string | null => {
      const dte = contractDte(c);
      if (dte === 0) return "zero_dte";
      if (dte < MIN_DTE || dte > MAX_DTE) return "dte_range";
      if (c.premium < dynamicMinPremium || c.premium > MAX_PREMIUM) return "premium_band";
      const atmDist = Math.abs(c.strikePrice - S) / S;
      if (atmDist < MIN_ATM_DISTANCE || atmDist > MAX_ATM_DISTANCE) return "atm_distance";
      if (c.volume < MIN_CONTRACT_VOLUME || c.openInterest < MIN_CONTRACT_OI) return "liquidity";
      if (!(c.impliedVolatility <= MAX_IV && c.impliedVolatility >= 0.05)) return "iv_band";
      const hits = alertFilterHitCount({
        orbBreakout: true,
        gamma: c.gamma,
        volume: c.volume,
        openInterest: c.openInterest,
        premium: c.premium,
      });
      if (hits < 3) return "filters_below_3";
      if (hits < LIVE_ALERT_FILTER_HITS_REQUIRED) return "filter_hits";
      if (c.premium < COND_MIN_PREMIUM) return "min_premium";
      if (!contractInEmitSweetSpot({ volume: c.volume, premium: c.premium })) return "thin_notional";
      return "not_selected";
    };

    /**
     * Records what the scanner looked at and skipped (Phase 14). Called at every exit from
     * the chain stage so rejections are captured even when nothing is emitted.
     */
    const captureScannerCandidates = (selectedTicker: string | null): void => {
      if (contracts.length === 0) return;
      const batchKey = `${symbol.toUpperCase()}_${optionType}_${breakoutBarEndMs}`;
      if (!shouldWriteCandidateBatch(batchKey)) return;

      const ordered = [...contracts].sort((a, b) => {
        if (selectedTicker) {
          if (a.ticker === selectedTicker) return -1;
          if (b.ticker === selectedTicker) return 1;
        }
        return b.volume * b.premium - a.volume * a.premium;
      });
      const orbMetrics = orbMetricsBySymbol[symbol] ?? null;
      const vix = getVixContext();
      const minsOpen = getMarketMinutesSinceOpen();
      const tradeDate = todayET();
      const dec = (v: number | null | undefined, dp: number): string | null =>
        v != null && Number.isFinite(v) ? Number(v).toFixed(dp) : null;
      const int = (v: number | null | undefined): number | null =>
        v != null && Number.isFinite(v) ? Math.round(v) : null;

      const rows: InsertScannerCandidate[] = ordered
        .slice(0, SCANNER_CANDIDATE_MAX_ROWS_PER_BATCH)
        .map((c) => {
          const cap = c.capture ?? null;
          const isSelected = selectedTicker != null && c.ticker === selectedTicker;
          const snap = buildAlertFilterSnapshot({
            orbBreakout: true,
            gamma: c.gamma,
            volume: c.volume,
            openInterest: c.openInterest,
            premium: c.premium,
            optionType,
            stockPrice: S,
            openingHigh: orbHigh,
            openingLow: orbLow,
          });
          const ranked = computeLiveSignalScore(
            {
              gamma: c.gamma,
              volume: c.volume,
              openInterest: c.openInterest,
              premium: c.premium,
              filterHits: snap.filterHits,
              stockPrice: S,
              openingHigh: orbHigh,
              openingLow: orbLow,
              optionType,
            },
            now,
          );
          return {
            scanBatchId: batchKey,
            scanAtMs: String(now),
            tradeDate,
            symbol: symbol.toUpperCase(),
            optionType,
            selected: isSelected,
            rejectReason: isSelected ? null : candidateRejectReason(c),
            occSymbol: c.ticker,
            strikePrice: c.strikePrice.toFixed(2),
            expirationDate: c.expirationDate,
            daysToExpiration: Math.round(c.daysToExpiration),
            premium: c.premium.toFixed(4),
            bid: dec(cap?.bid, 4),
            ask: dec(cap?.ask, 4),
            mark: dec(cap?.mark, 4),
            bidSize: int(cap?.bidSize),
            askSize: int(cap?.askSize),
            spread: dec(cap?.spread, 4),
            spreadPct: dec(cap?.spreadPct, 6),
            volume: Math.round(c.volume),
            openInterest: Math.round(c.openInterest),
            impliedVolatility: dec(c.impliedVolatility, 6),
            delta: dec(cap?.delta, 6),
            gamma: dec(c.gamma, 6),
            theta: dec(cap?.theta, 6),
            vega: dec(cap?.vega, 6),
            rho: dec(cap?.rho, 6),
            intrinsicValue: dec(cap?.intrinsicValue, 4),
            extrinsicValue: dec(cap?.extrinsicValue, 4),
            theoreticalValue: dec(cap?.theoreticalOptionValue, 4),
            inTheMoney: cap?.inTheMoney ?? null,
            bookDepth: int(cap?.bookDepth),
            notionalUsd: snap.scanNotionalUsd.toFixed(2),
            volOiRatio: c.openInterest > 0 ? (c.volume / c.openInterest).toFixed(6) : null,
            filterOrb: snap.filterOrb,
            filterGamma: snap.filterGamma,
            filterVolOi: snap.filterVolOi,
            filterNotional: snap.filterNotional,
            filterBlock: snap.filterBlock,
            filterHits: snap.filterHits,
            flowPickScore: contractFlowPickScore({
              volume: c.volume,
              openInterest: c.openInterest,
              premium: c.premium,
              filterHits: snap.filterHits,
            }).toFixed(4),
            rankScore: ranked.score,
            rankLabel: ranked.label,
            stockPrice: S.toFixed(4),
            openingHigh: orbHigh.toFixed(4),
            openingLow: orbLow.toFixed(4),
            orbWidthPct: dec(orbMetrics?.widthPct, 6),
            orbExtensionPct: dec(snap.margins?.orbExtensionActual, 6),
            minutesSinceOpen: int(minsOpen),
            vixLevel: dec(vix?.level, 4),
            vixChange1d: dec(vix?.change1d, 4),
            vixChange5d: dec(vix?.change5d, 4),
          };
        });
      void recordScannerCandidates(rows);
    };

    if (qualifying.length === 0) {
      b.noQualifying++;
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
      captureScannerCandidates(null);
      return { trade: null, b, sigDelta };
    }

    await enrichContractGammaFromQuotes(symbol, optionType, qualifying);

    // Rank emit floor scales with hit count (4/5→50, 5/5→55); see effectiveEmitFloor.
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
    const eligibleHits = withHits.filter(
      (x) =>
        x.hits >= LIVE_ALERT_FILTER_HITS_REQUIRED &&
        x.c.premium >= COND_MIN_PREMIUM &&
        contractInEmitSweetSpot({ volume: x.c.volume, premium: x.c.premium }),
    );
    if (eligibleHits.length === 0) {
      b.finalGate++;
      sigDelta++;
      captureScannerCandidates(null);
      return { trade: null, b, sigDelta };
    }
    // Only $$$-clearing contracts (≥$150k notional) — no thin 4/5 fallback.
    const selectedBest = pickBestFlowContract(
      eligibleHits.map((x) => x.c),
      S,
      (c) =>
        alertFilterHitCount({
          orbBreakout: true,
          gamma: c.gamma,
          volume: c.volume,
          openInterest: c.openInterest,
          premium: c.premium,
        }),
    );
    if (!selectedBest) {
      b.finalGate++;
      sigDelta++;
      captureScannerCandidates(null);
      return { trade: null, b, sigDelta };
    }
    captureScannerCandidates(selectedBest.ticker);
    const emitSnapshot = buildAlertFilterSnapshot({
      orbBreakout: true,
      gamma: selectedBest.gamma,
      volume: selectedBest.volume,
      openInterest: selectedBest.openInterest,
      premium: selectedBest.premium,
      // Capture-only context for the ORB-extension margin; does not affect any filter result.
      optionType,
      stockPrice: S,
      openingHigh: orbHigh,
      openingLow: orbLow,
    });
    const finalHits = emitSnapshot.filterHits;

    const originalCandidate = [...contracts]
      .sort((a, b) => Math.abs(a.strikePrice - S) - Math.abs(b.strikePrice - S))[0] ?? null;
    const selectedDte = contractDte(selectedBest);

    // Cooldown + direction are applied after a successful DB insert (live scanner).

    const gammaPersist = selectedBest.gamma;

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

    const minutesSinceOpen = getMarketMinutesSinceOpen();
    const barOpen = Number.isFinite(lastClosedBar.open) ? (lastClosedBar.open as number) : null;
    const barVolume = Number.isFinite(lastClosedBar.volume) ? (lastClosedBar.volume as number) : null;
    const barSize = barOpen != null ? close5m - barOpen : null;
    const capture: ScannerTradeCapture = {
      contract: selectedBest.capture ?? null,
      occSymbol: selectedBest.ticker,
      daysToExpiration: selectedDte,
      orb: orbMetricsBySymbol[symbol] ?? null,
      breakoutBar: {
        open: barOpen,
        high: high5m,
        low: low5m,
        close: close5m,
        size: barSize,
        sizePct: barSize != null && barOpen != null && barOpen > 0 ? (barSize / barOpen) * 100 : null,
        volume: barVolume,
      },
      minutesSinceOpen,
      minutesAfterOrb: minutesSinceOpen - ORB_WINDOW_MINUTES,
      confirmationTicksOutsideOrb: (isCall ? ticksAboveOrb[symbol] : ticksBelowOrb[symbol]) ?? 0,
      confirmationBarsOutsideOrb: countCachedBarsOutsideOrb(symbol, isCall, orbHigh, orbLow),
      vix: getVixContext(),
    };

    const row: ScannerQualifiedTrade = {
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
      breakoutBarEndMs,
      emitSnapshot,
      capture,
    };
    return { trade: row, b, sigDelta };
  };

  const partResults = await mapPool(symbolScanOrder, SCANNER_SYMBOL_CONCURRENCY, scanOneSymbol);
  for (const pr of partResults) {
    if (pr.trade) trades.push(pr.trade);
    mergeScannerBlockTally(blocked, pr.b);
  }

  lastScannerDiag = {
    at: Date.now(),
    qualified: trades.length,
    symbols:
      trades.length === 0
        ? "none"
        : trades
            .map((t) => `${String(t.symbol).toUpperCase()}_${String(t.optionType).toUpperCase().startsWith("P") ? "P" : "C"}`)
            .join(","),
    blocks: { ...blocked },
  };
  if (trades.length === 0) {
    const top = Object.entries(blocked)
      .filter(([, n]) => n > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([k, n]) => `${k}=${n}`)
      .join(" ");
    if (top) console.warn(`SCAN_BLOCKS ${top}`);
    return [];
  }
  return trades;
}

// ---------------------------------------------------------------------------
// Simulate intraday exit from 5-min bars using shared POSITION_* exit config.
// Stop-loss, pre-trail +20% bank (peak < trail arm), then trailing (activate % / drawdown pp).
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
  const PRE_TRAIL_TP = cfg.preTrailTakeProfitPct / 100;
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
      const favPnl = (Math.max(0.01, favorablePrice) - entryPremium) / entryPremium;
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
          const exitPnl = Math.max(PRE_TRAIL_TP, peakPnl - TRAIL_PCT);
          const exitVal = entryPremium * (1 + exitPnl);
          return { exitPremium: exitVal, pnlPct: exitPnl * 100, exitReason: "PROFIT_TARGET", exitBarTime: t };
        }
        continue;
      }

      if (
        peakPnl + EPS < HIGH_TRIGGER &&
        peakPnl + EPS >= PRE_TRAIL_TP &&
        closePnl <= PRE_TRAIL_TP + EPS
      ) {
        const exitVal = entryPremium * (1 + PRE_TRAIL_TP);
        return {
          exitPremium: exitVal,
          pnlPct: cfg.preTrailTakeProfitPct,
          exitReason: "PROFIT_TARGET",
          exitBarTime: t,
        };
      }

      if (cfg.fixedTakeProfitPct != null) {
        const ftp = Math.max(PRE_TRAIL_TP, cfg.fixedTakeProfitPct / 100);
        if (peakPnl + EPS >= ftp && closePnl <= ftp + EPS) {
          const exitVal = entryPremium * (1 + ftp);
          return {
            exitPremium: exitVal,
            pnlPct: ftp * 100,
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
        const emitSnapshot = buildAlertFilterSnapshot({
          orbBreakout: true,
          gamma: best.gamma,
          volume: best.volume,
          openInterest: best.openInterest,
          premium: best.premium,
        });
        const finalHits = emitSnapshot.filterHits;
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
      if (best.volume < COND_VOL_OI_MIN_ABS_VOL) {
        console.warn(
          `🚫 BLOCKED BACKFILL ${symbol} ${isCall ? "CALL" : "PUT"} — volume ${best.volume} is below ${COND_VOL_OI_MIN_ABS_VOL}`,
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
        const spreadQ = await quoteDebitSpreadForAlert({
          symbol,
          strikePrice: best.strikePrice,
          expirationDate: best.expirationDate,
          optionType: isCall ? "CALL" : "PUT",
          stockPrice: S,
          premium: best.premium,
        });
        const spreadBackfillOk = spreadQ.usedDebitSpread
          ? validateSpreadOpenQuote({
              naturalNet: spreadQ.netDebitQuoted,
              midNet: spreadQ.netDebitMid,
              minPremium: LIVE_SPREAD_MIN_NET_DEBIT,
            })
          : null;
        if (!spreadBackfillOk || !spreadBackfillOk.ok) {
          console.warn(
            `🚫 BLOCKED BACKFILL ${symbol} ${isCall ? "CALL" : "PUT"} reason=spread_quote_invalid`,
          );
          continue;
        }
        const spreadEntry = spreadBackfillOk.naturalNet.toFixed(4);
        const spreadCost = spreadBackfillOk.naturalNet * 100;
        const alreadyUsed = dailyCapitalUsed.get(tradeDate) ?? 0;
        if (alreadyUsed + spreadCost > 2_000) {
          skippedByCapitalCap++;
          console.warn(
            `🚫 BLOCKED BACKFILL ${symbol} ${isCall ? "CALL" : "PUT"} reason=capital_limit spread_cost=${spreadCost.toFixed(2)} limit=2000`,
          );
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

        const row = await storage.insertTrade({
          symbol,
          strikePrice: String(best.strikePrice.toFixed(2)),
          expirationDate: best.expirationDate,
          optionType: isCall ? "CALL" : "PUT",
          volume: best.volume,
          openInterest: best.openInterest,
          impliedVolatility: String(best.impliedVolatility.toFixed(2)),
          gamma: String(gammaRow.toFixed(4)),
          premium: spreadEntry,
          tradeType: isCall ? "BUY" : "SELL",
          strategy: "DEBIT_SPREAD",
          spreadNetDebit: spreadBackfillOk.naturalNet.toFixed(4),
          shortStrikePrice:
            spreadQ.spreadCommitShortK != null ? String(spreadQ.spreadCommitShortK.toFixed(2)) : undefined,
          stockPrice: String(S.toFixed(2)),
          openingHigh: String(orbH.toFixed(2)),
          openingLow: String(orbL.toFixed(2)),
          ...alertSnapshotToDbColumns(emitSnapshot),
          timestamp: new Date(barEnd),
        } as any);
        if (row) {
          const positionExpiry = spreadQ.spreadCommitExpiry ?? best.expirationDate;
          await maybeAutoPaperOrderFromAlert({
            id: row.id,
            symbol,
            premium: spreadEntry,
            orderLimitDebit: spreadEntry,
            longStrike: best.strikePrice,
            shortStrike: spreadQ.spreadCommitShortK ?? undefined,
            expirationDate: positionExpiry,
            optionType: isCall ? "CALL" : "PUT",
          });
          const existsOpen = await db.select({ id: backtestPositions.id })
            .from(backtestPositions)
            .where(and(
              eq(backtestPositions.status, "OPEN"),
              eq(backtestPositions.symbol, symbol),
              eq(backtestPositions.optionType, isCall ? "CALL" : "PUT"),
              eq(backtestPositions.strikePrice, String(best.strikePrice.toFixed(2))),
              eq(backtestPositions.expirationDate, positionExpiry),
              ...(spreadQ.spreadCommitShortK != null
                ? [eq(backtestPositions.shortStrikePrice, spreadQ.spreadCommitShortK.toFixed(2))]
                : []),
            ))
            .limit(1);
          if (await liveBrokerDidNotFill(row.id)) {
            await dropUnfilledLiveTracker(row.id, "backfill_unfilled");
          } else if (existsOpen.length === 0) {
            await storage.insertBacktestPosition({
              alertId: row.id,
              symbol,
              direction: "LONG",
              strategy: "DEBIT_SPREAD",
              strikePrice: String(best.strikePrice.toFixed(2)),
              shortStrikePrice:
                spreadQ.spreadCommitShortK != null ? String(spreadQ.spreadCommitShortK.toFixed(2)) : null,
              optionIV: String(best.impliedVolatility.toFixed(2)),
              expirationDate: positionExpiry,
              optionType: isCall ? "CALL" : "PUT",
              stockEntryPrice: String(S.toFixed(2)),
              entryPrice: spreadEntry,
              currentPrice: spreadEntry,
              exitPrice: null,
              exitTime: null,
              exitReason: null,
              pnlPct: "0",
              status: "OPEN",
              tradeDate,
            } as any);
          }
          dailyCapitalUsed.set(tradeDate, alreadyUsed + spreadCost);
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
  await db.execute(sql`ALTER TABLE backtest_positions ADD COLUMN IF NOT EXISTS short_strike_price numeric`).catch((e) => {
    console.warn("Could not ensure backtest_positions.short_strike_price column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS short_strike_price numeric`).catch((e) => {
    console.warn("Could not ensure option_trades.short_strike_price column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS spread_net_debit numeric`).catch((e) => {
    console.warn("Could not ensure option_trades.spread_net_debit column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS scan_leg_premium numeric`).catch((e) => {
    console.warn("Could not ensure option_trades.scan_leg_premium column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS scan_volume integer`).catch((e) => {
    console.warn("Could not ensure option_trades.scan_volume column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS scan_open_interest integer`).catch((e) => {
    console.warn("Could not ensure option_trades.scan_open_interest column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS scan_gamma numeric`).catch((e) => {
    console.warn("Could not ensure option_trades.scan_gamma column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS scan_notional_usd numeric`).catch((e) => {
    console.warn("Could not ensure option_trades.scan_notional_usd column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS filter_orb boolean`).catch((e) => {
    console.warn("Could not ensure option_trades.filter_orb column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS filter_gamma boolean`).catch((e) => {
    console.warn("Could not ensure option_trades.filter_gamma column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS filter_vol_oi boolean`).catch((e) => {
    console.warn("Could not ensure option_trades.filter_vol_oi column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS filter_notional boolean`).catch((e) => {
    console.warn("Could not ensure option_trades.filter_notional column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS filter_block boolean`).catch((e) => {
    console.warn("Could not ensure option_trades.filter_block column:", String(e));
  });
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS rank_inputs_json text`).catch((e) => {
    console.warn("Could not ensure option_trades.rank_inputs_json column:", String(e));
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
  `).catch((e) => {
    console.warn("Could not ensure broker_paper_orders table:", String(e));
  });
  // Must exist before any destructive admin endpoint runs, or a clear would have nowhere to
  // snapshot to and would fail closed (which is the correct outcome, but noisy).
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS archived_rows (
      id serial PRIMARY KEY,
      source_table text NOT NULL,
      source_id text NOT NULL,
      batch_id text NOT NULL,
      reason text NOT NULL,
      payload jsonb NOT NULL,
      restored_at timestamp,
      archived_at timestamp NOT NULL DEFAULT now()
    )
  `).catch((e) => {
    console.warn("Could not ensure archived_rows table:", String(e));
  });
  await db.execute(sql`CREATE INDEX IF NOT EXISTS archived_rows_batch_idx ON archived_rows (batch_id)`).catch(() => {});
  await db.execute(sql`CREATE INDEX IF NOT EXISTS archived_rows_table_idx ON archived_rows (source_table)`).catch(() => {});
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS research_runs (
      id serial PRIMARY KEY,
      run_date text NOT NULL,
      window_days integer NOT NULL DEFAULT 90,
      sample_size integer NOT NULL,
      total_wins integer NOT NULL DEFAULT 0,
      total_losses integer NOT NULL DEFAULT 0,
      baseline_win_rate numeric,
      baseline_avg_return numeric,
      baseline_profit_factor numeric,
      variable_rankings jsonb NOT NULL,
      interaction_rankings jsonb NOT NULL,
      recommendations jsonb NOT NULL,
      validation_metrics jsonb NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    )
  `).catch((e) => {
    console.warn("Could not ensure research_runs table:", String(e));
  });
  await db.execute(sql`CREATE INDEX IF NOT EXISTS research_runs_date_window_idx ON research_runs (run_date, window_days)`).catch(() => {});
  await ensureRuntimeStateTable().catch((e) => {
    console.warn("Could not ensure app_runtime_state table:", String(e));
  });
  startNightlyBackupScheduler();
  startDailyResearchScheduler();
  startDailyCaptureReportScheduler();
  void hydrateSchwabCloseSubmittedAlertIds();
  void warmAllSchwabTokensOnStartup();
  void runSchwabTokenGuardianPass("boot");

  // Schwab token guardian — refresh every connected user/app on a rolling 25-min cadence.
  setInterval(() => {
    void runSchwabTokenGuardianPass("interval").catch((err) => {
      console.error("Schwab token guardian failed:", err);
    });
  }, SCHWAB_TOKEN_REFRESH_BG_INTERVAL_MS);

  // Panic pass every 10 min inside the last 24h of the 7-day grant window — Schwab enforces a
  // hard 7-day refresh-token lifetime, so we squeeze as many rotate-attempts in as possible
  // before the grant dies. Also emits loud pre-expiry warnings at 72h/48h/24h/6h.
  const schwabExpiryWarned = new Set<string>();
  setInterval(() => {
    void (async () => {
      const now = Date.now();
      let panicTriggered = false;
      const warnBoundariesMs = [
        { name: "72h", ms: 72 * 60 * 60 * 1000 },
        { name: "48h", ms: 48 * 60 * 60 * 1000 },
        { name: "24h", ms: 24 * 60 * 60 * 1000 },
        { name: "6h", ms: 6 * 60 * 60 * 1000 },
      ];
      for (const [app, map] of [
        ["default", schwabTokensByUserId] as const,
        ["paper", schwabPaperTokensByUserId] as const,
      ]) {
        for (const [userId, tok] of map.entries()) {
          const anchor = schwabGrantAnchorMs(tok);
          if (anchor <= 0) continue;
          const remaining = anchor + SCHWAB_REFRESH_GRANT_LIFETIME_MS - now;
          for (const b of warnBoundariesMs) {
            const warnKey = `${app}:${userId}:${b.name}`;
            if (remaining <= b.ms && !schwabExpiryWarned.has(warnKey)) {
              console.warn(
                `⚠️ SCHWAB_GRANT_EXPIRY_WARNING user=${userId} app=${app} remainingHours=${(remaining / 3_600_000).toFixed(1)} boundary=${b.name} — user must re-authorize before expiry (Schwab enforces 7-day refresh-token TTL).`,
              );
              schwabExpiryWarned.add(warnKey);
            }
          }
          if (!panicTriggered && remaining <= 24 * 60 * 60 * 1000) {
            panicTriggered = true;
            await runSchwabTokenGuardianPass("panic");
          }
        }
      }
    })().catch((err) => console.error("Schwab panic grant refresh failed:", err));
  }, 10 * 60 * 1000);

  /** Render/proxy liveness — no DB, no auth; avoids false 502 when app is up but heavy routes time out. */
  app.get("/api/healthz", (_req, res) => {
    const execId = schwabExecUserIdFromEnv();
    const mdTok =
      (execId != null ? schwabTokensByUserId.get(execId) : undefined) ??
      schwabTokensByUserId.values().next().value;
    const traderTok =
      (execId != null ? getSchwabTokenMap(SCHWAB_TRADER_APP_KIND).get(execId) : undefined) ??
      getSchwabTokenMap(SCHWAB_TRADER_APP_KIND).values().next().value;
    res.status(200).json({
      ok: true,
      service: "profit-snipe",
      alertSystemVersion: ALERT_SYSTEM_VERSION,
      uptimeSec: Math.round(process.uptime()),
      broker: {
        mode: BROKER_MODE,
        allowLiveOrders: ALLOW_LIVE_ORDERS,
        liveSchwabOrdersEnabled: LIVE_SCHWAB_ORDERS_ENABLED,
        orderDispatchEnabled: BROKER_ORDER_DISPATCH_ENABLED,
        schwabExecUserId: process.env.SCHWAB_EXEC_USER_ID ?? null,
        schwabAccountHashSet: Boolean(String(process.env.SCHWAB_ACCOUNT_HASH ?? "").trim()),
        schwabMarketDataApp: SCHWAB_MARKETDATA_APP_KIND,
        schwabMarketDataClientId: maskSchwabClientId(SCHWAB_MARKETDATA_OAUTH.clientId),
        schwabMarketDataTokenKeyPrefix: schwabTokenStatePrefix(SCHWAB_MARKETDATA_APP_KIND),
        schwabTraderApp: SCHWAB_TRADER_APP_KIND,
        schwabTraderClientId: maskSchwabClientId(SCHWAB_TRADER_OAUTH.clientId),
        schwabTraderRedirectUri: SCHWAB_TRADER_OAUTH.redirectUri || null,
        schwabTraderTokenKeyPrefix: schwabTokenStatePrefix(SCHWAB_TRADER_APP_KIND),
        schwabOrderContracts: SCHWAB_ORDER_CONTRACTS,
        marketDataToken: schwabTokenHealthSummary(mdTok),
        traderToken: schwabTokenHealthSummary(traderTok),
        sessionHealthy: isSchwabSessionHealthyForLiveEntries(),
        sessionUnhealthyReason: schwabSessionUnhealthyReason,
        sessionLastOkAt: schwabSessionLastOkAt ? new Date(schwabSessionLastOkAt).toISOString() : null,
        sessionLastFailAt: schwabSessionLastFailAt ? new Date(schwabSessionLastFailAt).toISOString() : null,
        persistRetryQueue: schwabPersistRetryByKey.size,
        keepAliveIntervalMin: Math.round(SCHWAB_TOKEN_KEEPALIVE_MS / 60_000),
        grantLifetimeDays: 7,
      },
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
      breakevenArmPct: c.breakevenArmPct,
      trailActivatePct: c.trailActivatePct,
      trailDrawdownPct: c.trailDrawdownPct,
      preTrailTakeProfitPct: c.preTrailTakeProfitPct,
      minTakeProfitExitPct: minTakeProfitExitPct(c),
      spreadPreTrailTakeProfitPct: c.spreadPreTrailTakeProfitPct,
      spreadTrailActivatePct: c.spreadTrailActivatePct,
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
      const resp = await schwabFetch(SCHWAB_TOKEN_URL, { method: "POST", headers: a.headers, body: a.body }, 15_000);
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
      const resp = await schwabFetch(SCHWAB_TOKEN_URL, { method: "POST", headers: a.headers, body: a.body }, 15_000);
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
    const outBid = Number.isFinite(bid) && bid > 0 ? bid : null;
    const outAsk = Number.isFinite(ask) && ask > 0 ? ask : null;
    return { bid: outBid, ask: outAsk };
  }

  async function fetchSchwabOptionQuoteAnyUser(occTicker: string): Promise<{ bid: number | null; ask: number | null; mark: number | null } | null> {
    const app: SchwabAppKind = resolveSchwabMarketDataAppKind();
    if (schwabTokensByUserId.size === 0) await hydrateSchwabTokenMapFromState(app);
    if (schwabTokensByUserId.size === 0) return null;
    const schwabSymbol = occToSchwabOptionSymbol(occTicker);
    if (!schwabSymbol) return null;

    for (const [userId, tok] of schwabTokensByUserId.entries()) {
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
        return { bid: outBid, ask: outAsk, mark: extractMarkFromSchwabQuoteNode(entry) };
      } catch {
        continue;
      }
    }
    return null;
  }

  type SchwabLegQuote = { bid: number | null; ask: number | null; mark: number | null; quotedAtMs: number; brokerQuoteTimeMs: number | null; greeks?: SchwabQuoteGreeks | null };

  /** Batch Schwab option NBBO — single API round-trip so all legs share the same snapshot. */
  async function fetchSchwabOptionQuotesBatch(
    occTickers: string[],
  ): Promise<Map<string, SchwabLegQuote>> {
    const out = new Map<string, SchwabLegQuote>();
    const unique = [...new Set(occTickers.map((t) => String(t ?? "").trim()).filter(Boolean))];
    if (unique.length === 0) return out;

    const app: SchwabAppKind = resolveSchwabMarketDataAppKind();
    if (schwabTokensByUserId.size === 0) await hydrateSchwabTokenMapFromState(app);
    if (schwabTokensByUserId.size === 0) return out;

    const pairs = unique
      .map((occ) => ({ occ, schwab: occToSchwabOptionSymbol(occ) }))
      .filter((p): p is { occ: string; schwab: string } => !!p.schwab);

    const CHUNK = 24;
    for (let i = 0; i < pairs.length; i += CHUNK) {
      const chunk = pairs.slice(i, i + CHUNK);
      const quotedAtMs = Date.now();
      let filled = false;
      for (const [userId, tok] of schwabTokensByUserId.entries()) {
        const map = getSchwabTokenMap(app);
        let tokens = tok;
        try {
          const symbols = chunk.map((p) => p.schwab).join(",");
          const qUrl = `${SCHWAB_MARKETDATA_BASE}/marketdata/v1/quotes?symbols=${encodeURIComponent(symbols)}`;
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
          const json = (await resp.json()) as any;
          for (const { occ, schwab } of chunk) {
            const entry = findSchwabQuotesPayloadEntry(json, schwab);
            const { bid, ask } = extractBidAskFromSchwabQuoteNode(entry);
            const mark = extractMarkFromSchwabQuoteNode(entry);
            if (bid == null && ask == null && mark == null) continue;
            const brokerQuoteTimeMs = extractQuoteTimeMsFromSchwabQuoteNode(entry);
            out.set(occ, {
              bid,
              ask,
              mark,
              quotedAtMs,
              brokerQuoteTimeMs,
              greeks: extractGreeksFromSchwabQuoteNode(entry),
            });
          }
          filled = true;
          break;
        } catch {
          continue;
        }
      }
      if (!filled && chunk.length === 1) {
        const single = await fetchSchwabOptionQuoteAnyUser(chunk[0].occ);
        if (single) out.set(chunk[0].occ, { ...single, mark: single.mark ?? null, quotedAtMs, brokerQuoteTimeMs: null });
      }
    }
    return out;
  }

  async function ensureFreshSpotPrice(symbol: string): Promise<number | null> {
    const sym = String(symbol ?? "").toUpperCase();
    if (!sym) return null;
    try {
      const px = await fetchPriceForSymbol(sym);
      if (px != null && Number.isFinite(px) && px > 0) {
        livePrices[sym] = px;
        livePriceUpdatedAt[sym] = Date.now();
        return px;
      }
    } catch {
      /* fall through */
    }
    const prices = await fetchLivePrices();
    const cached = prices[sym];
    return Number.isFinite(cached) && cached > 0 ? cached : null;
  }

  app.get("/api/auth/schwab/login", (req, res) => {
    if (!req.isAuthenticated?.()) return res.status(401).json({ message: "Please log in" });
    const u = req.user as { id: number; email?: string };
    if (!canUserConnectSchwabOAuth(u)) {
      return res.status(403).json({ message: "Schwab connection is not available for this account" });
    }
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
    const u = req.user as { id: number; email?: string };
    if (!canUserConnectSchwabOAuth(u)) {
      return res.status(403).json({ message: "Schwab connection is not available for this account" });
    }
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
    if (!canUserConnectSchwabOAuth({ id: pending.userId })) {
      return res.status(403).json({ message: "Schwab connection is not available for this account" });
    }
    try {
      // Keep Schwab apps strictly separated: authorization codes are app-specific
      // and must be exchanged with the same app credentials that created them.
      const appUsed: SchwabAppKind = pending.app;
      const exchanged = await exchangeSchwabCodeForTokens(code, appUsed);
      const nowMs = Date.now();
      const tokens: SchwabTokenSet = {
        ...exchanged,
        authorizedAt: nowMs,
        lastRefreshedAt: nowMs,
        refreshRotatedAt: nowMs,
      };
      const map = getSchwabTokenMap(appUsed);
      map.set(pending.userId, tokens);
      await saveSchwabTokensForUser(pending.userId, tokens, appUsed);
      markSchwabSessionOk(`oauth_callback:${appUsed}`);
      console.warn(
        `✅ Schwab OAuth connected user=${pending.userId} app=${appUsed} — keep-alive will maintain this session`,
      );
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
      const call = async (path: string) => schwabFetch(`${SCHWAB_API_BASE}${path}`, {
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
        resp = await schwabFetch(`${SCHWAB_API_BASE}/accounts/accountNumbers`, {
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
    res.json({
      mode: BROKER_MODE,
      allowLiveOrders: ALLOW_LIVE_ORDERS,
      liveSchwabOrdersEnabled: LIVE_SCHWAB_ORDERS_ENABLED,
      orderDispatchEnabled: BROKER_ORDER_DISPATCH_ENABLED,
    });
  });

  // Paper order simulation endpoint: records simulated fills only.
  app.post("/api/broker/orders", async (req, res) => {
    if (!req.isAuthenticated?.()) return res.status(401).json({ message: "Please log in" });
    if (!BROKER_ORDER_DISPATCH_ENABLED) {
      return res.status(403).json({
        message: "Order dispatch is disconnected. Alerts still run; no order is sent to Schwab or the paper book.",
      });
    }
    if (LIVE_SCHWAB_ORDERS_ENABLED) {
      return res.status(403).json({
        message: "Live Schwab mode — orders submit automatically from alerts, not via this endpoint.",
      });
    }
    if (BROKER_MODE !== "paper" || ALLOW_LIVE_ORDERS) {
      return res.status(403).json({
        message: "Paper order simulation only. Set BROKER_MODE=paper for manual simulated orders.",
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
          id: backtestPositions.id,
          alertId: backtestPositions.alertId,
          symbol: backtestPositions.symbol,
          status: backtestPositions.status,
          strategy: backtestPositions.strategy,
          strikePrice: backtestPositions.strikePrice,
          shortStrikePrice: backtestPositions.shortStrikePrice,
          expirationDate: backtestPositions.expirationDate,
          optionType: backtestPositions.optionType,
          optionIV: backtestPositions.optionIV,
          entryPrice: backtestPositions.entryPrice,
          pnlPct: backtestPositions.pnlPct,
          exitReason: backtestPositions.exitReason,
          exitPrice: backtestPositions.exitPrice,
          currentPrice: backtestPositions.currentPrice,
          stockEntryPrice: backtestPositions.stockEntryPrice,
        }).from(backtestPositions).where(inArray(backtestPositions.alertId, ids))
      : [];
    const alertById = new Map(alerts.map((a) => [a.id, a]));
    const rawPosByAlertId = new Map(linkedPositions.map((p) => [Number(p.alertId), p]));
    const allowLiveOptionMarkForDisplay = isMarketOpen();
    tracePnlDisplaySession(allowLiveOptionMarkForDisplay);
    const posPairs = await mapPool(
      Array.from(rawPosByAlertId.entries()),
      4,
      async ([alertId, pos]) => {
        let out: any = { ...pos };
        if (String(pos.status) === "CLOSED") {
          out = normalizeClosedPositionDisplayPnl(out);
        } else if (
          String(pos.status) === "OPEN" &&
          pos.strikePrice &&
          pos.expirationDate &&
          pos.symbol
        ) {
          if (!allowLiveOptionMarkForDisplay) {
            return [alertId, out] as const;
          }
          try {
            const { currentPremium, pnlPct, fromLive } = await repriceOptionPositionAsync({
              id: Number(pos.id),
              alertId: pos.alertId,
              strategy: pos.strategy != null ? String(pos.strategy) : null,
              entryPrice: pos.entryPrice != null ? String(pos.entryPrice) : null,
              strikePrice: pos.strikePrice != null ? String(pos.strikePrice) : null,
              optionIV: pos.optionIV != null ? String(pos.optionIV) : null,
              expirationDate: pos.expirationDate != null ? String(pos.expirationDate) : null,
              optionType: pos.optionType != null ? String(pos.optionType) : null,
              symbol: String(pos.symbol),
              stockEntryPrice: pos.stockEntryPrice != null ? String(pos.stockEntryPrice) : null,
              shortStrikePrice: pos.shortStrikePrice != null ? String(pos.shortStrikePrice) : null,
            });
            if (fromLive) {
              out = {
                ...out,
                currentPrice: currentPremium.toFixed(2),
                pnlPct: pnlPct.toFixed(2),
              };
            }
          } catch {
            /* keep raw */
          }
        }
        return [alertId, out] as const;
      },
    );
    const posByAlertId = new Map(posPairs);
    const linked = orders.map((o) => {
      const pos = posByAlertId.get(o.sourceAlertId) ?? null;
      const pnlPct = pos?.pnlPct != null ? Number(pos.pnlPct) : null;
      const buyNeverFilled =
        String(o.side ?? "").toUpperCase() === "BUY" &&
        String(o.status ?? "").toUpperCase() !== "FILLED";
      const outcome =
        buyNeverFilled || !pos ? "UNTRACKED"
        : String(pos.exitReason ?? "").toUpperCase() === "VOID" ? "UNTRACKED"
        : String(pos.status) === "OPEN" ? "OPEN"
        : (pnlPct ?? 0) > 0 ? "WIN"
        : (pnlPct ?? 0) < 0 ? "LOSS"
        : "FLAT";
      return {
        ...o,
        alert: alertById.get(o.sourceAlertId) ?? null,
        position: pos ? {
          status: String(pos.status),
          strategy: pos.strategy != null ? String(pos.strategy) : null,
          strikePrice: pos.strikePrice != null ? String(pos.strikePrice) : null,
          shortStrikePrice: pos.shortStrikePrice != null ? String(pos.shortStrikePrice) : null,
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
    if (!BROKER_ORDER_DISPATCH_ENABLED || BROKER_MODE !== "paper") {
      return res.status(403).json({ message: "Order dispatch is disconnected. Today's paper-order sync is off." });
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

  /**
   * Second gate on the clear endpoints: the caller must echo an exact phrase.
   *
   * The three admin clear buttons sit side by side with identical icons, and one mis-click on
   * "Reset Test Run" destroyed the entire research dataset. A browser confirm() is one
   * keystroke away from "OK"; typing the phrase is not something you do by accident.
   */
  const CLEAR_CONFIRM_PHRASE = "DELETE ALL DATA";
  const requireClearConfirmation = (req: any, res: any): boolean => {
    const given = String(req?.body?.confirm ?? "").trim();
    if (given === CLEAR_CONFIRM_PHRASE) return true;
    res.status(400).json({
      message: `Confirmation required. Send { "confirm": "${CLEAR_CONFIRM_PHRASE}" } to proceed.`,
      requiredConfirmation: CLEAR_CONFIRM_PHRASE,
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

      // The open is fixed at 9:30. A later boot must not replace it with the quote at deploy time,
      // or the existing regime average goes flat and calls fire on a down day.
      const minsElapsed = getMarketMinutesSinceOpen();
      const etDateForOpen = todayET();
      if (minsElapsed <= 2) {
        sessionOpenPrices = { ...prices };
        await saveSessionOpenSnapshot(etDateForOpen);
      } else {
        const loadedOpen = await loadSessionOpenSnapshot(etDateForOpen);
        if (!loadedOpen) void restoreSessionOpensHeldForDay(etDateForOpen);
      }
      console.log(`📌 Session-open prices captured: ${Object.keys(sessionOpenPrices).length} symbols`);

      // Initialize real session high/low from current prices.
      // If we're already >15 min into the market, updateRealPriceState will lock ORB from Polygon.
      for (const symbol of SYMBOLS) {
        const open = prices[symbol];
        if (!open) continue;
        realSessHigh[symbol] = open;
        realSessLow[symbol]  = open;
      }
      if (minsElapsed >= 15) {
        void restoreOrbBoundsFast(getOrbFetchDate()).then(() =>
          updateRealPriceState().then(() =>
            console.log(`📐 ORB initialized from real bars for ${SYMBOLS.length} symbols (${Math.round(minsElapsed)} min into session)`),
          ),
        );
      } else {
        void restoreOrbBoundsFast(getOrbFetchDate());
      }
    } catch (err) {
      console.error("Startup price init error:", err);
    }
  })();

  // ET session reset runs inside updateRealPriceState (scanner + ORB APIs), not a parallel timer — avoids races
  // that cleared ORB between scanner ticks and left "0 active symbols" for long stretches.

  // Refresh VIX hourly
  setInterval(fetchVix, 60 * 60_000);

  // Returns true during NYSE regular session (9:30–4:00 ET, 1:00 PM on early closes; holidays closed).
  function isMarketOpen(): boolean {
    if (FORCE_MARKET_OPEN) return true;
    return isNyseRegularSessionOpen();
  }

  let lastPnlDisplayTraceEtOpen: boolean | null = null;
  function tracePnlDisplaySession(open: boolean): void {
    const on = process.env.PNL_DISPLAY_TRACE === "1" || process.env.PNL_DISPLAY_TRACE === "true";
    if (!on) return;
    if (lastPnlDisplayTraceEtOpen === open) return;
    lastPnlDisplayTraceEtOpen = open;
    console.warn(open ? "MARKET_HOURS_RESUMED" : "AFTER_HOURS_PNL_FREEZE");
  }

  const POSITION_UPDATE_TRACE =
    process.env.POSITION_UPDATE_TRACE === "1" || process.env.POSITION_UPDATE_TRACE === "true";

  // Market status endpoint — frontend polls this so it always matches server truth
  app.get("/api/market-status", (_req, res) => {
    const et = getEtClockParts();
    const sessionKind = getNyseSessionKindForYmd(et.ymd);
    const holiday = getNyseHolidayName(et.ymd);
    const open = isNyseRegularSessionOpen();
    const secondsUntilOpen = open ? 0 : secondsUntilNyseSessionOpen();

    const regime = getMarketRegime();
    res.json({
      open,
      sessionKind,
      holiday,
      closeTimeET: sessionKind === "early_close" ? "13:00" : "16:00",
      currentTimeET: `${String(et.hour).padStart(2, "0")}:${String(et.minute).padStart(2, "0")} ET`,
      secondsUntilOpen,
      regime,
    });
  });

  // ORB status endpoint — memory/DB only. Never await Schwab sweeps here (that caused "signal timed out").
  app.get("/api/orb-status", async (req, res) => {
    const plan = sessionPlanFromDb(
      (req.user as { email?: string })?.email,
      (req.user as { plan?: string | null })?.plan ?? null
    );
    if (!plan || !["pro", "premium"].includes(plan)) {
      return res.status(403).json({ message: "ORB panel requires Pro or Premium plan" });
    }
    try {
      const etDate = getOrbFetchDate();
      await restoreOrbBoundsFast(etDate);

      // Prefer cached livePrices; only refresh if completely empty (scanner keeps them warm).
      let currentPrices: Record<string, number> = { ...livePrices };
      if (Object.keys(currentPrices).length === 0) {
        try {
          currentPrices = await fetchLivePrices();
        } catch {
          currentPrices = {};
        }
      }

      const result = [];

      for (const symbol of SYMBOLS) {
        const current = currentPrices[symbol] ?? null;

        const bounds = getOrbBoundsForScanner(symbol);
        if (!bounds) continue;

        const orbHigh = bounds.high;
        const orbLow = bounds.low;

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
      const locked = SYMBOLS.filter((s) => isSchwabOrbLocked(s)).length;
      if (result.length === 0 && getMarketMinutesSinceOpen() >= 15) {
        console.warn(`ORB_STATUS_EMPTY locked=${locked} — scheduling background Schwab hydrate`);
        scheduleOrbSchwabHydration(etDate, 20);
      }
      res.json(result);
    } catch (err) {
      console.error("ORB_STATUS_FAIL", String(err));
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
      realOrbFetched = false;
      Object.keys(lockedOrbSchwab).forEach((k) => delete lockedOrbSchwab[k]);
      await updateRealPriceState();
      const count = SYMBOLS.filter((s) => isOrbLockedSymbol(s)).length;
      res.json({ ok: true, locked: count, message: `ORB locked for ${count} symbols` });
    } catch (err) {
      res.status(500).json({ ok: false, message: (err as Error).message });
    }
  });

  // Prevent overlapping scanner runs (setInterval does not await async work).
  let scannerTickRunning = false;
  let backtestMonitorRunning = false;
  /** Process memory only: position id → short strike for internal spread marks (no DB column). */
  const liveDebitSpreadShortKByPositionId = new Map<number, number>();
  /** Natural net debit at entry (long ask − short bid) — P&L % denominator for debit spreads. */
  const spreadPnlBasisMidByPositionId = new Map<number, number>();
  /** alertId → spreadNetDebit from option_trades (hot-path cache; avoids DB on every 1s tick). */
  const alertSpreadBasisByAlertId = new Map<number, number>();
  /** Throttle for the always-on missing-leg warning (position id → last warn epoch ms). */
  const spreadLegGapWarnMsByPositionId = new Map<number, number>();
  const peakPnlByPosId: Record<number, number> = {};
  const spreadFloorHoldLogMs = new Map<number, number>();

  function clearPostResetEntryMemory(): void {
    liveDebitSpreadShortKByPositionId.clear();
    spreadPnlBasisMidByPositionId.clear();
    alertSpreadBasisByAlertId.clear();
    spreadLegGapWarnMsByPositionId.clear();
    lastEmitAtByCooldownKey.clear();
    lastEmitBarEndByCooldownKey.clear();
    liveEmitInFlight.clear();
    for (const k of Object.keys(peakPnlByPosId)) delete peakPnlByPosId[Number(k)];
    Object.keys(lastAlertTime).forEach((k) => delete lastAlertTime[k]);
    Object.keys(lastAlertDirection).forEach((k) => delete lastAlertDirection[k]);
    invalidateTradeCaches();
    scannerHealthCache = null;
    dailySummaryCache = null;
    pnlSummaryCache = null;
    scoreBucketsCache = null;
    sessionReviewCache = null;
  }

async function buildEmitTradeWithExecution(
  trade: any,
  dailyCapitalUsed: number,
): Promise<any> {
  const spread = await quoteDebitSpreadForAlert(trade);
  const scannerPrem = parseFloat(String(trade.premium ?? "0"));
  const perContractUsd =
    spread.usedDebitSpread && spread.netDebitQuoted != null && spread.netDebitQuoted > 0
      ? spread.netDebitQuoted * 100
      : Number.isFinite(scannerPrem) && scannerPrem > 0
        ? scannerPrem * 100
        : 0;
  const contractQty = computeAlertContractQty(perContractUsd, dailyCapitalUsed);
  const displayPrem =
    spread.usedDebitSpread && spread.netDebitQuoted != null
      ? spread.netDebitQuoted
      : scannerPrem;

  return {
    ...trade,
    contracts: contractQty,
    strategy: spread.usedDebitSpread ? "DEBIT_SPREAD" : String(trade.strategy ?? "SINGLE"),
    spreadNetDebit:
      spread.usedDebitSpread && spread.netDebitQuoted != null
        ? spread.netDebitQuoted.toFixed(4)
        : undefined,
    shortStrikePrice:
      spread.spreadCommitShortK != null ? spread.spreadCommitShortK.toFixed(2) : trade.shortStrikePrice,
    premium: Number.isFinite(displayPrem) ? displayPrem.toFixed(4) : trade.premium,
    _spreadResolved: spread,
  };
}

  
  /** Persist alert + paper/backtest hooks (shared by ranked and LIVE_RANK_DISABLED paths). */
  /**
   * Flattens the capture payloads into `option_trades` columns (Phase 13–18).
   *
   * Every column produced here is write-only. A `null`/`undefined` means Schwab did not
   * send the field on this alert — nothing is defaulted, inferred, or carried over from a
   * previous quote, because a fabricated zero in a greek would poison the very analysis
   * these columns exist to enable.
   */
  function buildAlertCaptureColumns(input: {
    scan: ScannerTradeCapture | null;
    rankComponents: LiveSignalScoreComponents | null;
    shortLeg: SpreadShortLegCapture | null;
    longStrike: number;
    shortStrike: number | null;
    netDebit: number | null;
    netDebitMid: number | null;
    // Typed against the insert shape so a mistyped column name fails to compile rather than
    // being silently dropped by the driver.
  }): Partial<typeof optionTrades.$inferInsert> {
    const dec = (v: number | null | undefined, dp: number): string | undefined =>
      v != null && Number.isFinite(v) ? Number(v).toFixed(dp) : undefined;
    const int = (v: number | null | undefined): number | undefined =>
      v != null && Number.isFinite(v) ? Math.round(v) : undefined;

    const c = input.scan?.contract ?? null;
    const orb = input.scan?.orb ?? null;
    const bar = input.scan?.breakoutBar ?? null;
    const vix = input.scan?.vix ?? null;
    const rc = input.rankComponents;
    const sl = input.shortLeg;
    const slc = sl?.contract ?? null;

    // Spread geometry: width per share, risk/profit per contract (×100 multiplier).
    const width =
      input.shortStrike != null && Number.isFinite(input.shortStrike)
        ? Math.abs(input.shortStrike - input.longStrike)
        : null;
    const maxRisk = input.netDebit != null ? input.netDebit * 100 : null;
    const maxProfit = width != null && input.netDebit != null ? (width - input.netDebit) * 100 : null;

    return {
      legDelta: dec(c?.delta, 6),
      legGamma: dec(c?.gamma, 6),
      legTheta: dec(c?.theta, 6),
      legVega: dec(c?.vega, 6),
      legRho: dec(c?.rho, 6),
      legBid: dec(c?.bid, 4),
      legAsk: dec(c?.ask, 4),
      legMark: dec(c?.mark, 4),
      legBidSize: int(c?.bidSize),
      legAskSize: int(c?.askSize),
      legSpread: dec(c?.spread, 4),
      legSpreadPct: dec(c?.spreadPct, 6),
      legIntrinsicValue: dec(c?.intrinsicValue, 4),
      legExtrinsicValue: dec(c?.extrinsicValue, 4),
      legTheoreticalValue: dec(c?.theoreticalOptionValue, 4),
      legTheoreticalVolatility: dec(c?.theoreticalVolatility, 6),
      legInTheMoney: c?.inTheMoney ?? undefined,
      legOccSymbol: input.scan?.occSymbol || undefined,
      legDaysToExpiration: int(input.scan?.daysToExpiration),
      scanBookDepth: int(c?.bookDepth),
      scanBookDepthSampled: c ? c.bookSampled : undefined,

      vixLevel: dec(vix?.level, 4),
      vixChange1d: dec(vix?.change1d, 4),
      vixChange5d: dec(vix?.change5d, 4),
      vixAsOf: vix?.asOf,

      rankGammaScore: dec(rc?.gammaScore, 4),
      rankFilterScore: dec(rc?.filterScore, 4),
      rankNotionalScore: dec(rc?.notionalScore, 4),
      rankVolOiScore: dec(rc?.volOiScore, 4),
      rankOrbScore: dec(rc?.orbScore, 4),
      rankTimeScore: dec(rc?.timeScore, 4),

      orbWidth: dec(orb?.width, 4),
      orbWidthPct: dec(orb?.widthPct, 6),
      orbVolume: dec(orb?.volume, 0),
      orbBarCount: int(orb?.barCount),
      orbTouchesHigh: int(orb?.touchesHigh),
      orbTouchesLow: int(orb?.touchesLow),

      breakoutBarOpen: dec(bar?.open, 4),
      breakoutBarHigh: dec(bar?.high, 4),
      breakoutBarLow: dec(bar?.low, 4),
      breakoutBarClose: dec(bar?.close, 4),
      breakoutBarSize: dec(bar?.size, 4),
      breakoutBarSizePct: dec(bar?.sizePct, 6),
      breakoutBarVolume: dec(bar?.volume, 0),
      minutesAfterOrb: int(input.scan?.minutesAfterOrb),
      minutesSinceOpenAtEmit: int(input.scan?.minutesSinceOpen),
      confirmationBarsOutsideOrb: int(input.scan?.confirmationBarsOutsideOrb),
      confirmationTicksOutsideOrb: int(input.scan?.confirmationTicksOutsideOrb),

      shortLegOccSymbol: sl?.occSymbol,
      shortLegDelta: dec(slc?.delta, 6),
      shortLegGamma: dec(slc?.gamma ?? sl?.gamma, 6),
      shortLegTheta: dec(slc?.theta, 6),
      shortLegVega: dec(slc?.vega, 6),
      shortLegRho: dec(slc?.rho, 6),
      shortLegIv: dec(sl?.impliedVolatility, 6),
      shortLegBid: dec(sl?.quoteBid ?? slc?.bid, 4),
      shortLegAsk: dec(sl?.quoteAsk ?? slc?.ask, 4),
      shortLegMark: dec(sl?.quoteMark ?? slc?.mark, 4),
      shortLegVolume: int(sl?.volume),
      shortLegOpenInterest: int(sl?.openInterest),
      spreadWidth: dec(width, 4),
      spreadMaxRisk: dec(maxRisk, 2),
      spreadMaxProfit: dec(maxProfit, 2),
      spreadNetDebitMid: dec(input.netDebitMid, 4),
    };
  }

  async function commitLiveRankedAlert(
    trade: any,
    rankScore: number,
    rankLabel: string,
    _isFallback: boolean = false,
  ): Promise<boolean> {
    // HARD guard: never emit outside NYSE regular hours, even when FORCE_MARKET_OPEN is on.
    // Option quotes are stale pre/post-market and produce garbage fills that ruin WR.
    if (!isNyseRegularSessionOpen()) {
      console.warn(
        `ALERT_COMMIT_SKIP symbol=${trade?.symbol ?? "?"} reason=outside_nyse_regular_hours`,
      );
      return false;
    }
    if (!isMarketOpen()) {
      console.warn(`ALERT_COMMIT_SKIP symbol=${trade?.symbol ?? "?"} reason=market_closed`);
      return false;
    }

    const strictHits = Number(trade?.filterHits ?? 0);
    if (!Number.isFinite(strictHits) || strictHits < LIVE_ALERT_FILTER_HITS_REQUIRED) {
      console.warn(
        `ALERT_COMMIT_SKIP symbol=${trade?.symbol ?? "?"} reason=filter_hits hits=${strictHits} min=${LIVE_ALERT_FILTER_HITS_REQUIRED}`,
      );
      return false;
    }

    const optNorm = String(trade?.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
    const symU = String(trade?.symbol ?? "").toUpperCase();
    const cooldownKey = `${symU}_${optNorm}`;
    const barEndMs = Number(trade?.breakoutBarEndMs ?? 0);
    if (Number.isFinite(barEndMs) && barEndMs > 0) {
      if (!isClosedBarFreshForLiveEmit(barEndMs)) {
        console.warn(
          `ALERT_COMMIT_SKIP symbol=${trade?.symbol ?? "?"} reason=stale_breakout_bar barEndMs=${barEndMs}`,
        );
        return false;
      }
      if (lastEmitBarEndByCooldownKey.get(cooldownKey) === barEndMs) {
        console.warn(
          `ALERT_COMMIT_SKIP symbol=${trade?.symbol ?? "?"} reason=duplicate_breakout_bar`,
        );
        return false;
      }
    }
    const memLast = lastEmitAtByCooldownKey.get(cooldownKey);
    if (memLast != null && Date.now() - memLast < ALERT_COOLDOWN_MS) {
      console.warn(
        `ALERT_COMMIT_SKIP symbol=${trade?.symbol ?? "?"} reason=memory_cooldown`,
      );
      return false;
    }

    const strikeLock = String(trade?.strikePrice ?? "");
    const expiryLock = String(trade?.expirationDate ?? "").trim();
    const inFlightKey = `${cooldownKey}_${strikeLock}_${expiryLock}`;
    if (liveEmitInFlight.has(inFlightKey)) {
      console.warn(`ALERT_COMMIT_SKIP symbol=${trade?.symbol ?? "?"} reason=emit_in_flight`);
      return false;
    }
    liveEmitInFlight.add(inFlightKey);

    try {
      try {
        const dup = await db
          .select({ id: optionTrades.id })
          .from(optionTrades)
          .where(
            and(
              eq(optionTrades.symbol, trade.symbol),
              eq(optionTrades.optionType, optNorm),
              gt(optionTrades.timestamp, new Date(Date.now() - ALERT_COOLDOWN_MS)),
              optionTradeIsVisible(),
            ),
          )
          .limit(1);
        if (dup.length > 0) {
          console.warn(
            `ALERT_COMMIT_SKIP symbol=${trade?.symbol ?? "?"} reason=dedupe symbol+direction within cooldown`,
          );
          return false;
        }
      } catch (e) {
        console.warn(`ALERT_COMMIT_DEDUPE_QUERY_FAIL ${(e as Error).message}`);
      }

    const strikeNum = parseFloat(String(trade.strikePrice));
    const expiry = expiryLock || String(trade.expirationDate ?? "").trim();
    const optionType = optNorm as "CALL" | "PUT";

    const spreadQuote = await quoteDebitSpreadForAlert(trade);
    const { usedDebitSpread, netDebitQuoted, netDebitMid, tosMark, spreadCommitShortK, spreadCommitExpiry } =
      spreadQuote;

    if (liveOpenDebitSpreadOnly() && !usedDebitSpread) {
      console.warn(
        `ALERT_COMMIT_SKIP symbol=${trade?.symbol ?? "?"} reason=spread_quote_required debit_only=1`,
      );
      return false;
    }

    const spreadOpen =
      usedDebitSpread
        ? validateSpreadOpenQuote({
            naturalNet: netDebitQuoted,
            midNet: netDebitMid,
            minPremium: LIVE_SPREAD_MIN_NET_DEBIT,
          })
        : null;
    if (usedDebitSpread && (!spreadOpen || !spreadOpen.ok)) {
      console.warn(
        `ALERT_COMMIT_SKIP symbol=${trade?.symbol ?? "?"} reason=spread_quote_invalid detail=${spreadOpen && !spreadOpen.ok ? spreadOpen.reason : "missing"}`,
      );
      return false;
    }

    const contractQty = Math.max(1, Math.min(30, Number(trade.contracts ?? 1) || 1));
    const displayPremium =
      spreadOpen?.ok
        ? spreadOpen.naturalNet
        : usedDebitSpread && netDebitQuoted != null && netDebitQuoted > 0
          ? netDebitQuoted
          : parseFloat(String(trade.premium ?? "0"));

    const tradeForInsert = {
      ...trade,
      optionType,
      contracts: contractQty,
      strategy: usedDebitSpread ? "DEBIT_SPREAD" : String(trade.strategy ?? "SINGLE"),
      shortStrikePrice:
        usedDebitSpread && spreadCommitShortK != null ? spreadCommitShortK.toFixed(2) : undefined,
      spreadNetDebit:
        usedDebitSpread && netDebitQuoted != null ? netDebitQuoted.toFixed(4) : undefined,
      premium: Number.isFinite(displayPremium) && displayPremium > 0
        ? displayPremium.toFixed(4)
        : trade.premium,
    };

    // Long-leg bid/ask on debit spreads mislead the UI (shows ~$1.18 long ask vs ~$0.59 spread net).
    if (!usedDebitSpread) {
      try {
        const occAlert = buildOccTicker(
          trade.symbol,
          strikeNum,
          trade.expirationDate,
          optionType,
        );
        const alertQ = await fetchLiveOptionQuote(trade.symbol, occAlert);
        if (alertQ?.bid != null && alertQ?.ask != null && alertQ.bid > 0 && alertQ.ask > 0) {
          (tradeForInsert as any).bidPrice = alertQ.bid.toFixed(4);
          (tradeForInsert as any).askPrice = alertQ.ask.toFixed(4);
        }
        if (alertQ?.mark != null && alertQ.mark > 0) {
          (tradeForInsert as any).markPrice = alertQ.mark.toFixed(4);
        }
      } catch {
        /* non-fatal — alert still persists with scanner premium */
      }
    }

    const {
      _spreadResolved: _omitSpread,
      emitSnapshot: snap,
      rankInputs,
      scanCapture: _omitScanCapture,
      rankComponents: _omitRankComponents,
      capture: _omitCapture,
      ...tradeForDb
    } = tradeForInsert as Record<string, unknown>;

    const liveEmittedAt = new Date();
    const inserted = await storage.insertTrade({
      ...(tradeForDb as typeof tradeForInsert),
      ...(snap ? alertSnapshotToDbColumns(snap as AlertFilterSnapshot) : {}),
      ...buildAlertCaptureColumns({
        scan: (tradeForInsert as any).scanCapture ?? null,
        rankComponents: (tradeForInsert as any).rankComponents ?? null,
        shortLeg: usedDebitSpread ? spreadQuote.shortLegCapture : null,
        longStrike: strikeNum,
        shortStrike: usedDebitSpread ? spreadCommitShortK : null,
        netDebit: usedDebitSpread ? netDebitQuoted : null,
        netDebitMid: usedDebitSpread ? netDebitMid : null,
      }),
      rankInputsJson: rankInputs != null ? JSON.stringify(rankInputs) : undefined,
      rankScore,
      rankLabel,
      timestamp: liveEmittedAt,
    });
    console.warn(
      usedDebitSpread && spreadCommitShortK != null
        ? `ALERT_EMITTED id=${inserted.id} symbol=${trade.symbol} direction=${trade.optionType} score=${rankScore} exec=debit_spread short=${spreadCommitShortK} at=${liveEmittedAt.toISOString()}`
        : `ALERT_EMITTED id=${inserted.id} symbol=${trade.symbol} direction=${trade.optionType} score=${rankScore} at=${liveEmittedAt.toISOString()}`,
    );
    // Capture only (Phase 14 + 16) — both are fire-and-forget so a failure cannot affect the alert.
    if (Number.isFinite(barEndMs) && barEndMs > 0) {
      void linkScannerCandidateBatch(`${symU}_${optNorm}_${barEndMs}`, Number(inserted.id));
    }
    {
      const scanCap = (tradeForInsert as any).scanCapture as ScannerTradeCapture | null | undefined;
      const emitIv = parseFloat(String(trade.impliedVolatility ?? ""));
      if (Number.isFinite(emitIv) && emitIv > 0) {
        const spotNum = parseFloat(String(trade.stockPrice ?? ""));
        void recordIvObservations([
          {
            symbol: symU,
            tradeDate: todayET(),
            observedAtMs: String(liveEmittedAt.getTime()),
            occSymbol: scanCap?.occSymbol ?? null,
            optionType: optNorm,
            strikePrice: Number.isFinite(strikeNum) ? strikeNum.toFixed(2) : null,
            expirationDate: expiry || null,
            daysToExpiration: scanCap?.daysToExpiration ?? null,
            impliedVolatility: emitIv.toFixed(6),
            atmImpliedVolatility: null,
            stockPrice: Number.isFinite(spotNum) ? spotNum.toFixed(4) : null,
            vixLevel: scanCap?.vix != null ? scanCap.vix.level.toFixed(4) : null,
            source: "emit",
          },
        ]);
      }
    }

    const emitMs = liveEmittedAt.getTime();
    lastAlertTime[trade.symbol] = emitMs;
    lastAlertDirection[trade.symbol] = trade.optionType.toUpperCase().startsWith("C") ? "CALL" : "PUT";
    lastEmitAtByCooldownKey.set(cooldownKey, emitMs);
    if (Number.isFinite(barEndMs) && barEndMs > 0) {
      lastEmitBarEndByCooldownKey.set(cooldownKey, barEndMs);
    }

    const direction = "LONG";
    const livePrices = await fetchLivePrices();
    let realStockNow = livePrices[trade.symbol];
    if (!Number.isFinite(realStockNow) || !(realStockNow > 0)) {
      const fetched = await fetchPriceForSymbol(trade.symbol);
      if (fetched != null && Number.isFinite(fetched) && fetched > 0) {
        realStockNow = fetched;
      }
    }
    if (!Number.isFinite(realStockNow) || !(realStockNow > 0)) {
      const sp = parseFloat(String(trade.stockPrice));
      if (Number.isFinite(sp) && sp > 0) {
        realStockNow = sp;
      }
    }

    const scannerPremium = parseFloat(String(trade.premium ?? "0"));

    const rawEntryDebit =
      spreadOpen?.ok && tosMark != null && tosMark > 0
        ? tosMark
        : usedDebitSpread
          ? NaN
          : Number.isFinite(scannerPremium) && scannerPremium > 0
            ? scannerPremium
            : NaN;

    const entryPremiumNumber = Number.isFinite(rawEntryDebit) && rawEntryDebit > 0 ? rawEntryDebit : NaN;
    const skipBookPricing = !Number.isFinite(entryPremiumNumber) || entryPremiumNumber <= 0;
    const skipBookStock = !Number.isFinite(realStockNow) || !(realStockNow > 0);
    const entryPremium = Number.isFinite(entryPremiumNumber) ? entryPremiumNumber.toFixed(4) : "0.0000";

    const positionStrategy = usedDebitSpread ? "DEBIT_SPREAD" : "SINGLE";
    const openBookRow = usedDebitSpread || !liveOpenDebitSpreadOnly();
    if (!openBookRow) {
      console.warn(
        `OPEN_BOOK_SKIP_NEEDS_SPREAD symbol=${trade.symbol} alertId=${inserted.id} debit_only=1 set LIVE_OPEN_DEBIT_SPREAD_ONLY=0 to allow single-leg fallback`,
      );
    } else if (skipBookPricing || skipBookStock) {
      console.warn(
        `OPEN_BOOK_SKIP_BAD_MARK symbol=${trade.symbol} alertId=${inserted.id} bad_premium=${skipBookPricing} bad_stock=${skipBookStock} rawDebit=${String(rawEntryDebit)} stock=${String(realStockNow)}`,
      );
    } else {
    const positionExpiry =
      usedDebitSpread && spreadCommitExpiry ? spreadCommitExpiry : trade.expirationDate;

    await maybeAutoPaperOrderFromAlert({
      id: inserted.id,
      symbol: trade.symbol,
      premium: entryPremium,
      orderLimitDebit: entryPremium,
      longStrike: trade.strikePrice,
      shortStrike: usedDebitSpread && spreadCommitShortK != null ? spreadCommitShortK : undefined,
      expirationDate: positionExpiry,
      optionType: trade.optionType,
      contracts: contractQty,
    });
    if (await liveBrokerDidNotFill(inserted.id)) {
      await dropUnfilledLiveTracker(inserted.id, "schwab_unfilled");
      return true;
    }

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

    const existingForAlert = await db
      .select({ id: backtestPositions.id })
      .from(backtestPositions)
      .where(eq(backtestPositions.alertId, inserted.id))
      .limit(1);
    const existingOpenSameContract = existingForAlert.length > 0 ? existingForAlert : await db
      .select({ id: backtestPositions.id })
      .from(backtestPositions)
      .where(
        and(
          eq(backtestPositions.status, "OPEN"),
          eq(backtestPositions.symbol, trade.symbol),
          eq(backtestPositions.optionType, trade.optionType),
          eq(backtestPositions.strikePrice, trade.strikePrice),
          eq(backtestPositions.expirationDate, positionExpiry),
          ...(usedDebitSpread && spreadCommitShortK != null
            ? [eq(backtestPositions.shortStrikePrice, spreadCommitShortK.toFixed(2))]
            : []),
        ),
      )
      .limit(1);
    if (existingOpenSameContract.length > 0) {
      console.warn(
        `↩️ Skipping duplicate OPEN insert for ${trade.symbol} ${trade.optionType} ${trade.strikePrice}${usedDebitSpread && spreadCommitShortK != null ? `/${spreadCommitShortK}` : ""} ${positionExpiry}`,
      );
    } else {
      const bp = await storage.insertBacktestPosition({
        alertId: inserted.id,
        symbol: trade.symbol,
        direction,
        strategy: positionStrategy,
        strikePrice: trade.strikePrice,
        shortStrikePrice:
          usedDebitSpread && spreadCommitShortK != null ? String(spreadCommitShortK.toFixed(2)) : null,
        optionIV: trade.impliedVolatility,
        expirationDate: positionExpiry,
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
      if (usedDebitSpread && spreadCommitShortK != null && bp?.id != null) {
        liveDebitSpreadShortKByPositionId.set(Number(bp.id), spreadCommitShortK);
        const basisNatural =
          spreadOpen?.ok
            ? spreadOpen.naturalNet
            : netDebitQuoted != null && netDebitQuoted > 0
              ? netDebitQuoted
              : entryPremiumNumber;
        if (Number.isFinite(basisNatural) && basisNatural > 0) {
          spreadPnlBasisMidByPositionId.set(Number(bp.id), basisNatural);
          alertSpreadBasisByAlertId.set(Number(inserted.id), basisNatural);
        }
        const [filledBuy] = await db
          .select()
          .from(brokerPaperOrders)
          .where(and(
            eq(brokerPaperOrders.sourceAlertId, inserted.id),
            eq(brokerPaperOrders.side, "BUY"),
            eq(brokerPaperOrders.status, "FILLED"),
          ))
          .limit(1);
        const execEntry = Number(filledBuy?.fillPrice);
        if (filledBuy && execEntry > 0) {
          await applySchwabExecutionToPosition({
            orderId: String(filledBuy.id),
            alertId: inserted.id,
            side: "BUY",
            premium: execEntry,
          });
        }
      }
      console.log(
        usedDebitSpread && spreadCommitShortK != null
          ? `📊 Live opened (debit spread / journal) ${direction} ${trade.symbol} ${trade.optionType} net ~$${entryPremium} strike ${trade.strikePrice} short ${spreadCommitShortK} stock $${realStockNow.toFixed(2)}`
          : `📊 Backtest opened (live): ${direction} ${trade.symbol} ${trade.optionType} @ $${entryPremium} (stock $${realStockNow.toFixed(2)})`,
      );
    }
    }
    return true;
    } finally {
      liveEmitInFlight.delete(inFlightKey);
    }
  }

  // Production: only mandated trace strings (plus POSITION_PNL_UPDATE on warn path).
  // TEMP alert pipeline traces only (recovery); keep allowlist below in sync if any use console.log.
  if (process.env.NODE_ENV === "production") {
    const originalLog = console.log;
    console.log = (...args: any[]) => {
      const msg = args.join(" ");
      if (
        msg.includes("SCANNER_TICK") ||
        msg.includes("SCAN_QUALIFIED") ||
        msg.includes("FINAL_SELECTION") ||
        msg.includes("ALERT_EMITTED") ||
        msg.includes("REJECT_REASON")
      ) {
        originalLog(...args);
      }
    };
  }

  // Scan every 5s — live Schwab quotes + fresh closed 5m bar only.
  setInterval(async () => {
    if (!isMarketOpen()) return;
    if (scannerTickRunning) return;
    scannerTickRunning = true;
    let emittedThisTick = 0;
    const emitRejects: Record<string, number> = {};
    const emitDetail: string[] = [];
    let qualifiedCount = 0;
    const bumpReject = (reason: string, symbol: string, extra = "") => {
      emitRejects[reason] = (emitRejects[reason] ?? 0) + 1;
      if (emitDetail.length < 12) {
        emitDetail.push(`${symbol}:${reason}${extra ? `:${extra}` : ""}`);
      }
    };
    try {
      pruneLiveEmitMemory();
      console.warn("SCANNER_TICK");

      const connectedSchwab =
        schwabTokensByUserId.size + schwabPaperTokensByUserId.size;
      if (connectedSchwab === 0) {
        console.warn(
          "SCANNER_NO_SCHWAB: no OAuth tokens in DB — connect Schwab in Settings or alerts cannot fire",
        );
      }

      await updateRealPriceState(); // refresh live prices, lock ORB, update ticks

      const etNow = todayET();
      const qualifiedTrades = await generateQualifiedTrades();
      qualifiedCount = qualifiedTrades.length;
      const symDirFull =
        qualifiedTrades.length === 0
          ? "none"
          : qualifiedTrades
              .map((t) => `${String(t.symbol ?? "").toUpperCase()}_${String(t.optionType ?? "").toUpperCase().startsWith("P") ? "P" : "C"}`)
              .join(",");
      console.warn(`SCAN_QUALIFIED count=${qualifiedTrades.length} syms=${symDirFull}`);

      const paceCtx = await getRankThrottleContext(db, etNow, Date.now());
      const paceNow = Date.now();
      if (
        qualifiedTrades.length > 0 &&
        isRankedAlertSpacingBlocked(paceCtx.lastAlertAtMs, paceNow, paceCtx.dailyCapitalUsed)
      ) {
        const since = paceCtx.lastAlertAtMs != null ? paceNow - paceCtx.lastAlertAtMs : 0;
        bumpReject("pace_wait", "ALL", `since=${since}`);
        console.warn(
          `SCAN_PACE_WAIT ms_since_last=${since} need=${minMsBetweenRankedAlerts(paceCtx.dailyCapitalUsed)} capital=$${paceCtx.dailyCapitalUsed.toFixed(0)} target=$${MIN_CAPITAL_TARGET_USD}`,
        );
      } else if (qualifiedTrades.length > 0) {
      const emitOrder = [...qualifiedTrades].sort((a, b) => {
        const sa = computeLiveSignalScore(a, Date.now()).score;
        const sb = computeLiveSignalScore(b, Date.now()).score;
        return sb - sa;
      });
      const openBook = await storage.getOpenBacktestPositions();
      const openSymDirKeys = new Set(
        openBook.map((p) => {
          const sym = String(p.symbol ?? "").toUpperCase();
          const dir = String(p.optionType ?? "").toUpperCase().startsWith("P") ? "P" : "C";
          return `${sym}_${dir}`;
        }),
      );

      for (const trade of emitOrder) {
        if (emittedThisTick >= maxEmitsPerScannerTick(paceCtx.dailyCapitalUsed)) break;
        const atMs = Date.now();
        const ranked = computeLiveSignalScore(trade, atMs);
        const emitSym = String(trade.symbol ?? "").toUpperCase();
        const emitDir = String(trade.optionType ?? "").toUpperCase().startsWith("P") ? "P" : "C";
        if (LIVE_EMIT_SYMBOL_BLOCKLIST.has(emitSym)) {
          bumpReject("symbol_blocked", emitSym);
          continue;
        }
        if (openSymDirKeys.has(`${emitSym}_${emitDir}`)) {
          bumpReject("open_position", emitSym);
          console.warn(
            `REJECT_REASON symbol=${trade.symbol} reason=open_position hits=${trade.filterHits ?? "?"} label=${ranked.label} score=${ranked.score}`,
          );
          continue;
        }

        let tctx = await getRankThrottleContext(db, etNow, atMs);
        const execTrade = await buildEmitTradeWithExecution(trade, tctx.dailyCapitalUsed);
        const spreadResolved =
          (execTrade as any)._spreadResolved ??
          (await quoteDebitSpreadForAlert(execTrade as any));

        if (liveOpenDebitSpreadOnly() && !spreadResolved.usedDebitSpread) {
          bumpReject("spread_quote_required", emitSym);
          console.warn(
            `REJECT_REASON symbol=${trade.symbol} reason=spread_quote_required hits=${trade.filterHits ?? "?"} label=${ranked.label} score=${ranked.score}`,
          );
          logAlertControlDecision({
            symbol: trade.symbol,
            score: ranked.score,
            label: ranked.label,
            tradeCost: estimateLiveTradeCapitalUsd(execTrade),
            dailyCapitalUsed: tctx.dailyCapitalUsed,
            alertsSentToday: tctx.sentToday,
            decision: "BLOCKED",
            reason: "spread_quote_required",
          });
          continue;
        }

        const isDebitSpreadExec = String(execTrade.strategy ?? "").toUpperCase() === "DEBIT_SPREAD";
        // Emit gate caps apply to mid−mid net (same basis as before natural-net display fix).
        // Alert/commit still use Schwab natural net on execTrade.premium.
        const flowGatePremium =
          isDebitSpreadExec &&
          spreadResolved.netDebitMid != null &&
          spreadResolved.netDebitMid > 0
            ? spreadResolved.netDebitMid
            : parseFloat(String(execTrade.premium ?? trade.premium ?? 0));

        const flowGate = passesLiveQualityEmitGate({
          symbol: emitSym,
          optionType: execTrade.optionType ?? trade.optionType,
          stockPrice: parseFloat(String(execTrade.stockPrice ?? trade.stockPrice ?? 0)),
          openingHigh: parseFloat(String(execTrade.openingHigh ?? trade.openingHigh ?? 0)),
          openingLow: parseFloat(String(execTrade.openingLow ?? trade.openingLow ?? 0)),
          volume: Number(execTrade.volume ?? trade.volume ?? 0),
          openInterest: Number(execTrade.openInterest ?? trade.openInterest ?? 0),
          premium: flowGatePremium,
          // Notional/flow gates measure the underlying single-leg flow, not the spread net debit.
          notionalPremium: parseFloat(String(trade.premium ?? 0)),
          premiumFloor:
            isDebitSpreadExec ? LIVE_SPREAD_MIN_NET_DEBIT : COND_MIN_PREMIUM,
          filterHits: Number(execTrade.filterHits ?? trade.filterHits ?? 0),
          rankScore: ranked.score,
          gamma: parseFloat(String(execTrade.gamma ?? trade.gamma ?? 0)),
          minsSinceOpenEt: minutesSinceMarketOpenEt(atMs),
        });
        if (!flowGate.ok) {
          bumpReject(`flow_${flowGate.reason}`, emitSym);
          console.warn(
            `REJECT_REASON symbol=${trade.symbol} reason=flow_quality_${flowGate.reason} hits=${trade.filterHits ?? "?"} label=${ranked.label} score=${ranked.score}`,
          );
          logAlertControlDecision({
            symbol: trade.symbol,
            score: ranked.score,
            label: ranked.label,
            tradeCost: estimateLiveTradeCapitalUsd(execTrade),
            dailyCapitalUsed: tctx.dailyCapitalUsed,
            alertsSentToday: tctx.sentToday,
            decision: "BLOCKED",
            reason: `flow_quality:${flowGate.reason}`,
          });
          continue;
        }

        const sideways = await evaluateSidewaysPreTradeFilter({
          trade: execTrade as any,
          score: ranked.score,
        });
        if (sideways.blocked) {
          bumpReject(`sideways_${sideways.reason ?? "blocked"}`, emitSym);
          console.warn(
            `REJECT_REASON symbol=${trade.symbol} reason=sideways_filter hits=${trade.filterHits ?? "?"} label=${ranked.label} score=${ranked.score} detail=${sideways.reason ?? ""}`,
          );
          logAlertControlDecision({
            symbol: trade.symbol,
            score: ranked.score,
            label: ranked.label,
            tradeCost: estimateLiveTradeCapitalUsd(execTrade),
            dailyCapitalUsed: tctx.dailyCapitalUsed,
            alertsSentToday: tctx.sentToday,
            decision: "BLOCKED",
            reason: `sideways_filter:${sideways.reason}`,
          });
          continue;
        }

        const ev = await evaluateLiveAlertEmit(
          db,
          etNow,
          { ...execTrade, symbol: execTrade.symbol },
          ranked.score,
          ranked.label,
          atMs,
          tctx,
        );

        if (!ev.ok) {
          bumpReject(String(ev.reason ?? "emit_block"), emitSym);
          console.warn(
            `REJECT_REASON symbol=${trade.symbol} reason=${ev.reason} hits=${trade.filterHits ?? "?"} label=${ranked.label} score=${ranked.score}`,
          );
          logAlertControlDecision({
            symbol: trade.symbol,
            score: ranked.score,
            label: ranked.label,
            tradeCost: ev.tradeCost,
            dailyCapitalUsed: ev.dailyCapitalUsed,
            alertsSentToday: ev.alertsSentToday,
            decision: "BLOCKED",
            reason: ev.reason,
          });
          continue;
        }

        const reservation = await reserveDailyCapitalForEmit(db, etNow, ev.tradeCost);
        if (!reservation.ok) {
          bumpReject("capital_limit", emitSym);
          console.warn(
            `REJECT_REASON symbol=${trade.symbol} reason=capital_limit hits=${trade.filterHits ?? "?"} label=${ranked.label} score=${ranked.score}`,
          );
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
          continue;
        }

        const selDir = String(trade.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
        console.warn(`FINAL_SELECTION symbol=${trade.symbol} direction=${selDir} score=${ranked.score}`);

        try {
          const committed = await commitLiveRankedAlert(
            {
              ...execTrade,
              emitSnapshot: trade.emitSnapshot,
              scanCapture: trade.capture,
              rankComponents: ranked.components,
              rankInputs: {
                gamma: parseFloat(String(trade.gamma)),
                volume: Number(trade.volume),
                openInterest: Number(trade.openInterest),
                premium: parseFloat(String(trade.premium)),
                filterHits: Number(trade.filterHits),
                stockPrice: parseFloat(String(trade.stockPrice)),
                openingHigh: parseFloat(String(trade.openingHigh)),
                openingLow: parseFloat(String(trade.openingLow)),
                optionType: String(trade.optionType),
                atMs,
              },
            } as any,
            ranked.score,
            ranked.label,
            (execTrade.filterHits || 5) < 5,
          );
          if (!committed) {
            bumpReject("alert_commit_skip", emitSym);
            console.warn(
              `REJECT_REASON symbol=${trade.symbol} reason=alert_commit_skip hits=${trade.filterHits ?? "?"} label=${ranked.label} score=${ranked.score}`,
            );
          }
          if (committed) {
            emittedThisTick += 1;
            openSymDirKeys.add(`${emitSym}_${emitDir}`);
            const freshPace = await getRankThrottleContext(db, etNow, Date.now());
            if (emittedThisTick >= maxEmitsPerScannerTick(freshPace.dailyCapitalUsed)) break;
          }
        } finally {
          releaseDailyCapitalReservation(etNow, ev.tradeCost);
        }

        await getRankThrottleContext(db, etNow, Date.now());
      }
      }

    } catch (err) {
      console.error("Error inserting qualified trade:", err);
    } finally {
      lastEmitDiag = {
        at: Date.now(),
        qualified: qualifiedCount,
        emitted: emittedThisTick,
        rejects: { ...emitRejects },
        detail: [...emitDetail],
      };
      scannerTickRunning = false;
      if (scannerChainCache.size > SCANNER_CHAIN_CACHE_MAX) {
        scannerChainCache.clear();
      }
    }
  }, 8_000);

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
    mode: "entry" | "exit" | "spread_sell" = "exit",
  ): Promise<number | null> {
    const q = await fetchLiveOptionQuote(underlying, optionContract);
    if (!q) return null;
    try {
      if (mode === "entry") {
        if (q.ask != null && q.ask > 0) return q.ask;
        return null;
      }
      if (mode === "spread_sell") {
        if (q.bid != null && q.bid > 0) return q.bid;
        if (q.last != null && q.last > 0) return q.last;
        return null;
      }
      // Exit is a sell-to-close, so it prices at the bid. No last-trade or day-close
      // substitution — a print from earlier is not a price we can exit at now.
      if (q.bid != null && q.bid > 0) return q.bid;
      return null;
    } catch { /* ignore */ }
    return null;
  }

  // Fetch live option quote (bid/ask/last) from Schwab for a specific contract.
  async function fetchLiveOptionQuote(underlying: string, optionContract: string): Promise<{ bid: number | null; ask: number | null; mark: number | null; last: number | null; quotedAtMs: number; brokerQuoteTimeMs: number | null } | null> {
    const batch = await fetchSchwabOptionQuotesBatch([optionContract]);
    const q = batch.get(optionContract);
    if (!q) return null;
    try {
      const bid = q.bid;
      const ask = q.ask;
      if (bid === null && ask === null && q.mark == null) return null;
      return { bid, ask, mark: q.mark, last: null, quotedAtMs: q.quotedAtMs, brokerQuoteTimeMs: q.brokerQuoteTimeMs };
    } catch {
      return null;
    }
  }

  /**
   * After restart, re-derive short strike for spread-style entries when net marks ≈ stored entry (no DB field).
   */
  async function resolveDebitSpreadShortKForOpenPosition(pos: {
    id: number;
    symbol: string;
    strikePrice?: string | null;
    expirationDate?: string | null;
    optionType?: string | null;
    stockEntryPrice?: string | null;
    entryPrice?: string | null;
  }): Promise<number | null> {
    if (!liveDebitSpreadExecutionEnabled()) return null;
    if (liveDebitSpreadShortKByPositionId.has(pos.id)) {
      return liveDebitSpreadShortKByPositionId.get(pos.id)!;
    }
    const strike = parseFloat(String(pos.strikePrice ?? ""));
    const expiry = String(pos.expirationDate ?? "");
    const symbol = String(pos.symbol ?? "");
    const dir = String(pos.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
    if (!Number.isFinite(strike) || strike <= 0 || !expiry || !symbol) return null;
    try {
      const spot = parseFloat(String(pos.stockEntryPrice ?? "0"));
      const { expGte, expLte } = getSnapshotExpirationRange();
      const chain = await fetchSchwabOptionChain(
        symbol,
        dir === "CALL" ? "call" : "put",
        expGte,
        expLte,
      );
      if (!Number.isFinite(spot) || spot <= 0) {
        console.warn(`SPREAD_SHORTK_DATA_UNAVAILABLE symbol=${symbol} missing=stock_entry_price`);
        return null;
      }
      const shortC = pickDebitSpreadShortContract(chain, expiry, strike, spot, dir);
      if (shortC == null || !Number.isFinite(shortC.strikePrice) || Math.abs(shortC.strikePrice - strike) < 1e-9) {
        return null;
      }
      const shortK = shortC.strikePrice;
      const occL = buildOccTicker(symbol, strike, expiry, dir);
      const occS = buildOccTicker(symbol, shortK, expiry, dir);
      const longPx = await fetchLiveOptionPrice(symbol, occL, "entry");
      const shortPx = await fetchLiveOptionPrice(symbol, occS, "spread_sell");
      if (longPx == null || shortPx == null || !(longPx > shortPx)) return null;
      const net = longPx - shortPx;
      const entry = parseFloat(String(pos.entryPrice ?? ""));
      if (!Number.isFinite(entry) || entry <= 0) return null;
      if (Math.abs(net - entry) / entry > 0.45) return null;
      liveDebitSpreadShortKByPositionId.set(pos.id, shortK);
      // Persist so future ticks (and after the daily memory clear) read the short leg straight from
      // the DB instead of re-deriving it from thin early-session quotes.
      try {
        await db
          .update(backtestPositions)
          .set({ shortStrikePrice: shortK.toFixed(2) })
          .where(eq(backtestPositions.id, pos.id));
      } catch { /* best-effort persist */ }
      return shortK;
    } catch {
      return null;
    }
  }

  /** Fills `short_strike_price` for older OPEN debit spreads using live chain (same resolver as runtime). */
  async function backfillMissingSpreadShortStrikesFromChain(): Promise<void> {
    try {
      const rows = await db
        .select()
        .from(backtestPositions)
        .where(
          and(
            eq(backtestPositions.status, "OPEN"),
            eq(backtestPositions.strategy, "DEBIT_SPREAD"),
            isNull(backtestPositions.shortStrikePrice),
          ),
        );
      for (const p of rows) {
        const pid = Number(p.id);
        if (!Number.isFinite(pid)) continue;
        const aid = Number(p.alertId ?? 0);
        if (Number.isFinite(aid) && aid > 0) {
          await hydrateShortStrikeFromAlert({
            id: pid,
            alertId: aid,
            shortStrikePrice: p.shortStrikePrice,
          });
          if (liveDebitSpreadShortKByPositionId.has(pid)) continue;
        }
        const sk = await resolveDebitSpreadShortKForOpenPosition({
          id: pid,
          symbol: String(p.symbol ?? ""),
          strikePrice: p.strikePrice,
          expirationDate: p.expirationDate,
          optionType: p.optionType,
          stockEntryPrice: p.stockEntryPrice,
          entryPrice: p.entryPrice,
        });
        if (sk != null && Number.isFinite(sk) && sk > 0) {
          await db
            .update(backtestPositions)
            .set({ shortStrikePrice: sk.toFixed(2) })
            .where(eq(backtestPositions.id, pid));
          liveDebitSpreadShortKByPositionId.set(pid, sk);
          console.warn(`BACKFILL_SPREAD_SHORT id=${pid} symbol=${p.symbol} short=${sk}`);
        }
      }
    } catch (e) {
      console.warn(`backfillMissingSpreadShortStrikesFromChain: ${(e as Error).message}`);
    }
  }

  /** Correct OPEN spread rows that were booked at single-leg premium instead of natural net debit. */
  async function repairSpreadEntryPricesFromAlerts(): Promise<void> {
    try {
      const rows = await db
        .select()
        .from(backtestPositions)
        .where(and(eq(backtestPositions.status, "OPEN"), eq(backtestPositions.strategy, "DEBIT_SPREAD")));
      for (const p of rows) {
        const pid = Number(p.id);
        const alertId = Number(p.alertId);
        if (!Number.isFinite(pid) || !Number.isFinite(alertId)) continue;
        const longK = parseFloat(String(p.strikePrice ?? ""));
        const shortK = parseFloat(String(p.shortStrikePrice ?? ""));
        const width = spreadWidthUsd(longK, shortK);
        const entryStored = parseFloat(String(p.entryPrice ?? ""));
        const [alertRow] = await db
          .select({ spreadNetDebit: optionTrades.spreadNetDebit })
          .from(optionTrades)
          .where(eq(optionTrades.id, alertId))
          .limit(1);
        const naturalEntry = parseFloat(String(alertRow?.spreadNetDebit ?? ""));
        if (!Number.isFinite(naturalEntry) || naturalEntry <= 0) continue;
        const looksLikeLongLegOnly =
          width != null && Number.isFinite(entryStored) && entryStored > width + 0.05;
        const farFromNatural =
          Number.isFinite(entryStored) &&
          entryStored > 0 &&
          Math.abs(entryStored - naturalEntry) / naturalEntry > 0.2;
        if (!looksLikeLongLegOnly && !farFromNatural) {
          spreadPnlBasisMidByPositionId.set(pid, naturalEntry);
          alertSpreadBasisByAlertId.set(alertId, naturalEntry);
          continue;
        }
        console.warn(
          `REPAIR_SPREAD_ENTRY_SKIP id=${pid} symbol=${p.symbol} stored=${entryStored.toFixed(4)} alertNatural=${naturalEntry.toFixed(4)} — reset test run to clear bad entry`,
        );
      }
    } catch (e) {
      console.warn(`repairSpreadEntryPricesFromAlerts: ${(e as Error).message}`);
    }
  }

  function resolveShortStrikeSync(pos: {
    id?: number;
    shortStrikePrice?: string | null;
    strategy?: string | null;
  }): number | null {
    const shortFromDb = pos.shortStrikePrice;
    if (shortFromDb != null && String(shortFromDb).trim() !== "") {
      const sk = parseFloat(String(shortFromDb));
      if (Number.isFinite(sk) && sk > 0) {
        if (pos.id != null) liveDebitSpreadShortKByPositionId.set(Number(pos.id), sk);
        return sk;
      }
    }
    if (pos.id != null && liveDebitSpreadShortKByPositionId.has(pos.id)) {
      return liveDebitSpreadShortKByPositionId.get(pos.id)!;
    }
    return null;
  }

  function isSpreadPosition(pos: {
    id?: number;
    shortStrikePrice?: string | null;
    strategy?: string | null;
  }): boolean {
    const strat = String(pos.strategy ?? "").toUpperCase();
    return (
      strat === "DEBIT_SPREAD" ||
      (pos.shortStrikePrice != null && String(pos.shortStrikePrice).trim() !== "") ||
      (pos.id != null && liveDebitSpreadShortKByPositionId.has(Number(pos.id)))
    );
  }

  function quoteOccTickersForPosition(pos: {
    id?: number;
    strikePrice?: string | null;
    expirationDate?: string | null;
    optionType?: string | null;
    symbol?: string | null;
    shortStrikePrice?: string | null;
    strategy?: string | null;
  }, shortK: number | null): string[] {
    const strike = parseFloat(String(pos.strikePrice ?? ""));
    const expiry = String(pos.expirationDate ?? "");
    const symbol = String(pos.symbol ?? "");
    const isCall = String(pos.optionType ?? "").toUpperCase().startsWith("C");
    if (!Number.isFinite(strike) || strike <= 0 || !expiry || !symbol) return [];
    if (shortK != null && shortK > 0 && isSpreadPosition(pos)) {
      return [
        buildOccTicker(symbol, strike, expiry, isCall ? "CALL" : "PUT"),
        buildOccTicker(symbol, shortK, expiry, isCall ? "CALL" : "PUT"),
      ];
    }
    return [buildOccTicker(symbol, strike, expiry, pos.optionType as string)];
  }

  async function hydrateShortStrikeFromAlert(pos: {
    id: number;
    alertId?: number | null;
    shortStrikePrice?: string | null;
  }): Promise<void> {
    if (resolveShortStrikeSync(pos) != null) return;
    const aid = Number(pos.alertId ?? 0);
    if (!Number.isFinite(aid) || aid <= 0) return;
    try {
      const [row] = await db
        .select({ shortStrike: optionTrades.shortStrikePrice })
        .from(optionTrades)
        .where(eq(optionTrades.id, aid))
        .limit(1);
      const sk = parseFloat(String(row?.shortStrike ?? ""));
      if (!Number.isFinite(sk) || sk <= 0) return;
      liveDebitSpreadShortKByPositionId.set(pos.id, sk);
      if (pos.shortStrikePrice == null || String(pos.shortStrikePrice).trim() === "") {
        await db
          .update(backtestPositions)
          .set({ shortStrikePrice: sk.toFixed(2) })
          .where(eq(backtestPositions.id, pos.id));
      }
    } catch {
      /* best-effort */
    }
  }

  async function ensureSpreadShortStrikesResolved(open: Array<{
    id: number;
    alertId?: number | null;
    symbol: string;
    strikePrice?: string | null;
    expirationDate?: string | null;
    optionType?: string | null;
    stockEntryPrice?: string | null;
    entryPrice?: string | null;
    shortStrikePrice?: string | null;
    strategy?: string | null;
  }>): Promise<void> {
    for (const pos of open) {
      if (!isSpreadPosition(pos)) continue;
      if (resolveShortStrikeSync(pos) != null) continue;
      await hydrateShortStrikeFromAlert(pos);
      if (resolveShortStrikeSync(pos) != null) continue;
      await resolveDebitSpreadShortKForOpenPosition({
        id: Number(pos.id),
        symbol: String(pos.symbol ?? ""),
        strikePrice: pos.strikePrice,
        expirationDate: pos.expirationDate,
        optionType: pos.optionType,
        stockEntryPrice: pos.stockEntryPrice,
        entryPrice: pos.entryPrice,
      });
    }
  }

  async function preloadMonitorQuoteBatch(
    open: Array<{
      id: number;
      strikePrice?: string | null;
      expirationDate?: string | null;
      optionType?: string | null;
      symbol?: string | null;
      shortStrikePrice?: string | null;
      strategy?: string | null;
    }>,
  ): Promise<Map<string, SchwabLegQuote>> {
    const occs = new Set<string>();
    for (const pos of open) {
      for (const occ of quoteOccTickersForPosition(pos, resolveShortStrikeSync(pos))) {
        occs.add(occ);
      }
    }
    if (occs.size === 0) return new Map();
    return fetchSchwabOptionQuotesBatch([...occs]);
  }

  // Reprice an option position: use live Schwab option quote only.
  async function repriceOptionPositionAsync(
    pos: {
    id?: number;
    alertId?: number | null;
    entryPrice: string | null;
    strikePrice?: string | null;
    optionIV?: string | null;
    expirationDate?: string | null;
    optionType?: string | null;
    symbol?: string | null;
    direction?: string | null;
    stockEntryPrice?: string | null;
    shortStrikePrice?: string | null;
    strategy?: string | null;
  },
    preloadedQuotes?: Map<string, SchwabLegQuote>,
  ): Promise<{
    currentPremium: number;
    pnlPct: number;
    fromLive: boolean;
    quoteFresh: boolean;
    dataUnavailable: string | null;
  }> {
    // Abort marker: no price, no P&L, and the exact field that was missing. Callers gate on
    // `fromLive`, so nothing downstream can consume a substituted value.
    const dataUnavailable = (field: string) => {
      console.warn(
        `POSITION_DATA_UNAVAILABLE id=${pos.id ?? "?"} symbol=${pos.symbol ?? "?"} missing=${field}`,
      );
      return {
        currentPremium: NaN,
        pnlPct: NaN,
        fromLive: false,
        quoteFresh: false,
        dataUnavailable: field,
      };
    };
    const entryPremium = parseFloat(pos.entryPrice as string);
    const strike = parseFloat(pos.strikePrice as string);
    const expiry = pos.expirationDate as string;
    const symbol = pos.symbol as string;
    const optStr = String(pos.optionType ?? "");
    const isCall = optStr.toUpperCase().startsWith("C");

    let shortK: number | null = resolveShortStrikeSync(pos);

    const isSpreadBook = isSpreadPosition(pos);

    if (isSpreadBook && (shortK == null || !(shortK > 0)) && pos.id != null) {
      const resolved = await resolveDebitSpreadShortKForOpenPosition({
        id: Number(pos.id),
        symbol: String(pos.symbol ?? ""),
        strikePrice: pos.strikePrice,
        expirationDate: pos.expirationDate,
        optionType: pos.optionType,
        stockEntryPrice: pos.stockEntryPrice,
        entryPrice: pos.entryPrice,
      });
      if (resolved != null && Number.isFinite(resolved) && resolved > 0) {
        shortK = resolved;
      }
    }

    if (
      shortK != null &&
      Number.isFinite(shortK) &&
      shortK > 0 &&
      strike > 0 &&
      expiry &&
      symbol
    ) {
      const occLong = buildOccTicker(symbol, strike, expiry, isCall ? "CALL" : "PUT");
      const occShort = buildOccTicker(symbol, shortK, expiry, isCall ? "CALL" : "PUT");
      const batch =
        preloadedQuotes ??
        (await fetchSchwabOptionQuotesBatch([occLong, occShort]));
      const longLeg = batch.get(occLong) ?? null;
      const shortLeg = batch.get(occShort) ?? null;

      // Always-on surfacing of a one-sided/empty data gap — the only way a spread mark can silently go
      // wrong is a missing leg quote (Schwab auth/rate-limit, or a wrong short strike with no contract).
      // Throttled per position so it never floods the log.
      if (longLeg == null || shortLeg == null) {
        if (pos.id != null) {
          const nowMs = Date.now();
          const lastWarn = spreadLegGapWarnMsByPositionId.get(Number(pos.id)) ?? 0;
          if (nowMs - lastWarn > 60_000) {
            spreadLegGapWarnMsByPositionId.set(Number(pos.id), nowMs);
            console.warn(
              `SPREAD_LEG_NO_QUOTE id=${pos.id} symbol=${symbol} long=${strike}(${longLeg ? "ok" : "MISSING"}) short=${shortK}(${shortLeg ? "ok" : "MISSING"})`,
            );
          }
        }
        return dataUnavailable(
          longLeg == null && shortLeg == null
            ? "spread_both_leg_quotes"
            : longLeg == null
              ? "spread_long_leg_quote"
              : "spread_short_leg_quote",
        );
      }

      // Open MTM = Schwab leg marks (same as Positions Net Liq / P/L). Not the natural open debit.
      const liveMark = debitSpreadRepriceMark(longLeg, shortLeg);
      if (liveMark == null || !Number.isFinite(liveMark)) {
        console.warn(
          `SPREAD_REPRICE_MARK_UNAVAILABLE id=${pos.id ?? "?"} symbol=${symbol} long=${strike} short=${shortK} ` +
            `long[bid=${longLeg?.bid ?? "-"} ask=${longLeg?.ask ?? "-"} mark=${longLeg?.mark ?? "-"}] ` +
            `short[bid=${shortLeg?.bid ?? "-"} ask=${shortLeg?.ask ?? "-"} mark=${shortLeg?.mark ?? "-"}]`,
        );
        return dataUnavailable("spread_schwab_mark(long_mark-short_mark)");
      }

      const spreadQuotesFresh =
        isOptionQuoteFresh(longLeg.brokerQuoteTimeMs) &&
        isOptionQuoteFresh(shortLeg.brokerQuoteTimeMs);

      if (!Number.isFinite(entryPremium) || entryPremium <= 0) {
        console.warn(`SPREAD_ENTRY_BASIS_MISSING id=${pos.id ?? "?"} symbol=${symbol}`);
        return dataUnavailable("entry_basis");
      }

      const pnlSpreadPct = ((liveMark - entryPremium) / entryPremium) * 100;
      if (POSITION_UPDATE_TRACE) {
        const mtm = debitSpreadLiveMark(longLeg, shortLeg);
        console.warn(
          `POSITION_PRICE_UPDATE symbol=${symbol} kind=spread_reprice ` +
            `long=${strike}[bid=${longLeg.bid ?? "-"} ask=${longLeg.ask ?? "-"} mark=${longLeg.mark ?? "-"}] ` +
            `short=${shortK}[bid=${shortLeg.bid ?? "-"} ask=${shortLeg.ask ?? "-"} mark=${shortLeg.mark ?? "-"}] ` +
            `journal=${Number(liveMark).toFixed(4)} mtm=${mtm != null ? Number(mtm).toFixed(4) : "-"} ` +
            `basis=${Number(entryPremium).toFixed(4)} pnlPct=${pnlSpreadPct.toFixed(2)} fresh=${spreadQuotesFresh}`,
        );
      }
      return {
        currentPremium: liveMark,
        pnlPct: pnlSpreadPct,
        fromLive: true,
        quoteFresh: spreadQuotesFresh,
        dataUnavailable: null,
      };
    }

    if (isSpreadBook) {
      return dataUnavailable("spread_short_strike");
    }

    if (!strike || !expiry || isNaN(entryPremium) || !symbol) {
      return dataUnavailable("position_contract_fields");
    }

    const ticker = buildOccTicker(symbol, strike, expiry, pos.optionType as string);
    const batchLeg = preloadedQuotes?.get(ticker) ?? null;
    const qSingle =
      batchLeg != null
        ? {
            bid: batchLeg.bid,
            ask: batchLeg.ask,
            mark: batchLeg.mark,
            last: null,
            quotedAtMs: batchLeg.quotedAtMs,
            brokerQuoteTimeMs: batchLeg.brokerQuoteTimeMs,
          }
        : await fetchLiveOptionQuote(symbol, ticker);
    // Freshness reported separately (quoteFresh); the live mark still updates the UI, but a stale
    // broker timestamp prevents the monitor from closing on lagging/frozen data.
    const singleQuoteFresh = qSingle == null ? false : isOptionQuoteFresh(qSingle.brokerQuoteTimeMs);
    // Singles book entry at ask (scanner). Marking bid vs ask entry is phantom −10%+ at open.
    // Keep journal current on ask (same unit as entry); exit paths still use this mark consistently.
    // Ask only. Substituting mark or bid when ask is absent switches pricing method
    // mid-position against an ask-based entry basis and fabricates the P&L.
    const livePrice =
      qSingle?.ask != null && Number(qSingle.ask) > 0 ? Number(qSingle.ask) : null;
    if (livePrice != null && livePrice > 0) {
      const pnlLongPct = ((livePrice - entryPremium) / entryPremium) * 100;
      const pnlPct = pnlLongPct;
      if (POSITION_UPDATE_TRACE) {
        console.warn(
          `POSITION_PRICE_UPDATE symbol=${symbol} kind=single_journal_ask premium=${Number(livePrice).toFixed(4)} ` +
            `bid=${qSingle?.bid ?? "-"} ask=${qSingle?.ask ?? "-"} pnlPct=${pnlPct.toFixed(2)} fresh=${singleQuoteFresh}`,
        );
      }
      return {
        currentPremium: livePrice,
        pnlPct,
        fromLive: true,
        quoteFresh: singleQuoteFresh,
        dataUnavailable: null,
      };
    }

    console.warn(
      `SINGLE_QUOTE_UNAVAILABLE symbol=${symbol} ticker=${ticker} ask=${qSingle?.ask ?? "-"}`,
    );
    return dataUnavailable("single_leg_ask");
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

  // One-time startup: persist short strikes + repair spread entry prices booked at long-leg premium.
  void backfillMissingSpreadShortStrikesFromChain();
  void repairSpreadEntryPricesFromAlerts();

  async function closePositionWithBrokerExit(params: {
    pos: {
      id: number;
      alertId: number;
      symbol: string;
      strategy?: string | null;
      strikePrice: string | null;
      shortStrikePrice?: string | null;
      expirationDate: string | null;
      optionType: string | null;
      entryPrice: string | null;
      entryTime: Date | null;
    };
    exitStr: string;
    pnlStr: string;
    exitReason: string;
    exitPremium: number;
    now: Date;
    triggerLog: string;
    consoleLog?: string;
  }): Promise<void> {
    const { pos, exitStr, pnlStr, exitReason, exitPremium, now, triggerLog, consoleLog } = params;
    console.warn(triggerLog);

    const alertId = Number(pos.alertId ?? 0);
    const strat = String(pos.strategy ?? "").toUpperCase();
    const shortMem = liveDebitSpreadShortKByPositionId.get(Number(pos.id));
    const hasShortDb = pos.shortStrikePrice != null && String(pos.shortStrikePrice).trim() !== "";
    const isDebitSpread = strat === "DEBIT_SPREAD" || hasShortDb || shortMem != null;
    const longK = parseFloat(String(pos.strikePrice ?? ""));
    const shortK = parseFloat(String(pos.shortStrikePrice ?? "")) || shortMem || NaN;
    const opt = String(pos.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
    const expiry = String(pos.expirationDate ?? "").trim();

    let brokerFill: number | null = null;
    if (LIVE_SCHWAB_ORDERS_ENABLED && isDebitSpread) {
      const close = await submitLiveSchwabCloseFromPosition({
        sourceAlertId: alertId,
        positionId: Number(pos.id),
        symbol: String(pos.symbol),
        optionType: opt as "CALL" | "PUT",
        longStrike: longK,
        shortStrike: shortK,
        expirationDate: expiry,
        limitNetCredit:
          exitReason === "STOP_LOSS"
            ? stopExitLimitCredit(pos.entryPrice, exitPremium)
            : exitReason === "BREAKEVEN"
              ? schwabOrderPrice(Math.max(0.01, parseFloat(String(pos.entryPrice ?? "")) || exitPremium))
              : marketableProtectiveCredit(exitReason, exitPremium),
        exitReason,
      });
      if (close.kind === "open_rejected" || close.kind === "no_open") {
        await dropUnfilledLiveTracker(alertId, `exit_${close.kind}`);
        return;
      }
      if (!close.ok) {
        console.error(
          `SCHWAB_CLOSE_KEEP_OPEN position=${pos.id} alert=${alertId} kind=${close.kind} reason=${exitReason} — filled tracker stays OPEN and will retry`,
        );
        await storage.updateBacktestPosition(pos.id, {
          currentPrice: exitStr,
          pnlPct: pnlStr,
        });
        return;
      }
      if (close.kind !== "already_filled") {
        console.warn(
          `SCHWAB_CLOSE_PENDING position=${pos.id} alert=${alertId} kind=${close.kind} reason=${exitReason} — waiting for Schwab fill`,
        );
        await storage.updateBacktestPosition(pos.id, {
          currentPrice: exitStr,
          pnlPct: pnlStr,
        });
        return;
      }
      if (close.fillPrice != null && Number.isFinite(close.fillPrice) && close.fillPrice > 0) {
        brokerFill = close.fillPrice;
      }
    } else if (!LIVE_SCHWAB_ORDERS_ENABLED) {
      await recordPaperCloseFromPosition({
        sourceAlertId: alertId,
        symbol: String(pos.symbol),
        exitPremium,
      });
    }

    delete peakPnlByPosId[pos.id];
    liveDebitSpreadShortKByPositionId.delete(Number(pos.id));
    spreadPnlBasisMidByPositionId.delete(Number(pos.id));

    let bookedExitStr = exitStr;
    let bookedPnlStr = pnlStr;
    if (brokerFill != null) {
      const entry = parseFloat(String(pos.entryPrice ?? ""));
      bookedExitStr = schwabOrderPrice(brokerFill).toFixed(2);
      if (Number.isFinite(entry) && entry > 0) {
        bookedPnlStr = (((brokerFill - entry) / entry) * 100).toFixed(2);
      }
    } else if (exitReason === "STOP_LOSS") {
      const credit = stopLossCredit(pos.entryPrice);
      const entry = parseFloat(String(pos.entryPrice ?? ""));
      if (credit != null && Number.isFinite(entry) && entry > 0) {
        bookedExitStr = credit.toFixed(2);
        bookedPnlStr = (((credit - entry) / entry) * 100).toFixed(2);
      }
    }

    await storage.updateBacktestPosition(pos.id, {
      currentPrice: bookedExitStr,
      exitPrice: bookedExitStr,
      exitTime: now,
      exitReason,
      pnlPct: bookedPnlStr,
      status: "CLOSED",
    });
    void fillExitOnSheet({
      symbol: pos.symbol,
      expiration: pos.expirationDate as string,
      strike: pos.strikePrice as string,
      entryPrice: pos.entryPrice as string,
      entryTime: (pos.entryTime as any)?.toString() ?? "",
      exitPrice: bookedExitStr,
      exitTime: now.toISOString(),
      pnlPct: bookedPnlStr,
      optionType: pos.optionType as string,
      alertId: pos.alertId ?? null,
    });
    if (consoleLog) console.log(consoleLog);
  }

  async function placeGtcProtectivesForOpenPositions(open: Array<{
    id?: number | null;
    alertId?: number | null;
    symbol?: string | null;
    strategy?: string | null;
    strikePrice?: string | null;
    shortStrikePrice?: string | null;
    expirationDate?: string | null;
    optionType?: string | null;
    entryPrice?: string | null;
  }>): Promise<void> {
    if (!LIVE_SCHWAB_ORDERS_ENABLED || open.length === 0) return;
    const execUserId = await resolveSchwabExecUserIdAsync();
    if (!execUserId) return;
    for (const pos of open) {
      const strat = String(pos.strategy ?? "").toUpperCase();
      const hasShort =
        pos.shortStrikePrice != null && String(pos.shortStrikePrice).trim() !== "";
      if (strat !== "DEBIT_SPREAD" && !hasShort) continue;
      const longK = parseFloat(String(pos.strikePrice ?? ""));
      const shortMem = pos.id != null ? liveDebitSpreadShortKByPositionId.get(Number(pos.id)) : undefined;
      const shortK = parseFloat(String(pos.shortStrikePrice ?? "")) || shortMem || NaN;
      const entry = parseFloat(String(pos.entryPrice ?? ""));
      const opt = String(pos.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
      const expiry = String(pos.expirationDate ?? "").trim();
      const alertId = Number(pos.alertId ?? 0);
      if (
        !Number.isFinite(longK) ||
        !Number.isFinite(shortK) ||
        shortK <= 0 ||
        !Number.isFinite(entry) ||
        entry <= 0 ||
        !expiry ||
        alertId <= 0
      ) {
        continue;
      }
      await ensureSchwabGtcProtectives({
        userId: execUserId,
        sourceAlertId: alertId,
        symbol: String(pos.symbol),
        optionType: opt as "CALL" | "PUT",
        longStrike: longK,
        shortStrike: shortK,
        expirationDate: expiry,
        quantity: SCHWAB_ORDER_CONTRACTS,
        entryDebit: entry,
        peakPnlPct: (() => {
          const mem = pos.id != null ? Number(peakPnlByPosId[Number(pos.id)] ?? NaN) : NaN;
          const dbPnl = Number((pos as { pnlPct?: string | null }).pnlPct ?? NaN);
          const peakNow = Math.max(
            Number.isFinite(mem) ? mem : -Infinity,
            Number.isFinite(dbPnl) ? dbPnl : -Infinity,
          );
          return Number.isFinite(peakNow) ? peakNow : 0;
        })(),
      });
    }
  }

  let lastManualFlatSyncMs = 0;

  /**
   * A close the user places in Schwab never hits our order table, so the tracker stayed OPEN
   * (NVDA 215/220, alert 8086, filled away at 0.92 while the card still showed the spread).
   * If both legs are gone at the broker, book that fill and stop managing the trade.
   */
  async function syncManualSchwabCloses(open: Array<{
    id: number;
    alertId?: number | null;
    symbol?: string | null;
    strategy?: string | null;
    strikePrice?: string | null;
    shortStrikePrice?: string | null;
    expirationDate?: string | null;
    optionType?: string | null;
    entryPrice?: string | null;
    currentPrice?: string | null;
    entryTime?: Date | string | null;
  }>): Promise<void> {
    if (!LIVE_SCHWAB_ORDERS_ENABLED || open.length === 0) return;
    const nowMs = Date.now();
    if (nowMs - lastManualFlatSyncMs < 15_000) return;
    lastManualFlatSyncMs = nowMs;
    const userId = await resolveSchwabExecUserIdAsync();
    if (!userId) return;
    const held = await fetchSchwabAccountPositions(userId);
    if (!held) return;

    const qtyFor = (symbol: string) => {
      const want = schwabSymbolKey(symbol);
      let longQ = 0;
      let shortQ = 0;
      for (const row of held) {
        if (schwabSymbolKey(row.instrument?.symbol) !== want) continue;
        longQ += Number(row.longQuantity) || 0;
        shortQ += Number(row.shortQuantity) || 0;
      }
      return { longQ, shortQ };
    };

    const flat: Array<{
      pos: (typeof open)[number];
      longSym: string;
      shortSym: string;
    }> = [];
    for (const pos of open) {
      const strat = String(pos.strategy ?? "").toUpperCase();
      const longK = parseFloat(String(pos.strikePrice ?? ""));
      const shortK = parseFloat(String(pos.shortStrikePrice ?? ""));
      const expiry = String(pos.expirationDate ?? "").trim();
      const opt = String(pos.optionType ?? "").toUpperCase().startsWith("P") ? "PUT" : "CALL";
      if (strat !== "DEBIT_SPREAD" && !(Number.isFinite(shortK) && shortK > 0)) continue;
      if (!Number.isFinite(longK) || !Number.isFinite(shortK) || shortK <= 0 || !expiry) continue;
      const longSym = occToSchwabOptionSymbol(buildOccTicker(String(pos.symbol), longK, expiry, opt));
      const shortSym = occToSchwabOptionSymbol(buildOccTicker(String(pos.symbol), shortK, expiry, opt));
      if (!longSym || !shortSym) continue;
      const longLeg = qtyFor(longSym);
      const shortLeg = qtyFor(shortSym);
      if (longLeg.longQ >= 1 || shortLeg.shortQ >= 1) continue;
      flat.push({ pos, longSym, shortSym });
    }
    if (flat.length === 0) return;

    let fromMs = nowMs;
    for (const row of flat) {
      const t = row.pos.entryTime ? new Date(row.pos.entryTime).getTime() : NaN;
      if (Number.isFinite(t)) fromMs = Math.min(fromMs, t - 60_000);
    }
    const orders = await fetchSchwabOrdersEnteredSince(userId, fromMs);
    if (!orders) return;

    for (const row of flat) {
      const longKey = schwabSymbolKey(row.longSym);
      const shortKey = schwabSymbolKey(row.shortSym);
      const matches = orders.filter((order) => {
        if (String(order.status ?? "").toUpperCase() !== "FILLED") return false;
        const legs = order.orderLegCollection ?? [];
        const sellsLong = legs.some((leg) =>
          String(leg.instruction ?? "").toUpperCase().includes("SELL") &&
          schwabSymbolKey(leg.instrument?.symbol) === longKey);
        const buysShort = legs.some((leg) =>
          String(leg.instruction ?? "").toUpperCase().includes("BUY") &&
          schwabSymbolKey(leg.instrument?.symbol) === shortKey);
        return sellsLong && buysShort;
      });
      matches.sort((a, b) =>
        String(b.closeTime ?? b.enteredTime ?? "").localeCompare(String(a.closeTime ?? a.enteredTime ?? "")));
      const fillOrder = matches[0];
      const alertId = Number(row.pos.alertId ?? 0);
      const buyFilled = alertId > 0 && (await buyFillIsBooked(alertId));
      if (!buyFilled) {
        await dropUnfilledLiveTracker(alertId, "rejected_buy_not_a_close");
        console.warn(
          `POSITION_UNFILLED_NOT_A_WIN id=${row.pos.id} alert=${alertId} symbol=${row.pos.symbol} — buy never filled, not a close`,
        );
        continue;
      }
      if (!fillOrder) {
        console.error(
          `SCHWAB_MANUAL_FLAT_NO_PRICE position=${row.pos.id} symbol=${row.pos.symbol} — still open until a fill price is known`,
        );
        continue;
      }
      const fromExec = schwabVerticalFillCredit(fillOrder);
      const fromLimit = Number(fillOrder?.price);
      const credit = fromExec
        ?? (Number.isFinite(fromLimit) && fromLimit > 0 ? fromLimit : NaN);
      if (!Number.isFinite(credit) || credit <= 0) {
        console.error(
          `SCHWAB_MANUAL_FLAT_NO_PRICE position=${row.pos.id} symbol=${row.pos.symbol} — still open until a fill price is known`,
        );
        continue;
      }
      const exitPx = schwabOrderPrice(credit);
      const entry = parseFloat(String(row.pos.entryPrice ?? ""));
      const pnl = Number.isFinite(entry) && entry > 0 ? ((exitPx - entry) / entry) * 100 : 0;
      const exitStr = exitPx.toFixed(2);
      const pnlStr = pnl.toFixed(2);
      const closedAt = fillOrder?.closeTime ? new Date(fillOrder.closeTime) : new Date();
      const exitTime = Number.isFinite(closedAt.getTime()) ? closedAt : new Date();
      const orderId = fillOrder?.orderId != null ? String(fillOrder.orderId) : "";
      if (/^\d+$/.test(orderId) && alertId > 0) {
        const existing = await db
          .select({ id: brokerPaperOrders.id })
          .from(brokerPaperOrders)
          .where(eq(brokerPaperOrders.id, orderId));
        if (existing.length === 0) {
          await recordPaperOrder({
            id: orderId,
            userId,
            symbol: String(row.pos.symbol),
            side: "SELL",
            quantity: SCHWAB_ORDER_CONTRACTS,
            orderType: "LIMIT",
            limitPrice: exitPx,
            status: "FILLED",
            fillPrice: exitPx,
            createdAt: exitTime.toISOString(),
            sourceAlertId: alertId,
          });
        }
      }
      await storage.updateBacktestPosition(row.pos.id, {
        currentPrice: exitStr,
        exitPrice: exitStr,
        exitTime,
        exitReason: "MANUAL",
        pnlPct: pnlStr,
        status: "CLOSED",
      });
      delete peakPnlByPosId[row.pos.id];
      liveDebitSpreadShortKByPositionId.delete(Number(row.pos.id));
      spreadPnlBasisMidByPositionId.delete(Number(row.pos.id));
      void fillExitOnSheet({
        symbol: String(row.pos.symbol),
        expiration: String(row.pos.expirationDate ?? ""),
        strike: String(row.pos.strikePrice ?? ""),
        entryPrice: String(row.pos.entryPrice ?? ""),
        entryTime: row.pos.entryTime ? new Date(row.pos.entryTime).toISOString() : "",
        exitPrice: exitStr,
        exitTime: exitTime.toISOString(),
        pnlPct: pnlStr,
        optionType: String(row.pos.optionType ?? ""),
        alertId: row.pos.alertId ?? null,
      });
      console.warn(
        `POSITION_MANUAL_FLAT id=${row.pos.id} alert=${alertId} symbol=${row.pos.symbol} exit=${exitStr} pnl=${pnlStr} order=${orderId || "(none)"}`,
      );
    }
  }

  // Live position monitor — uses shared POSITION_* env config (see GET /api/strategy/exit-settings).
  setInterval(async () => {
    if (LIVE_SCHWAB_ORDERS_ENABLED) {
      try {
        await voidClosedUnfilledTrackers();
        await reopenUnsoldCloses();
      } catch (e) {
        console.error(`TRACKER_VOID_UNFILLED_CLOSED_FAIL ${(e as Error).message}`);
      }
      try {
        await syncSchwabExecutionPrices();
      } catch (e) {
        console.error(`SCHWAB_FILL_SYNC_TICK ${(e as Error).message}`);
      }
      try {
        await syncManualSchwabCloses(await storage.getOpenBacktestPositions());
      } catch (e) {
        console.error(`SCHWAB_MANUAL_FLAT_TICK ${(e as Error).message}`);
      }
      try {
        await placeGtcProtectivesForOpenPositions(await storage.getOpenBacktestPositions());
      } catch (e) {
        console.error(`SCHWAB_GTC_PROTECT_TICK ${(e as Error).message}`);
      }
    }
    if (!isMarketOpen()) return;
    if (backtestMonitorRunning) return;
    backtestMonitorRunning = true;
    try {
      await updateRealPriceState();
      let open = await sweepUnfilledOpenTracker(await storage.getOpenBacktestPositions());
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
      for (const k of [...spreadLegGapWarnMsByPositionId.keys()]) {
        if (!openIdSet.has(Number(k))) spreadLegGapWarnMsByPositionId.delete(k);
      }

      if (POSITION_UPDATE_TRACE) console.warn("POSITION_MONITOR_TICK");

      const mdApp = resolveSchwabMarketDataAppKind();
      if (schwabTokensByUserId.size === 0) await hydrateSchwabTokenMapFromState(mdApp);

      // One Schwab batch per tick for ALL open legs — avoids rate-limit after ~3s of per-position fetches.
      await ensureSpreadShortStrikesResolved(open);
      let quoteBatch = await preloadMonitorQuoteBatch(open);
      if (quoteBatch.size === 0 && open.length > 0) {
        await hydrateSchwabTokenMapFromState(mdApp);
        quoteBatch = await preloadMonitorQuoteBatch(open);
        if (quoteBatch.size === 0) {
          console.warn(
            `PNL_QUOTE_BATCH_EMPTY open=${open.length} schwab_tokens=${schwabTokensByUserId.size} — reconnect Schwab in Settings if this persists`,
          );
        }
      }

      const exitCfg = resolvePositionExitConfig();
      const now = new Date();
      const etToday = todayET();
      // Rules match shared/position-exit-config.ts (singles + debit spreads).
      const TRAIL_PCT = exitCfg.trailDrawdownPct;
      const STOP_LOSS_PCT = exitCfg.stopLossPct;
      // Epsilon-tolerant comparison: pnlPct = ((cur-entry)/entry)*100 has FP
      // noise up to ~1e-13. Without epsilon, peak=41.999... and pnl=37.000...007
      // miss the exit threshold by 1 ULP. 1e-9 is well below any tradable
      // price granularity but absorbs the FP error.
      const EPS = 1e-9;
      const spreadTrailArmPct = exitCfg.spreadTrailActivatePct;
      /** Money rounding used by the UI (`normalizeClosedPositionDisplayPnl`) — TARGET must clear the floor AFTER this. */
      const money2 = (n: number) => Math.round(n * 100) / 100;
      const pnlAt = (entry: number, exit: number) =>
        Number.isFinite(entry) && entry > 0 && Number.isFinite(exit) ? ((exit - entry) / entry) * 100 : NaN;

      for (const pos of open) {
        const exp = String(pos.expirationDate ?? "").slice(0, 10);
        if (
          exp &&
          /^\d{4}-\d{2}-\d{2}$/.test(exp) &&
          exp < etToday &&
          !isHoldToExpiryTrade(Number(pos.alertId), Number(pos.id))
        ) {
          const symbol = String(pos.symbol ?? "").toUpperCase();
          const strikeNum = toQuoteNum(pos.strikePrice);
          const shortStrikeNum = toQuoteNum(pos.shortStrikePrice);
          const spot = livePrices[symbol] ?? null;
          const isCall = String(pos.optionType ?? "").toUpperCase().startsWith("C");
          const stratExpired = String(pos.strategy ?? "").toUpperCase();
          const isSpreadExpired =
            stratExpired === "DEBIT_SPREAD" ||
            (pos.shortStrikePrice != null && String(pos.shortStrikePrice).trim() !== "") ||
            (pos.id != null && liveDebitSpreadShortKByPositionId.has(Number(pos.id)));
          let shortKExpired = Number.isFinite(shortStrikeNum) && shortStrikeNum > 0 ? shortStrikeNum : null;
          if (shortKExpired == null && pos.id != null) {
            shortKExpired = liveDebitSpreadShortKByPositionId.get(Number(pos.id)) ?? null;
          }
          const intrinsic =
            isSpreadExpired &&
            Number.isFinite(strikeNum) &&
            strikeNum > 0 &&
            shortKExpired != null &&
            spot != null
              ? debitSpreadIntrinsicAtSpot({
                  spot,
                  longStrike: strikeNum,
                  shortStrike: shortKExpired,
                  isCall,
                })
              : Number.isFinite(strikeNum) && strikeNum > 0 && spot != null
                ? Math.max(isCall ? spot - strikeNum : strikeNum - spot, 0)
                : 0;
          const entryNum = toQuoteNum(pos.entryPrice);
          const pnlPctExpired =
            Number.isFinite(entryNum) && entryNum > 0
              ? ((intrinsic - entryNum) / entryNum) * 100
              : 0;
          const expiredExitPremium = Number.isFinite(intrinsic) && intrinsic > 0 ? intrinsic : 0.01;
          await closePositionWithBrokerExit({
            pos: pos as any,
            exitStr: intrinsic.toFixed(2),
            pnlStr: pnlPctExpired.toFixed(2),
            exitReason: "EXPIRED",
            exitPremium: expiredExitPremium,
            now,
            triggerLog: `POSITION_EXPIRED id=${pos.id} symbol=${pos.symbol} intrinsic=${intrinsic.toFixed(2)}`,
          });
          continue;
        }
        const { currentPremium, pnlPct, fromLive, quoteFresh } = await repriceOptionPositionAsync(
          pos as any,
          quoteBatch,
        );
        if (!fromLive) {
          const storedPnl = parseFloat(String((pos as { pnlPct?: string | null }).pnlPct ?? ""));
          const storedMark = parseFloat(String((pos as { currentPrice?: string | null }).currentPrice ?? ""));
          if (Number.isFinite(storedPnl) && storedPnl <= exitCfg.stopLossPct) {
            const exitPremiumLive = Number.isFinite(storedMark) && storedMark > 0 ? storedMark : 0.01;
            await closePositionWithBrokerExit({
              pos: pos as any,
              exitStr: exitPremiumLive.toFixed(2),
              pnlStr: storedPnl.toFixed(2),
              exitReason: "STOP_LOSS",
              exitPremium: exitPremiumLive,
              now,
              triggerLog:
                `POSITION_STOP_TRIGGER id=${pos.id} symbol=${pos.symbol} markPnlPct=${storedPnl.toFixed(2)} stop=${exitCfg.stopLossPct} fromLive=0`,
              consoleLog: `🔴 Backtest stopped out ${pos.optionType} ${pos.symbol}: ${storedPnl.toFixed(2)}% (no fresh quote, stored loss is through the stop)`,
            });
          }
          continue;
        }
        // LIVE TRADING SYSTEM: risk management must act on the live mark in real time. We never
        // suppress exits based on quote age — a hard stop (−50%) and the trailing stop MUST always
        // fire on the freshest real Schwab mark. quoteFresh is retained for diagnostics only.
        if (POSITION_UPDATE_TRACE && !quoteFresh) {
          console.warn(
            `POSITION_QUOTE_AGED id=${pos.id} symbol=${pos.symbol} pnlPct=${pnlPct.toFixed(2)} (still enforcing stops on live mark)`,
          );
        }
        if (!(pos.id in peakPnlByPosId)) {
          // HOOD 104/101 put, position 6611, already printed about +29% before this floor change.
          const seededPeak = Number(pos.id) === 6611 ? 29 : pnlPct;
          peakPnlByPosId[pos.id] = Math.max(pnlPct, seededPeak);
        }
        const peak = Math.max(peakPnlByPosId[pos.id], pnlPct);
        peakPnlByPosId[pos.id] = peak;

        const strat = String(pos.strategy ?? "").toUpperCase();
        const hasShortDb =
          pos.shortStrikePrice != null && String(pos.shortStrikePrice).trim() !== "";
        const isDebitSpreadOpen =
          strat === "DEBIT_SPREAD" ||
          hasShortDb ||
          (pos.id != null && liveDebitSpreadShortKByPositionId.has(Number(pos.id)));

        const spreadProfitFloorPct = exitCfg.spreadPreTrailTakeProfitPct;
        const trailArmPct = isDebitSpreadOpen
          ? Math.max(spreadTrailArmPct, spreadProfitFloorPct + TRAIL_PCT)
          : exitCfg.trailActivatePct;

        const entryPrem = parseFloat(String(pos.entryPrice ?? ""));
        const markRounded = money2(currentPremium);
        // Stop on the cent the screen shows. $1.40 → $0.70 is the −50% stop even when the
        // unrounded percent is still −49.6.
        const stopMark = Number.isFinite(entryPrem) && entryPrem > 0
          ? money2(entryPrem * (1 + STOP_LOSS_PCT / 100))
          : NaN;
        const hardStopHit =
          pnlPct <= STOP_LOSS_PCT + EPS ||
          (Number.isFinite(stopMark) && markRounded <= stopMark + EPS);

        const inTrailingRegime =
          !exitCfg.trailingDisabled && peak + EPS >= trailArmPct;
        const holdToExpiry = isHoldToExpiryTrade(Number(pos.alertId), Number(pos.id));
        if (holdToExpiry && schwabFilledCloseAlertIds.has(Number(pos.alertId))) {
          const sellRows = await db
            .select()
            .from(brokerPaperOrders)
            .where(eq(brokerPaperOrders.sourceAlertId, Number(pos.alertId)));
          const filledSell = sellRows.find(
            (s) =>
              String(s.side ?? "").toUpperCase() === "SELL" &&
              String(s.status ?? "").toUpperCase() === "FILLED",
          );
          const fillPx = Number(filledSell?.limitPrice);
          const exitPremiumLive = Number.isFinite(fillPx) && fillPx > 0 ? fillPx : markRounded;
          const bookedPnlPct = Number.isFinite(entryPrem) && entryPrem > 0
            ? pnlAt(entryPrem, exitPremiumLive)
            : pnlPct;
          await closePositionWithBrokerExit({
            pos: pos as any,
            exitStr: exitPremiumLive.toFixed(2),
            pnlStr: (Number.isFinite(bookedPnlPct) ? bookedPnlPct : pnlPct).toFixed(2),
            exitReason: "PROFIT_TARGET",
            exitPremium: exitPremiumLive,
            now,
            triggerLog:
              `POSITION_PROFIT_TRIGGER id=${pos.id} symbol=${pos.symbol} kind=gtc_filled bookedPnlPct=${Number.isFinite(bookedPnlPct) ? bookedPnlPct.toFixed(2) : pnlPct.toFixed(2)}`,
            consoleLog: `✅ Profit target filled ${pos.optionType} ${pos.symbol}`,
          });
          continue;
        }
        if (holdToExpiry) {
          await storage.updateBacktestPosition(pos.id, {
            currentPrice: currentPremium.toFixed(2),
            pnlPct: pnlPct.toFixed(2),
          });
          if (hardStopHit || pnlPct <= EPS) {
            const holdKey = Number(pos.id);
            const holdNow = Date.now();
            if (holdNow - (spreadFloorHoldLogMs.get(holdKey) ?? 0) > 5 * 60_000) {
              spreadFloorHoldLogMs.set(holdKey, holdNow);
              console.warn(
                `POSITION_HOLD_TO_EXPIRY id=${pos.id} alert=${pos.alertId} symbol=${pos.symbol} pnlPct=${pnlPct.toFixed(2)} — this trade is not stopped and its profit order is not canceled`,
              );
            }
          }
          continue;
        }

        // Hard stop first. The only loss exit is −50%. A trade is not sold at entry
        // after it has been green. Profit is the +20% bank or the trail after +25%.
        if (!holdToExpiry && hardStopHit) {
          const exitPremiumLive = markRounded;
          const markPnl =
            Number.isFinite(entryPrem) && entryPrem > 0
              ? pnlAt(entryPrem, exitPremiumLive)
              : pnlPct;
          const bookedPnlPct = Number.isFinite(entryPrem) && entryPrem > 0 ? markPnl : pnlPct;
          const exitStr = exitPremiumLive.toFixed(2);
          const pnlStr = bookedPnlPct.toFixed(2);
          await closePositionWithBrokerExit({
            pos: pos as any,
            exitStr,
            pnlStr,
            exitReason: "STOP_LOSS",
            exitPremium: exitPremiumLive,
            now,
            triggerLog:
              `POSITION_STOP_TRIGGER id=${pos.id} symbol=${pos.symbol} markPnlPct=${pnlPct.toFixed(2)} bookedPnlPct=${pnlStr} stop=${STOP_LOSS_PCT} fromLive=${fromLive}`,
            consoleLog: `🔴 Backtest stopped out ${pos.optionType} ${pos.symbol}: ${pnlStr}% (≤ ${STOP_LOSS_PCT}%)`,
          });
        } else if (
          isDebitSpreadOpen &&
          pnlPct + EPS >= spreadProfitFloorPct &&
          peak + EPS < trailArmPct
        ) {
          const floorCredit = schwabOrderPrice(Math.max(0.01, entryPrem * (1 + spreadProfitFloorPct / 100)));
          const sellCredit = floorCredit;
          const bookedPnlPct = pnlAt(entryPrem, sellCredit);
          await closePositionWithBrokerExit({
            pos: pos as any,
            exitStr: sellCredit.toFixed(2),
            pnlStr: (Number.isFinite(bookedPnlPct) ? bookedPnlPct : pnlPct).toFixed(2),
            exitReason: "PROFIT_TARGET",
            exitPremium: sellCredit,
            now,
            triggerLog:
              `POSITION_PROFIT_TRIGGER id=${pos.id} symbol=${pos.symbol} kind=at_20 markPnlPct=${pnlPct.toFixed(2)} bookedPnlPct=${Number.isFinite(bookedPnlPct) ? bookedPnlPct.toFixed(2) : "na"} floor=${spreadProfitFloorPct} peakPct=${peak.toFixed(2)}`,
            consoleLog: `✅ Sell working ${pos.optionType} ${pos.symbol} at ${spreadProfitFloorPct}%`,
          });
        } else if (
          inTrailingRegime &&
          pnlPct <= peak - TRAIL_PCT + EPS
        ) {
          const floorCredit = schwabOrderPrice(Math.max(0.01, entryPrem * (1 + spreadProfitFloorPct / 100)));
          const trailCredit = schwabOrderPrice(
            Math.max(floorCredit, entryPrem * (1 + Math.max(0, peak - TRAIL_PCT) / 100)),
          );
          const sellCredit = schwabOrderPrice(Math.max(floorCredit, Math.min(trailCredit, markRounded - 0.01)));
          const exitStr = sellCredit.toFixed(2);
          const bookedPnlPct = pnlAt(entryPrem, sellCredit);
          const pnlStr = bookedPnlPct.toFixed(2);
          if (
            isDebitSpreadOpen &&
            (!Number.isFinite(bookedPnlPct) || bookedPnlPct + EPS < spreadProfitFloorPct)
          ) {
            await storage.updateBacktestPosition(pos.id, {
              currentPrice: currentPremium.toFixed(2),
              pnlPct: pnlPct.toFixed(2),
            });
            const holdKey = Number(pos.id);
            const holdNow = Date.now();
            if (holdNow - (spreadFloorHoldLogMs.get(holdKey) ?? 0) > 5 * 60_000) {
              spreadFloorHoldLogMs.set(holdKey, holdNow);
              console.warn(
                `POSITION_TRAIL_HELD id=${pos.id} symbol=${pos.symbol} bookedPnlPct=${Number.isFinite(bookedPnlPct) ? bookedPnlPct.toFixed(2) : "na"} floor=${spreadProfitFloorPct} peakPct=${peak.toFixed(2)} — gap is below the debit-spread profit floor, leaving the working target`,
              );
            }
          } else {
          await closePositionWithBrokerExit({
            pos: pos as any,
            exitStr,
            pnlStr,
            exitReason: "PROFIT_TARGET",
            exitPremium: isDebitSpreadOpen && Number.isFinite(sellCredit) ? sellCredit : markRounded,
            now,
            triggerLog:
              `POSITION_PROFIT_TRIGGER id=${pos.id} symbol=${pos.symbol} kind=trail markPnlPct=${pnlPct.toFixed(2)} bookedPnlPct=${pnlStr} peakPct=${peak.toFixed(2)} trailArm=${trailArmPct} giveback=${TRAIL_PCT} fromLive=${fromLive}`,
            consoleLog: `✅ Trailed ${pos.optionType} ${pos.symbol}: ${pnlStr}% (peak ${peak.toFixed(1)}%, floor ${isDebitSpreadOpen ? spreadProfitFloorPct : 0}%)`,
          });
          }
        } else {
          const shown = await openCardMark({
            alertId: Number(pos.alertId ?? 0),
            entryTime: (pos as { entryTime?: Date | string | null }).entryTime,
            entry: entryPrem,
            mark: currentPremium,
            pnlPct,
          });
          await storage.updateBacktestPosition(pos.id, {
            currentPrice: shown.premium.toFixed(2),
            pnlPct: shown.pnlPct.toFixed(2),
          });
          if (POSITION_UPDATE_TRACE) {
            console.warn(
              `POSITION_PNL_UPDATE id=${pos.id} symbol=${pos.symbol} pnlPct=${pnlPct.toFixed(2)}`,
            );
          }
        }
      }
      await placeGtcProtectivesForOpenPositions(open);
    } catch (err) {
      console.error("Backtest monitor error:", err);
    } finally {
      backtestMonitorRunning = false;
    }
    // 1s reprice cadence for real-time PnL. The backtestMonitorRunning guard skips overlapping
    // ticks if a cycle runs long, so this never stacks Schwab option-quote fetches. This monitor is
    // the single live-quote engine; the display endpoints serve these fresh DB marks (no extra fetch).
  }, 1_000);

  // EOD auto-close intentionally disabled:
  // positions remain OPEN until strategy exits or manual clear.

  /** Live Schwab marks on read — reconnects UI polls to quotes without changing reprice math. */
  async function enrichBacktestPositionsForDisplay(positions: any[]): Promise<any[]> {
    const visible = await hidePositionsWithoutFilledBuy(positions);
    const filtered = visible.filter((p: any) => String(p.exitReason ?? "").toUpperCase() !== "VOID");
    const allowLive = isMarketOpen();
    tracePnlDisplaySession(allowLive);

    const openLive = filtered.filter(
      (p) =>
        allowLive &&
        String(p.status) === "OPEN" &&
        p.strikePrice &&
        p.expirationDate &&
        p.symbol,
    );

    let quoteBatch = new Map<string, SchwabLegQuote>();
    if (openLive.length > 0) {
      const mdApp = resolveSchwabMarketDataAppKind();
      if (schwabTokensByUserId.size === 0) await hydrateSchwabTokenMapFromState(mdApp);
      await ensureSpreadShortStrikesResolved(openLive as any);
      quoteBatch = await preloadMonitorQuoteBatch(openLive as any);
      if (quoteBatch.size === 0) {
        await hydrateSchwabTokenMapFromState(mdApp);
        quoteBatch = await preloadMonitorQuoteBatch(openLive as any);
      }
    }

    return mapPool(filtered, 4, async (p) => {
      if (String(p.status) === "CLOSED") {
        return normalizeClosedPositionDisplayPnl(p);
      }
      if (
        allowLive &&
        String(p.status) === "OPEN" &&
        p.strikePrice &&
        p.expirationDate &&
        p.symbol
      ) {
        try {
          const { currentPremium, pnlPct, fromLive } = await repriceOptionPositionAsync(
            {
              id: Number(p.id),
              alertId: p.alertId,
              entryPrice: p.entryPrice != null ? String(p.entryPrice) : null,
              strikePrice: p.strikePrice != null ? String(p.strikePrice) : null,
              optionIV: p.optionIV != null ? String(p.optionIV) : null,
              expirationDate: p.expirationDate != null ? String(p.expirationDate) : null,
              optionType: p.optionType != null ? String(p.optionType) : null,
              symbol: String(p.symbol),
              stockEntryPrice: p.stockEntryPrice != null ? String(p.stockEntryPrice) : null,
              shortStrikePrice: p.shortStrikePrice != null ? String(p.shortStrikePrice) : null,
              strategy: p.strategy != null ? String(p.strategy) : null,
            },
            quoteBatch,
          );
          if (fromLive) {
            const entryHold = parseFloat(String(p.entryPrice ?? ""));
            const shown = await openCardMark({
              alertId: Number(p.alertId ?? 0),
              entryTime: p.entryTime,
              entry: entryHold,
              mark: currentPremium,
              pnlPct,
            });
            return {
              ...p,
              currentPrice: shown.premium.toFixed(2),
              pnlPct: shown.pnlPct.toFixed(2),
            };
          }
        } catch {
          /* keep stored row */
        }
      }
      return p;
    });
  }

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

      const enriched = await enrichBacktestPositionsForDisplay(positions);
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

      const enriched = await enrichBacktestPositionsForDisplay(positions);

      res.json(summarizeTodayBacktest(enriched as any[]));
    } catch (_err) {
      res.status(500).json({ message: "Failed to fetch backtest summary" });
    }
  });

  // Reset a full multi-day test run into a clean slate.
  // Every removed row is snapshotted to `archived_rows` first and is restorable by batch id.
  app.post("/api/backtest/reset-test-run", async (req, res) => {
    if (!requireDestructiveClear(res)) return;
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });
    if (!requireClearConfirmation(req, res)) return;
    try {
      const batchId = newArchiveBatchId("reset-test-run");
      const reason = `reset-test-run by ${email || "admin"}`;
      // Sequential, not parallel: each table's snapshot+delete is its own transaction, and
      // running them in order keeps the archive batch readable if one fails.
      const positions = await archiveAndDeleteRows({ table: "backtest_positions", batchId, reason });
      const alerts = await archiveAndDeleteRows({ table: "option_trades", batchId, reason });
      const broker = await archiveAndDeleteRows({ table: "broker_paper_orders", batchId, reason });
      await setRunStartAt(new Date());
      lastLiveAlertsClearAtMs = Date.now();
      clearPostResetEntryMemory();
      console.warn(
        `ADMIN_RESET_TEST_RUN batch=${batchId} positions=${positions.deleted} alerts=${alerts.deleted} broker=${broker.deleted} restorable=1`,
      );
      res.json({
        ok: true,
        archiveBatchId: batchId,
        restorable: true,
        deleted: {
          positions: positions.deleted,
          alerts: alerts.deleted,
          brokerOrders: broker.deleted,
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
    if (!requireClearConfirmation(req, res)) return;
    try {
      const date = selectedBacktestDate(req.body?.date);
      const batchId = newArchiveBatchId("backtest-clear");
      const result = await archiveAndDeleteRows({
        table: "backtest_positions",
        batchId,
        reason: `backtest-clear date=${date} by ${email || "admin"}`,
        where: sql`t.trade_date = ${date}`,
      });
      console.warn(
        `ADMIN_BACKTEST_CLEAR batch=${batchId} date=${date} cleared=${result.deleted} restorable=1`,
      );
      res.json({ cleared: result.deleted, date, archiveBatchId: batchId, restorable: true });
    } catch (err) {
      res.status(500).json({ message: String(err) });
    }
  });

  // ── Data-capture completeness (admin) ────────────────────────────────────
  // Read-only: verifies the Phase 13–18 columns actually populate. No scanner involvement.
  app.get("/api/admin/capture-completeness", async (req, res) => {
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });
    try {
      const date = typeof req.query.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
        ? req.query.date
        : undefined;
      res.json(await buildCompletenessReport(date));
    } catch (e) {
      res.status(500).json({ message: String(e) });
    }
  });

  app.get("/api/admin/capture-completeness/status", async (req, res) => {
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });
    res.json(getCaptureReportSchedulerStatus());
  });

  app.post("/api/admin/capture-completeness/run", async (req, res) => {
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });
    try {
      const date =
        typeof req.body?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.body.date)
          ? req.body.date
          : undefined;
      res.json({ ok: true, summary: await runCaptureReportNow(date) });
    } catch (e) {
      res.status(500).json({ ok: false, message: String(e) });
    }
  });

  // Phase 25 — Monday readiness (E2E validation, integrity, replay, dashboards)
  app.get("/api/admin/readiness", async (req, res) => {
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });
    try {
      let priced = 0;
      let locked = 0;
      try {
        const prices = await fetchLivePrices();
        priced = Object.keys(prices).length;
        locked = SYMBOLS.filter((s) => isOrbLockedSymbol(s)).length;
      } catch {
        // DB-only checks still run when live prices unavailable
      }
      const report = await buildMondayReadinessReport({
        lastScanCycleAt: lastScannerCycleAt || undefined,
        schwabConnectedUsers: schwabTokensByUserId.size + schwabPaperTokensByUserId.size,
        marketOpen: isMarketOpen(),
        pricedSymbols: priced,
        orbLockedSymbols: locked,
      });
      res.json(report);
    } catch (e) {
      res.status(500).json({ message: String(e) });
    }
  });

  // ── Research Engine (Phases 19–22) ───────────────────────────────────────
  // Read-only analysis of captured variables vs closed trade outcomes.
  // Does NOT modify scanner, filters, thresholds, or trading behavior.
  let researchCache: { at: number; days: number; report: Awaited<ReturnType<typeof runResearchEngine>> } | null = null;
  const RESEARCH_CACHE_MS = 5 * 60 * 1000;

  app.get("/api/research/report", async (req, res) => {
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });
    try {
      const reqDays = parseInt(String(req.query.days ?? "90"), 10);
      const days = Number.isFinite(reqDays) ? Math.min(365, Math.max(7, reqDays)) : 90;
      const now = Date.now();
      if (researchCache && researchCache.days === days && now - researchCache.at < RESEARCH_CACHE_MS) {
        return res.json(researchCache.report);
      }
      const report = await runResearchEngine(days);
      researchCache = { at: now, days, report };
      res.json(report);
    } catch (e) {
      res.status(500).json({ message: String(e) });
    }
  });

  app.get("/api/research/status", async (req, res) => {
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });
    try {
      const report = await runResearchEngine(90);
      const historyRuns = await listResearchRunSummaries(999);
      res.json({
        totalClosed: report.totalClosed,
        baselineWinRate: report.baselineWinRate,
        dataReadiness: report.dataReadiness,
        scheduler: getResearchSchedulerStatus(),
        historyRunCount: historyRuns.length,
        topVariables: report.variables.filter((v) => v.sufficient).slice(0, 5).map((v) => ({
          id: v.variable.id,
          label: v.variable.label,
          predictivePower: v.predictivePower,
          auc: v.auc,
        })),
        recommendationCount: report.recommendations.length,
        validatedRecommendationCount: report.recommendations.filter((r) => r.validated).length,
      });
    } catch (e) {
      res.status(500).json({ message: String(e) });
    }
  });

  // Phase 23: research history
  app.get("/api/research/history", async (req, res) => {
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });
    try {
      const limit = Math.min(120, Math.max(1, parseInt(String(req.query.limit ?? "60"), 10) || 60));
      res.json({ runs: await listResearchRunSummaries(limit) });
    } catch (e) {
      res.status(500).json({ message: String(e) });
    }
  });

  app.get("/api/research/history/:id", async (req, res) => {
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });
    try {
      const id = parseInt(String(req.params.id), 10);
      if (!Number.isFinite(id)) return res.status(400).json({ message: "Invalid id" });
      const run = await getResearchRun(id);
      if (!run) return res.status(404).json({ message: "Run not found" });
      res.json(run);
    } catch (e) {
      res.status(500).json({ message: String(e) });
    }
  });

  // Phase 24: stability analysis across historical runs
  app.get("/api/research/stability", async (req, res) => {
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });
    try {
      const maxRuns = Math.min(120, Math.max(3, parseInt(String(req.query.runs ?? "60"), 10) || 60));
      res.json(await analyzeStability(maxRuns));
    } catch (e) {
      res.status(500).json({ message: String(e) });
    }
  });

  app.post("/api/admin/research/run", async (req, res) => {
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });
    try {
      const days = Math.min(365, Math.max(7, parseInt(String(req.body?.days ?? "90"), 10) || 90));
      const { runId, sampleSize } = await runDailyResearchNow(days);
      researchCache = null;
      res.json({ ok: true, runId, sampleSize });
    } catch (e) {
      res.status(500).json({ ok: false, message: String(e) });
    }
  });

  // ── Backup status + manual trigger (admin) ───────────────────────────────
  app.get("/api/admin/backup/status", async (req, res) => {
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });
    res.json(getLastBackupStatus());
  });

  app.post("/api/admin/backup/run", async (req, res) => {
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });
    try {
      res.json({ ok: true, run: await runBackupNow() });
    } catch (e) {
      res.status(500).json({ ok: false, message: String(e) });
    }
  });

  // ── Archive inspection + restore (admin) ─────────────────────────────────
  app.get("/api/admin/archive/batches", async (req, res) => {
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });
    try {
      res.json({ batches: await listArchiveBatches(50) });
    } catch (e) {
      res.status(500).json({ message: String(e) });
    }
  });

  app.post("/api/admin/archive/restore", async (req, res) => {
    const email = (req.user as { email?: string })?.email ?? "";
    if (!isAdminEmail(email)) return res.status(403).json({ message: "Admin only" });
    const batchId = String(req.body?.batchId ?? "").trim();
    if (!batchId) return res.status(400).json({ message: "batchId required" });
    try {
      const restored = await restoreArchiveBatch(batchId);
      if (restored.length === 0) {
        return res.status(404).json({ message: "No unrestored rows for that batch id" });
      }
      console.warn(
        `ADMIN_ARCHIVE_RESTORE batch=${batchId} ${restored.map((r) => `${r.table}=${r.restored}`).join(" ")}`,
      );
      res.json({ ok: true, batchId, restored });
    } catch (e) {
      res.status(500).json({ ok: false, message: String(e) });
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
      const locked = SYMBOLS.filter((s) => isOrbLockedSymbol(s)).length;
      const priced = Object.keys(prices).length;
      const connectedUsers = schwabTokensByUserId.size + schwabPaperTokensByUserId.size;
      let etSessionResetDb: string | null = null;
      try {
        etSessionResetDb = await getRuntimeStateValue(SESSION_ET_RESET_KEY);
      } catch {
        etSessionResetDb = null;
      }
      const out = {
        ok: true,
        marketOpen: isMarketOpen(),
        pricedSymbols: priced,
        orbLockedSymbols: locked,
        connectedSchwabUsers: connectedUsers,
        symbolsMonitored: SYMBOLS.length,
        lastScanCycleAt: lastScannerCycleAt,
        etDateToday: todayET(),
        etSessionResetMemory: lastSessionEtResetDate,
        etSessionResetDb,
      };
      scannerHealthCache = { value: out, expiresAt: Date.now() + 5_000 };
      res.json(out);
    } catch (err) {
      res.status(500).json({ ok: false, message: "scanner health failed", error: String(err) });
    }
  });

  // Daily summary: per-ET-date aggregate over the last N sessions for multi-day validation.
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
          "Crashes/memory: check Render logs and host metrics.",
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
        phase2_live: {
          alert_system_version: ALERT_SYSTEM_VERSION,
          parsed_live_prices_count: Object.keys(livePrices).length,
          parsed_live_prices_sample: Object.entries(livePrices).slice(0, 8).map(([symbol, price]) => ({ symbol, price })),
          cached_options_flow_age_ms: optionsFlowAgeMs,
          cached_options_flow_sample: optionsFlowSample,
          cached_flow_tape_sample: flowTapeSample,
          ui_orb_payload_sample: orbSample,
          ui_trades_payload_sample: latestTrades,
          stored_backtest_positions_sample: latestPositions,
          last_scan_cycle_at: lastScannerCycleAt,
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
  const OPTIONS_FLOW_TTL = 90 * 1000;
  const LARGE_FLOW_NOTIONAL_MIN = 25_000;
  const LARGE_FLOW_BLOCK_MIN = 100;
  const LARGE_FLOW_MIN_VOL_OI = 1.2;
  let optionsFlowFetchInFlight: Promise<Record<string, OptionsFlowRow>> | null = null;

  function pickLargeContracts(contracts: OptionChainContract[]): OptionChainContract[] {
    return contracts
      .filter((c) => {
        const volume = Number(c.volume ?? 0);
        const oi = Number(c.openInterest ?? 0);
        const premium = Number(c.premium ?? 0);
        const notional = volume * premium * 100;
        const volOi = oi > 0 ? volume / oi : Infinity;
        return (notional >= LARGE_FLOW_NOTIONAL_MIN || volume >= LARGE_FLOW_BLOCK_MIN) && volOi >= LARGE_FLOW_MIN_VOL_OI;
      })
      .sort((a, b) => (b.volume * b.premium * 100) - (a.volume * a.premium * 100))
      .slice(0, 8)
      .map(slimChainContract);
  }

  async function fetchOptionsFlow(): Promise<Record<string, OptionsFlowRow>> {
    if (optionsFlowFetchInFlight) return optionsFlowFetchInFlight;

    optionsFlowFetchInFlight = (async () => {
      const { expGte, expLte } = getSnapshotExpirationRange();
      const flow: Record<string, OptionsFlowRow> = {};
      const largeBySymbol: Array<{
        symbol: string;
        largeCalls: OptionChainContract[];
        largePuts: OptionChainContract[];
      }> = [];

      for (const symbol of SYMBOLS) {
        try {
          const calls = await fetchScannerOptionChain(symbol, "call", expGte, expLte);
          const puts = await fetchScannerOptionChain(symbol, "put", expGte, expLte);
          const callVol = calls.reduce((s, c) => s + (c.volume ?? 0), 0);
          const putVol = puts.reduce((s, p) => s + (p.volume ?? 0), 0);
          const largeCalls = pickLargeContracts(calls);
          const largePuts = pickLargeContracts(puts);
          flow[symbol] = {
            callVol,
            putVol,
            largeCallCount: largeCalls.length,
            largePutCount: largePuts.length,
            topLargeCalls: [],
            topLargePuts: [],
          };
          if (largeCalls.length > 0 || largePuts.length > 0) {
            largeBySymbol.push({ symbol, largeCalls, largePuts });
          }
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
      for (const a of largeBySymbol) {
        for (const c of a.largeCalls) bookTicks.push(c.ticker);
        for (const p of a.largePuts) bookTicks.push(p.ticker);
      }
      let bookMap = new Map<string, OptionsBookDepth>();
      const bookToken = await getAnyValidSchwabAccessToken();
      if (bookToken && bookTicks.length > 0) {
        try {
          bookMap = await snapshotSchwabOptionsBooks(bookToken, bookTicks.slice(0, 48), {
            waitDataMs: 2200,
            chunkSize: 12,
          });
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
      for (const a of largeBySymbol) {
        const sortedCalls = [...a.largeCalls].sort((x, y) => rankScore(y) - rankScore(x)).slice(0, 8);
        const sortedPuts = [...a.largePuts].sort((x, y) => rankScore(y) - rankScore(x)).slice(0, 8);
        flow[a.symbol] = {
          ...flow[a.symbol]!,
          largeCallCount: sortedCalls.length,
          largePutCount: sortedPuts.length,
          topLargeCalls: sortedCalls.map((c) => toLargeRow(c, "call")),
          topLargePuts: sortedPuts.map((p) => toLargeRow(p, "put")),
        };
        for (const r of flow[a.symbol]!.topLargeCalls) tape.push({ symbol: a.symbol, ...r });
        for (const r of flow[a.symbol]!.topLargePuts) tape.push({ symbol: a.symbol, ...r });
      }

      largeFlowTapeCache.data = tape.sort((a, b) => b.notional - a.notional).slice(0, 80);
      largeFlowTapeCache.ts = Date.now();
      return flow;
    })().finally(() => {
      optionsFlowFetchInFlight = null;
    });

    return optionsFlowFetchInFlight;
  }

  app.get("/api/options-flow", async (_req, res) => {
    try {
      const now = Date.now();
      if (!isMarketOpen()) {
        if (Object.keys(optionsFlowCache.data).length > 0) {
          return res.json(optionsFlowCache.data);
        }
        return res.json({});
      }
      if (Object.keys(optionsFlowCache.data).length > 0 && now - optionsFlowCache.ts < OPTIONS_FLOW_TTL) {
        return res.json(optionsFlowCache.data);
      }
      if (scannerTickRunning && Object.keys(optionsFlowCache.data).length > 0) {
        return res.json(optionsFlowCache.data);
      }
      if (optionsFlowFetchInFlight && Object.keys(optionsFlowCache.data).length > 0) {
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
      if (!isMarketOpen()) {
        if (largeFlowTapeCache.data.length > 0) {
          return res.json(largeFlowTapeCache.data);
        }
        return res.json([]);
      }
      if (largeFlowTapeCache.data.length > 0 && now - largeFlowTapeCache.ts < OPTIONS_FLOW_TTL) {
        return res.json(largeFlowTapeCache.data);
      }
      if (scannerTickRunning && largeFlowTapeCache.data.length > 0) {
        return res.json(largeFlowTapeCache.data);
      }
      if (optionsFlowFetchInFlight && largeFlowTapeCache.data.length > 0) {
        return res.json(largeFlowTapeCache.data);
      }
      await fetchOptionsFlow();
      return res.json(largeFlowTapeCache.data);
    } catch (err) {
      console.error("Large orders flow fetch error:", err);
      res.status(500).json({ message: "Failed to fetch large orders flow" });
    }
  });

  const fetchSchwabJsonForUser = async (
    userId: number,
    pathAndQuery: string,
  ): Promise<any | null> => {
    const appKind = resolveSchwabMarketDataAppKind();
    const candidates: Array<{ userId: number; appKind: "default" }> = [];
    if (Number.isFinite(userId) && userId > 0) {
      candidates.push({ userId, appKind });
    }

    for (const c of candidates) {
      try {
        const tokens = await getValidSchwabTokensForUser(c.userId, c.appKind);
        const url = `${SCHWAB_MARKETDATA_BASE}${pathAndQuery}`;
        let resp = await schwabFetch(url, { headers: { Authorization: `Bearer ${tokens.accessToken}` } });
        if (resp.status === 401) {
          const body = await resp.text().catch(() => "");
          const isInvalidToken = /invalid_token/i.test(body);
          if (!isInvalidToken) {
            continue;
          }
          const refreshed = await refreshSchwabTokensTopLevelLocked(c.userId, c.appKind, tokens, "401");
          getSchwabTokenMap(c.appKind).set(c.userId, refreshed);
          await saveSchwabTokensForUser(c.userId, refreshed, c.appKind);
          await sleep(150);
          resp = await schwabFetch(url, { headers: { Authorization: `Bearer ${refreshed.accessToken}` } });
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

  // Options pricing via live Schwab quotes + real spread strikes from Schwab chain cache
  app.get("/api/options-chain", async (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    const symbol = sanitizeSymbol(req.query.symbol);
    const strike = String(req.query.strike ?? "").trim();
    const type = String(req.query.type ?? "").trim().toLowerCase();
    const ivParam = req.query.iv as string | undefined;
    const tradeTypeParam = req.query.tradeType as string | undefined;
    const expiryParam = req.query.expiry as string | undefined;
    const strategyParam = String(req.query.strategy ?? "").trim().toUpperCase();
    const shortStrikeParam = String(req.query.shortStrike ?? "").trim();
    if (!symbol || !strike || !type || !["call", "put"].includes(type)) {
      return res.status(400).json({ message: "Missing or invalid symbol, strike, or type (call|put)" });
    }

    try {
      await ensureContractCacheForSymbol(symbol);

      const S = await ensureFreshSpotPrice(symbol);
      if (!S) return res.status(404).json({ message: `No live price for ${symbol}` });

      const K = Number(strike);
      if (!Number.isFinite(K) || K <= 0 || K > 1e6) return res.status(400).json({ message: "Invalid strike price" });
      const ivNum = ivParam ? Number(ivParam) : 0.25;
      const iv = Number.isFinite(ivNum) && ivNum > 0 && ivNum < 5 ? ivNum : 0.25;
      const contractType = type as "call" | "put";
      const tradeType = tradeTypeParam?.toUpperCase() === "SELL" ? "SELL" : "BUY";

      const isBullish = contractType === "call";

      const expiry = (typeof expiryParam === "string" && expiryParam.length <= 10 && expiryParam.match(/^\d{4}-\d{2}-\d{2}$/))
        ? expiryParam
        : null;

      const singleType  = isBullish ? "call" : "put";
      const creditType  = isBullish ? "put"  : "call";
      const debitType   = isBullish ? "call" : "put";

      const { date: creditExpiry, dte: creditDTE } = getNextExpiry(symbol);

      const tradeExpiry = expiry ?? getExpiryNearDays(symbol, 21);
      const tradeDTE = Math.max(1, Math.round(
        (new Date(tradeExpiry + "T12:00:00").getTime() - Date.now()) / 86400000
      ));

      const shortFromAlert = Number(shortStrikeParam);
      const hasAlertShort = Number.isFinite(shortFromAlert) && shortFromAlert > 0;
      const debitExpiry = expiry ?? getExpiryNearDays(symbol, 21);
      const debitDTE = Math.max(1, Math.round(
        (new Date(debitExpiry + "T12:00:00").getTime() - Date.now()) / 86400000
      ));

      const [creditStrikes, debitStrikesFromCache] = await Promise.all([
        getStrikesForSymbolExpiry(symbol, creditExpiry),
        getStrikesForSymbolExpiry(symbol, debitExpiry),
      ]);

      const creditSoldStrike   = K;
      const creditBoughtStrike = isBullish
        ? nearestStrikeBelow(creditStrikes.length ? creditStrikes : [K], K, symbol)
        : nearestStrikeAbove(creditStrikes.length ? creditStrikes : [K], K, symbol);

      const debitBoughtStrike = K;
      let debitSoldStrike = isBullish
        ? nearestStrikeAbove(debitStrikesFromCache.length ? debitStrikesFromCache : [K], K, symbol)
        : nearestStrikeBelow(debitStrikesFromCache.length ? debitStrikesFromCache : [K], K, symbol);

      if (hasAlertShort) {
        debitSoldStrike = shortFromAlert;
      } else if (expiry) {
        const { expGte, expLte } = getSnapshotExpirationRange();
        const debitChain = await fetchSchwabOptionChain(symbol, debitType, expGte, expLte, undefined, undefined, 60);
        const dir = isBullish ? "CALL" : "PUT";
        const cands = collectDebitSpreadShortStrikeCandidates(debitChain, expiry, K, S, dir, 8);
        if (cands[0]?.strikePrice != null) {
          debitSoldStrike = cands[0].strikePrice;
        }
      }

      const singleTicker = buildOccTicker(symbol, K, tradeExpiry, singleType);
      const debitBuyTicker = buildOccTicker(symbol, debitBoughtStrike, debitExpiry, debitType);
      const debitSellTicker = buildOccTicker(symbol, debitSoldStrike, debitExpiry, debitType);
      const creditSoldTicker = buildOccTicker(symbol, creditSoldStrike, creditExpiry, creditType);
      const creditBoughtTicker = buildOccTicker(symbol, creditBoughtStrike, creditExpiry, creditType);

      const quoteTickers = [
        singleTicker,
        debitBuyTicker,
        debitSellTicker,
        creditSoldTicker,
        creditBoughtTicker,
      ];
      const quoteBatch = await fetchSchwabOptionQuotesBatch(quoteTickers);
      const quoteAtMs = Date.now();
      const legFromBatch = (occ: string) => {
        const q = quoteBatch.get(occ);
        if (!q || q.bid == null || q.ask == null || q.bid <= 0 || q.ask <= 0) return null;
        const mid = legMid(q.bid, q.ask);
        if (mid == null) return null;
        return {
          bid: q.bid,
          ask: q.ask,
          last: mid,
          mid,
          iv,
          // Real Schwab greeks when the quote carried them; null (not 0) when it did not.
          delta: q.greeks?.delta ?? null,
          gamma: q.greeks?.gamma ?? null,
          theta: q.greeks?.theta ?? null,
          vega: q.greeks?.vega ?? null,
          rho: q.greeks?.rho ?? null,
          quotedAtMs: q.quotedAtMs,
        };
      };

      const mainLeg = legFromBatch(singleTicker);
      const debitBoughtLeg = legFromBatch(debitBuyTicker);
      const debitSoldLeg = legFromBatch(debitSellTicker);
      const creditSoldLeg = legFromBatch(creditSoldTicker);
      const creditBoughtLeg = legFromBatch(creditBoughtTicker);

      const creditWidth = spreadWidthUsd(creditSoldStrike, creditBoughtStrike);
      const debitWidth = spreadWidthUsd(debitBoughtStrike, debitSoldStrike);

      const creditNetNatural = creditSpreadNaturalNet(creditSoldLeg, creditBoughtLeg);
      const debitNetNatural = debitSpreadNaturalNet(debitBoughtLeg, debitSoldLeg);

      const creditQuotesValid =
        creditNetNatural != null &&
        creditWidth != null &&
        creditNetNatural <= creditWidth * 1.05 + 0.01;
      const debitQuotesValid =
        debitNetNatural != null &&
        debitWidth != null &&
        debitNetNatural <= debitWidth * 1.05 + 0.01;

      const creditMetrics = creditQuotesValid
        ? creditSpreadMetrics(creditWidth!, creditNetNatural!)
        : null;
      const debitMetrics = debitQuotesValid
        ? debitSpreadMetrics(debitWidth!, debitNetNatural!)
        : null;

      // An unquotable spread reports null, never a $0 risk figure that reads like real data.
      const creditSpread =
        creditMetrics != null
          ? { ...creditMetrics, legsComplete: true }
          : {
              spreadWidth: creditWidth,
              netCredit: null,
              maxProfitUsd: null,
              maxRiskUsd: null,
              legsComplete: false,
            };

      const debitSpread =
        debitMetrics != null
          ? { ...debitMetrics, legsComplete: true }
          : {
              spreadWidth: debitWidth,
              netDebit: null,
              maxRiskUsd: null,
              maxProfitUsd: null,
              legsComplete: false,
            };

      const singleMid = mainLeg?.mid ?? null;
      const singleAsk = mainLeg?.ask ?? null;
      const singleMetrics = {
        mid: singleMid,
        ask: singleAsk,
        totalUsd: singleAsk != null ? singleAsk * 100 : singleMid != null ? singleMid * 100 : null,
        maxRiskUsd: singleAsk != null ? singleAsk * 100 : singleMid != null ? singleMid * 100 : null,
        quoteAvailable: singleAsk != null || singleMid != null,
      };

      res.json({
        single:           mainLeg,
        creditSoldLeg,
        creditBoughtLeg,
        debitBoughtLeg,
        debitSoldLeg,
        spotPrice:        S,
        tradeExpiry,
        tradeDTE,
        debitExpiry,
        debitDTE,
        creditExpiry,
        creditDTE,
        creditSoldStrike,
        creditBoughtStrike,
        debitBoughtStrike,
        debitSoldStrike,
        creditSpread,
        debitSpread,
        singleMetrics,
        isBullish,
        singleType,
        creditType,
        debitType,
        pricingModel: "Schwab live natural (long ask / short bid)",
        quotedAt: new Date(quoteAtMs).toISOString(),
        quotedAtMs: quoteAtMs,
        quoteSource: "schwab_batch",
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

      res.json(out);
    } catch (err) {
      const msg = String(err instanceof Error ? err.message : err);
      console.error("GET /api/trades failed:", msg);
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
      scannerLastRunAt: lastScannerCycleAt || null,
      scannerLastTickAgeMs:
        lastScannerCycleAt > 0 ? Date.now() - lastScannerCycleAt : null,
    });
  });

  app.get("/api/volume-distribution", async (_req, res) => {
    try {
      // Use the same persisted live-trade feed that drives dashboard/backtest so
      // volume distribution cannot drift onto stale/deprecated flow snapshots.
      const today = todayET();
      const trades = await storage.getLatestTrades(200);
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
      if (
        isMarketOpen() &&
        process.env.BACKFILL_ALLOW_DURING_SESSION !== "1" &&
        process.env.BACKFILL_ALLOW_DURING_SESSION !== "true"
      ) {
        return res.status(400).json({
          message:
            "Backfill is disabled during live market hours — it inserts past bar timestamps and duplicates signals. Use live scanner only, or set BACKFILL_ALLOW_DURING_SESSION=1.",
        });
      }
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
    const lastRunAt = lastScannerCycleAt;
    const lastTickAgeMs =
      lastRunAt > 0 ? Date.now() - lastRunAt : null;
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

    lastLiveAlertsClearAtMs = Date.now();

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
    clearPostResetEntryMemory();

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
      
      const orbLocked = SYMBOLS.filter((s) => isOrbLockedSymbol(s)).length;
      const activeForScanning = SYMBOLS.filter((s) => getOrbBoundsForScanner(s) != null).length;
      const pricedSymbols = Object.keys(livePrices).length;
      const connectedSchwab =
        schwabTokensByUserId.size + schwabPaperTokensByUserId.size;
      
      const scannerState = {
        timestamp: now.toISOString(),
        etTime: etNow.toISOString(),
        minutesSinceMarketOpen: minutesSinceOpen,
        isMarketOpen: isMarketOpenNow,
        connectedSchwabUsers: connectedSchwab,
        symbols: {
          total: SYMBOLS.length,
          withPrices: pricedSymbols,
          withOrbLocked: orbLocked,
          activeForScanning,
        },
        orbStatus: {
          locked: orbLocked,
          required: minutesSinceOpen >= 15,
          canScan: activeForScanning > 0,
        },
        last_scan_cycle_at: lastScannerCycleAt,
        last_scan: lastScannerDiag,
        last_emit: lastEmitDiag,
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

  // Trader OAuth + accountNumbers diagnostic (auth only — no order submission).
  app.get("/api/debug/schwab-trader", async (req, res) => {
    try {
      const userId = Number(req.query.userId ?? process.env.SCHWAB_EXEC_USER_ID ?? 9);
      if (!Number.isFinite(userId) || userId <= 0) {
        return res.status(400).json({ error: "Invalid userId" });
      }
      const app = resolveSchwabTraderAppKind();
      const cfg = getSchwabOAuthEnv(app);
      const tokenKey = `${schwabTokenStatePrefix(app)}${userId}`;
      await hydrateSchwabTokenMapFromState(app);
      const stored = await loadSchwabTokensForUser(userId, app);
      const tokenMeta = stored
        ? {
            present: true,
            expiresAt: new Date(stored.expiresAt).toISOString(),
            expired: Date.now() >= stored.expiresAt,
            scope: stored.scope ?? null,
          }
        : { present: false };

      let accountNumbers: Record<string, unknown> = { attempted: false };
      if (stored) {
        const url = `${SCHWAB_API_BASE}/accounts/accountNumbers`;
        schwabTraderCredentialTrace(app, userId, "GET /accounts/accountNumbers (debug)");
        const resp = await schwabTraderFetchWithAuthRetry({ userId, appKind: app, url, timeoutMs: SCHWAB_HTTP_TIMEOUT_MS });
        const text = await resp.text().catch(() => "");
        let hash: string | null = null;
        if (resp.ok) {
          try {
            const rows = JSON.parse(text) as Array<{ hashValue?: string }>;
            hash = rows?.[0]?.hashValue ?? null;
          } catch {
            hash = null;
          }
        }
        accountNumbers = {
          attempted: true,
          httpStatus: resp.status,
          responseBody: text.slice(0, 500),
          accountHashResolved: hash ? `${hash.slice(0, 8)}...` : null,
        };
      }

      res.json({
        timestamp: new Date().toISOString(),
        schwabTraderApp: app,
        schwabTraderClientId: maskSchwabClientId(cfg.clientId),
        schwabTraderRedirectUri: cfg.redirectUri,
        tokenKey,
        userId,
        token: tokenMeta,
        accountNumbers,
        reauthorizeUrl: `${(process.env.APP_URL || "https://profitsnipe.net").replace(/\/$/, "")}${app === "paper" ? "/api/auth/schwab-paper/login" : "/api/auth/schwab/login"}`,
      });
    } catch (err) {
      res.status(500).json({
        error: "Schwab trader auth check failed",
        message: (err as Error).message,
        timestamp: new Date().toISOString(),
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
        SCHWAB_MARKETDATA_BASE: process.env.SCHWAB_MARKETDATA_BASE ? "SET" : "MISSING",
        schwabMarketDataApp: SCHWAB_MARKETDATA_APP_KIND,
        schwabMarketDataClientId: maskSchwabClientId(SCHWAB_MARKETDATA_OAUTH.clientId),
        schwabMarketDataUsesPaperClient: false,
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
