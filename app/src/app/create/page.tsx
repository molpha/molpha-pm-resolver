"use client";

/**
 * /create: two tabs on one form. "Ask the agent" (default) drafts a market from a question and shows
 * what the agent can build; "Build it yourself" is the full form. Both write the same state, so a
 * draft opens in the builder as is. `?mode=manual` opens the builder.
 */
import { Suspense } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { StatusBar } from "@/components/layout/status-bar";
import { AgentMode } from "@/components/create/agent-mode";
import { ManualBuilder } from "@/components/create/manual-builder";
import { CreateActions, OnChainRows } from "@/components/create/parts";
import { useCreateForm } from "@/components/create/use-create-form";
import type { TemplateId } from "@/lib/resolver/catalog/rules";

type Mode = "agent" | "manual";

export default function CreateMarketPage() {
  return (
    <>
      <StatusBar />
      <Suspense>
        <CreatePage />
      </Suspense>
    </>
  );
}

function CreatePage() {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const f = useCreateForm();
  const status = useQuery<{ enabled: boolean; maxChars: number }>({
    queryKey: ["compose-status"],
    queryFn: async () => (await fetch("/api/compose")).json(),
    staleTime: Infinity,
  });
  const mode: Mode = search.get("mode") === "manual" ? "manual" : "agent";
  const setMode = (m: Mode) => router.replace(m === "manual" ? `${pathname}?mode=manual` : pathname, { scroll: false });
  const toBuilder = (template?: TemplateId) => {
    if (template) f.setTemplate(template);
    setMode("manual");
  };

  const tab = (m: Mode, label: string) => (
    <button
      role="tab"
      aria-selected={mode === m}
      onClick={() => setMode(m)}
      className={`font-mono text-[12px] px-[14px] py-[10px] border-b-2 -mb-px cursor-pointer transition-all duration-[120ms] ${
        mode === m ? "text-text-hi border-accent" : "text-muted border-transparent hover:text-text-hi"
      }`}
    >
      {label}
    </button>
  );

  return (
    <main className="flex-1 max-w-6xl mx-auto w-full px-[16px] md:px-[32px] py-[32px]">
      <Link href="/markets" className="text-[12px] text-muted hover:text-text-hi transition-all duration-[120ms] mb-[16px] block font-mono tracking-[0.03em]">
        ← BACK
      </Link>
      <h1 className="text-[28px] font-medium text-text-hi tracking-[-0.01em]">Create a market</h1>
      <p className="text-[14px] text-text-dim mt-[6px] max-w-[70ch] leading-[1.6]">
        Every market settles on one published number, signed by Molpha nodes. Describe it in words, or build it field by field.
      </p>

      <div role="tablist" aria-label="Create mode" className="flex gap-[4px] mt-[20px] mb-[24px] border-b border-line">
        {tab("agent", "Ask the agent")}
        {tab("manual", "Build it yourself")}
      </div>

      {/* Both tabs stay mounted so the conversation and the draft survive a switch. */}
      <div role="tabpanel" hidden={mode !== "agent"}>
        <AgentMode f={f} status={status.data} onEditInBuilder={toBuilder} />
      </div>
      <div role="tabpanel" hidden={mode !== "manual"}>
        <div className="flex flex-wrap gap-[24px] items-start">
          <div className="flex-[999_1_560px] min-w-0">
            <ManualBuilder f={f} onBackToDraft={() => setMode("agent")} />
          </div>
          <aside className="flex-[1_1_340px] max-w-[400px] border border-line rounded-lg p-[16px] space-y-[12px] md:sticky md:top-[16px]">
            <div className="text-caption">ON CHAIN</div>
            {f.preview.ok && <p className="text-[15px] text-text-hi leading-[1.4]">{f.preview.spec.name}</p>}
            <OnChainRows f={f} />
            <CreateActions f={f} />
            <p className="text-[10px] text-muted/70 font-mono leading-[1.5] pt-[6px] border-t border-line">
              One v1 transaction (binding, pm-AMM market owned by the resolver, and your liquidity), or two or three legacy ones for wallets without v1.
            </p>
          </aside>
        </div>
      </div>
    </main>
  );
}
