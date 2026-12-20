"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.evaluateL0 = evaluateL0;
/** L0 — did the server launch and stay up, the way a host would see it? */
function evaluateL0(evidence) {
    if (evidence.status === "alive") {
        return {
            layer: "L0",
            label: "launch",
            ok: true,
            detail: `started and stayed up (checked after ${evidence.settleMs}ms)`,
        };
    }
    const how = evidence.code !== null
        ? `exit code ${evidence.code}`
        : `signal ${evidence.signal ?? "unknown"}`;
    const stderr = evidence.stderrFirst
        ? `. stderr: ${JSON.stringify(evidence.stderrFirst)}`
        : ". no stderr output";
    return {
        layer: "L0",
        label: "launch",
        ok: false,
        detail: `server exited during launch (${how})${stderr}`,
    };
}
