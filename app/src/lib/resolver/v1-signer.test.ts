import { test } from "node:test";
import assert from "node:assert/strict";
import type { Adapter } from "@solana/wallet-adapter-base";
import { v1Signer } from "./v1-signer";

const OWNER = "9kRRD99sV3JkwF26u6KA3RZzdqznQ1RWgzqgKsfToSCJ";

function standardAdapter(name: string, versions: ReadonlyArray<"legacy" | number>, sign = async () => [{ signedTransaction: new Uint8Array([7]) }]) {
  return {
    name,
    wallet: {
      name,
      accounts: [{ address: OWNER }],
      features: { "solana:signTransaction": { supportedTransactionVersions: versions, signTransaction: sign } },
    },
  } as unknown as Adapter;
}

test("a wallet without v1 is refused with a reason", () => {
  const s = v1Signer(standardAdapter("Phantom", ["legacy", 0]), OWNER);
  assert.equal(s.ok, false);
  assert.match(!s.ok ? s.reason : "", /cannot sign v1.*Backpack/);
});

test("a wallet that lists version 1 signs the raw wire bytes", async () => {
  let seen: Uint8Array | undefined;
  const s = v1Signer(
    standardAdapter("Backpack", ["legacy", 0, 1], async (...inputs: { transaction: Uint8Array }[]) => {
      seen = inputs[0]!.transaction;
      return [{ signedTransaction: new Uint8Array([9, 9]) }];
    }),
    OWNER,
  );
  assert.equal(s.ok, true);
  const out = await (s.ok ? s.sign(new Uint8Array([1, 2, 3])) : Promise.reject());
  assert.deepEqual(seen, new Uint8Array([1, 2, 3]));
  assert.deepEqual(out, new Uint8Array([9, 9]));
});

test("no wallet, or a non-standard adapter, is refused", () => {
  assert.equal(v1Signer(null, null).ok, false);
  assert.equal(v1Signer({ name: "Legacy" } as unknown as Adapter, OWNER).ok, false);
});
