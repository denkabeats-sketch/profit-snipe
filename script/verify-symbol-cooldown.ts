import assert from "node:assert/strict";
import {
  parseSymbolAlertCooldownMs,
  DEFAULT_SYMBOL_ALERT_COOLDOWN_MS,
} from "../shared/symbol-alert-cooldown";

assert.equal(parseSymbolAlertCooldownMs(undefined), DEFAULT_SYMBOL_ALERT_COOLDOWN_MS);
assert.equal(parseSymbolAlertCooldownMs(""), DEFAULT_SYMBOL_ALERT_COOLDOWN_MS);
assert.equal(parseSymbolAlertCooldownMs("3600000"), 3600000);
assert.equal(parseSymbolAlertCooldownMs("1800000"), 1800000);

let warned = false;
const origWarn = console.warn;
console.warn = (...args: unknown[]) => {
  warned = true;
  origWarn(...args);
};
assert.equal(parseSymbolAlertCooldownMs("not-a-number"), DEFAULT_SYMBOL_ALERT_COOLDOWN_MS);
assert.equal(warned, true);
console.warn = origWarn;

console.log("verify-symbol-cooldown: OK");
