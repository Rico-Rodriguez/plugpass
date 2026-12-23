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
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ServerTarget } from "./types";

export type RuntimeKind = "node" | "python";

/** [major, minor, patch], always fully populated (missing parts are 0). */
export type VersionTuple = readonly [number, number, number];

/**
 * Which runtime a resolved binary is, from its file name alone.
 * Only node and python are known (the spec's probing whitelist);
 * anything else returns null and is never probed.
 */
export function runtimeKindOf(binary: string): RuntimeKind | null {
  let base = binary.split(/[\\/]/).pop()!.toLowerCase();
  base = base.replace(/\.(exe|com|cmd|bat)$/i, "");
  if (base === "node") return "node";
  if (/^python3(\.\d+)?$/.test(base) || base === "python") return "python";
  return null;
}

export function parseVersion(text: string): VersionTuple | null {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

export function compareVersions(a: VersionTuple, b: VersionTuple): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function formatVersion(kind: RuntimeKind, v: VersionTuple): string {
  return kind === "node" ? `v${v.join(".")}` : v.join(".");
}

// ---------------------------------------------------------------------
// Version probing — known runtimes only, `--version`, hard timeout.
// ---------------------------------------------------------------------

export const PROBE_TIMEOUT_MS = 2000;

export type ProbeOutcome =
  | { status: "ok"; version: VersionTuple; display: string }
  | { status: "timeout" }
  | { status: "error" };

export interface ProbeRunResult {
  output: string;
  timedOut: boolean;
  failed: boolean;
}

export type ProbeRunner = (
  binary: string,
  timeoutMs: number,
) => Promise<ProbeRunResult>;

const defaultProbeRunner: ProbeRunner = (binary, timeoutMs) =>
  new Promise((resolve) => {
    let output = "";
    let settled = false;
    let timedOut = false;
    const done = (failed: boolean) => {
      if (settled) return;
      settled = true;
      resolve({ output, timedOut, failed });
    };
    let child;
    try {
      child = spawn(binary, ["--version"], {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      resolve({ output: "", timedOut: false, failed: true });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, timeoutMs);
    child.stdout!.on("data", (chunk: Buffer) => {
      if (output.length < 4096) output += chunk.toString("utf8");
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      if (output.length < 4096) output += chunk.toString("utf8");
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

export async function probeRuntimeVersion(
  binary: string,
  kind: RuntimeKind,
  deps: { run?: ProbeRunner; timeoutMs?: number } = {},
): Promise<ProbeOutcome> {
  const run = deps.run ?? defaultProbeRunner;
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
  let result: ProbeRunResult;
  try {
    result = await run(binary, timeoutMs);
  } catch {
    return { status: "error" };
  }
  if (result.timedOut) return { status: "timeout" };
  if (result.failed) return { status: "error" };
  const version = parseVersion(result.output);
  if (!version) return { status: "error" };
  return { status: "ok", version, display: formatVersion(kind, version) };
}

// ---------------------------------------------------------------------
// Range satisfaction — the subset of semver (node engines) and
// PEP 440 (requires-python) that floors are actually written in.
// Unparseable ranges return null: a floor plugpass cannot read is a
// floor it does not enforce.
// ---------------------------------------------------------------------

interface PartialVersion {
  tuple: VersionTuple;
  /** How many components were actually written (1–3). */
  precision: number;
}

function parsePartial(text: string): PartialVersion | null {
  const m = /^(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?$/i.exec(text.trim());
  if (!m) return null;
  const part = (s: string | undefined): number | null =>
    s === undefined || /x|\*/i.test(s) ? null : Number(s);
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
function familyCeiling(p: PartialVersion): VersionTuple {
  if (p.precision <= 1) return [p.tuple[0] + 1, 0, 0];
  return [p.tuple[0], p.tuple[1] + 1, 0];
}

function nodeComparator(version: VersionTuple, token: string): boolean | null {
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(token);
  if (!m) return null;
  const op = m[1] ?? "";
  const raw = m[2]!.trim();
  if (raw === "*" || /^x$/i.test(raw)) return true;
  const p = parsePartial(raw);
  if (!p) return null;
  const cmp = compareVersions(version, p.tuple);
  switch (op) {
    case "":
    case "=":
      if (p.precision >= 3) return cmp === 0;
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
      if (cmp < 0) return false;
      let ceiling: VersionTuple;
      if (p.tuple[0] > 0) ceiling = [p.tuple[0] + 1, 0, 0];
      else if (p.precision >= 2 && p.tuple[1] > 0)
        ceiling = [0, p.tuple[1] + 1, 0];
      else if (p.precision >= 3) ceiling = [0, 0, p.tuple[2] + 1];
      else if (p.precision >= 2) ceiling = [0, 1, 0];
      else ceiling = [1, 0, 0];
      return compareVersions(version, ceiling) < 0;
    }
    case "~": {
      if (cmp < 0) return false;
      const ceiling: VersionTuple =
        p.precision >= 2
          ? [p.tuple[0], p.tuple[1] + 1, 0]
          : [p.tuple[0] + 1, 0, 0];
      return compareVersions(version, ceiling) < 0;
    }
    default:
      return null;
  }
}

function nodeSatisfies(version: VersionTuple, range: string): boolean | null {
  const trimmed = range.trim();
  if (trimmed === "" || trimmed === "*") return true;
  // Hyphen range: "1.2.3 - 2.3.4" means >= low, <= high.
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(trimmed);
  if (hyphen) {
    const lo = nodeComparator(version, `>=${hyphen[1]}`);
    const hi = nodeComparator(version, `<=${hyphen[2]}`);
    if (lo === null || hi === null) return null;
    return lo && hi;
  }
  for (const alternative of trimmed.split("||")) {
    const tokens = alternative.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    let all: boolean | null = true;
    for (const token of tokens) {
      const r = nodeComparator(version, token);
      if (r === null) return null;
      all = all && r;
    }
    if (all) return true;
  }
  return false;
}

function pythonComparator(
  version: VersionTuple,
  token: string,
): boolean | null {
  const m = /^(===|==|!=|>=|<=|>|<|~=)\s*(.+)$/.exec(token.trim());
  if (!m) return null;
  const op = m[1]!;
  const raw = m[2]!.trim();
  if (op === "===") return null; // arbitrary equality: not a floor we read
  const wildcard = /\.\*$/.test(raw);
  const p = parsePartial(raw.replace(/\.\*$/, ""));
  if (!p) return null;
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
      if (cmp < 0) return false;
      const ceiling: VersionTuple =
        p.precision >= 3
          ? [p.tuple[0], p.tuple[1] + 1, 0]
          : [p.tuple[0] + 1, 0, 0];
      return compareVersions(version, ceiling) < 0;
    }
    default:
      return null;
  }
}

function pythonSatisfies(
  version: VersionTuple,
  range: string,
): boolean | null {
  const trimmed = range.trim();
  if (trimmed === "") return true;
  for (const token of trimmed.split(",")) {
    if (token.trim() === "") continue;
    const r = pythonComparator(version, token);
    if (r === null) return null;
    if (!r) return false;
  }
  return true;
}

/**
 * Does `version` satisfy the declared floor `range`? Returns null
 * when the range is outside the supported subset — the floor then
 * simply does not apply, rather than failing on a guess.
 */
export function versionSatisfies(
  version: VersionTuple,
  range: string,
  kind: RuntimeKind,
): boolean | null {
  try {
    return kind === "node"
      ? nodeSatisfies(version, range)
      : pythonSatisfies(version, range);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------
// Declared floors — read from files on disk next to the entry point.
// ---------------------------------------------------------------------

export interface DeclaredFloor {
  kind: RuntimeKind;
  /** The range as written, e.g. ">=20" or ">=3.10". */
  range: string;
  /** "engines.node" or "requires-python". */
  field: string;
  /** Absolute path of the file the floor was read from. */
  source: string;
}

export interface FloorDeps {
  fileExists?: (p: string) => boolean;
  readFile?: (p: string) => string | null;
}

const defaultReadFile = (p: string): string | null => {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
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
export function readDeclaredFloor(
  entryPoint: string,
  kind: RuntimeKind,
  deps: FloorDeps = {},
): DeclaredFloor | null {
  const fileExists = deps.fileExists ?? ((p: string) => fs.existsSync(p));
  const readFile = deps.readFile ?? defaultReadFile;
  const fileName = kind === "node" ? "package.json" : "pyproject.toml";
  let dir = path.dirname(entryPoint);
  for (let depth = 0; depth < 3; depth++) {
    const candidate = path.join(dir, fileName);
    if (fileExists(candidate)) {
      const text = readFile(candidate);
      if (text === null) return null;
      if (kind === "node") {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return null;
        }
        const engines = (parsed as { engines?: unknown }).engines;
        const range =
          engines && typeof engines === "object"
            ? (engines as Record<string, unknown>).node
            : undefined;
        return typeof range === "string" && range.trim() !== ""
          ? { kind, range, field: "engines.node", source: candidate }
          : null;
      }
      const m =
        /requires-python\s*=\s*"([^"]+)"/.exec(text) ??
        /requires-python\s*=\s*'([^']+)'/.exec(text);
      return m
        ? { kind, range: m[1]!, field: "requires-python", source: candidate }
        : null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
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
export function localEntryPoint(
  target: ServerTarget,
  kind: RuntimeKind,
  cwd: string,
  fileExists: (p: string) => boolean = (p) => fs.existsSync(p),
): string | null {
  const first = target.args[0];
  if (!first || first.startsWith("-")) return null;
  const exts =
    kind === "node" ? [".js", ".mjs", ".cjs"] : [".py"];
  if (!exts.some((e) => first.toLowerCase().endsWith(e))) return null;
  const resolved = path.resolve(target.cwd ?? cwd, first);
  return fileExists(resolved) ? resolved : null;
}

// ---------------------------------------------------------------------
// The comparison itself.
// ---------------------------------------------------------------------

export interface RuntimeAnalysis {
  /** True only for the Tier 2 declared-floor violation. */
  fail: boolean;
  /** Complete sentences (trailing periods included) for L0's detail. */
  text: string;
}

export interface AnalyzeDeps extends FloorDeps {
  probe?: (
    binary: string,
    kind: RuntimeKind,
  ) => Promise<ProbeOutcome>;
  probeTimeoutMs?: number;
}

function describeSide(
  binary: string,
  probe: ProbeOutcome | null,
): string {
  if (!probe) return binary;
  if (probe.status === "ok") return `${binary} (${probe.display})`;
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
export async function analyzeRuntimeMismatch(
  input: {
    callerTarget?: string;
    guiTarget?: string;
    target: ServerTarget;
    cwd: string;
  },
  deps: AnalyzeDeps = {},
): Promise<RuntimeAnalysis | null> {
  const { callerTarget, guiTarget } = input;
  if (!callerTarget || !guiTarget) return null;
  const callerKind = runtimeKindOf(callerTarget);
  const guiKind = runtimeKindOf(guiTarget);
  if (callerKind === null && guiKind === null) return null;

  const probe =
    deps.probe ??
    ((binary: string, kind: RuntimeKind) =>
      probeRuntimeVersion(binary, kind, {
        timeoutMs: deps.probeTimeoutMs,
      }));

  const sameBinary = callerTarget === guiTarget;
  let callerProbe: ProbeOutcome | null = null;
  let guiProbe: ProbeOutcome | null = null;
  if (sameBinary) {
    const kind = guiKind ?? callerKind;
    if (kind) guiProbe = callerProbe = await probe(guiTarget, kind);
  } else {
    if (callerKind) callerProbe = await probe(callerTarget, callerKind);
    if (guiKind) guiProbe = await probe(guiTarget, guiKind);
  }

  const versionsDiffer =
    callerProbe?.status === "ok" &&
    guiProbe?.status === "ok" &&
    compareVersions(callerProbe.version, guiProbe.version) !== 0;
  const mismatch = !sameBinary || versionsDiffer;

  // Tier 2: the declared floor, judged against the runtime a GUI
  // host would use (which is the caller's too, when they agree).
  let floor: DeclaredFloor | null = null;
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

  if (!mismatch && !floorViolated) return null;

  const kindName = guiKind ?? callerKind ?? "the runtime";
  if (floorViolated && floor && guiProbe?.status === "ok") {
    let text =
      `RUNTIME_MISMATCH fail: a GUI host's minimal PATH resolves ${kindName} to ` +
      `${describeSide(guiTarget, guiProbe)}, which does not satisfy the floor this ` +
      `server declares for itself — ${floor.field} "${floor.range}" in ${floor.source} — ` +
      `so under a GUI host the server would start on a runtime it says it does not support.`;
    if (
      !sameBinary &&
      callerProbe?.status === "ok" &&
      versionSatisfies(callerProbe.version, floor.range, floor.kind) === true
    ) {
      text +=
        ` The caller's PATH resolves it to ${describeSide(callerTarget, callerProbe)}, ` +
        `which satisfies the floor — this is the resolution difference, not a broken server.`;
    }
    return { fail: true, text };
  }

  const text =
    `warning: RUNTIME_MISMATCH — the caller's PATH resolves ${input.target.command} to ` +
    `${describeSide(callerTarget, callerProbe)}, but a GUI host's minimal PATH resolves ` +
    `it to ${describeSide(guiTarget, guiProbe)}; the same config can start a different ` +
    `runtime depending on how the host was launched. Pin the absolute path in the ` +
    `config to make the resolution deterministic.`;
  return { fail: false, text };
}
