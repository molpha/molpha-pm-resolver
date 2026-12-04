/** Test vectors shared with the Rust LiteSVM suite and the keeper (`../../fixtures`). Not shipped. */
import { readFileSync } from "node:fs";
import { web3 } from "@anchor-lang/core";
import { encodeInt256Decimal, parseCanonicalSource } from "@molpha/sdk";
import type { GatewayAttestation } from "./attestation.js";
import type { MarketSpec } from "./market.js";

const dir = new URL("../../fixtures/", import.meta.url);
export const fixturePath = (name: string) => new URL(name, dir);
export const readJson = <T>(name: string) => JSON.parse(readFileSync(fixturePath(name), "utf8")) as T;

export interface HlRounds {
  candleStartMs: number;
  canonical: string;
  sourceId: string;
  rounds: { roundId: string; attestation: GatewayAttestation; value: string }[];
}
export const hlRounds = () => readJson<HlRounds>("hl_sol_1m_rounds.json");

/** Registry v5 account data (devnet dump, 2026-12-02). */
export function registryV5(): Buffer {
  const j = readJson<{ account: { data: [string, string] } }>("molpha_registry_v5.json");
  return Buffer.from(j.account.data[0], "base64");
}

/** The keeper's golden create (market id 41), as `keeper/src/golden.ts` builds it. */
export const GOLDEN_CREATOR = new web3.PublicKey("Creator111111111111111111111111111111111111");
export const GOLDEN_MINT = new web3.PublicKey("CoLLateraLMint11111111111111111111111111111");
export const GOLDEN_FALLBACK = new web3.PublicKey("FaLLback11111111111111111111111111111111111");
export const GOLDEN_CRANKER = new web3.PublicKey("Cranker111111111111111111111111111111111111");

export function goldenSpec(): MarketSpec {
  const hl = hlRounds();
  return {
    marketId: 41n,
    endTs: hl.candleStartMs / 1000 + 60,
    source: parseCanonicalSource(hl.canonical),
    ruleOp: "gt",
    threshold: encodeInt256Decimal("72.5", 4),
    minSignatures: 3,
    fallbackResolver: GOLDEN_FALLBACK,
    name: "EUR/USD above 1.0000?",
    initialPriceBps: 5000,
    collateralMint: GOLDEN_MINT,
  };
}

export const ixJson = (ix: web3.TransactionInstruction) => ({
  programId: ix.programId.toBase58(),
  keys: ix.keys.map((k) => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })),
  data: Buffer.from(ix.data).toString("hex"),
});

/** A connection that answers only what a test sets; anything else throws. */
export function fakeConnection(answers: Partial<Record<keyof web3.Connection, unknown>>): web3.Connection {
  return new Proxy({ rpcEndpoint: "http://fake", commitment: "confirmed" } as unknown as web3.Connection, {
    get(target, prop) {
      if (prop in answers) return answers[prop as keyof web3.Connection];
      if (prop in target) return (target as unknown as Record<string | symbol, unknown>)[prop];
      return () => {
        throw new Error(`fake connection: ${String(prop)} not set`);
      };
    },
  });
}
