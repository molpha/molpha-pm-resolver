import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { web3 } from "@anchor-lang/core";
import { hexToBytes, parseCanonicalSource } from "@molpha/sdk";
import { createPublicKey, verify } from "node:crypto";
import { attestationFrom } from "./attestation.js";
import { previewBoundSource } from "./source.js";
import { hlRounds } from "./test-fixtures.js";
import { keypairMessageSigner, requestMemo } from "./x402.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("attestationFrom reads the gateway's attestation, its data envelope and molpha/mcp's flat round result", () => {
  const a = hlRounds().rounds[0]!.attestation;
  assert.deepEqual(attestationFrom(a), a);
  assert.deepEqual(attestationFrom({ roundId: "x", attestation: a }), a);
  const flat = {
    valuePacked: a.payload.value,
    sourceId: a.payload.sourceId,
    registryVersion: a.payload.registryVersion,
    signaturesRequired: a.payload.signaturesRequired,
    timestamp: a.payload.timestamp,
    s: a.signature.signature,
    commitmentAddr: a.signature.commitment,
    signersBitmap: a.signature.signersBitmap,
  };
  assert.deepEqual(attestationFrom(flat), a);
  assert.deepEqual(attestationFrom({ result: flat, payment: {} }), a, "execute_x402_round's { result, payment }");
  assert.equal(attestationFrom({ ...flat, timestamp: "soon" }), undefined);
  assert.equal(attestationFrom("0xdead"), undefined);
});

test("keypairMessageSigner signs the bytes as raw ed25519", async () => {
  const kp = web3.Keypair.generate();
  const msg = new TextEncoder().encode("x402 transfer message");
  const sig = await (await keypairMessageSigner(kp.secretKey))(msg);
  assert.equal(sig.length, 64);
  const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), kp.publicKey.toBuffer()]), format: "der", type: "spki" });
  assert.ok(verify(null, msg, key, sig));
});

test("requestMemo is keccak over the domain, program, gateway PDA, source ID, u8 quorum and u32be registry version", () => {
  const program = new web3.PublicKey("MoLF3pgVA9MENSuEujxNNSMaTo71aLyewaH5nrWfUZs");
  const gateway = web3.PublicKey.default;
  const id = hexToBytes(hlRounds().sourceId);
  const memo = requestMemo(program, gateway, id, 3, 5);
  assert.match(memo, /^[0-9a-f]{64}$/);
  assert.notEqual(memo, requestMemo(program, gateway, id, 4, 5), "the quorum is committed");
  assert.notEqual(memo, requestMemo(program, gateway, id, 3, 6), "the registry version is committed");
});

test("previewBoundSource posts the bound source and refuses errors, inconclusive policies and void values", async () => {
  const hl = hlRounds();
  const src = parseCanonicalSource(hl.canonical);
  const binding = { preimage: new TextEncoder().encode(hl.canonical), voidValues: [new Uint8Array(32).fill(0xff)] };
  const answer = (data: unknown) => {
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      assert.equal(String(url), "https://gw.test/v1/source/preview");
      assert.deepEqual(JSON.parse(String(init?.body)), { source: JSON.parse(src.canonical) });
      return new Response(JSON.stringify({ data }), { status: 200 });
    }) as typeof fetch;
  };
  answer({ value: { encoded: "0x" + "00".repeat(29) + "0a120c", display: "65.998" } });
  assert.deepEqual(await previewBoundSource("https://gw.test/", binding), { ok: true, display: "65.998", encoded: "0x" + "00".repeat(29) + "0a120c" });
  answer({ error: { stage: "fetch", message: "candle not closed" } });
  assert.deepEqual(await previewBoundSource("https://gw.test", binding), { ok: false, reason: "source preview failed at fetch: candle not closed" });
  answer({ policy: { outcome: "inconclusive" }, value: { encoded: "0x" + "11".repeat(32) } });
  assert.deepEqual(await previewBoundSource("https://gw.test", binding), { ok: false, reason: "the source is inconclusive now: a round would sign its fallback" });
  answer({ value: { encoded: "0x" + "ff".repeat(32) } });
  assert.deepEqual(await previewBoundSource("https://gw.test", binding), { ok: false, reason: "the preview value is one of the binding's void values" });
});
