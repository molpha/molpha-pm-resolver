/**
 * `@pm-amm/sdk` loaded through its CommonJS build.
 *
 * Its ESM build does `import { BN } from "@anchor-lang/core"`, a CommonJS package whose `BN` Node's
 * named-export detection misses before Node 24 ("Named export 'BN' not found" on 22 and 23). The CJS
 * build `require`s anchor instead, which works on every Node this package supports (>= 20.19).
 * `@pm-amm/sdk/math` has no anchor import and stays a plain ESM import.
 */
import { createRequire } from "node:module";
import type * as PmAmmSdk from "@pm-amm/sdk";

const pmAmm = createRequire(import.meta.url)("@pm-amm/sdk") as typeof PmAmmSdk;

export const PmAmmClient = pmAmm.PmAmmClient;
export type PmAmmClient = PmAmmSdk.PmAmmClient;
export const PROTOCOL_DAO = pmAmm.PROTOCOL_DAO;
export const SWAP_FEE_BPS = pmAmm.SWAP_FEE_BPS;
export type { MarketAccount, SwapDirection } from "@pm-amm/sdk";
