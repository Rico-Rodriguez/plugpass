"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.Session = exports.OBSERVE_MS = exports.SETTLE_MS = void 0;
exports.buildChildEnv = buildChildEnv;
const node_child_process_1 = require("node:child_process");
const jsonrpc_1 = require("./adapter/jsonrpc");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** How long a process must survive at spawn before we proceed to drive it. */
exports.SETTLE_MS = 300;
/**
 * After a completed handshake, keep watching stdout this long before
 * teardown (audit item #12). Pollution is often lazy — a dependency's
 * deprecation warning on a timer, a reconnect banner — and a session
 * disposed the instant tools/list returns never sees it. The wait ends
 * early if the process exits.
 */
exports.OBSERVE_MS = 1500;
/** stderr is evidence, but a chatty server must not exhaust memory. */
const MAX_STDERR_CHARS = 256 * 1024;
/** Retained stdout lines; beyond this, lines are counted, not stored. */
const MAX_LINES = 10_000;
/** A single line without a newline, larger than this, is flushed as-is. */
const MAX_LINE_CHARS = 1 << 20;
/**
 * The environment a spawned server gets (audit item #13). The child used
 * to inherit plugpass's ENTIRE environment — including ANTHROPIC_API_KEY
 * / OPENAI_API_KEY when --eval was on — which both leaks keys to the
 * untrusted server under test and masks the missing-env failures real
 * hosts hit. Now the child gets a minimal, host-like set (PATH and the
 * usual platform/locale variables) plus exactly what the target's config
 * declares in `env`. Nothing else crosses over.
 */
const ENV_ALLOWLIST = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "TERM",
    "TMPDIR",
    "TZ",
    // Windows platform essentials (npx/npm and most runtimes need these).
    "SystemRoot",
    "SYSTEMROOT",
    "SystemDrive",
    "ComSpec",
    "PATHEXT",
    "windir",
    "APPDATA",
    "LOCALAPPDATA",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "TEMP",
    "TMP",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "OS",
];
const ENV_ALLOWLIST_LOWER = new Set(ENV_ALLOWLIST.map((k) => k.toLowerCase()));
function buildChildEnv(target) {
    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value === undefined)
            continue;
        // Case-insensitive match: Windows names its variable "Path", not
        // "PATH" — a case-sensitive match spawned Windows children with no
        // PATH at all. The original key casing is preserved when copying.
        if (ENV_ALLOWLIST_LOWER.has(key.toLowerCase()) ||
            key.toLowerCase().startsWith("lc_")) {
            env[key] = value;
        }
    }
    // Config-declared variables are the server's own contract: they win.
    for (const [key, value] of Object.entries(target.env ?? {})) {
        env[key] = value;
    }
    return env;
}
/**
 * A spawned MCP server process and its byte plumbing.
 *
 * The session knows nothing about MCP semantics: it spawns the process the
 * way a host would, splits stdout into lines, records every line (flagging
 * which ones are valid JSON-RPC, per the adapter's syntax module), captures
 * stderr, and tracks exit/spawn state. Meaning is the adapter's job.
 */
class Session {
    lines = [];
    /** Lines not retained because MAX_LINES was reached. */
    droppedLineCount = 0;
    /** Dropped lines that were NOT valid JSON-RPC (subset of droppedLineCount). */
    droppedBadLineCount = 0;
    /** The first dropped non-protocol line, retained as L1 evidence. */
    firstDroppedBadLine = null;
    /** True when stderr capture hit its cap and was truncated. */
    stderrTruncated = false;
    /** Set when writing to the child's stdin failed asynchronously (EPIPE). */
    stdinError = null;
    /** Set by the adapter to receive each valid JSON-RPC message. */
    onMessage = null;
    /** Set by the adapter to fail in-flight calls when the process dies. */
    onExit = null;
    child;
    stderrBuf = "";
    stdoutBuf = "";
    exitInfo = null;
    spawnErr = null;
    disposed = false;
    tearingDown = false;
    closePromise;
    resolveClose = () => { };
    constructor(child) {
        this.child = child;
        this.closePromise = new Promise((resolve) => {
            this.resolveClose = resolve;
        });
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => this.handleStdout(chunk));
        child.stdout.on("end", () => this.flushStdoutRemainder());
        child.stdout.on("error", () => {
            // A broken stdout pipe must not crash the checker; the exit event
            // carries the outcome that matters.
        });
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk) => {
            const room = MAX_STDERR_CHARS - this.stderrBuf.length;
            if (room <= 0) {
                this.stderrTruncated = true;
                return;
            }
            if (chunk.length > room)
                this.stderrTruncated = true;
            this.stderrBuf += chunk.slice(0, room);
        });
        child.stderr.on("error", () => {
            // As with stdout: never let a stream error kill the checker.
        });
        // Audit item #5: an unhandled 'error' event on child.stdin (EPIPE —
        // the server closed fd 0 while staying alive) crashed plugpass with
        // a raw stack, no report, and exit 1. Record it instead: pending
        // calls then fail by timeout/exit, which the layers report properly.
        child.stdin.on("error", (err) => {
            this.stdinError = err;
        });
        child.on("error", (err) => {
            this.spawnErr = err;
            this.markExited({ code: null, signal: null });
        });
        child.on("exit", (code, signal) => {
            this.markExited({ code, signal: signal });
        });
        child.on("close", () => this.resolveClose());
    }
    static start(target) {
        const child = (0, node_child_process_1.spawn)(target.command, target.args, {
            stdio: ["pipe", "pipe", "pipe"],
            env: buildChildEnv(target),
            shell: false,
            ...(target.cwd ? { cwd: target.cwd } : {}),
            // POSIX: make the child a process-group leader so dispose() can
            // signal the whole tree — `npx` spawns the real server as a
            // grandchild, and signalling only the wrapper orphans it
            // (audit item #20). Windows has no POSIX groups; there we fall
            // back to signalling the child alone.
            ...(process.platform !== "win32" ? { detached: true } : {}),
        });
        return new Session(child);
    }
    get spawnError() {
        return this.spawnErr;
    }
    get exit() {
        return this.exitInfo;
    }
    stderrText() {
        return this.stderrBuf;
    }
    firstStderrLine() {
        const trimmed = this.stderrBuf.trim();
        return trimmed.length > 0 ? trimmed.split("\n")[0] : undefined;
    }
    /**
     * Wait up to `ms` to learn whether the process survives its first moments.
     * Resolves "alive" only if the process is still running at the deadline.
     */
    async waitForSettle(ms) {
        const deadline = Date.now() + ms;
        for (;;) {
            if (this.spawnErr)
                return "spawn-error";
            if (this.exitInfo)
                return "exited";
            const remaining = deadline - Date.now();
            if (remaining <= 0)
                return "alive";
            await sleep(Math.min(20, remaining));
        }
    }
    /** Wait until the process and its stdio streams have fully closed. */
    async waitForClose(timeoutMs) {
        await Promise.race([this.closePromise, sleep(timeoutMs)]);
    }
    /** Serialize one message onto the server's stdin. Never throws. */
    send(message) {
        if (this.stdinError)
            return; // the pipe is dead; calls fail by timeout/exit
        try {
            this.child.stdin.write(JSON.stringify(message) + "\n");
        }
        catch {
            // Dead pipe: any pending call fails by exit or timeout instead.
        }
    }
    /**
     * Shut the process down (stdin end → SIGTERM → SIGKILL, to the whole
     * process group where supported) and flush. Idempotent: callers may
     * dispose from a finally block after an earlier explicit dispose.
     *
     * Lines are flushed BEFORE teardown begins, and output the process
     * prints in reaction to being shut down is NOT recorded (audit item
     * #20): a banner printed on SIGTERM is teardown noise plugpass itself
     * provoked, not session evidence.
     */
    async dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        if (!this.exitInfo) {
            this.flushStdoutRemainder();
            this.tearingDown = true;
            try {
                this.child.stdin.end();
            }
            catch {
                /* already gone */
            }
            this.signalTree("SIGTERM");
            await this.waitForClose(250);
            if (!this.exitInfo) {
                this.signalTree("SIGKILL");
                await this.waitForClose(250);
            }
        }
        else {
            // Let stderr/stdout finish flushing so reports can quote them.
            await this.waitForClose(300);
            this.flushStdoutRemainder();
        }
    }
    /** Signal the child's whole process group (POSIX), falling back to the child. */
    signalTree(signal) {
        if (process.platform !== "win32" && this.child.pid) {
            try {
                process.kill(-this.child.pid, signal);
                return;
            }
            catch {
                // Group already gone (or not a group leader): try the child.
            }
        }
        try {
            this.child.kill(signal);
        }
        catch {
            /* already gone */
        }
    }
    markExited(info) {
        if (this.exitInfo)
            return;
        this.exitInfo = info;
        if (this.onExit) {
            try {
                this.onExit(info);
            }
            catch {
                // Listener errors must not break the session.
            }
        }
    }
    handleStdout(chunk) {
        this.stdoutBuf += chunk;
        let idx;
        while ((idx = this.stdoutBuf.indexOf("\n")) >= 0) {
            const raw = this.stdoutBuf.slice(0, idx).replace(/\r$/, "");
            this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
            this.recordLine(raw);
        }
        if (this.stdoutBuf.length > MAX_LINE_CHARS) {
            // A single line that never terminates must not grow memory without
            // bound; flush what we have as one (non-protocol) line.
            const raw = this.stdoutBuf;
            this.stdoutBuf = "";
            this.recordLine(raw);
        }
    }
    flushStdoutRemainder() {
        if (this.stdoutBuf.length === 0)
            return;
        const raw = this.stdoutBuf.replace(/\r$/, "");
        this.stdoutBuf = "";
        // A lone trailing CR (or nothing at all) is not a line; a genuine
        // final partial line is.
        if (raw.length === 0)
            return;
        this.recordLine(raw);
    }
    recordLine(raw) {
        if (this.tearingDown)
            return; // shutdown output is not evidence
        let parsed = null;
        let messages = [];
        let valid = false;
        try {
            const value = JSON.parse(raw);
            if (Array.isArray(value)) {
                // A JSON-RPC batch (valid under 2025-03-26): the line is protocol
                // iff every element is, and each element is delivered on its own.
                if (value.length > 0 &&
                    value.every((el) => (0, jsonrpc_1.isJsonRpcMessage)(el))) {
                    valid = true;
                    messages = value;
                    parsed = messages[0] ?? null;
                }
            }
            else if ((0, jsonrpc_1.isJsonRpcMessage)(value)) {
                valid = true;
                parsed = value;
                messages = [value];
            }
        }
        catch {
            valid = false;
        }
        // Audit item #6: blank lines used to be silently dropped before this
        // point. A blank line on stdout is non-protocol output; record it as
        // such (raw === "") and let L1 / the profiles judge it.
        if (this.lines.length < MAX_LINES) {
            this.lines.push({ raw, jsonRpc: valid, parsed });
        }
        else {
            this.droppedLineCount++;
            if (!valid) {
                this.droppedBadLineCount++;
                if (this.firstDroppedBadLine === null) {
                    this.firstDroppedBadLine = raw;
                }
            }
        }
        if (valid && this.onMessage) {
            for (const msg of messages) {
                try {
                    this.onMessage(msg);
                }
                catch {
                    // Listener errors must not break the session.
                }
            }
        }
    }
}
exports.Session = Session;
