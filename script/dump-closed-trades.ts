import "dotenv/config";
import { eq, and, isNotNull } from "drizzle-orm";
import { db } from "../server/db";
import * as schema from "@shared/schema";
import { computeOrbExtensionPct } from "../shared/scanner-filters";

const rows = await db
  .select({ bp: schema.backtestPositions, ot: schema.optionTrades })
  .from(schema.backtestPositions)
  .innerJoin(schema.optionTrades, eq(schema.backtestPositions.alertId, schema.optionTrades.id))
  .where(and(eq(schema.backtestPositions.status, "CLOSED"), isNotNull(schema.backtestPositions.pnlPct)));

for (const { bp, ot } of rows) {
  const vol = Number(ot.volume ?? 0);
  const prem = parseFloat(String(ot.premium ?? "0"));
  const sp = parseFloat(String(ot.stockPrice ?? "0"));
  const oh = parseFloat(String(ot.openingHigh ?? "0"));
  const ol = parseFloat(String(ot.openingLow ?? "0"));
  const orb = computeOrbExtensionPct({
    optionType: String(ot.optionType ?? "CALL"),
    stockPrice: sp,
    openingHigh: oh,
    openingLow: ol,
  });
  const win = parseFloat(String(bp.pnlPct)) > 0;
  console.log(
    `${win ? "W" : "L"} ${ot.symbol} ${ot.optionType} pnl=${bp.pnlPct}% fh=${ot.filterHits} rank=${ot.rankScore} notional=${(vol * prem * 100).toFixed(0)} prem=${prem} orb=${orb.toFixed(3)}`,
  );
}
process.exit(0);
