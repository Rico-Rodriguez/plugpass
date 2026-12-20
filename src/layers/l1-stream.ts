import { redactSecrets } from "../redact";
import type { CapturedLine } from "../session";
import type { LayerResult } from "../types";

/** Evidence about lines dropped beyond the retention cap (session.ts). */
export interface DroppedLineEvidence {
  droppedLineCount: number;
  droppedBadLineCount: number;
  firstDroppedBadLine: string | null;
}

function quoteOffender(raw: string): string {
  const first = raw.length > 120 ? raw.slice(0, 120) + "…" : raw;
  // The offender line is quoted into reports/CI logs: redact any
  // credential-shaped material it carries.
  return redactSecrets(JSON.stringify(first));
}

const FAIL_TAIL =
  "hosts read stdout as the protocol stream; this corrupts the session and strict hosts fail to load the server, silently. " +
  "Fix: send logs to stderr, keep stdout for protocol only.";

const MALFORMED_FAIL_TAIL =
  "this line is JSON but not a valid JSON-RPC message (a message needs \"jsonrpc\": \"2.0\" and, for requests/responses, an id that is a string, number, or null) — " +
  "hosts read stdout as the protocol stream; this corrupts the session and strict hosts fail to load the server, silently. " +
  "Fix: emit only well-formed JSON-RPC messages on stdout.";

/**
 * The failure detail for a non-protocol line, branched on what the
 * offender actually is: a line that parses as JSON is a malformed
 * frame (sending logs to stderr would not fix it); a line that does
 * not parse is plain output that belongs on stderr.
 */
function failDetail(count: number, raw: string, capNote = ""): string {
  const head =
    `${count} non-protocol line(s) on stdout${capNote}. First offender: ${quoteOffender(raw)} — `;
  let isJson = false;
  try {
    JSON.parse(raw);
    isJson = true;
  } catch {
    isJson = false;
  }
  return head + (isJson ? MALFORMED_FAIL_TAIL : FAIL_TAIL);
}

/**
 * L1 — stream hygiene. Every line the server put on stdout during the whole
 * session must be a well-formed JSON-RPC message; hosts read stdout as the
 * protocol stream, so anything else corrupts the session.
 */
export function evaluateL1(
  lines: CapturedLine[],
  dropped?: DroppedLineEvidence,
): LayerResult {
  const bad = lines.filter((line) => !line.jsonRpc);
  if (bad.length > 0) {
    return {
      layer: "L1",
      label: "stream",
      ok: false,
      detail: failDetail(bad.length, bad[0].raw),
    };
  }
  if (dropped && dropped.droppedBadLineCount > 0) {
    return {
      layer: "L1",
      label: "stream",
      ok: false,
      detail: failDetail(
        dropped.droppedBadLineCount,
        dropped.firstDroppedBadLine ?? "",
        ` (beyond the retention cap of ${lines.length} retained line(s))`,
      ),
    };
  }
  if (dropped && dropped.droppedLineCount > 0) {
    return {
      layer: "L1",
      label: "stream",
      ok: true,
      detail: `stdout carried ${lines.length} line(s), all valid JSON-RPC (retained ${lines.length}, plus ${dropped.droppedLineCount} more beyond the retention cap, all valid JSON-RPC)`,
    };
  }
  return {
    layer: "L1",
    label: "stream",
    ok: true,
    detail: `stdout carried ${lines.length} line(s), all valid JSON-RPC`,
  };
}
