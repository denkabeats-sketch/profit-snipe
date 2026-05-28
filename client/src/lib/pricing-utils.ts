/**
 * Pricing utilities for displaying user-friendly alert pricing.
 */

export interface PricingData {
  premium: number;
  /** Debit-spread net entry — when set, overrides long-leg bid/ask for display. */
  spreadNetDebit?: number | null;
  bidPrice?: number | null;
  askPrice?: number | null;
  markPrice?: number | null;
  fillPrice?: number | null;
  expectedPrice?: number | null;
  tradeType: "BUY" | "SELL";
}

export interface AlertPriceDisplay {
  label: "Premium";
  displayPrice: number;
}

export function normalizeAlertPrice(value: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.abs(n);
}

/**
 * Unified alert pricing display: always show positive premium values to users.
 */
export function getAlertPriceDisplay(pricing: PricingData): AlertPriceDisplay {
  return {
    label: "Premium",
    displayPrice: normalizeAlertPrice(pricing.premium),
  };
}

/**
 * Gets the realistic fill price based on Schwab bid/ask data
 */
export function getRealisticFillPrice(pricing: PricingData): number {
  if (
    pricing.spreadNetDebit != null &&
    Number.isFinite(Number(pricing.spreadNetDebit)) &&
    Number(pricing.spreadNetDebit) > 0
  ) {
    return normalizeAlertPrice(Number(pricing.spreadNetDebit));
  }

  // If we have actual fill data, use it
  if (pricing.fillPrice && Number.isFinite(pricing.fillPrice)) {
    return normalizeAlertPrice(Number(pricing.fillPrice));
  }
  
  // For BUY orders, use ask price (what we pay)
  if (pricing.tradeType === "BUY") {
    if (pricing.askPrice && Number.isFinite(pricing.askPrice)) {
      return normalizeAlertPrice(Number(pricing.askPrice));
    }
  }
  
  // For SELL orders, use bid price (what we receive)
  if (pricing.tradeType === "SELL") {
    if (pricing.bidPrice && Number.isFinite(pricing.bidPrice)) {
      return normalizeAlertPrice(Number(pricing.bidPrice));
    }
  }
  
  // Fallback to mark price if available
  if (pricing.markPrice && Number.isFinite(pricing.markPrice)) {
    return normalizeAlertPrice(Number(pricing.markPrice));
  }
  
  // Final fallback to premium (shouldn't happen with proper data)
  return normalizeAlertPrice(Number(pricing.premium));
}

/**
 * Calculates mid price for reference only (not for execution)
 */
export function getMidPrice(pricing: PricingData): number | null {
  if (!pricing.bidPrice || !pricing.askPrice) return null;
  if (!Number.isFinite(pricing.bidPrice) || !Number.isFinite(pricing.askPrice)) return null;
  
  return (Number(pricing.bidPrice) + Number(pricing.askPrice)) / 2;
}

/**
 * Calculates slippage if expected and fill prices are available
 */
export function calculateSlippage(pricing: PricingData): number | null {
  if (!pricing.expectedPrice || !pricing.fillPrice) return null;
  if (!Number.isFinite(pricing.expectedPrice) || !Number.isFinite(pricing.fillPrice)) return null;
  
  return Number(pricing.fillPrice) - Number(pricing.expectedPrice);
}

/**
 * Formats price display with proper debit/credit labeling
 */
export function formatPriceDisplay(pricing: PricingData): {
  label: string;
  price: string;
  type: "BUY" | "SELL";
} {
  const alertPrice = getAlertPriceDisplay(pricing);
  const realisticPrice = getRealisticFillPrice(pricing);
  
  return {
    label: alertPrice.label,
    price: `$${realisticPrice.toFixed(2)}`,
    type: pricing.tradeType,
  };
}

/**
 * Creates debug pricing information panel
 */
export interface PricingDebugInfo {
  premium: number;
  bidPrice: number | null;
  askPrice: number | null;
  markPrice: number | null;
  midPrice: number | null;
  fillPrice: number | null;
  expectedPrice: number | null;
  realisticPrice: number;
  slippage: number | null;
  tradeType: "BUY" | "SELL";
}

export function createPricingDebugInfo(pricing: PricingData): PricingDebugInfo {
  const midPrice = getMidPrice(pricing);
  const realisticPrice = getRealisticFillPrice(pricing);
  const slippage = calculateSlippage(pricing);
  const toNum = (v: number | null | undefined): number | null =>
    v != null && Number.isFinite(Number(v)) ? Number(v) : null;

  return {
    premium: Number(pricing.premium) || 0,
    bidPrice: toNum(pricing.bidPrice),
    askPrice: toNum(pricing.askPrice),
    markPrice: toNum(pricing.markPrice),
    midPrice: toNum(midPrice),
    fillPrice: toNum(pricing.fillPrice),
    expectedPrice: toNum(pricing.expectedPrice),
    realisticPrice: Number(realisticPrice) || 0,
    slippage: toNum(slippage),
    tradeType: pricing.tradeType,
  };
}

/**
 * Determines if pricing data is complete and reliable
 */
export function hasCompletePricingData(pricing: PricingData): boolean {
  return !!(
    pricing.bidPrice &&
    pricing.askPrice &&
    Number.isFinite(pricing.bidPrice) &&
    Number.isFinite(pricing.askPrice)
  );
}

/**
 * Gets the best available price for display priority
 */
export function getBestDisplayPrice(pricing: PricingData): number {
  if (
    pricing.spreadNetDebit != null &&
    Number.isFinite(Number(pricing.spreadNetDebit)) &&
    Number(pricing.spreadNetDebit) > 0
  ) {
    return normalizeAlertPrice(Number(pricing.spreadNetDebit));
  }

  // Priority: fillPrice > bid/ask based on tradeType > markPrice > premium
  if (pricing.fillPrice && Number.isFinite(pricing.fillPrice)) {
    return normalizeAlertPrice(Number(pricing.fillPrice));
  }
  
  if (pricing.tradeType === "BUY" && pricing.askPrice && Number.isFinite(pricing.askPrice)) {
    return normalizeAlertPrice(Number(pricing.askPrice));
  }
  
  if (pricing.tradeType === "SELL" && pricing.bidPrice && Number.isFinite(pricing.bidPrice)) {
    return normalizeAlertPrice(Number(pricing.bidPrice));
  }
  
  if (pricing.markPrice && Number.isFinite(pricing.markPrice)) {
    return normalizeAlertPrice(Number(pricing.markPrice));
  }
  
  return normalizeAlertPrice(Number(pricing.premium));
}
