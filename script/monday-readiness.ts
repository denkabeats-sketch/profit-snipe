/**
 * Phase 25 — Monday Readiness Report
 *
 *   npm run readiness:report
 *
 * End-to-end validation of the capture + research pipeline before live trading.
 * Does NOT modify scanner logic, ranking, filters, or strategy behavior.
 */
import "dotenv/config";
import { buildMondayReadinessReport } from "../server/live-readiness";
import { pool } from "../server/db";

const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const RESET = "\x1b[0m";

function yn(ok: boolean): string {
  return ok ? `${GREEN}YES${RESET}` : `${RED}NO${RESET}`;
}

function subsystemLine(label: string, s: { ready: boolean; detail: string }): void {
  console.log(`  ${label.padEnd(22)} ${yn(s.ready)}  ${DIM}${s.detail}${RESET}`);
}

async function main(): Promise<void> {
  const r = await buildMondayReadinessReport();

  console.log(`\n${BOLD}  MONDAY READINESS REPORT — ${r.etDate} (ET)${RESET}`);
  console.log(`  ${"=".repeat(60)}`);
  console.log(`  Generated: ${r.generatedAt}`);
  console.log(`  Today's alerts: ${r.todayAlertCount}\n`);

  console.log(`${BOLD}  Subsystem Readiness${RESET}`);
  subsystemLine("Scanner Ready", r.subsystems.scanner);
  subsystemLine("Schwab Ready", r.subsystems.schwab);
  subsystemLine("WebSocket Ready", r.subsystems.websocket);
  subsystemLine("Research Ready", r.subsystems.research);
  subsystemLine("Capture Ready", r.subsystems.capture);
  subsystemLine("Backup Ready", r.subsystems.backup);
  subsystemLine("Database Ready", r.subsystems.database);

  console.log(`\n${BOLD}  Step 1 — End-to-End Validation${RESET}`);
  if (r.e2e.alertsChecked === 0) {
    console.log(`  ${YELLOW}No alerts today — pipeline stages untested until first alert${RESET}`);
  } else {
    console.log(`  Alerts checked: ${r.e2e.alertsChecked}`);
    console.log(`  All stages complete: ${r.e2e.allComplete ? GREEN + "YES" + RESET : RED + "NO" + RESET}`);
    if (r.e2e.firstMissingOverall) {
      const f = r.e2e.firstMissingOverall;
      console.log(
        `  ${RED}First failure:${RESET} alert ${f.alertId} — ${f.stage}` +
          (f.field ? ` (missing: ${f.field})` : ""),
      );
    }
  }

  console.log(`\n${BOLD}  Step 2 — Data Integrity${RESET}`);
  if (r.integrity.issuesFound === 0) {
    console.log(`  ${GREEN}No integrity issues${RESET}`);
  } else {
    console.log(`  ${RED}${r.integrity.issuesFound} issue(s)${RESET}`);
    for (const i of r.integrity.issues.slice(0, 10)) {
      console.log(`    alert ${i.alertId} (${i.symbol}): ${i.issue}`);
    }
  }

  console.log(`\n${BOLD}  Step 3 — Replay Validation${RESET}`);
  console.log(`  Alerts replayed: ${r.replay.alertsReplayed}`);
  if (r.replay.ok) {
    console.log(`  ${GREEN}Rank/filter replay matches stored values${RESET}`);
  } else {
    console.log(`  ${RED}${r.replay.mismatches.length} mismatch(es)${RESET}`);
    for (const m of r.replay.mismatches.slice(0, 10)) {
      console.log(`    alert ${m.alertId} (${m.symbol}) ${m.field}: stored=${m.stored} recomputed=${m.recomputed}`);
    }
  }

  console.log(`\n${BOLD}  Step 4 — Dashboard Widgets${RESET}`);
  for (const w of r.dashboards) {
    const status = w.stale ? `${YELLOW}STALE${RESET}` : w.ok ? `${GREEN}OK${RESET}` : `${RED}FAIL${RESET}`;
    console.log(`  ${w.name.padEnd(12)} ${status}  ${DIM}${w.detail}${RESET}`);
  }

  console.log(`\n${BOLD}  Blocking Issues${RESET}`);
  if (r.blockingIssues.length === 0) {
    console.log(`  ${GREEN}None${RESET}`);
  } else {
    for (const b of r.blockingIssues) {
      console.log(`  ${RED}•${RESET} ${b}`);
    }
  }

  console.log(`\n  ${"─".repeat(60)}`);
  if (r.systemReady) {
    console.log(`  ${GREEN}${BOLD}${r.verdict}${RESET}\n`);
  } else {
    console.log(`  ${RED}${BOLD}NOT READY${RESET} — ${r.blockingIssues.length} blocking issue(s)\n`);
  }

  await pool.end();
  process.exit(r.systemReady ? 0 : 1);
}

main().catch(async (e) => {
  console.error(e);
  try {
    await pool.end();
  } catch {
    // ignore
  }
  process.exit(1);
});
