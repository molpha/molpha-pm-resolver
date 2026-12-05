/**
 * A binding's source, before paying for a round on it: the parsed source (its ID checked against the
 * binding), what the creator typed that the program cannot check, and the gateway's free dry run.
 */
import { bytesToHex, fallbackWords, parseCanonicalSource, type ParsedSource } from "@molpha/sdk";
import { asRecord, errorText, http } from "./http.js";
import type { BindingView } from "./programs.js";

/** The bound source, from the preimage on chain; its ID must be the binding's (init checked it). */
export function boundSource(b: Pick<BindingView, "preimage" | "sourceId">): ParsedSource {
  const src = parseCanonicalSource(b.preimage);
  if (bytesToHex(src.id) !== bytesToHex(b.sourceId)) throw new Error("preimage does not hash to the binding's source ID");
  return src;
}

/**
 * Binding fields the creator typed that the program cannot check against the preimage: the value kind
 * must match the source's output type, every fallback word must be a void value (or a fallback round
 * resolves as if it were data), and the source should be exact mode unless the binding has a closing
 * window (a tolerance median can differ from round to round, so a cranker could shop for a side).
 */
export function bindingWarnings(b: Pick<BindingView, "valueKind" | "voidValues" | "observeBefore">, src: ParsedSource): string[] {
  const out: string[] = [];
  const type = src.doc.output.type;
  const kind = type === "int256" ? "int256" : type === "uint256" ? "uint256" : "word";
  if (kind !== b.valueKind) out.push(`value_kind is ${b.valueKind}, the source outputs ${type}`);
  const voids = new Set(b.voidValues.map((v) => bytesToHex(v)));
  const missing = fallbackWords(src).filter((w) => !voids.has(w.replace(/^0x/, "")));
  if (missing.length > 0) out.push(`fallback words not in void_values: ${missing.join(", ")}`);
  // A tolerance median can differ from round to round: fine inside a closing window, not without one.
  if (src.doc.aggregation && !b.observeBefore) out.push(`source is ${src.doc.aggregation.mode} mode with no closing window`);
  return out;
}

export type SourcePreview = { ok: true; display: string; encoded: string } | { ok: false; reason: string };

/**
 * The gateway's free dry run of a source (no nodes, nothing signed): whether a paid round would get a
 * conclusive value now. A candle that has not closed, an inconclusive policy, or a void value is caught
 * here, before paying. `encoded` is the 32-byte value, `0x` hex. `sourceBytes` is the canonical document.
 */
export async function previewSource(gatewayUrl: string, sourceBytes: Uint8Array, voidValues: Uint8Array[] = []): Promise<SourcePreview> {
  const source = JSON.parse(new TextDecoder().decode(sourceBytes)) as unknown;
  const r = await http(gatewayUrl.replace(/\/+$/, ""), "/v1/source/preview", { body: { source } });
  if (r.status !== 200) return { ok: false, reason: `the gateway's source preview answered HTTP ${r.status}: ${errorText(r)}` };
  const d = asRecord(asRecord(r.body)?.data) ?? {};
  const err = asRecord(d.error);
  if (err) return { ok: false, reason: `source preview failed at ${String(err.stage)}: ${String(err.message)}` };
  if (asRecord(d.policy)?.outcome === "inconclusive") return { ok: false, reason: "the source is inconclusive now: a round would sign its fallback" };
  const v = asRecord(d.value);
  if (!v || typeof v.encoded !== "string") return { ok: false, reason: "the source preview returned no value" };
  const enc = v.encoded.replace(/^0x/, "").toLowerCase();
  if (voidValues.some((w) => bytesToHex(w) === enc)) return { ok: false, reason: "the preview value is one of the binding's void values" };
  return { ok: true, display: String(v.display ?? ""), encoded: `0x${enc}` };
}

/** `previewSource` on a binding's preimage, refusing its void values. */
export const previewBoundSource = (gatewayUrl: string, b: Pick<BindingView, "preimage" | "voidValues">): Promise<SourcePreview> =>
  previewSource(gatewayUrl, b.preimage, b.voidValues);
