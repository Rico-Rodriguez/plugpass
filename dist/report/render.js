"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.renderServerReport = renderServerReport;
exports.renderSummary = renderSummary;
/** "L4 eval, L5 profiles" — the skipped layers of a report, named. */
function skippedNames(report) {
    return report.layers
        .filter((l) => l.skipped)
        .map((l) => `${l.layer} ${l.label}`)
        .join(", ");
}
/** The per-server block: heading, one line per layer, verdict. */
function renderServerReport(report) {
    const out = [report.heading];
    for (const layer of report.layers) {
        const mark = layer.skipped ? "SKIP" : layer.ok ? "PASS" : "FAIL";
        out.push(`  ${layer.layer} ${layer.label.padEnd(10)}${mark}  ${layer.detail}`);
    }
    if (!report.green) {
        out.push("  VERDICT: NOT GREEN — see failing layer above");
    }
    else if (report.layers.some((l) => l.skipped)) {
        // A GREEN built only from the layers that ran must not claim all
        // layers passed: name the ones that were not run.
        out.push(`  VERDICT: GREEN — all checked layers pass (not run: ${skippedNames(report)})`);
    }
    else {
        out.push("  VERDICT: GREEN — all layers pass");
    }
    return out.join("\n");
}
/** The one-line summary, built for READMEs and PR comments. */
function renderSummary(report) {
    // Skipped layers (L4 without --eval) are not counted either way: they
    // were not run, so they neither pass nor fail.
    const judged = report.layers.filter((l) => !l.skipped);
    const passed = judged.filter((l) => l.ok).length;
    const total = judged.length;
    if (report.green) {
        let line = `plugpass: GREEN · ${passed}/${total} layers pass`;
        if (report.serverInfo) {
            line += ` · ${report.serverInfo.name} v${report.serverInfo.version} · ${report.serverInfo.toolCount} tool(s)`;
        }
        if (report.layers.some((l) => l.skipped)) {
            line += ` (not run: ${skippedNames(report)})`;
        }
        return line;
    }
    const failed = judged
        .filter((l) => !l.ok)
        .map((l) => `${l.layer} ${l.label}`)
        .join(", ");
    return `plugpass: NOT GREEN · ${passed}/${total} layers pass · failed: ${failed}`;
}
