/**
 * Browser port of `keeper/src/market.ts`: `init_binding` + `create_market` (+ optional pm-AMM
 * `deposit_liquidity`) as ONE v1 transaction message. `app/src/lib/resolver/market.test.ts` checks
 * the bytes against the keeper's golden `fixtures/keeper_create_v1.json`.
 *
 * The binding's `value_kind` and `void_values` come from the source (`bindingFieldsFromSource`),
 * never from user input: the program cannot parse the preimage to check them.
 */
import { AnchorProvider, BN, Program, web3, type Idl } from "@anchor-lang/core";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getTransactionEncoder,
  pipe,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageLoadedAccountsDataSizeLimit,
  type Blockhash,
  type Instruction,
} from "@solana/kit";
import { fallbackWords, hexToBytes, type ParsedSource } from "@molpha/sdk";
import {
  authPda,
  bindingPda,
  marketPda,
  pda,
  PM_AMM_IDL,
  PM_AMM_PROGRAM_ID,
  RESOLVER_IDL,
  type RuleOp,
  type ValueKind,
} from "./programs";

export const MPL_TOKEN_METADATA_ID = new web3.PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const TOKEN_PROGRAM_ID = new web3.PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM_ID = new web3.PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const RENT_SYSVAR = new web3.PublicKey("SysvarRent111111111111111111111111111111111");

/** Program limits the client checks before sending (`constants.rs`). */
export const MAX_PREIMAGE_LEN = 2048;
export const MAX_VOID_VALUES = 4;
export const MIN_SETTLE_SECS = 60;
export const MIN_FALLBACK_DELAY_SECS = 86_400;
/** Closing window bounds (`observe_before - observe_after`). */
export const MIN_WINDOW_SECS = 30;
export const MAX_WINDOW_SECS = 3_600;
export const V1_MAX_TRANSACTION_SIZE = 4096;
/** In v1 an unset compute-unit or loaded-data limit means 0, not a default: always set both. */
export const CREATE_CU_LIMIT = 400_000;
export const CREATE_WITH_LIQUIDITY_CU_LIMIT = 800_000;
export const MAX_LOADED_ACCOUNTS_DATA = 64 * 1024 * 1024;

const utf8 = (s: string) => new TextEncoder().encode(s);

export const ata = (owner: web3.PublicKey, mint: web3.PublicKey) =>
  pda(ATA_PROGRAM_ID, owner.toBytes(), TOKEN_PROGRAM_ID.toBytes(), mint.toBytes());
const metadataPda = (mint: web3.PublicKey) =>
  pda(MPL_TOKEN_METADATA_ID, utf8("metadata"), MPL_TOKEN_METADATA_ID.toBytes(), mint.toBytes());

/** Every account `create_market` touches for a market id. */
export function marketAccounts(resolver: web3.PublicKey, marketId: bigint, collateralMint: web3.PublicKey) {
  const market = marketPda(marketId);
  const auth = authPda(market, resolver);
  const yesMint = pda(PM_AMM_PROGRAM_ID, utf8("yes_mint"), market.toBytes());
  const noMint = pda(PM_AMM_PROGRAM_ID, utf8("no_mint"), market.toBytes());
  return {
    market,
    binding: bindingPda(market, resolver),
    auth,
    yesMint,
    noMint,
    vault: pda(PM_AMM_PROGRAM_ID, utf8("vault"), market.toBytes()),
    yesMetadata: metadataPda(yesMint),
    noMetadata: metadataPda(noMint),
    authFeeAccount: ata(auth, collateralMint),
  };
}

/** `value_kind` from `output.type`, `void_values` from the source's fallback words. */
export function bindingFieldsFromSource(src: ParsedSource): { valueKind: ValueKind; voidValues: Uint8Array[] } {
  const type = src.doc.output.type;
  const valueKind: ValueKind = type === "int256" ? "int256" : type === "uint256" ? "uint256" : "word";
  const voidValues = fallbackWords(src).map((w) => hexToBytes(w));
  if (voidValues.length > MAX_VOID_VALUES) {
    throw new Error(`source has ${voidValues.length} fallback words, the program keeps ${MAX_VOID_VALUES}`);
  }
  return { valueKind, voidValues };
}

export interface MarketSpec {
  marketId: bigint;
  /** pm-AMM close, unix seconds (must be more than 300 s ahead when sent). */
  endTs: number;
  source: ParsedSource;
  ruleOp: RuleOp;
  /** In the source's value encoding (`encodeInt256Decimal` for int256). */
  threshold: Uint8Array;
  minSignatures: number;
  /** Default `endTs + 60`. */
  observeAfter?: number;
  /** Latest round time accepted, inclusive; 0 or absent = no closing window (live sources need one). */
  observeBefore?: number;
  fallbackResolver: web3.PublicKey;
  /** Default `observeAfter + 1 day`. */
  fallbackAfter?: number;
  name: string;
  initialPriceBps: number;
  collateralMint: web3.PublicKey;
  /** Lamports lent to the auth PDA for pm-AMM's rent; the rest is swept back. Default 0.1 SOL. */
  rentBudget?: bigint;
}

const variant = (name: string) => ({ [name]: {} });

function initArgs(spec: MarketSpec) {
  const { valueKind, voidValues } = bindingFieldsFromSource(spec.source);
  if (valueKind === "word" && spec.ruleOp !== "eq") throw new Error("a word value only takes EQ");
  if (spec.source.bytes.length > MAX_PREIMAGE_LEN) {
    throw new Error(`source is ${spec.source.bytes.length} bytes, the program keeps ${MAX_PREIMAGE_LEN}`);
  }
  const observeAfter = spec.observeAfter ?? spec.endTs + MIN_SETTLE_SECS;
  const observeBefore = spec.observeBefore ?? 0;
  if (observeBefore !== 0 && (observeBefore < observeAfter + MIN_WINDOW_SECS || observeBefore > observeAfter + MAX_WINDOW_SECS)) {
    throw new Error(`observeBefore must be 0 or ${MIN_WINDOW_SECS} s to ${MAX_WINDOW_SECS} s after observeAfter`);
  }
  const fallbackAfter = spec.fallbackAfter ?? observeAfter + MIN_FALLBACK_DELAY_SECS;
  if (spec.fallbackResolver.equals(web3.PublicKey.default)) throw new Error("a fallback resolver is required");
  return {
    marketId: new BN(spec.marketId.toString()),
    endTs: new BN(spec.endTs),
    sourceId: Array.from(spec.source.id),
    sourcePreimage: Buffer.from(spec.source.bytes),
    valueKind: variant(valueKind),
    ruleOp: variant(spec.ruleOp),
    ruleThreshold: Array.from(spec.threshold),
    minSignatures: spec.minSignatures,
    observeAfter: new BN(observeAfter),
    observeBefore: new BN(observeBefore),
    fallbackResolver: spec.fallbackResolver,
    fallbackAfter: new BN(fallbackAfter),
    voidValues: voidValues.map((v) => Array.from(v)),
  };
}

/** Programs for building instructions only: the provider's wallet never signs. */
function readOnlyProvider(connection: web3.Connection) {
  const wallet = {
    publicKey: web3.PublicKey.default,
    signTransaction: () => Promise.reject(new Error("read-only provider")),
    signAllTransactions: () => Promise.reject(new Error("read-only provider")),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new AnchorProvider(connection, wallet as any, { commitment: "confirmed" });
}

export function resolverProgram(connection: web3.Connection, programId?: web3.PublicKey): Program {
  const idl = programId ? { ...RESOLVER_IDL, address: programId.toBase58() } : RESOLVER_IDL;
  return new Program(idl as Idl, readOnlyProvider(connection));
}

export function pmAmmProgram(connection: web3.Connection): Program {
  return new Program(PM_AMM_IDL as Idl, readOnlyProvider(connection));
}

/**
 * Instruction data without Anchor's coder buffer: `BorshInstructionCoder.encode` writes into a fixed
 * 1000-byte buffer, and an `init_binding` with a source over ~850 bytes (CPI YoY is 961) overflows it.
 */
export function encodeInstructionData(program: Program, name: string, args: Record<string, unknown>): Buffer {
  const layouts = (program.coder.instruction as unknown as { ixLayouts?: Map<string, { discriminator: number[]; layout: { encode(src: unknown, b: Buffer): number } }> }).ixLayouts;
  const enc = layouts?.get(name);
  if (!enc) throw new Error(`no instruction layout for ${name}`);
  const buf = Buffer.alloc(16_384);
  const len = enc.layout.encode(args, buf);
  return Buffer.concat([Buffer.from(enc.discriminator), buf.subarray(0, len)]);
}

export async function initBindingInstruction(program: Program, creator: web3.PublicKey, spec: MarketSpec) {
  const a = marketAccounts(program.programId, spec.marketId, spec.collateralMint);
  const args = initArgs(spec);
  // Accounts from Anchor's builder (on a one-byte preimage it can encode), data at full size.
  const ix = await program.methods
    .initBinding!({ ...args, sourcePreimage: Buffer.alloc(1) })
    .accountsStrict({ creator, market: a.market, binding: a.binding, systemProgram: web3.SystemProgram.programId })
    .instruction();
  ix.data = encodeInstructionData(program, "initBinding", { args });
  return ix;
}

export async function createMarketInstruction(program: Program, creator: web3.PublicKey, spec: MarketSpec) {
  const a = marketAccounts(program.programId, spec.marketId, spec.collateralMint);
  return program.methods
    .createMarket!({
      name: spec.name,
      initialPriceBps: spec.initialPriceBps,
      rentBudget: new BN((spec.rentBudget ?? BigInt(100_000_000)).toString()),
    })
    .accountsStrict({
      creator,
      binding: a.binding,
      auth: a.auth,
      market: a.market,
      collateralMint: spec.collateralMint,
      yesMint: a.yesMint,
      noMint: a.noMint,
      vault: a.vault,
      yesMetadata: a.yesMetadata,
      noMetadata: a.noMetadata,
      authFeeAccount: a.authFeeAccount,
      tokenMetadataProgram: MPL_TOKEN_METADATA_ID,
      pmAmmProgram: PM_AMM_PROGRAM_ID,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ATA_PROGRAM_ID,
      systemProgram: web3.SystemProgram.programId,
      rent: RENT_SYSVAR,
    })
    .instruction();
}

/** pm-AMM `deposit_liquidity`: anyone may seed a market; swaps fail until someone does. */
export async function depositLiquidityInstruction(
  pm: Program,
  signer: web3.PublicKey,
  marketId: bigint,
  collateralMint: web3.PublicKey,
  amountAtomic: bigint,
) {
  const market = marketPda(marketId);
  return pm.methods
    .depositLiquidity!(new BN(amountAtomic.toString()))
    .accountsStrict({
      signer,
      market,
      collateralMint,
      vault: pda(PM_AMM_PROGRAM_ID, utf8("vault"), market.toBytes()),
      userCollateral: ata(signer, collateralMint),
      lpPosition: pda(PM_AMM_PROGRAM_ID, utf8("lp"), market.toBytes(), signer.toBytes()),
      systemProgram: web3.SystemProgram.programId,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
}

export function toKitInstruction(ix: web3.TransactionInstruction): Instruction {
  return {
    programAddress: address(ix.programId.toBase58()),
    accounts: ix.keys.map((k) => ({
      address: address(k.pubkey.toBase58()),
      role: k.isSigner
        ? k.isWritable
          ? AccountRole.WRITABLE_SIGNER
          : AccountRole.READONLY_SIGNER
        : k.isWritable
          ? AccountRole.WRITABLE
          : AccountRole.READONLY,
    })),
    data: new Uint8Array(ix.data),
  };
}

/** Legacy (and v0) wire limit: what wallets without v1 support can sign. */
export const LEGACY_MAX_TRANSACTION_SIZE = 1232;
/** Preimage bytes in `begin_binding`; the HL candle source (854 B) is begin(700) + append(154). */
export const BEGIN_CHUNK = 700;
/** Preimage bytes per middle `append_preimage` (a lone append fits about 1100). */
export const APPEND_CHUNK = 900;

export async function beginBindingInstruction(program: Program, creator: web3.PublicKey, spec: MarketSpec, firstChunk: Uint8Array) {
  const a = marketAccounts(program.programId, spec.marketId, spec.collateralMint);
  return program.methods
    .beginBinding!({ preimageLen: spec.source.bytes.length, binding: { ...initArgs(spec), sourcePreimage: Buffer.from(firstChunk) } })
    .accountsStrict({ creator, market: a.market, binding: a.binding, systemProgram: web3.SystemProgram.programId })
    .instruction();
}

export async function appendPreimageInstruction(program: Program, creator: web3.PublicKey, spec: MarketSpec, chunk: Uint8Array) {
  const a = marketAccounts(program.programId, spec.marketId, spec.collateralMint);
  return program.methods
    .appendPreimage!(Buffer.from(chunk))
    .accountsStrict({ creator, binding: a.binding })
    .instruction();
}

const legacySize = (tx: web3.Transaction) => 1 + 64 * 1 + tx.serializeMessage().length;

/**
 * Market creation for wallets that cannot sign v1: `begin_binding` with the first preimage chunk,
 * `append_preimage` for the rest, and the last chunk together with `create_market`. `extra` (the
 * liquidity deposit) joins the last transaction if it fits, else gets its own. Every transaction is
 * legacy and at most 1232 bytes; send them in order, each confirmed before the next.
 *
 * Unlike the v1 path this is not atomic: from the first transaction on the market id is public, so
 * a stranger can squat it with pm-AMM `initialize_market` before `create_market` lands. The creator
 * then loses only fees and gets the binding's rent back with `close_binding`.
 */
export async function createMarketLegacyTransactions(
  program: Program,
  creator: web3.PublicKey,
  spec: MarketSpec,
  blockhash: string,
  extra: web3.TransactionInstruction[] = [],
): Promise<web3.Transaction[]> {
  const bytes = spec.source.bytes;
  const first = bytes.subarray(0, BEGIN_CHUNK);
  const rest: Uint8Array[] = [];
  for (let i = BEGIN_CHUNK; i < bytes.length; i += APPEND_CHUNK) rest.push(bytes.subarray(i, i + APPEND_CHUNK));
  const last = rest.pop();

  const tx = (cu: number | null, ixs: web3.TransactionInstruction[]) => {
    const t = new web3.Transaction({ feePayer: creator, recentBlockhash: blockhash });
    if (cu) t.add(web3.ComputeBudgetProgram.setComputeUnitLimit({ units: cu }));
    t.add(...ixs);
    const size = legacySize(t);
    if (size > LEGACY_MAX_TRANSACTION_SIZE) throw new Error(`a create transaction is ${size} bytes, over the legacy limit`);
    return t;
  };
  const out = [tx(null, [await beginBindingInstruction(program, creator, spec, first)])];
  for (const chunk of rest) out.push(tx(null, [await appendPreimageInstruction(program, creator, spec, chunk)]));
  const create = await createMarketInstruction(program, creator, spec);
  const closing = last ? [await appendPreimageInstruction(program, creator, spec, last), create] : [create];
  try {
    out.push(tx(extra.length > 0 ? CREATE_WITH_LIQUIDITY_CU_LIMIT : CREATE_CU_LIMIT, [...closing, ...extra]));
  } catch {
    out.push(tx(CREATE_CU_LIMIT, closing));
    if (extra.length > 0) out.push(tx(CREATE_WITH_LIQUIDITY_CU_LIMIT, extra));
  }
  return out;
}

/** `init_binding` + `create_market` (+ `extra`) as one unsigned v1 transaction message. */
export async function createMarketV1Message(
  program: Program,
  creator: web3.PublicKey,
  spec: MarketSpec,
  blockhash: { blockhash: string; lastValidBlockHeight: bigint },
  extra: web3.TransactionInstruction[] = [],
) {
  const ixs = [
    await initBindingInstruction(program, creator, spec),
    await createMarketInstruction(program, creator, spec),
    ...extra,
  ];
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayer(address(creator.toBase58()), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: blockhash.blockhash as Blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight },
        m,
      ),
    (m) => setTransactionMessageComputeUnitLimit(extra.length > 0 ? CREATE_WITH_LIQUIDITY_CU_LIMIT : CREATE_CU_LIMIT, m),
    (m) => setTransactionMessageLoadedAccountsDataSizeLimit(MAX_LOADED_ACCOUNTS_DATA, m),
    (m) => appendTransactionMessageInstructions(ixs.map(toKitInstruction), m),
  );
  const compiled = compileTransaction(message);
  const wire = new Uint8Array(getTransactionEncoder().encode(compiled));
  if (wire.length > V1_MAX_TRANSACTION_SIZE) throw new Error(`create transaction is ${wire.length} bytes, over the v1 limit`);
  return { message, compiled, wire, size: wire.length, instructions: ixs };
}
