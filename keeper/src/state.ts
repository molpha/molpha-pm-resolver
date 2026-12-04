/**
 * What the keeper must not forget across restarts: the attestations it paid for (an attestation stays
 * valid, so a failed send is retried with the same one, never with a new payment), the rounds and USDC
 * spent per market, and the markets it resolved.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isGatewayAttestation, type GatewayAttestation } from "@molpha/pm-markets";

export interface MarketState {
  roundsPaid: number;
  spentAtomic: string;
  /** The last paid attestation not yet used or discarded. */
  attestation?: GatewayAttestation;
  roundId?: string;
  lastError?: string;
  resolvedTx?: string;
  updatedAt: string;
}

export interface KeeperState {
  version: 1;
  markets: Record<string, MarketState>;
}

export class StateFile {
  private state: KeeperState;

  constructor(private readonly path: string) {
    this.state = existsSync(path) ? StateFile.parse(readFileSync(path, "utf8")) : { version: 1, markets: {} };
  }

  static parse(text: string): KeeperState {
    const s = JSON.parse(text) as KeeperState;
    if (s.version !== 1 || typeof s.markets !== "object") throw new Error("unknown keeper state format");
    for (const [k, m] of Object.entries(s.markets)) {
      if (m.attestation !== undefined && !isGatewayAttestation(m.attestation)) throw new Error(`state for ${k}: bad attestation`);
    }
    return s;
  }

  get(market: string): MarketState {
    return this.state.markets[market] ?? { roundsPaid: 0, spentAtomic: "0", updatedAt: new Date(0).toISOString() };
  }

  /** Writes through: a temp file then a rename, so a crash never leaves half a file. */
  update(market: string, patch: Partial<MarketState>): MarketState {
    const next = { ...this.get(market), ...patch, updatedAt: new Date().toISOString() };
    this.state.markets[market] = next;
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.path);
    return next;
  }

  totalSpentAtomic(): bigint {
    return Object.values(this.state.markets).reduce((s, m) => s + BigInt(m.spentAtomic), 0n);
  }
}
