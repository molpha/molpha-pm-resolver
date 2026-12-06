"use client";

/**
 * The create form's state, shared by both tabs: the agent's draft card and the manual builder read
 * and write the same fields, so "Edit in builder" carries the draft over and the preview is one.
 */
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { GATEWAY_URL, RPC_URL, USDC_MINT, solscanTxUrl } from "@/lib/constants";
import {
  buildCreateLegacyTransactions,
  buildCreateTransaction,
  buildSpec,
  canOpen,
  checkLiquidityFunds,
  collateralBalance,
  defaultName,
  explainFailure,
  nextCandleStart,
  randomMarketId,
  sendWire,
  simulateWire,
  upcomingHours,
  upcomingWeekdays,
  type CreateForm,
} from "@/lib/resolver/create";
import {
  CPI_RELEASES,
  FOMC_MEETINGS,
  HL_CANDLE_CLOSE,
  HL_OPEN_INTEREST,
  HL_INTERVAL_MS,
  SKY_SAVINGS,
  TOKEN_SUPPLY,
  dataPointTimes,
  normalizeParams,
  templateInfo,
  valueOf,
  type BlsSeries,
  type HlInterval,
  type LiveChain,
  type OvernightRate,
  type SkyProduct,
  type SupplyToken,
  type TemplateId,
  type Tenor,
} from "@/lib/resolver/catalog/rules";
import { buildSource } from "@/lib/resolver/catalog/build";
import { bindingFieldsFromSource, marketAccounts } from "@/lib/resolver/market";
import { RESOLVER_PROGRAM_ID, type RuleOp } from "@/lib/resolver/programs";
import { v1Signer } from "@/lib/resolver/v1-signer";
import { chooseTime, type TimeChoice } from "@/lib/resolver/catalog-ui";
import type { MarketDraft } from "@/lib/resolver/compose";

/** Stands in for a missing fallback resolver in the preview only (the system program id). */
const PREVIEW_FALLBACK = "11111111111111111111111111111111";

/** Every template's fields; only the chosen template's are read. */
export interface Fields {
  coin: string;
  interval: HlInterval;
  candleStartMs: number;
  hour: string;
  series: BlsSeries;
  month: string;
  meeting: string;
  bound: "upper" | "lower";
  tenor: Tenor;
  rate: OvernightRate;
  date: string;
  chain: LiveChain;
  token: SupplyToken;
  product: SkyProduct;
}

/** Keys the agent can set; the builder tags them until the creator changes them. */
export type AgentKey = "template" | keyof Fields | "op" | "threshold";

export const fmtUtc = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";

const HL_INFO = "https://api.hyperliquid.xyz/info";

/** Hyperliquid mid prices, to suggest a threshold (public, CORS-open). */
export function useHlMids() {
  return useQuery<Record<string, string>>({
    queryKey: ["hl-mids"],
    queryFn: async () => (await fetch(HL_INFO, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "allMids" }) })).json(),
    refetchInterval: 30_000,
  });
}

/** Hyperliquid's current funding (the hour in progress) and open interest (coins) per perp. */
function useHlCtxs() {
  return useQuery<{ funding: Record<string, string>; openInterest: Record<string, string> }>({
    queryKey: ["hl-ctxs"],
    queryFn: async () => {
      const res = await fetch(HL_INFO, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "metaAndAssetCtxs" }) });
      const [meta, ctxs] = (await res.json()) as [{ universe: { name: string }[] }, { funding: string; openInterest: string }[]];
      const by = (k: "funding" | "openInterest") => Object.fromEntries(meta.universe.map((u, i) => [u.name, ctxs[i]?.[k] ?? ""]));
      return { funding: by("funding"), openInterest: by("openInterest") };
    },
    refetchInterval: 60_000,
  });
}

/**
 * The value a source would sign now, from the gateway's free preview of the same source: the builder's
 * hint for the on-chain templates. An Ethereum read is the finalized block about 20 minutes back.
 */
export function useSourceNow(source: { canonical: string } | null) {
  return useQuery<string | null>({
    queryKey: ["source-now", source?.canonical],
    enabled: !!source,
    staleTime: 300_000,
    queryFn: async () => {
      const res = await fetch(`${GATEWAY_URL}/v1/source/preview`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: JSON.parse(source!.canonical) }),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { data?: { value?: { display?: unknown } } };
      return typeof body.data?.value?.display === "string" ? body.data.value.display : null;
    },
  });
}

/** The source of raw template parameters, or null while they are incomplete. */
function sourceOf(raw: Record<string, unknown>) {
  try {
    return buildSource(normalizeParams(raw));
  } catch {
    return null;
  }
}

/** The next 48 hours, then 00:00 UTC of each day up to 400 days: slow live values are asked about further out. */
function liveHours(nowMs: number): string[] {
  const hours = upcomingHours(nowMs, 48);
  const day0 = Math.floor(nowMs / 86_400_000) + 3;
  const days = Array.from({ length: 397 }, (_, i) => `${new Date((day0 + i) * 86_400_000).toISOString().slice(0, 10)}T00`);
  return [...hours, ...days];
}

const EXAMPLE_SOLANA_USDC = sourceOf({ template: TOKEN_SUPPLY, chain: "solana", token: "USDC", hour: "2027-01-01T00" });
const EXAMPLE_SUSDS = sourceOf({ template: SKY_SAVINGS, product: "susds", hour: "2027-01-01T00" });

export type Choice = TimeChoice;

export function useCreateForm() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { connection } = useConnection();
  const { publicKey, wallet, signAllTransactions } = useWallet();
  const mids = useHlMids();

  const [template, setTemplateState] = useState<TemplateId>(HL_CANDLE_CLOSE);
  const [fields, setFields] = useState<Fields>(() => ({
    coin: "SOL",
    interval: "1h",
    candleStartMs: nextCandleStart("1h"),
    hour: "",
    series: "cpi",
    month: "",
    meeting: "",
    bound: "upper",
    tenor: "10Y",
    rate: "sofr",
    date: "",
    chain: "solana",
    token: "USDC",
    product: "susds",
  }));
  const [op, setOpState] = useState<RuleOp>("gt");
  const [threshold, setThresholdState] = useState("");
  const [minSignatures, setMinSignatures] = useState("3");
  const [fallback, setFallback] = useState("");
  const [name, setName] = useState("");
  const [pricePct, setPricePct] = useState("50");
  const [liquidity, setLiquidity] = useState("100");
  // The creator funds the initial liquidity: without enough mUSDC, pm-AMM refuses the deposit.
  const collateral = useQuery({
    queryKey: ["create-collateral", publicKey?.toBase58(), USDC_MINT.toBase58()],
    queryFn: () => collateralBalance(connection, publicKey!, USDC_MINT),
    enabled: !!publicKey,
    refetchInterval: 15_000,
  });
  const [busy, setBusy] = useState<null | "simulate" | "create">(null);
  const [simResult, setSimResult] = useState<{ err: string | null; units: number | null; size: number } | null>(null);
  const [agentSet, setAgentSet] = useState<ReadonlySet<AgentKey>>(new Set());
  const ctxs = useHlCtxs();

  const untag = (...keys: AgentKey[]) =>
    setAgentSet((s) => {
      if (!keys.some((k) => s.has(k))) return s;
      const n = new Set(s);
      keys.forEach((k) => n.delete(k));
      return n;
    });

  const set = (over: Partial<Fields>) => {
    setFields((f) => ({ ...f, ...over }));
    untag(...(Object.keys(over) as AgentKey[]));
    setSimResult(null);
  };
  const setTemplate = (t: TemplateId) => {
    if (t === template) return;
    setTemplateState(t);
    setThresholdState("");
    setName("");
    setSimResult(null);
    setAgentSet(new Set());
  };
  const setOp = (o: RuleOp) => {
    setOpState(o);
    untag("op");
  };
  const setThreshold = (t: string) => {
    setThresholdState(t);
    untag("threshold");
  };

  /** Fill the form from an agent draft; the keys it set are tagged in the builder. */
  /** Fill the form from a draft; `tagged` marks the fields as the agent's (off for a picked example). */
  const applyDraft = (d: Pick<MarketDraft, "params" | "op" | "threshold">, tagged = true) => {
    const { template: t, ...rest } = d.params;
    setTemplateState(t);
    setFields((f) => ({ ...f, ...(rest as Partial<Fields>) }));
    setOpState(d.op);
    setThresholdState(d.threshold);
    setName("");
    setSimResult(null);
    setAgentSet(tagged ? new Set<AgentKey>(["template", "op", "threshold", ...(Object.keys(rest) as AgentKey[])]) : new Set<AgentKey>());
  };

  // Defaults that depend on outside state: the wallet (fallback) and the live price (threshold).
  useEffect(() => {
    if (publicKey && !fallback) setFallback(publicKey.toBase58());
  }, [publicKey, fallback]);
  const mid = template === HL_CANDLE_CLOSE ? mids.data?.[fields.coin] : undefined;
  useEffect(() => {
    if (mid && !threshold) setThresholdState(Number(mid).toFixed(2));
  }, [mid, threshold]);
  const oiNow = template === HL_OPEN_INTEREST ? ctxs.data?.openInterest[fields.coin] : undefined;
  useEffect(() => {
    if (oiNow && Number(oiNow) > 0 && !threshold) setThresholdState(String(Math.round(Number(oiNow))));
  }, [oiNow, threshold]);

  // Time fields offer what can still open now, and keep an explicit choice that no longer can (see chooseTime).
  const nowMs = Date.now();
  const nowSecs = Math.floor(nowMs / 1000);
  const choose = (k: "hour" | "month" | "meeting" | "date", candidates: readonly string[]): Choice =>
    chooseTime(candidates, fields[k], (v) => canOpen({ ...fields, template, [k]: v }, nowSecs));
  const onChain = template === TOKEN_SUPPLY || template === SKY_SAVINGS;
  const choices = {
    hours: choose("hour", onChain ? liveHours(nowMs) : upcomingHours(nowMs, 48)),
    months: choose("month", Object.keys(CPI_RELEASES)),
    meetings: choose("meeting", FOMC_MEETINGS),
    // From a few days back: an overnight rate for Friday is published, and can be traded until, Monday.
    dates: choose("date", upcomingWeekdays(nowMs - 4 * 86_400_000, 18)),
  };
  const effective: Fields = { ...fields, hour: choices.hours.value, month: choices.months.value, meeting: choices.meetings.value, date: choices.dates.value };
  const rawParams = { ...effective, template };

  // The on-chain templates' live value, for the hint and a first threshold (a source names no time).
  const liveSource = onChain ? sourceOf(rawParams) : null;
  const sourceNow = useSourceNow(liveSource);
  const chainNow = onChain ? (sourceNow.data ?? undefined) : undefined;
  useEffect(() => {
    if (chainNow && Number(chainNow) > 0 && !threshold) {
      setThresholdState(template === SKY_SAVINGS ? Number(chainNow).toFixed(4) : String(Math.round(Number(chainNow))));
    }
  }, [chainNow, threshold, template]);
  const exampleUsdc = useSourceNow(EXAMPLE_SOLANA_USDC);
  const exampleSusds = useSourceNow(EXAMPLE_SUSDS);

  const len = HL_INTERVAL_MS[fields.interval];
  const { interval, candleStartMs } = fields;
  const candleChoices = useMemo(() => {
    const first = nextCandleStart(interval);
    const next = Array.from({ length: 8 }, (_, i) => first + i * len);
    // A drafted candle further out than the next eight stays selectable.
    return next.includes(candleStartMs) || candleStartMs < first ? next : [...next, candleStartMs];
  }, [interval, len, candleStartMs]);

  /** Trading close for one choice of a time field, for its option label. */
  const closesLabel = (over: Partial<Fields>) => {
    try {
      return fmtUtc(dataPointTimes(normalizeParams({ ...rawParams, ...over })).closesAt * 1000);
    } catch {
      return "?";
    }
  };

  const form: CreateForm = {
    params: rawParams,
    op,
    threshold,
    minSignatures: Number(minSignatures),
    fallback,
    name,
    priceBps: Math.round(Number(pricePct) * 100),
    liquidity: Number(liquidity) || 0,
    collateralMint: USDC_MINT,
  };

  // Live preview of what goes on chain (or the first validation error). Without a fallback yet
  // (no wallet), the rows still show; `fallbackMissing` blocks create, and `run` re-checks the real form.
  const paramsKey = JSON.stringify(rawParams);
  const preview = useMemo(() => {
    try {
      const fallbackMissing = !form.fallback.trim();
      const spec = buildSpec(fallbackMissing ? { ...form, fallback: PREVIEW_FALLBACK } : form, BigInt(0), Math.floor(Date.now() / 1000));
      const { valueKind, voidValues } = bindingFieldsFromSource(spec.source);
      return { ok: true as const, spec, params: normalizeParams(form.params), valueKind, voidCount: voidValues.length, fallbackMissing };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paramsKey, op, threshold, minSignatures, fallback, name, pricePct]);

  let namePlaceholder = "";
  try {
    namePlaceholder = defaultName(normalizeParams(rawParams), op, threshold || "…");
  } catch {
    // incomplete parameters: no suggestion
  }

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
        const raw = e instanceof Error ? e.message : JSON.stringify(e);
        const logs = (e as { logs?: unknown }).logs;
        const why = Array.isArray(logs) && logs.length > 0 ? explainFailure(raw, logs as string[]) : raw;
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
      const short = checkLiquidityFunds(form.liquidity, await collateralBalance(connection, publicKey, form.collateralMint));
      if (short) {
        if (mode === "simulate") setSimResult({ err: short, units: null, size: 0 });
        else toast.error("Not enough mUSDC", { description: short });
        return;
      }
      const built = await buildCreateTransaction(connection, RPC_URL, publicKey, spec, form.liquidity);
      // Simulate the whole market as one v1 transaction before any prompt, for every wallet: a legacy
      // create that fails after its first transaction leaves a binding holding the creator's rent.
      const sim = await simulateWire(RPC_URL, built.wire);
      if (sim.err) console.warn("simulation logs", sim.logs);
      if (mode === "simulate") {
        setSimResult({ err: sim.err, units: sim.unitsConsumed, size: built.size });
        return;
      }
      if (sim.err) throw new Error(sim.err);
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

  return {
    template,
    setTemplate,
    info: templateInfo(template),
    /** The value's type, decimals and unit for the chosen parameters (a supply market's are the token's). */
    value: (() => {
      try {
        return valueOf(normalizeParams(rawParams));
      } catch {
        return templateInfo(template).value;
      }
    })(),
    fields,
    set,
    choices,
    candleChoices,
    closesLabel,
    op,
    setOp,
    threshold,
    setThreshold,
    minSignatures,
    setMinSignatures,
    fallback,
    setFallback,
    name,
    setName,
    namePlaceholder,
    pricePct,
    setPricePct,
    liquidity,
    setLiquidity,
    /** The wallet's mUSDC in atomic units (undefined until read), and why it cannot fund the liquidity. */
    collateral: {
      balance: collateral.data,
      short: collateral.data === undefined ? null : checkLiquidityFunds(Number(liquidity) || 0, collateral.data),
    },
    mids: mids.data,
    mid,
    funding: ctxs.data?.funding,
    openInterest: ctxs.data?.openInterest,
    chainNow,
    solanaUsdcSupply: exampleUsdc.data ?? undefined,
    susdsApy: exampleSusds.data ?? undefined,
    preview,
    agentSet,
    applyDraft,
    wallet: { connected: !!publicKey, canCreate, legacy, reason: signer.ok ? null : signer.reason },
    busy,
    simResult,
    run,
  };
}

export type CreateFormState = ReturnType<typeof useCreateForm>;
