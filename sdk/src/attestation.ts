/**
 * A gateway attestation, read as the resolver will read it: the instruction arguments, the
 * coalition-key hint, and the same checks `resolve` runs, in its order, so the keeper never pays a
 * transaction fee for a resolve that must fail.
 */
import anchor from "@anchor-lang/core";
import { computeCoalitionKey, decodeRegistryAccount, hexToBytes, resolveSignerKeys, type CoalitionKey } from "@molpha/sdk";
import type { BindingView, RuleOp, ValueKind } from "./programs.js";

// `BN` is a getter on Anchor's CommonJS exports, which Node 22/23 do not expose as a named ESM
// import; the default import (module.exports) has it on every Node version.
export const BN = anchor.BN;

/** `data.attestation` of a `POST /v1/x402/execute` answer. */
export interface GatewayAttestation {
  payload: { value: string; sourceId: string; registryVersion: number; signaturesRequired: number; timestamp: number };
  signature: { signature: string; commitment: string; signersBitmap: string };
}

const fixed = (hex: string, len: number, what: string): number[] => {
  const b = hexToBytes(hex);
  if (b.length !== len) throw new Error(`${what} is ${b.length} bytes, expected ${len}`);
  return Array.from(b);
};

export function isGatewayAttestation(v: unknown): v is GatewayAttestation {
  const a = v as GatewayAttestation | undefined;
  return (
    typeof a?.payload?.value === "string" &&
    typeof a.payload.sourceId === "string" &&
    Number.isInteger(a.payload.registryVersion) &&
    Number.isInteger(a.payload.signaturesRequired) &&
    Number.isSafeInteger(a.payload.timestamp) &&
    typeof a.signature?.signature === "string" &&
    typeof a.signature.commitment === "string" &&
    typeof a.signature.signersBitmap === "string"
  );
}

/**
 * A signed round in any of the shapes agents hand around, as a `GatewayAttestation`: the gateway's
 * `data.attestation` (or the whole `data`), or the flat result `@molpha/mcp`'s `execute_x402_round` and
 * `get_round_result` return (`valuePacked`, `s`, `commitmentAddr`, ...). Undefined for anything else.
 */
export function attestationFrom(v: unknown): GatewayAttestation | undefined {
  if (isGatewayAttestation(v)) return v;
  const r = v !== null && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
  if (!r) return undefined;
  if (isGatewayAttestation(r.attestation)) return r.attestation;
  const flat = (r.result !== null && typeof r.result === "object" ? r.result : r) as Record<string, unknown>;
  if (typeof flat.valuePacked !== "string" || typeof flat.s !== "string") return undefined;
  const a = {
    payload: {
      value: flat.valuePacked,
      sourceId: String(flat.sourceId ?? ""),
      registryVersion: Number(flat.registryVersion),
      signaturesRequired: Number(flat.signaturesRequired),
      timestamp: Number(flat.timestamp),
    },
    signature: { signature: flat.s, commitment: String(flat.commitmentAddr ?? ""), signersBitmap: String(flat.signersBitmap ?? "") },
  };
  return isGatewayAttestation(a) ? a : undefined;
}

/** `molpha_verifier::Attestation` as the Anchor TS coder takes it (camelCase, u64 as BN). */
export function toIdlAttestation(a: GatewayAttestation) {
  return {
    payload: {
      value: fixed(a.payload.value, 32, "value"),
      sourceId: fixed(a.payload.sourceId, 32, "sourceId"),
      registryVersion: a.payload.registryVersion,
      signaturesRequired: a.payload.signaturesRequired,
      timestamp: new BN(a.payload.timestamp.toString()),
    },
    signature: {
      aggSigS: fixed(a.signature.signature, 32, "signature"),
      commitment: fixed(a.signature.commitment, 20, "commitment"),
      signersBitmap: fixed(a.signature.signersBitmap, 32, "signersBitmap"),
    },
  };
}

/** Sum of the signers' keys in the snapshot the round names; `verify_attestation` checks it. */
export function coalitionKeyFor(registryData: Uint8Array, a: GatewayAttestation): CoalitionKey {
  const registry = decodeRegistryAccount(registryData);
  if (registry.version !== a.payload.registryVersion) {
    throw new Error(`registry account is version ${registry.version}, the round names ${a.payload.registryVersion}`);
  }
  return computeCoalitionKey(resolveSignerKeys(a.signature.signersBitmap, registry));
}

export const toIdlCoalitionKey = (ck: CoalitionKey) => ({ x: Array.from(ck.x), y: Array.from(ck.y) });

const cmp = (a: Uint8Array, b: Uint8Array) => {
  for (let i = 0; i < 32; i++) if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return 0;
};
const signFlipped = (w: Uint8Array) => {
  const c = Uint8Array.from(w);
  c[0] = c[0]! ^ 0x80;
  return c;
};

/** `rule.rs::evaluate`: true = YES. Int256 compares two's complement; Word only takes EQ. */
export function evaluateRule(kind: ValueKind, op: RuleOp, value: Uint8Array, threshold: Uint8Array): boolean {
  if (kind === "word" && op !== "eq") throw new Error("a word value only takes EQ");
  const c = kind === "int256" ? cmp(signFlipped(value), signFlipped(threshold)) : cmp(value, threshold);
  switch (op) {
    case "gt":
      return c > 0;
    case "gte":
      return c >= 0;
    case "lt":
      return c < 0;
    case "lte":
      return c <= 0;
    case "eq":
      return c === 0;
  }
}

export type Preflight =
  | { ok: true; side: "yes" | "no" }
  /** `retry`: another round may pass (a fallback word, a round too early); otherwise never. */
  | { ok: false; reason: string; retry: boolean };

/** Set node bits `[0, 64)` of the big-endian signers bitmap (its last 8 bytes); provider bits excluded. */
export function nodeSigners(bitmapHex: string): number {
  const low = hexToBytes(bitmapHex).subarray(24);
  return low.reduce((n, byte) => {
    let c = 0;
    for (let b = byte; b; b &= b - 1) c++;
    return n + c;
  }, 0);
}

/** The checks of `resolve` that depend on the attestation and the clock, in the program's order. */
export function preflight(b: BindingView, a: GatewayAttestation, nowSecs: number): Preflight {
  const value = hexToBytes(a.payload.value);
  const sourceId = hexToBytes(a.payload.sourceId);
  if (cmp(sourceId, b.sourceId) !== 0) return { ok: false, reason: "WrongSource: attestation is for another source", retry: false };
  const nodes = nodeSigners(a.signature.signersBitmap);
  if (a.payload.signaturesRequired < b.minSignatures || nodes < b.minSignatures) {
    return {
      ok: false,
      reason: `BelowMinSignatures: signed at ${a.payload.signaturesRequired} by ${nodes} nodes, binding needs ${b.minSignatures}`,
      retry: true,
    };
  }
  const ts = Math.floor(a.payload.timestamp / 1000);
  if (ts < b.observeAfter) return { ok: false, reason: `ObservedTooEarly: round at ${ts}, observe_after ${b.observeAfter}`, retry: true };
  if (b.observeBefore && ts > b.observeBefore) {
    // A new round is stamped now, so another one helps only while the window is open.
    return { ok: false, reason: `ObservedTooLate: round at ${ts}, observe_before ${b.observeBefore}`, retry: nowSecs <= b.observeBefore };
  }
  if (ts > nowSecs + 60) return { ok: false, reason: `TimestampInFuture: round at ${ts}, clock ${nowSecs}`, retry: true };
  if (b.voidValues.some((v) => cmp(v, value) === 0)) {
    return { ok: false, reason: "FallbackValue: the round signed the source's fallback (inconclusive)", retry: true };
  }
  return { ok: true, side: evaluateRule(b.valueKind, b.ruleOp, value, b.ruleThreshold) ? "yes" : "no" };
}
