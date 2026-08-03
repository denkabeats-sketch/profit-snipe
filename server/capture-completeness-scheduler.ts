/**
 * Automatic daily capture-completeness report (same as `npm run capture:report`).
 *
 * Runs on the server after the ET session so you don't have to remember the CLI.
 * Results are logged to Render logs and saved to app_runtime_state for the admin API.
 */
import { sql } from "drizzle-orm";
import { db } from "./db";
import { getEtClockParts } from "@shared/nyse-calendar";
import { buildCompletenessReport, type CompletenessReport } from "./capture-completeness";

const RUNTIME_KEY = "capture_report_last_v1";

let captureTimer: NodeJS.Timeout | null = null;
let lastCaptureReportEtDate = "";
let captureInFlight = false;
let lastCaptureReport: CaptureReportSummary | null = null;
let lastCaptureError: string | null = null;

export type CaptureReportSummary = {
  etDate: string;
  generatedAt: string;
  totalAlerts: number;
  allComplete: boolean;
  gapCount: number;
  gapLabels: string[];
  advisoryGapCount: number;
};

function scheduledCaptureEtHour(): number {
  const h = Number(process.env.CAPTURE_REPORT_ET_HOUR ?? 16);
  return Number.isFinite(h) && h >= 0 && h <= 23 ? h : 16;
}

function scheduledCaptureEtMinute(): number {
  const m = Number(process.env.CAPTURE_REPORT_ET_MINUTE ?? 35);
  return Number.isFinite(m) && m >= 0 && m <= 59 ? m : 35;
}

function toSummary(report: CompletenessReport): CaptureReportSummary {
  return {
    etDate: report.etDate,
    generatedAt: report.generatedAt,
    totalAlerts: report.totalAlerts,
    allComplete: report.allComplete,
    gapCount: report.gaps.length,
    gapLabels: report.gaps.map((g) => g.label),
    advisoryGapCount: report.advisoryGaps.length,
  };
}

async function ensureRuntimeStateTable(): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS app_runtime_state (
      key text PRIMARY KEY,
      value text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

async function persistCaptureReportSummary(summary: CaptureReportSummary): Promise<void> {
  await ensureRuntimeStateTable();
  await db.execute(sql`
    INSERT INTO app_runtime_state (key, value, updated_at)
    VALUES (${RUNTIME_KEY}, ${JSON.stringify(summary)}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
  `);
}

async function hydrateLastCaptureReportFromState(): Promise<void> {
  try {
    await ensureRuntimeStateTable();
    const res: any = await db.execute(sql`SELECT value FROM app_runtime_state WHERE key = ${RUNTIME_KEY} LIMIT 1`);
    const raw = (res.rows ?? res)[0]?.value;
    if (!raw) return;
    const parsed = JSON.parse(String(raw)) as CaptureReportSummary;
    if (parsed?.etDate) {
      lastCaptureReport = parsed;
      lastCaptureReportEtDate = parsed.etDate;
    }
  } catch {
    // non-fatal on boot
  }
}

function logCaptureReport(report: CompletenessReport): void {
  const summary = toSummary(report);
  if (report.totalAlerts === 0) {
    console.log(
      `CAPTURE_REPORT ${report.etDate} alerts=0 — no session data (market holiday or no emits)`,
    );
    return;
  }
  if (summary.allComplete) {
    console.log(
      `CAPTURE_REPORT ${report.etDate} alerts=${report.totalAlerts} ✅ ALL FIELDS COMPLETE (${report.gaps.length} required gaps, ${report.advisoryGaps.length} advisory)`,
    );
    return;
  }
  console.error(
    `CAPTURE_REPORT ${report.etDate} alerts=${report.totalAlerts} ❌ INCOMPLETE — gaps: ${summary.gapLabels.join(", ") || "see /api/admin/capture-completeness"}`,
  );
}

export function getCaptureReportSchedulerStatus(): {
  scheduledEtTime: string;
  lastRunDate: string | null;
  lastReport: CaptureReportSummary | null;
  lastError: string | null;
} {
  const h = scheduledCaptureEtHour();
  const m = scheduledCaptureEtMinute();
  return {
    scheduledEtTime: `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")} ET`,
    lastRunDate: lastCaptureReportEtDate || lastCaptureReport?.etDate || null,
    lastReport: lastCaptureReport,
    lastError: lastCaptureError,
  };
}

export async function runCaptureReportNow(date?: string): Promise<CaptureReportSummary> {
  if (captureInFlight) throw new Error("A capture report is already running");
  captureInFlight = true;
  try {
    const report = await buildCompletenessReport(date);
    const summary = toSummary(report);
    lastCaptureReport = summary;
    lastCaptureReportEtDate = report.etDate;
    lastCaptureError = null;
    logCaptureReport(report);
    await persistCaptureReportSummary(summary);
    return summary;
  } catch (e) {
    lastCaptureError = String((e as Error)?.message ?? e);
    console.error("CAPTURE_REPORT failed:", lastCaptureError);
    throw e;
  } finally {
    captureInFlight = false;
  }
}

/** Polls every 5 minutes; runs once per ET day after CAPTURE_REPORT_ET_HOUR:MINUTE (default 16:35). */
export function startDailyCaptureReportScheduler(): void {
  if (process.env.DISABLE_DAILY_CAPTURE_REPORT === "true") {
    console.log("Daily capture report disabled (DISABLE_DAILY_CAPTURE_REPORT=true)");
    return;
  }
  if (captureTimer) return;

  void hydrateLastCaptureReportFromState();

  const tick = () => {
    const et = getEtClockParts(new Date());
    if (et.ymd === lastCaptureReportEtDate) return;
    const hour = scheduledCaptureEtHour();
    const minute = scheduledCaptureEtMinute();
    if (et.hour < hour || (et.hour === hour && et.minute < minute)) return;
    void runCaptureReportNow().catch(() => {
      // logged inside runCaptureReportNow
    });
  };

  captureTimer = setInterval(tick, 5 * 60 * 1000);
  captureTimer.unref?.();
  console.log(
    `Daily capture report scheduled for ${scheduledCaptureEtHour()}:${String(scheduledCaptureEtMinute()).padStart(2, "0")} ET (auto — same as npm run capture:report)`,
  );
}
