"use client";

import { useQuery } from "@tanstack/react-query";
import { useConnection } from "@solana/wallet-adapter-react";
import { listLiveBindings, type BindingView } from "@/lib/resolver/programs";

/** Every live resolver binding, keyed by pm-AMM market address. */
export function useBindings() {
  const { connection } = useConnection();
  return useQuery<Map<string, BindingView>>({
    queryKey: ["bindings"],
    queryFn: async () => {
      const list = await listLiveBindings(connection);
      return new Map(list.map((b) => [b.market, b]));
    },
    refetchInterval: 20_000,
  });
}
