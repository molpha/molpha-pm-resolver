/**
 * Signing a v1 transaction (SIMD-0385) from the browser.
 *
 * web3.js 1.x and wallet-adapter only know legacy and v0, so the app hands the wallet the raw wire
 * bytes through Wallet Standard's `solana:signTransaction` and only if the wallet lists version 1 in
 * `supportedTransactionVersions`. As of Dec 2026 Backpack does; Phantom and Solflare have not said
 * so, and Ledger refuses v1. The dev keypair wallet (NEXT_PUBLIC_DEV_WALLET_SECRET) signs locally.
 */
import type { Adapter } from "@solana/wallet-adapter-base";
import { getTransactionDecoder, getTransactionEncoder, signTransaction } from "@solana/kit";
import { LocalKeypairWalletAdapter } from "@/providers/local-wallet-adapter";
import { CLUSTER } from "@/lib/constants";

export type V1Signer =
  | { ok: true; sign: (wire: Uint8Array) => Promise<Uint8Array> }
  | { ok: false; reason: string };

interface StandardAccount {
  address: string;
}
interface SignTransactionFeature {
  supportedTransactionVersions: ReadonlyArray<"legacy" | number>;
  signTransaction(
    ...inputs: { account: StandardAccount; transaction: Uint8Array; chain?: string }[]
  ): Promise<{ signedTransaction: Uint8Array }[]>;
}
interface StandardWallet {
  name: string;
  accounts: ReadonlyArray<StandardAccount>;
  features: Record<string, unknown>;
}

/** The Wallet Standard wallet behind a wallet-adapter `StandardWalletAdapter`, if there is one. */
function standardWallet(adapter: Adapter): StandardWallet | null {
  const w = (adapter as unknown as { wallet?: StandardWallet }).wallet;
  return w && typeof w === "object" && "features" in w ? w : null;
}

export function v1Signer(adapter: Adapter | null | undefined, owner: string | null | undefined): V1Signer {
  if (!adapter || !owner) return { ok: false, reason: "Connect a wallet." };
  if (adapter instanceof LocalKeypairWalletAdapter) {
    return { ok: true, sign: (wire) => adapter.signV1(wire) };
  }
  const w = standardWallet(adapter);
  const feature = w?.features["solana:signTransaction"] as SignTransactionFeature | undefined;
  if (!w || !feature) {
    return { ok: false, reason: `${adapter.name} does not expose Wallet Standard signing. Use Backpack.` };
  }
  if (!feature.supportedTransactionVersions.includes(1)) {
    return {
      ok: false,
      reason: `${adapter.name} cannot sign v1 transactions yet (it supports ${feature.supportedTransactionVersions.join(", ")}). Market creation needs one v1 transaction: use Backpack.`,
    };
  }
  const account = w.accounts.find((a) => a.address === owner);
  if (!account) return { ok: false, reason: "The connected account is not in the wallet's account list." };
  return {
    ok: true,
    sign: async (wire) => {
      const [out] = await feature.signTransaction({ account, transaction: wire, chain: `solana:${CLUSTER}` });
      if (!out) throw new Error("the wallet returned no signed transaction");
      return out.signedTransaction;
    },
  };
}

/** Sign v1 wire bytes with a 64-byte secret key (dev wallet only). */
export async function signWireWithSecret(wire: Uint8Array, secret: Uint8Array): Promise<Uint8Array> {
  const { createKeyPairFromBytes } = await import("@solana/kit");
  const kp = await createKeyPairFromBytes(secret);
  const tx = getTransactionDecoder().decode(wire);
  const signed = await signTransaction([kp], tx);
  return new Uint8Array(getTransactionEncoder().encode(signed));
}
