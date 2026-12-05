/**
 * Browser port of `keeper/src/programs.ts`: the resolver and pm-AMM IDLs (vendored copies of
 * `keeper/idl/`), PDAs, and decoders for `Binding` and the resolver's events.
 */
import { BorshAccountsCoder, BorshEventCoder, web3, type Idl } from "@anchor-lang/core";
import { getBase58Decoder } from "@solana/kit";
import resolverIdl from "./idl/molpha_resolver.json";
import pmAmmIdl from "./idl/pm_amm.json";

export const RESOLVER_IDL = resolverIdl as Idl & { address: string };
export const PM_AMM_IDL = pmAmmIdl as Idl & { address: string };

/** Override with NEXT_PUBLIC_RESOLVER_PROGRAM_ID for another deploy. */
export const RESOLVER_PROGRAM_ID = new web3.PublicKey(
  process.env.NEXT_PUBLIC_RESOLVER_PROGRAM_ID || RESOLVER_IDL.address,
);
export const PM_AMM_PROGRAM_ID = new web3.PublicKey(PM_AMM_IDL.address);

export const resolverCoder = new BorshAccountsCoder(RESOLVER_IDL);
export const resolverEvents = new BorshEventCoder(RESOLVER_IDL);

export const pda = (programId: web3.PublicKey, ...seeds: Uint8Array[]) =>
  web3.PublicKey.findProgramAddressSync(seeds, programId)[0];

const utf8 = (s: string) => new TextEncoder().encode(s);
const u64le = (v: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
};

export const marketPda = (marketId: bigint) => pda(PM_AMM_PROGRAM_ID, utf8("market"), u64le(marketId));
export const bindingPda = (market: web3.PublicKey, resolver = RESOLVER_PROGRAM_ID) =>
  pda(resolver, utf8("binding"), market.toBytes());
export const authPda = (market: web3.PublicKey, resolver = RESOLVER_PROGRAM_ID) =>
  pda(resolver, utf8("auth"), market.toBytes());

export type ValueKind = "int256" | "uint256" | "word";
export type RuleOp = "gt" | "gte" | "lt" | "lte" | "eq";
export type BindingStatus = "ready" | "live" | "writing";

/** Byte offset of `Binding.status` (`state.rs`), for `getProgramAccounts` filters. */
export const BINDING_STATUS_OFFSET = 203;
export const BINDING_STATUS_LIVE = 1;

export interface BindingView {
  address: string;
  market: string;
  creator: string;
  sourceId: Uint8Array;
  marketId: bigint;
  endTs: number;
  valueKind: ValueKind;
  ruleOp: RuleOp;
  ruleThreshold: Uint8Array;
  minSignatures: number;
  observeAfter: number;
  fallbackResolver: string | null;
  fallbackAfter: number;
  status: BindingStatus;
  voidValues: Uint8Array[];
  preimage: Uint8Array;
}

const variant = <T extends string>(e: unknown): T => Object.keys(e as object)[0]!.toLowerCase() as T;
const bytes = (v: unknown) => Uint8Array.from(v as ArrayLike<number>);
const int = (v: { toString(): string }) => Number(v.toString());

export function decodeBinding(address: web3.PublicKey, data: Uint8Array): BindingView {
  // A standalone Anchor coder keeps the IDL's snake_case field names.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const b = resolverCoder.decode("Binding", data as Buffer) as Record<string, any>;
  const fallback = b.fallback_resolver as web3.PublicKey;
  return {
    address: address.toBase58(),
    market: (b.market as web3.PublicKey).toBase58(),
    creator: (b.creator as web3.PublicKey).toBase58(),
    sourceId: bytes(b.source_id),
    marketId: BigInt(b.market_id.toString()),
    endTs: int(b.end_ts),
    valueKind: variant(b.value_kind),
    ruleOp: variant(b.rule_op),
    ruleThreshold: bytes(b.rule_threshold),
    minSignatures: b.min_signatures,
    observeAfter: int(b.observe_after),
    fallbackResolver: fallback.equals(web3.PublicKey.default) ? null : fallback.toBase58(),
    fallbackAfter: int(b.fallback_after),
    status: variant(b.status),
    voidValues: (b.void_values as number[][]).map(bytes),
    preimage: bytes(b.source_preimage),
  };
}

/** Every `Binding` whose pm-AMM market exists (status Live). */
export async function listLiveBindings(connection: web3.Connection): Promise<BindingView[]> {
  const disc = resolverCoder.memcmp("Binding");
  const accounts = await connection.getProgramAccounts(RESOLVER_PROGRAM_ID, {
    filters: [
      { memcmp: { offset: disc.offset!, bytes: disc.bytes! } },
      {
        memcmp: {
          offset: BINDING_STATUS_OFFSET,
          bytes: getBase58Decoder().decode(Uint8Array.of(BINDING_STATUS_LIVE)),
        },
      },
    ],
  });
  return accounts.map((a) => decodeBinding(a.pubkey, a.account.data));
}

export interface ResolvedEvent {
  kind: "molpha";
  signature: string;
  blockTime: number | null;
  sourceId: Uint8Array;
  value: Uint8Array;
  timestampMs: bigint;
  registryVersion: number;
  signaturesRequired: number;
  side: "yes" | "no";
  cranker: string;
}

export interface FallbackResolvedEvent {
  kind: "fallback";
  signature: string;
  blockTime: number | null;
  side: "yes" | "no";
  resolver: string;
}

/** Decode the resolver's `Resolved` / `FallbackResolved` event from a transaction's logs. */
export function parseResolution(
  logs: string[],
  signature: string,
  blockTime: number | null,
): ResolvedEvent | FallbackResolvedEvent | null {
  const prefix = "Program data: ";
  for (const line of logs) {
    if (!line.startsWith(prefix)) continue;
    const ev = resolverEvents.decode(line.slice(prefix.length));
    if (!ev) continue;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = ev.data as Record<string, any>;
    if (ev.name === "Resolved") {
      return {
        kind: "molpha",
        signature,
        blockTime,
        sourceId: bytes(d.source_id),
        value: bytes(d.value),
        timestampMs: BigInt(d.timestamp_ms.toString()),
        registryVersion: d.registry_version,
        signaturesRequired: d.signatures_required,
        side: variant(d.side),
        cranker: (d.cranker as web3.PublicKey).toBase58(),
      };
    }
    if (ev.name === "FallbackResolved") {
      return {
        kind: "fallback",
        signature,
        blockTime,
        side: variant(d.side),
        resolver: (d.resolver as web3.PublicKey).toBase58(),
      };
    }
  }
  return null;
}
