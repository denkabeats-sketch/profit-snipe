/**
 * Makes admin destructive actions reversible.
 *
 * On 2026-08-01 a single admin click permanently deleted every row in `option_trades`,
 * `backtest_positions`, and `broker_paper_orders` — including the 62 alerts and 60 closed
 * positions that a full forensic analysis had been built on. There was no recovery path.
 *
 * Every destructive admin action now copies its rows into `archived_rows` first, in the same
 * transaction as the delete. The live tables and every query against them behave exactly as
 * before — this deliberately does not add `archived` flags to the source tables, which would
 * require filtering ~28 read sites including the position monitor and the daily capital
 * gates, and any missed site would silently change trading behavior.
 */
import { sql, eq, and, isNull, desc } from "drizzle-orm";
import { db } from "./db";
import { archivedRows } from "@shared/schema";

/** Tables an admin action is allowed to clear. Whitelisted so `reason` can never inject SQL. */
export type ArchivableTable =
  | "option_trades"
  | "backtest_positions"
  | "broker_paper_orders"
  | "scanner_candidates"
  | "iv_history"
  | "trade_logs";

const ARCHIVABLE_TABLES: readonly ArchivableTable[] = [
  "option_trades",
  "backtest_positions",
  "broker_paper_orders",
  "scanner_candidates",
  "iv_history",
  "trade_logs",
];

export function isArchivableTable(t: string): t is ArchivableTable {
  return (ARCHIVABLE_TABLES as readonly string[]).includes(t);
}

/** node-postgres reports write counts in `rowCount`; fall back to returned rows. */
function affectedRows(res: any): number {
  const n = Number(res?.rowCount);
  if (Number.isFinite(n) && n >= 0) return n;
  return (res?.rows ?? res)?.length ?? 0;
}

export function newArchiveBatchId(action: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${action}_${stamp}`;
}

export type ArchiveDeleteResult = {
  table: ArchivableTable;
  archived: number;
  deleted: number;
};

/**
 * Snapshots matching rows into `archived_rows`, then deletes them — atomically.
 *
 * `where` is raw SQL scoped to the source table and must be built from parameterized
 * fragments by the caller. Passing no `where` clears the whole table.
 */
export async function archiveAndDeleteRows(opts: {
  table: ArchivableTable;
  batchId: string;
  reason: string;
  where?: ReturnType<typeof sql>;
}): Promise<ArchiveDeleteResult> {
  const { table, batchId, reason } = opts;
  if (!isArchivableTable(table)) {
    throw new Error(`refusing to archive unknown table: ${table}`);
  }
  const tableRef = sql.raw(table);
  const whereClause = opts.where ? sql` WHERE ${opts.where}` : sql``;

  return await db.transaction(async (tx) => {
    const archivedRes: any = await tx.execute(sql`
      INSERT INTO archived_rows (source_table, source_id, batch_id, reason, payload)
      SELECT ${table}, t.id::text, ${batchId}, ${reason}, to_jsonb(t)
      FROM ${tableRef} t${whereClause}
    `);
    const archived = affectedRows(archivedRes);

    const deletedRes: any = await tx.execute(sql`DELETE FROM ${tableRef} t${whereClause}`);
    const deleted = affectedRows(deletedRes);

    // A mismatch means the snapshot and the delete disagreed on scope; roll back rather than
    // let rows disappear unrecorded.
    if (archived !== deleted) {
      throw new Error(
        `archive/delete count mismatch on ${table}: archived=${archived} deleted=${deleted}`,
      );
    }
    return { table, archived, deleted };
  });
}

export type ArchiveBatchSummary = {
  batchId: string;
  reason: string;
  archivedAt: Date;
  tables: Record<string, number>;
  total: number;
  restored: boolean;
};

/** Recent destructive actions, newest first — the list you restore from. */
export async function listArchiveBatches(limit = 25): Promise<ArchiveBatchSummary[]> {
  const rows = await db
    .select({
      batchId: archivedRows.batchId,
      reason: archivedRows.reason,
      sourceTable: archivedRows.sourceTable,
      archivedAt: archivedRows.archivedAt,
      restoredAt: archivedRows.restoredAt,
      n: sql<number>`count(*)::int`,
    })
    .from(archivedRows)
    .groupBy(
      archivedRows.batchId,
      archivedRows.reason,
      archivedRows.sourceTable,
      archivedRows.archivedAt,
      archivedRows.restoredAt,
    )
    .orderBy(desc(archivedRows.archivedAt));

  const byBatch = new Map<string, ArchiveBatchSummary>();
  for (const r of rows) {
    let entry = byBatch.get(r.batchId);
    if (!entry) {
      entry = {
        batchId: r.batchId,
        reason: r.reason,
        archivedAt: r.archivedAt as Date,
        tables: {},
        total: 0,
        restored: r.restoredAt != null,
      };
      byBatch.set(r.batchId, entry);
    }
    entry.tables[r.sourceTable] = (entry.tables[r.sourceTable] ?? 0) + Number(r.n);
    entry.total += Number(r.n);
    if (r.restoredAt == null) entry.restored = false;
  }
  return [...byBatch.values()].slice(0, limit);
}

export type RestoreResult = { table: string; restored: number; skippedExisting: number };

/**
 * Re-inserts an archived batch back into its source tables.
 *
 * Restores in FK-safe order (alerts before the positions and orders that reference them) and
 * skips ids that already exist, so a restore can be re-run without creating duplicates.
 * Sequences are bumped afterwards or the next insert would collide with a restored id.
 */
export async function restoreArchiveBatch(batchId: string): Promise<RestoreResult[]> {
  const RESTORE_ORDER: ArchivableTable[] = [
    "option_trades",
    "backtest_positions",
    "broker_paper_orders",
    "scanner_candidates",
    "iv_history",
    "trade_logs",
  ];

  const present = await db
    .select({ sourceTable: archivedRows.sourceTable })
    .from(archivedRows)
    .where(and(eq(archivedRows.batchId, batchId), isNull(archivedRows.restoredAt)))
    .groupBy(archivedRows.sourceTable);
  const tables = new Set(present.map((p) => String(p.sourceTable)));
  if (tables.size === 0) return [];

  const out: RestoreResult[] = [];
  for (const table of RESTORE_ORDER) {
    if (!tables.has(table)) continue;
    const tableRef = sql.raw(table);

    const before: any = await db.execute(sql`SELECT count(*)::int AS n FROM ${tableRef}`);
    const beforeN = Number((before.rows ?? before)[0]?.n ?? 0);

    await db.execute(sql`
      INSERT INTO ${tableRef}
      SELECT (jsonb_populate_record(null::${tableRef}, a.payload)).*
      FROM archived_rows a
      WHERE a.batch_id = ${batchId}
        AND a.source_table = ${table}
        AND a.restored_at IS NULL
      ON CONFLICT DO NOTHING
    `);

    const after: any = await db.execute(sql`SELECT count(*)::int AS n FROM ${tableRef}`);
    const afterN = Number((after.rows ?? after)[0]?.n ?? 0);

    const archivedCount: any = await db.execute(sql`
      SELECT count(*)::int AS n FROM archived_rows
      WHERE batch_id = ${batchId} AND source_table = ${table} AND restored_at IS NULL
    `);
    const total = Number((archivedCount.rows ?? archivedCount)[0]?.n ?? 0);
    const restored = afterN - beforeN;

    // Restored rows keep their original ids, so a serial sequence must catch up or the next
    // insert collides. Tables with a text primary key (broker_paper_orders) have no sequence.
    const seqRes: any = await db.execute(
      sql`SELECT pg_get_serial_sequence(${table}, 'id') AS seq`,
    );
    const seq = (seqRes.rows ?? seqRes)[0]?.seq as string | null;
    if (seq) {
      await db.execute(
        sql`SELECT setval(${seq}, GREATEST(coalesce((SELECT max(id) FROM ${tableRef}), 1), 1))`,
      );
    }

    await db
      .update(archivedRows)
      .set({ restoredAt: new Date() })
      .where(
        and(
          eq(archivedRows.batchId, batchId),
          eq(archivedRows.sourceTable, table),
          isNull(archivedRows.restoredAt),
        ),
      );

    out.push({ table, restored, skippedExisting: total - restored });
  }
  return out;
}
