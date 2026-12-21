import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isJsonRpcMessage, type JsonRpcMessage } from "./adapter/jsonrpc";
import type { ExitInfo, ServerTarget } from "./types";

export interface CapturedLine {
  /** The raw line as it appeared on stdout (newline stripped). */
  raw: string;
  /** True when the line is a well-formed JSON-RPC message. */
  jsonRpc: boolean;
  /** The parsed message when jsonRpc is true, otherwise null. */
  parsed: JsonRpcMessage | null;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** How long a process must survive at spawn before we proceed to drive it. */
export const SETTLE_MS = 300;

/**
 * After a completed handshake, keep watching stdout this long before
 * teardown (audit item #12). Pollution is often lazy — a dependency's
 * deprecation warning on a timer, a reconnect banner — and a session
 * disposed the instant tools/list returns never sees it. The wait ends
 * early if the process exits.
 */
export const OBSERVE_MS = 1500;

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
const ENV_ALLOWLIST: readonly string[] = [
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

const ENV_ALLOWLIST_LOWER: ReadonlySet<string> = new Set(
  ENV_ALLOWLIST.map((k) => k.toLowerCase()),
);

export function buildChildEnv(target: ServerTarget): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    // Case-insensitive match: Windows names its variable "Path", not
    // "PATH" — a case-sensitive match spawned Windows children with no
    // PATH at all. The original key casing is preserved when copying.
    if (
      ENV_ALLOWLIST_LOWER.has(key.toLowerCase()) ||
      key.toLowerCase().startsWith("lc_")
    ) {
      env[key] = value;
    }
  }
  // Config-declared variables are the server's own contract: they win.
  for (const [key, value] of Object.entries(target.env ?? {})) {
    env[key] = value;
  }
  return env;
}

/** How a target command will actually be spawned. */
export interface SpawnPlan {
  command: string;
  args: string[];
  /** True only for the Windows cmd.exe fallback (see resolveSpawnPlan). */
  windowsVerbatimArguments?: boolean;
  /** Set when the plan rewrote the command (Windows shim resolution). */
  resolvedVia?: string;
}

export interface SpawnResolveDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  fileExists?: (p: string) => boolean;
}

/**
 * Quote one argument for a cmd.exe `/d /s /c "..."` command line.
 * Arguments with no cmd/C-runtime special characters pass through bare;
 * everything else is double-quoted with embedded quotes backslash-escaped
 * and trailing backslashes doubled (the MSVC argv rules cmd.exe follows).
 */
export function quoteCmdArg(arg: string): string {
  if (arg.length > 0 && !/[\s"&|<>^%(),;=]/.test(arg)) return arg;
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
const JS_SHIM_ENTRIES: Record<string, string> = {
  npx: "node_modules/npm/bin/npx-cli.js",
  npm: "node_modules/npm/bin/npm-cli.js",
  corepack: "node_modules/corepack/dist/corepack.js",
  pnpm: "node_modules/pnpm/bin/pnpm.cjs",
  yarn: "node_modules/yarn/bin/yarn.js",
};

function tryJsShim(
  shimPath: string,
  args: string[],
  fileExists: (p: string) => boolean,
): SpawnPlan | null {
  const base = path.win32
    .basename(shimPath)
    .replace(/\.(cmd|bat)$/i, "")
    .toLowerCase();
  const rel = JS_SHIM_ENTRIES[base];
  if (!rel) return null;
  const dir = path.win32.dirname(shimPath);
  const entry = path.win32.join(dir, ...rel.split("/"));
  if (!fileExists(entry)) return null;
  const siblingNode = path.win32.join(dir, "node.exe");
  return {
    command: fileExists(siblingNode) ? siblingNode : "node.exe",
    args: [entry, ...args],
    resolvedVia: `${base}.cmd -> node ${rel}`,
  };
}

function cmdFallback(
  shimPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): SpawnPlan {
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
export function resolveSpawnPlan(
  command: string,
  args: string[],
  deps: SpawnResolveDeps = {},
): SpawnPlan {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") return { command, args };
  const env = deps.env ?? process.env;
  const fileExists = deps.fileExists ?? ((p: string) => fs.existsSync(p));

  const pathext = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const hasPathSep = /[\\/]/.test(command) || /^[a-zA-Z]:/.test(command);
  const explicitExt = /\.[a-z0-9]+$/i.test(path.win32.basename(command));

  const candidatesFor = (base: string): string[] => {
    if (explicitExt) return [base];
    return pathext.map((ext) => base + ext);
  };

  const bases: string[] = [];
  if (hasPathSep) {
    bases.push(command);
  } else {
    const pathEnv =
      Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1] ??
      "";
    for (const dir of pathEnv.split(";")) {
      if (dir.trim()) bases.push(path.win32.join(dir, command));
    }
    // Also try the bare name last, so a relative shim still resolves.
    bases.push(command);
  }

  for (const base of bases) {
    for (const candidate of candidatesFor(base)) {
      if (!fileExists(candidate)) continue;
      const ext = path.win32.extname(candidate).toLowerCase();
      if (ext === ".exe" || ext === ".com") {
        return { command: candidate, args };
      }
      if (ext === ".cmd" || ext === ".bat") {
        return (
          tryJsShim(candidate, args, fileExists) ??
          cmdFallback(candidate, args, env)
        );
      }
      // An extensionless or other file found on PATH: let spawn try it.
      return { command: candidate, args };
    }
  }
  return { command, args };
}

/**
 * A spawned MCP server process and its byte plumbing.
 *
 * The session knows nothing about MCP semantics: it spawns the process the
 * way a host would, splits stdout into lines, records every line (flagging
 * which ones are valid JSON-RPC, per the adapter's syntax module), captures
 * stderr, and tracks exit/spawn state. Meaning is the adapter's job.
 */
export class Session {
  readonly lines: CapturedLine[] = [];
  /** Lines not retained because MAX_LINES was reached. */
  droppedLineCount = 0;
  /** Dropped lines that were NOT valid JSON-RPC (subset of droppedLineCount). */
  droppedBadLineCount = 0;
  /** The first dropped non-protocol line, retained as L1 evidence. */
  firstDroppedBadLine: string | null = null;
  /** True when stderr capture hit its cap and was truncated. */
  stderrTruncated = false;
  /** Set when writing to the child's stdin failed asynchronously (EPIPE). */
  stdinError: Error | null = null;
  /** Set by the adapter to receive each valid JSON-RPC message. */
  onMessage: ((msg: JsonRpcMessage) => void) | null = null;
  /** Set by the adapter to fail in-flight calls when the process dies. */
  onExit: ((info: ExitInfo) => void) | null = null;

  private readonly child: ChildProcess;
  private stderrBuf = "";
  private stdoutBuf = "";
  private exitInfo: ExitInfo | null = null;
  private spawnErr: Error | null = null;
  private disposed = false;
  private tearingDown = false;
  private readonly closePromise: Promise<void>;
  private resolveClose: () => void = () => {};

  private constructor(child: ChildProcess) {
    this.child = child;
    this.closePromise = new Promise((resolve) => {
      this.resolveClose = resolve;
    });

    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => this.handleStdout(chunk));
    child.stdout!.on("end", () => this.flushStdoutRemainder());
    child.stdout!.on("error", () => {
      // A broken stdout pipe must not crash the checker; the exit event
      // carries the outcome that matters.
    });
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      const room = MAX_STDERR_CHARS - this.stderrBuf.length;
      if (room <= 0) {
        this.stderrTruncated = true;
        return;
      }
      if (chunk.length > room) this.stderrTruncated = true;
      this.stderrBuf += chunk.slice(0, room);
    });
    child.stderr!.on("error", () => {
      // As with stdout: never let a stream error kill the checker.
    });
    // Audit item #5: an unhandled 'error' event on child.stdin (EPIPE —
    // the server closed fd 0 while staying alive) crashed plugpass with
    // a raw stack, no report, and exit 1. Record it instead: pending
    // calls then fail by timeout/exit, which the layers report properly.
    child.stdin!.on("error", (err) => {
      this.stdinError = err;
    });
    child.on("error", (err) => {
      this.spawnErr = err;
      this.markExited({ code: null, signal: null });
    });
    child.on("exit", (code, signal) => {
      this.markExited({ code, signal: signal as string | null });
    });
    child.on("close", () => this.resolveClose());
  }

  static start(target: ServerTarget): Session {
    const childEnv = buildChildEnv(target);
    const plan = resolveSpawnPlan(target.command, target.args, {
      env: childEnv,
    });
    const child = spawn(plan.command, plan.args, {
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
    return new Session(child);
  }

  get spawnError(): Error | null {
    return this.spawnErr;
  }

  get exit(): ExitInfo | null {
    return this.exitInfo;
  }

  stderrText(): string {
    return this.stderrBuf;
  }

  firstStderrLine(): string | undefined {
    const trimmed = this.stderrBuf.trim();
    return trimmed.length > 0 ? trimmed.split("\n")[0] : undefined;
  }

  /**
   * Wait up to `ms` to learn whether the process survives its first moments.
   * Resolves "alive" only if the process is still running at the deadline.
   */
  async waitForSettle(ms: number): Promise<"alive" | "exited" | "spawn-error"> {
    const deadline = Date.now() + ms;
    for (;;) {
      if (this.spawnErr) return "spawn-error";
      if (this.exitInfo) return "exited";
      const remaining = deadline - Date.now();
      if (remaining <= 0) return "alive";
      await sleep(Math.min(20, remaining));
    }
  }

  /** Wait until the process and its stdio streams have fully closed. */
  async waitForClose(timeoutMs: number): Promise<void> {
    await Promise.race([this.closePromise, sleep(timeoutMs)]);
  }

  /** Serialize one message onto the server's stdin. Never throws. */
  send(message: unknown): void {
    if (this.stdinError) return; // the pipe is dead; calls fail by timeout/exit
    try {
      this.child.stdin!.write(JSON.stringify(message) + "\n");
    } catch {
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
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (!this.exitInfo) {
      this.flushStdoutRemainder();
      this.tearingDown = true;
      try {
        this.child.stdin!.end();
      } catch {
        /* already gone */
      }
      this.signalTree("SIGTERM");
      await this.waitForClose(250);
      if (!this.exitInfo) {
        this.signalTree("SIGKILL");
        await this.waitForClose(250);
      }
    } else {
      // Let stderr/stdout finish flushing so reports can quote them.
      await this.waitForClose(300);
      this.flushStdoutRemainder();
    }
  }

  /** Signal the child's whole process group (POSIX), falling back to the child. */
  private signalTree(signal: NodeJS.Signals): void {
    if (process.platform !== "win32" && this.child.pid) {
      try {
        process.kill(-this.child.pid, signal);
        return;
      } catch {
        // Group already gone (or not a group leader): try the child.
      }
    }
    try {
      this.child.kill(signal);
    } catch {
      /* already gone */
    }
  }

  private markExited(info: ExitInfo): void {
    if (this.exitInfo) return;
    this.exitInfo = info;
    if (this.onExit) {
      try {
        this.onExit(info);
      } catch {
        // Listener errors must not break the session.
      }
    }
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    let idx: number;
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

  private flushStdoutRemainder(): void {
    if (this.stdoutBuf.length === 0) return;
    const raw = this.stdoutBuf.replace(/\r$/, "");
    this.stdoutBuf = "";
    // A lone trailing CR (or nothing at all) is not a line; a genuine
    // final partial line is.
    if (raw.length === 0) return;
    this.recordLine(raw);
  }

  private recordLine(raw: string): void {
    if (this.tearingDown) return; // shutdown output is not evidence
    let parsed: JsonRpcMessage | null = null;
    let messages: JsonRpcMessage[] = [];
    let valid = false;
    try {
      const value: unknown = JSON.parse(raw);
      if (Array.isArray(value)) {
        // A JSON-RPC batch (valid under 2025-03-26): the line is protocol
        // iff every element is, and each element is delivered on its own.
        if (
          value.length > 0 &&
          value.every((el) => isJsonRpcMessage(el))
        ) {
          valid = true;
          messages = value as JsonRpcMessage[];
          parsed = messages[0] ?? null;
        }
      } else if (isJsonRpcMessage(value)) {
        valid = true;
        parsed = value;
        messages = [value];
      }
    } catch {
      valid = false;
    }
    // Audit item #6: blank lines used to be silently dropped before this
    // point. A blank line on stdout is non-protocol output; record it as
    // such (raw === "") and let L1 / the profiles judge it.
    if (this.lines.length < MAX_LINES) {
      this.lines.push({ raw, jsonRpc: valid, parsed });
    } else {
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
        } catch {
          // Listener errors must not break the session.
        }
      }
    }
  }
}
