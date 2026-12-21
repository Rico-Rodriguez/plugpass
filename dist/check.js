"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SETTLE_MS = void 0;
exports.runCheck = runCheck;
exports.runUrlCheck = runUrlCheck;
const adapter_1 = require("./adapter");
const l0_launch_1 = require("./layers/l0-launch");
const l1_stream_1 = require("./layers/l1-stream");
const l2_handshake_1 = require("./layers/l2-handshake");
const l3_schema_1 = require("./layers/l3-schema");
const l4_eval_1 = require("./layers/l4-eval");
const l5_profiles_1 = require("./layers/l5-profiles");
const l6_auth_1 = require("./layers/l6-auth");
const engine_1 = require("./profiles/engine");
const redact_1 = require("./redact");
const session_1 = require("./session");
Object.defineProperty(exports, "SETTLE_MS", { enumerable: true, get: function () { return session_1.SETTLE_MS; } });
const types_1 = require("./types");
function notReached(layer, label, reason) {
    return { layer, label, ok: false, detail: `not reached — ${reason}` };
}
/**
 * The verdict is computed over the layers that were actually JUDGED.
 * Skipped layers (ok: true by construction) must never manufacture a
 * GREEN: a run whose selected layers were all skipped checked nothing,
 * and calling that GREEN is how broken servers pass CI (audit items
 * #1/#2). Such a run is a ToolError — the check itself was misconceived.
 */
function judgeVerdict(layers, only) {
    const judged = layers.filter((l) => !l.skipped);
    if (judged.length === 0) {
        const selected = only ? [...only].join(", ") : "all layers";
        throw new types_1.ToolError(`nothing was checked: every selected layer (${selected}) was skipped for this target, so there is no verdict to give — refusing to call an empty check GREEN`);
    }
    return judged.every((l) => l.ok);
}
function describeExit(code, signal) {
    return code !== null ? `exit code ${code}` : `signal ${signal ?? "unknown"}`;
}
/**
 * Run one target through L0–L4 and produce its report.
 * Throws ToolError when the check itself cannot run (e.g. spawn ENOENT).
 */
async function runCheck(target, opts) {
    const startedAt = Date.now();
    const session = session_1.Session.start(target);
    const want = (layer) => !opts.only || opts.only.has(layer);
    let settle = "alive";
    let handshake = null;
    let adapter = null;
    let l4Result = null;
    let exitBeforeDispose = null;
    try {
        settle = await session.waitForSettle(session_1.SETTLE_MS);
        if (settle === "spawn-error") {
            const err = session.spawnError;
            throw new types_1.ToolError(`could not run "${target.command}": ${err.message}`);
        }
        // Drive the handshake whenever any layer that needs traffic is selected:
        // L1 judges the stream the handshake produces, L2 judges the handshake,
        // L3 judges the tool schemas the handshake returns, L4 evaluates the
        // tools against the live server.
        if (settle === "alive" &&
            (want("L1") || want("L2") || want("L3") || want("L4"))) {
            adapter = new adapter_1.McpAdapter(session);
            handshake = await adapter.handshake(opts.timeoutMs);
        }
        // L4 runs against the live session, after the handshake, before dispose:
        // the model's tool calls are real traffic on the same connection a host
        // would use (and their lines are part of what L1 judges).
        if (opts.eval &&
            want("L4") &&
            adapter !== null &&
            handshake !== null &&
            handshake.stage === "done") {
            l4Result = await (0, l4_eval_1.evaluateL4)(handshake.tools, adapter, {
                provider: opts.eval.provider,
                timeoutMs: opts.timeoutMs,
                maxTools: opts.eval.maxTools,
                maxTurns: opts.eval.maxTurns,
            });
        }
        else if (handshake !== null && handshake.stage === "done") {
            // Audit item #12: keep watching stdout for a short observation
            // window after the handshake instead of disposing the instant
            // tools/list returns — lazy pollution (a timer-fired deprecation
            // warning, a reconnect banner) is the flagship bug class, and it
            // does not happen during startup. (When L4 ran, its tool calls
            // already exercised the session well past this window.)
            await session.waitForSettle(session_1.OBSERVE_MS);
        }
        // Capture the exit state BEFORE the finally-block dispose: an exit
        // already recorded here is one the server did on its own, while an
        // exit that only appears after dispose is teardown plugpass itself
        // provoked. Disclosure only — no verdict reads this.
        exitBeforeDispose = session.exit;
    }
    finally {
        // Audit item #19: disposal is guaranteed on EVERY path — a provider
        // error mid-eval used to skip dispose() entirely, orphaning the
        // child process (and, in config mode, every later server still ran
        // while the leaked one lived on).
        await session.dispose();
    }
    const exit = session.exit;
    // stderr is quoted in layer details and attached to the report; a
    // server that logs credential material must not leak it into CI logs
    // through plugpass — redact before any use.
    const rawStderrFirst = session.firstStderrLine();
    const stderrFirst = rawStderrFirst
        ? (0, redact_1.redactSecrets)(rawStderrFirst)
        : rawStderrFirst;
    const stderrFull = session.stderrText();
    // "Died during launch" is a judgement over the whole startup, not just the
    // settle window: a process that exits before it ever answers initialize
    // never launched successfully, however long its runtime took to boot.
    // (A process that answers initialize and dies later is an L2 failure.)
    const diedDuringLaunch = settle === "exited" ||
        (handshake !== null &&
            handshake.stage === "initialize" &&
            handshake.outcome.status === "exited");
    const layers = [];
    if (want("L0")) {
        const l0 = diedDuringLaunch
            ? (0, l0_launch_1.evaluateL0)({
                status: "exited",
                code: exit?.code ?? null,
                signal: exit?.signal ?? null,
                stderrFirst,
            })
            : (0, l0_launch_1.evaluateL0)({ status: "alive", settleMs: session_1.SETTLE_MS });
        // Disclosure only: a server that completed the handshake and then
        // exited on its own before dispose is worth a plain note, but no
        // layer fails for it (whether it should fail is an open decision).
        if (!diedDuringLaunch &&
            handshake !== null &&
            handshake.stage === "done" &&
            exitBeforeDispose) {
            l0.detail += ` Note: the server exited on its own (${describeExit(exitBeforeDispose.code, exitBeforeDispose.signal)}) after the handshake completed.`;
        }
        layers.push(l0);
    }
    if (want("L1")) {
        // The stream evidence is real even when the server died during launch:
        // a polluter that crashes still polluted. Judge what was captured.
        // But a server that died during launch without writing a single line
        // never had a stream at all — passing L1 on zero lines would declare
        // a dead server GREEN under `--only L1` (audit item #27).
        if (diedDuringLaunch && session.lines.length === 0) {
            layers.push(notReached("L1", "stream", `server exited during launch (${describeExit(exit?.code ?? null, exit?.signal ?? null)}) before writing anything to stdout`));
        }
        else {
            layers.push((0, l1_stream_1.evaluateL1)(session.lines, {
                droppedLineCount: session.droppedLineCount,
                droppedBadLineCount: session.droppedBadLineCount,
                firstDroppedBadLine: session.firstDroppedBadLine,
            }));
        }
    }
    if (want("L2")) {
        layers.push(diedDuringLaunch
            ? notReached("L2", "handshake", `server exited during launch (${describeExit(exit?.code ?? null, exit?.signal ?? null)})`)
            : (0, l2_handshake_1.evaluateL2)(handshake, {
                timeoutMs: opts.timeoutMs,
                stderrFirst,
            }));
    }
    if (want("L3")) {
        if (diedDuringLaunch) {
            layers.push(notReached("L3", "schema", `server exited during launch (${describeExit(exit?.code ?? null, exit?.signal ?? null)})`));
        }
        else if (!handshake || handshake.stage !== "done") {
            layers.push(notReached("L3", "schema", "handshake did not complete, so tools/list was never returned"));
        }
        else {
            layers.push((0, l3_schema_1.evaluateL3)(handshake.tools));
        }
    }
    if (want("L4")) {
        if (!opts.eval) {
            layers.push({
                layer: "L4",
                label: "eval",
                ok: true,
                skipped: true,
                detail: "not run — pass --eval --provider <anthropic|openai|ollama> to have a real model try the tools",
            });
        }
        else if (diedDuringLaunch) {
            layers.push(notReached("L4", "eval", `server exited during launch (${describeExit(exit?.code ?? null, exit?.signal ?? null)})`));
        }
        else if (!handshake || handshake.stage !== "done") {
            layers.push(notReached("L4", "eval", "handshake did not complete, so there are no tools to evaluate"));
        }
        else {
            layers.push(l4Result);
        }
    }
    if (want("L5")) {
        if (!opts.profiles) {
            layers.push({
                layer: "L5",
                label: "profiles",
                ok: true,
                skipped: true,
                detail: "not run — pass --profiles <strict,claude-style,cursor-style,lenient|all> to replay the session under host behavior profiles",
            });
        }
        else {
            // Profiles spawn their own fresh sessions (one per profile) and do
            // not depend on the session above — a server that died during launch
            // simply fails the launch rule under every profile.
            const data = await (0, engine_1.runProfiles)(target, opts.profiles, {
                timeoutMs: opts.timeoutMs,
            });
            layers.push((0, l5_profiles_1.evaluateL5)(data));
        }
    }
    if (want("L6")) {
        layers.push({
            layer: "L6",
            label: "auth",
            ok: true,
            skipped: true,
            detail: "not applicable — L6 walks the OAuth discovery chain of a remote URL target; this target is a stdio command",
        });
    }
    const green = judgeVerdict(layers, opts.only);
    const serverInfo = handshake && handshake.stage === "done"
        ? {
            name: handshake.info.name,
            version: handshake.info.version,
            protocolVersion: handshake.info.protocolVersion,
            toolCount: handshake.toolCount,
        }
        : undefined;
    const elapsedMs = Date.now() - startedAt;
    const cmdline = [target.command, ...target.args].join(" ");
    const heading = `${target.name ? `[${target.name}] ` : "check: "}${cmdline} (${(elapsedMs / 1000).toFixed(1)}s)`;
    return {
        target,
        heading,
        layers,
        green,
        elapsedMs,
        serverInfo,
        ...(exitBeforeDispose ? { exit: exitBeforeDispose } : {}),
        // stderr is attached to the report (audit item #30), capped — it is
        // the server's own diagnostic channel and must not vanish silently.
        ...(stderrFull.trim()
            ? {
                stderr: (0, redact_1.redactSecrets)(stderrFull.slice(0, 8192)) +
                    (session.stderrTruncated
                        ? "\n[stderr truncated — the server wrote more than plugpass retains]"
                        : ""),
            }
            : {}),
    };
}
/**
 * Run one remote URL target: L0 (reachability) and L6 (auth chain) are
 * the layers that apply. L1–L5 judge stdio sessions and render SKIP —
 * protocol-over-HTTP sessions are future work, stated plainly rather
 * than faked (SPEC §5 L6, M4 scope).
 */
async function runUrlCheck(url, opts, name) {
    const startedAt = Date.now();
    // The REPORT's copy of the target is redacted (Run 2 synthesis #2):
    // a credential-bearing URL (user:password@, ?key=…) must not leak
    // into terminal output or JSON reports through the heading or the
    // target fields. The functional URL above stays raw — the probe and
    // the L6 walk need the real thing; only what is rendered is scrubbed.
    const target = {
        command: "",
        args: [],
        url: (0, redact_1.redactUrl)(url),
        ...(name ? { name } : {}),
    };
    const want = (layer) => !opts.only || opts.only.has(layer);
    const probe = await (0, l6_auth_1.probeUrlTarget)(url, opts.timeoutMs);
    const layers = [];
    if (want("L0")) {
        layers.push((0, l6_auth_1.evaluateL0Url)(url, probe));
    }
    const httpSkip = "not applicable to URL targets — plugpass checks reachability (L0) and the auth chain (L6) for remote servers; protocol-over-HTTP sessions are not checked yet";
    const skippedLayers = [
        ["L1", "stream"],
        ["L2", "handshake"],
        ["L3", "schema"],
        ["L4", "eval"],
        ["L5", "profiles"],
    ];
    for (const [layer, label] of skippedLayers) {
        if (want(layer)) {
            layers.push({ layer, label, ok: true, skipped: true, detail: httpSkip });
        }
    }
    if (want("L6")) {
        if (!probe.reachable) {
            layers.push(notReached("L6", "auth", `endpoint unreachable (${probe.error ?? "no response"})`));
        }
        else {
            layers.push(await (0, l6_auth_1.evaluateL6)(url, probe, opts.timeoutMs));
        }
    }
    const green = judgeVerdict(layers, opts.only);
    const elapsedMs = Date.now() - startedAt;
    const heading = `${name ? `[${name}] ` : "check: "}${(0, redact_1.redactUrl)(url)} (${(elapsedMs / 1000).toFixed(1)}s)`;
    return { target, heading, layers, green, elapsedMs };
}
