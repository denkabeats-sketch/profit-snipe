/** Default minimum gap between live alerts for the same underlying symbol (any strike/expiry). */
/** Default gap between same symbol+direction alerts (was 60m — too sparse for $1.5k deploy). */
export const DEFAULT_SYMBOL_ALERT_COOLDOWN_MS = 20 * 60 * 1000;

const MIN_MS = 60 * 1000;
const MAX_MS = 24 * 60 * 60 * 1000;

export function parseSymbolAlertCooldownMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_SYMBOL_ALERT_COOLDOWN_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < MIN_MS || n > MAX_MS) {
    console.warn(
      `[symbol-alert-cooldown] SYMBOL_ALERT_COOLDOWN_MS invalid (${JSON.stringify(raw)}); using default ${DEFAULT_SYMBOL_ALERT_COOLDOWN_MS}ms`,
    );
    return DEFAULT_SYMBOL_ALERT_COOLDOWN_MS;
  }
  return Math.floor(n);
}

export function getSymbolAlertCooldownMs(): number {
  return parseSymbolAlertCooldownMs(process.env.SYMBOL_ALERT_COOLDOWN_MS);
}
