"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.toJsonServerReport = toJsonServerReport;
exports.renderJsonSingle = renderJsonSingle;
exports.renderJsonConfig = renderJsonConfig;
const types_1 = require("../types");
function toJsonServerReport(report, summary) {
    const out = {
        target: report.target.url
            ? {
                url: report.target.url,
                ...(report.target.name ? { name: report.target.name } : {}),
            }
            : {
                command: report.target.command,
                args: report.target.args,
                ...(report.target.name ? { name: report.target.name } : {}),
            },
        heading: report.heading,
        elapsedMs: report.elapsedMs,
        green: report.green,
        verdict: report.green ? "GREEN" : "NOT GREEN",
        layers: report.layers.map((l) => ({
            layer: l.layer,
            label: l.label,
            ok: l.ok,
            status: l.skipped
                ? "SKIP"
                : l.ok
                    ? "PASS"
                    : "FAIL",
            detail: l.detail,
            ...(l.findings !== undefined ? { findings: l.findings } : {}),
            ...(l.eval !== undefined ? { eval: l.eval } : {}),
            ...(l.profiles !== undefined ? { profiles: l.profiles } : {}),
            ...(l.auth !== undefined ? { auth: l.auth } : {}),
        })),
        ...(report.serverInfo ? { serverInfo: report.serverInfo } : {}),
        ...(report.exit ? { exit: report.exit } : {}),
        ...(report.stderr ? { stderr: report.stderr } : {}),
        summary,
    };
    return out;
}
function renderJsonSingle(report, summary) {
    return JSON.stringify({
        tool: "plugpass",
        version: types_1.PLUGPASS_VERSION,
        ...toJsonServerReport(report, summary),
    }, null, 2);
}
function renderJsonConfig(configPath, entries, greenCount, totalCount) {
    return JSON.stringify({
        tool: "plugpass",
        version: types_1.PLUGPASS_VERSION,
        config: configPath,
        green: totalCount > 0 && greenCount === totalCount,
        summary: `plugpass: ${greenCount}/${totalCount} servers green`,
        servers: entries.map((entry) => "error" in entry
            ? {
                name: entry.error.name,
                green: false,
                verdict: "NOT GREEN",
                error: entry.error.message,
            }
            : toJsonServerReport(entry.report, entry.summary)),
    }, null, 2);
}
