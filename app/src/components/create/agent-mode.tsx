"use client";

/**
 * "Ask the agent": a plain question becomes a draft on one template. The page shows what the agent
 * can build before anything is typed; the agent's reply is a draft card (or one question, or a
 * refusal with the nearest market). The draft fills the shared form, so "Edit in builder" carries it.
 */
import { useState } from "react";
import { bytesToHex } from "@molpha/sdk";
import { Button } from "@/components/ui/button";
import { useMarkets } from "@/hooks/use-markets";
import { RULE_SYMBOL } from "@/lib/resolver/create";
import { TEMPLATES, dataPointTimes, describeParams, templateInfo, type TemplateId } from "@/lib/resolver/catalog/rules";
import { FAMILY_LABEL, TEMPLATE_LABEL, TEMPLATE_LIMITS, WONT_BUILD, exampleMarket, nextDataPoint, type ExampleMarket, nextLabel, quickReplies } from "@/lib/resolver/catalog-ui";
import type { ComposeContext, ComposeResult } from "@/lib/resolver/compose";
import { CreateActions, MarketSettings, OnChainRows } from "./parts";
import { fmtUtc, type CreateFormState } from "./use-create-form";

type Example = { id: TemplateId; q: string; market: ExampleMarket };

type AgentResult = ComposeResult | { kind: "error"; error: string };
type Turn = { role: "you"; text: string } | { role: "agent"; result: AgentResult; reply: string };

/** The agent's reply in words, sent back as context with a follow-up. */
function replyText(r: ComposeResult): string {
  if (r.kind === "market") return `${describeParams(r.draft.params)}: YES if ${RULE_SYMBOL[r.draft.op]} ${r.draft.threshold}`;
  if (r.kind === "question") return r.ask;
  return r.reason;
}

export function AgentMode({
  f,
  status,
  onEditInBuilder,
}: {
  f: CreateFormState;
  status: { enabled: boolean; maxChars: number } | undefined;
  onEditInBuilder: (template?: TemplateId) => void;
}) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [hasDraft, setHasDraft] = useState(false);
  const enabled = !!status?.enabled;
  const maxChars = status?.maxChars ?? 300;
  const nowSecs = Math.floor(Date.now() / 1000);

  const ask = async (question: string, followUp: boolean) => {
    const q = question.trim();
    if (!q || busy) return;
    const lastYou = [...turns].reverse().find((t) => t.role === "you");
    const lastAgent = [...turns].reverse().find((t) => t.role === "agent");
    const context: ComposeContext | undefined =
      followUp && lastYou && lastAgent ? { question: (lastYou as { text: string }).text.slice(0, maxChars), reply: (lastAgent as { reply: string }).reply.slice(0, 600) } : undefined;
    setTurns((ts) => [...(followUp ? ts : []), { role: "you", text: q }]);
    if (!followUp) setHasDraft(false);
    setInput("");
    setBusy(true);
    try {
      const res = await fetch("/api/compose", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question: q, context }) });
      const out = (await res.json()) as ComposeResult | { error: string };
      if ("error" in out) {
        setTurns((ts) => [...ts, { role: "agent", result: { kind: "error", error: out.error }, reply: out.error }]);
        return;
      }
      if (out.kind === "market") {
        f.applyDraft(out.draft);
        setHasDraft(true);
      }
      setTurns((ts) => [...ts, { role: "agent", result: out, reply: replyText(out) }]);
    } catch {
      setTurns((ts) => [...ts, { role: "agent", result: { kind: "error", error: "Could not reach the agent; build it yourself." }, reply: "" }]);
    } finally {
      setBusy(false);
    }
  };

  const startOver = () => {
    setTurns([]);
    setHasDraft(false);
    setInput("");
  };

  const examples = TEMPLATES.flatMap((t) => {
    const m = exampleMarket(t.id, nowSecs, { mids: f.mids, openInterest: f.openInterest, solanaUsdcSupply: f.solanaUsdcSupply, susdsApy: f.susdsApy });
    return m ? [{ id: t.id, q: m.question, market: m } satisfies Example] : [];
  });
  /** An example: ask the agent, or (drafting off) open the builder on that template. */
  // Without drafting, an example fills the builder with its own fields (no agent tags).
  const tryExample = (e: Example) => {
    if (enabled) return void ask(e.q, false);
    f.applyDraft(e.market, false);
    onEditInBuilder();
  };

  return (
    // Wide: conversation and catalog on the left, the draft beside them. Narrow: the draft follows the
    // conversation once there is one, and sits under the catalog before that.
    <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_380px] lg:grid-rows-[auto_1fr] gap-[24px] items-start">
      <section className="lg:col-start-1 lg:row-start-1 min-w-0 space-y-[20px]">
        {turns.length === 0 ? (
          <Composer
            enabled={enabled}
            loading={!status}
            maxChars={maxChars}
            value={input}
            busy={busy}
            onChange={setInput}
            onSubmit={() => void ask(input, false)}
            examples={examples.filter((e) => ["hl.candle.close@1", "bls.cpiYoy@1", "fed.target@1", "treasury.yield@1"].includes(e.id))}
            onExample={tryExample}
            onBuild={() => onEditInBuilder()}
          />
        ) : (
          <Conversation
            turns={turns}
            busy={busy}
            input={input}
            maxChars={maxChars}
            nowSecs={nowSecs}
            onChange={setInput}
            onFollowUp={(q) => void ask(q, true)}
            onAskNew={(q) => void ask(q, false)}
            onStartOver={startOver}
          />
        )}
      </section>

      <aside className={`lg:col-start-2 lg:row-start-1 lg:row-span-2 space-y-[16px] ${hasDraft ? "" : "max-lg:order-last"}`}>
        {hasDraft ? (
          <DraftCard f={f} onEdit={() => onEditInBuilder()} />
        ) : (
          <div className="border border-line rounded-lg p-[18px]">
            <div className="text-caption">DRAFT</div>
            <div className="mt-[12px] border border-dashed border-line-2 rounded-md px-[16px] py-[28px] text-center">
              <p className="text-[13px] text-text-dim">{busy ? "Drafting…" : "No draft yet"}</p>
              <p className="text-[11px] font-mono text-muted mt-[6px]">Ask a question or pick an example.</p>
            </div>
          </div>
        )}
        <div className="border border-line rounded-lg p-[18px]">
          <div className="text-caption">HOW THE AGENT WORKS</div>
          <ol className="mt-[12px] pl-[18px] list-decimal text-[13px] leading-[1.6] text-text-dim space-y-[2px]">
            <li>You ask in plain words.</li>
            <li>It picks one template and fills its fields, or asks you one question.</li>
            <li>The app compiles the source and checks the times and threshold.</li>
            <li>You review the draft and sign. Nothing is sent without you.</li>
          </ol>
          <p className="text-[11px] font-mono text-muted mt-[12px]">The agent never writes the source, the rule or the times.</p>
        </div>
      </aside>

      <section className="lg:col-start-1 lg:row-start-2 min-w-0">
        <Catalog nowSecs={nowSecs} mids={f.mids} examples={examples} onExample={tryExample} enabled={enabled} collapsed={turns.length > 0} />
      </section>
    </div>
  );
}

function Composer(p: {
  enabled: boolean;
  loading: boolean;
  maxChars: number;
  value: string;
  busy: boolean;
  onChange: (v: string) => void;
  onSubmit: () => void;
  examples: Example[];
  onExample: (e: Example) => void;
  onBuild: () => void;
}) {
  return (
    <div className="border border-line-2 rounded-xl p-[20px] bg-surface">
      <label className="text-caption" htmlFor="agent-q">
        DESCRIBE THE MARKET
      </label>
      {p.enabled || p.loading ? (
        <>
          <textarea
            id="agent-q"
            rows={3}
            maxLength={p.maxChars}
            disabled={p.loading}
            value={p.value}
            onChange={(e) => p.onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) p.onSubmit();
            }}
            placeholder="Will November CPI come in at 3% or higher?"
            className="block w-full mt-[10px] bg-bg border border-line-2 focus:border-muted rounded-lg px-[14px] py-[12px] text-[15px] text-text-hi outline-none resize-none"
          />
          <div className="flex items-center gap-[12px] mt-[12px] flex-wrap">
            <Button variant="primary" disabled={!p.value.trim() || p.busy || p.loading} onClick={p.onSubmit}>
              {p.busy ? "Drafting…" : "Draft market"}
            </Button>
            <span className="text-[11px] font-mono text-muted">⌘↵ · {p.maxChars} characters · the agent picks a template and its fields, nothing else</span>
          </div>
        </>
      ) : (
        <p className="text-[13px] text-text-dim mt-[10px] leading-[1.6]">
          Drafting is not set up on this deployment.{" "}
          <button className="underline hover:text-text-hi cursor-pointer" onClick={p.onBuild}>
            Build it yourself
          </button>{" "}
          from the same templates.
        </p>
      )}
      {p.examples.length > 0 && (
        <div className="flex gap-[8px] flex-wrap mt-[16px] items-center">
          <span className="text-caption mr-[4px]">TRY</span>
          {p.examples.map((e) => (
            <button key={e.id} className="font-mono text-[11px] text-text-dim border border-line-2 rounded-full px-[10px] py-[6px] hover:text-text-hi cursor-pointer" onClick={() => p.onExample(e)}>
              {e.q}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Conversation(p: {
  turns: Turn[];
  busy: boolean;
  input: string;
  maxChars: number;
  nowSecs: number;
  onChange: (v: string) => void;
  onFollowUp: (q: string) => void;
  onAskNew: (q: string) => void;
  onStartOver: () => void;
}) {
  const last = p.turns[p.turns.length - 1];
  return (
    <div className="space-y-[14px]">
      {p.turns.map((t, i) =>
        t.role === "you" ? (
          <div key={i} className="ml-auto max-w-[75%] w-fit bg-surface-2 rounded-[10px_10px_2px_10px] px-[14px] py-[12px] text-[14px] text-text-hi">
            {t.text}
          </div>
        ) : (
          <AgentReply key={i} r={t.result} live={t === last} nowSecs={p.nowSecs} onReply={p.onFollowUp} onAskNew={p.onAskNew} />
        ),
      )}
      {p.busy && <p className="text-[12px] font-mono text-muted">Agent is drafting…</p>}
      <div className="border border-line-2 rounded-xl bg-surface p-[12px] flex gap-[10px] items-center">
        <label htmlFor="agent-follow" className="text-caption whitespace-nowrap">
          {last?.role === "agent" && last.result.kind === "question" ? "REPLY" : "FOLLOW UP"}
        </label>
        <input
          id="agent-follow"
          maxLength={p.maxChars}
          value={p.input}
          onChange={(e) => p.onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") p.onFollowUp(p.input);
          }}
          placeholder={
            last?.role !== "agent" ? "" : last.result.kind === "question" ? "Your answer" : last.result.kind === "market" ? "Change something, e.g. a different threshold" : "Ask for something else"
          }
          className="flex-1 min-w-0 bg-bg border border-line-2 focus:border-muted rounded-md px-[12px] py-[9px] text-[14px] text-text-hi outline-none"
        />
        <Button variant="secondary" disabled={!p.input.trim() || p.busy} onClick={() => p.onFollowUp(p.input)}>
          Send
        </Button>
        <Button variant="ghost" onClick={p.onStartOver}>
          Start over
        </Button>
      </div>
    </div>
  );
}

function AgentReply({
  r,
  live,
  nowSecs,
  onReply,
  onAskNew,
}: {
  r: AgentResult;
  live: boolean;
  nowSecs: number;
  onReply: (q: string) => void;
  onAskNew: (q: string) => void;
}) {
  const box = (tone: "ok" | "ask" | "no", head: string, body: React.ReactNode) => (
    <div className={`max-w-[88%] border rounded-[10px_10px_10px_2px] px-[16px] py-[14px] bg-surface ${tone === "no" ? "border-no/60" : "border-line"}`}>
      <div className={`text-caption ${tone === "no" ? "text-no" : "text-accent"}`}>{head}</div>
      <div className="mt-[6px] text-[14px] text-text leading-[1.5]">{body}</div>
    </div>
  );
  if (r.kind === "error") return box("no", "AGENT · UNAVAILABLE", r.error);
  if (r.kind === "question") {
    const replies = live ? quickReplies(r.template, nowSecs) : [];
    return box(
      "ask",
      "AGENT · NEEDS ONE THING",
      <>
        {r.ask}
        {replies.length > 0 && (
          <div className="flex gap-[6px] flex-wrap mt-[12px]">
            {replies.map((q) => (
              <button key={q.label} className="font-mono text-[11px] text-text-hi border border-accent/60 rounded-full px-[10px] py-[6px] cursor-pointer hover:bg-surface-2" onClick={() => onReply(q.reply)}>
                {q.label}
              </button>
            ))}
          </div>
        )}
        {replies.length > 0 && <p className="text-[11px] font-mono text-muted mt-[10px]">Quick replies come from the release calendar.</p>}
      </>,
    );
  }
  if (r.kind === "unsupported") {
    return box(
      "no",
      "AGENT · CAN'T BUILD THIS",
      <>
        {r.reason}
        {r.suggestion && (
          <div className="mt-[12px] border border-line-2 rounded-md p-[12px]">
            <div className="text-caption">NEAREST IT CAN BUILD</div>
            <p className="text-[14px] text-text-hi mt-[6px]">{r.suggestion}</p>
            {live && (
              <Button variant="primary" className="mt-[10px]" onClick={() => onAskNew(r.suggestion!)}>
                Use this
              </Button>
            )}
          </div>
        )}
      </>,
    );
  }
  const d = r.draft;
  const info = templateInfo(d.params.template);
  const t = dataPointTimes(d.params);
  const chips = Object.entries(d.params)
    .filter(([k]) => k !== "template")
    .map(([k, v]) => `${k} · ${k === "candleStartMs" ? fmtUtc(Number(v)) : String(v)}`);
  return box(
    "ok",
    "AGENT · DRAFTED",
    <>
      {describeParams(d.params)}, from the <span className="text-text-hi">{TEMPLATE_LABEL[d.params.template]}</span> template. Trading closes{" "}
      <span className="font-mono text-[12px]">{fmtUtc(t.closesAt * 1000)}</span>, before the value is known.
      <div className="flex gap-[6px] flex-wrap mt-[10px]">
        {[...chips, `rule · ${RULE_SYMBOL[d.op]}`, `threshold · ${d.threshold} ${info.value.unit === "percent" ? "%" : ""}`].map((c) => (
          <span key={c} className="font-mono text-[11px] text-text-dim border border-line-2 rounded-full px-[10px] py-[5px]">
            {c}
          </span>
        ))}
      </div>
      {d.note && <p className="text-[11px] font-mono text-muted mt-[10px]">{d.note} Not what you meant? Say so below, or edit the draft.</p>}
    </>,
  );
}

/** The draft as it will go on chain, with create and edit. Reads the shared form, so builder edits show here. */
function DraftCard({ f, onEdit }: { f: CreateFormState; onEdit: () => void }) {
  const markets = useMarkets();
  const p = f.preview;
  const sourceHex = p.ok ? bytesToHex(p.spec.source.id) : null;
  const same = sourceHex ? (markets.data ?? []).filter((m) => !m.resolved && bytesToHex(m.binding.sourceId) === sourceHex) : [];
  return (
    <div className="border border-accent/70 rounded-lg p-[18px] space-y-[12px]">
      <div className="flex items-center justify-between">
        <div className="text-caption">DRAFT</div>
        <span className="font-mono text-[10px] text-accent border border-accent/60 rounded-[4px] px-[6px] py-[2px]">{f.template}</span>
      </div>
      <p className="text-[17px] text-text-hi leading-[1.35]">{f.name.trim() || f.namePlaceholder}</p>
      <OnChainRows f={f} compact />
      {p.ok && (
        <ul className="text-[12px] text-text-dim space-y-[3px] list-disc pl-[16px]">
          <li>{same.length === 0 ? "No open market reads this data point yet." : `${same.length} open market${same.length > 1 ? "s" : ""} already read${same.length > 1 ? "" : "s"} this data point.`}</li>
          <li>About 0.03 SOL in fees and rent, plus your liquidity.</li>
        </ul>
      )}
      <details className="border-t border-line pt-[12px]">
        <summary className="text-caption cursor-pointer">
          MARKET SETTINGS · {f.pricePct}% · {f.liquidity} mUSDC · {f.minSignatures} sigs
        </summary>
        <div className="mt-[12px]">
          <MarketSettings f={f} />
        </div>
      </details>
      <CreateActions f={f} />
      <Button variant="secondary" className="w-full" onClick={onEdit}>
        Edit in builder
      </Button>
    </div>
  );
}

function Catalog(p: {
  nowSecs: number;
  mids?: Record<string, string>;
  examples: Example[];
  onExample: (e: Example) => void;
  enabled: boolean;
  collapsed: boolean;
}) {
  const body = (
    <>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-[12px] mt-[12px]">
        {(["crypto", "macro", "rates"] as const).map((fam) => (
          <div key={fam} className="flex flex-col gap-[12px]">
            <div className="text-[10px] font-mono uppercase tracking-[0.05em] text-muted">{FAMILY_LABEL[fam]}</div>
            {TEMPLATES.filter((t) => t.family === fam).map((t) => {
              const ex = p.examples.find((e) => e.id === t.id);
              return (
                <article key={t.id} className="border border-line rounded-lg p-[14px]">
                  <h3 className="text-[14px] font-medium text-text-hi">{TEMPLATE_LABEL[t.id]}</h3>
                  <p className="text-[12px] text-text-dim leading-[1.5] mt-[6px]">{TEMPLATE_LIMITS[t.id]}</p>
                  <p className="text-[11px] font-mono text-muted mt-[8px]">
                    {nextLabel(nextDataPoint(t.id, p.nowSecs))}
                    {t.id === "hl.candle.close@1" && p.mids?.SOL ? ` · SOL now ${Number(p.mids.SOL).toFixed(2)}` : ""}
                  </p>
                  {ex && (
                    <button
                      className="mt-[10px] text-left font-mono text-[11px] text-text-dim border border-line-2 rounded-[14px] px-[10px] py-[6px] hover:text-text-hi cursor-pointer"
                      onClick={() => p.onExample(ex)}
                      title={p.enabled ? "Ask the agent this" : "Open the builder on this template"}
                    >
                      “{ex.q}”
                    </button>
                  )}
                </article>
              );
            })}
          </div>
        ))}
      </div>
      <div className="border border-dashed border-line-2 rounded-lg p-[16px] mt-[16px]">
        <h3 className="text-caption">WHAT IT WON&apos;T BUILD</h3>
        <div className="flex gap-[8px] flex-wrap mt-[10px]">
          {WONT_BUILD.map((w) => (
            <span key={w} className="font-mono text-[11px] text-muted line-through border border-line-2 rounded-full px-[10px] py-[5px]">
              {w}
            </span>
          ))}
        </div>
        <p className="text-[12px] text-text-dim mt-[10px] leading-[1.5]">
          Each market reads one fixed, published number after trading stops. Anything that needs watching a live value is refused, with the nearest market it can build.
        </p>
      </div>
    </>
  );
  const head = (
    <span className="flex justify-between items-baseline w-full">
      <span className="text-caption text-text">WHAT THE AGENT CAN BUILD · {TEMPLATES.length} TEMPLATES</span>
      <span className="text-[11px] font-mono text-muted">{p.enabled ? "click an example to ask it" : "click an example to open it in the builder"}</span>
    </span>
  );
  if (p.collapsed) {
    return (
      <details className="border-t border-line pt-[14px]">
        <summary className="cursor-pointer list-none">{head}</summary>
        {body}
      </details>
    );
  }
  return (
    <div>
      <h2 className="flex">{head}</h2>
      {body}
    </div>
  );
}
