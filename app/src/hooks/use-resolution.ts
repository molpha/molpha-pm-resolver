"use client";

import { useQuery } from "@tanstack/react-query";
import { useConnection } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { parseResolution, type FallbackResolvedEvent, type ResolvedEvent } from "@/lib/resolver/programs";

/**
 * The resolver event that settled a market, read from the transactions that touched its binding
 * (`resolve` and `fallback_resolve` both take the binding). Null until one is found.
 */
export function useResolution(binding: string | undefined, resolved: boolean) {
  const { connection } = useConnection();
  return useQuery<ResolvedEvent | FallbackResolvedEvent | null>({
    queryKey: ["resolution", binding],
    enabled: !!binding && resolved,
    staleTime: Infinity,
    queryFn: async () => {
      const sigs = await connection.getSignaturesForAddress(new PublicKey(binding!), { limit: 25 }, "confirmed");
      for (const s of sigs) {
        if (s.err) continue;
        // The creation transaction is v1, which web3.js cannot read: skip anything it refuses.
        const tx = await connection
          .getTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })
          .catch(() => null);
        const ev = parseResolution(tx?.meta?.logMessages ?? [], s.signature, s.blockTime ?? null);
        if (ev) return ev;
      }
      return null;
    },
  });
}
