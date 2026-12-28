#!/usr/bin/env node
import { homedir } from "node:os";
import * as path from "node:path";
import { runCheck, runUrlCheck, type CheckOptions } from "./check";
import { loadHostConfig } from "./config";
import {
  createProvider,
  isProviderId,
  PROVIDER_IDS,
  type ProviderId,
} from "./models";
import { ALL_PROFILES, getProfile, PROFILE_NAMES } from "./profiles";
import {
  renderJsonConfig,
  renderJsonSingle,
  type JsonConfigEntry,
} from "./report/json";
import { renderServerReport, renderSummary } from "./report/render";
import { runServe } from "./serve";
import {
  PLUGPASS_VERSION,
  ToolError,
  type HostProfile,
  type LayerId,
  type ServerTarget,
} from "./types";

const DEFAULT_TIMEOUT_MS = 10_000;

const USAGE = `plugpass ${PLUGPASS_VERSION} — which layer broke? (M4: layers L0–L6)

Usage:
  plugpass check -- <command> [args...]        check a stdio MCP server
  plugpass check <url>                         check a remote MCP server
                                               (L0 reachability + L6 auth chain;
                                               L1–L5 apply to stdio servers)
  plugpass check --config <host-config.json>   check every server in a host config
  plugpass serve                               run plugpass as an MCP server on stdio,
                                               exposing the check itself as the
                                               check_server tool

Options:
  --config <path>    Claude Desktop / Cursor style config ({ "mcpServers": { ... } })
  --timeout <ms>     per-step timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS})
  --only <layers>    comma-separated subset of L0,L1,L2,L3,L4,L5,L6 to report and judge
  --json             print a machine-readable JSON report instead of the terminal report
  --eval             run the L4 real-model eval (a model actually tries the tools)
  --provider <id>    eval provider: anthropic | openai | ollama (implies --eval;
                     default ollama). Keys come from ANTHROPIC_API_KEY /
                     OPENAI_API_KEY; ollama needs no key (127.0.0.1:11434)
  --eval-base-url <url>
                     point the openai provider at any OpenAI-compatible
                     endpoint instead of api.openai.com — Groq, OpenRouter,
                     Mistral, DeepSeek, xAI, Gemini's OpenAI endpoint, or a
                     local LM Studio / llama.cpp / vLLM server. Implies
                     --provider openai; the key still comes from
                     OPENAI_API_KEY. Env fallback: OPENAI_BASE_URL
  --model <name>     eval model (defaults: anthropic claude-sonnet-4-5,
                     openai gpt-4o-mini, ollama llama3.1)
  --max-tools <n>    evaluate at most n tools in L4 and cap total L4 tool
                     executions at n (default: all)
  --profiles <list>  run L5 host behavior profiles: comma-separated profile
                     names (${PROFILE_NAMES.join(", ")}) or "all". Each profile
                     replays the session under its own rules (src/profiles/*.json)
  --help             show this text
  --version          show the version

Exit codes:
  0  GREEN — every checked layer passed
  1  a layer failed
  2  the check itself could not run (bad args, missing/invalid config, command not found)

Plugpass flags must come before the server command; everything after "--"
(or after the first non-flag token) is passed to the server verbatim.`;

interface ParsedArgs {
  configPath?: string;
  timeoutMs: number;
  only?: Set<LayerId>;
  json: boolean;
  target?: ServerTarget;
  /** Set when the target is a remote URL (L0 + L6 only). */
  url?: string;
  evalOpts?: CheckOptions["eval"];
  profiles?: HostProfile[];
  /**
   * Set when the eval's OpenAI-compatible endpoint came from
   * --eval-base-url / OPENAI_BASE_URL: the note main() prints so the
   * destination the catalog and API key are sent to is never ambient
   * (0.1.5 audit H19).
   */
  evalEndpointNote?: string;
}

function parseTimeout(value: string | undefined): number {
  const n = Number(value);
  // Audit item #29: timers overflow above 2^31-1 ms — Node silently
  // clamps such a timeout to ~1ms, which would fail every handshake
  // instantly while claiming the user's budget. Reject it up front.
  if (
    value === undefined ||
    !Number.isFinite(n) ||
    n <= 0 ||
    n > 2_147_483_647
  ) {
    throw new ToolError(
      `--timeout needs a positive number of milliseconds (max 2147483647), got ${JSON.stringify(value)}`,
    );
  }
  return Math.floor(n);
}

/** Expand a leading ~ in a path (audit item #29: --config ~/x.json). */
function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(homedir(), p.slice(2));
  }
  return p;
}

const LAYER_IDS: readonly LayerId[] = [
  "L0",
  "L1",
  "L2",
  "L3",
  "L4",
  "L5",
  "L6",
];

function parseOnly(value: string): Set<LayerId> {
  const set = new Set<LayerId>();
  for (const part of value.split(",")) {
    const t = part.trim().toUpperCase();
    if ((LAYER_IDS as readonly string[]).includes(t)) {
      set.add(t as LayerId);
    } else {
      throw new ToolError(
        `unknown layer in --only: ${JSON.stringify(part)} (knows ${LAYER_IDS.join(", ")})`,
      );
    }
  }
  if (set.size === 0) throw new ToolError("--only needs at least one layer");
  return set;
}

/** Resolve a --profiles value ("all" or a comma list) to profile data. */
function parseProfiles(value: string): HostProfile[] {
  const parts = value
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length > 0);
  if (parts.length === 0) {
    throw new ToolError(
      `--profiles needs profile names (${PROFILE_NAMES.join(", ")}) or "all"`,
    );
  }
  if (parts.includes("all")) {
    if (parts.length > 1) {
      throw new ToolError(`--profiles "all" cannot be combined with other names`);
    }
    return [...ALL_PROFILES];
  }
  const out: HostProfile[] = [];
  for (const name of parts) {
    const profile = getProfile(name);
    if (!profile) {
      throw new ToolError(
        `unknown profile: ${JSON.stringify(name)} (knows ${PROFILE_NAMES.join(", ")}, or "all")`,
      );
    }
    if (!out.some((p) => p.name === profile.name)) out.push(profile);
  }
  return out;
}

function parseBaseUrl(value: string | undefined): string {
  if (!value) throw new ToolError("--eval-base-url needs a URL");
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ToolError(
      `--eval-base-url is not a valid URL: ${JSON.stringify(value)}`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ToolError(
      `--eval-base-url must be an http(s) URL, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

function parseMaxTools(value: string | undefined): number {
  const n = Number(value);
  if (value === undefined || !Number.isInteger(n) || n < 0) {
    throw new ToolError(
      `--max-tools needs a non-negative integer, got ${JSON.stringify(value)}`,
    );
  }
  return n;
}

function parseCheckArgs(args: string[]): ParsedArgs {
  let configPath: string | undefined;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let only: Set<LayerId> | undefined;
  let json = false;
  let evalFlag = false;
  let providerId: ProviderId | undefined;
  let evalBaseUrl: string | undefined;
  let model: string | undefined;
  let maxTools: number | undefined;
  let profiles: HostProfile[] | undefined;
  const commandParts: string[] = [];
  let afterDashDash = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (afterDashDash) {
      commandParts.push(a);
      continue;
    }
    if (a === "--" && commandParts.length === 0 && !afterDashDash) {
      // Only the FIRST "--" is the separator. A "--" that appears after
      // the server command has started is the server's own argument and
      // must be passed through verbatim (audit item #29).
      afterDashDash = true;
      continue;
    }
    if (commandParts.length > 0) {
      commandParts.push(a);
      continue;
    }
    if (a === "--config") {
      const v = args[++i];
      if (!v) throw new ToolError("--config needs a path");
      configPath = expandHome(v);
      continue;
    }
    if (a.startsWith("--config=")) {
      configPath = expandHome(a.slice("--config=".length));
      continue;
    }
    if (a === "--timeout") {
      timeoutMs = parseTimeout(args[++i]);
      continue;
    }
    if (a.startsWith("--timeout=")) {
      timeoutMs = parseTimeout(a.slice("--timeout=".length));
      continue;
    }
    if (a === "--only") {
      const v = args[++i];
      if (!v) throw new ToolError("--only needs a layer list, e.g. --only L1");
      only = parseOnly(v);
      continue;
    }
    if (a.startsWith("--only=")) {
      only = parseOnly(a.slice("--only=".length));
      continue;
    }
    if (a === "--json") {
      json = true;
      continue;
    }
    if (a === "--eval") {
      evalFlag = true;
      continue;
    }
    if (a === "--provider" || a.startsWith("--provider=")) {
      const v = a === "--provider" ? args[++i] : a.slice("--provider=".length);
      if (!v) throw new ToolError("--provider needs a provider id");
      if (!isProviderId(v)) {
        throw new ToolError(
          `unknown provider: ${JSON.stringify(v)} (knows ${PROVIDER_IDS.join(", ")})`,
        );
      }
      providerId = v;
      continue;
    }
    if (a === "--eval-base-url" || a.startsWith("--eval-base-url=")) {
      const v =
        a === "--eval-base-url"
          ? args[++i]
          : a.slice("--eval-base-url=".length);
      evalBaseUrl = parseBaseUrl(v);
      continue;
    }
    if (a === "--model" || a.startsWith("--model=")) {
      const v = a === "--model" ? args[++i] : a.slice("--model=".length);
      if (!v) throw new ToolError("--model needs a model name");
      model = v;
      continue;
    }
    if (a === "--max-tools" || a.startsWith("--max-tools=")) {
      const v =
        a === "--max-tools" ? args[++i] : a.slice("--max-tools=".length);
      maxTools = parseMaxTools(v);
      continue;
    }
    if (a === "--profiles" || a.startsWith("--profiles=")) {
      const v =
        a === "--profiles" ? args[++i] : a.slice("--profiles=".length);
      if (!v) {
        throw new ToolError(
          `--profiles needs profile names (${PROFILE_NAMES.join(", ")}) or "all"`,
        );
      }
      profiles = parseProfiles(v);
      continue;
    }
    if (a.startsWith("--")) throw new ToolError(`unknown flag: ${a}`);
    commandParts.push(a);
  }

  if (configPath && commandParts.length > 0) {
    throw new ToolError("pass either --config or a server command, not both");
  }
  if (!configPath && commandParts.length === 0) {
    throw new ToolError(
      "nothing to check: pass --config <path> or a command after --",
    );
  }

  // A URL target is a lone http(s):// token: L0 + L6 apply to it.
  const url =
    commandParts.length > 0 && /^https?:\/\//i.test(commandParts[0])
      ? commandParts[0]
      : undefined;
  if (url !== undefined && commandParts.length > 1) {
    throw new ToolError(
      "a URL target takes no extra arguments — pass just the URL",
    );
  }

  // L4 wiring: --provider implies --eval; --model/--max-tools are eval-only.
  // --eval-base-url also implies eval and selects the openai provider
  // unless one was named. OPENAI_BASE_URL is only a fallback for the
  // endpoint once eval is on — an env var set for other tools must never
  // switch the eval on by itself.
  const evalEnabled =
    evalFlag || providerId !== undefined || evalBaseUrl !== undefined;
  if (!evalEnabled && (model !== undefined || maxTools !== undefined)) {
    throw new ToolError(
      "--model and --max-tools only make sense with --eval (or --provider)",
    );
  }
  let envBaseUrl: string | undefined;
  if (evalEnabled && evalBaseUrl === undefined && process.env.OPENAI_BASE_URL) {
    try {
      envBaseUrl = parseBaseUrl(process.env.OPENAI_BASE_URL);
    } catch {
      throw new ToolError(
        `OPENAI_BASE_URL is not a valid http(s) URL: ${JSON.stringify(process.env.OPENAI_BASE_URL)}`,
      );
    }
  }
  const resolvedBaseUrl = evalBaseUrl ?? envBaseUrl;
  if (only?.has("L4") && !evalEnabled) {
    throw new ToolError(
      "--only L4 needs the eval switched on: pass --eval --provider <anthropic|openai|ollama>",
    );
  }
  if (evalEnabled && only && !only.has("L4")) {
    throw new ToolError(
      "--eval was passed but --only excludes L4 — the eval would run and not count; add L4 to --only or drop --eval",
    );
  }
  if (url !== undefined && evalEnabled) {
    throw new ToolError(
      "--eval needs a stdio server to talk to; URL targets are checked at L0 (reachability) and L6 (auth chain) in this version",
    );
  }

  // L5 wiring mirrors L4's: --only L5 needs the profiles switched on, and
  // profiles that --only excludes would run and not count.
  if (only?.has("L5") && profiles === undefined) {
    throw new ToolError(
      `--only L5 needs --profiles <${PROFILE_NAMES.join(",")}|all>`,
    );
  }
  if (profiles !== undefined && only && !only.has("L5")) {
    throw new ToolError(
      "--profiles was passed but --only excludes L5 — the profiles would run and not count; add L5 to --only or drop --profiles",
    );
  }

  // Constructing the provider validates the API key up front (exit 2,
  // naming the missing env var) instead of after servers have run.
  const evalProviderId =
    providerId ?? (resolvedBaseUrl !== undefined ? "openai" : "ollama");
  // The endpoint reaches the provider when it resolves to openai, or when
  // the flag was passed explicitly (createProvider then errors clearly if
  // the named provider cannot use it). An OPENAI_BASE_URL set for other
  // tools is ignored for anthropic/ollama runs instead of breaking them.
  const baseUrlForProvider =
    evalProviderId === "openai" || evalBaseUrl !== undefined
      ? resolvedBaseUrl
      : undefined;
  const evalOpts: CheckOptions["eval"] = evalEnabled
    ? {
        provider: createProvider(
          evalProviderId,
          model,
          baseUrlForProvider !== undefined
            ? { baseUrl: baseUrlForProvider }
            : undefined,
        ),
        ...(maxTools !== undefined ? { maxTools } : {}),
      }
    : undefined;

  // 0.1.5 audit H19: when a base URL routes the openai provider, the
  // tool catalog, tool results and the OPENAI_API_KEY all go to that
  // endpoint. That is the feature (OpenAI-compatible providers), but
  // when the URL came from the OPENAI_BASE_URL environment variable
  // it may have been set for another tool entirely — name the
  // destination and its source instead of sending silently.
  let evalEndpointNote: string | undefined;
  if (evalEnabled && resolvedBaseUrl !== undefined && evalProviderId === "openai") {
    let host = resolvedBaseUrl;
    try {
      host = new URL(resolvedBaseUrl).host;
    } catch {
      /* parseBaseUrl already validated it */
    }
    const source =
      evalBaseUrl !== undefined ? "--eval-base-url" : "the OPENAI_BASE_URL environment variable";
    evalEndpointNote =
      `note: the eval sends the tool catalog, tool results and the OPENAI_API_KEY to ${host} ` +
      `(OpenAI-compatible endpoint from ${source})`;
  }

  return {
    configPath,
    timeoutMs,
    only,
    json,
    evalOpts,
    profiles,
    evalEndpointNote,
    url,
    target:
      url === undefined && commandParts.length > 0
        ? { command: commandParts[0], args: commandParts.slice(1) }
        : undefined,
  };
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);

  if (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version") {
    console.log(PLUGPASS_VERSION);
    return 0;
  }
  if (
    argv[0] === "--help" ||
    argv[0] === "-h" ||
    argv[0] === "help" ||
    argv.length === 0
  ) {
    console.log(USAGE);
    return argv.length === 0 ? 2 : 0;
  }
  if (argv[0] === "serve") {
    if (argv.length > 1) {
      console.error("plugpass: serve takes no arguments");
      return 2;
    }
    return runServe();
  }
  if (argv[0] !== "check") {
    console.error(USAGE);
    return 2;
  }

  let parsed: ParsedArgs;
  try {
    parsed = parseCheckArgs(argv.slice(1));
  } catch (err) {
    if (err instanceof ToolError) {
      console.error(`plugpass: ${err.message}`);
      return 2;
    }
    throw err;
  }

  if (parsed.evalEndpointNote) {
    console.error(`plugpass: ${parsed.evalEndpointNote}`);
  }

  try {
    if (parsed.configPath) {
      const config = loadHostConfig(parsed.configPath);
      for (const warning of config.warnings) {
        console.error(warning);
      }
      if (!parsed.json) {
        console.log(
          `config: ${config.path} — ${config.servers.length} server(s)`,
        );
      }
      let greenCount = 0;
      let errored = false;
      const jsonEntries: JsonConfigEntry[] = [];
      for (const server of config.servers) {
        try {
          if (server.url && (parsed.evalOpts || parsed.profiles)) {
            const flags = [
              ...(parsed.evalOpts ? ["--eval"] : []),
              ...(parsed.profiles ? ["--profiles"] : []),
            ].join("/");
            console.error(
              `[${server.name}] note: ${flags} do not apply to URL targets — skipped for this entry`,
            );
          }
          const report = server.url
            ? await runUrlCheck(server.url, {
                timeoutMs: parsed.timeoutMs,
                only: parsed.only,
              }, server.name)
            : await runCheck(server, {
                timeoutMs: parsed.timeoutMs,
                only: parsed.only,
                eval: parsed.evalOpts,
                profiles: parsed.profiles,
              });
          jsonEntries.push({ report, summary: renderSummary(report) });
          if (!parsed.json) {
            console.log(renderServerReport(report));
          }
          if (report.green) greenCount++;
        } catch (err) {
          if (err instanceof ToolError) {
            console.error(`[${server.name}] plugpass: ${err.message}`);
            errored = true;
            // The errored server stays in the JSON report and in the
            // summary denominator (audit item #1) — it is NOT GREEN,
            // and CI parsing .green must see that.
            jsonEntries.push({
              error: { name: server.name ?? "server", message: err.message },
            });
          } else {
            throw err;
          }
        }
      }
      if (parsed.json) {
        console.log(
          renderJsonConfig(
            config.path,
            jsonEntries,
            greenCount,
            config.servers.length,
          ),
        );
      } else {
        console.log(
          `plugpass: ${greenCount}/${config.servers.length} servers green`,
        );
      }
      if (errored) return 2;
      return greenCount === config.servers.length ? 0 : 1;
    }

    if (parsed.url !== undefined) {
      const report = await runUrlCheck(parsed.url, {
        timeoutMs: parsed.timeoutMs,
        only: parsed.only,
      });
      if (parsed.json) {
        console.log(renderJsonSingle(report, renderSummary(report)));
      } else {
        console.log(renderServerReport(report));
        console.log(renderSummary(report));
      }
      return report.green ? 0 : 1;
    }

    const report = await runCheck(parsed.target!, {
      timeoutMs: parsed.timeoutMs,
      only: parsed.only,
      eval: parsed.evalOpts,
      profiles: parsed.profiles,
    });
    if (parsed.json) {
      console.log(renderJsonSingle(report, renderSummary(report)));
    } else {
      console.log(renderServerReport(report));
      console.log(renderSummary(report));
    }
    return report.green ? 0 : 1;
  } catch (err) {
    if (err instanceof ToolError) {
      console.error(`plugpass: ${err.message}`);
      return 2;
    }
    throw err;
  }
}

/**
 * Exit only after stdout/stderr have flushed (audit item #29): an
 * immediate process.exit() can truncate a piped report mid-stream on
 * POSIX — the reader gets a partial JSON document or a cut-off verdict
 * while the exit code still claims success. Writing an empty chunk and
 * exiting in its callback waits for the pipe to drain.
 */
function exitAfterFlush(code: number): void {
  let exited = false;
  const done = () => {
    if (!exited) {
      exited = true;
      process.exit(code);
    }
  };
  process.stdout.write("", () => {
    process.stderr.write("", done);
  });
  // A closed/broken stream must never hang the exit.
  setTimeout(done, 1000).unref();
}

main().then(
  (code) => exitAfterFlush(code),
  (err) => {
    console.error(
      err instanceof Error ? (err.stack ?? err.message) : String(err),
    );
    exitAfterFlush(2);
  },
);
