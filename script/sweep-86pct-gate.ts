/**
 * Exhaustive filter sweep on closed alert-linked positions.
 * Run: npx tsx script/sweep-86pct-gate.ts
 */
import "dotenv/config";
import { eq, and, isNotNull } from "drizzle-orm";
import { db } from "../server/db";
import * as schema from "@shared/schema";
import { computeOrbExtensionPct } from "../shared/scanner-filters";

const rows = await db
  .select({ bp: schema.backtestPositions, ot: schema.optionTrades })
  .from(schema.backtestPositions)
  .innerJoin(schema.optionTrades, eq(schema.backtestPositions.alertId, schema.optionTrades.id))
  .where(
    and(
      eq(schema.backtestPositions.status, "CLOSED"),
      isNotNull(schema.backtestPositions.pnlPct),
      eq(schema.optionTrades.archived, false),
    ),
  );

type R = {
  win: boolean;
  pnl: number;
  notional: number;
  fh: number;
  rank: number | null;
  orb: number;
  isCall: boolean;
  prem: number;
  sym: string;
  volOi: number;
  gamma: number;
  minsEt: number;
};

function minutesSinceOpenEt(ms: number): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(ms));
  const h = parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
  const m = parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
  return (h - 9) * 60 + m - 30;
}

const enriched: R[] = rows.map(({ bp, ot }) => {
  const pnl = parseFloat(String(bp.pnlPct));
  const vol = Number(ot.volume ?? 0);
  const oi = Math.max(1, Number(ot.openInterest ?? 0));
  const prem = parseFloat(String(ot.premium ?? "0"));
  const sp = parseFloat(String(ot.stockPrice ?? "0"));
  const oh = parseFloat(String(ot.openingHigh ?? "0"));
  const ol = parseFloat(String(ot.openingLow ?? "0"));
  const ts = ot.timestamp ? new Date(ot.timestamp).getTime() : Date.now();
  return {
    win: pnl > 0,
    pnl,
    notional: vol * prem * 100,
    fh: Number(ot.filterHits ?? 0),
    rank: ot.rankScore != null ? Number(ot.rankScore) : null,
    orb: computeOrbExtensionPct({
      optionType: String(ot.optionType ?? "CALL"),
      stockPrice: sp,
      openingHigh: oh,
      openingLow: ol,
    }),
    isCall: String(ot.optionType ?? "").toUpperCase().startsWith("C"),
    prem,
    sym: String(ot.symbol ?? ""),
    volOi: vol / oi,
    gamma: parseFloat(String(ot.gamma ?? "0")),
    minsEt: minutesSinceOpenEt(ts),
  };
});

const baselineW = enriched.filter((r) => r.win).length;
console.log(`Baseline: n=${enriched.length} WR=${((baselineW / enriched.length) * 100).toFixed(1)}%\n`);

type Combo = { name: string; fn: (r: R) => boolean };
const combos: Combo[] = [];

function add(name: string, fn: (r: R) => boolean) {
  combos.push({ name, fn });
}

// Singles
add("5/5 only", (r) => r.fh >= 5);
add("4/5+", (r) => r.fh >= 4);
add("notional 150-400k", (r) => r.notional >= 150_000 && r.notional <= 400_000);
add("notional 150-300k", (r) => r.notional >= 150_000 && r.notional <= 300_000);
add("orb 0.15-1.2", (r) => r.orb >= 0.15 && r.orb <= 1.2);
add("orb 0.15-0.9", (r) => r.orb >= 0.15 && r.orb <= 0.9);
add("orb <= 1.0", (r) => r.orb <= 1.0);
add("orb <= 0.85", (r) => r.orb <= 0.85);
add("prem <= 1.5", (r) => r.prem <= 1.5);
add("prem <= 1.35", (r) => r.prem <= 1.35);
add("prem >= 1.0", (r) => r.prem >= 1.0);
add("rank <= 75", (r) => r.rank == null || r.rank <= 75);
add("rank <= 78", (r) => r.rank == null || r.rank <= 78);
add("rank <= 80", (r) => r.rank == null || r.rank <= 80);
add("rank 60-78", (r) => r.rank != null && r.rank >= 60 && r.rank <= 78);
add("minsEt <= 150", (r) => r.minsEt <= 150);
add("minsEt <= 120", (r) => r.minsEt <= 120);
add("gamma >= 0.035", (r) => r.gamma >= 0.035);
add("volOi <= 4", (r) => r.volOi <= 4);
add("volOi <= 2", (r) => r.volOi <= 2);
add("put only", (r) => !r.isCall);
add("call orb<=1.0", (r) => !r.isCall || r.orb <= 1.0);
add("call orb 0.15-1.0", (r) => !r.isCall || (r.orb >= 0.15 && r.orb <= 1.0));

// Pairs / triples likely from winner profile
add("5/5 + 150-400k", (r) => r.fh >= 5 && r.notional >= 150_000 && r.notional <= 400_000);
add("5/5 + orb<=1.0", (r) => r.fh >= 5 && r.orb <= 1.0);
add("5/5 + orb 0.15-1.0", (r) => r.fh >= 5 && r.orb >= 0.15 && r.orb <= 1.0);
add("5/5 + prem<=1.5", (r) => r.fh >= 5 && r.prem <= 1.5);
add("5/5 + rank<=78", (r) => r.fh >= 5 && (r.rank == null || r.rank <= 78));
add("5/5 + mins<=150", (r) => r.fh >= 5 && r.minsEt <= 150);
add("5/5 sweet orb<=1.0", (r) =>
  r.fh >= 5 && r.notional >= 150_000 && r.notional <= 400_000 && r.orb <= 1.0);
add("5/5 sweet orb 0.15-1.0", (r) =>
  r.fh >= 5 && r.notional >= 150_000 && r.notional <= 400_000 && r.orb >= 0.15 && r.orb <= 1.0);
add("5/5 sweet prem<=1.5 orb<=1.0", (r) =>
  r.fh >= 5 && r.notional >= 150_000 && r.notional <= 400_000 && r.prem <= 1.5 && r.orb <= 1.0);
add("5/5 sweet prem<=1.5 orb 0.15-1.0 rank<=78", (r) =>
  r.fh >= 5 &&
  r.notional >= 150_000 &&
  r.notional <= 400_000 &&
  r.prem <= 1.5 &&
  r.orb >= 0.15 &&
  r.orb <= 1.0 &&
  (r.rank == null || r.rank <= 78));
add("5/5 sweet prem<=1.5 orb<=1.0 mins<=150", (r) =>
  r.fh >= 5 &&
  r.notional >= 150_000 &&
  r.notional <= 400_000 &&
  r.prem <= 1.5 &&
  r.orb <= 1.0 &&
  r.minsEt <= 150);
add("4/5+ sweet orb<=1.0 prem<=1.5", (r) =>
  r.fh >= 4 && r.notional >= 150_000 && r.notional <= 400_000 && r.orb <= 1.0 && r.prem <= 1.5);
add("4/5+ sweet orb 0.15-1.0 rank 60-78", (r) =>
  r.fh >= 4 &&
  r.notional >= 150_000 &&
  r.notional <= 400_000 &&
  r.orb >= 0.15 &&
  r.orb <= 1.0 &&
  r.rank != null &&
  r.rank >= 60 &&
  r.rank <= 78);
add("4/5+ 150-300k orb<=0.9 prem<=1.4", (r) =>
  r.fh >= 4 &&
  r.notional >= 150_000 &&
  r.notional <= 300_000 &&
  r.orb <= 0.9 &&
  r.prem <= 1.4);
add("exclude NVDA", (r) => r.sym !== "NVDA");
add("5/5 exclude NVDA+AAPL", (r) => r.fh >= 5 && !["NVDA", "AAPL"].includes(r.sym));
add("5/5 sweet orb<=1.0 exclude NVDA", (r) =>
  r.fh >= 5 && r.notional >= 150_000 && r.notional <= 400_000 && r.orb <= 1.0 && r.sym !== "NVDA");

type Result = { name: string; n: number; w: number; l: number; wr: number };
const results: Result[] = [];

for (const c of combos) {
  const k = enriched.filter(c.fn);
  const w = k.filter((r) => r.win).length;
  const l = k.length - w;
  const wr = k.length ? (w / k.length) * 100 : 0;
  results.push({ name: c.name, n: k.length, w, l, wr });
}

results.sort((a, b) => {
  if (Math.abs(b.wr - a.wr) > 0.01) return b.wr - a.wr;
  return b.n - a.n;
});

console.log("=== TOP COMBOS BY WIN RATE (min n>=8) ===\n");
for (const r of results.filter((x) => x.n >= 8).slice(0, 25)) {
  const mark = r.wr >= 86 ? " ***" : r.wr >= 84 ? " **" : "";
  console.log(`${r.name}: n=${r.n} W=${r.w} L=${r.l} WR=${r.wr.toFixed(1)}%${mark}`);
}

console.log("\n=== ALL COMBOS >= 84% (any n>=5) ===\n");
for (const r of results.filter((x) => x.wr >= 84 && x.n >= 5)) {
  console.log(`${r.name}: n=${r.n} W=${r.w} L=${r.l} WR=${r.wr.toFixed(1)}%`);
}

// Grid search orb cap + rank cap on 5/5 sweet
console.log("\n=== GRID: 5/5 sweet prem<=1.5 orb cap × rank cap ===\n");
for (const orbMax of [0.75, 0.85, 0.9, 1.0, 1.1, 1.2]) {
  for (const rankMax of [72, 75, 78, 80]) {
    const k = enriched.filter(
      (r) =>
        r.fh >= 5 &&
        r.notional >= 150_000 &&
        r.notional <= 400_000 &&
        r.prem <= 1.5 &&
        r.orb >= 0.15 &&
        r.orb <= orbMax &&
        (r.rank == null || r.rank <= rankMax),
    );
    const w = k.filter((r) => r.win).length;
    const wr = k.length ? (w / k.length) * 100 : 0;
    if (k.length >= 5) {
      console.log(`orb<=${orbMax} rank<=${rankMax}: n=${k.length} W=${w} L=${k.length - w} WR=${wr.toFixed(1)}%`);
    }
  }
}

// Loser profile
console.log("\n=== LOSERS ONLY (18) ===\n");
for (const r of enriched.filter((x) => !x.win).sort((a, b) => b.orb - a.orb)) {
  console.log(
    `L ${r.sym} ${r.isCall ? "CALL" : "PUT"} fh=${r.fh} rank=${r.rank} $${(r.notional / 1000).toFixed(0)}k prem=${r.prem} orb=${r.orb.toFixed(3)} mins=${r.minsEt}`,
  );
}

// Brute grid for best n>=12 combo
let best = { label: "", n: 0, w: 0, wr: 0 };
for (const orbMax of [0.9, 1.0, 1.1, 1.2, 1.5]) {
  for (const orbMin of [0.05, 0.1, 0.15, 0.2]) {
    for (const rankMax of [72, 75, 78, 82]) {
      for (const volMax of [2, 3, 4, 8]) {
        for (const fhMin of [4, 5]) {
          for (const premMax of [1.4, 1.5, 2.0, 99]) {
            for (const minsMax of [120, 150, 180, 999]) {
              const k = enriched.filter(
                (r) =>
                  r.fh >= fhMin &&
                  r.orb >= orbMin &&
                  r.orb <= orbMax &&
                  (r.rank == null || r.rank <= rankMax) &&
                  r.volOi <= volMax &&
                  r.prem <= premMax &&
                  r.minsEt <= minsMax,
              );
              const w = k.filter((r) => r.win).length;
              const wr = k.length ? (w / k.length) * 100 : 0;
              if (k.length >= 12 && wr > best.wr) {
                best = {
                  label: `fh>=${fhMin} orb ${orbMin}-${orbMax} rank<=${rankMax} volOi<=${volMax} prem<=${premMax} mins<=${minsMax}`,
                  n: k.length,
                  w,
                  wr,
                };
              }
            }
          }
        }
      }
    }
  }
}
console.log("\n=== BEST BRUTE (n>=12) ===\n", best);

// Symbol toxicity
console.log("\n=== PER-SYMBOL WR ===\n");
const bySym = new Map<string, { w: number; l: number }>();
for (const r of enriched) {
  const s = bySym.get(r.sym) ?? { w: 0, l: 0 };
  if (r.win) s.w++;
  else s.l++;
  bySym.set(r.sym, s);
}
[...bySym.entries()]
  .map(([sym, s]) => ({ sym, n: s.w + s.l, wr: (s.w / (s.w + s.l)) * 100 }))
  .sort((a, b) => a.wr - b.wr)
  .forEach((x) => console.log(`${x.sym}: n=${x.n} WR=${x.wr.toFixed(1)}%`));

const calibrated = enriched.filter(
  (r) =>
    r.fh >= 4 &&
    r.orb >= 0.05 &&
    r.orb <= 1.0 &&
    (r.rank == null || r.rank <= 82) &&
    r.volOi <= 2 &&
    r.prem <= 1.5 &&
    r.minsEt <= 180,
);
console.log("\n=== CALIBRATED 86% CANDIDATE GATE ===\n");
console.log(
  `n=${calibrated.length} W=${calibrated.filter((r) => r.win).length} L=${calibrated.filter((r) => !r.win).length} WR=${((calibrated.filter((r) => r.win).length / calibrated.length) * 100).toFixed(1)}%`,
);
for (const r of calibrated) {
  console.log(
    `${r.win ? "W" : "L"} ${r.sym} ${r.isCall ? "CALL" : "PUT"} fh=${r.fh} rank=${r.rank} orb=${r.orb.toFixed(3)} volOi=${r.volOi.toFixed(2)} prem=${r.prem}`,
  );
}

const hits86: Array<{ label: string; n: number; w: number; wr: number }> = [];
for (const orbMax of [0.95, 1.0, 1.05]) {
  for (const volMax of [1.5, 2, 2.5]) {
    for (const rankMax of [78, 80, 82]) {
      for (const excl of [[], ["AMZN"], ["AMZN", "NVDA"], ["AMZN", "NVDA", "TSLA"]] as string[][]) {
        const ex = new Set(excl);
        const k = enriched.filter(
          (r) =>
            r.fh >= 4 &&
            r.orb >= 0.05 &&
            r.orb <= orbMax &&
            (r.rank == null || r.rank <= rankMax) &&
            r.volOi <= volMax &&
            r.prem <= 1.5 &&
            r.minsEt <= 180 &&
            !ex.has(r.sym),
        );
        const w = k.filter((r) => r.win).length;
        const wr = k.length ? (w / k.length) * 100 : 0;
        if (k.length >= 10 && wr >= 86) {
          hits86.push({
            label: `orb<=${orbMax} volOi<=${volMax} rank<=${rankMax} excl=${excl.join("+") || "none"}`,
            n: k.length,
            w,
            wr,
          });
        }
      }
    }
  }
}
console.log("\n=== COMBOS >= 86% (n>=10) ===\n");
hits86.sort((a, b) => b.n - a.n).forEach((h) =>
  console.log(`${h.label}: n=${h.n} W=${h.w} L=${h.n - h.w} WR=${h.wr.toFixed(1)}%`),
);

process.exit(0);
