"use client";

/** Pieces both create tabs share: the on-chain summary, the create buttons, form primitives. */
import { bytesToHex } from "@molpha/sdk";
import { Button } from "@/components/ui/button";
import { MetaRow } from "@/components/ui/meta-row";
import { RULE_SYMBOL } from "@/lib/resolver/create";
import { HL_CANDLE_CLOSE, describeParams } from "@/lib/resolver/catalog/rules";
import { fmtUtc, type CreateFormState } from "./use-create-form";

export const seg = (active: boolean) =>
  `px-[10px] py-[5px] rounded-sm text-[11px] font-mono border cursor-pointer transition-all duration-[120ms] ${
    active ? "text-text-hi border-line-2 bg-surface" : "text-muted border-line hover:text-text-hi"
  }`;

export const inputCls =
  "w-full bg-transparent border border-line-2 focus:border-muted rounded-lg px-[12px] py-[9px] text-[13px] text-text-hi font-mono outline-none";

/** Marks a field the agent set, until the creator changes it. */
export function AgentTag({ on }: { on: boolean }) {
  if (!on) return null;
  return (
    <span className="font-mono text-[10px] text-accent border border-accent/60 rounded-[3px] px-[4px] py-[1px] normal-case tracking-normal" title="Set by the agent's draft">
      agent
    </span>
  );
}

export function Field({ label, tag, children }: { label: string; tag?: boolean; children: React.ReactNode }) {
  return (
    <div>
      <div className="text-caption mb-[8px] flex items-center gap-[8px]">
        {label}
        <AgentTag on={!!tag} />
      </div>
      {children}
    </div>
  );
}

/** A select over the time choices that can still open (and a kept choice that no longer can); says so when none can. */
export function TimeSelect({ choice, onChange, label }: { choice: { options: string[]; value: string; closed: string | null }; onChange: (v: string) => void; label: (v: string) => string }) {
  if (!choice.options.length) return <p className="text-[12px] text-no font-mono">No scheduled data point can open a market now.</p>;
  return (
    <select className={inputCls} value={choice.value} onChange={(e) => onChange(e.target.value)}>
      {choice.options.map((v) => (
        <option key={v} value={v} className="bg-bg">
          {v === choice.closed ? `${label(v)} · can no longer open` : label(v)}
        </option>
      ))}
    </select>
  );
}

/** What goes on chain, from the shared form; `compact` drops the source document. */
export function OnChainRows({ f, compact = false }: { f: CreateFormState; compact?: boolean }) {
  const p = f.preview;
  if (!p.ok) return <p className="text-[12px] text-no font-mono leading-[1.5]">{p.error}</p>;
  const isCandle = p.params.template === HL_CANDLE_CLOSE;
  return (
    <>
      <div>
        <MetaRow label="Data point" value={describeParams(p.params)} />
        <MetaRow label="YES if" value={`${isCandle ? "close" : "value"} ${RULE_SYMBOL[f.op]} ${f.threshold}`} />
        <MetaRow label="Trading closes" value={fmtUtc(p.spec.endTs * 1000)} />
        <MetaRow label="Resolvable from" value={fmtUtc(p.spec.observeAfter! * 1000)} />
        {!!p.spec.observeBefore && <MetaRow label="Resolvable until" value={`${fmtUtc(p.spec.observeBefore * 1000)} (then only the fallback)`} />}
        <MetaRow label="Fallback from" value={fmtUtc(p.spec.fallbackAfter! * 1000)} last={compact} />
        {!compact && (
          <>
            <MetaRow label="Template" value={p.params.template} />
            <MetaRow label="Value" value={`${p.valueKind}, ${f.value.decimals} decimals`} />
            <MetaRow label="Min signatures" value={f.minSignatures} />
            <MetaRow label="Void values" value={String(p.voidCount)} />
            <MetaRow label="Source id" value={<span title={bytesToHex(p.spec.source.id)}>{bytesToHex(p.spec.source.id).slice(0, 12)}…</span>} />
            <MetaRow label="Source size" value={`${p.spec.source.bytes.length} B`} last />
          </>
        )}
      </div>
      {!compact && (
        <details>
          <summary className="text-[10px] font-mono text-muted cursor-pointer uppercase tracking-[0.05em]">Source (stored in the binding)</summary>
          <pre className="mt-[8px] text-[10px] leading-[1.5] text-text-dim whitespace-pre-wrap break-all font-mono max-h-[260px] overflow-auto">
            {JSON.stringify(p.spec.source.doc, null, 2)}
          </pre>
        </details>
      )}
    </>
  );
}

/** Simulate and create, with the wallet's state. */
export function CreateActions({ f, primaryLabel = "Create market" }: { f: CreateFormState; primaryLabel?: string }) {
  const w = f.wallet;
  if (!w.connected) return <p className="text-[12px] text-muted font-mono">Connect a wallet to create a market.</p>;
  const noFallback = f.preview.ok && f.preview.fallbackMissing;
  return (
    <div className="space-y-[8px]">
      {!w.canCreate && <p className="text-[12px] text-no font-mono leading-[1.5]">{w.reason}</p>}
      {noFallback && <p className="text-[12px] text-no font-mono leading-[1.5]">Enter a fallback resolver under Market settings.</p>}
      {f.collateral.short && <p className="text-[12px] text-no font-mono leading-[1.5]">{f.collateral.short}</p>}
      {w.legacy && (
        <p className="text-[11px] text-muted font-mono leading-[1.5]">
          Your wallet does not sign v1 transactions, so the market is created in two or three transactions, signed in one prompt and sent in order.
        </p>
      )}
      <div className="flex gap-[8px]">
        <Button variant="secondary" disabled={!f.preview.ok || noFallback || f.busy !== null} onClick={() => void f.run("simulate")}>
          {f.busy === "simulate" ? "Simulating…" : "Simulate"}
        </Button>
        <Button variant="primary" className="flex-1" disabled={!f.preview.ok || noFallback || !w.canCreate || !!f.collateral.short || f.busy !== null} onClick={() => void f.run("create")}>
          {f.busy === "create" ? "Creating…" : primaryLabel}
        </Button>
      </div>
      {f.simResult && (
        <p className={`text-[11px] font-mono ${f.simResult.err ? "text-no" : "text-yes"}`}>
          {f.simResult.err
            ? `Simulation failed: ${f.simResult.err}`
            : `Simulation ok: ${f.simResult.units?.toLocaleString() ?? "?"} CU, ${f.simResult.size} bytes (v1).`}
        </p>
      )}
    </div>
  );
}

/** Initial price, liquidity and the advanced settings; shared by the builder and the draft card. */
export function MarketSettings({ f }: { f: CreateFormState }) {
  return (
    <div className="space-y-[14px]">
      <div className="grid grid-cols-2 gap-[12px]">
        <Field label="INITIAL YES %">
          <input className={inputCls} value={f.pricePct} onChange={(e) => f.setPricePct(e.target.value)} inputMode="numeric" aria-label="Initial YES %" />
        </Field>
        <Field label="LIQUIDITY (mUSDC)">
          <input className={inputCls} value={f.liquidity} onChange={(e) => f.setLiquidity(e.target.value)} inputMode="decimal" aria-label="Liquidity" />
        </Field>
      </div>
      {f.collateral.balance !== undefined && (
        <p className={`text-[11px] font-mono leading-[1.5] ${f.collateral.short ? "text-no" : "text-muted"}`}>
          {f.collateral.short ?? `You hold ${(Number(f.collateral.balance) / 1e6).toLocaleString()} mUSDC; the liquidity comes from it.`}
        </p>
      )}
      <Field label="MINIMUM SIGNATURES">
        <input className={inputCls} value={f.minSignatures} onChange={(e) => f.setMinSignatures(e.target.value)} inputMode="numeric" aria-label="Minimum signatures" />
        <p className="text-[10px] text-muted font-mono mt-[4px]">The resolver refuses an attestation signed by fewer Molpha nodes.</p>
      </Field>
      <Field label="FALLBACK RESOLVER">
        <input className={inputCls} value={f.fallback} onChange={(e) => f.setFallback(e.target.value)} placeholder="address" aria-label="Fallback resolver" />
        <p className="text-[10px] text-muted font-mono mt-[4px]">
          Can settle the market by hand only if nobody submits a valid attestation by the fallback time: a day after the value is out for crypto, three days for macro and rates.
        </p>
      </Field>
    </div>
  );
}
