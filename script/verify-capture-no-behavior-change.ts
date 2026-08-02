/**
 * Regression check for the Phase 13–18 capture work.
 *
 * The capture columns are only safe if they changed nothing about selection. This replays
 * every historical alert that stored its own rank inputs through the *current* code and
 * asserts the recomputed filter-hit count and rank score/label still match what was
 * persisted at emit time. Any drift means a decision path moved.
 *
 * Also confirms the new columns and tables actually exist and accept writes.
 *
 *   npx tsx script/verify-capture-no-behavior-change.ts
 */
import { sql, isNotNull, and, eq } from "drizzle-orm";
import { db, pool } from "../server/db";
import { optionTrades, scannerCandidates, ivHistory } from "../shared/schema";
import { computeLiveSignalScore } from "../server/live-signal-rank";
import { alertFilterHitCount, buildAlertFilterSnapshot } from "../shared/scanner-filters";

let failures = 0;

function check(ok: boolean, label: string, detail = ""): void {
  if (ok) {
    console.log(`  PASS  ${label}`);
  } else {
    failures++;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

/**
 * Fallback replay for rows emitted before `rank_inputs_json` was written.
 *
 * Reconstructs the ranking inputs from the immutable emit snapshot columns. `scan_leg_premium`
 * is the premium ranking saw — `premium` holds the spread net debit on debit-spread rows, so
 * using it here would produce a false mismatch.
 */
async function verifyRankingFromSnapshotColumns(): Promise<void> {
  const rows = await db
    .select({
      id: optionTrades.id,
      rankScore: optionTrades.rankScore,
      rankLabel: optionTrades.rankLabel,
      filterHits: optionTrades.filterHits,
      scanGamma: optionTrades.scanGamma,
      scanVolume: optionTrades.scanVolume,
      scanOpenInterest: optionTrades.scanOpenInterest,
      scanLegPremium: optionTrades.scanLegPremium,
      stockPrice: optionTrades.stockPrice,
      openingHigh: optionTrades.openingHigh,
      openingLow: optionTrades.openingLow,
      optionType: optionTrades.optionType,
      timestamp: optionTrades.timestamp,
    })
    .from(optionTrades)
    .where(and(isNotNull(optionTrades.rankScore), isNotNull(optionTrades.scanLegPremium)));

  if (rows.length === 0) {
    console.log("  SKIP  no alert has both rank_score and an emit snapshot");
    return;
  }

  let scoreMismatch = 0;
  let labelMismatch = 0;
  let hitsMismatch = 0;

  for (const r of rows) {
    const inputs = {
      gamma: Number(r.scanGamma),
      volume: Number(r.scanVolume),
      openInterest: Number(r.scanOpenInterest),
      premium: Number(r.scanLegPremium),
      filterHits: r.filterHits,
      stockPrice: Number(r.stockPrice),
      openingHigh: Number(r.openingHigh),
      openingLow: Number(r.openingLow),
      optionType: String(r.optionType),
    };
    const ranked = computeLiveSignalScore(inputs, new Date(r.timestamp as any).getTime());
    if (ranked.score !== Number(r.rankScore)) {
      scoreMismatch++;
      if (scoreMismatch <= 5) {
        console.log(`        id=${r.id} stored_score=${r.rankScore} recomputed=${ranked.score}`);
      }
    }
    if (r.rankLabel != null && ranked.label !== r.rankLabel) labelMismatch++;

    const hits = alertFilterHitCount({
      orbBreakout: true,
      gamma: inputs.gamma,
      volume: inputs.volume,
      openInterest: inputs.openInterest,
      premium: inputs.premium,
    });
    if (r.filterHits != null && hits !== Number(r.filterHits)) hitsMismatch++;
  }

  console.log(`  replayed ${rows.length} alerts from emit snapshot columns`);
  check(scoreMismatch === 0, "rank_score identical", `${scoreMismatch} differ`);
  check(labelMismatch === 0, "rank_label identical", `${labelMismatch} differ`);
  check(hitsMismatch === 0, "filter_hits identical", `${hitsMismatch} differ`);
}

async function verifyRankingUnchanged(): Promise<void> {
  console.log("\nRanking + filter hits replayed against persisted emit values");
  const rows = await db
    .select({
      id: optionTrades.id,
      rankScore: optionTrades.rankScore,
      rankLabel: optionTrades.rankLabel,
      filterHits: optionTrades.filterHits,
      rankInputsJson: optionTrades.rankInputsJson,
    })
    .from(optionTrades)
    .where(and(isNotNull(optionTrades.rankInputsJson), isNotNull(optionTrades.rankScore)));

  if (rows.length === 0) {
    console.log("  no alert carries rank_inputs_json — replaying from the emit snapshot columns");
    await verifyRankingFromSnapshotColumns();
    return;
  }

  let scoreMismatch = 0;
  let labelMismatch = 0;
  let hitsMismatch = 0;
  let replayed = 0;

  for (const r of rows) {
    let inputs: any;
    try {
      inputs = JSON.parse(String(r.rankInputsJson));
    } catch {
      continue;
    }
    const atMs = Number(inputs.atMs);
    if (!Number.isFinite(atMs)) continue;
    replayed++;

    const ranked = computeLiveSignalScore(inputs, atMs);
    if (ranked.score !== Number(r.rankScore)) {
      scoreMismatch++;
      if (scoreMismatch <= 5) {
        console.log(`        id=${r.id} stored_score=${r.rankScore} recomputed=${ranked.score}`);
      }
    }
    if (r.rankLabel != null && ranked.label !== r.rankLabel) labelMismatch++;

    const hits = alertFilterHitCount({
      orbBreakout: true,
      gamma: Number(inputs.gamma),
      volume: Number(inputs.volume),
      openInterest: Number(inputs.openInterest),
      premium: Number(inputs.premium),
    });
    if (r.filterHits != null && hits !== Number(r.filterHits)) hitsMismatch++;
  }

  console.log(`  replayed ${replayed} alerts`);
  check(scoreMismatch === 0, "rank_score identical", `${scoreMismatch} differ`);
  check(labelMismatch === 0, "rank_label identical", `${labelMismatch} differ`);
  check(hitsMismatch === 0, "filter_hits identical", `${hitsMismatch} differ`);
}

function verifySnapshotPurity(): void {
  console.log("\nFilter snapshot is unaffected by the new capture inputs");
  const base = { orbBreakout: true, gamma: 0.031, volume: 1200, openInterest: 400, premium: 2.15 };
  const without = buildAlertFilterSnapshot(base);
  const withCtx = buildAlertFilterSnapshot({
    ...base,
    optionType: "CALL",
    stockPrice: 101.5,
    openingHigh: 100.0,
    openingLow: 99.0,
  });

  const decisionFields = [
    "scanLegPremium",
    "scanVolume",
    "scanOpenInterest",
    "scanGamma",
    "scanNotionalUsd",
    "filterOrb",
    "filterGamma",
    "filterVolOi",
    "filterNotional",
    "filterBlock",
    "filterHits",
  ] as const;

  const drift = decisionFields.filter((k) => (without as any)[k] !== (withCtx as any)[k]);
  check(drift.length === 0, "passing ORB context changes no filter output", drift.join(","));
  check(
    withCtx.margins?.orbExtensionActual != null && without.margins?.orbExtensionActual == null,
    "ORB-extension margin present only when context is supplied",
  );
  check(
    Math.abs((withCtx.margins?.gammaMargin ?? 0) - (0.031 - 0.02)) < 1e-9,
    "gamma margin is actual minus threshold",
  );
}

function verifyRankComponents(): void {
  console.log("\nRank components reconstruct the score they came from");
  const input = {
    gamma: 0.028,
    volume: 900,
    openInterest: 300,
    premium: 1.85,
    filterHits: 4,
    stockPrice: 210.4,
    openingHigh: 208.9,
    openingLow: 207.1,
    optionType: "CALL",
  };
  const atMs = Date.parse("2026-07-31T14:45:00Z");
  const { score, components: c } = computeLiveSignalScore(input, atMs);
  const rebuilt = Math.max(
    0,
    Math.min(
      100,
      Math.round(
        c.gammaScore * c.weights.gamma +
          c.filterScore * c.weights.filters +
          c.notionalScore * c.weights.notional +
          c.volOiScore * c.weights.volOi +
          c.orbScore * c.weights.orb +
          c.timeScore * c.weights.time,
      ),
    ),
  );
  check(rebuilt === score, "weighted components equal rank_score", `${rebuilt} vs ${score}`);
}

async function verifyColumnsExist(): Promise<void> {
  console.log("\nCapture columns present on option_trades");
  const expected = [
    "leg_delta", "leg_theta", "leg_vega", "leg_rho", "leg_bid", "leg_ask", "leg_mark",
    "leg_bid_size", "leg_ask_size", "leg_spread", "leg_spread_pct", "leg_intrinsic_value",
    "leg_extrinsic_value", "leg_theoretical_value", "leg_theoretical_volatility",
    "leg_in_the_money", "leg_occ_symbol", "leg_days_to_expiration",
    "vix_level", "vix_change_1d", "vix_change_5d",
    "rank_gamma_score", "rank_filter_score", "rank_notional_score", "rank_vol_oi_score",
    "rank_orb_score", "rank_time_score",
    "gamma_actual", "gamma_threshold", "gamma_margin", "vol_oi_actual", "notional_margin",
    "orb_extension_actual", "orb_extension_margin",
    "orb_width", "orb_width_pct", "orb_volume", "orb_touches_high", "orb_touches_low",
    "breakout_bar_open", "breakout_bar_volume", "minutes_after_orb",
    "confirmation_bars_outside_orb",
    "short_leg_delta", "short_leg_iv", "short_leg_open_interest",
    "spread_width", "spread_max_risk", "spread_max_profit",
    "scan_book_depth",
  ];
  const res: any = await db.execute(
    sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'option_trades'`,
  );
  const have = new Set((res.rows ?? res).map((r: any) => String(r.column_name)));
  const missing = expected.filter((c) => !have.has(c));
  check(missing.length === 0, `${expected.length} capture columns exist`, missing.join(","));
}

async function verifyNewTablesWritable(): Promise<void> {
  console.log("\nNew capture tables accept writes");
  const batchId = `__verify__${Date.now()}`;
  try {
    await db.insert(scannerCandidates).values({
      scanBatchId: batchId,
      scanAtMs: String(Date.now()),
      tradeDate: "1970-01-01",
      symbol: "__VERIFY__",
      optionType: "CALL",
      selected: false,
      rejectReason: "not_selected",
      premium: "1.2300",
      delta: "0.410000",
      theta: "-0.050000",
      vega: "0.090000",
      spread: "0.0400",
      vixLevel: "17.5000",
      filterHits: 4,
      rankScore: 61,
      rankLabel: "B",
    });
    const back = await db
      .select({ id: scannerCandidates.id, delta: scannerCandidates.delta })
      .from(scannerCandidates)
      .where(eq(scannerCandidates.scanBatchId, batchId));
    check(back.length === 1 && Number(back[0]!.delta) === 0.41, "scanner_candidates round-trips");
    await db.delete(scannerCandidates).where(eq(scannerCandidates.scanBatchId, batchId));
  } catch (e) {
    check(false, "scanner_candidates round-trips", String((e as Error).message));
  }

  try {
    await db.insert(ivHistory).values({
      symbol: "__VERIFY__",
      tradeDate: "1970-01-01",
      observedAtMs: String(Date.now()),
      impliedVolatility: "0.284000",
      source: "sample",
    });
    const back = await db
      .select({ iv: ivHistory.impliedVolatility })
      .from(ivHistory)
      .where(eq(ivHistory.symbol, "__VERIFY__"));
    check(back.length === 1 && Number(back[0]!.iv) === 0.284, "iv_history round-trips");
    await db.delete(ivHistory).where(eq(ivHistory.symbol, "__VERIFY__"));
  } catch (e) {
    check(false, "iv_history round-trips", String((e as Error).message));
  }
}

async function main(): Promise<void> {
  verifySnapshotPurity();
  verifyRankComponents();
  await verifyColumnsExist();
  await verifyNewTablesWritable();
  await verifyRankingUnchanged();

  console.log(
    failures === 0
      ? "\nALL CHECKS PASSED — capture is additive, selection unchanged"
      : `\n${failures} CHECK(S) FAILED`,
  );
  await pool.end();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.error("verification crashed:", e);
  await pool.end();
  process.exit(1);
});
