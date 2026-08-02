/**
 * Manual database backup: `npm run backup:tables`
 *
 * Same code the nightly scheduler runs. Use this to pull a copy onto a machine whose disk is
 * not ephemeral, or to take a snapshot before doing anything destructive.
 *
 * Output: <BACKUP_DIR or ./backups>/<YYYY-MM-DD ET>/<table>.jsonl.gz + manifest.json
 */
import "dotenv/config";
import { runDatabaseBackup, BACKUP_TABLES, backupRootDir } from "../server/db-backup";
import { pool } from "../server/db";

function human(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

async function main(): Promise<void> {
  console.log(`Backing up ${BACKUP_TABLES.length} tables → ${backupRootDir()}`);
  const run = await runDatabaseBackup();

  const nameWidth = Math.max(...run.tables.map((t) => t.table.length));
  for (const t of run.tables) {
    const label = t.table.padEnd(nameWidth);
    if (t.error) {
      console.log(`  ${label}  SKIPPED  ${t.error}`);
    } else {
      console.log(`  ${label}  ${String(t.rows).padStart(8)} rows  ${human(t.bytes).padStart(10)}`);
    }
  }
  console.log(
    `\n${run.ok ? "OK" : "COMPLETED WITH ERRORS"} — ${run.totalRows} rows, ${human(run.totalBytes)} → ${run.dir}`,
  );
  if (!process.env.BACKUP_DIR) {
    console.log(
      "\nNote: BACKUP_DIR is unset, so files went to ./backups. On Render that disk is wiped\n" +
        "on every deploy — point BACKUP_DIR at a mounted persistent disk for durable backups.",
    );
  }
  await pool.end();
  process.exit(run.ok ? 0 : 1);
}

main().catch(async (e) => {
  console.error("Backup failed:", e);
  await pool.end().catch(() => {});
  process.exit(1);
});
