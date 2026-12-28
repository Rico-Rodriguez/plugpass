import * as readline from "node:readline";
import { runCheck } from "./check";
import { renderServerReport, renderSummary } from "./report/render";
import { PLUGPASS_VERSION, ToolError, type LayerId } from "./types";

/**
 * Serve mode: plugpass as an MCP server (stdio transport).
 *
 * The checker is the product; this module wraps it in the protocol it
 * judges. A host (or a directory's introspection, e.g. Glama) spawns
 * `plugpass serve`, speaks JSON-RPC 2.0 over stdin/stdout, and gets one
 * tool, `check_server`, which runs the exact engine the CLI runs and
 * returns the report as tool content.
 *
 * Stdout hygiene is the whole game here: stdout carries JSON-RPC
 * frames and nothing else. Every diagnostic goes to stderr. This is
 * the rule plugpass's own L1 layer enforces on other servers, so this
 * module is held to it by the serve test suite, which parses every
 * line the process emits.
 *
 * Hand-rolled on purpose: plugpass has zero runtime dependencies and
 * the protocol surface a server must answer is small (initialize,
 * ping, tools/list, tools/call, resources/list, prompts/list). The
 * wire shapes follow the same revisions the adapter accepts as a
 * client.
 */

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_TIMEOUT_MS = 10_000;

const LAYER_IDS: readonly LayerId[] = [
  "L0",
  "L1",
  "L2",
  "L3",
  "L4",
  "L5",
  "L6",
];

const CHECK_SERVER_TOOL = {
  name: "check_server",
  title: "Check an MCP server",
  description:
    "Run the Plugpass check against a stdio MCP server and return the report: " +
    "a GREEN / NOT GREEN verdict plus one result per layer (L0 launch, L1 stream " +
    "hygiene, L2 handshake, L3 tool schemas; L4 eval, L5 host profiles and L6 auth " +
    "report SKIP in this mode because they need a model provider, profile set or " +
    "URL target). Use it to find out which layer of a server is broken before a " +
    "host loads it. The server under test is spawned the way a host would spawn " +
    "it, with a scrubbed environment, and is shut down when the check finishes.",
  inputSchema: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description:
          "The server command line to check, e.g. \"npx @playwright/mcp\" or " +
          "\"node server.js\". It is split into a command and arguments the way " +
          "a shell would split it (quotes are honored). When `args` is also " +
          "given, those arguments are appended after the ones parsed from " +
          "this string.",
      },
      args: {
        type: "array",
        items: { type: "string" },
        description:
          "Extra arguments appended to the ones parsed from `command`. " +
          "Optional; most callers can put everything in `command`.",
      },
      only: {
        type: "array",
        items: { type: "string", enum: [...LAYER_IDS] },
        description:
          "Report and judge only these layers (subset of L0, L1, L2, L3, L4, " +
          "L5, L6). Optional; by default L0 to L3 are judged and L4 to L6 " +
          "report SKIP.",
      },
      timeoutMs: {
        type: "number",
        description:
          "Per-step timeout in milliseconds for the check (handshake, " +
          "tools/list). Default 10000.",
      },
    },
    required: ["command"],
  },
  outputSchema: {
    type: "object",
    properties: {
      green: {
        type: "boolean",
        description: "True when every judged layer passed (verdict GREEN).",
      },
      verdict: { type: "string", enum: ["GREEN", "NOT GREEN"] },
      summary: {
        type: "string",
        description: "The one-line plugpass summary of the run.",
      },
      layers: {
        type: "array",
        items: {
          type: "object",
          properties: {
            layer: { type: "string" },
            label: { type: "string" },
            status: { type: "string", enum: ["PASS", "FAIL", "SKIP"] },
            detail: { type: "string" },
          },
          required: ["layer", "label", "status", "detail"],
        },
      },
    },
    required: ["green", "verdict", "summary", "layers"],
  },
} as const;

interface JsonRpcRequest {
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

function log(message: string): void {
  console.error(`plugpass serve: ${message}`);
}

function send(message: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}

function reply(id: string | number, result: unknown): void {
  send({ id, result });
}

function replyError(
  id: string | number,
  code: number,
  message: string,
): void {
  send({ id, error: { code, message } });
}

/**
 * Split a command line the way a shell would: whitespace separates,
 * single and double quotes group, a backslash escapes the next
 * character (POSIX only; on Windows a backslash is a path character
 * and stays literal unless it precedes a quote). Throws ToolError on
 * an unterminated quote.
 */
export function splitCommandLine(line: string): string[] {
  const parts: string[] = [];
  let current = "";
  let hasCurrent = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (
        ch === "\\" &&
        quote === '"' &&
        process.platform !== "win32" &&
        i + 1 < line.length
      ) {
        current += line[++i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasCurrent = true;
      continue;
    }
    if (
      ch === "\\" &&
      process.platform !== "win32" &&
      i + 1 < line.length
    ) {
      current += line[++i];
      hasCurrent = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (hasCurrent) {
        parts.push(current);
        current = "";
        hasCurrent = false;
      }
      continue;
    }
    current += ch;
    hasCurrent = true;
  }
  if (quote !== null) {
    throw new ToolError(
      `unterminated ${quote === "'" ? "single" : "double"} quote in command: ${JSON.stringify(line)}`,
    );
  }
  if (hasCurrent) parts.push(current);
  return parts;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolErrorResult(text: string): Record<string, unknown> {
  return { content: [{ type: "text", text }], isError: true };
}

async function callCheckServer(
  args: unknown,
): Promise<Record<string, unknown>> {
  if (!isRecord(args)) {
    return toolErrorResult(
      "check_server needs an arguments object with a `command` string, " +
        'e.g. { "command": "npx @playwright/mcp" }.',
    );
  }
  const command = args.command;
  if (typeof command !== "string" || command.trim().length === 0) {
    return toolErrorResult(
      "check_server: `command` is required and must be a non-empty string " +
        'naming the server command line to check, e.g. "npx @playwright/mcp".',
    );
  }
  let extraArgs: string[] = [];
  if (args.args !== undefined) {
    if (
      !Array.isArray(args.args) ||
      !args.args.every((a) => typeof a === "string")
    ) {
      return toolErrorResult(
        "check_server: `args` must be an array of strings when given.",
      );
    }
    extraArgs = args.args as string[];
  }
  let only: Set<LayerId> | undefined;
  if (args.only !== undefined) {
    if (!Array.isArray(args.only)) {
      return toolErrorResult(
        `check_server: \`only\` must be an array of layer ids (${LAYER_IDS.join(", ")}).`,
      );
    }
    only = new Set<LayerId>();
    for (const entry of args.only) {
      const t = typeof entry === "string" ? entry.trim().toUpperCase() : "";
      if ((LAYER_IDS as readonly string[]).includes(t)) {
        only.add(t as LayerId);
      } else {
        return toolErrorResult(
          `check_server: unknown layer in \`only\`: ${JSON.stringify(entry)} (knows ${LAYER_IDS.join(", ")}).`,
        );
      }
    }
    if (only.size === 0) {
      return toolErrorResult(
        "check_server: `only` needs at least one layer id when given.",
      );
    }
  }
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (args.timeoutMs !== undefined) {
    const n = args.timeoutMs;
    if (
      typeof n !== "number" ||
      !Number.isFinite(n) ||
      n <= 0 ||
      n > 2_147_483_647
    ) {
      return toolErrorResult(
        `check_server: \`timeoutMs\` needs a positive number of milliseconds (max 2147483647), got ${JSON.stringify(n)}.`,
      );
    }
    timeoutMs = Math.floor(n);
  }

  let parts: string[];
  try {
    parts = splitCommandLine(command);
  } catch (err) {
    if (err instanceof ToolError) return toolErrorResult(err.message);
    throw err;
  }
  if (parts.length === 0) {
    return toolErrorResult(
      "check_server: `command` did not contain a command to run.",
    );
  }

  try {
    const report = await runCheck(
      { command: parts[0], args: [...parts.slice(1), ...extraArgs] },
      { timeoutMs, only },
    );
    const text = `${renderServerReport(report)}\n${renderSummary(report)}`;
    const structured = {
      green: report.green,
      verdict: report.green ? "GREEN" : "NOT GREEN",
      summary: renderSummary(report),
      layers: report.layers.map((l) => ({
        layer: l.layer,
        label: l.label,
        status: l.skipped ? "SKIP" : l.ok ? "PASS" : "FAIL",
        detail: l.detail,
      })),
    };
    return {
      content: [{ type: "text", text }],
      structuredContent: structured,
      isError: false,
    };
  } catch (err) {
    if (err instanceof ToolError) {
      // The check itself could not run (command not found, an empty
      // layer selection): that is a tool error, reported as one, with
      // the reason named. A NOT GREEN verdict is NOT an error: the
      // tool worked and the server failed.
      return toolErrorResult(`plugpass: ${err.message}`);
    }
    throw err;
  }
}

async function dispatch(
  msg: JsonRpcRequest,
): Promise<void> {
  const method = typeof msg.method === "string" ? msg.method : "";
  const id = msg.id;
  const isNotification = id === undefined || id === null;

  // Notifications never get a response. Only initialized and
  // cancelled are expected; the rest are ignored by design.
  if (isNotification) {
    return;
  }

  switch (method) {
    case "initialize": {
      const params = isRecord(msg.params) ? msg.params : {};
      const requested =
        typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      reply(id, {
        protocolVersion: requested,
        capabilities: {
          tools: { listChanged: false },
          resources: {},
          prompts: {},
        },
        serverInfo: { name: "plugpass", version: PLUGPASS_VERSION },
        instructions:
          "Plugpass checks MCP servers layer by layer. Call the " +
          "check_server tool with the command line of the server to " +
          "check; it returns a GREEN / NOT GREEN verdict with one " +
          "result per layer.",
      });
      return;
    }
    case "ping": {
      reply(id, {});
      return;
    }
    case "tools/list": {
      reply(id, { tools: [CHECK_SERVER_TOOL] });
      return;
    }
    case "tools/call": {
      const params = isRecord(msg.params) ? msg.params : {};
      if (params.name !== CHECK_SERVER_TOOL.name) {
        reply(
          id,
          toolErrorResult(
            `unknown tool: ${JSON.stringify(params.name)} (this server exposes only ${CHECK_SERVER_TOOL.name})`,
          ),
        );
        return;
      }
      reply(id, await callCheckServer(params.arguments));
      return;
    }
    case "resources/list": {
      reply(id, { resources: [] });
      return;
    }
    case "prompts/list": {
      reply(id, { prompts: [] });
      return;
    }
    default: {
      replyError(id, -32601, `method not found: ${method || "(no method)"}`);
      return;
    }
  }
}

/**
 * Run the server until stdin closes, then resolve with the exit code.
 * Requests are dispatched as they arrive; a tools/call runs its check
 * without blocking the read loop, so a ping sent mid-check is still
 * answered.
 */
export function runServe(): Promise<number> {
  return new Promise((resolve) => {
    log(`plugpass ${PLUGPASS_VERSION} listening on stdio`);
    // In-flight dispatches (a tools/call runs a whole check). When
    // stdin closes, the process must not exit out from under a check
    // that is still running: a host that pipelines its requests and
    // then closes the stream still deserves its answers.
    const pending = new Set<Promise<void>>();
    const rl = readline.createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      if (line.trim().length === 0) return;
      let msg: JsonRpcRequest;
      try {
        msg = JSON.parse(line) as JsonRpcRequest;
      } catch {
        // Not a frame we can answer: there is no id to answer to, and
        // inventing one would put a guess on the protocol stream.
        // Log it where logs belong and move on.
        log(`ignoring a line that is not valid JSON (${line.length} chars)`);
        return;
      }
      if (!isRecord(msg)) {
        log("ignoring a JSON value that is not a request object");
        return;
      }
      const done = dispatch(msg).catch((err: unknown) => {
        log(
          `error while handling ${JSON.stringify(msg.method)}: ${
            err instanceof Error ? (err.stack ?? err.message) : String(err)
          }`,
        );
        const id = msg.id;
        if (typeof id === "string" || typeof id === "number") {
          replyError(id, -32603, "internal error");
        }
      });
      pending.add(done);
      void done.finally(() => pending.delete(done));
    });
    rl.on("close", () => {
      void Promise.allSettled([...pending]).then(() => resolve(0));
    });
  });
}
