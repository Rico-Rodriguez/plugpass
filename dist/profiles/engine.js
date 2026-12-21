"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.runProfiles = runProfiles;
const adapter_1 = require("../adapter");
const redact_1 = require("../redact");
const session_1 = require("../session");
function isRecord(v) {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}
function hasDescription(v) {
    return typeof v === "string" && v.trim().length > 0;
}
function describeExit(code, signal) {
    return code !== null ? `exit code ${code}` : `signal ${signal ?? "unknown"}`;
}
/** Collect "tool.param(.sub)" paths whose schema property has no description. */
function collectUndescribedProperties(schema, path, out) {
    if (!isRecord(schema) || !isRecord(schema.properties))
        return;
    for (const [key, rawSub] of Object.entries(schema.properties)) {
        const sub = isRecord(rawSub) ? rawSub : {};
        const p = path ? `${path}.${key}` : key;
        if (!hasDescription(sub.description))
            out.push(p);
        collectUndescribedProperties(sub, p, out);
        if (isRecord(sub.items))
            collectUndescribedProperties(sub.items, `${p}[]`, out);
    }
}
function buildResult(profile, findings) {
    const firstFail = findings.find((f) => f.severity === "fail");
    if (firstFail) {
        return {
            profile: profile.name,
            version: profile.version,
            ok: false,
            decidedBy: firstFail.rule,
            detail: `FAIL — ${firstFail.rule} fail: ${firstFail.message}`,
            findings,
        };
    }
    const warnings = findings.filter((f) => f.severity === "warn");
    if (warnings.length > 0) {
        const w = warnings[0];
        const more = warnings.length > 1 ? ` (+${warnings.length - 1} more warning(s))` : "";
        return {
            profile: profile.name,
            version: profile.version,
            ok: true,
            detail: `PASS — warning: ${w.rule}: ${w.message}${more}`,
            findings,
        };
    }
    return {
        profile: profile.name,
        version: profile.version,
        ok: true,
        detail: "PASS",
        findings,
    };
}
/** Map a failed handshake onto the profile rule it violates. */
function handshakeFailure(outcome, profile, timeoutMs) {
    const rules = profile.rules;
    if (outcome.stage === "initialize") {
        const o = outcome.outcome;
        switch (o.status) {
            case "timeout":
                return {
                    rule: "initTimeoutMs",
                    severity: "fail",
                    message: `no initialize response within ${rules.initTimeoutMs}ms — this profile's initialize budget`,
                };
            case "exited":
                return {
                    rule: "launch",
                    severity: "fail",
                    message: `server exited before answering initialize (${describeExit(o.code, o.signal)})`,
                };
            case "error-response":
                return {
                    rule: "handshake",
                    severity: "fail",
                    message: `server answered initialize with a JSON-RPC error: ${o.message}`,
                };
            case "invalid-result":
                return {
                    rule: "handshake",
                    severity: "fail",
                    message: `initialize response was not a valid initialize result — missing ${o.missing.join(", ")}. Received: ${o.received}`,
                };
            case "unsupported-protocol":
                return {
                    rule: "acceptedProtocolVersions",
                    severity: "fail",
                    message: `server negotiated protocol ${JSON.stringify(o.version)}, which this profile does not accept (accepts: ${rules.acceptedProtocolVersions.join(", ")})`,
                };
        }
    }
    // stage === "tools": initialize succeeded, tools/list failed.
    const o = outcome.outcome;
    switch (o.status) {
        case "timeout":
            return {
                rule: "handshake",
                severity: "fail",
                message: `no tools/list response within ${timeoutMs}ms (timed out)`,
            };
        case "exited":
            return {
                rule: "launch",
                severity: "fail",
                message: `server exited before answering tools/list (${describeExit(o.code, o.signal)})`,
            };
        case "error-response":
            return {
                rule: "handshake",
                severity: "fail",
                message: `server answered tools/list with a JSON-RPC error: ${o.message}`,
            };
        case "invalid-result":
            return {
                rule: "handshake",
                severity: "fail",
                message: `tools/list response did not contain a tools array. Received: ${o.received}`,
            };
    }
}
/** Replay one fresh session under one profile and judge it. */
async function runOneProfile(target, profile, opts) {
    const session = session_1.Session.start(target);
    try {
        return await replayProfile(session, target, profile, opts);
    }
    finally {
        // Guaranteed on every path (audit item #19): dispose is idempotent,
        // so the explicit disposes inside replayProfile stay harmless.
        await session.dispose();
    }
}
async function replayProfile(session, target, profile, opts) {
    const rules = profile.rules;
    const findings = [];
    const settle = await session.waitForSettle(session_1.SETTLE_MS);
    if (settle === "spawn-error") {
        const err = session.spawnError;
        await session.dispose();
        findings.push({
            rule: "launch",
            severity: "fail",
            message: `could not run "${target.command}": ${err.message}`,
        });
        return buildResult(profile, findings);
    }
    if (settle === "exited") {
        const exit = session.exit;
        const stderrFirst = session.firstStderrLine();
        await session.dispose();
        findings.push({
            rule: "launch",
            severity: "fail",
            message: `server exited during launch (${describeExit(exit?.code ?? null, exit?.signal ?? null)})` +
                // Server stderr is quoted as evidence — scrub credential
                // shapes first (Run 2 synthesis #7; check.ts already redacts
                // the same line for the main report, the replay did not).
                (stderrFirst ? `. stderr: ${JSON.stringify((0, redact_1.redactSecrets)(stderrFirst))}` : ""),
        });
        return buildResult(profile, findings);
    }
    const adapter = new adapter_1.McpAdapter(session);
    const handshake = await adapter.handshake(opts.timeoutMs, rules.initTimeoutMs);
    if (handshake.stage === "done") {
        // Audit item #12: same observation window as the main check — a
        // profile must not certify a stream it stopped watching the instant
        // tools/list returned.
        await session.waitForSettle(session_1.OBSERVE_MS);
    }
    // Dispose before judging the stream: the flush is part of the evidence.
    await session.dispose();
    if (handshake.stage !== "done") {
        findings.push(handshakeFailure(handshake, profile, opts.timeoutMs));
        return buildResult(profile, findings);
    }
    // Audit item #7: an incompletely read catalog fails under every profile.
    if (handshake.truncated) {
        findings.push({
            rule: "handshake",
            severity: "fail",
            message: "tools/list pagination could not be completed — the catalog was not fully read",
        });
        return buildResult(profile, findings);
    }
    // FG-2: a catalog that changed between two lists in the same session
    // without a notifications/tools/list_changed announcement fails the
    // handshake rule under every profile, mirroring L2. (An announced
    // change is legitimate dynamic behavior and is not a finding; a
    // recheck that could not complete is L2 disclosure only.)
    if (handshake.catalogRecheck?.changed &&
        !handshake.catalogRecheck.listChangedNotified) {
        const r = handshake.catalogRecheck;
        const fmt = (names) => names.length === 0
            ? "none"
            : names.slice(0, 5).join(", ") +
                (names.length > 5 ? `, +${names.length - 5} more` : "");
        findings.push({
            rule: "handshake",
            severity: "fail",
            message: `tools/list catalog changed between two lists in the same session without a ` +
                `notifications/tools/list_changed notification (added: ${fmt(r.added)}; removed: ${fmt(r.removed)}; changed: ${fmt(r.changedTools)})`,
        });
        return buildResult(profile, findings);
    }
    // stdout tolerance.
    const badLines = session.lines.filter((line) => !line.jsonRpc);
    if (badLines.length > 0) {
        const firstRaw = badLines[0].raw;
        const firstSliced = firstRaw.length > 120 ? firstRaw.slice(0, 120) + "…" : firstRaw;
        // The offending stdout line is quoted verbatim in the finding —
        // redact credential shapes before quoting (synthesis #7).
        const first = (0, redact_1.redactSecrets)(firstSliced);
        findings.push({
            rule: "stdoutTolerance",
            severity: rules.stdoutTolerance,
            message: `${badLines.length} non-protocol line(s) on stdout. First offender: ${JSON.stringify(first)} — ` +
                "hosts read stdout as the protocol stream",
        });
    }
    // Negotiated protocol version.
    if (!rules.acceptedProtocolVersions.includes(handshake.info.protocolVersion)) {
        findings.push({
            rule: "acceptedProtocolVersions",
            severity: "fail",
            message: `server negotiated protocol ${JSON.stringify(handshake.info.protocolVersion)}, which this profile does not accept (accepts: ${rules.acceptedProtocolVersions.join(", ")})`,
        });
    }
    // Audit item #24: tool entries are untrusted data — a null or
    // schema-less entry used to crash this judge outright (property
    // access on null). Coerce everything through isRecord first.
    const tools = (handshake.tools ?? []).map((t) => (isRecord(t) ? t : {}));
    // Unnamed tools: no host can offer a tool it cannot name.
    if (rules.requireToolDescriptions !== "ignore") {
        const unnamed = tools.filter((t) => typeof t.name !== "string" || !t.name.trim()).length;
        if (unnamed > 0) {
            findings.push({
                rule: "requireToolDescriptions",
                severity: rules.requireToolDescriptions,
                message: `${unnamed} tool(s) in tools/list have no name — no host can offer an unnamed tool to a model`,
            });
        }
    }
    // Tool descriptions.
    if (rules.requireToolDescriptions !== "ignore") {
        const undescribed = tools
            .map((t) => typeof t.name === "string" && t.name.trim() ? t.name : "(unnamed tool)")
            .filter((_, i) => !hasDescription(tools[i].description));
        if (undescribed.length > 0) {
            findings.push({
                rule: "requireToolDescriptions",
                severity: rules.requireToolDescriptions,
                message: `${undescribed.length} tool(s) have no description: ${undescribed.join(", ")} — a model decides when to call a tool from its description, so these are unusable in this host`,
            });
        }
    }
    // Described properties.
    if (rules.requireDescribedProperties !== "ignore") {
        const undescribed = [];
        for (const tool of tools) {
            const toolName = typeof tool.name === "string" && tool.name.trim()
                ? tool.name
                : "(unnamed tool)";
            collectUndescribedProperties(tool.inputSchema, toolName, undescribed);
        }
        if (undescribed.length > 0) {
            findings.push({
                rule: "requireDescribedProperties",
                severity: rules.requireDescribedProperties,
                message: `${undescribed.length} parameter(s) have no description: ${undescribed.join(", ")} — the model fills these from their names alone and will often guess wrong`,
            });
        }
    }
    return buildResult(profile, findings);
}
/** Replay the target under each profile, in order, one fresh session each. */
async function runProfiles(target, profiles, opts) {
    const results = [];
    for (const profile of profiles) {
        results.push(await runOneProfile(target, profile, opts));
    }
    return { results };
}
