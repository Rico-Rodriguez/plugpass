/**
 * JSON-RPC message syntax — the protocol's alphabet.
 *
 * This module is part of the adapter layer: it is the one place that decides
 * what counts as a well-formed JSON-RPC message. Layers that need that
 * judgement (notably L1 stream hygiene) import it from here instead of
 * hand-rolling their own parser.
 */

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

function isValidId(id: unknown): boolean {
  return (
    typeof id === "string" ||
    (typeof id === "number" && Number.isFinite(id))
  );
}

/**
 * Strict JSON-RPC 2.0 shape validation (audit item #6). The old check —
 * `jsonrpc === "2.0"` plus the mere presence of `id` or `method` — let
 * frames like `{"jsonrpc":"2.0","id":false}` pass L1 and the strict
 * profile. A well-formed message is exactly one of:
 * - a request: a string `method`, an id that is a string/number (or
 *   absent/null for a notification), and no `result`/`error`;
 * - a response: an id (string/number; null only on errors) and exactly
 *   one of `result` / `error`, where `error` is an object with a numeric
 *   `code` and a string `message`.
 */
export function isJsonRpcMessage(value: unknown): value is JsonRpcMessage {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const o = value as Record<string, unknown>;
  if (o.jsonrpc !== "2.0") return false;

  const hasId = "id" in o;
  if ("method" in o) {
    // Request or notification.
    if (typeof o.method !== "string" || o.method.length === 0) return false;
    if ("result" in o || "error" in o) return false;
    if (hasId && o.id !== null && !isValidId(o.id)) return false;
    return true;
  }

  // Response.
  if (!hasId) return false;
  const hasResult = "result" in o;
  const hasError = "error" in o;
  if (hasResult === hasError) return false; // exactly one of the two
  if (o.id !== null && !isValidId(o.id)) return false;
  if (hasError) {
    const e = o.error;
    if (typeof e !== "object" || e === null || Array.isArray(e)) return false;
    const code = (e as Record<string, unknown>).code;
    const message = (e as Record<string, unknown>).message;
    if (typeof code !== "number" || typeof message !== "string") return false;
  } else if (o.id === null) {
    return false; // a null id is only meaningful on an error response
  }
  return true;
}

/** Shorten a string for quoting inside a one-line report detail. */
export function truncate(text: string, max = 160): string {
  return text.length > max ? text.slice(0, max) + "…" : text;
}
