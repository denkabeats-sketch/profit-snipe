/**
 * Undo an admin destructive clear.
 *
 *   npm run restore:archive              list recent clear batches
 *   npm run restore:archive -- <batchId> put that batch's rows back
 *
 * Restores are idempotent: ids that already exist are skipped, so re-running is safe.
 */
import "dotenv/config";
import { listArchiveBatches, restoreArchiveBatch } from "../server/row-archive";
import { pool } from "../server/db";

async function main(): Promise<void> {
  const batchId = process.argv[2];

  if (!batchId) {
    const batches = await listArchiveBatches(50);
    if (batches.length === 0) {
      console.log("\nNo archived clear batches. Nothing has been cleared since archiving was added.\n");
      return;
    }
    console.log(`\nRecent clear batches (newest first):\n`);
    for (const b of batches) {
      const tables = Object.entries(b.tables)
        .map(([t, n]) => `${t}=${n}`)
        .join(" ");
      console.log(`  ${b.batchId}`);
      console.log(`    ${b.archivedAt.toISOString()}  ${b.total} rows  ${tables}`);
      console.log(`    reason: ${b.reason}${b.restored ? "  [ALREADY RESTORED]" : ""}\n`);
    }
    console.log(`Restore one with:  npm run restore:archive -- <batchId>\n`);
    return;
  }

  console.log(`Restoring batch ${batchId}...`);
  const results = await restoreArchiveBatch(batchId);
  if (results.length === 0) {
    console.log("Nothing to restore — no unrestored rows for that batch id.");
    process.exitCode = 1;
    return;
  }
  for (const r of results) {
    console.log(
      `  ${r.table.padEnd(22)} restored ${r.restored}` +
        (r.skippedExisting > 0 ? `, skipped ${r.skippedExisting} already present` : ""),
    );
  }
  console.log("Done.");
}

main()
  .then(async () => {
    await pool.end();
  })
  .catch(async (e) => {
    console.error("Restore failed:", e);
    await pool.end().catch(() => {});
    process.exit(1);
  });
