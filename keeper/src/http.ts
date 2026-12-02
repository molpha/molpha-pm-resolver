/** Plain HTTP to the gateway, for the routes and the error answers the SDK does not expose. */

export interface HttpResult {
  status: number;
  ms: number;
  headers: Headers;
  body: unknown;
  text: string;
}

export async function http(
  base: string,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<HttpResult> {
  const started = performance.now();
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: { ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    signal: AbortSignal.timeout(init.timeoutMs ?? 30_000),
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    // not JSON
  }
  return { status: res.status, ms: Math.round(performance.now() - started), headers: res.headers, body, text };
}

/** The `data` of a `{ status, data }` envelope. */
export function data<T = Record<string, unknown>>(r: HttpResult): T {
  const body = r.body as { data?: T } | undefined;
  if (r.status !== 200 || !body || body.data === undefined) {
    throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 300)}`);
  }
  return body.data;
}

/** The message of an error answer, whatever its shape. */
export function errorText(r: HttpResult): string {
  const body = r.body as { error?: unknown } | undefined;
  const e = body?.error;
  if (typeof e === "string") return e;
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return r.text.slice(0, 300);
}

export function decodeBase64Json(value: string | null): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    return JSON.parse(Buffer.from(value, "base64").toString("utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
