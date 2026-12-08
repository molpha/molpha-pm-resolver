import Link from "next/link";
import { LandingNav } from "@/components/layout/landing-nav";
import { Wordmark } from "@/components/ui/wordmark";
import { MOLPHA_LINKS } from "@/lib/links";

/** Landing: what the resolver does. Static, no wallet or chain reads. */
export default function Home() {
  return (
    <div
      className="min-h-screen flex flex-col bg-bg"
      style={{ backgroundImage: "radial-gradient(ellipse 90% 60% at 70% -10%, var(--glow), transparent 70%)" }}
    >
      <LandingNav />

      <section className="px-[16px] md:px-[48px] pt-[64px] md:pt-[104px] pb-[56px] max-w-[1100px] mx-auto w-full">
        <div className="inline-flex items-center gap-[8px] font-mono text-[10px] tracking-[0.12em] uppercase text-muted border border-line rounded-full px-[12px] py-[5px] mb-[28px]">
          <span className="w-[6px] h-[6px] rounded-full bg-yes" />
          pm-AMM · Molpha · Solana devnet
        </div>

        <h1 className="text-[36px] md:text-[60px] leading-[1.04] tracking-[-0.03em] text-text-hi font-medium max-w-[20ch]">
          Prediction markets that settle on <span className="text-accent">signed data</span>, not on a person.
        </h1>

        <p className="mt-[24px] text-[15px] md:text-[17px] leading-[1.6] text-text-dim max-w-[66ch]">
          Each market binds one data point when it is created: a Hyperliquid candle close, funding payment or open
          interest, a stablecoin&apos;s supply, a CPI release, an FOMC decision, a Treasury yield or SOFR. Once the value is out, Molpha nodes fetch it and
          sign it. Anyone can submit that attestation, and the resolver
          program, which owns the pm-AMM market, checks the source, the signatures, the timestamp and the rule
          before it settles YES or NO.
        </p>

        <div className="mt-[36px] flex flex-wrap items-center gap-[12px]">
          <Link
            href="/markets"
            className="px-[18px] py-[11px] bg-accent text-bg rounded-md font-mono text-[13px] tracking-[0.03em] font-medium hover:opacity-90 transition-all duration-[120ms]"
          >
            Open markets →
          </Link>
          <Link
            href="/create"
            className="px-[18px] py-[11px] border border-line-2 text-text-hi rounded-md font-mono text-[13px] tracking-[0.03em] hover:bg-surface transition-all duration-[120ms]"
          >
            Create a market
          </Link>
        </div>
      </section>

      <section className="px-[16px] md:px-[48px] pb-[88px] max-w-[1100px] mx-auto w-full">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-[1px] bg-line border border-line rounded-xl overflow-hidden">
          <Step
            tag="01 — Create"
            title="Bind the source"
            body="One transaction stores the source and the rule in a binding and creates the pm-AMM market with the resolver's PDA as its authority. From then on its terms are fixed, and no key can settle it before its fallback time."
          />
          <Step
            tag="02 — Trade"
            title="pm-AMM until the close"
            body="Trading, liquidity and redemption are pm-AMM's own. Trading stops before the data point is fixed or published; the outcome is not known to anyone before that."
          />
          <Step
            tag="03 — Settle"
            title="Any keeper, one check"
            body="After the close, a keeper pays for one Molpha round and submits it. The program verifies the attestation on chain and resolves. Only if nobody does for a day (three for macro and rates) can the market's fallback key settle it, either way. The creator picks that key; by default, their own wallet."
          />
        </div>
      </section>

      <footer className="mt-auto border-t border-line px-[16px] md:px-[48px] py-[28px]">
        <div className="max-w-[1100px] mx-auto w-full flex flex-wrap items-center justify-between gap-[16px] font-mono text-[11px] text-muted tracking-[0.03em]">
          <a href={MOLPHA_LINKS.site} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-[12px] hover:opacity-90">
            <Wordmark size={14} tone="light" />
          </a>
          <nav className="flex flex-wrap items-center gap-[18px]">
            {(
              [
                ["molpha.io", MOLPHA_LINKS.site],
                ["Docs", MOLPHA_LINKS.docs],
                ["GitHub", MOLPHA_LINKS.repo],
                ["X", MOLPHA_LINKS.x],
              ] as const
            ).map(([label, href]) => (
              <a key={label} href={href} target="_blank" rel="noopener noreferrer" className="hover:text-text-hi transition-all duration-[120ms]">
                {label} ↗
              </a>
            ))}
          </nav>
          <span>
            Devnet · trading UI forked from{" "}
            <a
              href="https://github.com/sparkfun-labs/pm-amm"
              target="_blank"
              rel="noopener noreferrer"
              className="hover:text-text-hi"
            >
              pm-AMM
            </a>{" "}
            (MIT)
          </span>
        </div>
      </footer>
    </div>
  );
}

function Step({ tag, title, body }: { tag: string; title: string; body: string }) {
  return (
    <div className="bg-bg p-[24px] md:p-[28px] flex flex-col gap-[10px]">
      <div className="font-mono text-[10px] tracking-[0.1em] uppercase text-muted">{tag}</div>
      <div className="text-[19px] tracking-[-0.01em] text-text-hi">{title}</div>
      <p className="text-[13px] leading-[1.6] text-text-dim">{body}</p>
    </div>
  );
}
