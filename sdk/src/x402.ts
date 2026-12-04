/**
 * x402 v2 `exact` SVM rounds on `POST /v1/x402/execute`, for the keeper and the resolver MCP server.
 * Ported from molpha-scenarios (src/lib/x402.ts, itself ported from molpha/mcp).
 *
 * The 402 quote is untrusted: before anything is signed, the price, the treasury (payTo), the USDC mint
 * and the request memo are derived here from the program's ProtocolConfig and the registry, and the quote
 * must name exactly those. The facilitator pays the fee; the payer only signs the transfer.
 *
 * The payer signs through a callback over the message bytes (raw ed25519), so this module never holds a
 * key and works with any signer (`keypairMessageSigner` for a local keypair).
 */
import { BorshAccountsCoder, web3, type Idl } from "@anchor-lang/core";
import { keccak_256 } from "@noble/hashes/sha3.js";
import type { ParsedSource } from "@molpha/sdk";
import { createKeyPairFromBytes, getBase58Decoder, signBytes } from "@solana/kit";
import { isGatewayAttestation, type GatewayAttestation } from "./attestation.js";
import { asRecord, decodeBase64Json, errorText, http, type HttpResult } from "./http.js";
import { MOLPHA_IDL } from "./programs.js";

const TOKEN_PROGRAM = new web3.PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM = new web3.PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const MEMO_PROGRAM = new web3.PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const COMPUTE_BUDGET = new web3.PublicKey("ComputeBudget111111111111111111111111111111");
const COMPUTE_UNIT_LIMIT = 40_000;
const COMPUTE_UNIT_PRICE_MICROLAMPORTS = 1;

/**
 * What a round needs besides the payer. `sdk` is any `MolphaSDK` (only these two reads are used): the
 * registry version and redundancy buffer, and the gateway's authority.
 */
export interface X402Context {
  connection: web3.Connection;
  gatewayUrl: string;
  /** The Molpha program: ProtocolConfig (pricing, treasury), gateway PDA, request memo. */
  programId: web3.PublicKey;
  sdk: {
    solana: { getRegistrySelectionConfig(): Promise<{ registryVersion: number; redundancyBuffer: number }> };
    gateway: { fetchGatewayInfo(endpoint: string): Promise<{ gatewayAuthority: string }> };
  };
}

/** Signs a transaction message as the payer: a raw 64-byte ed25519 signature over the bytes. */
export type MessageSigner = (message: Uint8Array) => Promise<Uint8Array>;

/** A `MessageSigner` for a local 64-byte secret key (web3.js `Keypair.secretKey`). */
export async function keypairMessageSigner(secretKey: Uint8Array): Promise<MessageSigner> {
  const pair = await createKeyPairFromBytes(secretKey);
  return async (message) => new Uint8Array(await signBytes(pair.privateKey, message));
}

export interface X402Pricing {
  usdcMint: web3.PublicKey;
  x402RoundBase: bigint;
  rewardPerSignature: bigint;
  minSigners: number;
}

export interface X402Plan {
  source: ParsedSource;
  signaturesRequired: number;
  registryVersion: number;
  redundancyBuffer: number;
  network: string;
  pricing: X402Pricing;
  /** Protocol price: base + (signaturesRequired + redundancyBuffer) * rewardPerSignature. */
  priceAtomic: bigint;
  body: Record<string, unknown>;
}

export interface X402Quote {
  plan: X402Plan;
  http: HttpResult;
  required: Record<string, unknown>;
  accepted: Record<string, unknown>;
  feePayer: web3.PublicKey;
  memo: string;
  gatewayPda: web3.PublicKey;
  treasury: web3.PublicKey;
}

let coder: BorshAccountsCoder | undefined;
const accounts = () => (coder ??= new BorshAccountsCoder(MOLPHA_IDL as unknown as Idl));

const pda = (programId: web3.PublicKey, ...seeds: (Buffer | Uint8Array)[]) =>
  web3.PublicKey.findProgramAddressSync(seeds, programId)[0];
const ata = (owner: web3.PublicKey, mint: web3.PublicKey) =>
  web3.PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN_PROGRAM.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0];

export const protocolConfigPda = (programId: web3.PublicKey) => pda(programId, Buffer.from("molpha_config"));
export const gatewayPdaOf = (authority: web3.PublicKey, programId: web3.PublicKey) =>
  pda(programId, Buffer.from("molpha_gateway"), authority.toBuffer());

/** CAIP-2 id of the RPC's cluster: `solana:` + the first 32 characters of its genesis hash. */
export async function clusterNetwork(connection: Pick<web3.Connection, "getGenesisHash">): Promise<string> {
  return `solana:${(await connection.getGenesisHash()).slice(0, 32)}`;
}

/** The protocol's x402 pricing and minimum quorum, from ProtocolConfig. */
export async function readX402Pricing(connection: web3.Connection, programId: web3.PublicKey): Promise<X402Pricing> {
  const info = await connection.getAccountInfo(protocolConfigPda(programId));
  if (!info) throw new Error("ProtocolConfig not found: is the RPC on the Molpha program's cluster?");
  const cfg = accounts().decode("ProtocolConfig", info.data) as {
    usdc_mint: web3.PublicKey;
    x402_round_base: { toString(): string };
    reward_per_signature: { toString(): string };
    min_signers: number;
  };
  return {
    usdcMint: new web3.PublicKey(cfg.usdc_mint.toBase58()),
    x402RoundBase: BigInt(cfg.x402_round_base.toString()),
    rewardPerSignature: BigInt(cfg.reward_per_signature.toString()),
    minSigners: cfg.min_signers,
  };
}

/** keccak256("MOLPHA_X402_REQUEST_V1" || programId || gatewayPda || sourceId || u8 quorum || u32be registryVersion). */
export function requestMemo(programId: web3.PublicKey, gatewayPda: web3.PublicKey, sourceId: Uint8Array, quorum: number, registryVersion: number): string {
  const sizes = Buffer.alloc(5);
  sizes.writeUInt8(quorum, 0);
  sizes.writeUInt32BE(registryVersion, 1);
  return Buffer.from(
    keccak_256(Buffer.concat([Buffer.from("MOLPHA_X402_REQUEST_V1"), programId.toBuffer(), gatewayPda.toBuffer(), Buffer.from(sourceId), sizes])),
  ).toString("hex");
}

/** Derives what the round must cost and the body to post, without asking the gateway. */
export async function planX402Round(ctx: X402Context, source: ParsedSource, signaturesRequired: number): Promise<X402Plan> {
  const [registry, network, pricing] = await Promise.all([
    ctx.sdk.solana.getRegistrySelectionConfig(),
    clusterNetwork(ctx.connection),
    readX402Pricing(ctx.connection, ctx.programId),
  ]);
  const priceAtomic = pricing.x402RoundBase + BigInt(signaturesRequired + registry.redundancyBuffer) * pricing.rewardPerSignature;
  return {
    source,
    signaturesRequired,
    registryVersion: registry.registryVersion,
    redundancyBuffer: registry.redundancyBuffer,
    network,
    pricing,
    priceAtomic,
    body: {
      signatures_required: signaturesRequired,
      registry_version: registry.registryVersion,
      source: JSON.parse(source.canonical) as unknown,
      sourceId: source.idHex,
    },
  };
}

/**
 * Posts without a payment and checks the 402 quote against the plan. Free: nothing is reserved. `payer` is
 * only checked against the quote's fee payer (the facilitator must pay the fee, not the payer).
 */
export async function quoteX402Round(ctx: X402Context, plan: X402Plan, payer: web3.PublicKey): Promise<X402Quote> {
  const r = await http(ctx.gatewayUrl, "/v1/x402/execute", { body: plan.body });
  if (r.status !== 402) throw new Error(`expected HTTP 402 with a quote, got ${r.status}: ${errorText(r)}`);
  const required = decodeBase64Json(r.headers.get("PAYMENT-REQUIRED")) ?? asRecord(r.body);
  if (!required || required.x402Version !== 2) throw new Error(`unsupported x402 quote: ${r.text.slice(0, 200)}`);
  const offers = (Array.isArray(required.accepts) ? required.accepts : []).map(asRecord).filter((o) => o !== undefined);
  const accepted = offers.find((o) => o.scheme === "exact" && o.network === plan.network);
  if (!accepted) throw new Error(`the quote offers no exact payment on ${plan.network}`);

  const info = await ctx.sdk.gateway.fetchGatewayInfo(ctx.gatewayUrl);
  const gatewayPda = gatewayPdaOf(new web3.PublicKey(info.gatewayAuthority), ctx.programId);
  const treasury = protocolConfigPda(ctx.programId);
  const memo = requestMemo(ctx.programId, gatewayPda, plan.source.id, plan.signaturesRequired, plan.registryVersion);
  const extra = asRecord(accepted.extra) ?? {};
  const mismatches: string[] = [];
  if (accepted.payTo !== treasury.toBase58()) mismatches.push(`payTo ${String(accepted.payTo)} is not the treasury ${treasury.toBase58()}`);
  if (accepted.asset !== plan.pricing.usdcMint.toBase58()) mismatches.push(`asset ${String(accepted.asset)} is not the protocol USDC mint`);
  if (String(accepted.amount) !== plan.priceAtomic.toString()) mismatches.push(`amount ${String(accepted.amount)} is not the protocol price ${plan.priceAtomic}`);
  if (extra.memo !== memo) mismatches.push(`memo ${String(extra.memo)} is not this request's ${memo}`);
  const feePayer = new web3.PublicKey(String(extra.feePayer));
  if (feePayer.equals(payer)) mismatches.push("the quote names the payer as fee payer");
  if (mismatches.length > 0) throw new Error(`refusing the quote: ${mismatches.join("; ")}`);
  return { plan, http: r, required, accepted, feePayer, memo, gatewayPda, treasury };
}

export interface X402Paid {
  http: HttpResult;
  /** The PAYMENT-RESPONSE header: the facilitator's settlement receipt. */
  receipt: Record<string, unknown> | undefined;
  payerSignature: string;
  amountAtomic: bigint;
  /** False only for a 400, 402 or 409 answer, which come before settlement; any other answer spent the payment. */
  charged: boolean;
  /** The gateway's error message, on any answer but 200. */
  error?: string;
  /** The signed round, on HTTP 200 with an attestation. */
  attestation?: GatewayAttestation;
  roundId?: string;
}

/**
 * Builds the transfer (compute limit, compute price, TransferChecked to the treasury, memo), has the payer
 * sign it and posts it. Spends USDC: the payment is spent once nodes are asked, even if the round then
 * fails; only a 400, 402 or 409 answer comes before settlement.
 */
export async function payX402Round(
  ctx: X402Context,
  q: X402Quote,
  payer: web3.PublicKey,
  sign: MessageSigner,
  maxAtomic: bigint,
): Promise<X402Paid> {
  if (q.plan.priceAtomic > maxAtomic) throw new Error(`round price ${q.plan.priceAtomic} is above the cap of ${maxAtomic} atomic USDC`);
  const mint = q.plan.pricing.usdcMint;
  const payerAta = ata(payer, mint);
  const treasuryAta = ata(q.treasury, mint);
  const [mintInfo, payerInfo] = await ctx.connection.getMultipleAccountsInfo([mint, payerAta]);
  if (!mintInfo || !payerInfo) throw new Error("the payer has no USDC account");
  const decimals = mintInfo.data[44]!;
  const balance = payerInfo.data.readBigUInt64LE(64);
  if (balance < q.plan.priceAtomic) throw new Error(`the payer holds ${balance} atomic USDC, the round costs ${q.plan.priceAtomic}`);

  const limit = Buffer.alloc(5);
  limit.writeUInt8(2, 0);
  limit.writeUInt32LE(COMPUTE_UNIT_LIMIT, 1);
  const price = Buffer.alloc(9);
  price.writeUInt8(3, 0);
  price.writeBigUInt64LE(BigInt(COMPUTE_UNIT_PRICE_MICROLAMPORTS), 1);
  const transfer = Buffer.alloc(10);
  transfer.writeUInt8(12, 0); // TransferChecked
  transfer.writeBigUInt64LE(q.plan.priceAtomic, 1);
  transfer.writeUInt8(decimals, 9);
  const instructions = [
    new web3.TransactionInstruction({ programId: COMPUTE_BUDGET, keys: [], data: limit }),
    new web3.TransactionInstruction({ programId: COMPUTE_BUDGET, keys: [], data: price }),
    new web3.TransactionInstruction({
      programId: TOKEN_PROGRAM,
      keys: [
        { pubkey: payerAta, isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: treasuryAta, isSigner: false, isWritable: true },
        { pubkey: payer, isSigner: true, isWritable: false },
      ],
      data: transfer,
    }),
    new web3.TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(q.memo, "utf8") }),
  ];
  const { blockhash } = await ctx.connection.getLatestBlockhash();
  const message = new web3.TransactionMessage({ payerKey: q.feePayer, recentBlockhash: blockhash, instructions }).compileToV0Message();
  const tx = new web3.VersionedTransaction(message);
  // The payer's slot only; the facilitator signs as fee payer.
  const signature = await sign(message.serialize());
  if (signature.length !== 64) throw new Error("the payer's signer returned no 64-byte ed25519 signature");
  tx.addSignature(payer, signature);

  const header = Buffer.from(
    JSON.stringify({
      x402Version: 2,
      ...(q.required.resource ? { resource: q.required.resource } : {}),
      accepted: q.accepted,
      payload: { transaction: Buffer.from(tx.serialize()).toString("base64") },
    }),
  ).toString("base64");
  const post = () => http(ctx.gatewayUrl, "/v1/x402/execute", { body: q.plan.body, headers: { "PAYMENT-SIGNATURE": header }, timeoutMs: 60_000 });
  let r = await post();
  if (r.status === 409) {
    // Nothing was reserved: this payer already has a round for the feed in this tick. One tick later.
    await new Promise((res) => setTimeout(res, 120));
    r = await post();
  }
  const data = asRecord(asRecord(r.body)?.data) ?? {};
  const attestation = r.status === 200 && isGatewayAttestation(data.attestation) ? data.attestation : undefined;
  return {
    http: r,
    receipt: decodeBase64Json(r.headers.get("PAYMENT-RESPONSE")),
    payerSignature: getBase58Decoder().decode(signature),
    amountAtomic: q.plan.priceAtomic,
    charged: ![400, 402, 409].includes(r.status),
    ...(r.status !== 200 ? { error: errorText(r) } : {}),
    ...(attestation ? { attestation } : {}),
    ...(attestation && typeof data.roundId === "string" ? { roundId: data.roundId } : {}),
  };
}
