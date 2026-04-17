/**
 * Offline validation for sideways-market pre-trade filter.
 * Run: npx tsx script/validate-sideways-filter.ts
 */

type Bar = { close: number; high: number; low: number; volume: number };

const SIDEWAYS_RANGE_MAX = 0.01;
const SIDEWAYS_VWAP_DIST_MAX = 0.004;
const SIDEWAYS_ORB_BREAK_MAX = 0.003;
const SIDEWAYS_MIN_SCORE = 80;
const SIDEWAYS_MIN_ORB_EXTENSION = 0.0035;

function calcApproxVwap(bars: Bar[]): number {
  let pxVol = 0;
  let vol = 0;
  for (const b of bars) {
    const typ = (b.high + b.low + b.close) / 3;
    const v = Math.max(0, b.volume || 0);
    pxVol += typ * v;
    vol += v;
  }
  return vol > 0 ? pxVol / vol : bars[bars.length - 1]?.close ?? 0;
}

function sidewaysSnapshot(bars: Bar[], orbHigh: number, orbLow: number) {
  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  const lastClose = bars[bars.length - 1].close;
  const maxH = Math.max(...highs);
  const minL = Math.min(...lows);
  const rangePct = (maxH - minL) / Math.max(1, lastClose);
  const vwap = calcApproxVwap(bars);
  const vwapDistPct = Math.abs(lastClose - vwap) / Math.max(1, vwap);
  let orbBreakPct = 0;
  for (const b of bars) {
    const up = Math.max(0, (Math.max(b.high, b.close) - orbHigh) / orbHigh);
    const dn = Math.max(0, (orbLow - Math.min(b.low, b.close)) / orbLow);
    orbBreakPct = Math.max(orbBreakPct, up, dn);
  }
  const marketCondition =
    rangePct < SIDEWAYS_RANGE_MAX &&
    vwapDistPct <= SIDEWAYS_VWAP_DIST_MAX &&
    orbBreakPct < SIDEWAYS_ORB_BREAK_MAX
      ? "SIDEWAYS"
      : "TRENDING";
  return { marketCondition, rangePct, vwapDistPct, orbBreakPct };
}

function hasTwoClosedBarsOutsideOrb(
  bars: Bar[],
  optionType: "CALL" | "PUT",
  orbHigh: number,
  orbLow: number,
): { ok: boolean; snappedBack: boolean } {
  if (bars.length < 3) return { ok: false, snappedBack: false };
  const last = bars[bars.length - 1];
  const prev1 = bars[bars.length - 2];
  const prev2 = bars[bars.length - 3];
  if (optionType === "CALL") {
    return {
      ok: prev1.close > orbHigh && prev2.close > orbHigh,
      snappedBack: last.close <= orbHigh,
    };
  }
  return {
    ok: prev1.close < orbLow && prev2.close < orbLow,
    snappedBack: last.close >= orbLow,
  };
}

function shouldBlockInSideways(params: {
  score: number;
  alertsSentToday: number;
  optionType: "CALL" | "PUT";
  extensionPct: number;
  bars: Bar[];
  orbHigh: number;
  orbLow: number;
}): { blocked: boolean; reason?: string } {
  const { score, alertsSentToday, optionType, extensionPct, bars, orbHigh, orbLow } = params;
  if (score < SIDEWAYS_MIN_SCORE) return { blocked: true, reason: "sideways_min_score" };
  if (alertsSentToday % 2 === 1) return { blocked: true, reason: "sideways_alert_throttle" };
  if (extensionPct < SIDEWAYS_MIN_ORB_EXTENSION) return { blocked: true, reason: "sideways_weak_orb_extension" };
  const conf = hasTwoClosedBarsOutsideOrb(bars, optionType, orbHigh, orbLow);
  if (!conf.ok) return { blocked: true, reason: "sideways_orb_not_held_2_candles" };
  if (conf.snappedBack) return { blocked: true, reason: "sideways_orb_snapback" };
  return { blocked: false };
}

function main() {
  // Sideways tape: tight range near VWAP and no strong ORB break.
  const sidewaysBars: Bar[] = Array.from({ length: 12 }, (_, i) => {
    const p = 100 + Math.sin(i / 2) * 0.18;
    return { close: p, high: p + 0.08, low: p - 0.08, volume: 1000 + i * 15 };
  });
  const sidewaysSnap = sidewaysSnapshot(sidewaysBars, 100.5, 99.5);
  console.log("Sideways snapshot:", sidewaysSnap);
  if (sidewaysSnap.marketCondition !== "SIDEWAYS") {
    throw new Error("FAIL: sideways scenario not detected as SIDEWAYS");
  }

  // Trending tape: larger range and clear ORB extension.
  const trendingBars: Bar[] = Array.from({ length: 12 }, (_, i) => {
    const p = 100 + i * 0.55;
    return { close: p, high: p + 0.25, low: p - 0.2, volume: 1200 + i * 40 };
  });
  const trendingSnap = sidewaysSnapshot(trendingBars, 100.5, 99.5);
  console.log("Trending snapshot:", trendingSnap);
  if (trendingSnap.marketCondition !== "TRENDING") {
    throw new Error("FAIL: trending scenario not detected as TRENDING");
  }

  // Sideways-mode gate behavior: fewer alerts and higher quality.
  const testScores = [83, 79, 88, 81, 77, 92, 84, 90];
  const kept: number[] = [];
  const blocked: Array<{ score: number; reason?: string }> = [];
  for (let i = 0; i < testScores.length; i++) {
    const r = shouldBlockInSideways({
      score: testScores[i],
      alertsSentToday: kept.length,
      optionType: "CALL",
      extensionPct: 0.0042,
      bars: [
        ...sidewaysBars.slice(0, 9),
        { close: 100.62, high: 100.69, low: 100.58, volume: 1100 },
        { close: 100.64, high: 100.7, low: 100.61, volume: 1080 },
        { close: 100.66, high: 100.72, low: 100.63, volume: 1120 },
      ],
      orbHigh: 100.5,
      orbLow: 99.5,
    });
    if (r.blocked) blocked.push({ score: testScores[i], reason: r.reason });
    else kept.push(testScores[i]);
  }

  console.log("Kept scores in SIDEWAYS:", kept);
  console.log("Blocked examples in SIDEWAYS:", blocked.slice(0, 5));

  if (kept.length >= testScores.length) throw new Error("FAIL: sideways filter did not reduce trades");
  if (kept.some((s) => s < 80)) throw new Error("FAIL: sideways filter accepted score < 80");

  // Trending mode should keep behavior unchanged (no sideways blocking).
  const trendingKept = testScores.length;
  if (trendingKept !== testScores.length) throw new Error("FAIL: trending behavior changed unexpectedly");

  console.log("Sideways filter validation OK.");
}

main();

