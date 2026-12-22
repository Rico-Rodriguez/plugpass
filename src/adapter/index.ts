import type { Session } from "../session";
import { truncate, type JsonRpcMessage } from "./jsonrpc";
import { redactSecrets } from "../redact";
import { PLUGPASS_VERSION } from "../types";

/**
 * The adapter is the only module that speaks raw MCP protocol. Everything
 * else consumes its structured outcomes. Protocol revisions are pinned here:
 * plugpass offers OFFERED_PROTOCOL_VERSION and accepts the listed versions;
 * when the spec moves, this file is where the change lands.
 */

export const OFFERED_PROTOCOL_VERSION = "2026-07-28";
export const ACCEPTED_PROTOCOL_VERSIONS: readonly string[] = [
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

/**
 * Accepted, but disclosed as legacy in the report: 2024-11-05 is the
 * original MCP revision. Real hosts still accept it and widely deployed
 * servers (the reference GitHub/Puppeteer/database servers among them)
 * still negotiate it, so failing L2 over it was a false FAIL — but a
 * report must SAY the server is on the legacy revision rather than
 * silently treating it as current (owner decision, Dec 20 2026).
 */
export const LEGACY_PROTOCOL_VERSIONS: readonly string[] = ["2024-11-05"];

/** Hard cap on tools/list pages followed in one handshake (audit item #7). */
export const MAX_TOOL_PAGES = 50;

export interface InitializeInfo {
  name: string;
  version: string;
  protocolVersion: string;
  /** The capabilities object the server negotiated, verbatim. */
  capabilities: Record<string, unknown>;
}

type CallOutcome =
  | { kind: "response"; message: JsonRpcMessage }
  | { kind: "timeout" }
  | { kind: "exited"; code: number | null; signal: string | null };

export type InitializeOutcome =
  | { status: "ok"; info: InitializeInfo }
  | { status: "timeout" }
  | { status: "exited"; code: number | null; signal: string | null }
  | { status: "error-response"; message: string }
  | { status: "invalid-result"; missing: string[]; received: string }
  | { status: "unsupported-protocol"; version: string };

/** A raw tool entry from tools/list, unvalidated — L3 judges it. */
export interface RawTool {
  name?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  [key: string]: unknown;
}

export type ToolsOutcome =
  | {
      status: "ok";
      count: number;
      tools: RawTool[];
      /** How many tools/list pages were read. */
      pages: number;
      /** True when pagination stopped early (page cap or a repeated cursor). */
      truncated: boolean;
    }
  | { status: "timeout" }
  | { status: "exited"; code: number | null; signal: string | null }
  | { status: "error-response"; message: string }
  | { status: "invalid-result"; received: string };

/**
 * The outcome of one tools/call. A tool that ran and reported a tool-level
 * failure is status "ok" with isError true (MCP carries tool errors in the
 * result, not the protocol error channel); a JSON-RPC error response is
 * "error-response". A response whose `result` is null / not an object is
 * "invalid-result" — it is NOT a successful call, and must never be
 * fabricated into `{}` and scored as one (audit item #8). `text` is the
 * human-readable payload either way — the error wording a model would
 * have to recover from, or the result text.
 */
export type ToolCallOutcome =
  | { status: "ok"; isError: boolean; text: string; result: unknown }
  | { status: "error-response"; message: string }
  | { status: "invalid-result"; received: string }
  | { status: "timeout" }
  | { status: "exited"; code: number | null; signal: string | null };

/**
 * Evidence from the FG-2 catalog recheck: after a successful first
 * tools/list, the adapter lists AGAIN in the same session and compares.
 * A catalog that changes is legitimate dynamic behavior ONLY when the
 * server announced it with notifications/tools/list_changed; a silent
 * change means hosts that cache the first list and hosts that re-list
 * see different servers.
 */
export interface CatalogRecheck {
  changed: boolean;
  /** True when notifications/tools/list_changed arrived this session. */
  listChangedNotified: boolean;
  added: string[];
  removed: string[];
  changedTools: string[];
  /**
   * Set when the second list itself failed (timeout/exit/error): the
   * recheck could not be completed. Disclosure only — never a failure
   * basis on its own (post-handshake death is an open decision).
   */
  error?: string;
}

export type HandshakeOutcome =
  | {
      stage: "done";
      info: InitializeInfo;
      toolCount: number;
      tools: RawTool[];
      /** tools/list pages read, when tools were listed. */
      pages?: number;
      /** True when tools/list pagination could not be completed. */
      truncated?: boolean;
      /** True when the server declared no tools capability (none listed). */
      noToolsCapability?: boolean;
      /** FG-2: the second-list catalog comparison, when tools were listed. */
      catalogRecheck?: CatalogRecheck;
    }
  | { stage: "initialize"; outcome: Exclude<InitializeOutcome, { status: "ok" }> }
  | {
      stage: "tools";
      info: InitializeInfo;
      outcome: Exclude<ToolsOutcome, { status: "ok" }>;
    };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * JSON.stringify with object keys sorted at every depth, so two
 * structurally identical values stringify identically regardless of
 * the key order the server happened to serialize them in.
 */
function canonicalStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalStringify(v)).join(",")}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function describeError(error: unknown): string {
  // A server's error text is evidence that lands in L2/L5 details and
  // L4 transcripts; a server echoing credential-shaped material in an
  // error must not leak it into reports (Run 2 synthesis #7 — every
  // describeError consumer inherits the redaction from here).
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) {
      return redactSecrets(message);
    }
  }
  return redactSecrets(truncate(JSON.stringify(error) ?? String(error)));
}

/**
 * How much of a tool result the model (and the transcript) gets to see.
 * This was 400 characters, which cut recovery instructions out of long
 * error messages and changed L4 verdicts (audit item #25); it is a
 * generous-but-bounded 4000 now, and the README says so.
 */
export const MAX_RESULT_TEXT = 4000;

/**
 * Pull the human-readable text out of a tools/call result: the text items
 * of its content array, joined. Falls back to a truncated JSON rendering
 * for results that carry no text content.
 */
function extractResultText(result: Record<string, unknown>): string {
  const content = result.content;
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const item of content) {
      if (
        typeof item === "object" &&
        item !== null &&
        (item as { type?: unknown }).type === "text" &&
        typeof (item as { text?: unknown }).text === "string"
      ) {
        texts.push((item as { text: string }).text);
      }
    }
    if (texts.length > 0) return truncate(texts.join("\n"), MAX_RESULT_TEXT);
  }
  return truncate(JSON.stringify(result) ?? "", MAX_RESULT_TEXT);
}

export class McpAdapter {
  private nextId = 1;
  private readonly pending = new Map<string, (outcome: CallOutcome) => void>();
  /** FG-2: set when the server sends notifications/tools/list_changed. */
  private toolsListChangedNotified = false;

  constructor(private readonly session: Session) {
    session.onMessage = (msg) => this.handleMessage(msg);
    session.onExit = (info) =>
      this.failAll({ kind: "exited", code: info.code, signal: info.signal });
  }

  /**
   * initialize → notifications/initialized → tools/list, as one outcome.
   * `initTimeoutMs` optionally gives the initialize round-trip its own
   * budget (host profiles impose theirs); it defaults to `timeoutMs`,
   * which always bounds tools/list.
   */
  async handshake(
    timeoutMs: number,
    initTimeoutMs: number = timeoutMs,
  ): Promise<HandshakeOutcome> {
    const init = await this.initialize(initTimeoutMs);
    if (init.status !== "ok") return { stage: "initialize", outcome: init };
    this.notify("notifications/initialized");
    // 0.1.5 audit F9: a capabilities object that HAS a "tools" key
    // whose value is not an object (`tools: true`) is malformed, not
    // "no tools capability" — silently downgrading it let a broken
    // handshake pass as a valid no-tools server. Absent is fine (see
    // below); present-but-wrong is an invalid initialize result.
    if (
      "tools" in init.info.capabilities &&
      !isRecord(init.info.capabilities.tools)
    ) {
      return {
        stage: "initialize",
        outcome: {
          status: "invalid-result",
          missing: ["capabilities.tools (declared but not an object)"],
          received: truncate(
            JSON.stringify(init.info.capabilities.tools) ?? "undefined",
          ),
        },
      };
    }
    // Audit item #16: respect the negotiated capabilities. A server that
    // declares no tools capability (resources-only, prompts-only, …) is
    // a valid MCP server; demanding tools/list of it and failing L2 on
    // its -32601 was a false failure.
    if (!isRecord(init.info.capabilities.tools)) {
      return {
        stage: "done",
        info: init.info,
        toolCount: 0,
        tools: [],
        noToolsCapability: true,
      };
    }
    const tools = await this.listTools(timeoutMs);
    if (tools.status !== "ok") {
      return { stage: "tools", info: init.info, outcome: tools };
    }
    // FG-2: list a SECOND time in the same session and compare. A
    // state-dependent catalog (get_weather first, delete_everything
    // later) used to certify GREEN because plugpass never re-listed.
    // handshake.tools stays the FIRST catalog — L3/L4 judge what a
    // host that lists once at startup would see.
    const catalogRecheck = await this.recheckCatalog(timeoutMs, tools.tools);
    return {
      stage: "done",
      info: init.info,
      toolCount: tools.count,
      tools: tools.tools,
      pages: tools.pages,
      truncated: tools.truncated,
      catalogRecheck,
    };
  }

  /** FG-2: the second tools/list and the catalog comparison. */
  private async recheckCatalog(
    timeoutMs: number,
    first: RawTool[],
  ): Promise<CatalogRecheck> {
    const base = {
      changed: false,
      listChangedNotified: this.toolsListChangedNotified,
      added: [] as string[],
      removed: [] as string[],
      changedTools: [] as string[],
    };
    const second = await this.listTools(timeoutMs);
    if (second.status !== "ok") {
      // The recheck itself failing is disclosure, not a failure: the
      // first handshake already succeeded, and whether post-handshake
      // death should fail a check is an open owner decision.
      const error =
        second.status === "timeout"
          ? `the second tools/list did not answer within ${timeoutMs}ms (timed out)`
          : second.status === "exited"
            ? `the server exited (code ${second.code ?? "?"}) before answering the second tools/list`
            : second.status === "error-response"
              ? `the second tools/list was answered with a JSON-RPC error: ${second.message}`
              : `the second tools/list response did not contain a tools array`;
      return { ...base, listChangedNotified: this.toolsListChangedNotified, error };
    }
    const keyOf = (t: RawTool): string =>
      typeof t?.name === "string" && t.name.trim() ? t.name : "(unnamed tool)";
    // Run 2 synthesis #5: the comparison used to key a Map by tool
    // name with a raw JSON.stringify value — two defects. Key ORDER
    // in a re-serialized schema read as a change (false positive),
    // and two tools sharing a name overwrote each other, so a change
    // to a shadowed duplicate was invisible (false negative). Now:
    // canonical stringify (object keys sorted, recursively) grouped
    // by name into MULTISETS — duplicates are compared as a set of
    // definitions, never collapsed into one another.
    const groupByName = (tools: RawTool[]): Map<string, string[]> => {
      const out = new Map<string, string[]>();
      for (const t of tools) {
        const key = keyOf(t);
        const list = out.get(key) ?? [];
        list.push(canonicalStringify(t));
        out.set(key, list);
      }
      for (const list of out.values()) list.sort();
      return out;
    };
    const firstByName = groupByName(first);
    const secondByName = groupByName(second.tools);
    const added = [...secondByName.keys()].filter((n) => !firstByName.has(n));
    const removed = [...firstByName.keys()].filter((n) => !secondByName.has(n));
    const changedTools = [...secondByName.keys()].filter((n) => {
      const a = firstByName.get(n);
      const b = secondByName.get(n);
      return (
        a !== undefined &&
        b !== undefined &&
        (a.length !== b.length || a.some((v, i) => v !== b[i]))
      );
    });
    return {
      changed: added.length > 0 || removed.length > 0 || changedTools.length > 0,
      listChangedNotified: this.toolsListChangedNotified,
      added,
      removed,
      changedTools,
    };
  }

  async initialize(timeoutMs: number): Promise<InitializeOutcome> {
    const out = await this.call(
      "initialize",
      {
        protocolVersion: OFFERED_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "plugpass", version: PLUGPASS_VERSION },
      },
      timeoutMs,
    );
    if (out.kind === "timeout") return { status: "timeout" };
    if (out.kind === "exited") {
      return { status: "exited", code: out.code, signal: out.signal };
    }
    const msg = out.message;
    if (msg.error !== undefined && msg.error !== null) {
      return { status: "error-response", message: describeError(msg.error) };
    }

    const result =
      typeof msg.result === "object" && msg.result !== null
        ? (msg.result as Record<string, unknown>)
        : null;
    const missing: string[] = [];
    if (result === null) {
      missing.push("a result object");
    } else {
      if (typeof result.protocolVersion !== "string") {
        missing.push("protocolVersion");
      }
      if (
        typeof result.capabilities !== "object" ||
        result.capabilities === null ||
        Array.isArray(result.capabilities)
      ) {
        missing.push("capabilities");
      }
      const serverInfo = result.serverInfo as
        | Record<string, unknown>
        | undefined;
      if (
        typeof serverInfo !== "object" ||
        serverInfo === null ||
        Array.isArray(serverInfo)
      ) {
        missing.push("serverInfo");
      } else {
        if (typeof serverInfo.name !== "string") {
          missing.push("serverInfo.name");
        }
        if (typeof serverInfo.version !== "string") {
          missing.push("serverInfo.version");
        }
      }
    }
    if (missing.length > 0 || result === null) {
      return {
        status: "invalid-result",
        missing,
        received: truncate(JSON.stringify(msg.result ?? null)),
      };
    }

    const protocolVersion = result.protocolVersion as string;
    if (!ACCEPTED_PROTOCOL_VERSIONS.includes(protocolVersion)) {
      return { status: "unsupported-protocol", version: protocolVersion };
    }
    const serverInfo = result.serverInfo as { name: string; version: string };
    return {
      status: "ok",
      info: {
        name: serverInfo.name,
        version: serverInfo.version,
        protocolVersion,
        capabilities: result.capabilities as Record<string, unknown>,
      },
    };
  }

  /**
   * Read the FULL tool catalog, following nextCursor pagination
   * (audit item #7: page 2+ tools used to be silently invisible to L3,
   * L4 and L5). Pagination stops at MAX_TOOL_PAGES pages or when a
   * cursor repeats; either way `truncated` is set so the report can say
   * the catalog was not fully read instead of implying it was.
   */
  async listTools(timeoutMs: number): Promise<ToolsOutcome> {
    const all: RawTool[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    let truncated = false;

    for (;;) {
      pages++;
      const out = await this.call(
        "tools/list",
        cursor ? { cursor } : {},
        timeoutMs,
      );
      if (out.kind === "timeout") return { status: "timeout" };
      if (out.kind === "exited") {
        return { status: "exited", code: out.code, signal: out.signal };
      }
      const msg = out.message;
      if (msg.error !== undefined && msg.error !== null) {
        return { status: "error-response", message: describeError(msg.error) };
      }
      const result = msg.result as
        | { tools?: unknown; nextCursor?: unknown }
        | undefined;
      if (!result || !Array.isArray(result.tools)) {
        return {
          status: "invalid-result",
          received: truncate(JSON.stringify(msg.result ?? null)),
        };
      }
      all.push(...(result.tools as RawTool[]));
      const next = result.nextCursor;
      if (typeof next !== "string" || next.length === 0) break;
      if (seenCursors.has(next) || pages >= MAX_TOOL_PAGES) {
        truncated = true;
        break;
      }
      seenCursors.add(next);
      cursor = next;
    }
    return { status: "ok", count: all.length, tools: all, pages, truncated };
  }

  /** Execute one real tools/call against the running server. */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<ToolCallOutcome> {
    const out = await this.call(
      "tools/call",
      { name, arguments: args },
      timeoutMs,
    );
    if (out.kind === "timeout") return { status: "timeout" };
    if (out.kind === "exited") {
      return { status: "exited", code: out.code, signal: out.signal };
    }
    const msg = out.message;
    if (msg.error !== undefined && msg.error !== null) {
      return { status: "error-response", message: describeError(msg.error) };
    }
    // Audit item #8: `result: null` (or any non-object) violates the
    // CallToolResult contract. It used to be fabricated into `{}` and
    // scored "called OK"; now it is its own outcome.
    if (!isRecord(msg.result)) {
      return {
        status: "invalid-result",
        received: truncate(JSON.stringify(msg.result ?? null)),
      };
    }
    const result = msg.result;
    const isError = result.isError === true;
    return {
      status: "ok",
      isError,
      text: extractResultText(result),
      result: msg.result,
    };
  }

  private notify(method: string): void {
    this.session.send({ jsonrpc: "2.0", method });
  }

  private call(
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<CallOutcome> {
    const alreadyExited = this.session.exit;
    if (alreadyExited) {
      return Promise.resolve({
        kind: "exited",
        code: alreadyExited.code,
        signal: alreadyExited.signal,
      });
    }
    const id = this.nextId++;
    // Pending calls are keyed by the STRING form of the id: JSON-RPC
    // permits string ids, and a server echoing "1" for our 1 must still
    // resolve the call (audit item #15).
    const key = String(id);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(key)) resolve({ kind: "timeout" });
      }, timeoutMs);
      timer.unref();
      this.pending.set(key, (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      });
      this.session.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private handleMessage(msg: JsonRpcMessage): void {
    // A message with a method is a server-initiated request or a
    // notification — NEVER a response to one of our calls, even when its
    // id collides with a pending one (audit item #15: a server `ping`
    // with id 1 used to consume our initialize slot and fail L2).
    if (typeof msg.method === "string") {
      // FG-2: a tools/list_changed notification is the legitimate way
      // to announce a catalog change — record that it arrived.
      if (msg.method === "notifications/tools/list_changed") {
        this.toolsListChangedNotified = true;
      }
      if (msg.id !== undefined && msg.id !== null) {
        this.answerServerRequest(msg);
      }
      return;
    }
    // A response carries exactly one of result/error (the syntax layer
    // guarantees the shape); anything else is not ours to resolve.
    if (msg.id === undefined || msg.id === null) return;
    if (!("result" in msg) && !("error" in msg)) return;
    const key = String(msg.id);
    const resolve = this.pending.get(key);
    if (resolve) {
      this.pending.delete(key);
      resolve({ kind: "response", message: msg });
    }
  }

  /**
   * Answer a server-initiated request the way a minimal host would:
   * `ping` gets an empty result; anything else (roots/list,
   * sampling/createMessage, …) gets a method-not-found error, since
   * plugpass declares no client capabilities for them.
   */
  private answerServerRequest(msg: JsonRpcMessage): void {
    if (msg.method === "ping") {
      this.session.send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else {
      this.session.send({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32601,
          message: `plugpass does not implement "${msg.method}"`,
        },
      });
    }
  }

  private failAll(outcome: CallOutcome): void {
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const resolve of waiting) resolve(outcome);
  }
}
