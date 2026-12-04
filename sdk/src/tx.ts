/**
 * Transactions as plain bytes. Callers on another `@solana/kit` or `@solana/web3.js` copy (an MCP
 * server, a wallet) sign the message bytes themselves and hand back signatures; nothing here returns
 * a kit or web3.js object across that boundary.
 */
import { web3 } from "@anchor-lang/core";
import {
  compileTransaction,
  getBase64Decoder,
  getBase64Encoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  verifySignature,
  type Address,
  type SignatureBytes,
  type Transaction,
  type TransactionMessage,
  type TransactionMessageBytes,
  type TransactionMessageWithFeePayer,
} from "@solana/kit";

export interface UnsignedTransaction {
  /** What every signer signs (ed25519 over these bytes). */
  messageBytes: Uint8Array;
  /** The wire transaction with empty signature slots. */
  unsignedWire: Uint8Array;
  /** Signers in slot order; the first is the fee payer. */
  signers: string[];
  version: "legacy" | 0 | 1;
  size: number;
}

export const toBase64 = (b: Uint8Array) => getBase64Decoder().decode(b);
export const fromBase64 = (s: string) => Uint8Array.from(getBase64Encoder().encode(s));

/** A kit message (any version, fee payer and lifetime set) as bytes. */
export function compileMessage(message: TransactionMessage & TransactionMessageWithFeePayer): UnsignedTransaction {
  const tx = compileTransaction(message as Parameters<typeof compileTransaction>[0]);
  const unsignedWire = Uint8Array.from(getTransactionEncoder().encode(tx));
  return {
    messageBytes: Uint8Array.from(tx.messageBytes),
    unsignedWire,
    signers: Object.keys(tx.signatures),
    version: message.version,
    size: unsignedWire.length,
  };
}

/** web3.js instructions as an unsigned v0 transaction (no lookup tables). */
export function compileV0(payer: web3.PublicKey, recentBlockhash: string, instructions: web3.TransactionInstruction[]): UnsignedTransaction {
  const msg = new web3.TransactionMessage({ payerKey: payer, recentBlockhash, instructions }).compileToV0Message();
  const tx = new web3.VersionedTransaction(msg);
  const unsignedWire = tx.serialize();
  return {
    messageBytes: msg.serialize(),
    unsignedWire,
    signers: msg.staticAccountKeys.slice(0, msg.header.numRequiredSignatures).map((k) => k.toBase58()),
    version: 0,
    size: unsignedWire.length,
  };
}

/** The wire transaction for message bytes and one signature per signer (base58 address → 64 bytes). */
export function signedWire(t: Pick<UnsignedTransaction, "messageBytes" | "signers">, signatures: Record<string, Uint8Array>): Uint8Array {
  const sigs: Record<string, SignatureBytes | null> = {};
  for (const s of t.signers) {
    const sig = signatures[s];
    if (sig && sig.length !== 64) throw new Error(`signature for ${s} is ${sig.length} bytes, expected 64`);
    sigs[s] = (sig as SignatureBytes | undefined) ?? null;
  }
  const tx: Transaction = { messageBytes: t.messageBytes as unknown as TransactionMessageBytes, signatures: sigs as Transaction["signatures"] };
  return Uint8Array.from(getTransactionEncoder().encode(tx));
}

export interface DecodedWire {
  messageBytes: Uint8Array;
  signers: string[];
  signatures: Record<string, Uint8Array | null>;
}

/** Any version's wire bytes as message bytes and signatures. Throws on bytes that are not a transaction. */
export function decodeWire(wire: Uint8Array): DecodedWire {
  const tx = getTransactionDecoder().decode(wire);
  const signatures: Record<string, Uint8Array | null> = {};
  for (const [k, v] of Object.entries(tx.signatures)) signatures[k] = v ? Uint8Array.from(v) : null;
  return { messageBytes: Uint8Array.from(tx.messageBytes), signers: Object.keys(signatures), signatures };
}

/** Whether every signer slot holds a valid ed25519 signature of the message bytes. */
export async function allSignaturesValid(d: DecodedWire): Promise<boolean> {
  for (const s of d.signers) {
    const sig = d.signatures[s];
    if (!sig) return false;
    const key = await getPublicKeyFromAddress(s as Address);
    if (!(await verifySignature(key, sig as SignatureBytes, d.messageBytes))) return false;
  }
  return true;
}

export const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
