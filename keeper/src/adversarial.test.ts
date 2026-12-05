import assert from "node:assert/strict";
import { test } from "node:test";
import { web3 } from "@anchor-lang/core";
import { coalitionKeyFor, hlCandleClose, registryPda, resolverProgram, type BindingView } from "@molpha/pm-markets";
import { belowQuorum, explorerTx, landRejection, resolveIxs, wrongSourceAttestation } from "./adversarial.js";
import type { Client } from "./client.js";
import { registryV5 } from "./fixtures.js";

test("belowQuorum: one under the binding, never under the protocol floor", () => {
  assert.deepEqual(belowQuorum(4, 3), { quorum: 3 });
  assert.deepEqual(belowQuorum(5, 3), { quorum: 4 });
  const r = belowQuorum(3, 3);
  assert.ok("reason" in r && r.reason.includes("--min-signatures 4"));
});

test("explorerTx names the cluster", () => {
  assert.equal(explorerTx("sig", "https://api.devnet.solana.com"), "https://explorer.solana.com/tx/sig?cluster=devnet");
  assert.equal(explorerTx("sig", "https://api.mainnet-beta.solana.com"), "https://explorer.solana.com/tx/sig");
});

const errLogs = (name: string) => [`Program log: AnchorError occurred. Error Code: ${name}. Error Number: 6001. Error Message: x.`];

function fakeConnection(sim: { err: unknown; logs: string[] }, landedLogs: string[] | null) {
  const calls: string[] = [];
  let sendOpts: unknown;
  const conn = {
    getLatestBlockhash: async () => ({ blockhash: web3.Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }),
    simulateTransaction: async () => (calls.push("simulate"), { context: { slot: 1 }, value: { err: sim.err, logs: sim.logs, accounts: null, unitsConsumed: 1 } }),
    sendTransaction: async (_tx: unknown, opts: unknown) => (calls.push("send"), (sendOpts = opts), "SIG"),
    confirmTransaction: async () => ({ context: { slot: 2 }, value: { err: landedLogs ? { InstructionError: [1, { Custom: 6001 }] } : null } }),
    getTransaction: async () => ({ meta: landedLogs ? { err: { InstructionError: [1, { Custom: 6001 }] }, logMessages: landedLogs } : { err: null, logMessages: [] } }),
  };
  return { conn: conn as unknown as Parameters<typeof landRejection>[0], calls, sendOpts: () => sendOpts };
}

const memo = new web3.TransactionInstruction({ programId: new web3.PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), keys: [], data: Buffer.from("x") });

test("landRejection: simulate only, no send", async () => {
  const f = fakeConnection({ err: { InstructionError: [1, { Custom: 6001 }] }, logs: errLogs("WrongSource") }, null);
  const r = await landRejection(f.conn, web3.Keypair.generate(), [memo], false);
  assert.deepEqual(r, { simulated: "WrongSource" });
  assert.deepEqual(f.calls, ["simulate"]);
});

test("landRejection: sends with preflight skipped and reads the on-chain error back", async () => {
  const f = fakeConnection({ err: { InstructionError: [1, { Custom: 6002 }] }, logs: errLogs("BelowMinSignatures") }, errLogs("BelowMinSignatures"));
  const r = await landRejection(f.conn, web3.Keypair.generate(), [memo], true);
  assert.deepEqual(r, { simulated: "BelowMinSignatures", signature: "SIG", onChain: "BelowMinSignatures" });
  assert.deepEqual(f.calls, ["simulate", "send"]);
  assert.deepEqual(f.sendOpts(), { skipPreflight: true });
});

test("landRejection: a confirm that throws the instruction error still reads the error back", async () => {
  const f = fakeConnection({ err: { InstructionError: [2, { Custom: 6012 }] }, logs: errLogs("WrongSource") }, errLogs("WrongSource"));
  (f.conn as unknown as { confirmTransaction: () => Promise<never> }).confirmTransaction = async () => {
    throw { InstructionError: [2, { Custom: 6012 }] };
  };
  const r = await landRejection(f.conn, web3.Keypair.generate(), [memo], true);
  assert.deepEqual(r, { simulated: "WrongSource", signature: "SIG", onChain: "WrongSource" });
});

test("landRejection never sends a transaction that would succeed", async () => {
  const f = fakeConnection({ err: null, logs: [] }, null);
  const r = await landRejection(f.conn, web3.Keypair.generate(), [memo], true);
  assert.deepEqual(r, { simulated: null });
  assert.deepEqual(f.calls, ["simulate"]);
});

test("resolveIxs: the wrong-source fixture builds a resolve against registry v5", async () => {
  const att = wrongSourceAttestation();
  const registry = registryV5();
  const payer = web3.Keypair.generate();
  const connection = {
    getAccountInfo: async (k: web3.PublicKey) => (k.equals(registryPda(att.payload.registryVersion)) ? { data: registry } : null),
  } as unknown as web3.Connection;
  const c = {
    cfg: { computeUnitLimit: 250_000, computeUnitPriceMicroLamports: 1_000 },
    connection,
    owner: payer.publicKey,
    resolver: resolverProgram(connection, null, payer),
  } as unknown as Client;
  const market = web3.Keypair.generate().publicKey;
  // Another source than the fixture's: a 1h candle.
  const src = hlCandleClose("SOL", "1h", Date.UTC(2026, 11, 5, 14));
  assert.notEqual(Buffer.from(src.id).toString("hex"), att.payload.sourceId.replace(/^0x/, ""));
  const b = { market, sourceId: src.id } as unknown as BindingView;
  const ixs = await resolveIxs(c, b, att);
  assert.equal(ixs.length, 3); // CU limit, CU price, resolve
  const resolve = ixs.at(-1)!;
  assert.ok(resolve.programId.equals(c.resolver.programId));
  assert.ok(resolve.keys.some((k) => k.pubkey.equals(market)));
  assert.ok(coalitionKeyFor(registry, att)); // the fixture's signers are live in v5
});
