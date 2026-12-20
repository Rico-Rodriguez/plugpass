"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.evaluateL1 = evaluateL1;
/**
 * L1 — stream hygiene. Every line the server put on stdout during the whole
 * session must be a well-formed JSON-RPC message; hosts read stdout as the
 * protocol stream, so anything else corrupts the session.
 */
function evaluateL1(lines) {
    const bad = lines.filter((line) => !line.jsonRpc);
    if (bad.length === 0) {
        return {
            layer: "L1",
            label: "stream",
            ok: true,
            detail: `stdout carried ${lines.length} line(s), all valid JSON-RPC`,
        };
    }
    const firstRaw = bad[0].raw;
    const first = firstRaw.length > 120 ? firstRaw.slice(0, 120) + "…" : firstRaw;
    return {
        layer: "L1",
        label: "stream",
        ok: false,
        detail: `${bad.length} non-protocol line(s) on stdout. First offender: ${JSON.stringify(first)} — ` +
            "hosts read stdout as the protocol stream; this corrupts the session and strict hosts fail to load the server, silently. " +
            "Fix: send logs to stderr, keep stdout for protocol only.",
    };
}
