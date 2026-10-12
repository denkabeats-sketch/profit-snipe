import fs from "fs";
import path from "path";

const root = process.cwd();
const csvPath = path.join(root, "exports", "PROFIT SNIPE TRUE LIVE DATA.csv");
const outputHtml = path.join(root, "exports", "personal-combined-ledger-jul-sep-2026.html");
const outputCsv = path.join(root, "exports", "personal-combined-ledger-trades.csv");
const downloadsDir = path.join(process.env.USERPROFILE || "C:\\Users\\Zachariah", "Downloads");
const desktopDir = path.join(process.env.USERPROFILE || "C:\\Users\\Zachariah", "Desktop");
const downloadHtml = path.join(downloadsDir, "personal-combined-ledger-jul-sep-2026.html");
const desktopHtml = path.join(desktopDir, "personal-combined-ledger-jul-sep-2026.html");

function parseCsvLine(line) {
  const out = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { current += '"'; i += 1; }
      else inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) { out.push(current); current = ""; }
    else current += ch;
  }
  out.push(current);
  return out;
}

function parseTradeCsv(contents) {
  const lines = contents.split(/\r?\n/).filter(Boolean);
  const headerIndex = lines.findIndex((l) => l.startsWith("trade_date,"));
  if (headerIndex === -1) throw new Error("trade header not found");
  const headers = parseCsvLine(lines[headerIndex]);
  return lines.slice(headerIndex + 1).filter((l) => l.trim()).map((line) => {
    const parts = parseCsvLine(line);
    const row = {};
    headers.forEach((h, i) => { row[h] = parts[i] ?? ""; });
    return row;
  });
}

function asNumber(v) {
  const n = Number(String(v ?? "").replace(/[$,%]/g, ""));
  return Number.isFinite(n) ? n : 0;
}
function usd(v) {
  const sign = v < 0 ? "-" : "";
  return `${sign}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function esc(v) {
  return String(v ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// ---------------------------------------------------------------------------
// Real Schwab brokerage activity — transcribed verbatim from the 3 PDFs the
// user provided (personal account ****-5434). No paper trades are mixed in here.
// ---------------------------------------------------------------------------
const schwabPeriods = [
  {
    key: "2026-07", label: "July 1-31, 2026",
    beginning: 2.27, deposits: 0, withdrawals: 0, purchases: 0, sales: 0, dividends: 0, expenses: 0, ending: 2.27,
    ytdDeposits: 1400.00, ytdWithdrawals: -42.00, ytdAppreciation: -1429.76,
    cashNote: "Cash $2.27 → $2.27, no change. No transactions this period.",
    userNote: "User record: beginning cash was $500.00 (user-supplied; statements on file show $2.27 — difference unresolved).",
    transactions: [],
    pending: [],
  },
  {
    key: "2026-08", label: "August 1-31, 2026",
    beginning: 2.27, deposits: 0, withdrawals: 0, purchases: 0, sales: 0, dividends: 0, expenses: 0, ending: 2.27,
    ytdDeposits: 1400.00, ytdWithdrawals: -42.00, ytdAppreciation: -1429.76,
    cashNote: "Cash $2.27 → $2.27, no change. No transactions this period.",
    transactions: [],
    pending: [],
  },
  {
    key: "2026-09", label: "September 1-30, 2026",
    beginning: 2.27, deposits: 1060.00, withdrawals: 0, purchases: -1.51, sales: 0, dividends: 0, expenses: 0, ending: 1060.76,
    ytdDeposits: 2460.00, ytdWithdrawals: -42.00, ytdAppreciation: -1431.27,
    cashNote: "Cash $2.27 → $1,060.76 (+$1,058.49). Pending/open activity of ($1,044.55) settling 10/01 is NOT included in ending value.",
    transactions: [
      { date: "09/02", category: "Purchase", action: "Buy", symbol: "ASTS 09/04/2026 87.00 C", description: "CALL AST SPACEMOBILE INC$87 EXP 09/04/26 — Commission $0.50; Industry Fee $0.01", qty: "1.0000", price: "0.0100", charges: "0.51", amount: "($1.51)", realized: "($1.51)" },
      { date: "09/08", category: "Other Activity", action: "Expired Short", symbol: "ASTS 09/04/2026 87.00 C", description: "CALL AST SPACEMOBILE INC$87 EXP 09/04/26", qty: "(1.0000)", price: "—", charges: "—", amount: "$0.00", realized: "—" },
      { date: "09/30", category: "Deposit", action: "Funds Received", symbol: "—", description: "WIRED FUNDS RECEIVED", qty: "—", price: "—", charges: "—", amount: "$1,060.00", realized: "—" },
    ],
    pending: [
      { type: "Pending", date: "09/30", action: "Purchase", symbol: "SPCX 01/21/2028 400.00 C", description: "CALL SPACE EX TECH SPACE", qty: "2.0000", market: "4.5400", limit: "—", settle: "10/01", expiry: "01/21/2028", amount: "($909.02)" },
      { type: "Pending", date: "09/30", action: "Purchase", symbol: "SPCX 11/20/2026 200.00 C", description: "CALL SPACE EX TECH SPACE", qty: "1.0000", market: "1.3700", limit: "—", settle: "10/01", expiry: "11/20/2026", amount: "($137.51)" },
      { type: "Pending", date: "09/30", action: "Purchase", symbol: "SPY 10/01/2026 754.00 P", description: "PUT STATE STREET SPDR S&P", qty: "1.0000", market: "0.1100", limit: "—", settle: "10/01", expiry: "10/01/2026", amount: "($11.51)" },
      { type: "Pending", date: "09/30", action: "Sale", symbol: "SPY 10/01/2026 754.00 P", description: "PUT STATE STREET SPDR S&P", qty: "1.0000", market: "0.1400", limit: "—", settle: "10/01", expiry: "10/01/2026", amount: "$13.49" },
    ],
  },
];

const trades = parseTradeCsv(fs.readFileSync(csvPath, "utf8"));

const PERIODS = [
  { key: "2026-07", label: "July 1-31, 2026", start: "2026-07-01", end: "2026-07-31" },
  { key: "2026-08", label: "August 1-31, 2026", start: "2026-08-01", end: "2026-08-31" },
  { key: "2026-09", label: "September 1-30, 2026", start: "2026-09-01", end: "2026-09-30" },
];

function paperStats(rows) {
  const wins = rows.filter((r) => asNumber(r.dollar_pnl) > 0);
  const losses = rows.filter((r) => asNumber(r.dollar_pnl) < 0);
  const totalPnl = rows.reduce((s, r) => s + asNumber(r.dollar_pnl), 0);
  const invested = rows.reduce((s, r) => s + asNumber(r.entry_price) * 100, 0);
  const grossGains = wins.reduce((s, r) => s + asNumber(r.dollar_pnl), 0);
  const grossLosses = Math.abs(losses.reduce((s, r) => s + asNumber(r.dollar_pnl), 0));
  return {
    rows, wins, losses, totalPnl, invested, grossGains, grossLosses,
    winRate: rows.length ? (wins.length / rows.length) * 100 : 0,
    profitFactor: grossLosses ? grossGains / grossLosses : 0,
  };
}

const paperByPeriod = PERIODS.map((p) => ({
  ...p,
  ...paperStats(trades.filter((r) => r.trade_date >= p.start && r.trade_date <= p.end).sort((a, b) => String(a.trade_date).localeCompare(String(b.trade_date)))),
}));

const allPaper = paperStats([...trades].sort((a, b) => String(a.trade_date).localeCompare(String(b.trade_date))));

function paperDesc(r) {
  return `${r.symbol} ${r.long_strike}/${r.short_strike} ${r.option_type} Debit Spread exp ${r.expiration}`;
}

function renderSchwabTable(p) {
  const txRows = p.transactions.length
    ? `<table class="tx-table"><thead><tr><th>Date</th><th>Category</th><th>Action</th><th>Symbol/<br/>CUSIP</th><th>Description</th><th class="num">Quantity</th><th class="num">Price/Rate<br/>per Share($)</th><th class="num">Charges/<br/>Interest($)</th><th class="num">Amount($)</th><th class="num">Realized<br/>Gain/(Loss)($)</th></tr></thead><tbody>${p.transactions.map((t) => `<tr><td>${esc(t.date)}</td><td class="cat">${esc(t.category)}</td><td>${esc(t.action)}</td><td>${esc(t.symbol)}</td><td>${esc(t.description)}</td><td class="num">${esc(t.qty)}</td><td class="num">${esc(t.price)}</td><td class="num">${esc(t.charges)}</td><td class="num">${esc(t.amount)}</td><td class="num">${esc(t.realized)}</td></tr>`).join("")}</tbody></table>`
    : `<div class="empty-state">No brokerage transactions this period — cash balance unchanged.</div>`;
  const pendRows = p.pending.length
    ? `<table class="tx-table"><thead><tr><th>Activity<br/>Type</th><th>Date</th><th>Action</th><th>Symbol/<br/>CUSIP</th><th>Description</th><th class="num">Quantity</th><th class="num">Market Price/<br/>Rate per Share($)</th><th class="num">Limit<br/>Price($)</th><th>Settle/<br/>Payable Date</th><th>Expiration<br/>Date</th><th class="num">Amount($)</th></tr></thead><tbody>${p.pending.map((t) => `<tr><td class="cat">${esc(t.type)}</td><td>${esc(t.date)}</td><td>${esc(t.action)}</td><td>${esc(t.symbol)}</td><td>${esc(t.description)}</td><td class="num">${esc(t.qty)}</td><td class="num">${esc(t.market)}</td><td class="num">${esc(t.limit)}</td><td>${esc(t.settle)}</td><td>${esc(t.expiry)}</td><td class="num">${esc(t.amount)}</td></tr>`).join("")}<tr class="total-row"><td colspan="10">Total pending (not included in ending value)</td><td class="num">($1,044.55)</td></tr></tbody></table>`
    : `<div class="empty-state">No pending / open activity.</div>`;
  return `
  <div class="panel">
    <div class="panel-title">A &nbsp;·&nbsp; Real brokerage activity — ${esc(p.label)} (Schwab ****-5434)</div>
    <table class="summary-table">
      <tr><td>Beginning cash (Schwab)</td><td class="num strong">${usd(p.beginning)}</td><td>Deposits</td><td class="num strong">${usd(p.deposits)}</td></tr>
      <tr><td>Purchases (Schwab fills)</td><td class="num strong">${usd(p.purchases)}</td><td>Ending cash (Schwab)</td><td class="num strong">${usd(p.ending)}</td></tr>
      <tr><td colspan="4" class="note-cell">${esc(p.cashNote)}</td></tr>
      ${p.userNote ? `<tr><td colspan="4" class="note-cell user-note">⚠ USER RECORD — ${esc(p.userNote)}</td></tr>` : ""}
    </table>
    <div class="sub-title">Transaction details (broker fills only)</div>
    ${txRows}
    <div class="sub-title">Pending / open activity (not in ending value)</div>
    ${pendRows}
  </div>`;
}

function paperSymbol(r) {
  const d = String(r.expiration || "");
  const short = d.length >= 10 ? `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(2, 4)}` : d;
  return `${r.symbol} ${short} ${r.long_strike}/${r.short_strike} ${String(r.option_type || "").slice(0, 1)}`;
}

function paperDescFull(r) {
  return `${r.symbol} ${r.long_strike}/${r.short_strike} ${r.option_type} Debit Spread exp ${r.expiration} — Entry ${r.entry_price} → Exit ${r.exit_price} (${asNumber(r.pnl_pct) >= 0 ? "+" : ""}${asNumber(r.pnl_pct).toFixed(2)}%, ${usd(asNumber(r.dollar_pnl))}, ${r.exit_reason}, alert ${r.alert_id})`;
}

function renderPaperTable(p) {
  const txRows = p.rows.length
    ? `<table class="tx-table"><thead><tr><th>Date</th><th>Category</th><th>Action</th><th>Symbol/<br/>CUSIP</th><th>Description</th><th class="num">Quantity</th><th class="num">Price/Rate<br/>per Share($)</th><th class="num">Charges/<br/>Interest($)</th><th class="num">Amount($)</th><th class="num">Realized<br/>Gain/(Loss)($)</th></tr></thead><tbody>${p.rows.map((r) => `<tr class="paper-row"><td>${esc(r.trade_date)}</td><td class="cat">Paper Sim<br/>(simulated)</td><td>Debit spread<br/>buy-to-open,<br/>closed</td><td>${esc(paperSymbol(r))}</td><td>${esc(paperDescFull(r))}</td><td class="num">1</td><td class="num">${esc(r.entry_price)}</td><td class="num">—</td><td class="num ${asNumber(r.dollar_pnl) >= 0 ? "pos" : "neg"}">${usd(asNumber(r.dollar_pnl))}</td><td class="num ${asNumber(r.dollar_pnl) >= 0 ? "pos" : "neg"}">${usd(asNumber(r.dollar_pnl))}</td></tr>`).join("")}</tbody></table>`
    : `<div class="empty-state">No tracked paper trades in this month — page kept for period alignment.</div>`;
  return `
  <div class="panel paper-panel">
    <div class="panel-title paper-title">B &nbsp;·&nbsp; Paper-trade ledger (SIMULATED — not broker fills) — ${esc(p.label)}</div>
    <table class="summary-table">
      <tr><td>Decisive paper closes</td><td class="num strong">${p.rows.length}</td><td>Paper P&amp;L</td><td class="num strong">${usd(p.totalPnl)}</td></tr>
      <tr><td>Win rate</td><td class="num strong">${p.winRate.toFixed(1)}%</td><td>Profit factor</td><td class="num strong">${p.profitFactor.toFixed(2)}x</td></tr>
      <tr><td>Gross gains</td><td class="num strong">${usd(p.grossGains)}</td><td>Gross losses</td><td class="num strong">-${usd(p.grossLosses).slice(1)}</td></tr>
      <tr><td colspan="4" class="note-cell">Same columns as Section A for line-by-line comparison. Category is always “Paper Sim (simulated)”, Quantity is always 1 contract, Charges always —, Amount = Realized = simulated P&amp;L. Nothing here touched your Schwab cash.</td></tr>
    </table>
    <div class="sub-title">Paper transaction details (simulated — not broker fills)</div>
    <div class="paper-tx-wrap">${txRows}</div>
  </div>`;
}

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Personal Combined Ledger Jul-Sep 2026 — For Personal Tracking Only</title>
<style>
@page { size: Letter; margin: 0.45in; }
* { box-sizing: border-box; }
body { margin: 0; font-family: Arial, Helvetica, sans-serif; color: #111827; background: #fff; }
.page { max-width: 10in; margin: 0 auto; padding: 28px 30px; display: flex; flex-direction: column; gap: 14px; }
.page-break { page-break-after: always; }
.top-disclaimer { border: 2px solid #991b1b; background: #fef2f2; color: #7f1d1d; padding: 10px 14px; font-size: 12px; line-height: 1.45; font-weight: 700; }
.header { border-bottom: 2px solid #111827; padding-bottom: 12px; display: flex; justify-content: space-between; gap: 16px; }
h1 { margin: 0; font-size: 24px; line-height: 1.15; }
.eyebrow { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: #4b5563; margin-bottom: 4px; }
.subhead { margin-top: 6px; font-size: 13px; color: #374151; }
.acct-box { width: 250px; border: 1px solid #111827; padding: 10px 12px; font-size: 12px; flex-shrink: 0; }
.acct-box div + div { margin-top: 8px; }
.acct-box span { display: block; color: #6b7280; font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 2px; }
.banner { border: 1px solid #9ca3af; background: #f3f4f6; padding: 9px 12px; font-size: 11px; line-height: 1.5; }
.panel { border: 1px solid #d1d5db; }
.panel-title { padding: 8px 10px; background: #f9fafb; border-bottom: 1px solid #d1d5db; font-weight: 700; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; }
.paper-panel { border: 2px solid #991b1b; }
.paper-title { background: #fef2f2; color: #7f1d1d; border-bottom: 1px solid #991b1b; }
.paper-row td { border-left: 3px solid #fca5a5; }
.paper-tx-wrap {
  position: relative;
  background-image: url('data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="620" height="620"><text x="50%" y="52%" transform="rotate(-28 310 310)" text-anchor="middle" font-family="Arial, sans-serif" font-size="44" font-weight="bold" letter-spacing="8" fill="%23991b1b" fill-opacity="0.10">SIMULATED</text></svg>');
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
}
.sub-title { padding: 10px 10px 4px; font-weight: 700; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: #374151; }
.summary-table, .tx-table { width: 100%; border-collapse: collapse; }
.summary-table td { border-bottom: 1px solid #e5e7eb; padding: 7px 10px; font-size: 12px; }
.note-cell { color: #4b5563; font-size: 11px !important; }
.user-note { background: #fffbeb; color: #92400e; font-weight: 700; border-left: 4px solid #f59e0b; }
.tx-table th, .tx-table td { border: 1px solid #d1d5db; padding: 6px 8px; vertical-align: top; font-size: 10px; }
.tx-table th { text-align: left; background: #f3f4f6; font-size: 10px; text-transform: uppercase; letter-spacing: 0.04em; border-bottom: 2px solid #9ca3af; }
.tx-table tbody tr:nth-child(even) { background: #fcfcfd; }
.tx-table td.cat { background: #f3f4f6; font-weight: 600; white-space: nowrap; }
.total-row td { font-weight: 700; background: #f9fafb; }
.num { text-align: right; white-space: nowrap; }
.strong { font-weight: 700; }
.pos { color: #065f46; } .neg { color: #991b1b; }
.empty-state { padding: 18px 14px; font-size: 12px; color: #4b5563; }
.bullets { margin: 0; padding: 10px 16px 12px 28px; font-size: 12px; line-height: 1.5; }
.footer { margin-top: 6px; display: flex; justify-content: space-between; border-top: 1px solid #d1d5db; padding-top: 8px; font-size: 10px; color: #6b7280; }
h2 { font-size: 16px; margin: 6px 0 0; }
</style>
</head>
<body>
<div class="page">
  <div class="top-disclaimer">PERSONAL USE ONLY — This is a privately assembled tracking ledger. It is NOT issued by Charles Schwab &amp; Co., Inc. Real brokerage activity (Section A) and simulated paper trades (Section B) are kept in separate tables and must never be presented as an official brokerage statement.</div>
  <div class="header">
    <div>
      <div class="eyebrow">Personal tracking ledger</div>
      <h1>Combined Ledger — Real + Paper<br/>Jul–Sep 2026</h1>
      <div class="subhead">Prepared for Zachariah Nathaniel DeVries · Schwab ****-5434 (real) + Paper Trade Ledger (simulated)</div>
    </div>
    <div class="acct-box">
      <div><span>Prepared for</span><strong>Zachariah Nathaniel DeVries</strong></div>
      <div><span>Coverage</span><strong>Jul 1 – Sep 30, 2026</strong></div>
      <div><span>Reference</span><strong>PERSONAL-COMBINED-0930</strong></div>
    </div>
  </div>
  <div class="banner"><strong>Why this exists:</strong> Schwab does not provide statements for paper-trading accounts, so this personal ledger places your real Schwab cash activity side-by-side with your Profit Snipe simulated paper-trade outcomes for private tracking. Section A is transcribed from your three Schwab PDFs (Jul/Aug/Sep 2026). Section B comes from <em>PROFIT SNIPE TRUE LIVE DATA.csv</em> (closed paper trades only, 1 contract each). Simulated rows are not broker fills and do not change your Schwab cash balances.<br/><br/><strong>Sources:</strong> Brokerage Statement_2026-07-31_434.PDF · Brokerage Statement_2026-08-31_434 (1).PDF · Brokerage Statement_2026-09-30_434 (1).PDF · profit-snipe-simulated-statements-jul-sep-2026.pdf / TRUE LIVE DATA.csv (183 decisive closes Aug 3–Oct 7, ${usd(allPaper.totalPnl)} total, 64% win, 1.54x PF).</div>
  <div class="panel">
    <div class="panel-title">Combined snapshot (kept separate — do not net across sections)</div>
    <table class="summary-table">
      <tr><td>Schwab ending cash Sep 30 (real, excludes pending)</td><td class="num strong">$1,060.76</td><td>Schwab Sep deposits (wire 09/30)</td><td class="num strong">$1,060.00</td></tr>
      <tr><td>Schwab Sep realized on ASTS call purchase</td><td class="num strong">-$1.51</td><td>Schwab pending settling 10/01 (not in value)</td><td class="num strong">($1,044.55)</td></tr>
      <tr><td>Paper P&amp;L Jul–Sep (simulated, ${paperByPeriod.reduce((s, p) => s + p.rows.length, 0)} closes)</td><td class="num strong">${usd(paperByPeriod.reduce((s, p) => s + p.totalPnl, 0))}</td><td>Paper full-file P&amp;L Aug 3–Oct 7 (183 closes)</td><td class="num strong">${usd(allPaper.totalPnl)}</td></tr>
    </table>
  </div>
  <div class="panel">
    <div class="panel-title">How to read this</div>
    <ul class="bullets">
      <li>Section A = real money at Schwab. Section B = simulated paper outcomes. They use different units and never mix.</li>
      <li>July + August Schwab pages are intentionally included with zero activity so the period aligns with the paper ledger.</li>
      <li>September pending purchases/sale settle 10/01 and are excluded from the $1,060.76 ending value, exactly as Schwab shows.</li>
      <li>Paper rows are 1-contract debit-spread closes from the tracker; commissions/fees are not applied to paper rows.</li>
      <li>User record (July): beginning cash $500.00 per your own records vs $2.27 on the statements — both shown in July Section A, difference unresolved.</li>
    </ul>
  </div>
  <div class="footer"><div>Personal combined ledger · Jul–Sep 2026 · not a brokerage statement</div><div>Cover</div></div>
</div>
${schwabPeriods.map((p, i) => {
  const paper = paperByPeriod[i];
  return `<div class="page ${i < schwabPeriods.length - 1 ? "page-break" : ""}">
  <div class="top-disclaimer">PERSONAL USE ONLY — not issued by Schwab. Section A = real fills · Section B = simulated paper.</div>
  <h2>${esc(p.label)} — side-by-side</h2>
  ${renderSchwabTable(p)}
  ${renderPaperTable(paper)}
  <div class="footer"><div>Personal combined ledger · ${esc(p.label)} · Sections A (real) + B (paper) kept separate</div><div>Page ${i + 2}</div></div>
</div>`;
}).join("")}
</body>
</html>`;

fs.writeFileSync(outputHtml, html, "utf8");
try { fs.writeFileSync(downloadHtml, html, "utf8"); } catch {}
try { fs.writeFileSync(desktopHtml, html, "utf8"); } catch {}

// Combined machine-readable CSV: same Schwab columns as the tables, source keeps real vs paper separate.
const csvLines = ["source,date,category,action,symbol,description,quantity,price,charges,amount,realized,expiry,alert_id,notes"];
const q = (v) => `"${String(v ?? "").replaceAll('"', '""')}"`;
for (const p of schwabPeriods) {
  for (const t of p.transactions) {
    csvLines.push(["SCHWAB_REAL", t.date, q(t.category), q(t.action), q(t.symbol), q(t.description), t.qty, t.price, t.charges, t.amount, t.realized, "", "", q("real broker fill")].join(","));
  }
  for (const t of p.pending) {
    csvLines.push(["SCHWAB_PENDING", t.date, "Pending", q(t.action), q(t.symbol), q(t.description), t.qty, t.market, "", t.amount, "", t.expiry, "", q(`limit ${t.limit}; settle ${t.settle}; not in ending value`)].join(","));
  }
}
for (const r of trades) {
  csvLines.push(["PAPER_SIM", r.trade_date, "Paper Sim (simulated)", "Debit spread buy-to-open, closed", q(paperSymbol(r)), q(paperDescFull(r)), 1, r.entry_price, "", usd(asNumber(r.dollar_pnl)), usd(asNumber(r.dollar_pnl)), "", r.alert_id, q("1 contract; simulated, not a broker fill")].join(","));
}
csvLines.push(["USER_NOTE", "2026-07-01", "User record", "", "", q("Beginning cash per user own record"), "", "", "", "$500.00", "", "", "", q("user-supplied; statements on file show $2.27; difference unresolved")].join(","));
fs.writeFileSync(outputCsv, csvLines.join("\n"), "utf8");

const paperJulSep = paperByPeriod.reduce((s, p) => s + p.totalPnl, 0);
console.log(JSON.stringify({ outputHtml, outputCsv, downloadHtml, desktopHtml, paperJulSep: usd(paperJulSep), fullFile: usd(allPaper.totalPnl), paperRowsJulSep: paperByPeriod.reduce((s, p) => s + p.rows.length, 0), totalRows: trades.length }, null, 2));
