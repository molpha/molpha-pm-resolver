"use client";

interface PricePoint {
  t: number;
  p: number;
}

/** No price history in this fork (upstream keeps it in Redis): always empty. */
 
export function usePriceHistory(_marketId: string | undefined): { data: PricePoint[]; isLoading: false } {
  return { data: [], isLoading: false };
}
