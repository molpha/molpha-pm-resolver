/**
 * Tool results: a success carries the same JSON twice, as `structuredContent` (checked against the tool's
 * outputSchema) and as text for clients without structured content. An error is `{ code, message, details? }`.
 */
import type { z } from "zod";
import { MarketError } from "./markets.js";

export interface JsonToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export function toJsonSafe(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") return typeof value === "bigint" ? value.toString() : value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if ("toBase58" in value && typeof (value as { toBase58: unknown }).toBase58 === "function") return (value as { toBase58(): string }).toBase58();
  if (Array.isArray(value)) return value.map(toJsonSafe);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = toJsonSafe(v);
  return out;
}

const text = (v: unknown) => JSON.stringify(toJsonSafe(v), null, 2) ?? "null";

/** `{ code, message, details? }`: a MarketError, or any error the package marked with a string `code`. */
export function errorResult(error: unknown): JsonToolResult {
  const coded = error instanceof Error && typeof (error as { code?: unknown }).code === "string" ? (error as Error & { code: string }) : undefined;
  const details = error instanceof MarketError ? error.details : undefined;
  const body = coded
    ? { code: coded.code, message: coded.message, ...(details !== undefined ? { details } : {}) }
    : { code: "internal_error", message: error instanceof Error ? error.message : String(error) };
  return { isError: true, content: [{ type: "text", text: text(body) }] };
}

/**
 * Wraps a handler. A result that fails its outputSchema is still returned in full, as an error, so work
 * already done (a sent transaction, a paid round) is never dropped by the SDK's own output check.
 */
export function toolHandler<A>(schema: z.ZodTypeAny, handler: (args: A) => Promise<unknown>): (args: A) => Promise<JsonToolResult> {
  return async (args) => {
    let value: unknown;
    try {
      value = toJsonSafe(await handler(args));
    } catch (error) {
      return errorResult(error);
    }
    const checked = schema.safeParse(value);
    if (!checked.success) {
      const detail = checked.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      return {
        isError: true,
        content: [
          { type: "text", text: text(value) },
          { type: "text", text: text({ code: "output_schema_mismatch", message: `The result above does not match this tool's outputSchema (${detail}). It is returned in full.` }) },
        ],
      };
    }
    return { content: [{ type: "text", text: text(value) }], structuredContent: value as Record<string, unknown> };
  };
}
