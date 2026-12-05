"use client";

import { useMemo } from "react";
import { bytesToHex, formatInt256Decimal, parseCanonicalSource } from "@molpha/sdk";
import { MetaRow } from "@/components/ui/meta-row";
import { Badge } from "@/components/ui/badge";
import { useResolution } from "@/hooks/use-resolution";
import type { MarketData } from "@/hooks/use-markets";
import type { BindingView } from "@/lib/resolver/programs";
import { RULE_SYMBOL } from "@/lib/resolver/create";
import { checkPinned } from "@/lib/resolver/sources";
import { HL_CANDLE_CLOSE, describeParams } from "@/lib/resolver/catalog/rules";
import { solscanAccountUrl, solscanTxUrl } from "@/lib/constants";

const fmtUtc = (secs: number) => new Date(secs * 1000).toISOString().replace("T", " ").slice(0, 19) + " UTC";
const short = (s: string, n = 6) => `${s.slice(0, n)}…${s.slice(-4)}`;

/** The stored source as JSON, and the decimals its output declares. */
function describeSource(b: BindingView) {
  try {
    const src = parseCanonicalSource(b.preimage);
    const doc = src.doc as unknown as { output?: { decimals?: number | string } };
    return { json: JSON.stringify(src.doc, null, 2), decimals: Number(doc.output?.decimals ?? 0) };
  } catch {
    return null;
  }
}

function formatValue(b: BindingView, bytes: Uint8Array, decimals: number) {
  if (b.valueKind === "word") return bytesToHex(bytes);
  if (b.valueKind === "int256") return formatInt256Decimal(bytes, decimals);
  // uint256: big-endian unsigned
  let v = BigInt(0);
  for (const x of bytes) v = (v << BigInt(8)) | BigInt(x);
  const s = v.toString().padStart(decimals + 1, "0");
  return decimals ? `${s.slice(0, -decimals)}.${s.slice(-decimals)}` : s;
}

/** How a resolver market settles, and what settled it. */
export function ResolutionPanel({ market }: { market: MarketData }) {
  const b = market.binding;
  const src = useMemo(() => describeSource(b), [b]);
  const pin = useMemo(() => checkPinned(b), [b]);
  const decimals = pin.match?.decimals ?? src?.decimals ?? 0;
  const candle = pin.match?.params.template === HL_CANDLE_CLOSE ? pin.match.params : null;
  const { data: event, isLoading } = useResolution(b.address, market.resolved);
  const now = Math.floor(Date.now() / 1000);
  const threshold = formatValue(b, b.ruleThreshold, decimals);

  let status: React.ReactNode;
  if (market.resolved) {
    status = <Badge variant={market.winningSide === 1 ? "yes" : "no"}>Resolved {market.winningSide === 1 ? "YES" : "NO"}</Badge>;
  } else if (now < market.endTs) {
    status = <Badge variant="yes" dot>Trading</Badge>;
  } else if (now < b.observeAfter) {
    status = <Badge>Closed, settling in {b.observeAfter - now}s</Badge>;
  } else if (b.observeBefore && now > b.observeBefore) {
    status = (
      <span title="No attestation was submitted inside the window. Only the fallback resolver can settle this market.">
        <Badge variant="no">Window closed: fallback {now < b.fallbackAfter ? `from ${fmtUtc(b.fallbackAfter)}` : "open"}</Badge>
      </span>
    );
  } else {
    status = <Badge variant="no">Waiting for a keeper</Badge>;
  }

  return (
    <section className="border border-line p-[20px] space-y-[14px]">
      <div className="flex items-center justify-between gap-[12px] flex-wrap">
        <div className="text-caption">RESOLUTION · MOLPHA</div>
        <div className="flex items-center gap-[6px]">
          <span title={pin.pinned ? `The stored source re-derives byte for byte from the ${pin.match!.template} template.` : pin.issues.join(" ")}>
            <Badge variant={pin.pinned ? "default" : "no"}>{pin.pinned ? "Pinned source" : "Unvetted source"}</Badge>
          </span>
          {status}
        </div>
      </div>

      <p className="text-[13px] text-text leading-[1.6]">
        {candle ? (
          <>
            YES if the{" "}
            <span className="text-text-hi font-mono">
              {candle.coin} {candle.interval}
            </span>{" "}
            Hyperliquid candle from <span className="font-mono">{fmtUtc(candle.candleStartMs / 1000)}</span> to{" "}
            <span className="font-mono">{fmtUtc(pin.match!.closesAt)}</span> closes{" "}
          </>
        ) : pin.match ? (
          <>
            YES if <span className="text-text-hi font-mono">{describeParams(pin.match.params)}</span> is{" "}
          </>
        ) : (
          <>YES if the value the stored source reads is </>
        )}
        <span className="text-text-hi font-mono">{RULE_SYMBOL[b.ruleOp]} {threshold}</span>, as signed by at least{" "}
        <span className="text-text-hi font-mono">{b.minSignatures}</span> Molpha nodes. Anyone can submit that attestation;
        the resolver program checks the source, the signatures, the timestamp and the rule before it settles.
      </p>

      {market.resolved && (
        <div className="border border-line-2 p-[14px] space-y-[2px]">
          {isLoading && <p className="text-[11px] font-mono text-muted">Reading the settling transaction…</p>}
          {event?.kind === "molpha" && (
            <>
              <MetaRow label="Signed value" value={<span className="text-text-hi">{formatValue(b, event.value, decimals)}</span>} />
              <MetaRow
                label="Rule"
                value={`${formatValue(b, event.value, decimals)} ${event.side === "yes" ? "" : "is not "}${RULE_SYMBOL[b.ruleOp]} ${threshold} → ${event.side.toUpperCase()}`}
              />
              <MetaRow label="Signed at" value={fmtUtc(Number(event.timestampMs) / 1000)} />
              <MetaRow label="Signatures required" value={`${event.signaturesRequired} (registry v${event.registryVersion})`} />
              <MetaRow
                label="Submitted by"
                value={<a className="hover:text-text-hi" href={solscanAccountUrl(event.cranker)} target="_blank" rel="noopener noreferrer">{short(event.cranker)} ↗</a>}
              />
              <MetaRow
                label="Transaction"
                last
                value={<a className="hover:text-text-hi" href={solscanTxUrl(event.signature)} target="_blank" rel="noopener noreferrer">{short(event.signature, 8)} ↗</a>}
              />
            </>
          )}
          {event?.kind === "fallback" && (
            <>
              <MetaRow label="Settled by" value="Fallback resolver (no attestation was submitted in time)" />
              <MetaRow label="Resolver" value={short(event.resolver)} />
              <MetaRow
                label="Transaction"
                last
                value={<a className="hover:text-text-hi" href={solscanTxUrl(event.signature)} target="_blank" rel="noopener noreferrer">{short(event.signature, 8)} ↗</a>}
              />
            </>
          )}
          {!isLoading && !event && <p className="text-[11px] font-mono text-muted">No resolver event found for this market.</p>}
        </div>
      )}

      <div>
        <MetaRow label="Trading closes" value={fmtUtc(market.endTs)} />
        <MetaRow label="Resolvable from" value={fmtUtc(b.observeAfter)} />
        {!!b.observeBefore && <MetaRow label="Resolvable until" value={`${fmtUtc(b.observeBefore)} (then only the fallback)`} />}
        <MetaRow
          label="Fallback"
          value={b.fallbackResolver ? `${short(b.fallbackResolver)} from ${fmtUtc(b.fallbackAfter)}` : "none"}
        />
        <MetaRow label="Value" value={`${b.valueKind}${decimals ? `, ${decimals} decimals` : ""}`} />
        <MetaRow label="Void values" value={String(b.voidValues.length)} />
        <MetaRow label="Source id" value={<span title={bytesToHex(b.sourceId)}>{bytesToHex(b.sourceId).slice(0, 14)}…</span>} />
        <MetaRow
          label="Binding"
          last
          value={<a className="hover:text-text-hi" href={solscanAccountUrl(b.address)} target="_blank" rel="noopener noreferrer">{short(b.address)} ↗</a>}
        />
      </div>

      {src && (
        <details>
          <summary className="text-[10px] font-mono text-muted cursor-pointer uppercase tracking-[0.05em]">
            Source stored on chain ({b.preimage.length} B, keccak = source id)
          </summary>
          <pre className="mt-[8px] text-[10px] leading-[1.5] text-text-dim whitespace-pre-wrap break-all font-mono max-h-[320px] overflow-auto">
            {src.json}
          </pre>
        </details>
      )}
    </section>
  );
}
