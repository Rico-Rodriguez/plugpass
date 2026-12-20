"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.evaluateL5 = evaluateL5;
/**
 * L5 — host behavior profiles.
 *
 * The replay engine (src/profiles/engine.ts) ran a fresh session per
 * profile and judged it against that profile's rules; this layer turns
 * the per-profile verdicts into the layer result. L5 fails when any
 * requested profile fails; warnings are shown but never fail a profile.
 * If a server passes only the lenient profile, that gap IS the finding.
 */
function evaluateL5(data) {
    const base = { layer: "L5", label: "profiles" };
    const lines = data.results.map((r) => `    - ${r.profile}: ${r.detail}`);
    const failed = data.results.filter((r) => !r.ok);
    const warningCount = data.results.reduce((n, r) => n + r.findings.filter((f) => f.severity === "warn").length, 0);
    if (failed.length === 0) {
        const warnNote = warningCount > 0 ? `, ${warningCount} warning(s)` : "";
        return {
            ...base,
            ok: true,
            detail: `${data.results.length} profile(s) replayed — all pass${warnNote}:\n` +
                lines.join("\n"),
            profiles: data,
        };
    }
    const failedNames = failed
        .map((r) => `${r.profile} (${r.decidedBy ?? "launch"})`)
        .join(", ");
    return {
        ...base,
        ok: false,
        detail: `${data.results.length} profile(s) replayed — ${failed.length} failed: ${failedNames}:\n` +
            lines.join("\n"),
        profiles: data,
    };
}
