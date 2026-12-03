/**
 * Market creation for clients (the app, scripts): `init_binding` + `create_market` in ONE v1
 * transaction (SIMD-0385, up to 4096 bytes, live on devnet and mainnet). One transaction is atomic,
 * so nobody can take the pm-AMM market id between the binding and the market, and the whole source
 * preimage (≤ 2048 bytes) fits without `append_preimage`. `legacyCreatePlan` splits the same work
 * into legacy transactions for clients that cannot send v1.
 *
 * The binding's `value_kind` and `void_values` come from the source itself (`bindingFieldsFromSource`),
 * never from user input: the program cannot parse the preimage to check them.
 */
import { type Program, web3 } from "@anchor-lang/core";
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
import { BN } from "./attestation.js";
import { authPda, bindingPda, marketPda, PM_AMM_PROGRAM_ID, type RuleOp, type ValueKind } from "./programs.js";

export const MPL_TOKEN_METADATA_ID = new web3.PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const TOKEN_PROGRAM_ID = new web3.PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM_ID = new web3.PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const RENT_SYSVAR = new web3.PublicKey("SysvarRent111111111111111111111111111111111");

/** Program limits the client checks before sending (`constants.rs`). */
export const MAX_PREIMAGE_LEN = 2048;
export const MAX_VOID_VALUES = 4;
export const MIN_SETTLE_SECS = 60;
export const MIN_FALLBACK_DELAY_SECS = 86_400;
/** v1 limits (SIMD-0296 / SIMD-0385). */
export const V1_MAX_TRANSACTION_SIZE = 4096;
/** In v1 an unset compute-unit or loaded-data limit means 0, not a default: always set both. */
export const CREATE_CU_LIMIT = 400_000; // measured 171k for init_binding + create_market
export const MAX_LOADED_ACCOUNTS_DATA = 64 * 1024 * 1024;
/** Legacy chunk sizes that keep every transaction under 1232 bytes (measured, see the Rust suite). */
export const LEGACY_FIRST_CHUNK = 500;
export const LEGACY_APPEND_CHUNK = 900;

const pda = (programId: web3.PublicKey, ...seeds: (Buffer | Uint8Array)[]) =>
  web3.PublicKey.findProgramAddressSync(seeds, programId)[0];
const ata = (owner: web3.PublicKey, mint: web3.PublicKey) =>
  pda(ATA_PROGRAM_ID, owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer());
const metadataPda = (mint: web3.PublicKey) =>
  pda(MPL_TOKEN_METADATA_ID, Buffer.from("metadata"), MPL_TOKEN_METADATA_ID.toBuffer(), mint.toBuffer());

/** Every account `create_market` touches for a market id. */
export function marketAccounts(resolver: web3.PublicKey, marketId: bigint, collateralMint: web3.PublicKey) {
  const market = marketPda(marketId);
  const auth = authPda(resolver, market);
  const yesMint = pda(PM_AMM_PROGRAM_ID, Buffer.from("yes_mint"), market.toBuffer());
  const noMint = pda(PM_AMM_PROGRAM_ID, Buffer.from("no_mint"), market.toBuffer());
  return {
    market,
    binding: bindingPda(resolver, market),
    auth,
    yesMint,
    noMint,
    vault: pda(PM_AMM_PROGRAM_ID, Buffer.from("vault"), market.toBuffer()),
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
  if (voidValues.length > MAX_VOID_VALUES) throw new Error(`source has ${voidValues.length} fallback words, the program keeps ${MAX_VOID_VALUES}`);
  return { valueKind, voidValues };
}

export interface MarketSpec {
  marketId: bigint;
  /** pm-AMM close, unix seconds (must be more than 300 s ahead when sent). */
  endTs: number;
  /** Bound source: pin it to a closed, fixed data point, exact mode (README "Trust assumptions"). */
  source: ParsedSource;
  ruleOp: RuleOp;
  /** In the source's value encoding (`encodeInt256Decimal` for int256). */
  threshold: Uint8Array;
  minSignatures: number;
  /** Default `endTs + 60`. */
  observeAfter?: number;
  /** Required on-chain. */
  fallbackResolver: web3.PublicKey;
  /** Default `observeAfter + 1 day`. */
  fallbackAfter?: number;
  name: string;
  initialPriceBps: number;
  collateralMint: web3.PublicKey;
  /** Lamports lent to the auth PDA for pm-AMM's rent; the rest is swept back. Default 0.1 SOL. */
  rentBudget?: bigint;
}

/** Enum argument for `program.methods`: `Program` camelCases variant names (`Int256` → `int256`). */
const variant = (name: string) => ({ [name]: {} });

function initArgs(spec: MarketSpec, chunk: Uint8Array) {
  const { valueKind, voidValues } = bindingFieldsFromSource(spec.source);
  if (valueKind === "word" && spec.ruleOp !== "eq") throw new Error("a word value only takes EQ");
  if (spec.source.bytes.length > MAX_PREIMAGE_LEN) throw new Error(`source is ${spec.source.bytes.length} bytes, the program keeps ${MAX_PREIMAGE_LEN}`);
  const observeAfter = spec.observeAfter ?? spec.endTs + MIN_SETTLE_SECS;
  const fallbackAfter = spec.fallbackAfter ?? observeAfter + MIN_FALLBACK_DELAY_SECS;
  if (spec.fallbackResolver.equals(web3.PublicKey.default)) throw new Error("a fallback resolver is required");
  return {
    marketId: new BN(spec.marketId.toString()),
    endTs: new BN(spec.endTs),
    sourceId: Array.from(spec.source.id),
    preimageLen: spec.source.bytes.length,
    preimageChunk: Buffer.from(chunk),
    valueKind: variant(valueKind),
    ruleOp: variant(spec.ruleOp),
    ruleThreshold: Array.from(spec.threshold),
    minSignatures: spec.minSignatures,
    observeAfter: new BN(observeAfter),
    fallbackResolver: spec.fallbackResolver,
    fallbackAfter: new BN(fallbackAfter),
    voidValues: voidValues.map((v) => Array.from(v)),
  };
}

export async function initBindingInstruction(program: Program, creator: web3.PublicKey, spec: MarketSpec, chunk = spec.source.bytes) {
  const a = marketAccounts(program.programId, spec.marketId, spec.collateralMint);
  return program.methods
    .initBinding!(initArgs(spec, chunk))
    .accountsStrict({ creator, market: a.market, binding: a.binding, systemProgram: web3.SystemProgram.programId })
    .instruction();
}

export async function appendPreimageInstruction(program: Program, creator: web3.PublicKey, spec: MarketSpec, chunk: Uint8Array) {
  const a = marketAccounts(program.programId, spec.marketId, spec.collateralMint);
  return program.methods.appendPreimage!(Buffer.from(chunk)).accountsStrict({ creator, binding: a.binding }).instruction();
}

export async function createMarketInstruction(program: Program, creator: web3.PublicKey, spec: MarketSpec) {
  const a = marketAccounts(program.programId, spec.marketId, spec.collateralMint);
  return program.methods
    .createMarket!({ name: spec.name, initialPriceBps: spec.initialPriceBps, rentBudget: new BN((spec.rentBudget ?? 100_000_000n).toString()) })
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

/** A web3.js instruction as a kit instruction. */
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

/**
 * `init_binding` (whole preimage) + `create_market` as one v1 transaction message, unsigned. The
 * creator pays and signs. Sign it with the wallet and send it base64-encoded (a v1 transaction over
 * 1232 bytes needs `encoding: "base64"` on `sendTransaction`).
 */
export async function createMarketV1Message(program: Program, creator: web3.PublicKey, spec: MarketSpec, blockhash: { blockhash: string; lastValidBlockHeight: bigint }) {
  const ixs = [await initBindingInstruction(program, creator, spec), await createMarketInstruction(program, creator, spec)];
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayer(address(creator.toBase58()), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash.blockhash as Blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight }, m),
    (m) => setTransactionMessageComputeUnitLimit(CREATE_CU_LIMIT, m),
    (m) => setTransactionMessageLoadedAccountsDataSizeLimit(MAX_LOADED_ACCOUNTS_DATA, m),
    (m) => appendTransactionMessageInstructions(ixs.map(toKitInstruction), m),
  );
  const size = getTransactionEncoder().encode(compileTransaction(message)).length;
  if (size > V1_MAX_TRANSACTION_SIZE) throw new Error(`create transaction is ${size} bytes, over the v1 limit`);
  return { message, size, instructions: ixs };
}

/**
 * The same work as legacy transactions, in order: `init_binding` with the first chunk, one
 * `append_preimage` per further chunk, then `create_market`. Not atomic: between them anyone can
 * take the market id (then `close_binding` returns the rent).
 */
export async function legacyCreatePlan(program: Program, creator: web3.PublicKey, spec: MarketSpec): Promise<web3.TransactionInstruction[][]> {
  const bytes = spec.source.bytes;
  const first = bytes.subarray(0, LEGACY_FIRST_CHUNK);
  const plan: web3.TransactionInstruction[][] = [[await initBindingInstruction(program, creator, spec, first)]];
  for (let off = first.length; off < bytes.length; off += LEGACY_APPEND_CHUNK) {
    plan.push([await appendPreimageInstruction(program, creator, spec, bytes.subarray(off, off + LEGACY_APPEND_CHUNK))]);
  }
  plan.push([await createMarketInstruction(program, creator, spec)]);
  return plan;
}

