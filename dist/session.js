"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.Session = exports.OBSERVE_MS = exports.SETTLE_MS = void 0;
exports.buildChildEnv = buildChildEnv;
exports.minimalGuiPath = minimalGuiPath;
exports.quoteCmdArg = quoteCmdArg;
exports.resolveSpawnPlan = resolveSpawnPlan;
exports.describeSpawn = describeSpawn;
const node_child_process_1 = require("node:child_process");
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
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
/**
 * A single line without a newline, larger than this, is flushed as-is.
 * This used to be 1 MiB, which split legitimate single-line JSON-RPC
 * messages — a tools/list response from a catalog-heavy server is one
 * line by framing, and can exceed 1 MiB — into fragments that neither
 * parsed (the handshake starved) nor passed L1, blaming the server for
 * plugpass's own cap (0.1.5 audit F3). 16 MiB keeps the memory bound
 * while leaving realistic catalogs intact; a line beyond even this is
 * flushed and judged as the non-protocol output it appears to be.
 */
const MAX_LINE_CHARS = 16 << 20;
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
/**
 * The LC_* locale variables a host environment legitimately carries.
 * The allowlist used to pass ANY key starting with "lc_" (0.1.5 audit
 * H02) — an unbounded wildcard in a list whose whole point is to be
 * enumerable. Only the standard locale categories cross over now.
 */
const LC_ALLOWLIST = new Set([
    "lc_all",
    "lc_collate",
    "lc_ctype",
    "lc_messages",
    "lc_monetary",
    "lc_numeric",
    "lc_time",
    "lc_paper",
    "lc_name",
    "lc_address",
    "lc_telephone",
    "lc_measurement",
    "lc_identification",
]);
function buildChildEnv(target) {
    const env = {};
    // Windows environment blocks are case-insensitive: if the child
    // env somehow carried both "Path" and "PATH", which one the child
    // sees would be a coin flip — and the Windows resolver inspects
    // the same map, so it could resolve against one and spawn with
    // the other (0.1.5 audit H01). On win32, first occurrence wins and
    // later case-variants are dropped. On POSIX the dedupe does NOT
    // apply: there "Path" and "PATH" are genuinely different
    // variables, and both are the user's to pass.
    const dedupeCase = process.platform === "win32";
    const seen = new Set();
    for (const [key, value] of Object.entries(process.env)) {
        if (value === undefined)
            continue;
        const lower = key.toLowerCase();
        if (dedupeCase && seen.has(lower))
            continue;
        // Case-insensitive match: Windows names its variable "Path", not
        // "PATH" — a case-sensitive match spawned Windows children with no
        // PATH at all. The original key casing is preserved when copying.
        if (ENV_ALLOWLIST_LOWER.has(lower) || LC_ALLOWLIST.has(lower)) {
            env[key] = value;
            seen.add(lower);
        }
    }
    // Config-declared variables are the server's own contract: they win.
    for (const [key, value] of Object.entries(target.env ?? {})) {
        const lower = key.toLowerCase();
        if (dedupeCase && seen.has(lower)) {
            // Replace the inherited case-variant so the child gets exactly
            // one spelling of the name (see above).
            for (const existing of Object.keys(env)) {
                if (existing.toLowerCase() === lower && existing !== key) {
                    delete env[existing];
                }
            }
        }
        env[key] = value;
        seen.add(lower);
    }
    return env;
}
/**
 * The minimal PATH a GUI host inherits, per platform (0.1.6). These
 * are the documented baselines, not a probe of the user's actual GUI
 * session: a macOS GUI app launched from Finder/Dock gets the
 * launchd default (`/usr/bin:/bin:/usr/sbin:/sbin`); a Windows GUI
 * process gets the system PATH core (System32, the Windows directory,
 * Wbem); a Linux desktop session's bare fallback is
 * `/usr/local/bin:/usr/bin:/bin`. Plugpass resolves the target
 * command against this PATH as well as the caller's, purely to
 * COMPARE the two resolutions — a GUI host is still not simulated
 * (its env, cwd and per-app tweaks remain its own).
 */
function minimalGuiPath(platform, env) {
    if (platform === "win32") {
        const root = env.SystemRoot || env.SYSTEMROOT || env.windir || "C:\\Windows";
        return [
            `${root}\\System32`,
            root,
            `${root}\\System32\\Wbem`,
        ].join(";");
    }
    if (platform === "darwin")
        return "/usr/bin:/bin:/usr/sbin:/sbin";
    return "/usr/local/bin:/usr/bin:/bin";
}
/**
 * Quote one argument for a cmd.exe `/d /s /c "..."` command line.
 * Arguments with no cmd/C-runtime special characters pass through bare;
 * everything else is double-quoted with embedded quotes backslash-escaped
 * and trailing backslashes doubled (the MSVC argv rules cmd.exe follows).
 */
function quoteCmdArg(arg) {
    if (arg.length > 0 && !/[\s"&|<>^%(),;=]/.test(arg))
        return arg;
    let out = '"';
    let backslashes = 0;
    for (const ch of arg) {
        if (ch === "\\") {
            backslashes++;
            continue;
        }
        if (ch === '"') {
            out += "\\".repeat(backslashes * 2 + 1) + '"';
            backslashes = 0;
            continue;
        }
        out += "\\".repeat(backslashes) + ch;
        backslashes = 0;
    }
    out += "\\".repeat(backslashes * 2) + '"';
    return out;
}
/**
 * Well-known npm-family shims whose .cmd file is only a launcher for a
 * JavaScript entry point that lives at a fixed path relative to the shim.
 * Spawning node.exe on that entry directly is exact, needs no shell, and
 * sidesteps both Windows spawn failures (ENOENT for the bare name,
 * EINVAL for the .cmd under CVE-2024-27980).
 */
const JS_SHIM_ENTRIES = {
    npx: "node_modules/npm/bin/npx-cli.js",
    npm: "node_modules/npm/bin/npm-cli.js",
    corepack: "node_modules/corepack/dist/corepack.js",
    pnpm: "node_modules/pnpm/bin/pnpm.cjs",
    yarn: "node_modules/yarn/bin/yarn.js",
};
function tryJsShim(shimPath, args, fileExists) {
    const base = path.win32
        .basename(shimPath)
        .replace(/\.(cmd|bat)$/i, "")
        .toLowerCase();
    const rel = JS_SHIM_ENTRIES[base];
    if (!rel)
        return null;
    const dir = path.win32.dirname(shimPath);
    const entry = path.win32.join(dir, ...rel.split("/"));
    if (!fileExists(entry))
        return null;
    const siblingNode = path.win32.join(dir, "node.exe");
    return {
        command: fileExists(siblingNode) ? siblingNode : "node.exe",
        args: [entry, ...args],
        resolvedVia: `${base}.cmd -> node ${rel}`,
    };
}
function cmdFallback(shimPath, args, env) {
    const comSpec = env.ComSpec || env.COMSPEC || "cmd.exe";
    const line = [shimPath, ...args].map(quoteCmdArg).join(" ");
    return {
        command: comSpec,
        // /d /s /c with the whole line as ONE verbatim argument: the outer
        // quotes are part of the protocol, and windowsVerbatimArguments
        // stops Node from re-quoting them away.
        args: ["/d", "/s", "/c", `"${line}"`],
        windowsVerbatimArguments: true,
        resolvedVia: "cmd.exe /c (.cmd shim)",
    };
}
/**
 * The win32 resolution core (see resolveSpawnPlan): the PATH +
 * PATHEXT search with .cmd/.bat shim handling. Parameterised on the
 * environment so the 0.1.6 GUI-PATH comparison can run the identical
 * search against a different PATH and compare what it lands on.
 * `childCwd` is the directory the CHILD will run in: relative probes
 * (a relative PATH entry, the bare-name fallback) must be resolved
 * against it, not against plugpass's own cwd — fileExists() follows
 * the caller's cwd, so probing a relative candidate directly
 * inspects whatever sits in plugpass's directory while spawn would
 * run the file in the child's (0.1.5 audit H01).
 */
function resolveWin32Plan(command, args, env, fileExists, childCwd) {
    const pathext = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean);
    const hasPathSep = /[\\/]/.test(command) || /^[a-zA-Z]:/.test(command);
    const explicitExt = /\.[a-z0-9]+$/i.test(path.win32.basename(command));
    const candidatesFor = (base) => {
        if (explicitExt)
            return [base];
        return pathext.map((ext) => base + ext);
    };
    const bases = [];
    if (hasPathSep) {
        bases.push({ base: command, viaPath: false });
    }
    else {
        const pathEnv = Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1] ??
            "";
        for (const dir of pathEnv.split(";")) {
            if (!dir.trim())
                continue;
            const absDir = path.win32.isAbsolute(dir)
                ? dir
                : path.win32.join(childCwd, dir);
            bases.push({ base: path.win32.join(absDir, command), viaPath: true });
        }
        // Also try the bare name last, so a relative shim still resolves —
        // probed (and used) as an absolute path under the child's cwd.
        bases.push({
            base: path.win32.join(childCwd, command),
            viaPath: false,
        });
    }
    for (const { base, viaPath } of bases) {
        for (const candidate of candidatesFor(base)) {
            if (!fileExists(candidate))
                continue;
            const ext = path.win32.extname(candidate).toLowerCase();
            if (ext === ".exe" || ext === ".com") {
                return {
                    command: candidate,
                    args,
                    resolvedTarget: candidate,
                    ...(viaPath ? { resolvedViaPath: true } : {}),
                };
            }
            if (ext === ".cmd" || ext === ".bat") {
                const plan = tryJsShim(candidate, args, fileExists) ??
                    cmdFallback(candidate, args, env);
                return {
                    ...plan,
                    resolvedTarget: candidate,
                    ...(viaPath ? { resolvedViaPath: true } : {}),
                };
            }
            // An extensionless or other file found on PATH: let spawn try it.
            return {
                command: candidate,
                args,
                resolvedTarget: candidate,
                ...(viaPath ? { resolvedViaPath: true } : {}),
            };
        }
    }
    return { command, args };
}
/**
 * Resolve how to spawn a command on the current platform.
 *
 * POSIX: returned unchanged — spawn finds executables via PATH itself.
 *
 * Windows (the 0.1.4 fix): Node's spawn with shell:false cannot launch
 * the .cmd shims Windows uses for npx/npm and most globally installed
 * CLIs — the bare name fails ENOENT and the .cmd path fails EINVAL
 * (CVE-2024-27980 hardening). So on win32 the command is resolved
 * through PATH + PATHEXT the way cmd.exe would:
 *   - a real .exe/.com is spawned directly by full path;
 *   - a known JS shim (npx, npm, ...) is spawned as node.exe on its
 *     real JS entry point — no shell anywhere;
 *   - any other .cmd/.bat goes through cmd.exe /d /s /c with every
 *     argument quoted (windowsVerbatimArguments), which is the
 *     documented way to run a batch file from Node;
 *   - an unresolvable command is returned unchanged, so spawn reports
 *     the genuine ENOENT and L0 names it, exactly as before.
 */
function resolveSpawnPlan(command, args, deps = {}) {
    const platform = deps.platform ?? process.platform;
    const env = deps.env ?? process.env;
    const fileExists = deps.fileExists ?? ((p) => fs.existsSync(p));
    if (platform !== "win32") {
        // POSIX spawn behaviour is unchanged (spawn searches PATH itself).
        // But compute the resolution for the REPORT (audit K2): the
        // absolute path of the executable PATH search finds first, so L0
        // can name what actually ran. Display only — spawn still gets
        // the bare command and does its own identical search.
        const cwd = deps.cwd ?? process.cwd();
        const searchPath = (pathEnv) => {
            for (const dir of pathEnv.split(":")) {
                if (!dir)
                    continue;
                const candidate = path.join(dir, command);
                if (fileExists(candidate)) {
                    return path.isAbsolute(candidate)
                        ? candidate
                        : path.resolve(cwd, candidate);
                }
            }
            return undefined;
        };
        if (/[\\/]/.test(command)) {
            // An explicit path resolves the same way for every host: the
            // GUI resolution IS the caller resolution when the file exists.
            if (!fileExists(command))
                return { command, args };
            const resolved = path.resolve(cwd, command);
            return {
                command,
                args,
                resolvedTarget: resolved,
                guiResolvedTarget: resolved,
            };
        }
        const pathEnv = Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1] ??
            "";
        const resolvedTarget = searchPath(pathEnv);
        // 0.1.6: the second resolution, against the minimal GUI PATH.
        // Resolution only — nothing is spawned from it; the runtime
        // comparison in L0 reads it.
        const guiResolvedTarget = searchPath(minimalGuiPath(platform, env));
        return {
            command,
            args,
            ...(resolvedTarget
                ? { resolvedTarget, resolvedViaPath: true }
                : {}),
            ...(guiResolvedTarget ? { guiResolvedTarget } : {}),
        };
    }
    const childCwd = deps.cwd ?? process.cwd();
    const plan = resolveWin32Plan(command, args, env, fileExists, childCwd);
    // 0.1.6: the second resolution, against the minimal GUI PATH —
    // the identical search with only the PATH replaced. Resolution
    // only; the runtime comparison in L0 reads `guiResolvedTarget`.
    const guiPath = minimalGuiPath(platform, env);
    const guiEnv = { ...env };
    let guiHasPath = false;
    for (const key of Object.keys(guiEnv)) {
        if (key.toLowerCase() === "path") {
            guiEnv[key] = guiPath;
            guiHasPath = true;
        }
    }
    if (!guiHasPath)
        guiEnv.PATH = guiPath;
    const guiPlan = resolveWin32Plan(command, args, guiEnv, fileExists, childCwd);
    if (guiPlan.resolvedTarget) {
        plan.guiResolvedTarget = guiPlan.resolvedTarget;
    }
    return plan;
}
/**
 * A spawned MCP server process and its byte plumbing.
 *
 * The session knows nothing about MCP semantics: it spawns the process the
 * way a host would, splits stdout into lines, records every line (flagging
 * which ones are valid JSON-RPC, per the adapter's syntax module), captures
 * stderr, and tracks exit/spawn state. Meaning is the adapter's job.
 */
/**
 * Shell / script interpreters a config can name directly as the
 * command. Plugpass spawns what the config names — exactly as a host
 * would (0.1.5 audit C02) — but when the "server" is itself an
 * interpreter, everything interesting rides in its arguments, which
 * plugpass does not vet. L0 names that instead of hiding it.
 */
const SHELL_INTERPRETERS = new Set([
    "cmd",
    "cmd.exe",
    "powershell",
    "powershell.exe",
    "pwsh",
    "pwsh.exe",
    "bash",
    "sh",
    "zsh",
    "fish",
    "wscript",
    "wscript.exe",
    "cscript",
    "cscript.exe",
    "mshta",
    "mshta.exe",
]);
/**
 * The L0 spawn disclosure (0.1.5 audits K1/K2, C01/C02, F5): what was
 * actually spawned (the resolved target, not just the requested
 * command line), which PATH the resolution and the child used, and
 * the warnings that attach to HOW it was spawned — the cmd.exe
 * fallback (a shell interprets the line; %VAR% in arguments is
 * expanded by cmd.exe before the server sees it) and direct
 * interpreter commands. Pure and unit-testable.
 */
function describeSpawn(plan, target, childEnv) {
    const shown = plan.resolvedTarget ?? plan.command;
    let text = `Spawned: ${shown}`;
    if (plan.resolvedVia)
        text += ` (via ${plan.resolvedVia})`;
    const pathKey = Object.keys(childEnv).find((k) => k.toLowerCase() === "path");
    const pathValue = pathKey ? childEnv[pathKey] : "";
    const pathShown = pathValue.length > 200 ? pathValue.slice(0, 200) + "…" : pathValue;
    text += `. PATH used: ${pathShown || "(none)"}`;
    const warnings = [];
    if (plan.windowsVerbatimArguments) {
        warnings.push("warning: launched through the cmd.exe fallback used for .cmd/.bat shims — cmd.exe interprets the command line, and %VAR% sequences in the arguments are expanded by cmd.exe before the server sees them");
    }
    const commandBase = (plan.resolvedTarget ?? target.command)
        .split(/[\\/]/)
        .pop()
        .toLowerCase();
    if (SHELL_INTERPRETERS.has(commandBase)) {
        warnings.push(`warning: the command is a shell/script interpreter (${commandBase}) — plugpass spawns what the config names, exactly as a host would, and does not vet the interpreter's own arguments`);
    }
    if (plan.resolvedViaPath) {
        warnings.push("note: the command was resolved through the caller's PATH — a GUI host running with a minimal PATH may resolve it to a different binary, or not at all; plugpass inherits the caller's PATH, and for known runtimes (node, python) it also resolves the command against a documented minimal GUI PATH and reports RUNTIME_MISMATCH below when the two resolutions disagree");
    }
    return { text, warnings };
}
class Session {
    lines = [];
    /** Lines not retained because MAX_LINES was reached. */
    droppedLineCount = 0;
    /** Dropped lines that were NOT valid JSON-RPC (subset of droppedLineCount). */
    droppedBadLineCount = 0;
    /** The first dropped non-protocol line, retained as L1 evidence. */
    firstDroppedBadLine = null;
    /**
     * Lines the server printed after teardown began, which are NOT
     * judged (0.1.5 audit F10): the exclusion is deliberate — output
     * provoked by plugpass's own shutdown is not session evidence —
     * but the report now discloses that it happened and how much
     * output was excluded.
     */
    teardownLineCount = 0;
    /** True when stderr capture hit its cap and was truncated. */
    stderrTruncated = false;
    /** Set when writing to the child's stdin failed asynchronously (EPIPE). */
    stdinError = null;
    /** Set by the adapter to receive each valid JSON-RPC message. */
    onMessage = null;
    /** Set by the adapter to fail in-flight calls when the process dies. */
    onExit = null;
    child;
    /** How the process was spawned (resolution included), for L0's detail. */
    spawnPlan;
    /** The environment the child was actually given, for L0's detail. */
    childEnv;
    stderrBuf = "";
    stdoutBuf = "";
    exitInfo = null;
    spawnErr = null;
    disposed = false;
    tearingDown = false;
    closePromise;
    resolveClose = () => { };
    constructor(child, spawnPlan, childEnv) {
        this.child = child;
        this.spawnPlan = spawnPlan;
        this.childEnv = childEnv;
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
        const childEnv = buildChildEnv(target);
        const plan = resolveSpawnPlan(target.command, target.args, {
            env: childEnv,
            ...(target.cwd ? { cwd: target.cwd } : {}),
        });
        const child = (0, node_child_process_1.spawn)(plan.command, plan.args, {
            stdio: ["pipe", "pipe", "pipe"],
            env: childEnv,
            shell: false,
            ...(plan.windowsVerbatimArguments
                ? { windowsVerbatimArguments: true }
                : {}),
            ...(target.cwd ? { cwd: target.cwd } : {}),
            // POSIX: make the child a process-group leader so dispose() can
            // signal the whole tree — `npx` spawns the real server as a
            // grandchild, and signalling only the wrapper orphans it
            // (audit item #20). Windows has no POSIX groups; there we fall
            // back to signalling the child alone.
            ...(process.platform !== "win32" ? { detached: true } : {}),
        });
        return new Session(child, plan, childEnv);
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
            // Drain: the child's final stdout chunk can still be in flight
            // when 'close' resolves — the promise continuation runs before
            // the pending stream callback, and evidence read straight after
            // dispose() would miss (or miscount) the last lines. A short
            // settle lets arrived data be recorded before anyone judges it
            // (found by the 0.1.5 F10 test flaking ~1 run in 5).
            await sleep(25);
            this.flushStdoutRemainder();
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
        if (this.tearingDown) {
            // Shutdown output is not evidence — but count it, so the report
            // can disclose the exclusion instead of hiding it (audit F10).
            this.teardownLineCount++;
            return;
        }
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
