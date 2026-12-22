"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.renderServerReport = renderServerReport;
exports.renderSummary = renderSummary;
/**
 * Terminal output is a trust boundary (0.1.5 audit — terminal escape
 * injection): server names, tool names and offender lines are
 * untrusted strings, and a name carrying ANSI escape sequences could
 * rewrite the terminal around the report (clear the screen, fake a
 * verdict line). Strip C0/C1 control characters other than newline
 * and tab from everything rendered to the terminal. The JSON report
 * is data and is not touched.
 */
function stripControls(text) {
    // eslint-disable-next-line no-control-regex
    return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "�");
}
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
    else if (report.onlyLayers && report.onlyLayers.length < 7) {
        // 0.1.5 audit: a filtered run's GREEN must not claim "all layers
        // pass" — layers the user did not select were never run, and the
        // verdict line has to say which ones were. (A selection naming
        // all seven layers filtered nothing out and keeps the old path.)
        const skipped = skippedNames(report);
        out.push(`  VERDICT: GREEN — all checked layers pass (ran only: ${report.onlyLayers.join(", ")}${skipped ? `; not run: ${skipped}` : ""})`);
    }
    else if (report.layers.some((l) => l.skipped)) {
        // A GREEN built only from the layers that ran must not claim all
        // layers passed: name the ones that were not run.
        out.push(`  VERDICT: GREEN — all checked layers pass (not run: ${skippedNames(report)})`);
    }
    else {
        out.push("  VERDICT: GREEN — all layers pass");
    }
    return stripControls(out.join("\n"));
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
        if (report.onlyLayers && report.onlyLayers.length < 7) {
            line += ` (ran only: ${report.onlyLayers.join(", ")})`;
        }
        if (report.layers.some((l) => l.skipped)) {
            line += ` (not run: ${skippedNames(report)})`;
        }
        // 0.1.5 audit F2: a server that exited on its own after the
        // handshake keeps its GREEN (owner decision — the exit is
        // disclosed, not failed), but the disclosure rides the summary
        // line too, not only a footnote inside L0's detail: CI and
        // humans read the summary.
        if (report.exit) {
            const how = report.exit.code !== null
                ? `exit code ${report.exit.code}`
                : `signal ${report.exit.signal ?? "unknown"}`;
            line += ` · note: the server exited on its own after the handshake (${how})`;
        }
        return stripControls(line);
    }
    const failed = judged
        .filter((l) => !l.ok)
        .map((l) => `${l.layer} ${l.label}`)
        .join(", ");
    return stripControls(`plugpass: NOT GREEN · ${passed}/${total} layers pass · failed: ${failed}`);
}
