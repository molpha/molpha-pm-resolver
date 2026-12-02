// Run from molpha-scenarios (copy in, run with tsx, delete): it reuses that repo's config, x402 and
// wallet helpers. GATEWAY_URL=https://gateway.molpha.io PROGRAM_ID=MoLFzbM… IDL_PATH=<molpha idl>.
// Without --rounds it only previews (free). Each round is one x402 payment (0.10 devnet USDC on 2026-12-02).
// S3: Hyperliquid SOL 1m candle close, time-pinned, exact mode. Preview free; --pay runs N x402 rounds.
import { writeFileSync } from "node:fs";
import { defineSource, sx, analyzeSource, fallbackWords } from "@molpha/sdk";
import { config } from "/Users/vitaliikoval/dev/molpha/molpha-scenarios/src/lib/config.ts";
import { createClient } from "/Users/vitaliikoval/dev/molpha/molpha-scenarios/src/lib/client.ts";
import { http, errorText, asRecord } from "/Users/vitaliikoval/dev/molpha/molpha-scenarios/src/lib/http.ts";
import { pay, planRound, quote } from "/Users/vitaliikoval/dev/molpha/molpha-scenarios/src/lib/x402.ts";

const args = process.argv.slice(2);
const startArg = args.find((a) => a.startsWith("--start="));
const rounds = Number(args.find((a) => a.startsWith("--rounds="))?.split("=")[1] ?? "0");
const out = args.find((a) => a.startsWith("--out="))?.split("=")[1];
const startSec = startArg ? Number(startArg.split("=")[1]) : Math.floor(Date.now() / 60000) * 60 - 180;
const startMs = startSec * 1000;

export function hlCandleClose(coin: string, startMs: number) {
  const body = JSON.stringify({ type: "candleSnapshot", req: { coin, interval: "1m", startTime: startMs, endTime: startMs + 59_999 } });
  return defineSource({
    inputs: {
      r: sx.httpInput({
        url: "https://api.hyperliquid.xyz/info",
        method: "POST",
        body: { contentType: "application/json", text: body },
        decode: sx.jsonDecode({ n: "$.length()", coin: "$[0].s", interval: "$[0].i", close: "$[0].c" }),
      }),
    },
    assert: [
      sx.eq(sx.ref("r.n"), sx.cst("1")),
      sx.eq(sx.ref("r.coin"), sx.strLit(coin)),
      sx.eq(sx.ref("r.interval"), sx.strLit("1m")),
      // Nodes refuse to sign before the candle has closed, so no attestation carries a partial candle.
      sx.gte(sx.ref("$ts"), sx.cst(String(startMs / 1000 + 60))),
    ],
    transform: sx.rescale(sx.num(sx.ref("r.close")), { scale: 4 }),
    output: { type: "int256", decimals: 4 },
  });
}

const src = hlCandleClose("SOL", startMs);
console.log("candle start", new Date(startMs).toISOString(), "sourceId", src.idHex, "canonical bytes", src.canonical.length);

const a: any = analyzeSource(src as any);
console.log("analyze:", JSON.stringify(a).slice(0, 600));
console.log("fallbackWords:", fallbackWords(src as any));

const c = createClient(config);
const pv = await http(c.cfg.gatewayUrl, "/v1/source/preview", { body: { source: JSON.parse(src.canonical) } });
console.log("preview", pv.status, pv.status === 200 ? JSON.stringify(Object.fromEntries(Object.entries((asRecord(pv.body)?.data ?? {}) as any).filter(([k]) => k !== "source"))).slice(0, 700) : errorText(pv));

const got: unknown[] = [];
for (let i = 0; i < rounds; i++) {
  const plan = await planRound(c, src, c.cfg.signaturesRequired);
  const q = await quote(c, plan);
  const paid = await pay(c, q, c.cfg.maxX402RoundUsdc);
  const d = asRecord(asRecord(paid.http.body)?.data) ?? {};
  console.log(`round ${i + 1}: HTTP ${paid.http.status} price ${plan.priceAtomic} value ${String((d as any).value)} payer tx ${paid.receipt?.transaction}`);
  if (paid.http.status !== 200) { console.log(errorText(paid.http)); break; }
  got.push(d);
  await new Promise((r) => setTimeout(r, 1500));
}
if (out && got.length) {
  writeFileSync(out, JSON.stringify({ coin: "SOL", interval: "1m", candleStartMs: startMs, sourceId: src.idHex, canonical: src.canonical, rounds: got }, null, 2));
  console.log("saved", out);
}
