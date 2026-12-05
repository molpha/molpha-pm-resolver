/**
 * The three programs a market touches: the resolver (our IDL), pm-AMM (its published IDL at d5b407b)
 * and Molpha (release `MoLFzbM…`). The IDLs are vendored under `src/idl/`; the keeper's
 * `idl.test.ts` checks the resolver copy against `target/idl` when a build is present.
 */
import { AnchorProvider, BorshAccountsCoder, Program, Wallet, web3, type Idl } from "@anchor-lang/core";
import { getBase58Decoder, getBase58Encoder } from "@solana/kit";
import molphaIdl from "./idl/molpha.json" with { type: "json" };
import resolverIdl from "./idl/molpha_resolver.json" with { type: "json" };
import pmAmmIdl from "./idl/pm_amm.json" with { type: "json" };

type AddressedIdl = Idl & { address: string };
export const RESOLVER_IDL = resolverIdl as unknown as AddressedIdl;
export const PM_AMM_IDL = pmAmmIdl as unknown as AddressedIdl;
export const MOLPHA_IDL = molphaIdl as unknown as AddressedIdl;

/** The resolver's devnet deployment, from its IDL. */
export const RESOLVER_PROGRAM_ID = new web3.PublicKey(RESOLVER_IDL.address);
export const PM_AMM_PROGRAM_ID = new web3.PublicKey(PM_AMM_IDL.address);
export const MOLPHA_PROGRAM_ID = new web3.PublicKey(MOLPHA_IDL.address);

export const resolverCoder = new BorshAccountsCoder(RESOLVER_IDL);
export const pmAmmCoder = new BorshAccountsCoder(PM_AMM_IDL);

const pda = (programId: web3.PublicKey, ...seeds: (Buffer | Uint8Array)[]) =>
  web3.PublicKey.findProgramAddressSync(seeds, programId)[0];

const u64le = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
};
const u32le = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v);
  return b;
};

export const marketPda = (marketId: bigint) => pda(PM_AMM_PROGRAM_ID, Buffer.from("market"), u64le(marketId));
export const bindingPda = (resolver: web3.PublicKey, market: web3.PublicKey) => pda(resolver, Buffer.from("binding"), market.toBuffer());
export const authPda = (resolver: web3.PublicKey, market: web3.PublicKey) => pda(resolver, Buffer.from("auth"), market.toBuffer());
/**
 * The canonical Registry snapshot of `version` under a Molpha program (default: the one in the vendored IDL);
 * the resolver rejects any other account.
 */
export const registryPda = (version: number, molphaProgram: web3.PublicKey = MOLPHA_PROGRAM_ID) =>
  pda(molphaProgram, Buffer.from("molpha_registry"), u32le(version));

export type ValueKind = "int256" | "uint256" | "word";
export type RuleOp = "gt" | "gte" | "lt" | "lte" | "eq";
export type BindingStatus = "ready" | "live" | "writing";

/** Byte offsets of `Binding` fixed fields (`state.rs`), for `getProgramAccounts` filters. */
export const BINDING_SOURCE_ID_OFFSET = 72;
export const BINDING_STATUS_OFFSET = 203;
export const BINDING_STATUS_LIVE = 1; // BindingStatus: Ready = 0, Live = 1, Writing = 2 (begin_binding)
/** Fixed bytes before the vectors in the layout without `observe_before` (where that field now sits). */
export const BINDING_LEGACY_PREFIX = BINDING_STATUS_OFFSET + 3;

export interface BindingView {
  address: web3.PublicKey;
  market: web3.PublicKey;
  creator: web3.PublicKey;
  sourceId: Uint8Array;
  marketId: bigint;
  endTs: number;
  valueKind: ValueKind;
  ruleOp: RuleOp;
  ruleThreshold: Uint8Array;
  minSignatures: number;
  observeAfter: number;
  /** Latest round time accepted (inclusive, unix s); 0 = no closing window. */
  observeBefore: number;
  fallbackResolver: web3.PublicKey | null;
  fallbackAfter: number;
  status: BindingStatus;
  /** Still in the layout before `observe_before`: the program reads it only after `migrate_binding`. */
  legacy: boolean;
  voidValues: Uint8Array[];
  preimage: Uint8Array;
}

const variant = <T extends string>(e: unknown): T => Object.keys(e as object)[0]!.toLowerCase() as T;
const bytes = (v: unknown) => Uint8Array.from(v as number[]);
const int = (v: { toString(): string }) => Number(v.toString());

/** End of the two vectors when `prefix` fixed bytes precede them, or null if they do not parse. */
function vectorsEnd(data: Uint8Array, prefix: number): number | null {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (prefix + 4 > data.length) return null;
  const at = prefix + 4 + view.getUint32(prefix, true) * 32;
  if (at + 4 > data.length) return null;
  return at + 4 + view.getUint32(at, true);
}

/**
 * The account's length if it is a `Ready`/`Live` binding in the layout before `observe_before` that
 * fills its account exactly and does not also read as a current one (the program's `legacy_len`).
 */
export function legacyBindingLen(data: Uint8Array): number | null {
  const disc = resolverCoder.memcmp("Binding");
  const want = getBase58Encoder().encode(disc.bytes as string);
  if (data.length < BINDING_LEGACY_PREFIX || want.some((b, i) => data[i] !== b)) return null;
  if (data[BINDING_STATUS_OFFSET]! > 1) return null;
  const old = vectorsEnd(data, BINDING_LEGACY_PREFIX);
  return old === data.length && vectorsEnd(data, BINDING_LEGACY_PREFIX + 8) !== data.length ? old : null;
}

export function decodeBinding(address: web3.PublicKey, data: Buffer): BindingView {
  // An account `migrate_binding` has not moved yet reads as the same binding with no window.
  const legacy = legacyBindingLen(data) !== null;
  if (legacy) data = Buffer.concat([data.subarray(0, BINDING_LEGACY_PREFIX), Buffer.alloc(8), data.subarray(BINDING_LEGACY_PREFIX)]);
  // A standalone Anchor 1.2 coder keeps the IDL's snake_case names (only `Program` camelCases them).
  const b = resolverCoder.decode("Binding", data) as Record<string, any>;
  const fallback = b.fallback_resolver as web3.PublicKey;
  return {
    address,
    market: b.market,
    creator: b.creator,
    sourceId: bytes(b.source_id),
    marketId: BigInt(b.market_id.toString()),
    endTs: int(b.end_ts),
    valueKind: variant(b.value_kind),
    ruleOp: variant(b.rule_op),
    ruleThreshold: bytes(b.rule_threshold),
    minSignatures: b.min_signatures,
    observeAfter: int(b.observe_after),
    observeBefore: int(b.observe_before),
    fallbackResolver: fallback.equals(web3.PublicKey.default) ? null : fallback,
    fallbackAfter: int(b.fallback_after),
    status: variant(b.status),
    legacy,
    voidValues: (b.void_values as number[][]).map(bytes),
    preimage: Uint8Array.from(b.source_preimage as Buffer),
  };
}

/** Every `Binding` the program owns, in any status and either layout. */
export async function listAllBindings(connection: web3.Connection, resolver: web3.PublicKey): Promise<BindingView[]> {
  const disc = resolverCoder.memcmp("Binding");
  const accounts = await connection.getProgramAccounts(resolver, { filters: [{ memcmp: { offset: disc.offset!, bytes: disc.bytes! } }] });
  return accounts.map((a) => decodeBinding(a.pubkey, a.account.data));
}

/** Every `Binding` whose market is live (created, so pm-AMM knows our PDA as its authority). */
export async function listLiveBindings(connection: web3.Connection, resolver: web3.PublicKey): Promise<BindingView[]> {
  const disc = resolverCoder.memcmp("Binding");
  const accounts = await connection.getProgramAccounts(resolver, {
    filters: [
      { memcmp: { offset: disc.offset!, bytes: disc.bytes! } },
      { memcmp: { offset: BINDING_STATUS_OFFSET, bytes: getBase58Decoder().decode(Uint8Array.of(BINDING_STATUS_LIVE)) } },
    ],
  });
  return accounts.map((a) => decodeBinding(a.pubkey, a.account.data));
}

export interface MarketView {
  authority: web3.PublicKey;
  marketId: bigint;
  endTs: number;
  resolved: boolean;
  /** 0 unresolved, 1 Yes, 2 No. */
  winningSide: number;
  name: string;
}

export function decodeMarket(data: Buffer): MarketView {
  const m = pmAmmCoder.decode("Market", data) as Record<string, any>;
  return {
    authority: m.authority,
    marketId: BigInt(m.market_id.toString()),
    endTs: int(m.end_ts),
    resolved: m.resolved,
    winningSide: m.winning_side,
    name: m.name,
  };
}

/** The resolver program client; with no keypair it can still build instructions and read accounts. */
export function resolverProgram(connection: web3.Connection, programId: string | web3.PublicKey | null = null, keypair?: web3.Keypair): Program {
  const address = programId ? new web3.PublicKey(programId).toBase58() : RESOLVER_IDL.address;
  const provider = new AnchorProvider(connection, new Wallet(keypair ?? web3.Keypair.generate()), { commitment: "confirmed" });
  return new Program({ ...RESOLVER_IDL, address } as Idl, provider);
}
