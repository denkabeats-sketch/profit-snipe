/** NYSE regular-session calendar (full holidays + 1:00 PM ET early closes). */

export type NyseSessionKind = "open" | "closed" | "early_close";

const RTH_OPEN_MINS = 9 * 60 + 30;
const RTH_CLOSE_MINS = 16 * 60;
const RTH_EARLY_CLOSE_MINS = 13 * 60;

function parseYmd(ymd: string): { y: number; m: number; d: number } | null {
  const m = String(ymd ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(d)) return null;
  return { y, m: mo, d };
}

function ymdFromParts(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function addCalendarDaysYmd(ymd: string, delta: number): string {
  const p = parseYmd(ymd);
  if (!p) return ymd;
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d) + delta * 86400000);
  return ymdFromParts(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

function weekdayIndexEt(ymd: string): number {
  const p = parseYmd(ymd);
  if (!p) return -1;
  return new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
}

function nthWeekdayOfMonth(y: number, month: number, weekday: number, n: number): string {
  let count = 0;
  for (let d = 1; d <= 31; d++) {
    const dt = new Date(Date.UTC(y, month - 1, d));
    if (dt.getUTCMonth() !== month - 1) break;
    if (dt.getUTCDay() === weekday) {
      count++;
      if (count === n) return ymdFromParts(y, month, d);
    }
  }
  return "";
}

function lastWeekdayOfMonth(y: number, month: number, weekday: number): string {
  let last = "";
  for (let d = 1; d <= 31; d++) {
    const dt = new Date(Date.UTC(y, month - 1, d));
    if (dt.getUTCMonth() !== month - 1) break;
    if (dt.getUTCDay() === weekday) last = ymdFromParts(y, month, d);
  }
  return last;
}

/** Gregorian Easter Sunday (Anonymous algorithm). */
function easterSundayYmd(y: number): string {
  const a = y % 19;
  const b = Math.floor(y / 100);
  const c = y % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return ymdFromParts(y, month, day);
}

/** Observed NYSE date when holiday falls on Sat → Fri, Sun → Mon. */
function observedFixedHoliday(y: number, month: number, day: number): string {
  const raw = ymdFromParts(y, month, day);
  const wd = weekdayIndexEt(raw);
  if (wd === 6) return addCalendarDaysYmd(raw, -1);
  if (wd === 0) return addCalendarDaysYmd(raw, 1);
  return raw;
}

function nyseFullHolidaysForYear(y: number): Set<string> {
  const out = new Set<string>();
  out.add(observedFixedHoliday(y, 1, 1));
  out.add(nthWeekdayOfMonth(y, 1, 1, 3));
  out.add(nthWeekdayOfMonth(y, 2, 1, 3));
  out.add(addCalendarDaysYmd(easterSundayYmd(y), -2));
  out.add(lastWeekdayOfMonth(y, 5, 1));
  out.add(observedFixedHoliday(y, 6, 19));
  out.add(observedFixedHoliday(y, 7, 4));
  out.add(nthWeekdayOfMonth(y, 9, 1, 1));
  out.add(nthWeekdayOfMonth(y, 11, 4, 4));
  out.add(observedFixedHoliday(y, 12, 25));
  return out;
}

function nyseEarlyCloseDaysForYear(y: number): Set<string> {
  const out = new Set<string>();
  const july4 = observedFixedHoliday(y, 7, 4);
  const july4Wd = weekdayIndexEt(july4);
  if (july4Wd >= 1 && july4Wd <= 5) {
    out.add(addCalendarDaysYmd(july4, -1));
  }
  const thanksgiving = nthWeekdayOfMonth(y, 11, 4, 4);
  if (thanksgiving) out.add(addCalendarDaysYmd(thanksgiving, 1));
  const christmas = observedFixedHoliday(y, 12, 25);
  const christmasWd = weekdayIndexEt(christmas);
  const christmasEve = ymdFromParts(y, 12, 24);
  const eveWd = weekdayIndexEt(christmasEve);
  if (eveWd >= 1 && eveWd <= 5 && christmasWd !== 1) {
    out.add(christmasEve);
  }
  return out;
}

const fullHolidayCache = new Map<number, Set<string>>();
const earlyCloseCache = new Map<number, Set<string>>();

function fullHolidays(y: number): Set<string> {
  let s = fullHolidayCache.get(y);
  if (!s) {
    s = nyseFullHolidaysForYear(y);
    fullHolidayCache.set(y, s);
  }
  return s;
}

function earlyCloses(y: number): Set<string> {
  let s = earlyCloseCache.get(y);
  if (!s) {
    s = nyseEarlyCloseDaysForYear(y);
    earlyCloseCache.set(y, s);
  }
  return s;
}

export function getNyseSessionKindForYmd(ymd: string): NyseSessionKind {
  const p = parseYmd(ymd);
  if (!p) return "closed";
  const wd = weekdayIndexEt(ymd);
  if (wd === 0 || wd === 6) return "closed";
  if (fullHolidays(p.y).has(ymd)) return "closed";
  if (earlyCloses(p.y).has(ymd)) return "early_close";
  return "open";
}

export function getNyseSessionCloseMinutes(ymd: string): number {
  return getNyseSessionKindForYmd(ymd) === "early_close" ? RTH_EARLY_CLOSE_MINS : RTH_CLOSE_MINS;
}

export function isNyseTradingDayYmd(ymd: string): boolean {
  return getNyseSessionKindForYmd(ymd) !== "closed";
}

export function previousNyseTradingDayYmd(fromYmd: string, maxLookback = 14): string {
  let cur = fromYmd;
  for (let i = 0; i < maxLookback; i++) {
    cur = addCalendarDaysYmd(cur, -1);
    if (isNyseTradingDayYmd(cur)) return cur;
  }
  return addCalendarDaysYmd(fromYmd, -1);
}

export function getEtClockParts(now: Date = new Date()): {
  ymd: string;
  weekday: string;
  hour: number;
  minute: number;
  second: number;
  totalMinutes: number;
  totalSeconds: number;
} {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const ymd = `${get("year")}-${get("month")}-${get("day")}`;
  const hour = parseInt(get("hour"), 10);
  const minute = parseInt(get("minute"), 10);
  const second = parseInt(get("second"), 10);
  return {
    ymd,
    weekday: get("weekday"),
    hour,
    minute,
    second,
    totalMinutes: hour * 60 + minute,
    totalSeconds: hour * 3600 + minute * 60 + second,
  };
}

/** Regular NYSE session 9:30 AM – 4:00 PM ET (1:00 PM on early-close days). */
export function isNyseRegularSessionOpen(now: Date = new Date()): boolean {
  const et = getEtClockParts(now);
  const kind = getNyseSessionKindForYmd(et.ymd);
  if (kind === "closed") return false;
  const closeMins = getNyseSessionCloseMinutes(et.ymd);
  return et.totalMinutes >= RTH_OPEN_MINS && et.totalMinutes < closeMins;
}

export function secondsUntilNyseSessionOpen(now: Date = new Date()): number {
  const et = getEtClockParts(now);
  const openSecs = 9 * 3600 + 30 * 60;
  if (isNyseTradingDayYmd(et.ymd) && et.totalSeconds < openSecs) {
    return openSecs - et.totalSeconds;
  }
  for (let daysAhead = 1; daysAhead <= 14; daysAhead++) {
    const ymd = addCalendarDaysYmd(et.ymd, daysAhead);
    if (isNyseTradingDayYmd(ymd)) {
      const secsLeftToday = 86400 - et.totalSeconds;
      return secsLeftToday + (daysAhead - 1) * 86400 + openSecs;
    }
  }
  return 0;
}

export function getNyseHolidayName(ymd: string): string | null {
  const p = parseYmd(ymd);
  if (!p) return null;
  const y = p.y;
  const holidays: Array<[string, string]> = [
    [observedFixedHoliday(y, 1, 1), "New Year's Day"],
    [nthWeekdayOfMonth(y, 1, 1, 3), "Martin Luther King Jr. Day"],
    [nthWeekdayOfMonth(y, 2, 1, 3), "Presidents' Day"],
    [addCalendarDaysYmd(easterSundayYmd(y), -2), "Good Friday"],
    [lastWeekdayOfMonth(y, 5, 1), "Memorial Day"],
    [observedFixedHoliday(y, 6, 19), "Juneteenth"],
    [observedFixedHoliday(y, 7, 4), "Independence Day"],
    [nthWeekdayOfMonth(y, 9, 1, 1), "Labor Day"],
    [nthWeekdayOfMonth(y, 11, 4, 4), "Thanksgiving"],
    [observedFixedHoliday(y, 12, 25), "Christmas"],
  ];
  for (const [d, name] of holidays) {
    if (d === ymd) return name;
  }
  if (earlyCloses(y).has(ymd)) return "Early close (1:00 PM ET)";
  return null;
}
