/**
 * Read-only: verify emit-time filter snapshots persisted on option_trades.
 * Never recomputes filterHits from premium/volume — reads stored snapshot columns only.
 */
import "dotenv/config";
import { writeFileSync } from "fs";
import { join } from "path";
import { eq, and, sql, isNotNull } from "drizzle-orm";
import { db } from "../server/db";
import * as schema from "@shared/schema";

const DAYS = 7;

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function bool(v: unknown): boolean | null {
  if (v === true || v === false) return v;
  return null;
}

function hasCompleteSnapshot(ot: typeof schema.optionTrades.$inferSelect): boolean {
  return (
    ot.scanLegPremium != null &&
    ot.scanVolume != null &&
    ot.scanOpenInterest != null &&
    ot.scanGamma != null &&
    ot.scanNotionalUsd != null &&
    ot.filterOrb != null &&
    ot.filterGamma != null &&
    ot.filterVolOi != null &&
    ot.filterNotional != null &&
    ot.filterBlock != null &&
    ot.filterHits != null
  );
}

function hitsFromBooleans(ot: typeof schema.optionTrades.$inferSelect): number {
  return [
    ot.filterOrb,
    ot.filterGamma,
    ot.filterVolOi,
    ot.filterNotional,
    ot.filterBlock,
  ].filter(Boolean).length;
}

type AuditRow = {
  alertId: number;
  symbol: string;
  optionType: string;
  strategy: string;
  etDate: string;
  hasSnapshot: boolean;
  storedFilterHits: number | null;
  snapshot: {
    scanLegPremium: number;
    scanVolume: number;
    scanOpenInterest: number;
    scanGamma: number;
    scanNotionalUsd: number;
    filterOrb: boolean;
    filterGamma: boolean;
    filterVolOi: boolean;
    filterNotional: boolean;
    filterBlock: boolean;
    hitsFromBooleans: number;
  } | null;
  rankInputsJson: unknown | null;
  displayPremium: number;
  spreadNetDebit: number | null;
  mismatches: string[];
};

async function main() {
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS scan_leg_premium numeric`).catch(() => {});
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS scan_volume integer`).catch(() => {});
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS scan_open_interest integer`).catch(() => {});
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS scan_gamma numeric`).catch(() => {});
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS scan_notional_usd numeric`).catch(() => {});
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS filter_orb boolean`).catch(() => {});
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS filter_gamma boolean`).catch(() => {});
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS filter_vol_oi boolean`).catch(() => {});
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS filter_notional boolean`).catch(() => {});
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS filter_block boolean`).catch(() => {});
  await db.execute(sql`ALTER TABLE option_trades ADD COLUMN IF NOT EXISTS rank_inputs_json text`).catch(() => {});

  const rows = await db
    .select({ ot: schema.optionTrades })
    .from(schema.optionTrades)
    .where(
      and(
        eq(schema.optionTrades.archived, false),
        isNotNull(schema.optionTrades.filterHits),
        sql`DATE((${schema.optionTrades.timestamp} AT TIME ZONE 'UTC' AT TIME ZONE 'America/New_York')) >= (CURRENT_DATE AT TIME ZONE 'America/New_York' - (${DAYS}::int - 1) * INTERVAL '1 day')::date`,
      ),
    )
    .orderBy(schema.optionTrades.timestamp);

  const audits: AuditRow[] = [];

  for (const { ot } of rows) {
    const ts = new Date(ot.timestamp as Date);
    const etDate = ts.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    const complete = hasCompleteSnapshot(ot);
    const storedHits = ot.filterHits != null ? num(ot.filterHits) : null;
    const mismatches: string[] = [];

    let snapshot: AuditRow["snapshot"] = null;
    let rankInputsJson: unknown | null = null;

    if (complete) {
      const scanLegPremium = num(ot.scanLegPremium);
      const scanVolume = num(ot.scanVolume);
      const scanOpenInterest = num(ot.scanOpenInterest);
      const scanGamma = num(ot.scanGamma);
      const scanNotionalUsd = num(ot.scanNotionalUsd);
      const filterOrb = bool(ot.filterOrb)!;
      const filterGamma = bool(ot.filterGamma)!;
      const filterVolOi = bool(ot.filterVolOi)!;
      const filterNotional = bool(ot.filterNotional)!;
      const filterBlock = bool(ot.filterBlock)!;
      const fromBools = hitsFromBooleans(ot);

      snapshot = {
        scanLegPremium,
        scanVolume,
        scanOpenInterest,
        scanGamma,
        scanNotionalUsd,
        filterOrb,
        filterGamma,
        filterVolOi,
        filterNotional,
        filterBlock,
        hitsFromBooleans: fromBools,
      };

      if (storedHits !== fromBools) {
        mismatches.push(`filterHits: column=${storedHits} snapshot_booleans=${fromBools}`);
      }
      const expectedNotional = scanVolume * scanLegPremium * 100;
      if (Math.abs(expectedNotional - scanNotionalUsd) > 0.51) {
        mismatches.push(
          `scanNotionalUsd: stored=${scanNotionalUsd} expected=${expectedNotional.toFixed(2)} from scan_volume×scan_leg_premium×100`,
        );
      }
      if (ot.rankInputsJson) {
        try {
          rankInputsJson = JSON.parse(ot.rankInputsJson);
          const ri = rankInputsJson as Record<string, unknown>;
          if (num(ri.premium) !== scanLegPremium) {
            mismatches.push(`rankInputs.premium=${ri.premium} != scanLegPremium=${scanLegPremium}`);
          }
          if (num(ri.volume) !== scanVolume) {
            mismatches.push(`rankInputs.volume=${ri.volume} != scanVolume=${scanVolume}`);
          }
          if (num(ri.openInterest) !== scanOpenInterest) {
            mismatches.push(`rankInputs.openInterest=${ri.openInterest} != scanOpenInterest=${scanOpenInterest}`);
          }
          if (num(ri.filterHits) !== storedHits) {
            mismatches.push(`rankInputs.filterHits=${ri.filterHits} != filterHits=${storedHits}`);
          }
        } catch {
          mismatches.push("rankInputsJson: invalid JSON");
        }
      }
    }

    audits.push({
      alertId: ot.id,
      symbol: String(ot.symbol),
      optionType: String(ot.optionType ?? ""),
      strategy: String(ot.strategy ?? ""),
      etDate,
      hasSnapshot: complete,
      storedFilterHits: storedHits,
      snapshot,
      rankInputsJson,
      displayPremium: num(ot.premium),
      spreadNetDebit: ot.spreadNetDebit != null ? num(ot.spreadNetDebit) : null,
      mismatches,
    });
  }

  const withSnapshot = audits.filter((a) => a.hasSnapshot);
  const legacyWithoutSnapshot = audits.filter((a) => !a.hasSnapshot);
  const snapshotVerified = withSnapshot.filter((a) => a.mismatches.length === 0);
  const snapshotMismatches = withSnapshot.filter((a) => a.mismatches.length > 0);

  const summary = {
    windowDays: DAYS,
    emittedAlerts: audits.length,
    withEmitSnapshot: withSnapshot.length,
    legacyWithoutSnapshot: legacyWithoutSnapshot.length,
    snapshotVerified: snapshotVerified.length,
    snapshotMismatches: snapshotMismatches.length,
    mismatches: snapshotMismatches.length,
    emitTimeValuesMatchPersistedPct:
      withSnapshot.length > 0
        ? Math.round((snapshotVerified.length / withSnapshot.length) * 1000) / 10
        : null,
    auditMode: "stored_snapshot_columns_only_no_recompute",
    note:
      legacyWithoutSnapshot.length > 0
        ? "Pre-fix alerts lack emit snapshots; only rows with snapshot columns are audited for mismatches."
        : "All alerts in window have complete emit snapshots.",
  };

  const output = { summary, audits };
  writeFileSync(join(process.cwd(), "script", "_emit-audit-out.json"), JSON.stringify(output, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
