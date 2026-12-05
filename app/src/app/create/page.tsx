"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { bytesToHex } from "@molpha/sdk";
import { toast } from "sonner";
import { StatusBar } from "@/components/layout/status-bar";
import { Button } from "@/components/ui/button";
import { MetaRow } from "@/components/ui/meta-row";
import { RPC_URL, USDC_MINT, solscanTxUrl } from "@/lib/constants";
import {
  MARKET_INTERVALS,
  RULE_SYMBOL,
  buildCreateLegacyTransactions,
  buildCreateTransaction,
  buildSpec,
  defaultName,
  nextCandleStart,
  randomMarketId,
  sendWire,
  simulateWire,
  type CreateForm,
} from "@/lib/resolver/create";
import { bindingFieldsFromSource, marketAccounts } from "@/lib/resolver/market";
import { RESOLVER_PROGRAM_ID } from "@/lib/resolver/programs";
import { HL_INTERVAL_MS, type HlInterval } from "@/lib/resolver/sources";
import { v1Signer } from "@/lib/resolver/v1-signer";
import type { RuleOp } from "@/lib/resolver/programs";
import type { ComposeResult, MarketDraft } from "@/lib/resolver/compose";

const COINS = ["SOL", "BTC", "ETH"];
const OPS: RuleOp[] = ["gt", "gte", "lt", "lte"];

const fmtUtc = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";

/** Hyperliquid mid prices, to suggest a threshold (public, CORS-open). */
function useHlMids() {
  return useQuery<Record<string, string>>({
    queryKey: ["hl-mids"],
    queryFn: async () => {
      const res = await fetch("https://api.hyperliquid.xyz/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "allMids" }),
      });
      return res.json();
    },
    refetchInterval: 30_000,
  });
}

export default function CreateMarketPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { connection } = useConnection();
  const { publicKey, wallet, signAllTransactions } = useWallet();
  const mids = useHlMids();

  const [coin, setCoin] = useState("SOL");
  const [interval, setIntervalValue] = useState<HlInterval>("1h");
  const [candleStartMs, setCandleStartMs] = useState(() => nextCandleStart("1h"));
  const [op, setOp] = useState<RuleOp>("gt");
  const [threshold, setThreshold] = useState("");
  const [minSignatures, setMinSignatures] = useState("3");
  const [fallback, setFallback] = useState("");
  const [name, setName] = useState("");
  const [pricePct, setPricePct] = useState("50");
  const [liquidity, setLiquidity] = useState("100");
  const [busy, setBusy] = useState<null | "simulate" | "create">(null);
  const [simResult, setSimResult] = useState<{ err: string | null; units: number | null; size: number } | null>(null);

  // Defaults that depend on outside state: the wallet (fallback) and the live price (threshold).
  useEffect(() => {
    if (publicKey && !fallback) setFallback(publicKey.toBase58());
  }, [publicKey, fallback]);
  const mid = mids.data?.[coin];
  useEffect(() => {
    if (mid && !threshold) setThreshold(Number(mid).toFixed(2));
  }, [mid, threshold]);

  const len = HL_INTERVAL_MS[interval];
  const candleChoices = useMemo(() => {
    const first = nextCandleStart(interval);
    const next = Array.from({ length: 8 }, (_, i) => first + i * len);
    // A drafted candle further out than the next eight stays selectable.
    return next.includes(candleStartMs) || candleStartMs < first ? next : [...next, candleStartMs];
  }, [interval, len, candleStartMs]);

  const applyDraft = (d: MarketDraft) => {
    setCoin(d.coin);
    setIntervalValue(d.interval);
    setCandleStartMs(d.candleStartMs);
    setOp(d.op);
    setThreshold(d.threshold);
    setName("");
    setSimResult(null);
  };

  const form: CreateForm = {
    coin,
    interval,
    candleStartMs,
    op,
    threshold,
    minSignatures: Number(minSignatures),
    fallback,
    name,
    priceBps: Math.round(Number(pricePct) * 100),
    liquidity: Number(liquidity) || 0,
    collateralMint: USDC_MINT,
  };

  // Live preview of what goes on chain (or the first validation error).
  const preview = useMemo(() => {
    try {
      const spec = buildSpec(form, BigInt(0), Math.floor(Date.now() / 1000));
      const { valueKind, voidValues } = bindingFieldsFromSource(spec.source);
      return { ok: true as const, spec, valueKind, voidCount: voidValues.length };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coin, interval, candleStartMs, op, threshold, minSignatures, fallback, name, pricePct]);

  const signer = v1Signer(wallet?.adapter, publicKey?.toBase58());
  // Wallets without v1 sign the same market as two or three legacy transactions in one prompt.
  const legacy = !signer.ok && !!signAllTransactions;
  const canCreate = signer.ok || legacy;

  /** Sign every legacy transaction in one prompt, then send each and wait for it before the next. */
  const createLegacy = async (spec: Parameters<typeof buildCreateLegacyTransactions>[2]) => {
    if (!publicKey || !signAllTransactions) throw new Error("Connect a wallet.");
    const { txs, blockhash, lastValidBlockHeight } = await buildCreateLegacyTransactions(connection, publicKey, spec, form.liquidity);
    const signed = await signAllTransactions(txs);
    const binding = marketAccounts(RESOLVER_PROGRAM_ID, spec.marketId, spec.collateralMint).binding.toBase58();
    for (let i = 0; i < signed.length; i++) {
      try {
        const signature = await connection.sendRawTransaction(signed[i]!.serialize(), { preflightCommitment: "confirmed" });
        toast.info(`Sent ${i + 1} of ${signed.length}, confirming…`);
        const conf = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
        if (conf.value.err) throw new Error(JSON.stringify(conf.value.err));
      } catch (e) {
        const why = e instanceof Error ? e.message : JSON.stringify(e);
        // After the first one lands the binding exists: the creator can close it for its rent.
        throw new Error(
          i === 0
            ? `Transaction 1 of ${signed.length} failed: ${why}`
            : `Transaction ${i + 1} of ${signed.length} failed: ${why}. The market was not created; its binding ${binding} holds your rent until closed.`,
          { cause: e },
        );
      }
    }
  };

  const run = async (mode: "simulate" | "create") => {
    if (!publicKey) return;
    setBusy(mode);
    setSimResult(null);
    try {
      const marketId = randomMarketId();
      const spec = buildSpec(form, marketId, Math.floor(Date.now() / 1000));
      const built = await buildCreateTransaction(connection, RPC_URL, publicKey, spec, form.liquidity);
      if (mode === "simulate") {
        const sim = await simulateWire(RPC_URL, built.wire);
        setSimResult({ err: sim.err, units: sim.unitsConsumed, size: built.size });
        if (sim.err) console.warn("simulation logs", sim.logs);
        return;
      }
      if (!signer.ok) {
        if (!legacy || !signAllTransactions) throw new Error(signer.reason);
        await createLegacy(spec);
        toast.success("Market created", { description: spec.name });
        await queryClient.invalidateQueries({ queryKey: ["markets"] });
        router.push(`/market/${marketId.toString()}`);
        return;
      }
      const signed = await signer.sign(built.wire);
      const signature = await sendWire(RPC_URL, signed);
      toast.info("Sent, confirming…");
      const conf = await connection.confirmTransaction(
        { signature, blockhash: built.blockhash, lastValidBlockHeight: Number(built.lastValidBlockHeight) },
        "confirmed",
      );
      if (conf.value.err) throw new Error(`Transaction failed: ${JSON.stringify(conf.value.err)}`);
      toast.success("Market created", {
        description: spec.name,
        action: { label: "Solscan ↗", onClick: () => window.open(solscanTxUrl(signature), "_blank") },
      });
      await queryClient.invalidateQueries({ queryKey: ["markets"] });
      router.push(`/market/${marketId.toString()}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/reject|cancel/i.test(msg)) toast.info("Cancelled");
      else toast.error(mode === "simulate" ? "Could not simulate" : "Creation failed", { description: msg.slice(0, 200) });
    } finally {
      setBusy(null);
    }
  };

  const seg = (active: boolean) =>
    `px-[10px] py-[5px] rounded-sm text-[11px] font-mono border cursor-pointer transition-all duration-[120ms] ${
      active ? "text-text-hi border-line-2 bg-surface" : "text-muted border-line hover:text-text-hi"
    }`;
  const input =
    "w-full bg-transparent border border-line-2 focus:border-muted rounded-lg px-[12px] py-[9px] text-[13px] text-text-hi font-mono outline-none";

  return (
    <>
      <StatusBar />
      <main className="flex-1 max-w-4xl mx-auto w-full px-[16px] md:px-[48px] py-[32px]">
        <Link
          href="/markets"
          className="text-[12px] text-muted hover:text-text-hi transition-all duration-[120ms] mb-[16px] block font-mono tracking-[0.03em]"
        >
          ← BACK
        </Link>

        <div className="grid grid-cols-1 md:grid-cols-[1fr_300px] gap-[16px]">
          <div className="border border-line p-[24px] space-y-[18px]">
            <div>
              <div className="text-caption">CREATE A MARKET</div>
              <p className="text-[12px] text-text-dim mt-[6px] leading-[1.6]">
                The market settles on one closed Hyperliquid candle, signed by Molpha nodes. Anyone can submit
                the signed value after the close; the program checks it against the rule below.
              </p>
            </div>

            <DescribeBox onDraft={applyDraft} />

            <Field label="ASSET">
              <div className="flex gap-[6px] flex-wrap">
                {COINS.map((c) => (
                  <button key={c} className={seg(coin === c)} onClick={() => { setCoin(c); setThreshold(""); }}>
                    {c}
                  </button>
                ))}
              </div>
            </Field>

            <Field label="CANDLE">
              <div className="flex gap-[6px] mb-[8px]">
                {MARKET_INTERVALS.map((i) => (
                  <button
                    key={i}
                    className={seg(interval === i)}
                    onClick={() => {
                      setIntervalValue(i);
                      setCandleStartMs(nextCandleStart(i));
                    }}
                  >
                    {i}
                  </button>
                ))}
              </div>
              <select
                className={input}
                value={candleStartMs}
                onChange={(e) => setCandleStartMs(Number(e.target.value))}
              >
                {candleChoices.map((s) => (
                  <option key={s} value={s} className="bg-bg">
                    {fmtUtc(s)} → {fmtUtc(s + len)}
                  </option>
                ))}
              </select>
              <p className="text-[10px] text-muted font-mono mt-[4px]">Trading closes when the candle closes.</p>
            </Field>

            <Field label="RESOLVES YES IF THE CLOSE IS">
              <div className="flex gap-[6px] items-center">
                {OPS.map((o) => (
                  <button key={o} className={seg(op === o)} onClick={() => setOp(o)}>
                    {RULE_SYMBOL[o]}
                  </button>
                ))}
                <input
                  className={input}
                  value={threshold}
                  onChange={(e) => setThreshold(e.target.value)}
                  inputMode="decimal"
                  placeholder="price"
                />
              </div>
              {mid && (
                <p className="text-[10px] text-muted font-mono mt-[4px]">
                  {coin} now: {Number(mid).toFixed(4)} (Hyperliquid mid)
                </p>
              )}
            </Field>

            <Field label="QUESTION">
              <input
                className={input}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={defaultName({ coin, interval, op, threshold: threshold || "…" })}
                maxLength={64}
              />
            </Field>

            <div className="grid grid-cols-2 gap-[12px]">
              <Field label="INITIAL YES %">
                <input className={input} value={pricePct} onChange={(e) => setPricePct(e.target.value)} inputMode="numeric" />
              </Field>
              <Field label="LIQUIDITY (mUSDC)">
                <input className={input} value={liquidity} onChange={(e) => setLiquidity(e.target.value)} inputMode="decimal" />
              </Field>
            </div>

            <details className="border-t border-line pt-[12px]">
              <summary className="text-caption cursor-pointer">ADVANCED</summary>
              <div className="space-y-[14px] mt-[12px]">
                <Field label="MINIMUM SIGNATURES">
                  <input className={input} value={minSignatures} onChange={(e) => setMinSignatures(e.target.value)} inputMode="numeric" />
                  <p className="text-[10px] text-muted font-mono mt-[4px]">
                    The resolver refuses an attestation signed by fewer Molpha nodes.
                  </p>
                </Field>
                <Field label="FALLBACK RESOLVER">
                  <input className={input} value={fallback} onChange={(e) => setFallback(e.target.value)} placeholder="address" />
                  <p className="text-[10px] text-muted font-mono mt-[4px]">
                    Can settle the market by hand only if nobody submits a valid attestation within a day of the close.
                  </p>
                </Field>
              </div>
            </details>

            {!publicKey ? (
              <p className="text-[12px] text-muted font-mono">Connect a wallet to create a market.</p>
            ) : (
              <div className="space-y-[8px]">
                {!canCreate && <p className="text-[12px] text-no font-mono leading-[1.5]">{signer.reason}</p>}
                {legacy && (
                  <p className="text-[11px] text-muted font-mono leading-[1.5]">
                    Your wallet does not sign v1 transactions, so the market is created in two or three
                    transactions, signed in one prompt and sent in order.
                  </p>
                )}
                <div className="flex gap-[8px]">
                  <Button
                    variant="secondary"
                    disabled={!preview.ok || busy !== null}
                    onClick={() => run("simulate")}
                  >
                    {busy === "simulate" ? "Simulating…" : "Simulate"}
                  </Button>
                  <Button
                    className="flex-1"
                    disabled={!preview.ok || !canCreate || busy !== null}
                    onClick={() => run("create")}
                  >
                    {busy === "create" ? "Creating…" : "Create market"}
                  </Button>
                </div>
                {simResult && (
                  <p className={`text-[11px] font-mono ${simResult.err ? "text-no" : "text-yes"}`}>
                    {simResult.err
                      ? `Simulation failed: ${simResult.err}`
                      : `Simulation ok: ${simResult.units?.toLocaleString() ?? "?"} CU, ${simResult.size} bytes (v1).`}
                  </p>
                )}
              </div>
            )}
          </div>

          <aside className="border border-line p-[16px] space-y-[10px] h-fit">
            <div className="text-caption">ON CHAIN</div>
            {preview.ok ? (
              <>
                <p className="text-[13px] text-text-hi leading-[1.4]">{preview.spec.name}</p>
                <div>
                  <MetaRow label="Trading closes" value={fmtUtc(preview.spec.endTs * 1000)} />
                  <MetaRow label="Resolvable from" value={fmtUtc((preview.spec.endTs + 60) * 1000)} />
                  <MetaRow label="Fallback from" value={fmtUtc((preview.spec.endTs + 60 + 86_400) * 1000)} />
                  <MetaRow label="Rule" value={`close ${RULE_SYMBOL[op]} ${threshold}`} />
                  <MetaRow label="Value" value={`${preview.valueKind}, 4 decimals`} />
                  <MetaRow label="Min signatures" value={minSignatures} />
                  <MetaRow label="Void values" value={String(preview.voidCount)} />
                  <MetaRow
                    label="Source id"
                    value={<span title={bytesToHex(preview.spec.source.id)}>{bytesToHex(preview.spec.source.id).slice(0, 12)}…</span>}
                  />
                  <MetaRow label="Source size" value={`${preview.spec.source.bytes.length} B`} last />
                </div>
                <details>
                  <summary className="text-[10px] font-mono text-muted cursor-pointer uppercase tracking-[0.05em]">
                    Source (stored in the binding)
                  </summary>
                  <pre className="mt-[8px] text-[10px] leading-[1.5] text-text-dim whitespace-pre-wrap break-all font-mono max-h-[260px] overflow-auto">
                    {JSON.stringify(preview.spec.source.doc, null, 2)}
                  </pre>
                </details>
              </>
            ) : (
              <p className="text-[12px] text-no font-mono leading-[1.5]">{preview.error}</p>
            )}
            <p className="text-[10px] text-muted/70 font-mono leading-[1.5] pt-[6px] border-t border-line">
              One v1 transaction: binding, pm-AMM market (owned by the resolver), and your liquidity.
              It needs a wallet that signs v1 transactions (Backpack).
            </p>
          </aside>
        </div>
      </main>
    </>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="text-caption mb-[8px]">{label}</div>
      {children}
    </div>
  );
}


/** "Describe a market": Claude picks the template parameters; the form below shows what goes on chain. */
function DescribeBox({ onDraft }: { onDraft: (d: MarketDraft) => void }) {
  const status = useQuery<{ enabled: boolean; maxChars: number }>({
    queryKey: ["compose-status"],
    queryFn: async () => (await fetch("/api/compose")).json(),
    staleTime: Infinity,
  });
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ tone: "ask" | "no" | "ok"; text: string } | null>(null);
  if (!status.data?.enabled) return null;

  const draft = async () => {
    setBusy(true);
    setNote(null);
    try {
      const res = await fetch("/api/compose", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question }),
      });
      const out = (await res.json()) as ComposeResult | { error: string };
      if ("error" in out) setNote({ tone: "no", text: out.error });
      else if (out.kind === "question") setNote({ tone: "ask", text: out.ask });
      else if (out.kind === "unsupported") setNote({ tone: "no", text: out.reason });
      else {
        onDraft(out.draft);
        setNote({ tone: "ok", text: "Filled the form below. Check the candle and the rule before you create." });
      }
    } catch {
      setNote({ tone: "no", text: "Could not reach the draft service; fill the form by hand." });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border border-line-2 rounded-lg p-[12px] space-y-[8px]">
      <div className="text-caption">DESCRIBE A MARKET</div>
      <textarea
        className="w-full bg-transparent border border-line-2 focus:border-muted rounded-lg px-[12px] py-[9px] text-[13px] text-text-hi outline-none resize-none"
        rows={2}
        maxLength={status.data.maxChars}
        value={question}
        onChange={(e) => setQuestion(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && question.trim() && !busy) void draft();
        }}
        placeholder="Will SOL close above 63 at 18:00 UTC today?"
      />
      <div className="flex items-center gap-[8px]">
        <Button variant="secondary" disabled={!question.trim() || busy} onClick={() => void draft()}>
          {busy ? "Drafting…" : "Draft"}
        </Button>
        <span className="text-[10px] text-muted font-mono">
          Claude picks the template parameters; the source and rule are compiled below.
        </span>
      </div>
      {note && (
        <p className={`text-[12px] font-mono leading-[1.5] ${note.tone === "no" ? "text-no" : note.tone === "ok" ? "text-yes" : "text-text-hi"}`}>
          {note.text}
        </p>
      )}
    </div>
  );
}
