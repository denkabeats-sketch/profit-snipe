import "dotenv/config";

const key = process.env.POLYGON_API_KEY;
if (!key) throw new Error("POLYGON_API_KEY missing");

const underlying = process.argv[2] || "AAPL";
const occ = process.argv[3] || "O:AAPL260401C00247500";

const u1 = `https://api.polygon.io/v3/snapshot/options/${underlying}/${encodeURIComponent(occ)}?apiKey=${key}`;
const r1 = await fetch(u1);
const j1 = await r1.json().catch(() => ({}));
const z1 = Array.isArray(j1.results) ? j1.results[0] : j1.results;

const m = occ.match(/^O:[A-Z]+(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/i);
let expiry = "2026-04-01";
let strike = 247.5;
let type = "call";
if (m) {
  expiry = `20${m[1]}-${m[2]}-${m[3]}`;
  strike = Number(m[5]) / 1000;
  type = m[4].toUpperCase() === "P" ? "put" : "call";
}

const u2 = `https://api.polygon.io/v3/snapshot/options/${underlying}?contract_type=${type}&expiration_date.gte=${expiry}&expiration_date.lte=${expiry}&strike_price.gte=${strike}&strike_price.lte=${strike}&limit=50&apiKey=${key}`;
const r2 = await fetch(u2);
const j2 = await r2.json().catch(() => ({}));
const arr = Array.isArray(j2.results) ? j2.results : [];
const row = arr.find((x) => String(x?.details?.ticker ?? "").toUpperCase() === occ.toUpperCase()) ?? arr[0];

const out = {
  single: {
    status: r1.status,
    hasResult: !!z1,
    ticker: z1?.details?.ticker ?? null,
    last_quote: z1?.last_quote ?? null,
    last_trade: z1?.last_trade ?? null,
    day: z1?.day ?? null,
  },
  chain: {
    status: r2.status,
    count: arr.length,
    ticker: row?.details?.ticker ?? null,
    last_quote: row?.last_quote ?? null,
    last_trade: row?.last_trade ?? null,
    day: row?.day ?? null,
  },
};

console.log(JSON.stringify(out, null, 2));
