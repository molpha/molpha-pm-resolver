"use client";

import { useRouter } from "next/navigation";
import { StatusBadge } from "@/components/ui/status-badge";
import { Sparkline } from "@/components/ui/sparkline";
import { Countdown } from "@/components/ui/countdown";
import { formatAmount, poolValue } from "@pm-amm/sdk/math";
import { findToken } from "@/lib/tokens";
import type { MarketData } from "@/hooks/use-markets";

/** A row of the market feed (resolver-bound standalone markets only). */
export type FeedItem = { kind: "market"; market: MarketData };

type Status = "active" | "expiring" | "resolved-yes" | "resolved-no";

function getMarketStatus(m: MarketData): Status {
  if (m.resolved) return m.winningSide === 1 ? "resolved-yes" : "resolved-no";
  const remaining = m.endTs - Math.floor(Date.now() / 1000);
  if (remaining <= 86400) return "expiring";
  return "active";
}

interface MarketTableProps {
  items: FeedItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  priceHistories?: Map<string, number[]>;
}

/** Phones: market, probability, expiry, status. From md: trend and TVL too. */
export const GRID_COLS = "grid-cols-[1fr_64px_58px_44px] md:grid-cols-[1fr_60px_160px_80px_72px_60px]";

export function MarketTable({ items, selectedId, onSelect, priceHistories }: MarketTableProps) {
  const router = useRouter();

  return (
    <div className="flex-1 min-w-0 flex flex-col overflow-x-auto">
      {/* Header */}
      <div
        className={[
          "grid gap-[8px] md:gap-[12px] px-[16px] md:px-[24px] py-[10px]",
          "border-b border-line",
          "font-mono text-[10px] text-muted uppercase tracking-[0.08em]",
          GRID_COLS,
        ].join(" ")}
      >
        <div>Market</div>
        <div className="hidden md:block">Trend</div>
        <div className="text-center">
          <span className="md:hidden">Yes</span>
          <span className="hidden md:inline">Probability</span>
        </div>
        <div className="hidden md:block text-right">TVL</div>
        <div className="text-right">Expires</div>
        <div className="text-right">Status</div>
      </div>

      {/* Rows */}
      {items.map((item) => {
        if (item.kind === "market") {
          const m = item.market;
          const status = getMarketStatus(m);
          const isResolved = m.resolved;
          const isSelected = selectedId === m.publicKey;
          const pv = m.lEff > 0 ? poolValue(m.price, m.lEff) : 0;
          const tk = findToken(m.collateralMint);
          const yesP = Math.round(m.price * 100);
          const noP = 100 - yesP;

          return (
            <div
              key={m.publicKey}
              // The detail panel only exists from xl up; narrower screens open the market's page.
              onClick={() =>
                window.matchMedia("(min-width: 1280px)").matches ? onSelect(m.publicKey) : router.push(`/market/${m.marketId}`)
              }
              onDoubleClick={() => router.push(`/market/${m.marketId}`)}
              className={[
                "grid gap-[8px] md:gap-[12px] px-[16px] md:px-[24px] items-center",
                "border-b border-line font-mono text-[12px]",
                "cursor-pointer relative transition-all duration-[120ms]",
                "min-h-[var(--row)] py-[8px] md:py-0 md:h-[var(--row)]",
                isSelected ? "bg-surface" : "hover:bg-surface",
                isResolved ? "opacity-55 hover:opacity-100" : "",
                GRID_COLS,
              ].join(" ")}
            >
              {isSelected && <div className="absolute left-0 top-0 bottom-0 w-[2px] bg-accent" />}

              <div className="min-w-0 font-sans text-[13px] text-text-hi tracking-[-0.005em] line-clamp-2 md:truncate">
                {m.name}
              </div>

              <div className="hidden md:block">
                <Sparkline
                  points={priceHistories?.get(m.publicKey) ?? [m.price, m.price]}
                  color={m.price >= 0.5 ? "var(--yes)" : "var(--no)"}
                  width={48}
                  height={18}
                />
              </div>

              <div className="flex items-center gap-[6px]">
                <span className="text-yes text-[11px] tnum w-[32px] text-right">{yesP}%</span>
                <div className="flex-1 h-[2px] bg-no/20 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-yes rounded-full transition-all duration-[300ms]"
                    style={{ width: `${yesP}%` }}
                  />
                </div>
                <span className="hidden md:inline text-no text-[11px] tnum w-[32px]">{noP}%</span>
              </div>

              <div className="hidden md:block text-right tnum text-text">
                {formatAmount(pv, tk?.decimals ?? 6, { symbol: tk?.symbol ?? "" })}
              </div>
              <div className="text-right text-[11px]">
                <Countdown endTs={m.endTs} />
              </div>
              <div className="text-right">
                <StatusBadge variant={status} />
              </div>
            </div>
          );
        }

        return null;
      })}
    </div>
  );
}
