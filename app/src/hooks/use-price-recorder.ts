"use client";

import type { MarketData } from "@/hooks/use-markets";

/**
 * Upstream records price snapshots to Redis through /api/price-snap. This fork has no server
 * storage, so there is nothing to record: charts show the current price only.
 */
 
export function usePriceRecorder(_markets: MarketData[] | undefined) {}
