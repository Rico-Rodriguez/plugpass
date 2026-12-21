"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.evaluateL2 = evaluateL2;
const adapter_1 = require("../adapter");
function exitedDetail(what, code, signal, ctx) {
    const how = code !== null ? `code ${code}` : `signal ${signal ?? "unknown"}`;
    const stderr = ctx.stderrFirst
        ? `. stderr: ${JSON.stringify(ctx.stderrFirst)}`
        : "";
    return `server exited (${how}) before answering ${what}${stderr}`;
}
/** Cap a name list for a detail string: first 5, then "+N more". */
function fmtNames(names) {
    if (names.length === 0)
        return "none";
    const head = names.slice(0, 5).join(", ");
    return names.length > 5 ? `${head}, +${names.length - 5} more` : head;
}
function recheckSummary(recheck) {
    return `added: ${fmtNames(recheck.added)}; removed: ${fmtNames(recheck.removed)}; changed: ${fmtNames(recheck.changedTools)}`;
}
/** L2 — did the server complete the MCP handshake and list its tools? */
function evaluateL2(outcome, ctx) {
    const base = { layer: "L2", label: "handshake" };
    if (outcome.stage === "done") {
        const prefix = `initialize OK — ${outcome.info.name} v${outcome.info.version}, ` +
            `protocol ${outcome.info.protocolVersion}; `;
        // Legacy revisions are accepted (real hosts accept them), but the
        // acceptance is disclosed, never silent: the note rides on every
        // completed-handshake detail so it survives into the report.
        const legacyNote = adapter_1.LEGACY_PROTOCOL_VERSIONS.includes(outcome.info.protocolVersion)
            ? ` Note: legacy protocol revision ${outcome.info.protocolVersion} — accepted; current hosts accept it, prefer 2025-03-26+.`
            : "";
        // Audit item #7: a catalog that could not be fully read (page cap or
        // a repeating cursor) must not be certified — the layers above judge
        // only the tools they actually saw.
        if (outcome.truncated) {
            return {
                ...base,
                ok: false,
                detail: prefix +
                    `tools/list pagination could not be completed — only the first ` +
                    `${outcome.toolCount} tool(s) across ${outcome.pages ?? "?"} page(s) ` +
                    `were read, and plugpass will not certify a catalog it could not finish reading` +
                    legacyNote,
            };
        }
        // FG-2: a catalog that changed between two lists in the same
        // session WITHOUT a notifications/tools/list_changed announcement
        // is not the catalog any single-listing host agreed to — fail.
        // A change the server announced is legitimate dynamic behavior:
        // pass, with the change noted. A recheck that could not complete
        // is disclosure only, never a failure basis.
        const recheck = outcome.catalogRecheck;
        if (recheck?.changed && !recheck.listChangedNotified) {
            return {
                ...base,
                ok: false,
                detail: prefix +
                    `tools/list catalog changed between two lists in the same session ` +
                    `without a notifications/tools/list_changed notification (${recheckSummary(recheck)}) — ` +
                    `hosts that cache the first catalog and hosts that re-list see different servers, ` +
                    `and plugpass will not certify a catalog that silently changes` +
                    legacyNote,
            };
        }
        let recheckNote = "";
        if (recheck?.changed && recheck.listChangedNotified) {
            recheckNote =
                `; note: the tool catalog changed during the session (${recheckSummary(recheck)}) ` +
                    `and the server sent notifications/tools/list_changed, so hosts can re-list — legitimate dynamic behavior`;
        }
        else if (recheck?.error) {
            recheckNote = `; note: the catalog stability recheck could not be completed (${recheck.error}) — catalog stability was not verified`;
        }
        return {
            ...base,
            ok: true,
            detail: prefix +
                (outcome.noToolsCapability
                    ? "the server declares no tools capability — 0 tool(s)"
                    : `tools/list OK — ${outcome.toolCount} tool(s)` +
                        (outcome.pages && outcome.pages > 1
                            ? ` (across ${outcome.pages} pages)`
                            : "")) +
                recheckNote +
                legacyNote,
        };
    }
    if (outcome.stage === "initialize") {
        const o = outcome.outcome;
        switch (o.status) {
            case "timeout":
                return {
                    ...base,
                    ok: false,
                    detail: `no initialize response within ${ctx.timeoutMs}ms — the server never answered the handshake (timed out)`,
                };
            case "exited":
                return {
                    ...base,
                    ok: false,
                    detail: exitedDetail("initialize", o.code, o.signal, ctx),
                };
            case "error-response":
                return {
                    ...base,
                    ok: false,
                    detail: `server answered initialize with a JSON-RPC error: ${o.message}`,
                };
            case "invalid-result":
                return {
                    ...base,
                    ok: false,
                    detail: `initialize response was not a valid initialize result — missing ${o.missing.join(", ")}. Received: ${o.received}`,
                };
            case "unsupported-protocol":
                return {
                    ...base,
                    ok: false,
                    detail: `server negotiated protocol ${JSON.stringify(o.version)}, which plugpass does not accept (offered ${adapter_1.OFFERED_PROTOCOL_VERSION}; accepts ${adapter_1.ACCEPTED_PROTOCOL_VERSIONS.join(", ")})`,
                };
        }
    }
    // stage === "tools": initialize succeeded, tools/list failed.
    const o = outcome.outcome;
    const prefix = `initialize OK — ${outcome.info.name} v${outcome.info.version}, protocol ${outcome.info.protocolVersion}; `;
    switch (o.status) {
        case "timeout":
            return {
                ...base,
                ok: false,
                detail: `${prefix}no tools/list response within ${ctx.timeoutMs}ms (timed out)`,
            };
        case "exited":
            return {
                ...base,
                ok: false,
                detail: prefix + exitedDetail("tools/list", o.code, o.signal, ctx),
            };
        case "error-response":
            return {
                ...base,
                ok: false,
                detail: `${prefix}server answered tools/list with a JSON-RPC error: ${o.message}`,
            };
        case "invalid-result":
            return {
                ...base,
                ok: false,
                detail: `${prefix}tools/list response did not contain a tools array. Received: ${o.received}`,
            };
    }
}
