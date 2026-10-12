// Personal combined ledger -> PDF. Pure Node, no dependencies.
// Neutral personal styling. NOT a Schwab-issued document.
import fs from "fs";
import path from "path";

const root = process.cwd();
const csvPath = path.join(root, "exports", "PROFIT SNIPE TRUE LIVE DATA.csv");
const outPdf = path.join(root, "exports", "personal-combined-ledger-jul-sep-2026.pdf");
const downloadsDir = path.join(process.env.USERPROFILE || "C:\\Users\\Zachariah", "Downloads");
const desktopDir = path.join(process.env.USERPROFILE || "C:\\Users\\Zachariah", "Desktop");

// ---------- data ----------
function parseCsvLine(line) {
  const out = []; let cur = ""; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q;
    } else if (ch === "," && !q) { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur); return out;
}
const raw = fs.readFileSync(csvPath, "utf8");
const lines = raw.split(/\r?\n/).filter(Boolean);
const hi = lines.findIndex((l) => l.startsWith("trade_date,"));
const headers = parseCsvLine(lines[hi]);
const trades = lines.slice(hi + 1).filter((l) => l.trim()).map((ln) => {
  const p = parseCsvLine(ln); const r = {};
  headers.forEach((h, i) => { r[h] = p[i] ?? ""; });
  return r;
});
const num = (v) => { const n = Number(String(v ?? "").replace(/[$,%]/g, "")); return Number.isFinite(n) ? n : 0; };
const usd = (v) => `${v < 0 ? "-" : ""}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const schwab = [
  { label: "July 1-31, 2026", beg: 2.27, dep: 0, end: 2.27, note: "No brokerage transactions. Cash $2.27 -> $2.27.", userNote: "USER RECORD: beginning cash was $500.00 (user-supplied; statements on file show $2.27--difference unresolved).", tx: [], pend: [] },
  { label: "August 1-31, 2026", beg: 2.27, dep: 0, end: 2.27, note: "No brokerage transactions. Cash $2.27 -> $2.27.", tx: [], pend: [] },
  {
    label: "September 1-30, 2026", beg: 2.27, dep: 1060.0, end: 1060.76,
    note: "Cash $2.27 -> $1,060.76 (+$1,058.49). Pending ($1,044.55) settling 10/01 excluded from ending value.",
    tx: [
      { date: "09/02", category: "Purchase", action: "Buy", symbol: "ASTS 09/04/2026 87.00 C", desc: "CALL AST SPACEMOBILE INC$87 EXP 09/04/26 (Comm $0.50; Fee $0.01)", qty: "1.0000", price: "0.0100", charges: "0.51", amount: "(1.51)", realized: "(1.51)" },
      { date: "09/08", category: "Other Activity", action: "Expired Short", symbol: "ASTS 09/04/2026 87.00 C", desc: "CALL AST SPACEMOBILE INC$87 EXP 09/04/26", qty: "(1.0000)", price: "--", charges: "--", amount: "0.00", realized: "--" },
      { date: "09/30", category: "Deposit", action: "Funds Received", symbol: "--", desc: "WIRED FUNDS RECEIVED", qty: "--", price: "--", charges: "--", amount: "+1,060.00", realized: "--" },
    ],
    pend: [
      { date: "09/30", action: "Purchase", symbol: "SPCX 01/21/2028 400.00 C", desc: "CALL SPACE EX TECH SPACE", qty: "2.0000", market: "4.5400", settle: "10/01", amount: "(909.02)" },
      { date: "09/30", action: "Purchase", symbol: "SPCX 11/20/2026 200.00 C", desc: "CALL SPACE EX TECH SPACE", qty: "1.0000", market: "1.3700", settle: "10/01", amount: "(137.51)" },
      { date: "09/30", action: "Purchase", symbol: "SPY 10/01/2026 754.00 P", desc: "PUT STATE STREET SPDR S&P", qty: "1.0000", market: "0.1100", settle: "10/01", amount: "(11.51)" },
      { date: "09/30", action: "Sale", symbol: "SPY 10/01/2026 754.00 P", desc: "PUT STATE STREET SPDR S&P", qty: "1.0000", market: "0.1400", settle: "10/01", amount: "+13.49" },
    ],
  },
];

const periods = [
  { key: "JUL", label: "July 1-31, 2026", s: "2026-07-01", e: "2026-07-31" },
  { key: "AUG", label: "August 1-31, 2026", s: "2026-08-01", e: "2026-08-31" },
  { key: "SEP", label: "September 1-30, 2026", s: "2026-09-01", e: "2026-09-30" },
  { key: "OCT", label: "October 1-7, 2026 (to date)", s: "2026-10-01", e: "2026-10-31" },
];
const byPeriod = [];
for (const p of periods) {
  const rows = trades
    .filter((r) => r.trade_date >= p.s && r.trade_date <= p.e)
    .sort((a, b) => String(a.trade_date).localeCompare(String(b.trade_date)));
  byPeriod.push({ ...p, rows });
}
const paperSymShort = (r) => {
  const d = String(r.expiration || "");
  const short = d.length >= 10 ? `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(2, 4)}` : d;
  return `${r.symbol} ${short} ${r.long_strike}/${r.short_strike} ${String(r.option_type || "").slice(0, 1)}`;
};
// Two-line Schwab-column rows: line 1 starts at margin, line 2 indented.
const paperLines = (r) => [
  `${r.trade_date} PaperSim BuyOpen/Closed ${paperSymShort(r)} #${r.alert_id}`,
  `  ${r.symbol} ${r.long_strike}/${r.short_strike} ${r.option_type} DbtSprd exp ${r.expiration} E${r.entry_price} X${r.exit_price} ${num(r.pnl_pct) >= 0 ? "+" : ""}${num(r.pnl_pct).toFixed(2)}% ${usd(num(r.dollar_pnl))} ${r.exit_reason} Qty1 Chg-- Amt${usd(num(r.dollar_pnl))}`,
];
const realTxLines = (t) => [
  `${t.date} ${t.category} ${t.action} ${t.symbol}`,
  `  ${t.desc} Qty${t.qty} Px${t.price} Chg${t.charges} Amt${t.amount} Real${t.realized}`,
];
const pendLines = (t) => [
  `Pending ${t.date} ${t.action} ${t.symbol} Qty${t.qty} Mkt${t.market}`,
  `  ${t.desc} Settle${t.settle} Amt${t.amount}`,
];

// ---------- flow-based document (auto-paginates, repeats table headers) ----------
const DISC = "PERSONAL USE ONLY - NOT issued by Charles Schwab & Co., Inc. Real fills (A) and simulated paper (B) kept separate.";
const COLH = "DATE | CATEGORY | ACTION | SYMBOL | DESCRIPTION | QTY | PRICE | CHARGES | AMOUNT | REALIZED";
// Each flow item: {text, bold, size, grp} grp = table group id for header repeat (null = no repeat)
const flow = [];
const L = (text, bold, size, grp = null) => flow.push({ text, bold, size, grp });

L(DISC, true, 8.5);
L("", false, 6);
L("Personal Combined Ledger - Real + Paper (Jul-Sep 2026)", true, 15);
L("Prepared for Zachariah Nathaniel DeVries  |  Schwab ****-5434 (real) + Paper Trade Ledger (simulated)", false, 9.5);
L("Reference PERSONAL-COMBINED-0930  |  For private team tracking - Schwab does not issue paper-trading statements", false, 9);
L("", false, 6);
L("Why this exists: Schwab provides no statements for paper-trading accounts, so this private ledger places real", false, 9.5);
L("Schwab cash activity side-by-side with Profit Snipe simulated paper outcomes. Simulated rows are NOT broker", false, 9.5);
L("fills and never change Schwab cash balances.", false, 9.5);
L("", false, 6);
L("Sources: Brokerage Statement_2026-07-31_434.PDF / _2026-08-31_434 (1).PDF / _2026-09-30_434 (1).PDF +", false, 9);
L("PROFIT SNIPE TRUE LIVE DATA.csv (183 decisive closes Aug 3-Oct 7, " + usd(trades.reduce((s, r) => s + num(r.dollar_pnl), 0)) + " total).", false, 9);
L("", false, 6);
L("COMBINED SNAPSHOT (kept separate - do not net across sections)", true, 10.5);
L("Schwab ending cash Sep 30 (real, excl. pending): $1,060.76   |   Sep wire deposit: $1,060.00", false, 9.5);
L("Schwab Sep realized on ASTS call purchase: -$1.51   |   Pending settling 10/01 (not in value): ($1,044.55)", false, 9.5);
const julSep = byPeriod.slice(0, 3);
const julSepPnl = julSep.reduce((s, p) => s + p.rows.reduce((a, r) => a + num(r.dollar_pnl), 0), 0);
L(`Paper P&L Jul-Sep (simulated, ${julSep.reduce((s, p) => s + p.rows.length, 0)} closes): ${usd(julSepPnl)}   |   Full file Aug 3-Oct 7 (183 closes): ${usd(trades.reduce((s, r) => s + num(r.dollar_pnl), 0))}`, false, 9.5);

schwab.forEach((s, i) => {
  const pp = byPeriod[i];
  const pnl = pp.rows.reduce((a, r) => a + num(r.dollar_pnl), 0);
  const wins = pp.rows.filter((r) => num(r.dollar_pnl) > 0).length;
  const gid = `paper-${pp.key}`;
  L("", false, 5);
  L(`${s.label} - side-by-side`, true, 13);
  L("", false, 4);
  L("A - REAL BROKERAGE ACTIVITY (Schwab ****-5434)", true, 10.5);
  L(`Beginning cash: ${usd(s.beg)}   Deposits: ${usd(s.dep)}   Ending cash: ${usd(s.end)}`, false, 9.5);
  L(s.note, false, 9);
  if (s.userNote) L(s.userNote, true, 9);
  if (s.tx.length) {
    L("Transaction details (broker fills only) - same columns as your statement:", true, 9.5);
    L(COLH, true, 8, `real-${s.key}`);
    s.tx.forEach((t) => realTxLines(t).forEach((ln, j) => L(ln, false, j === 0 ? 8.2 : 7.8, `real-${s.key}`)));
  }
  else L("Transaction details: none - cash unchanged.", false, 9);
  if (s.pend.length) {
    L("Pending / open activity (not in ending value):", true, 9.5);
    L(COLH, true, 8, `pend-${s.key}`);
    s.pend.forEach((t) => pendLines(t).forEach((ln, j) => L(ln, false, j === 0 ? 8.2 : 7.8, `pend-${s.key}`)));
  }
  L("", false, 5);
  L(`B - PAPER-TRADE LEDGER (simulated, ${pp.rows.length} closes, ${usd(pnl)})`, true, 10.5);
  if (pp.rows.length) {
    const wr = ((wins / pp.rows.length) * 100).toFixed(1);
    L(`Win rate ${wr}%  |  ${wins}W / ${pp.rows.length - wins}L  |  Paper P&L ${usd(pnl)} (1 contract each, simulated)`, false, 9);
    L("Same columns as Section A: Category=PaperSim(simulated) Qty=1 Charges=-- Amount=Realized=simulated P&L.", false, 8.5);
    L(COLH, true, 8, gid);
    pp.rows.forEach((r) => paperLines(r).forEach((ln, j) => L(ln, false, j === 0 ? 8.2 : 7.8, gid)));
  } else L("No tracked paper trades this month - page kept for period alignment.", false, 9);
});

{
  const pp = byPeriod[3];
  const gid = "paper-OCT";
  const pnl = pp.rows.reduce((a, r) => a + num(r.dollar_pnl), 0);
  L("", false, 5);
  L("Appendix - October 1-7, 2026 paper closes (to date, simulated)", true, 13);
  L(`${pp.rows.length} closes  |  Paper P&L ${usd(pnl)} (1 contract each, simulated - not broker fills)`, false, 9.5);
  L("Same columns as Section A: Category=PaperSim(simulated) Qty=1 Charges=-- Amount=Realized=simulated P&L.", false, 8.5);
  L(COLH, true, 8, gid);
  pp.rows.forEach((r) => paperLines(r).forEach((ln, j) => L(ln, false, j === 0 ? 8.2 : 7.8, gid)));
  L("", false, 5);
  L("End of personal ledger. This document is privately assembled for tracking and is not a brokerage statement.", true, 9);
}

// ---------- paginate ----------
const TOP = 748, BOTTOM = 50, LEFT = 42;
const pages = [];
let pageLines = [];
let y = TOP;
let activeGrp = null;
let activeColH = null;
const grpTitle = {};
for (const it of flow) {
  if (it.grp && it.bold && it.text === COLH) grpTitle[it.grp] = it;
}
const contHeaderFor = (grp) => {
  const out = [
    { text: DISC, bold: true, size: 8 },
    { text: "(continued)", bold: true, size: 9 },
  ];
  if (grp && grpTitle[grp]) out.push({ ...grpTitle[grp] });
  return out;
};
const flush = () => { pages.push(pageLines); pageLines = []; y = TOP; };
for (const it of flow) {
  if (it.grp && it.bold && it.text === COLH) { activeGrp = it.grp; activeColH = it; }
  const need = it.size + 3.2;
  if (it.text === "" ) {
    if (y - need < BOTTOM) { flush(); }
    else { pageLines.push(it); y -= need; }
    continue;
  }
  if (y - need < BOTTOM) {
    flush();
    for (const h of contHeaderFor(activeGrp)) { pageLines.push(h); y -= h.size + 3.2; }
  }
  pageLines.push(it); y -= need;
  // section titles end any active table group
  if (!it.grp && it.bold && it.size >= 13) { activeGrp = null; }
}
if (pageLines.length) pages.push(pageLines);

// ---------- emit PDF ----------
const esc = (s) => String(s).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
const nPages = pages.length;
const pageObjNums = [];
for (let i = 0; i < nPages; i++) pageObjNums.push(5 + i * 2);
const contentObjNums = pageObjNums.map((n) => n + 1);

let pdf = "%PDF-1.4\n";
const offsets = {};
const addObj = (num, body) => {
  offsets[num] = Buffer.byteLength(pdf, "latin1");
  pdf += `${num} 0 obj\n${body}\nendobj\n`;
};
addObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
addObj(2, `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${nPages} >>`);
addObj(3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
addObj(4, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");

pages.forEach((linesArr, pi) => {
  const pNum = pageObjNums[pi], cNum = contentObjNums[pi];
  addObj(pNum, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${cNum} 0 R >>`);
  let ops = "";
  // own watermark, painted under content (light gray diagonal, twice per page)
  ops += "0.87 0.87 0.87 rg\n";
  ops += "BT /F2 42 Tf 0.7071 -0.7071 0.7071 0.7071 130 640 Tm (PERSONAL - SIMULATED) Tj ET\n";
  ops += "BT /F2 42 Tf 0.7071 -0.7071 0.7071 0.7071 70 300 Tm (PERSONAL - SIMULATED) Tj ET\n";
  ops += "0 0 0 rg\n";
  let yy = TOP;
  let zebra = 0;
  let rowParity = false;
  for (const ln of linesArr) {
    const f = ln.bold ? "F2" : "F1";
    const t = ln.text.length > 112 ? ln.text.slice(0, 112) : ln.text;
    // zebra shade behind table rows (both lines of a two-line row share shade)
    if (ln.grp && !ln.bold) {
      if (/^\S/.test(ln.text)) rowParity = (zebra++ % 2 === 0);
      if (rowParity) {
        ops += `0.93 0.93 0.95 rg ${(LEFT - 4).toFixed(1)} ${(yy - 2.5).toFixed(1)} 532 ${(ln.size + 6).toFixed(1)} re f\n0 0 0 rg\n`;
      }
    }
    // section band behind month + A/B titles
    if (ln.bold && (ln.size >= 13 || ln.text.indexOf("A - ") === 0 || ln.text.indexOf("B - ") === 0)) {
      const band = ln.text.indexOf("B - ") === 0 ? "0.99 0.90 0.90 rg" : "0.92 0.93 0.96 rg";
      ops += `${band} ${(LEFT - 4).toFixed(1)} ${(yy - 2.5).toFixed(1)} 532 ${(ln.size + 6).toFixed(1)} re f\n0 0 0 rg\n`;
    }
    // red ink for the personal-use disclaimer + every simulated (B) title
    const col = (ln.text.indexOf("PERSONAL USE ONLY") === 0 || ln.text.indexOf("B - ") === 0) ? "0.65 0 0 rg" : "0 0 0 rg";
    ops += `BT /${f} ${ln.size} Tf ${col} 1 0 0 1 ${LEFT} ${yy.toFixed(1)} Tm (${esc(t)}) Tj ET\n`;
    yy -= ln.size + 3.2;
  }
  ops += `BT /F1 8 Tf 0 0 0 rg 1 0 0 1 ${LEFT} 30 Tm (Personal combined ledger - Jul-Sep 2026 - not a brokerage statement) Tj ET\n`;
  ops += `BT /F1 8 Tf 0 0 0 rg 1 0 0 1 540 30 Tm (Page ${pi + 1} of ${nPages}) Tj ET\n`;
  // red personal-use frame around the whole page
  ops += "0.65 0.1 0.1 RG 1.6 w 22 22 568 748 re S\n0 0 0 RG\n";
  addObj(cNum, `<< /Length ${Buffer.byteLength(ops, "latin1")} >>\nstream\n${ops}endstream`);
});

const xrefPos = Buffer.byteLength(pdf, "latin1");
const maxObj = 4 + nPages * 2;
pdf += `xref\n0 ${maxObj + 1}\n0000000000 65535 f \n`;
for (let n = 1; n <= maxObj; n++) {
  pdf += `${String(offsets[n]).padStart(10, "0")} 00000 n \n`;
}
pdf += `trailer\n<< /Size ${maxObj + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;

fs.writeFileSync(outPdf, pdf, "latin1");
for (const d of [path.join(downloadsDir, "personal-combined-ledger-jul-sep-2026.pdf"), path.join(desktopDir, "personal-combined-ledger-jul-sep-2026.pdf")]) {
  try { fs.writeFileSync(d, pdf, "latin1"); } catch {}
}
const st = fs.statSync(outPdf);
// verify: count paper rows actually emitted
let emitted = 0;
for (const pg of pages) for (const ln of pg) if (/^2026-\d\d-\d\d \S+ /.test(ln.text)) emitted += 1;
console.log(JSON.stringify({ pdf: outPdf, bytes: st.size, pages: nPages, paperRowsInFile: trades.length, paperRowsEmitted: emitted }, null, 2));
if (emitted !== trades.length) { console.error(`MISSING ROWS: emitted ${emitted} of ${trades.length}`); process.exit(1); }
