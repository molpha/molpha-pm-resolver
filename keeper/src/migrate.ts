/**
 * Move bindings created before `observe_before` to the current layout (`migrate_binding`), with no
 * closing window, which is what they had. Anyone may pay; each costs 8 bytes of rent. Bindings the
 * program already reads are left alone, and so is anything the program would refuse.
 */
import { listAllBindings, migrateBindingInstruction, type BindingView } from "@molpha/pm-markets";
import type { Client } from "./client.js";
import { simulateAndSend } from "./resolve.js";

export interface MigrateOutcome {
  binding: string;
  market: string;
  result: "migrated" | "simulated" | "failed";
  detail?: string;
}

/** Bindings `decodeBinding` reads in the old layout. */
export const legacyBindings = (all: BindingView[]) => all.filter((b) => b.legacy);

export async function migrateAll(c: Client, o: { send: boolean; log: (line: string) => void }): Promise<MigrateOutcome[]> {
  const all = await listAllBindings(c.connection, c.resolver.programId);
  const old = legacyBindings(all);
  o.log(`${all.length} bindings, ${old.length} in the layout before observe_before`);
  const out: MigrateOutcome[] = [];
  for (const b of old) {
    const ix = await migrateBindingInstruction(c.resolver, c.owner, b.address);
    const sent = await simulateAndSend(c.connection, c.keypair, [ix], o.send);
    const row: MigrateOutcome = {
      binding: b.address.toBase58(),
      market: b.market.toBase58(),
      result: !sent.ok ? "failed" : o.send ? "migrated" : "simulated",
      detail: sent.ok ? sent.signature : sent.error,
    };
    o.log(`  ${row.binding} (market ${row.market}): ${row.result}${row.detail ? ` ${row.detail}` : ""}`);
    out.push(row);
  }
  return out;
}
