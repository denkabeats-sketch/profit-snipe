/**
 * Pricing utilities for displaying real Schwab data with proper debit/credit handling
 */

export interface PricingData {
  premium: number;
  bidPrice?: number | null;
  askPrice?: number | null;
  markPrice?: number | null;
  fillPrice?: number | null;
  expectedPrice?: number | null;
  tradeType: "BUY" | "SELL";
}

export interface TradeType {
  type: "DEBIT" | "CREDIT";
  displayPrice: number;
}

/**
 * Determines if a trade is a debit or credit and returns proper display values
 * Debit = money paid (always positive display)
 * Credit = money received (always positive display)
 */
export function getTradeType(pricing: PricingData): TradeType {
  const displayPrice = Math.abs(Number(pricing.premium));
  
  // BUY trades are debits (paying money)
  // SELL trades are credits (receiving money)
  const type = pricing.tradeType === "BUY" ? "DEBIT" : "CREDIT";
  
  return {
    type,
    displayPrice,
  };
}

/**
 * Gets the realistic fill price based on Schwab bid/ask data
 */
export function getRealisticFillPrice(pricing: PricingData): number {
  // If we have actual fill data, use it
  if (pricing.fillPrice && Number.isFinite(pricing.fillPrice)) {
    return Number(pricing.fillPrice);
  }
  
  // For BUY orders, use ask price (what we pay)
  if (pricing.tradeType === "BUY") {
    if (pricing.askPrice && Number.isFinite(pricing.askPrice)) {
      return Number(pricing.askPrice);
    }
  }
  
  // For SELL orders, use bid price (what we receive)
  if (pricing.tradeType === "SELL") {
    if (pricing.bidPrice && Number.isFinite(pricing.bidPrice)) {
      return Number(pricing.bidPrice);
    }
  }
  
  // Fallback to mark price if available
  if (pricing.markPrice && Number.isFinite(pricing.markPrice)) {
    return Number(pricing.markPrice);
  }
  
  // Final fallback to premium (shouldn't happen with proper data)
  return Math.abs(Number(pricing.premium));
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
  type: "DEBIT" | "CREDIT";
} {
  const tradeType = getTradeType(pricing);
  const realisticPrice = getRealisticFillPrice(pricing);
  
  return {
    label: tradeType.type,
    price: `$${realisticPrice.toFixed(2)}`,
    type: tradeType.type,
  };
}

/**
 * Creates debug pricing information panel
 */
export function createPricingDebugInfo(pricing: PricingData): Record<string, string | number | null> {
  const midPrice = getMidPrice(pricing);
  const realisticPrice = getRealisticFillPrice(pricing);
  const slippage = calculateSlippage(pricing);
  
  return {
    premium: pricing.premium,
    bidPrice: pricing.bidPrice ?? null,
    askPrice: pricing.askPrice ?? null,
    markPrice: pricing.markPrice ?? null,
    midPrice,
    fillPrice: pricing.fillPrice ?? null,
    expectedPrice: pricing.expectedPrice ?? null,
    realisticPrice,
    slippage,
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
  // Priority: fillPrice > bid/ask based on tradeType > markPrice > premium
  if (pricing.fillPrice && Number.isFinite(pricing.fillPrice)) {
    return Number(pricing.fillPrice);
  }
  
  if (pricing.tradeType === "BUY" && pricing.askPrice && Number.isFinite(pricing.askPrice)) {
    return Number(pricing.askPrice);
  }
  
  if (pricing.tradeType === "SELL" && pricing.bidPrice && Number.isFinite(pricing.bidPrice)) {
    return Number(pricing.bidPrice);
  }
  
  if (pricing.markPrice && Number.isFinite(pricing.markPrice)) {
    return Number(pricing.markPrice);
  }
  
  return Math.abs(Number(pricing.premium));
}
