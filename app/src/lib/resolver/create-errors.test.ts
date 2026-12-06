import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLiquidityFunds, explainFailure } from "./create";

const RAW = '{"InstructionError":["2",{"Custom":"3012"}]}';

test("a deposit from a wallet with no mUSDC account reads as missing mUSDC", () => {
  // The log pm-AMM writes when the creator has no collateral token account (devnet, 2026-12-06).
  const logs = [
    "Program GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y invoke [1]",
    "Program log: AnchorError caused by account: user_collateral. Error Code: AccountNotInitialized. Error Number: 3012. Error Message: The program expected this account to be already initialized.",
    "Program GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y failed: custom program error: 0xbc4",
  ];
  assert.match(explainFailure(RAW, logs), /holds no mUSDC/);
});

test("other Anchor errors name the code, the account and the message", () => {
  assert.equal(
    explainFailure(RAW, ["Program log: AnchorError caused by account: binding. Error Code: AccountNotInitialized. Error Number: 3012. Error Message: The program expected this account to be already initialized."]),
    "AccountNotInitialized on binding: The program expected this account to be already initialized.",
  );
  assert.equal(
    explainFailure(RAW, ["Program log: AnchorError thrown in programs/molpha_resolver/src/instructions/init_binding.rs:61. Error Code: BadWindow. Error Number: 6021. Error Message: closing window out of bounds."]),
    "BadWindow: closing window out of bounds.",
  );
});

test("a short token balance and an unknown failure", () => {
  assert.match(explainFailure(RAW, ["Program log: Error: insufficient funds"]), /less mUSDC/);
  assert.equal(explainFailure(RAW, ["Program log: something else"]), RAW);
});

test("checkLiquidityFunds refuses before signing only when the wallet is short", () => {
  assert.equal(checkLiquidityFunds(0, BigInt(0)), null);
  assert.equal(checkLiquidityFunds(100, BigInt(100_000_000)), null);
  assert.match(checkLiquidityFunds(100, BigInt(0))!, /holds no mUSDC/);
  assert.match(checkLiquidityFunds(100, BigInt(40_000_000))!, /100 mUSDC but this wallet holds 40/);
});
