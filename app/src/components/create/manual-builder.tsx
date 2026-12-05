"use client";

/** "Build it yourself": the full form in four steps, on the shared form state. */
import { MARKET_INTERVALS, RULE_SYMBOL, nextCandleStart } from "@/lib/resolver/create";
import {
  BLS_SERIES,
  HL_CANDLE_CLOSE,
  HL_FUNDING,
  HL_INTERVAL_MS,
  HL_OPEN_INTEREST,
  LIVE_CHAINS,
  OVERNIGHT_RATES,
  SKY_PRODUCTS,
  SKY_SAVINGS,
  TEMPLATES,
  TENORS,
  TOKEN_SUPPLY,
  supplyToken,
  supplyTokens,
  type BlsSeries,
  type LiveChain,
  type SkyProduct,
  type Tenor,
} from "@/lib/resolver/catalog/rules";
import { FAMILY_LABEL, TEMPLATE_LABEL } from "@/lib/resolver/catalog-ui";
import type { RuleOp } from "@/lib/resolver/programs";
import { AgentTag, Field, MarketSettings, TimeSelect, inputCls, seg } from "./parts";
import { fmtUtc, type CreateFormState } from "./use-create-form";

const COINS = ["SOL", "BTC", "ETH"];
const OPS: RuleOp[] = ["gt", "gte", "lt", "lte"];
const SERIES_LABEL: Record<BlsSeries, string> = { cpi: "CPI-U index" };
const SERIES = Object.keys(BLS_SERIES) as BlsSeries[];

function Step({ n, title, tag, children }: { n: number; title: string; tag?: boolean; children: React.ReactNode }) {
  return (
    <section className="border border-line rounded-lg p-[18px] space-y-[12px]">
      <h2 className="text-caption flex items-center justify-between">
        <span className="text-text">
          {n} · {title}
        </span>
        <AgentTag on={!!tag} />
      </h2>
      {children}
    </section>
  );
}

export function ManualBuilder({ f, onBackToDraft }: { f: CreateFormState; onBackToDraft: (() => void) | null }) {
  const t = f.template;
  const tag = (k: Parameters<typeof f.agentSet.has>[0]) => f.agentSet.has(k);
  const isCandle = t === HL_CANDLE_CLOSE;
  const isOi = t === HL_OPEN_INTEREST;
  const isSupply = t === TOKEN_SUPPLY;
  const isSky = t === SKY_SAVINGS;
  // An Ethereum round reads the finalized block 20 minutes before it: the window opens 20 minutes after the hour.
  const lagMin = isSky || (isSupply && f.fields.chain === "ethereum") ? LIVE_CHAINS.ethereum.lagSecs / 60 : 0;
  const hh = (h: string, plusMin = 0) => `${h.slice(11)}:${String(plusMin).padStart(2, "0")}`;
  return (
    <div className="space-y-[14px]">
      {onBackToDraft && f.agentSet.size > 0 && (
        <div className="flex items-center gap-[12px] flex-wrap border border-accent/60 rounded-lg px-[14px] py-[10px] bg-surface">
          <span className="text-caption text-accent">From your agent draft</span>
          <span className="text-[12px] text-text-dim">
            Fields the agent set carry an <AgentTag on /> tag until you change them.
          </span>
          <button className="ml-auto text-[11px] font-mono text-text-dim hover:text-text-hi cursor-pointer" onClick={onBackToDraft}>
            ← back to the draft
          </button>
        </div>
      )}

      <Step n={1} title="Data point" tag={tag("template")}>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-[12px]">
          {(["crypto", "macro", "rates"] as const).map((fam) => (
            <div key={fam} className="flex flex-col gap-[6px]">
              <span className="text-[10px] text-muted font-mono uppercase tracking-[0.05em]">{FAMILY_LABEL[fam].split(" · ")[0]}</span>
              {TEMPLATES.filter((x) => x.family === fam).map((x) => (
                <button
                  key={x.id}
                  className={`text-left px-[12px] py-[8px] rounded-md text-[12px] border cursor-pointer transition-all duration-[120ms] ${
                    t === x.id ? "border-text-hi text-text-hi bg-surface-2" : "border-line-2 text-text-dim hover:text-text-hi"
                  }`}
                  onClick={() => f.setTemplate(x.id)}
                  aria-pressed={t === x.id}
                >
                  {TEMPLATE_LABEL[x.id]}
                </button>
              ))}
            </div>
          ))}
        </div>
        <p className="text-[12px] text-text-dim leading-[1.5]">{f.info.description}</p>
      </Step>

      <Step n={2} title={isCandle ? "Which candle" : t === HL_FUNDING ? "Which payment" : isOi || isSupply || isSky ? "Which hour" : t.startsWith("bls.") ? "Which month" : t === "fed.target@1" ? "Which meeting" : "Which day"}>
        {(isCandle || t === HL_FUNDING || isOi) && (
          <Field label="ASSET" tag={tag("coin")}>
            <div className="flex gap-[6px] flex-wrap">
              {COINS.map((c) => (
                <button key={c} className={seg(f.fields.coin === c)} onClick={() => { f.set({ coin: c }); f.setThreshold(""); }}>
                  {c}
                </button>
              ))}
            </div>
          </Field>
        )}

        {isCandle && (
          <Field label="CANDLE" tag={tag("candleStartMs") || tag("interval")}>
            <div className="flex gap-[6px] mb-[8px]">
              {MARKET_INTERVALS.map((i) => (
                <button key={i} className={seg(f.fields.interval === i)} onClick={() => f.set({ interval: i, candleStartMs: nextCandleStart(i) })}>
                  {i}
                </button>
              ))}
            </div>
            <select className={inputCls} value={f.fields.candleStartMs} onChange={(e) => f.set({ candleStartMs: Number(e.target.value) })} aria-label="Candle">
              {f.candleChoices.map((s) => (
                <option key={s} value={s} className="bg-bg">
                  {fmtUtc(s)} → {fmtUtc(s + HL_INTERVAL_MS[f.fields.interval])}
                </option>
              ))}
            </select>
            <p className="text-[10px] text-muted font-mono mt-[4px]">Trading closes when the candle closes.</p>
          </Field>
        )}

        {t === HL_FUNDING && (
          <Field label="FUNDING PAYMENT (UTC)" tag={tag("hour")}>
            <TimeSelect
              choice={f.choices.hours}
              onChange={(v) => f.set({ hour: v })}
              label={(h) => `paid ${h.replace("T", " ")}:00 UTC · for ${String((+h.slice(11) + 23) % 24).padStart(2, "0")}:00 → ${h.slice(11)}:00`}
            />
            <p className="text-[10px] text-muted font-mono mt-[4px]">Hyperliquid pays funding at the top of each hour for the hour before. Trading closes when the payment is made.</p>
          </Field>
        )}

        {isOi && (
          <Field label="READ AT (UTC)" tag={tag("hour")}>
            <TimeSelect
              choice={f.choices.hours}
              onChange={(v) => f.set({ hour: v })}
              label={(h) => `read ${h.replace("T", " ")}:00–${hh(h, 2)} UTC · trading closes ${String((+h.slice(11) + 23) % 24).padStart(2, "0")}:59`}
            />
            <p className="text-[10px] text-muted font-mono mt-[4px]">
              Read once, within 2 minutes after the hour. Trading closes a minute before. If nobody resolves it in those 2 minutes, only the fallback resolver can, a day later.
            </p>
          </Field>
        )}

        {isSupply && (
          <Field label="TOKEN" tag={tag("chain") || tag("token")}>
            <div className="flex gap-[6px] mb-[8px]">
              {(Object.keys(LIVE_CHAINS) as LiveChain[]).map((c) => (
                <button
                  key={c}
                  className={seg(f.fields.chain === c)}
                  onClick={() => {
                    f.set({ chain: c, token: supplyTokens(c).includes(f.fields.token) ? f.fields.token : supplyTokens(c)[0]! });
                    f.setThreshold("");
                  }}
                >
                  {LIVE_CHAINS[c].label}
                </button>
              ))}
            </div>
            <div className="flex gap-[6px] flex-wrap">
              {supplyTokens(f.fields.chain).map((x) => (
                <button key={x} className={seg(f.fields.token === x)} onClick={() => { f.set({ token: x }); f.setThreshold(""); }}>
                  {x}
                </button>
              ))}
            </div>
            {supplyTokens(f.fields.chain).includes(f.fields.token) && supplyToken(f.fields.chain, f.fields.token).holderBurn && (
              <p className="text-[10px] text-muted font-mono mt-[4px]">
                Any {f.fields.token} holder can burn their own tokens, after trading closes too. With the supply just above the threshold, whoever wins below it can burn the difference to cross it (at the cost of what they burn).
              </p>
            )}
          </Field>
        )}

        {isSky && (
          <Field label="PRODUCT" tag={tag("product")}>
            <div className="flex gap-[6px] flex-wrap">
              {(Object.keys(SKY_PRODUCTS) as SkyProduct[]).map((x) => (
                <button key={x} className={seg(f.fields.product === x)} onClick={() => { f.set({ product: x }); f.setThreshold(""); }}>
                  {SKY_PRODUCTS[x].label}
                </button>
              ))}
            </div>
          </Field>
        )}

        {(isSupply || isSky) && (
          <Field label="VALUE AT (UTC)" tag={tag("hour")}>
            <TimeSelect choice={f.choices.hours} onChange={(v) => f.set({ hour: v })} label={(h) => `${h.replace("T", " ")}:00 UTC · trading closes ${f.closesLabel({ hour: h })}`} />
            <p className="text-[10px] text-muted font-mono mt-[4px]">
              {lagMin
                ? `Ethereum is read at its finalized block ${lagMin} minutes before each round, so the 2-minute window opens ${lagMin} minutes after the hour and reads the value at the hour.`
                : "Read once, within 2 minutes after the hour (the median of the nodes' reads)."}{" "}
              Trading closes a minute before the hour. If nobody resolves in the window, only the fallback resolver can, a day later.
            </p>
          </Field>
        )}

        {t === "bls.value@1" && SERIES.length > 1 && (
          <Field label="SERIES" tag={tag("series")}>
            <div className="flex gap-[6px] flex-wrap">
              {SERIES.map((x) => (
                <button key={x} className={seg(f.fields.series === x)} onClick={() => { f.set({ series: x }); f.setThreshold(""); }}>
                  {SERIES_LABEL[x]}
                </button>
              ))}
            </div>
          </Field>
        )}

        {(t === "bls.value@1" || t === "bls.cpiYoy@1") && (
          <Field label="REFERENCE MONTH" tag={tag("month")}>
            <TimeSelect choice={f.choices.months} onChange={(v) => f.set({ month: v })} label={(m) => `${m} · trading closes ${f.closesLabel({ month: m })}`} />
            <p className="text-[10px] text-muted font-mono mt-[4px]">Trading closes 10 minutes before the scheduled 08:30 ET release.</p>
          </Field>
        )}

        {t === "fed.target@1" && (
          <>
            <Field label="FOMC MEETING" tag={tag("meeting")}>
              <TimeSelect choice={f.choices.meetings} onChange={(v) => f.set({ meeting: v })} label={(m) => `${m} · trading closes ${f.closesLabel({ meeting: m })}`} />
            </Field>
            <Field label="BOUND" tag={tag("bound")}>
              <div className="flex gap-[6px]">
                {(["upper", "lower"] as const).map((x) => (
                  <button key={x} className={seg(f.fields.bound === x)} onClick={() => f.set({ bound: x })}>
                    {x} bound
                  </button>
                ))}
              </div>
              <p className="text-[10px] text-muted font-mono mt-[4px]">The target range in effect the day after the meeting. Trading closes 10 minutes before the 14:00 ET statement.</p>
            </Field>
          </>
        )}

        {t === "treasury.yield@1" && (
          <Field label="TENOR AND DAY" tag={tag("tenor") || tag("date")}>
            <div className="grid grid-cols-[100px_1fr] gap-[8px]">
              <select className={inputCls} value={f.fields.tenor} onChange={(e) => f.set({ tenor: e.target.value as Tenor })} aria-label="Tenor">
                {TENORS.map((x) => (
                  <option key={x} value={x} className="bg-bg">
                    {x}
                  </option>
                ))}
              </select>
              <TimeSelect choice={f.choices.dates} onChange={(v) => f.set({ date: v })} label={(d) => `${d} · trading closes ${f.closesLabel({ date: d })}`} />
            </div>
            <p className="text-[10px] text-muted font-mono mt-[4px]">On a market holiday there is no curve: the market goes to its fallback resolver.</p>
          </Field>
        )}

        {t === "rates.overnight@1" && (
          <Field label="RATE AND DAY" tag={tag("rate") || tag("date")}>
            <div className="flex gap-[6px] mb-[8px]">
              {OVERNIGHT_RATES.map((r) => (
                <button key={r} className={seg(f.fields.rate === r)} onClick={() => f.set({ rate: r })}>
                  {r.toUpperCase()}
                </button>
              ))}
            </div>
            <TimeSelect choice={f.choices.dates} onChange={(v) => f.set({ date: v })} label={(d) => `${d} · trading closes ${f.closesLabel({ date: d })}`} />
            <p className="text-[10px] text-muted font-mono mt-[4px]">The rate for a day is published the next business day around 08:00 ET.</p>
          </Field>
        )}
      </Step>

      <Step n={3} title={isCandle ? "YES if the close is" : "YES if the value is"} tag={tag("op") || tag("threshold")}>
        <div className="flex gap-[6px] items-center">
          {OPS.map((o) => (
            <button key={o} className={seg(f.op === o)} onClick={() => f.setOp(o)} aria-pressed={f.op === o}>
              {RULE_SYMBOL[o]}
            </button>
          ))}
          <input
            className={inputCls}
            value={f.threshold}
            onChange={(e) => f.setThreshold(e.target.value)}
            inputMode="decimal"
            placeholder={isCandle ? "price" : f.value.unit}
            aria-label="Threshold"
          />
        </div>
        <p className="text-[10px] text-muted font-mono">
          {f.mid
            ? `${f.fields.coin} now: ${Number(f.mid).toFixed(4)} (Hyperliquid mid). `
            : t === HL_FUNDING && f.funding?.[f.fields.coin]
              ? `${f.fields.coin} funding now: ${f.funding[f.fields.coin]} per hour (Hyperliquid, the next payment so far). `
              : isOi && f.openInterest?.[f.fields.coin]
                ? `${f.fields.coin} open interest now: ${Number(f.openInterest[f.fields.coin]).toLocaleString("en-US")} ${f.fields.coin} (Hyperliquid). `
                : f.chainNow
                  ? `Now: ${isSky ? `${f.chainNow} (${(Number(f.chainNow) * 100).toFixed(2)}%)` : `${Number(f.chainNow).toLocaleString("en-US")} ${f.fields.token}`}${lagMin ? `, at the finalized block ~${lagMin} min ago` : ""} (Molpha preview). `
                  : ""}
          In {f.value.unit}{isSky ? " (0.0375 is 3.75%)" : ""}, at most {f.value.decimals} decimal{f.value.decimals === 1 ? "" : "s"}.
        </p>
      </Step>

      <Step n={4} title="Market">
        <Field label="QUESTION">
          <input className={inputCls} value={f.name} onChange={(e) => f.setName(e.target.value)} placeholder={f.namePlaceholder} maxLength={64} aria-label="Question" />
        </Field>
        <details className="border-t border-line pt-[12px]" open>
          <summary className="text-caption cursor-pointer">PRICE, LIQUIDITY AND RESOLUTION</summary>
          <div className="mt-[12px]">
            <MarketSettings f={f} />
          </div>
        </details>
      </Step>
    </div>
  );
}
