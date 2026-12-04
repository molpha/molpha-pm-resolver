"use client";

import type { MarketData } from "@/hooks/use-markets";

/** No price history in this fork (upstream keeps it in Redis): sparklines fall back to the current price. */
 
export function usePriceHistories(_markets: MarketData[] | undefined): Map<string, number[]> | undefined {
  return undefined;
}
