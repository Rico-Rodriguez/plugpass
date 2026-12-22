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
exports.loadHostConfig = loadHostConfig;
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const types_1 = require("./types");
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
function loadHostConfig(configPath) {
    const abs = path.resolve(configPath);
    let raw;
    try {
        raw = fs.readFileSync(abs, "utf8");
    }
    catch (err) {
        const code = err?.code;
        if (code === "ENOENT") {
            throw new types_1.ToolError(`config file not found: ${abs}`);
        }
        throw new types_1.ToolError(`could not read config file ${abs}: ${err instanceof Error ? err.message : String(err)}`);
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch (err) {
        throw new types_1.ToolError(`config file is not valid JSON: ${abs} (${err instanceof Error ? err.message : String(err)})`);
    }
    const serversObj = parsed?.mcpServers;
    if (typeof serversObj !== "object" ||
        serversObj === null ||
        Array.isArray(serversObj)) {
        throw new types_1.ToolError(`config file has no "mcpServers" object: ${abs}`);
    }
    const names = Object.keys(serversObj);
    if (names.length === 0) {
        throw new types_1.ToolError(`config file lists no servers under "mcpServers": ${abs}`);
    }
    const warnings = [];
    const servers = names.map((name) => {
        const entry = serversObj[name];
        if (!entry || typeof entry !== "object") {
            throw new types_1.ToolError(`server "${name}" in ${abs} is not an object`);
        }
        const hasCommand = typeof entry.command === "string" && entry.command.length > 0;
        const hasUrl = typeof entry.url === "string" && entry.url.length > 0;
        if (hasCommand && hasUrl) {
            throw new types_1.ToolError(`server "${name}" in ${abs} has both "command" and "url" — pass exactly one`);
        }
        if (hasUrl) {
            let parsedUrl;
            try {
                parsedUrl = new URL(entry.url);
            }
            catch {
                throw new types_1.ToolError(`server "${name}" in ${abs} has a "url" that is not a valid URL: ${JSON.stringify(entry.url)}`);
            }
            if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
                throw new types_1.ToolError(`server "${name}" in ${abs} has a "url" with unsupported protocol ${JSON.stringify(parsedUrl.protocol)} (http/https only)`);
            }
            if (entry.headers !== undefined) {
                warnings.push(`server "${name}": headers in the config are not sent by plugpass's URL checks (the probe is unauthenticated unless the server is open) — the "headers" field for this entry is ignored`);
            }
            return { name, command: "", args: [], url: entry.url };
        }
        if (!hasCommand) {
            throw new types_1.ToolError(`server "${name}" in ${abs} has neither a "command" string nor a "url" — nothing to check`);
        }
        let args = [];
        if (entry.args !== undefined) {
            if (!Array.isArray(entry.args) ||
                entry.args.some((a) => typeof a !== "string")) {
                throw new types_1.ToolError(`server "${name}" in ${abs} has "args" that is not an array of strings`);
            }
            args = entry.args;
        }
        let env;
        if (entry.env !== undefined) {
            if (typeof entry.env !== "object" ||
                entry.env === null ||
                Array.isArray(entry.env) ||
                Object.values(entry.env).some((v) => typeof v !== "string")) {
                throw new types_1.ToolError(`server "${name}" in ${abs} has "env" that is not an object of string values`);
            }
            // 0.1.5 audit (env-key validation): a key that is not a legal
            // environment-variable name (contains "=", whitespace, starts
            // with a digit, …) cannot be handed to spawn as intended — it
            // is a config typo, and naming it beats spawning garbage.
            const badKey = Object.keys(entry.env).find((k) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k));
            if (badKey !== undefined) {
                throw new types_1.ToolError(`server "${name}" in ${abs} has an "env" key that is not a valid environment variable name: ${JSON.stringify(badKey)}`);
            }
            env = entry.env;
        }
        let cwd;
        if (entry.cwd !== undefined) {
            if (typeof entry.cwd !== "string" || entry.cwd.length === 0) {
                throw new types_1.ToolError(`server "${name}" in ${abs} has a "cwd" that is not a non-empty string`);
            }
            cwd = entry.cwd;
        }
        return {
            name,
            command: entry.command,
            args,
            ...(env ? { env } : {}),
            ...(cwd ? { cwd } : {}),
        };
    });
    return { path: abs, servers, warnings };
}
