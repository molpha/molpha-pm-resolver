"use client";

import { useState, useMemo } from "react";
import { StatusBar } from "@/components/layout/status-bar";
import { GRID_COLS, MarketTable, type FeedItem } from "@/components/market-table";
import { MarketDetailPanel } from "@/components/market-detail-panel";
import { useMarkets, type MarketData } from "@/hooks/use-markets";
import { useUserPositions } from "@/hooks/use-user-positions";
import { usePriceRecorder } from "@/hooks/use-price-recorder";
import { usePriceHistories } from "@/hooks/use-price-histories";
import { PortfolioPanel } from "@/components/portfolio-panel";
import { poolValue } from "@pm-amm/sdk/math";
import Link from "next/link";

type Filter = "all" | "active" | "expiring" | "resolved" | "positions";
type Sort = "tvl" | "expiry" | "newest";

export default function Markets() {
  const { data: markets, isLoading, error } = useMarkets();
  const { data: userPositions } = useUserPositions(markets);
  usePriceRecorder(markets);
  const priceHistories = usePriceHistories(markets);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<Sort>("tvl");

  /** The feed: resolver-bound markets, active ones first. */
  const feedItems: FeedItem[] = useMemo(() => {
    if (!markets) return [];
    const now = Math.floor(Date.now() / 1000);
    let result = markets.filter((m) => !m.group);

    if (filter === "active") result = result.filter((m) => !m.resolved && m.endTs > now);
    else if (filter === "resolved") result = result.filter((m) => m.resolved);
    else if (filter === "expiring")
      result = result.filter((m) => !m.resolved && m.endTs - now > 0 && m.endTs - now < 86400);
    else if (filter === "positions") result = result.filter((m) => userPositions?.has(m.publicKey) ?? false);

    const isActive = (m: MarketData) => !m.resolved && m.endTs > now;
    const cmp = (a: MarketData, b: MarketData): number => {
      if (sort === "tvl") return itemTvl(b) - itemTvl(a);
      if (sort === "expiry") return a.endTs - b.endTs;
      return b.startTs - a.startTs;
    };
    const active = result.filter(isActive).sort(cmp);
    const inactive = result.filter((m) => !isActive(m)).sort(cmp);
    return [...active, ...inactive].map((market): FeedItem => ({ kind: "market", market }));
  }, [markets, filter, sort, userPositions]);

  const selectedMarket =
    selectedId === null ? null : (markets?.find((m) => m.publicKey === selectedId) ?? null);
  const positionCount = userPositions?.size ?? 0;

  const now = Math.floor(Date.now() / 1000);
  const totalCount = markets?.length ?? 0;
  const activeCount = markets?.filter((m) => !m.resolved && m.endTs > now).length ?? 0;
  const resolvedCount = markets?.filter((m) => m.resolved).length ?? 0;

  const filters: { key: Filter; label: string; count?: number }[] = [
    { key: "all", label: "All", count: totalCount },
    { key: "active", label: "Active", count: activeCount },
    { key: "expiring", label: "<24h" },
    { key: "resolved", label: "Resolved", count: resolvedCount },
    { key: "positions", label: "My bets", count: positionCount || undefined },
  ];

  const sorts: { key: Sort; label: string }[] = [
    { key: "tvl", label: "TVL" },
    { key: "expiry", label: "Expiry" },
    { key: "newest", label: "New" },
  ];

  return (
    <>
      <StatusBar />
      <div className="grid min-h-[calc(100vh-38px)] grid-cols-1 xl:grid-cols-[1fr_300px]">
        <main className="flex flex-col min-w-0">
          {/* Toolbar */}
          <div className="flex items-center justify-between px-[16px] md:px-[24px] py-[12px] border-b border-line font-mono text-[11px] tracking-[0.05em] gap-[12px] flex-wrap">
            <div className="flex gap-[4px] max-w-full overflow-x-auto">
              {filters.map((f) => (
                <button
                  key={f.key}
                  onClick={() => setFilter(f.key)}
                  className={[
                    "px-[10px] py-[4px] rounded-sm border cursor-pointer whitespace-nowrap",
                    "transition-all duration-[120ms] uppercase",
                    filter === f.key
                      ? "text-text-hi border-line-2 bg-surface"
                      : "text-muted border-transparent hover:text-text-hi",
                  ].join(" ")}
                >
                  {f.label}
                  {f.count !== undefined && f.count > 0 && (
                    <span className="ml-[4px] text-muted text-[10px]">{f.count}</span>
                  )}
                </button>
              ))}
            </div>

            <div className="flex gap-[8px] items-center">
              <div className="flex gap-[2px] border border-line rounded-sm">
                {sorts.map((s) => (
                  <button
                    key={s.key}
                    onClick={() => setSort(s.key)}
                    className={[
                      "px-[8px] py-[3px] text-[10px] cursor-pointer transition-all duration-[120ms]",
                      sort === s.key ? "text-text-hi bg-surface" : "text-muted hover:text-text-hi",
                    ].join(" ")}
                  >
                    {s.label}
                  </button>
                ))}
              </div>

              <Link href="/create">
                <button className="px-[10px] py-[4px] bg-text-hi text-bg border border-text-hi rounded-sm font-mono text-[11px] tracking-[0.03em] font-medium cursor-pointer">
                  + NEW
                </button>
              </Link>
            </div>
          </div>

          {/* Loading skeleton */}
          {isLoading && (
            <div className="flex-1 min-w-0 flex flex-col">
              {Array.from({ length: 5 }).map((_, i) => (
                <div
                  key={i}
                  className={`grid gap-[8px] md:gap-[12px] px-[16px] md:px-[24px] py-[12px] border-b border-line ${GRID_COLS}`}
                >
                  {Array.from({ length: 6 }).map((_, j) => (
                    <div
                      key={j}
                      className={`h-[14px] animate-pulse rounded-sm bg-surface border border-line ${j === 1 || j === 3 ? "hidden md:block" : ""}`}
                    />
                  ))}
                </div>
              ))}
            </div>
          )}

          {error && (
            <div className="p-[24px] text-no font-mono text-[12px]">
              Error: {(error as Error).message}
            </div>
          )}

          {feedItems.length > 0 && (
            <MarketTable
              items={feedItems}
              selectedId={selectedId}
              onSelect={setSelectedId}
              priceHistories={priceHistories}
            />
          )}

          {!isLoading && !error && feedItems.length === 0 && (
            <div className="flex-1 flex flex-col items-center justify-center gap-[12px] p-[48px]">
              <div className="text-[11px] text-muted font-mono uppercase tracking-[0.05em]">
                {filter === "positions" ? "No positions found" : "No markets yet"}
              </div>
              <Link href="/create">
                <button className="px-[14px] py-[6px] bg-text-hi text-bg border border-text-hi rounded-sm font-mono text-[11px] tracking-[0.03em] font-medium cursor-pointer">
                  + CREATE MARKET
                </button>
              </Link>
            </div>
          )}
        </main>

        {selectedMarket ? <MarketDetailPanel market={selectedMarket} /> : <PortfolioPanel />}
      </div>
    </>
  );
}

/** Pool value of a standalone market for the TVL sort. */
function itemTvl(m: { lEff: number; price: number }): number {
  return m.lEff > 0 ? poolValue(m.price, m.lEff) : 0;
}
