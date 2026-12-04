/** Test vectors shared with the Rust LiteSVM suite (`../fixtures`). */
import { readFileSync } from "node:fs";
import { bytesToHex } from "@molpha/sdk";
import type { GatewayAttestation } from "@molpha/pm-markets";

const dir = new URL("../../fixtures/", import.meta.url);
export const fixturePath = (name: string) => new URL(name, dir);
const read = (name: string) => readFileSync(fixturePath(name));

/** Registry v5 account data (devnet dump, 2026-12-02). */
export function registryV5(): Buffer {
  const j = JSON.parse(read("molpha_registry_v5.json").toString("utf8")) as { account: { data: [string, string] } };
  return Buffer.from(j.account.data[0], "base64");
}

export interface HlRounds {
  candleStartMs: number;
  canonical: string;
  sourceId: string;
  rounds: { roundId: string; attestation: GatewayAttestation; value: string }[];
}
export const hlRounds = () => JSON.parse(read("hl_sol_1m_rounds.json").toString("utf8")) as HlRounds;

/** The ECB round of devnet tx 4d367mj3…: attestation and the coalition key its submitter sent. */
export function ecbSubmit(): { attestation: GatewayAttestation; coalitionKey: { x: string; y: string } } {
  const d = read("ecb_eurusd_submit_ix.bin");
  let o = 8;
  const take = (n: number) => d.subarray(o, (o += n));
  const value = bytesToHex(take(32));
  const sourceId = bytesToHex(take(32));
  const registryVersion = take(4).readUInt32LE();
  const signaturesRequired = take(1)[0]!;
  const timestamp = Number(take(8).readBigUInt64LE());
  const signature = bytesToHex(take(32));
  const commitment = bytesToHex(take(20));
  const signersBitmap = bytesToHex(take(32));
  if (take(1)[0] !== 0) throw new Error("expected raw_value None");
  const x = bytesToHex(take(32));
  const y = bytesToHex(take(32));
  if (o !== d.length) throw new Error(`trailing bytes in the submit instruction: ${d.length - o}`);
  return {
    attestation: { payload: { value, sourceId, registryVersion, signaturesRequired, timestamp }, signature: { signature, commitment, signersBitmap } },
    coalitionKey: { x, y },
  };
}
