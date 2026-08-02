/**
 * Data-completeness report: `npm run capture:report [YYYY-MM-DD]`
 *
 * Monday-morning check. Answers one question — did every alert today capture every field
 * Phases 13–18 added — and nothing about win rate. A green report means the dataset is
 * accumulating complete observations; a red line means a column is silently null and needs
 * fixing before any more analysis is worth doing.
 */
import "dotenv/config";
import { buildCompletenessReport, type FieldReport } from "../server/capture-completeness";
import { pool } from "../server/db";

const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

function bar(f: FieldReport): string {
  if (f.eligible === 0) return `${DIM}n/a${RESET}`;
  const frac = `${f.populated}/${f.eligible}`;
  if (f.complete) return `${GREEN}${frac}${RESET}`;
  return `${f.advisory ? YELLOW : RED}${frac}${RESET}`;
}

async function main(): Promise<void> {
  const arg = process.argv[2];
  const day = arg && /^\d{4}-\d{2}-\d{2}$/.test(arg) ? arg : undefined;
  const r = await buildCompletenessReport(day);

  console.log(`\n  DATA CAPTURE COMPLETENESS — ${r.etDate} (ET)`);
  console.log(`  ${"=".repeat(58)}`);
  console.log(`  Today's Alerts:        ${r.totalAlerts}`);
  console.log(`  ...of which spreads:   ${r.spreadAlerts}`);
  console.log(`  ...with book sampled:  ${r.bookSampledAlerts}\n`);

  if (r.totalAlerts === 0) {
    console.log(
      `  ${YELLOW}No alerts for ${r.etDate}.${RESET} Field completeness cannot be measured.\n` +
        `  ${DIM}Run this again after a session, or pass a date with alerts.${RESET}\n`,
    );
  } else {
    let lastGroup = "";
    const width = Math.max(...r.fields.map((f) => f.label.length)) + 2;
    for (const f of r.fields) {
      if (f.group !== lastGroup) {
        console.log(`  ${DIM}${f.group}${RESET}`);
        lastGroup = f.group;
      }
      const note = f.missingColumns.length
        ? ` ${RED}column missing: ${f.missingColumns.join(", ")}${RESET}`
        : f.advisory && !f.complete
          ? ` ${DIM}(advisory — source may legitimately omit)${RESET}`
          : "";
      console.log(`    ${f.label.padEnd(width)}${bar(f)}${note}`);
    }
    console.log("");
  }

  console.log(`  ${DIM}Side tables${RESET}`);
  for (const s of r.sideTables) {
    const state = s.populated ? `${GREEN}Yes${RESET}` : `${RED}No${RESET}`;
    const linked = s.linkedToAlerts != null ? ` ${DIM}(${s.linkedToAlerts} linked to alerts)${RESET}` : "";
    const note = s.note ? ` ${RED}${s.note}${RESET}` : "";
    console.log(`    ${s.table.padEnd(24)}${state}  ${s.rowsToday} rows${linked}${note}`);
  }

  console.log(`\n  ${"=".repeat(58)}`);
  if (r.totalAlerts === 0) {
    console.log(`  ${YELLOW}INCONCLUSIVE${RESET} — no alerts to measure.\n`);
  } else if (r.gaps.length === 0) {
    console.log(`  ${GREEN}COMPLETE${RESET} — every required field populated on all ${r.totalAlerts} alerts.`);
    if (r.advisoryGaps.length > 0) {
      console.log(
        `  ${YELLOW}${r.advisoryGaps.length} advisory gap(s)${RESET}: ${r.advisoryGaps.map((g) => g.label).join(", ")}`,
      );
    }
    console.log("");
  } else {
    console.log(`  ${RED}INCOMPLETE${RESET} — ${r.gaps.length} required field(s) not fully populated:`);
    for (const g of r.gaps) {
      console.log(`    - ${g.group} / ${g.label}: ${g.populated}/${g.eligible}`);
    }
    console.log(`\n  Fix these before spending time on strategy analysis.\n`);
  }

  await pool.end();
  process.exit(r.totalAlerts > 0 && r.gaps.length > 0 ? 1 : 0);
}

main().catch(async (e) => {
  console.error("Completeness report failed:", e);
  await pool.end().catch(() => {});
  process.exit(1);
});
