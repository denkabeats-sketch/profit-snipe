/**
 * Nightly export of the research tables to timestamped files on disk.
 *
 * `archived_rows` protects against an admin click deleting rows; this protects against losing
 * the database itself. Both layers are needed — the scanner is now collecting Greeks, VIX,
 * microstructure, rejected candidates, and IV history that cannot be reconstructed after the
 * fact from any external source.
 *
 * Format is gzipped JSONL, one row per line, whole row as JSON. That restores cleanly with
 * `jsonb_populate_record` regardless of how many columns the schema grows, and stays readable
 * with `gunzip -c | jq`. A pg_dump would be smaller but needs a matching pg_dump binary on the
 * host, which Render's Node image does not guarantee.
 *
 * NOTE ON HOSTING: Render's filesystem is ephemeral — anything written here is lost on the
 * next deploy or restart unless BACKUP_DIR points at a mounted persistent disk. Set BACKUP_DIR
 * to the mount path, or run `npm run backup:tables` locally to pull a copy onto your machine.
 */
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { getEtClockParts } from "@shared/nyse-calendar";

/** Tables whose contents cannot be re-derived from any external source if lost. */
export const BACKUP_TABLES = [
  "option_trades",
  "backtest_positions",
  "broker_paper_orders",
  "scanner_candidates",
  "iv_history",
  "trade_logs",
  "archived_rows",
  "research_runs",
] as const;

const ROWS_PER_PAGE = 2_000;

export type TableBackupResult = {
  table: string;
  rows: number;
  bytes: number;
  file: string;
  error?: string;
};

export type BackupRunResult = {
  startedAt: string;
  finishedAt: string;
  etDate: string;
  dir: string;
  tables: TableBackupResult[];
  totalRows: number;
  totalBytes: number;
  ok: boolean;
};

export function backupRootDir(): string {
  return process.env.BACKUP_DIR
    ? path.resolve(process.env.BACKUP_DIR)
    : path.resolve(process.cwd(), "backups");
}

async function tableExists(table: string): Promise<boolean> {
  const res: any = await db.execute(sql`SELECT to_regclass(${table}) IS NOT NULL AS ok`);
  return Boolean((res.rows ?? res)[0]?.ok);
}

/**
 * Pages through a table by ascending id and writes one JSON object per line.
 *
 * Keyset pagination rather than OFFSET so a large table does not get quadratically slower,
 * and rather than one big SELECT so memory stays flat. The cursor compares `id::text` because
 * these tables do not share a primary key type — `broker_paper_orders.id` is text while the
 * rest are serial. Text ordering is still a total order, which is all a cursor needs.
 */
async function dumpTable(table: string, outFile: string): Promise<TableBackupResult> {
  const tableRef = sql.raw(table);
  let cursor = "";
  let rows = 0;

  async function* lines(): AsyncGenerator<string> {
    for (;;) {
      const res: any = await db.execute(sql`
        SELECT t.id::text AS cursor_id, to_jsonb(t) AS row
        FROM ${tableRef} t
        WHERE t.id::text > ${cursor}
        ORDER BY t.id::text
        LIMIT ${ROWS_PER_PAGE}
      `);
      const page: any[] = res.rows ?? res;
      if (page.length === 0) return;
      for (const r of page) {
        cursor = String(r.cursor_id);
        rows += 1;
        yield `${JSON.stringify(r.row)}\n`;
      }
      if (page.length < ROWS_PER_PAGE) return;
    }
  }

  await pipeline(Readable.from(lines()), createGzip(), createWriteStream(outFile));
  const bytes = (await stat(outFile)).size;
  return { table, rows, bytes, file: path.basename(outFile) };
}

/** Runs a full backup into `<root>/<YYYY-MM-DD>/`. Safe to call more than once a day. */
export async function runDatabaseBackup(now: Date = new Date()): Promise<BackupRunResult> {
  const startedAt = new Date().toISOString();
  const et = getEtClockParts(now);
  const root = backupRootDir();
  const dir = path.join(root, et.ymd);
  await mkdir(dir, { recursive: true });

  const results: TableBackupResult[] = [];
  for (const table of BACKUP_TABLES) {
    const outFile = path.join(dir, `${table}.jsonl.gz`);
    try {
      if (!(await tableExists(table))) {
        results.push({ table, rows: 0, bytes: 0, file: "", error: "table does not exist" });
        continue;
      }
      results.push(await dumpTable(table, outFile));
    } catch (e) {
      results.push({
        table,
        rows: 0,
        bytes: 0,
        file: path.basename(outFile),
        error: String((e as Error)?.message ?? e),
      });
    }
  }

  const run: BackupRunResult = {
    startedAt,
    finishedAt: new Date().toISOString(),
    etDate: et.ymd,
    dir,
    tables: results,
    totalRows: results.reduce((s, r) => s + r.rows, 0),
    totalBytes: results.reduce((s, r) => s + r.bytes, 0),
    ok: results.every((r) => !r.error),
  };

  await writeFile(path.join(dir, "manifest.json"), `${JSON.stringify(run, null, 2)}\n`, "utf8");
  await pruneOldBackups(root);
  return run;
}

/** Keeps the most recent BACKUP_RETAIN_DAYS dated folders (default 45). 0 disables pruning. */
async function pruneOldBackups(root: string): Promise<void> {
  const retain = Number(process.env.BACKUP_RETAIN_DAYS ?? 45);
  if (!Number.isFinite(retain) || retain <= 0) return;
  try {
    const entries = await readdir(root, { withFileTypes: true });
    const dated = entries
      .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
      .map((e) => e.name)
      .sort();
    for (const name of dated.slice(0, Math.max(0, dated.length - retain))) {
      await rm(path.join(root, name), { recursive: true, force: true });
    }
  } catch {
    // Pruning is housekeeping; never let it fail a backup.
  }
}

// ── Scheduler ──────────────────────────────────────────────────────────────

let backupTimer: NodeJS.Timeout | null = null;
let lastBackupRun: BackupRunResult | null = null;
let lastBackupError: string | null = null;
/** Guards against two overlapping runs and against firing twice inside the same ET day. */
let backupInFlight = false;
let lastBackupEtDate = "";

export function getLastBackupStatus(): {
  lastRun: BackupRunResult | null;
  lastError: string | null;
  scheduledEtHour: number;
  dir: string;
  ephemeralWarning: boolean;
} {
  return {
    lastRun: lastBackupRun,
    lastError: lastBackupError,
    scheduledEtHour: scheduledEtHour(),
    dir: backupRootDir(),
    ephemeralWarning: !process.env.BACKUP_DIR && process.env.NODE_ENV === "production",
  };
}

function scheduledEtHour(): number {
  const h = Number(process.env.BACKUP_ET_HOUR ?? 20);
  return Number.isFinite(h) && h >= 0 && h <= 23 ? h : 20;
}

export async function runBackupNow(): Promise<BackupRunResult> {
  if (backupInFlight) throw new Error("A backup is already running");
  backupInFlight = true;
  try {
    const run = await runDatabaseBackup();
    lastBackupRun = run;
    lastBackupError = run.ok
      ? null
      : run.tables
          .filter((t) => t.error)
          .map((t) => `${t.table}: ${t.error}`)
          .join("; ");
    lastBackupEtDate = run.etDate;
    console.log(
      `DB_BACKUP ${run.etDate} rows=${run.totalRows} bytes=${run.totalBytes} ok=${run.ok} dir=${run.dir}`,
    );
    return run;
  } catch (e) {
    lastBackupError = String((e as Error)?.message ?? e);
    console.error("DB_BACKUP failed:", lastBackupError);
    throw e;
  } finally {
    backupInFlight = false;
  }
}

/**
 * Checks every 5 minutes whether the ET backup hour has arrived and today has no backup yet.
 *
 * Polling instead of a single long timeout so a restart, a clock change, or a DST shift cannot
 * skip a night — the only way to miss a day is for the process to be down for the whole hour.
 */
export function startNightlyBackupScheduler(): void {
  if (process.env.DISABLE_NIGHTLY_BACKUP === "true") {
    console.log("Nightly DB backup disabled (DISABLE_NIGHTLY_BACKUP=true)");
    return;
  }
  if (backupTimer) return;

  // Render restarts often. Treat an existing manifest for today as "already done" so a
  // restart after the backup hour does not re-dump every table on every boot.
  void (async () => {
    const et = getEtClockParts(new Date());
    try {
      await stat(path.join(backupRootDir(), et.ymd, "manifest.json"));
      lastBackupEtDate = et.ymd;
    } catch {
      // No backup yet today; the first tick past the scheduled hour will make one.
    }
  })();

  const tick = () => {
    const et = getEtClockParts(new Date());
    if (et.ymd === lastBackupEtDate) return;
    if (et.hour < scheduledEtHour()) return;
    void runBackupNow().catch(() => {
      // Already logged; retry on the next tick.
    });
  };

  backupTimer = setInterval(tick, 5 * 60 * 1000);
  backupTimer.unref?.();
  console.log(
    `Nightly DB backup scheduled for ${scheduledEtHour()}:00 ET → ${backupRootDir()}`,
  );
}
