import * as fs from "node:fs";
import * as path from "node:path";
import { ToolError, type ServerTarget } from "./types";

export interface LoadedConfig {
  /** Absolute path of the file that was actually read. */
  path: string;
  servers: ServerTarget[];
  /** Non-fatal problems the caller should surface (never silently dropped config). */
  warnings: string[];
}

/**
 * Load a Claude Desktop / Cursor style host config:
 * `{ "mcpServers": { "<name>": { "command": ..., "args": [...], "env": {...} } } }`.
 * An entry may instead carry a `url` (remote MCP server) — those entries
 * become URL targets (audit item #35: they used to be rejected/dropped
 * because they have no command). Every problem here is a ToolError
 * (exit code 2): the check cannot run. Types are strict (audit item
 * #28): a numeric arg or env value is a config error, never silently
 * stringified into something the author did not write.
 */
export function loadHostConfig(configPath: string): LoadedConfig {
  const abs = path.resolve(configPath);

  let raw: string;
  try {
    raw = fs.readFileSync(abs, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new ToolError(`config file not found: ${abs}`);
    }
    throw new ToolError(
      `could not read config file ${abs}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ToolError(
      `config file is not valid JSON: ${abs} (${err instanceof Error ? err.message : String(err)})`,
    );
  }

  const serversObj = (parsed as { mcpServers?: unknown } | null)?.mcpServers;
  if (
    typeof serversObj !== "object" ||
    serversObj === null ||
    Array.isArray(serversObj)
  ) {
    throw new ToolError(`config file has no "mcpServers" object: ${abs}`);
  }

  const names = Object.keys(serversObj);
  if (names.length === 0) {
    throw new ToolError(
      `config file lists no servers under "mcpServers": ${abs}`,
    );
  }

  const warnings: string[] = [];
  const servers: ServerTarget[] = names.map((name) => {
    const entry = (serversObj as Record<string, unknown>)[name] as
      | Record<string, unknown>
      | null;
    if (!entry || typeof entry !== "object") {
      throw new ToolError(`server "${name}" in ${abs} is not an object`);
    }

    const hasCommand =
      typeof entry.command === "string" && entry.command.length > 0;
    const hasUrl = typeof entry.url === "string" && entry.url.length > 0;
    if (hasCommand && hasUrl) {
      throw new ToolError(
        `server "${name}" in ${abs} has both "command" and "url" — pass exactly one`,
      );
    }
    if (hasUrl) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(entry.url as string);
      } catch {
        throw new ToolError(
          `server "${name}" in ${abs} has a "url" that is not a valid URL: ${JSON.stringify(entry.url)}`,
        );
      }
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        throw new ToolError(
          `server "${name}" in ${abs} has a "url" with unsupported protocol ${JSON.stringify(parsedUrl.protocol)} (http/https only)`,
        );
      }
      if (entry.headers !== undefined) {
        warnings.push(
          `server "${name}": headers in the config are not sent by plugpass's URL checks (the probe is unauthenticated unless the server is open) — the "headers" field for this entry is ignored`,
        );
      }
      return { name, command: "", args: [], url: entry.url as string };
    }
    if (!hasCommand) {
      throw new ToolError(
        `server "${name}" in ${abs} has neither a "command" string nor a "url" — nothing to check`,
      );
    }

    let args: string[] = [];
    if (entry.args !== undefined) {
      if (
        !Array.isArray(entry.args) ||
        entry.args.some((a) => typeof a !== "string")
      ) {
        throw new ToolError(
          `server "${name}" in ${abs} has "args" that is not an array of strings`,
        );
      }
      args = entry.args as string[];
    }

    let env: Record<string, string> | undefined;
    if (entry.env !== undefined) {
      if (
        typeof entry.env !== "object" ||
        entry.env === null ||
        Array.isArray(entry.env) ||
        Object.values(entry.env as Record<string, unknown>).some(
          (v) => typeof v !== "string",
        )
      ) {
        throw new ToolError(
          `server "${name}" in ${abs} has "env" that is not an object of string values`,
        );
      }
      // 0.1.5 audit (env-key validation): a key that is not a legal
      // environment-variable name (contains "=", whitespace, starts
      // with a digit, …) cannot be handed to spawn as intended — it
      // is a config typo, and naming it beats spawning garbage.
      const badKey = Object.keys(entry.env as Record<string, string>).find(
        (k) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k),
      );
      if (badKey !== undefined) {
        throw new ToolError(
          `server "${name}" in ${abs} has an "env" key that is not a valid environment variable name: ${JSON.stringify(badKey)}`,
        );
      }
      env = entry.env as Record<string, string>;
    }

    let cwd: string | undefined;
    if (entry.cwd !== undefined) {
      if (typeof entry.cwd !== "string" || entry.cwd.length === 0) {
        throw new ToolError(
          `server "${name}" in ${abs} has a "cwd" that is not a non-empty string`,
        );
      }
      cwd = entry.cwd;
    }

    return {
      name,
      command: entry.command as string,
      args,
      ...(env ? { env } : {}),
      ...(cwd ? { cwd } : {}),
    };
  });

  return { path: abs, servers, warnings };
}
