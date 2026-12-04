import assert from "node:assert/strict";
import { test } from "node:test";
import { web3 } from "@anchor-lang/core";
import { coalitionKeyFor, preflight } from "./attestation.js";
import { marketPda, registryPda, resolverProgram, type BindingView } from "./programs.js";
import { buildResolve, resolveInstruction } from "./resolve.js";
import { hlCandleClose } from "./templates.js";
import { fakeConnection, GOLDEN_CRANKER, hlRounds, ixJson, readJson, registryV5 } from "./test-fixtures.js";

const conn = new web3.Connection("http://127.0.0.1:8899");

test("resolve is byte-identical to the keeper's golden resolve the Rust suite runs", async () => {
  const golden = readJson<{ programId: string; keys: unknown[]; data: string }>("keeper_resolve_ix.json");
  const round = hlRounds().rounds[0]!.attestation;
  const ix = await resolveInstruction(resolverProgram(conn), GOLDEN_CRANKER, marketPda(1000n), round, coalitionKeyFor(registryV5(), round));
  const { note: _n, marketId: _m, ...rest } = golden as Record<string, unknown>;
  assert.deepEqual(ixJson(ix), rest);
});

test("buildResolve reads the named registry and gives the cranker's v0 transaction", async () => {
  const round = hlRounds().rounds[0]!.attestation;
  const asked: string[] = [];
  const fake = fakeConnection({
    getAccountInfo: async (k: web3.PublicKey) => (asked.push(k.toBase58()), { data: registryV5(), owner: web3.SystemProgram.programId, lamports: 1, executable: false }),
    getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }),
  });
  const tx = await buildResolve(fake, resolverProgram(conn).programId, GOLDEN_CRANKER, marketPda(1000n), round);
  assert.deepEqual(asked, [registryPda(round.payload.registryVersion).toBase58()]);
  assert.deepEqual(tx.signers, [GOLDEN_CRANKER.toBase58()]);
  assert.equal(tx.version, 0);
});

test("buildResolve derives the registry under the Molpha program it is given", async () => {
  const round = hlRounds().rounds[0]!.attestation;
  const molphaProgram = web3.Keypair.generate().publicKey;
  const asked: string[] = [];
  const fake = fakeConnection({
    getAccountInfo: async (k: web3.PublicKey) => (asked.push(k.toBase58()), { data: registryV5(), owner: web3.SystemProgram.programId, lamports: 1, executable: false }),
    getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }),
  });
  const tx = await buildResolve(fake, resolverProgram(conn).programId, GOLDEN_CRANKER, marketPda(1000n), round, { molphaProgram });
  const custom = registryPda(round.payload.registryVersion, molphaProgram).toBase58();
  assert.notEqual(custom, registryPda(round.payload.registryVersion).toBase58());
  assert.deepEqual(asked, [custom]);
  assert.equal(tx.registry, custom);
});

test("preflight on the HL rounds: the 1m source's value against a binding of it", () => {
  const hl = hlRounds();
  const src = hlCandleClose("SOL", "1m", hl.candleStartMs);
  const close = hl.candleStartMs / 1000 + 60;
  const b = {
    sourceId: src.id,
    minSignatures: 3,
    observeAfter: close + 60,
    voidValues: [],
    valueKind: "int256",
    ruleOp: "gt",
    ruleThreshold: new Uint8Array(32),
  } as unknown as BindingView;
  const a = hl.rounds[0]!.attestation;
  const ts = Math.floor(a.payload.timestamp / 1000);
  const r = preflight({ ...b, observeAfter: Math.min(b.observeAfter, ts) }, a, ts);
  assert.deepEqual(r, { ok: true, side: "yes" });
});
