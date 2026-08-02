/**
 * CLI research report: `npm run research:report [days]`
 *
 * Same engine as GET /api/research/report — useful for offline inspection.
 */
import "dotenv/config";
import { runResearchEngine } from "../server/research-engine";
import { saveResearchRun } from "../server/research-history";
import { pool } from "../server/db";

const days = Math.max(7, Math.min(365, parseInt(process.argv[2] ?? "90", 10) || 90));
const noSave = process.argv.includes("--no-save");

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}

async function main(): Promise<void> {
  console.log(`\nResearch Engine Report (${days}-day window)\n${"=".repeat(50)}\n`);
  const r = await runResearchEngine(days);

  console.log(`Closed trades:     ${r.totalClosed}`);
  console.log(`Win rate:          ${pct(r.baselineWinRate)} (${r.totalWins}W / ${r.totalLosses}L)`);
  console.log(`Avg return:        ${r.baselineAvgReturn.toFixed(2)}%`);
  console.log(`Profit factor:     ${r.baselineProfitFactor?.toFixed(2) ?? "—"}`);
  console.log(`\n${r.dataReadiness.note}\n`);

  const sufficient = r.variables.filter((v) => v.sufficient);
  if (sufficient.length > 0) {
    console.log("Top Predictive Variables:");
    for (const v of sufficient.slice(0, 10)) {
      console.log(
        `  ${v.variable.label.padEnd(24)} n=${String(v.populated).padStart(4)}  AUC=${v.auc?.toFixed(3) ?? "—"}  MI=${v.mutualInformation?.toFixed(3) ?? "—"}  power=${v.predictivePower}  [${v.confidence}]`,
      );
    }
  } else {
    console.log("No variables with sufficient sample size yet.\n");
  }

  const ixSufficient = r.interactions.filter((i) => i.sufficient);
  if (ixSufficient.length > 0) {
    console.log("\nTop Interactions:");
    for (const ix of ixSufficient.slice(0, 8)) {
      console.log(
        `  ${ix.labelA} + ${ix.labelB}`.padEnd(36) +
          `  lift=${pct(ix.lift)}  n=${ix.sampleInRule}  [${ix.confidence}]`,
      );
    }
  }

  if (r.recommendations.length > 0) {
    console.log("\nFilter Recommendations (NOT activated):");
    for (const rec of r.recommendations.slice(0, 8)) {
      console.log(
        `  ${rec.validated ? "✓" : "○"} ${rec.candidateFilter}`,
      );
      console.log(
        `      +${pct(rec.expectedWinRateImprovement)} WR  removes ${rec.tradesRemoved} trades (${rec.losersRemoved}L/${rec.winnersRemoved}W)  [${rec.statisticalConfidence}]`,
      );
    }
  } else {
    console.log("\nNo filter recommendations yet.");
  }

  if (!noSave) {
    const runId = await saveResearchRun(r);
    console.log(`\nSaved to research_runs (id=${runId}).`);
  }

  console.log("");
  await pool.end();
}

main().catch(async (e) => {
  console.error("Research report failed:", e);
  await pool.end().catch(() => {});
  process.exit(1);
});
