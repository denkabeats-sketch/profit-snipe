import fs from "fs";
import path from "path";

const root = process.cwd();
const downloadsDir = path.join(process.env.USERPROFILE || "C:\\Users\\Zachariah", "Downloads");
const csvPath = path.join(root, "exports", "PROFIT SNIPE TRUE LIVE DATA.csv");
const outputHtml = path.join(root, "exports", "profit-snipe-simulated-statements-jul-sep-2026.html");
const downloadHtml = path.join(downloadsDir, "profit-snipe-simulated-statements-jul-sep-2026.html");

const PERIODS = [
  { key: "2026-07", label: "July 1-31, 2026", short: "07/01", endShort: "07/31", start: "2026-07-01", end: "2026-07-31" },
  { key: "2026-08", label: "August 1-31, 2026", short: "08/01", endShort: "08/31", start: "2026-08-01", end: "2026-08-31" },
  { key: "2026-09", label: "September 1-30, 2026", short: "09/01", endShort: "09/30", start: "2026-09-01", end: "2026-09-30" },
];

function parseCsvLine(line) {
  const out = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      out.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out;
}

function parseTradeCsv(contents) {
  const lines = contents.split(/\r?\n/).filter(Boolean);
  const headerIndex = lines.findIndex((line) => line.startsWith("trade_date,"));
  if (headerIndex === -1) throw new Error("Could not find trade table header in CSV");
  const headers = parseCsvLine(lines[headerIndex]);
  const rows = [];
  for (const line of lines.slice(headerIndex + 1)) {
    if (!line.trim()) continue;
    const parts = parseCsvLine(line);
    const row = {};
    headers.forEach((header, index) => {
      row[header] = parts[index] ?? "";
    });
    rows.push(row);
  }
  return rows;
}

function asNumber(value) {
  const n = Number(String(value || "").replace(/[$,%]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function usd(value) {
  const sign = value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function pct(value) {
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(2)}%`;
}

function monthNameFromPeriod(periodLabel) {
  return periodLabel.split(" ")[0];
}

function tradeDescription(row) {
  const longStrike = row.long_strike || "";
  const shortStrike = row.short_strike || "";
  const optionType = row.option_type || "";
  const expiration = row.expiration || "";
  return `${row.symbol} ${longStrike}/${shortStrike} ${optionType} Debit Spread exp ${expiration}`;
}

function buildPeriods(trades) {
  const sorted = [...trades].sort((a, b) => String(a.trade_date).localeCompare(String(b.trade_date)));
  let rollingEquity = 2.27;
  return PERIODS.map((period) => {
    const periodTrades = sorted.filter((row) => row.trade_date >= period.start && row.trade_date <= period.end);
    const wins = periodTrades.filter((row) => asNumber(row.dollar_pnl) > 0);
    const losses = periodTrades.filter((row) => asNumber(row.dollar_pnl) < 0);
    const totalPnl = periodTrades.reduce((sum, row) => sum + asNumber(row.dollar_pnl), 0);
    const invested = periodTrades.reduce((sum, row) => sum + asNumber(row.entry_price) * 100, 0);
    const avgWin = wins.length ? wins.reduce((sum, row) => sum + asNumber(row.pnl_pct), 0) / wins.length : 0;
    const avgLoss = losses.length ? losses.reduce((sum, row) => sum + asNumber(row.pnl_pct), 0) / losses.length : 0;
    const grossGains = wins.reduce((sum, row) => sum + asNumber(row.dollar_pnl), 0);
    const grossLosses = Math.abs(losses.reduce((sum, row) => sum + asNumber(row.dollar_pnl), 0));
    const beginningEquity = rollingEquity;
    const endingEquity = beginningEquity + totalPnl;
    rollingEquity = endingEquity;
    return {
      ...period,
      trades: periodTrades,
      beginningEquity,
      endingEquity,
      totalPnl,
      invested,
      wins,
      losses,
      decisive: periodTrades.length,
      winRate: periodTrades.length ? (wins.length / periodTrades.length) * 100 : 0,
      lossRate: periodTrades.length ? (losses.length / periodTrades.length) * 100 : 0,
      avgWin,
      avgLoss,
      profitFactor: grossLosses ? grossGains / grossLosses : 0,
      grossGains,
      grossLosses,
    };
  });
}

function esc(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function renderStatement(period, pageIndex, pageCount) {
  const month = monthNameFromPeriod(period.label);
  const summaryRows = [
    ["Beginning Simulated Value", usd(period.beginningEquity), "Closed Trade P&L", usd(period.totalPnl)],
    ["Capital Deployed", usd(period.invested), "Ending Simulated Value", usd(period.endingEquity)],
    ["Decisive Closes", String(period.decisive), "Win / Loss Rate", `${period.winRate.toFixed(0)}% / ${period.lossRate.toFixed(0)}%`],
    ["Average Win", pct(period.avgWin), "Average Loss", pct(period.avgLoss)],
    ["Gross Gains", usd(period.grossGains), "Gross Losses", usd(-period.grossLosses)],
    ["Profit Factor", `${period.profitFactor.toFixed(2)}x`, "Source Window", "Tracked closed trades only"],
  ];

  const noTradesNotice = `
    <div class="empty-state">
      No tracked simulated trades were present in the source export for ${esc(month)} 2026.
    </div>
  `;

  const tradeRows = period.trades.map((row) => `
    <tr>
      <td>${esc(row.trade_date)}</td>
      <td>${esc(tradeDescription(row))}</td>
      <td class="num">${esc(row.entry_price)}</td>
      <td class="num">${esc(row.exit_price)}</td>
      <td class="num ${asNumber(row.dollar_pnl) >= 0 ? "pos" : "neg"}">${pct(asNumber(row.pnl_pct))}</td>
      <td class="num ${asNumber(row.dollar_pnl) >= 0 ? "pos" : "neg"}">${usd(asNumber(row.dollar_pnl))}</td>
      <td>${esc(row.exit_reason)}</td>
      <td class="num">${esc(row.alert_id)}</td>
    </tr>
  `).join("");

  return `
    <section class="statement ${pageIndex < pageCount - 1 ? "page-break" : ""}">
      <header class="statement-header">
        <div>
          <div class="eyebrow">Internal Strategy Record</div>
          <h1>Profit Snipe Simulated Trading Statement</h1>
          <div class="subhead">Statement Period ${esc(period.label)}</div>
        </div>
        <div class="acct-box">
          <div><span>Prepared For</span><strong>Zachariah Nathaniel DeVries</strong></div>
          <div><span>Account Label</span><strong>Paper Trade Ledger</strong></div>
          <div><span>Statement Ref</span><strong>${esc(period.endShort)}-SIM-PS</strong></div>
        </div>
      </header>

      <div class="banner">
        This is an internally generated simulated-trading statement based on Profit Snipe tracker data.
        It is not issued by Charles Schwab &amp; Co., Inc. and does not represent brokerage account activity.
      </div>

      <div class="two-col">
        <div class="panel">
          <div class="panel-title">Account Summary</div>
          <table class="summary-table">
            ${summaryRows.map(([a, b, c, d]) => `
              <tr>
                <td>${esc(a)}</td><td class="num strong">${esc(b)}</td>
                <td>${esc(c)}</td><td class="num strong">${esc(d)}</td>
              </tr>
            `).join("")}
          </table>
        </div>
        <div class="panel">
          <div class="panel-title">Methodology</div>
          <ul class="bullets">
            <li>Source file: Profit Snipe true live data export</li>
            <li>Closed trades only; one contract per row</li>
            <li>Monthly grouping based on tracked trade date</li>
            <li>Rows reflect simulated strategy outcomes, not broker fills</li>
            <li>July page is included for period alignment with the provided statements</li>
          </ul>
        </div>
      </div>

      <div class="panel">
        <div class="panel-title">Transaction Details</div>
        ${period.trades.length ? `
          <table class="tx-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Description</th>
                <th class="num">Entry</th>
                <th class="num">Exit</th>
                <th class="num">P&amp;L %</th>
                <th class="num">P&amp;L $</th>
                <th>Reason</th>
                <th class="num">Alert</th>
              </tr>
            </thead>
            <tbody>${tradeRows}</tbody>
          </table>
        ` : noTradesNotice}
      </div>

      <footer class="footer">
        <div>Profit Snipe simulated statement • ${esc(period.label)}</div>
        <div>Page ${pageIndex + 1} of ${pageCount}</div>
      </footer>
    </section>
  `;
}

function buildHtml(periods) {
  return `<!doctype html>
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Profit Snipe Simulated Statements</title>
      <style>
        @page {
          size: Letter;
          margin: 0.5in;
        }
        * { box-sizing: border-box; }
        body {
          margin: 0;
          font-family: Arial, Helvetica, sans-serif;
          color: #111827;
          background: #ffffff;
        }
        .statement {
          min-height: 10in;
          display: flex;
          flex-direction: column;
          gap: 14px;
        }
        .page-break { page-break-after: always; }
        .statement-header {
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          gap: 16px;
          border-bottom: 2px solid #111827;
          padding-bottom: 12px;
        }
        .eyebrow {
          font-size: 11px;
          text-transform: uppercase;
          letter-spacing: 0.08em;
          color: #4b5563;
          margin-bottom: 4px;
        }
        h1 {
          margin: 0;
          font-size: 25px;
          line-height: 1.1;
        }
        .subhead {
          margin-top: 6px;
          font-size: 13px;
          color: #374151;
        }
        .acct-box {
          width: 245px;
          border: 1px solid #111827;
          padding: 10px 12px;
          font-size: 12px;
        }
        .acct-box div + div { margin-top: 8px; }
        .acct-box span {
          display: block;
          color: #6b7280;
          font-size: 10px;
          text-transform: uppercase;
          letter-spacing: 0.06em;
          margin-bottom: 2px;
        }
        .banner {
          border: 1px solid #9ca3af;
          background: #f3f4f6;
          padding: 9px 12px;
          font-size: 11px;
          line-height: 1.35;
        }
        .two-col {
          display: grid;
          grid-template-columns: 1.35fr 1fr;
          gap: 12px;
        }
        .panel {
          border: 1px solid #d1d5db;
        }
        .panel-title {
          padding: 8px 10px;
          background: #f9fafb;
          border-bottom: 1px solid #d1d5db;
          font-weight: 700;
          font-size: 12px;
          text-transform: uppercase;
          letter-spacing: 0.04em;
        }
        .summary-table,
        .tx-table {
          width: 100%;
          border-collapse: collapse;
        }
        .summary-table td {
          border-bottom: 1px solid #e5e7eb;
          padding: 7px 10px;
          font-size: 12px;
        }
        .summary-table tr:last-child td { border-bottom: 0; }
        .strong { font-weight: 700; }
        .bullets {
          margin: 0;
          padding: 10px 16px 12px 28px;
          font-size: 12px;
          line-height: 1.45;
        }
        .tx-table th,
        .tx-table td {
          border-bottom: 1px solid #e5e7eb;
          padding: 6px 8px;
          vertical-align: top;
          font-size: 10px;
        }
        .tx-table th {
          text-align: left;
          background: #f9fafb;
          font-size: 10px;
          text-transform: uppercase;
          letter-spacing: 0.04em;
        }
        .tx-table tbody tr:nth-child(even) { background: #fcfcfd; }
        .num { text-align: right; white-space: nowrap; }
        .pos { color: #065f46; }
        .neg { color: #991b1b; }
        .empty-state {
          padding: 24px 16px;
          font-size: 12px;
          color: #4b5563;
        }
        .footer {
          margin-top: auto;
          display: flex;
          justify-content: space-between;
          border-top: 1px solid #d1d5db;
          padding-top: 8px;
          font-size: 10px;
          color: #6b7280;
        }
      </style>
    </head>
    <body>
      ${periods.map((period, index) => renderStatement(period, index, periods.length)).join("")}
    </body>
  </html>`;
}

const trades = parseTradeCsv(fs.readFileSync(csvPath, "utf8"));
const periods = buildPeriods(trades);
const html = buildHtml(periods);
fs.writeFileSync(outputHtml, html, "utf8");
fs.writeFileSync(downloadHtml, html, "utf8");

const summary = periods.map((period) => ({
  period: period.label,
  trades: period.decisive,
  pnl: usd(period.totalPnl),
  invested: usd(period.invested),
  ending: usd(period.endingEquity),
}));

console.log(JSON.stringify({ outputHtml, downloadHtml, summary }, null, 2));
