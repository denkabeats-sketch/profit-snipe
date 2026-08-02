/**
 * Phase 25 — End-to-End Validation & Live Readiness.
 *
 * Read-only verification that the capture + research pipeline works correctly.
 * Does NOT modify scanner logic, ranking, filters, thresholds, or research calculations.
 */
import { sql } from "drizzle-orm";
import { db, pool } from "./db";
import { getEtClockParts, isNyseRegularSessionOpen } from "@shared/nyse-calendar";
import { buildCompletenessReport } from "./capture-completeness";
import { getLastBackupStatus } from "./db-backup";
import { getResearchSchedulerStatus, listResearchRunSummaries } from "./research-history";
import { computeLiveSignalScore } from "./live-signal-rank";
import { alertFilterHitCount } from "@shared/scanner-filters";

/** Runtime state passed from routes.ts when the server is live. */
export type LiveReadinessContext = {
  lastScanCycleAt?: number;
  schwabConnectedUsers?: number;
  marketOpen?: boolean;
  pricedSymbols?: number;
  orbLockedSymbols?: number;
};

export type PipelineStageResult = {
  stage: string;
  ok: boolean;
  missingField?: string;
  detail?: string;
};

export type AlertE2eResult = {
  alertId: number;
  symbol: string;
  timestamp: string;
  allStagesOk: boolean;
  firstFailure: PipelineStageResult | null;
  stages: PipelineStageResult[];
};

export type IntegrityIssue = {
  alertId: number;
  symbol: string;
  issue: string;
  field?: string;
  value?: string;
};

export type ReplayMismatch = {
  alertId: number;
  symbol: string;
  field: "rank_score" | "rank_label" | "filter_hits";
  stored: string | number;
  recomputed: string | number;
};

export type DashboardWidget = {
  name: string;
  ok: boolean;
  stale: boolean;
  detail: string;
};

export type ReadinessSubsystem = {
  ready: boolean;
  label: string;
  detail: string;
};

export type MondayReadinessReport = {
  generatedAt: string;
  etDate: string;
  systemReady: boolean;
  verdict: string;
  subsystems: {
    scanner: ReadinessSubsystem;
    schwab: ReadinessSubsystem;
    websocket: ReadinessSubsystem;
    research: ReadinessSubsystem;
    capture: ReadinessSubsystem;
    backup: ReadinessSubsystem;
    database: ReadinessSubsystem;
  };
  blockingIssues: string[];
  todayAlertCount: number;
  e2e: {
    alertsChecked: number;
    allComplete: boolean;
    results: AlertE2eResult[];
    firstMissingOverall: { alertId: number; stage: string; field?: string } | null;
  };
  integrity: {
    issuesFound: number;
    issues: IntegrityIssue[];
  };
  replay: {
    alertsReplayed: number;
    mismatches: ReplayMismatch[];
    ok: boolean;
  };
  dashboards: DashboardWidget[];
};

function isNull(v: unknown): boolean {
  return v == null || v === "";
}

function num(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function isSpreadRow(row: Record<string, unknown>): boolean {
  const strategy = String(row.strategy ?? "SINGLE");
  return strategy !== "SINGLE" || row.short_strike_price != null;
}

function isBookSampled(row: Record<string, unknown>): boolean {
  return row.scan_book_depth_sampled === true;
}

/** Step 1 — verify every pipeline stage for one alert row. */
function validateAlertPipeline(row: Record<string, unknown>): AlertE2eResult {
  const alertId = Number(row.id);
  const symbol = String(row.symbol ?? "");
  const timestamp = row.timestamp ? new Date(row.timestamp as Date).toISOString() : "";

  const stages: PipelineStageResult[] = [];

  const stage = (name: string, ok: boolean, missingField?: string, detail?: string) => {
    stages.push({ stage: name, ok, missingField, detail });
    return ok;
  };

  stage(
    "Market data received",
    !isNull(row.stock_price) && !isNull(row.scan_gamma) && !isNull(row.scan_volume),
    isNull(row.stock_price) ? "stock_price" : isNull(row.scan_gamma) ? "scan_gamma" : "scan_volume",
  );

  stage(
    "ORB calculated",
    !isNull(row.opening_high) && !isNull(row.opening_low),
    isNull(row.opening_high) ? "opening_high" : "opening_low",
  );

  stage(
    "Candidate evaluated",
    !isNull(row.filter_hits) && !isNull(row.scan_leg_premium),
    isNull(row.filter_hits) ? "filter_hits" : "scan_leg_premium",
  );

  stage(
    "Greeks captured",
    !isNull(row.leg_delta) && !isNull(row.leg_gamma) && !isNull(row.leg_theta) && !isNull(row.leg_vega),
    isNull(row.leg_delta) ? "leg_delta" : isNull(row.leg_gamma) ? "leg_gamma" : isNull(row.leg_theta) ? "leg_theta" : "leg_vega",
  );

  stage(
    "Bid/ask captured",
    !isNull(row.leg_bid) && !isNull(row.leg_ask) && !isNull(row.leg_spread),
    isNull(row.leg_bid) ? "leg_bid" : isNull(row.leg_ask) ? "leg_ask" : "leg_spread",
  );

  const bookRequired = isBookSampled(row);
  stage(
    "Book depth captured",
    !bookRequired || !isNull(row.scan_book_depth),
    bookRequired ? "scan_book_depth" : undefined,
    bookRequired ? undefined : "not sampled (OK)",
  );

  stage(
    "VIX captured",
    !isNull(row.vix_level) && !isNull(row.vix_change_1d) && !isNull(row.vix_change_5d),
    isNull(row.vix_level) ? "vix_level" : isNull(row.vix_change_1d) ? "vix_change_1d" : "vix_change_5d",
  );

  stage(
    "Rank calculated",
    !isNull(row.rank_score) &&
      !isNull(row.rank_label) &&
      !isNull(row.rank_gamma_score) &&
      !isNull(row.rank_filter_score) &&
      !isNull(row.rank_notional_score) &&
      !isNull(row.rank_vol_oi_score) &&
      !isNull(row.rank_orb_score) &&
      !isNull(row.rank_time_score),
    isNull(row.rank_score) ? "rank_score" : isNull(row.rank_label) ? "rank_label" : "rank_*_score",
  );

  stage(
    "Research fields populated",
    !isNull(row.rank_inputs_json),
    "rank_inputs_json",
  );

  if (isSpreadRow(row)) {
    stage(
      "Short leg captured",
      !isNull(row.short_leg_occ_symbol) && !isNull(row.short_leg_delta) && !isNull(row.spread_width),
      isNull(row.short_leg_occ_symbol) ? "short_leg_occ_symbol" : isNull(row.short_leg_delta) ? "short_leg_delta" : "spread_width",
    );
  }

  const firstFailure = stages.find((s) => !s.ok) ?? null;
  return {
    alertId,
    symbol,
    timestamp,
    allStagesOk: stages.every((s) => s.ok),
    firstFailure,
    stages,
  };
}

/** Step 2 — data integrity checks on stored values. */
function validateAlertIntegrity(row: Record<string, unknown>): IntegrityIssue[] {
  const issues: IntegrityIssue[] = [];
  const alertId = Number(row.id);
  const symbol = String(row.symbol ?? "");

  // Phase 17 fixed hardcoded delta=0; a non-null gamma with exactly-zero delta is suspicious.
  const legDelta = num(row.leg_delta);
  const legGamma = num(row.leg_gamma);
  if (legDelta === 0 && legGamma != null && legGamma > 0.001) {
    issues.push({
      alertId,
      symbol,
      issue: "leg_delta is exactly 0 while leg_gamma is non-zero — may be stale hardcoded value",
      field: "leg_delta",
      value: "0",
    });
  }

  // Premium used for ranking must come from scan_leg_premium, not spread net debit in premium column.
  const scanPrem = num(row.scan_leg_premium);
  const premium = num(row.premium);
  if (scanPrem != null && premium != null && isSpreadRow(row) && scanPrem !== premium) {
    // Expected for spreads — not an issue, just document if scan_leg_premium missing but premium set.
  }
  if (scanPrem == null && premium != null) {
    issues.push({
      alertId,
      symbol,
      issue: "scan_leg_premium is NULL but premium is set — ranking inputs may be incomplete",
      field: "scan_leg_premium",
    });
  }

  // Filter hit count must match boolean flags when all flags present.
  const flags = [
    row.filter_orb,
    row.filter_gamma,
    row.filter_vol_oi,
    row.filter_notional,
    row.filter_block,
  ];
  if (flags.every((f) => f != null)) {
    const counted = flags.filter((f) => f === true).length;
    const stored = num(row.filter_hits);
    if (stored != null && stored !== counted) {
      issues.push({
        alertId,
        symbol,
        issue: `filter_hits (${stored}) does not match sum of filter booleans (${counted})`,
        field: "filter_hits",
        value: String(stored),
      });
    }
  }

  // Bid/ask/spread consistency: spread should equal ask - bid when all three present.
  const bid = num(row.leg_bid);
  const ask = num(row.leg_ask);
  const spread = num(row.leg_spread);
  if (bid != null && ask != null && spread != null) {
    const expected = ask - bid;
    if (Math.abs(expected - spread) > 0.02) {
      issues.push({
        alertId,
        symbol,
        issue: `leg_spread (${spread}) != leg_ask - leg_bid (${expected.toFixed(4)})`,
        field: "leg_spread",
        value: String(spread),
      });
    }
  }

  // Rank component sum should approximate rank_score.
  const rankScore = num(row.rank_score);
  const components = [
    num(row.rank_gamma_score),
    num(row.rank_filter_score),
    num(row.rank_notional_score),
    num(row.rank_vol_oi_score),
    num(row.rank_orb_score),
    num(row.rank_time_score),
  ];
  if (rankScore != null && components.every((c) => c != null)) {
    // Components are weighted — full replay is in Step 3; here flag if rank_score null with components present.
  }
  if (rankScore == null && components.some((c) => c != null)) {
    issues.push({
      alertId,
      symbol,
      issue: "rank sub-scores populated but rank_score is NULL",
      field: "rank_score",
    });
  }

  return issues;
}

/** Step 3 — replay rank/filter from stored inputs without touching the database. */
function replayAlert(row: Record<string, unknown>): ReplayMismatch[] {
  const mismatches: ReplayMismatch[] = [];
  const alertId = Number(row.id);
  const symbol = String(row.symbol ?? "");

  let inputs: any = null;
  let atMs: number | null = null;

  if (row.rank_inputs_json) {
    try {
      inputs = JSON.parse(String(row.rank_inputs_json));
      atMs = Number(inputs.atMs);
    } catch {
      return [{
        alertId,
        symbol,
        field: "rank_score",
        stored: "parse_error",
        recomputed: "rank_inputs_json invalid",
      }];
    }
  } else if (row.scan_leg_premium != null && row.rank_score != null) {
    inputs = {
      gamma: num(row.scan_gamma),
      volume: num(row.scan_volume),
      openInterest: num(row.scan_open_interest),
      premium: num(row.scan_leg_premium),
      filterHits: row.filter_hits,
      stockPrice: num(row.stock_price),
      openingHigh: num(row.opening_high),
      openingLow: num(row.opening_low),
      optionType: String(row.option_type),
    };
    atMs = row.timestamp ? new Date(row.timestamp as Date).getTime() : Date.now();
  } else {
    return [];
  }

  if (!Number.isFinite(atMs)) return [];

  const ranked = computeLiveSignalScore(inputs, atMs!);
  const storedScore = num(row.rank_score);
  if (storedScore != null && ranked.score !== storedScore) {
    mismatches.push({ alertId, symbol, field: "rank_score", stored: storedScore, recomputed: ranked.score });
  }
  if (row.rank_label != null && ranked.label !== String(row.rank_label)) {
    mismatches.push({ alertId, symbol, field: "rank_label", stored: String(row.rank_label), recomputed: ranked.label });
  }

  const hits = alertFilterHitCount({
    orbBreakout: true,
    gamma: Number(inputs.gamma),
    volume: Number(inputs.volume),
    openInterest: Number(inputs.openInterest),
    premium: Number(inputs.premium),
  });
  const storedHits = num(row.filter_hits);
  if (storedHits != null && hits !== storedHits) {
    mismatches.push({ alertId, symbol, field: "filter_hits", stored: storedHits, recomputed: hits });
  }

  return mismatches;
}

async function fetchTodayAlerts(etDate: string): Promise<Record<string, unknown>[]> {
  const res: any = await db.execute(sql`
    SELECT *
    FROM option_trades
    WHERE coalesce(archived, false) = false
      AND DATE((timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York')) = ${etDate}
    ORDER BY timestamp DESC
  `);
  return (res.rows ?? res) as Record<string, unknown>[];
}

async function checkSchwabTokensFromDb(): Promise<{ ok: boolean; detail: string; count: number }> {
  try {
    const res: any = await db.execute(sql`
      SELECT key, updated_at FROM app_runtime_state
      WHERE key LIKE 'schwab_%tokens_user_%'
      ORDER BY updated_at DESC
      LIMIT 20
    `);
    const rows = res.rows ?? res;
    if (rows.length === 0) {
      return { ok: false, detail: "No Schwab tokens in app_runtime_state — re-authorize via /api/auth/schwab/login", count: 0 };
    }
    let valid = 0;
    for (const r of rows) {
      try {
        const val: any = await db.execute(sql`SELECT value FROM app_runtime_state WHERE key = ${r.key} LIMIT 1`);
        const raw = (val.rows ?? val)[0]?.value;
        if (!raw) continue;
        const tok = JSON.parse(String(raw));
        if (tok.refreshToken && tok.accessToken && Number(tok.expiresAt) > Date.now()) valid++;
      } catch {
        // skip malformed
      }
    }
    return {
      ok: valid > 0,
      detail: valid > 0 ? `${valid} non-expired token set(s) in DB` : `${rows.length} token key(s) found but all expired or invalid`,
      count: valid,
    };
  } catch (e) {
    return { ok: false, detail: `Cannot read app_runtime_state: ${String(e)}`, count: 0 };
  }
}

async function checkDatabase(): Promise<ReadinessSubsystem> {
  try {
    await db.execute(sql`SELECT 1`);
    const tables = ["option_trades", "backtest_positions", "scanner_candidates", "iv_history", "research_runs", "archived_rows"];
    const missing: string[] = [];
    for (const t of tables) {
      const r: any = await db.execute(sql`SELECT to_regclass(${t}) IS NOT NULL AS ok`);
      if (!(r.rows ?? r)[0]?.ok) missing.push(t);
    }
    if (missing.length > 0) {
      return { ready: false, label: "Database", detail: `Missing tables: ${missing.join(", ")}. Run npm run migrate:capture.` };
    }
    return { ready: true, label: "Database", detail: "Connected; all required tables exist" };
  } catch (e) {
    return { ready: false, label: "Database", detail: `Connection failed: ${String(e)}` };
  }
}

/** Main Phase 25 report. */
export async function buildMondayReadinessReport(ctx: LiveReadinessContext = {}): Promise<MondayReadinessReport> {
  const et = getEtClockParts(new Date());
  const etDate = et.ymd;
  const blockingIssues: string[] = [];

  // ── Subsystems ──
  const database = await checkDatabase();
  if (!database.ready) blockingIssues.push(database.detail);

  const schwabDb = await checkSchwabTokensFromDb();
  const schwabUsers = ctx.schwabConnectedUsers ?? schwabDb.count;
  const schwab: ReadinessSubsystem = {
    ready: schwabDb.ok || schwabUsers > 0,
    label: "Schwab",
    detail: ctx.schwabConnectedUsers != null
      ? `${ctx.schwabConnectedUsers} user(s) connected in memory; ${schwabDb.detail}`
      : schwabDb.detail,
  };
  if (!schwab.ready) blockingIssues.push("Schwab API not ready — tokens missing or expired");

  const marketOpen = ctx.marketOpen ?? isNyseRegularSessionOpen();
  const scanAge = ctx.lastScanCycleAt ? Date.now() - ctx.lastScanCycleAt : null;
  const scannerStale = marketOpen && scanAge != null && scanAge > 10 * 60 * 1000;
  const scanner: ReadinessSubsystem = {
    ready: database.ready && schwab.ready && (!marketOpen || (scanAge != null && !scannerStale)),
    label: "Scanner",
    detail: !marketOpen
      ? "Market closed — scanner idle (OK)"
      : scanAge == null
        ? "Market open but no scan cycle recorded yet — wait for first tick or check server logs"
        : scannerStale
          ? `Last scan ${Math.round(scanAge / 1000)}s ago (>10 min) — scanner may be stuck`
          : `Last scan ${Math.round(scanAge / 1000)}s ago; ${ctx.pricedSymbols ?? "?"} priced, ${ctx.orbLockedSymbols ?? "?"} ORB locked`,
  };
  if (!scanner.ready && marketOpen) blockingIssues.push(scanner.detail);

  // OPTIONS_BOOK WS is internal/ephemeral — readiness = mechanism exists in code path.
  const todayAlerts = await fetchTodayAlerts(etDate);
  const bookSampledAlerts = todayAlerts.filter((a) => a.scan_book_depth_sampled === true);
  const websocket: ReadinessSubsystem = {
    ready: true,
    label: "WebSocket (OPTIONS_BOOK)",
    detail: todayAlerts.length === 0
      ? "No alerts today — book sampling untested; will verify on first alert"
      : bookSampledAlerts.length > 0
        ? `${bookSampledAlerts.length}/${todayAlerts.length} alerts sampled book depth today`
        : "No book samples today — depth may be unavailable or stream not triggered",
  };

  let researchTable = false;
  try {
    const r: any = await db.execute(sql`SELECT to_regclass('research_runs') IS NOT NULL AS ok`);
    researchTable = Boolean((r.rows ?? r)[0]?.ok);
  } catch { /* */ }
  const sched = getResearchSchedulerStatus();
  const historyRuns = await listResearchRunSummaries(5);
  const research: ReadinessSubsystem = {
    ready: database.ready && researchTable,
    label: "Research",
    detail: researchTable
      ? `Scheduler at ${sched.scheduledEtHour}:00 ET; ${historyRuns.length} run(s) saved`
      : "research_runs table missing — run npm run migrate:capture",
  };
  if (!research.ready) blockingIssues.push(research.detail);

  const completeness = await buildCompletenessReport(etDate);
  const capture: ReadinessSubsystem = {
    ready: todayAlerts.length === 0 ? true : completeness.gaps.length === 0,
    label: "Capture",
    detail: todayAlerts.length === 0
      ? "No alerts today — capture completeness will be checked on first alert"
      : completeness.gaps.length === 0
        ? `${todayAlerts.length} alert(s); all required fields 100% populated`
        : `${completeness.gaps.length} required field gap(s): ${completeness.gaps.map((g) => g.label).join(", ")}`,
  };
  if (!capture.ready) {
    blockingIssues.push(`Capture incomplete: ${completeness.gaps.map((g) => `${g.label} ${g.populated}/${g.eligible}`).join("; ")}`);
  }

  const backupStatus = getLastBackupStatus();
  const backup: ReadinessSubsystem = {
    ready: true,
    label: "Backup",
    detail: backupStatus.lastRun
      ? `Last backup ${backupStatus.lastRun.etDate} (${backupStatus.lastRun.totalRows} rows)`
      : `Scheduled ${backupStatus.scheduledEtHour}:00 ET${backupStatus.ephemeralWarning ? " — WARNING: Render disk is ephemeral; set BACKUP_DIR" : ""}`,
  };
  if (backupStatus.ephemeralWarning && todayAlerts.length > 0) {
    blockingIssues.push("Backup dir is ephemeral on Render — set BACKUP_DIR to a persistent disk");
  }

  // ── Step 1: E2E per alert ──
  const e2eResults = todayAlerts.map(validateAlertPipeline);
  const firstMissingOverall = (() => {
    for (const r of e2eResults) {
      if (r.firstFailure) {
        return { alertId: r.alertId, stage: r.firstFailure.stage, field: r.firstFailure.missingField };
      }
    }
    return null;
  })();
  if (firstMissingOverall) {
    blockingIssues.push(
      `Alert ${firstMissingOverall.alertId}: ${firstMissingOverall.stage} failed — missing ${firstMissingOverall.field ?? "unknown"}`,
    );
  }

  // ── Step 2: Integrity ──
  const integrityIssues = todayAlerts.flatMap(validateAlertIntegrity);

  // Check scanner_candidates linked for today
  if (todayAlerts.length > 0) {
    const candRes: any = await db.execute(sql`
      SELECT count(*)::int AS n FROM scanner_candidates WHERE trade_date = ${etDate}
    `);
    const candN = Number((candRes.rows ?? candRes)[0]?.n ?? 0);
    if (candN === 0) {
      integrityIssues.push({
        alertId: 0,
        symbol: "*",
        issue: "scanner_candidates has 0 rows for today — rejected candidates not being captured",
      });
      blockingIssues.push("scanner_candidates empty for today");
    }
  }

  // ── Step 3: Replay ──
  const replayMismatches = todayAlerts.flatMap(replayAlert);
  if (replayMismatches.length > 0) {
    blockingIssues.push(
      `Replay mismatch on ${replayMismatches.length} alert(s) — rank/filter drift detected`,
    );
  }

  // ── Step 4: Dashboard widgets ──
  const dashboards: DashboardWidget[] = [
    {
      name: "Scanner",
      ok: scanner.ready,
      stale: scannerStale ?? false,
      detail: scanner.detail,
    },
    {
      name: "Research",
      ok: research.ready,
      stale: historyRuns.length === 0 && todayAlerts.length > 0,
      detail: research.detail,
    },
    {
      name: "Capture",
      ok: capture.ready,
      stale: false,
      detail: capture.detail,
    },
    {
      name: "Backup",
      ok: backup.ready,
      stale: !backupStatus.lastRun,
      detail: backup.detail,
    },
    {
      name: "Stability",
      ok: historyRuns.length >= 1,
      stale: historyRuns.length < 3,
      detail: `${historyRuns.length} research run(s) in history`,
    },
    {
      name: "Health",
      ok: database.ready && (pool?.totalCount ?? 0) >= 0,
      stale: false,
      detail: database.ready ? "DB pool active" : "DB unavailable",
    },
  ];

  const systemReady = blockingIssues.length === 0 && database.ready && schwab.ready;
  const verdict = systemReady
    ? "SYSTEM READY FOR LIVE DATA COLLECTION"
    : `${blockingIssues.length} blocking issue(s) — see blockingIssues`;

  return {
    generatedAt: new Date().toISOString(),
    etDate,
    systemReady,
    verdict,
    subsystems: { scanner, schwab, websocket, research, capture, backup, database },
    blockingIssues,
    todayAlertCount: todayAlerts.length,
    e2e: {
      alertsChecked: e2eResults.length,
      allComplete: e2eResults.length === 0 || e2eResults.every((r) => r.allStagesOk),
      results: e2eResults.slice(0, 20),
      firstMissingOverall,
    },
    integrity: {
      issuesFound: integrityIssues.length,
      issues: integrityIssues.slice(0, 30),
    },
    replay: {
      alertsReplayed: todayAlerts.filter((a) => a.rank_inputs_json || a.scan_leg_premium).length,
      mismatches: replayMismatches,
      ok: replayMismatches.length === 0,
    },
    dashboards,
  };
}
