/**
 * Catalog of every pre-entry variable the research engine may evaluate.
 *
 * Read-only metadata — nothing here is consulted by the scanner, filters, or ranking.
 * Adding a variable here does not change live behavior; it only makes it analyzable.
 */

export type VariableScope = "all" | "spread" | "booked";
export type VariableType = "numeric" | "boolean" | "categorical";

export type ResearchVariable = {
  /** Stable id used in API responses and interaction keys. */
  id: string;
  label: string;
  /** Primary DB column on option_trades (snake_case). */
  column: string;
  group: string;
  type: VariableType;
  scope: VariableScope;
  /** Human-readable description for the dashboard. */
  description?: string;
};

export const RESEARCH_VARIABLES: ResearchVariable[] = [
  // ── Long-leg greeks ──────────────────────────────────────────────────────
  { id: "leg_delta", column: "leg_delta", label: "Delta", group: "Greeks", type: "numeric", scope: "all", description: "Long-leg delta at emit" },
  { id: "leg_gamma", column: "leg_gamma", label: "Gamma", group: "Greeks", type: "numeric", scope: "all" },
  { id: "leg_theta", column: "leg_theta", label: "Theta", group: "Greeks", type: "numeric", scope: "all" },
  { id: "leg_vega", column: "leg_vega", label: "Vega", group: "Greeks", type: "numeric", scope: "all" },
  { id: "leg_rho", column: "leg_rho", label: "Rho", group: "Greeks", type: "numeric", scope: "all" },

  // ── Microstructure ───────────────────────────────────────────────────────
  { id: "leg_spread", column: "leg_spread", label: "Bid/Ask Spread", group: "Microstructure", type: "numeric", scope: "all" },
  { id: "leg_spread_pct", column: "leg_spread_pct", label: "Spread %", group: "Microstructure", type: "numeric", scope: "all" },
  { id: "leg_bid", column: "leg_bid", label: "Bid", group: "Microstructure", type: "numeric", scope: "all" },
  { id: "leg_ask", column: "leg_ask", label: "Ask", group: "Microstructure", type: "numeric", scope: "all" },
  { id: "scan_book_depth", column: "scan_book_depth", label: "Book Depth", group: "Microstructure", type: "numeric", scope: "booked" },

  // ── VIX regime ───────────────────────────────────────────────────────────
  { id: "vix_level", column: "vix_level", label: "VIX Level", group: "Volatility Regime", type: "numeric", scope: "all" },
  { id: "vix_change_1d", column: "vix_change_1d", label: "VIX 1d Change", group: "Volatility Regime", type: "numeric", scope: "all" },
  { id: "vix_change_5d", column: "vix_change_5d", label: "VIX 5d Change", group: "Volatility Regime", type: "numeric", scope: "all" },
  { id: "implied_volatility", column: "implied_volatility", label: "IV", group: "Volatility Regime", type: "numeric", scope: "all" },

  // ── Rank components ──────────────────────────────────────────────────────
  { id: "rank_score", column: "rank_score", label: "Rank Score", group: "Ranking", type: "numeric", scope: "all" },
  { id: "rank_gamma_score", column: "rank_gamma_score", label: "Rank Gamma Score", group: "Ranking", type: "numeric", scope: "all" },
  { id: "rank_filter_score", column: "rank_filter_score", label: "Rank Filter Score", group: "Ranking", type: "numeric", scope: "all" },
  { id: "rank_notional_score", column: "rank_notional_score", label: "Rank Notional Score", group: "Ranking", type: "numeric", scope: "all" },
  { id: "rank_vol_oi_score", column: "rank_vol_oi_score", label: "Rank Vol/OI Score", group: "Ranking", type: "numeric", scope: "all" },
  { id: "rank_orb_score", column: "rank_orb_score", label: "Rank ORB Score", group: "Ranking", type: "numeric", scope: "all" },
  { id: "rank_time_score", column: "rank_time_score", label: "Rank Time Score", group: "Ranking", type: "numeric", scope: "all" },

  // ── Filter margins ───────────────────────────────────────────────────────
  { id: "gamma_margin", column: "gamma_margin", label: "Gamma Margin", group: "Filter Margins", type: "numeric", scope: "all" },
  { id: "vol_oi_margin", column: "vol_oi_margin", label: "Vol/OI Margin", group: "Filter Margins", type: "numeric", scope: "all" },
  { id: "notional_margin", column: "notional_margin", label: "Notional Margin", group: "Filter Margins", type: "numeric", scope: "all" },
  { id: "orb_extension_margin", column: "orb_extension_margin", label: "ORB Extension Margin", group: "Filter Margins", type: "numeric", scope: "all" },
  { id: "filter_hits", column: "filter_hits", label: "Filter Hits", group: "Filter Margins", type: "numeric", scope: "all" },

  // ── ORB structure ────────────────────────────────────────────────────────
  { id: "orb_width", column: "orb_width", label: "ORB Width", group: "ORB", type: "numeric", scope: "all" },
  { id: "orb_width_pct", column: "orb_width_pct", label: "ORB Width %", group: "ORB", type: "numeric", scope: "all" },
  { id: "orb_volume", column: "orb_volume", label: "ORB Volume", group: "ORB", type: "numeric", scope: "all" },
  { id: "orb_touches_high", column: "orb_touches_high", label: "ORB Touches High", group: "ORB", type: "numeric", scope: "all" },
  { id: "orb_touches_low", column: "orb_touches_low", label: "ORB Touches Low", group: "ORB", type: "numeric", scope: "all" },
  { id: "breakout_bar_size_pct", column: "breakout_bar_size_pct", label: "Breakout Bar Size %", group: "ORB", type: "numeric", scope: "all" },
  { id: "breakout_bar_volume", column: "breakout_bar_volume", label: "Breakout Volume", group: "ORB", type: "numeric", scope: "all" },
  { id: "minutes_after_orb", column: "minutes_after_orb", label: "Minutes After ORB", group: "ORB", type: "numeric", scope: "all" },
  { id: "minutes_since_open_at_emit", column: "minutes_since_open_at_emit", label: "Minutes Since Open", group: "ORB", type: "numeric", scope: "all" },
  { id: "confirmation_bars_outside_orb", column: "confirmation_bars_outside_orb", label: "Confirmation Bars", group: "ORB", type: "numeric", scope: "all" },

  // ── Spread / short leg ───────────────────────────────────────────────────
  { id: "short_leg_delta", column: "short_leg_delta", label: "Short Delta", group: "Spread", type: "numeric", scope: "spread" },
  { id: "short_leg_iv", column: "short_leg_iv", label: "Short IV", group: "Spread", type: "numeric", scope: "spread" },
  { id: "spread_width", column: "spread_width", label: "Spread Width", group: "Spread", type: "numeric", scope: "spread" },
  { id: "spread_max_risk", column: "spread_max_risk", label: "Spread Max Risk", group: "Spread", type: "numeric", scope: "spread" },
  { id: "spread_net_debit_mid", column: "spread_net_debit_mid", label: "Net Debit (Mid)", group: "Spread", type: "numeric", scope: "spread" },

  // ── Pre-existing emit snapshot ───────────────────────────────────────────
  { id: "gamma", column: "gamma", label: "Gamma (emit)", group: "Emit Snapshot", type: "numeric", scope: "all" },
  { id: "premium", column: "premium", label: "Premium", group: "Emit Snapshot", type: "numeric", scope: "all" },
  { id: "volume", column: "volume", label: "Volume", group: "Emit Snapshot", type: "numeric", scope: "all" },
  { id: "open_interest", column: "open_interest", label: "Open Interest", group: "Emit Snapshot", type: "numeric", scope: "all" },
  { id: "scan_notional_usd", column: "scan_notional_usd", label: "Notional USD", group: "Emit Snapshot", type: "numeric", scope: "all" },
  { id: "leg_days_to_expiration", column: "leg_days_to_expiration", label: "DTE", group: "Emit Snapshot", type: "numeric", scope: "all" },

  // ── Derived / categorical ─────────────────────────────────────────────────
  { id: "symbol", column: "symbol", label: "Symbol", group: "Context", type: "categorical", scope: "all" },
  { id: "option_type", column: "option_type", label: "Call/Put", group: "Context", type: "categorical", scope: "all" },
  { id: "rank_label", column: "rank_label", label: "Rank Label", group: "Context", type: "categorical", scope: "all" },
  { id: "hour_et", column: "_hour_et", label: "Hour (ET)", group: "Context", type: "numeric", scope: "all", description: "Derived from alert timestamp" },
  { id: "weekday", column: "_weekday", label: "Weekday", group: "Context", type: "categorical", scope: "all", description: "Derived from alert timestamp" },
];

/** Pairs the interaction engine tests (Phase 20). */
export const RESEARCH_INTERACTION_PAIRS: Array<[string, string]> = [
  ["leg_delta", "vix_level"],
  ["leg_delta", "leg_spread_pct"],
  ["leg_theta", "minutes_since_open_at_emit"],
  ["leg_vega", "orb_width_pct"],
  ["leg_spread_pct", "leg_gamma"],
  ["vix_level", "orb_width_pct"],
  ["leg_delta", "scan_book_depth"],
  ["leg_delta", "vix_change_5d"],
  ["gamma_margin", "vix_level"],
  ["rank_score", "vix_change_5d"],
  ["orb_extension_margin", "breakout_bar_volume"],
  ["short_leg_delta", "spread_width"],
  ["leg_spread_pct", "scan_notional_usd"],
  ["minutes_after_orb", "confirmation_bars_outside_orb"],
  ["leg_theta", "vix_change_1d"],
];

export function variableById(id: string): ResearchVariable | undefined {
  return RESEARCH_VARIABLES.find((v) => v.id === id);
}
