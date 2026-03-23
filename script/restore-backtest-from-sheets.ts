import "dotenv/config";
import { google } from "googleapis";
import { db } from "../server/db";
import { backtestPositions } from "../shared/schema";

function toETDate(value: Date | string): string {
  const d = value instanceof Date ? value : new Date(value);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function normalizeExpiry(input: string): string {
  const raw = String(input ?? "").trim();
  if (!raw) return raw;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const mdY = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (mdY) {
    const mm = mdY[1].padStart(2, "0");
    const dd = mdY[2].padStart(2, "0");
    return `${mdY[3]}-${mm}-${dd}`;
  }
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? raw : d.toISOString().slice(0, 10);
}

async function main() {
  const spreadsheetId = process.env.GOOGLE_SHEETS_SPREADSHEET_ID;
  const tab = process.env.GOOGLE_SHEETS_TAB_NAME || "Sheet1";
  const email = process.env.GOOGLE_SHEETS_CLIENT_EMAIL;
  const key = process.env.GOOGLE_SHEETS_PRIVATE_KEY;

  if (!spreadsheetId || !email || !key) {
    throw new Error("Missing Google Sheets credentials in environment");
  }

  const auth = new google.auth.JWT({
    email,
    key: key.replace(/\\n/g, "\n"),
    scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
  });
  const sheets = google.sheets({ version: "v4", auth });
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${tab}!A2:J`,
  });
  const rows = res.data.values ?? [];

  const existing = await db.select().from(backtestPositions);
  const existingKeys = new Set(
    existing.map((p: any) => {
      const entryIso = p.entryTime instanceof Date ? p.entryTime.toISOString() : String(p.entryTime);
      return `${p.alertId}|${p.symbol}|${entryIso}`;
    }),
  );

  let inserted = 0;
  let skipped = 0;

  for (const r of rows) {
    const symbol = String(r[0] ?? "").trim();
    const expirationRaw = String(r[1] ?? "").trim();
    const strike = String(r[2] ?? "").trim();
    const entryPrice = String(r[3] ?? "").trim();
    const exitPrice = String(r[4] ?? "").trim();
    const entryTimeRaw = String(r[5] ?? "").trim();
    const exitTimeRaw = String(r[6] ?? "").trim();
    const pnlRaw = String(r[7] ?? "").trim();
    const optionType = String(r[8] ?? "").trim().toUpperCase();
    const alertIdNum = Number(String(r[9] ?? "").trim());

    if (!symbol || !entryPrice || !entryTimeRaw || !Number.isFinite(alertIdNum)) {
      skipped++;
      continue;
    }

    const entryTime = new Date(entryTimeRaw);
    if (Number.isNaN(entryTime.getTime())) {
      skipped++;
      continue;
    }

    const keyStr = `${alertIdNum}|${symbol}|${entryTime.toISOString()}`;
    if (existingKeys.has(keyStr)) {
      skipped++;
      continue;
    }

    const isClosed = Boolean(exitPrice && exitTimeRaw);
    const pnlNum = Number(pnlRaw.replace("%", "").trim());

    const tradeDate = toETDate(entryTime);
    let expirationDate = normalizeExpiry(expirationRaw) || null;
    if (expirationDate && tradeDate && expirationDate < tradeDate) {
      expirationDate = tradeDate;
    }

    await db.insert(backtestPositions).values({
      alertId: alertIdNum,
      symbol,
      direction: optionType === "CALL" ? "LONG" : "SHORT",
      strategy: "SINGLE",
      strikePrice: strike || null,
      optionIV: null,
      expirationDate,
      optionType: optionType || null,
      stockEntryPrice: null,
      entryPrice,
      currentPrice: isClosed ? exitPrice : entryPrice,
      exitPrice: isClosed ? exitPrice : null,
      entryTime,
      exitTime: isClosed ? new Date(exitTimeRaw) : null,
      exitReason: isClosed ? (Number.isFinite(pnlNum) && pnlNum >= 0 ? "PROFIT_TARGET" : "MAX_HOLD") : null,
      pnlPct: Number.isFinite(pnlNum) ? String(pnlNum) : "0",
      status: isClosed ? "CLOSED" : "OPEN",
      tradeDate,
    } as any);

    inserted++;
  }

  const final = await db.select().from(backtestPositions);
  const closed = final.filter((p: any) => String(p.status) === "CLOSED").length;
  const wins = final.filter((p: any) => Number(p.pnlPct) > 0).length;

  console.log(
    JSON.stringify(
      {
        sheetRows: rows.length,
        inserted,
        skipped,
        finalCount: final.length,
        closed,
        wins,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
