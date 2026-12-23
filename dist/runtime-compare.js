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
exports.PROBE_TIMEOUT_MS = void 0;
exports.runtimeKindOf = runtimeKindOf;
exports.parseVersion = parseVersion;
exports.compareVersions = compareVersions;
exports.probeRuntimeVersion = probeRuntimeVersion;
exports.versionSatisfies = versionSatisfies;
exports.readDeclaredFloor = readDeclaredFloor;
exports.localEntryPoint = localEntryPoint;
exports.analyzeRuntimeMismatch = analyzeRuntimeMismatch;
/**
 * RUNTIME_MISMATCH (0.1.6): the caller-PATH vs GUI-PATH runtime
 * comparison behind L0's newest verdict.
 *
 * The design is Kamal Mosadegh's answer to the question 0.1.5 left
 * open (dev.to thread on the 0.1.4 article): a wrong-version spawn
 * is its own WARNING category, not a fail. A checker must not fail a
 * working setup for landing on an older runtime — the old runtime
 * may be fully supported, and failing it teaches people to ignore
 * the tool. L0 fails here only on OBSERVED incompatibility: the
 * runtime a GUI host would use is below a floor the server itself
 * declares (engines.node / requires-python, read from files already
 * on disk next to the entry point — nothing is fetched, and no
 * target code runs to find the floor).
 *
 * Safety line, also Kamal's: versions are probed ONLY for known
 * runtimes (node, python) and only with `--version` under a hard
 * timeout. An unrecognised binary is never executed just to label
 * it — running an arbitrary configured command to find out what it
 * is can hang, print junk, or do real work.
 */
const node_child_process_1 = require("node:child_process");
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
/**
 * Which runtime a resolved binary is, from its file name alone.
 * Only node and python are known (the spec's probing whitelist);
 * anything else returns null and is never probed.
 */
function runtimeKindOf(binary) {
    let base = binary.split(/[\\/]/).pop().toLowerCase();
    base = base.replace(/\.(exe|com|cmd|bat)$/i, "");
    if (base === "node")
        return "node";
    if (/^python3(\.\d+)?$/.test(base) || base === "python")
        return "python";
    return null;
}
function parseVersion(text) {
    const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
    if (!m)
        return null;
    return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}
function compareVersions(a, b) {
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i])
            return a[i] < b[i] ? -1 : 1;
    }
    return 0;
}
function formatVersion(kind, v) {
    return kind === "node" ? `v${v.join(".")}` : v.join(".");
}
// ---------------------------------------------------------------------
// Version probing — known runtimes only, `--version`, hard timeout.
// ---------------------------------------------------------------------
exports.PROBE_TIMEOUT_MS = 2000;
const defaultProbeRunner = (binary, timeoutMs) => new Promise((resolve) => {
    let output = "";
    let settled = false;
    let timedOut = false;
    const done = (failed) => {
        if (settled)
            return;
        settled = true;
        resolve({ output, timedOut, failed });
    };
    let child;
    try {
        child = (0, node_child_process_1.spawn)(binary, ["--version"], {
            shell: false,
            stdio: ["ignore", "pipe", "pipe"],
        });
    }
    catch {
        resolve({ output: "", timedOut: false, failed: true });
        return;
    }
    const timer = setTimeout(() => {
        timedOut = true;
        try {
            child.kill("SIGKILL");
        }
        catch {
            /* already gone */
        }
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
        if (output.length < 4096)
            output += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
        if (output.length < 4096)
            output += chunk.toString("utf8");
    });
    child.on("error", () => {
        clearTimeout(timer);
        done(true);
    });
    child.on("close", () => {
        clearTimeout(timer);
        done(false);
    });
});
async function probeRuntimeVersion(binary, kind, deps = {}) {
    const run = deps.run ?? defaultProbeRunner;
    const timeoutMs = deps.timeoutMs ?? exports.PROBE_TIMEOUT_MS;
    let result;
    try {
        result = await run(binary, timeoutMs);
    }
    catch {
        return { status: "error" };
    }
    if (result.timedOut)
        return { status: "timeout" };
    if (result.failed)
        return { status: "error" };
    const version = parseVersion(result.output);
    if (!version)
        return { status: "error" };
    return { status: "ok", version, display: formatVersion(kind, version) };
}
function parsePartial(text) {
    const m = /^(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?$/i.exec(text.trim());
    if (!m)
        return null;
    const part = (s) => s === undefined || /x|\*/i.test(s) ? null : Number(s);
    const minor = part(m[2]);
    const patch = part(m[3]);
    // Precision counts components actually pinned down: "20.x" pins
    // only the major, exactly like "20" — a wildcard is not a value.
    return {
        tuple: [Number(m[1]), minor ?? 0, patch ?? 0],
        precision: 1 + (minor !== null ? 1 : 0) + (patch !== null ? 1 : 0),
    };
}
/** The first version NOT in a partial's family: 1.2 -> 1.3.0, 1 -> 2.0.0. */
function familyCeiling(p) {
    if (p.precision <= 1)
        return [p.tuple[0] + 1, 0, 0];
    return [p.tuple[0], p.tuple[1] + 1, 0];
}
function nodeComparator(version, token) {
    const m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(token);
    if (!m)
        return null;
    const op = m[1] ?? "";
    const raw = m[2].trim();
    if (raw === "*" || /^x$/i.test(raw))
        return true;
    const p = parsePartial(raw);
    if (!p)
        return null;
    const cmp = compareVersions(version, p.tuple);
    switch (op) {
        case "":
        case "=":
            if (p.precision >= 3)
                return cmp === 0;
            return cmp >= 0 && compareVersions(version, familyCeiling(p)) < 0;
        case ">=":
            return cmp >= 0;
        case "<":
            return cmp < 0;
        case "<=":
            return p.precision >= 3
                ? cmp <= 0
                : compareVersions(version, familyCeiling(p)) < 0;
        case ">":
            return p.precision >= 3
                ? cmp > 0
                : compareVersions(version, familyCeiling(p)) >= 0;
        case "^": {
            // Compatible with: same leftmost non-zero component family.
            if (cmp < 0)
                return false;
            let ceiling;
            if (p.tuple[0] > 0)
                ceiling = [p.tuple[0] + 1, 0, 0];
            else if (p.precision >= 2 && p.tuple[1] > 0)
                ceiling = [0, p.tuple[1] + 1, 0];
            else if (p.precision >= 3)
                ceiling = [0, 0, p.tuple[2] + 1];
            else if (p.precision >= 2)
                ceiling = [0, 1, 0];
            else
                ceiling = [1, 0, 0];
            return compareVersions(version, ceiling) < 0;
        }
        case "~": {
            if (cmp < 0)
                return false;
            const ceiling = p.precision >= 2
                ? [p.tuple[0], p.tuple[1] + 1, 0]
                : [p.tuple[0] + 1, 0, 0];
            return compareVersions(version, ceiling) < 0;
        }
        default:
            return null;
    }
}
function nodeSatisfies(version, range) {
    const trimmed = range.trim();
    if (trimmed === "" || trimmed === "*")
        return true;
    // Hyphen range: "1.2.3 - 2.3.4" means >= low, <= high.
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(trimmed);
    if (hyphen) {
        const lo = nodeComparator(version, `>=${hyphen[1]}`);
        const hi = nodeComparator(version, `<=${hyphen[2]}`);
        if (lo === null || hi === null)
            return null;
        return lo && hi;
    }
    for (const alternative of trimmed.split("||")) {
        const tokens = alternative.trim().split(/\s+/).filter(Boolean);
        if (tokens.length === 0)
            continue;
        let all = true;
        for (const token of tokens) {
            const r = nodeComparator(version, token);
            if (r === null)
                return null;
            all = all && r;
        }
        if (all)
            return true;
    }
    return false;
}
function pythonComparator(version, token) {
    const m = /^(===|==|!=|>=|<=|>|<|~=)\s*(.+)$/.exec(token.trim());
    if (!m)
        return null;
    const op = m[1];
    const raw = m[2].trim();
    if (op === "===")
        return null; // arbitrary equality: not a floor we read
    const wildcard = /\.\*$/.test(raw);
    const p = parsePartial(raw.replace(/\.\*$/, ""));
    if (!p)
        return null;
    const cmp = compareVersions(version, p.tuple);
    switch (op) {
        case "==":
            return wildcard
                ? cmp >= 0 && compareVersions(version, familyCeiling(p)) < 0
                : cmp === 0;
        case "!=":
            return wildcard
                ? !(cmp >= 0 && compareVersions(version, familyCeiling(p)) < 0)
                : cmp !== 0;
        case ">=":
            return cmp >= 0;
        case "<":
            return cmp < 0;
        case "<=":
            return p.precision >= 3
                ? cmp <= 0
                : compareVersions(version, familyCeiling(p)) < 0;
        case ">":
            return p.precision >= 3
                ? cmp > 0
                : compareVersions(version, familyCeiling(p)) >= 0;
        case "~=": {
            // Compatible release: >= written, < next family up.
            if (cmp < 0)
                return false;
            const ceiling = p.precision >= 3
                ? [p.tuple[0], p.tuple[1] + 1, 0]
                : [p.tuple[0] + 1, 0, 0];
            return compareVersions(version, ceiling) < 0;
        }
        default:
            return null;
    }
}
function pythonSatisfies(version, range) {
    const trimmed = range.trim();
    if (trimmed === "")
        return true;
    for (const token of trimmed.split(",")) {
        if (token.trim() === "")
            continue;
        const r = pythonComparator(version, token);
        if (r === null)
            return null;
        if (!r)
            return false;
    }
    return true;
}
/**
 * Does `version` satisfy the declared floor `range`? Returns null
 * when the range is outside the supported subset — the floor then
 * simply does not apply, rather than failing on a guess.
 */
function versionSatisfies(version, range, kind) {
    try {
        return kind === "node"
            ? nodeSatisfies(version, range)
            : pythonSatisfies(version, range);
    }
    catch {
        return null;
    }
}
const defaultReadFile = (p) => {
    try {
        return fs.readFileSync(p, "utf8");
    }
    catch {
        return null;
    }
};
/**
 * Find the floor a server declares for its own runtime: engines.node
 * in the package.json, or requires-python in the pyproject.toml,
 * next to the entry point (its directory, then up to two ancestors —
 * the dist/-style layout keeps the manifest one level up). The
 * NEAREST manifest is the server's own: if it declares no floor,
 * there is no floor — an ancestor's floor belongs to another package.
 */
function readDeclaredFloor(entryPoint, kind, deps = {}) {
    const fileExists = deps.fileExists ?? ((p) => fs.existsSync(p));
    const readFile = deps.readFile ?? defaultReadFile;
    const fileName = kind === "node" ? "package.json" : "pyproject.toml";
    let dir = path.dirname(entryPoint);
    for (let depth = 0; depth < 3; depth++) {
        const candidate = path.join(dir, fileName);
        if (fileExists(candidate)) {
            const text = readFile(candidate);
            if (text === null)
                return null;
            if (kind === "node") {
                let parsed;
                try {
                    parsed = JSON.parse(text);
                }
                catch {
                    return null;
                }
                const engines = parsed.engines;
                const range = engines && typeof engines === "object"
                    ? engines.node
                    : undefined;
                return typeof range === "string" && range.trim() !== ""
                    ? { kind, range, field: "engines.node", source: candidate }
                    : null;
            }
            const m = /requires-python\s*=\s*"([^"]+)"/.exec(text) ??
                /requires-python\s*=\s*'([^']+)'/.exec(text);
            return m
                ? { kind, range: m[1], field: "requires-python", source: candidate }
                : null;
        }
        const parent = path.dirname(dir);
        if (parent === dir)
            break;
        dir = parent;
    }
    return null;
}
/**
 * The local file a target's runtime would execute first — args[0],
 * when it names an existing script of the runtime's kind. Flags,
 * package names (npx-style), and remote entries are not local entry
 * points and yield null.
 */
function localEntryPoint(target, kind, cwd, fileExists = (p) => fs.existsSync(p)) {
    const first = target.args[0];
    if (!first || first.startsWith("-"))
        return null;
    const exts = kind === "node" ? [".js", ".mjs", ".cjs"] : [".py"];
    if (!exts.some((e) => first.toLowerCase().endsWith(e)))
        return null;
    const resolved = path.resolve(target.cwd ?? cwd, first);
    return fileExists(resolved) ? resolved : null;
}
function describeSide(binary, probe) {
    if (!probe)
        return binary;
    if (probe.status === "ok")
        return `${binary} (${probe.display})`;
    if (probe.status === "timeout")
        return `${binary} (version unprobed (timeout))`;
    return `${binary} (version unprobed)`;
}
/**
 * Compare the caller-PATH resolution with the GUI-PATH resolution of
 * a target command. Returns null when there is nothing to report:
 * the resolutions agree and no declared floor is violated, or the
 * binary is not a known runtime (never probed, never judged), or
 * there is no GUI resolution to compare against.
 */
async function analyzeRuntimeMismatch(input, deps = {}) {
    const { callerTarget, guiTarget } = input;
    if (!callerTarget || !guiTarget)
        return null;
    const callerKind = runtimeKindOf(callerTarget);
    const guiKind = runtimeKindOf(guiTarget);
    if (callerKind === null && guiKind === null)
        return null;
    const probe = deps.probe ??
        ((binary, kind) => probeRuntimeVersion(binary, kind, {
            timeoutMs: deps.probeTimeoutMs,
        }));
    const sameBinary = callerTarget === guiTarget;
    let callerProbe = null;
    let guiProbe = null;
    if (sameBinary) {
        const kind = guiKind ?? callerKind;
        if (kind)
            guiProbe = callerProbe = await probe(guiTarget, kind);
    }
    else {
        if (callerKind)
            callerProbe = await probe(callerTarget, callerKind);
        if (guiKind)
            guiProbe = await probe(guiTarget, guiKind);
    }
    const versionsDiffer = callerProbe?.status === "ok" &&
        guiProbe?.status === "ok" &&
        compareVersions(callerProbe.version, guiProbe.version) !== 0;
    const mismatch = !sameBinary || versionsDiffer;
    // Tier 2: the declared floor, judged against the runtime a GUI
    // host would use (which is the caller's too, when they agree).
    let floor = null;
    let floorViolated = false;
    if (guiKind && guiProbe?.status === "ok") {
        const entry = localEntryPoint(input.target, guiKind, input.cwd, deps.fileExists);
        if (entry) {
            floor = readDeclaredFloor(entry, guiKind, deps);
            if (floor) {
                floorViolated =
                    versionSatisfies(guiProbe.version, floor.range, guiKind) === false;
            }
        }
    }
    if (!mismatch && !floorViolated)
        return null;
    const kindName = guiKind ?? callerKind ?? "the runtime";
    if (floorViolated && floor && guiProbe?.status === "ok") {
        let text = `RUNTIME_MISMATCH fail: a GUI host's minimal PATH resolves ${kindName} to ` +
            `${describeSide(guiTarget, guiProbe)}, which does not satisfy the floor this ` +
            `server declares for itself — ${floor.field} "${floor.range}" in ${floor.source} — ` +
            `so under a GUI host the server would start on a runtime it says it does not support.`;
        if (!sameBinary &&
            callerProbe?.status === "ok" &&
            versionSatisfies(callerProbe.version, floor.range, floor.kind) === true) {
            text +=
                ` The caller's PATH resolves it to ${describeSide(callerTarget, callerProbe)}, ` +
                    `which satisfies the floor — this is the resolution difference, not a broken server.`;
        }
        return { fail: true, text };
    }
    const text = `warning: RUNTIME_MISMATCH — the caller's PATH resolves ${input.target.command} to ` +
        `${describeSide(callerTarget, callerProbe)}, but a GUI host's minimal PATH resolves ` +
        `it to ${describeSide(guiTarget, guiProbe)}; the same config can start a different ` +
        `runtime depending on how the host was launched. Pin the absolute path in the ` +
        `config to make the resolution deterministic.`;
    return { fail: false, text };
}
