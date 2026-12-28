// Plugpass M13 test suite: 0.1.7 serve mode.
// `plugpass serve` runs plugpass as an MCP server on stdio and exposes
// the check as the check_server tool. These tests spawn the built CLI,
// speak hand-rolled JSON-RPC to it the way a host (or Glama's
// introspection) would, and assert: the introspection surface answers,
// tools/call runs the real engine against a good fixture (GREEN) and a
// broken one (NOT GREEN), argument errors come back as tool errors, and
// every line the serve process puts on stdout is a valid JSON-RPC
// frame (the L1 rule plugpass enforces on everyone else).
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "dist", "cli.js");
const ZOO = path.join(ROOT, "fixtures", "zoo");
const NODE = process.execPath;

const { splitCommandLine } = require(path.join(ROOT, "dist", "serve.js"));

class ServeClient {
  constructor() {
    this.child = spawn(NODE, [CLI, "serve"], { cwd: ROOT });
    this.buffer = "";
    this.pending = new Map();
    this.nextId = 1;
    this.badLines = [];
    this.stderr = "";
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (c) => (this.stderr += c));
    this.child.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          this.badLines.push(line);
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          entry.resolve(msg);
        }
      }
    });
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`no answer to ${method} within 60s`)),
        60_000,
      );
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      this.child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
    });
  }

  notify(method, params) {
    this.child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n",
    );
  }

  async close() {
    this.child.stdin.end();
    await new Promise((resolve) => {
      if (this.child.exitCode !== null) return resolve();
      this.child.once("exit", resolve);
      setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, 10_000).unref();
    });
  }
}

let client;

before(async () => {
  client = new ServeClient();
  const res = await client.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "plugpass-test", version: "0" },
  });
  assert.equal(res.result.serverInfo.name, "plugpass");
  client.notify("notifications/initialized");
});

after(async () => {
  await client.close();
  assert.deepEqual(
    client.badLines,
    [],
    `serve wrote non-JSON lines on stdout: ${client.badLines.join(" | ")}`,
  );
});

// ---------------------------------------------------------- introspection

test("0.1.7 serve: initialize answers with plugpass serverInfo and tools capability", async () => {
  const res = await client.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "plugpass-test", version: "0" },
  });
  assert.equal(res.result.protocolVersion, "2025-06-18");
  assert.equal(res.result.serverInfo.name, "plugpass");
  assert.equal(res.result.serverInfo.version, "0.1.7");
  assert.ok(res.result.capabilities.tools, "tools capability present");
});

test("0.1.7 serve: ping, resources/list and prompts/list answer", async () => {
  const ping = await client.request("ping");
  assert.deepEqual(ping.result, {});
  const resources = await client.request("resources/list");
  assert.deepEqual(resources.result, { resources: [] });
  const prompts = await client.request("prompts/list");
  assert.deepEqual(prompts.result, { prompts: [] });
});

test("0.1.7 serve: tools/list exposes exactly check_server with a command requirement", async () => {
  const res = await client.request("tools/list");
  assert.equal(res.result.tools.length, 1);
  const tool = res.result.tools[0];
  assert.equal(tool.name, "check_server");
  assert.match(tool.description, /Plugpass check/);
  assert.deepEqual(tool.inputSchema.required, ["command"]);
  assert.equal(tool.inputSchema.properties.command.type, "string");
  assert.ok(tool.outputSchema, "outputSchema declared");
});

test("0.1.7 serve: an unknown method gets a JSON-RPC method-not-found error", async () => {
  const res = await client.request("nope/not-a-method");
  assert.equal(res.error.code, -32601);
});

// ---------------------------------------------------------- tools/call

test("0.1.7 serve: check_server calls the good fixture GREEN", async () => {
  const res = await client.request("tools/call", {
    name: "check_server",
    arguments: {
      command: NODE,
      args: [path.join(ZOO, "good-server.js")],
      timeoutMs: 3000,
    },
  });
  const result = res.result;
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.match(result.content[0].text, /VERDICT: GREEN/);
  assert.equal(result.structuredContent.verdict, "GREEN");
  assert.equal(result.structuredContent.green, true);
  const l1 = result.structuredContent.layers.find((l) => l.layer === "L1");
  assert.equal(l1.status, "PASS");
});

test("0.1.7 serve: check_server calls the stdout polluter NOT GREEN at L1", async () => {
  const res = await client.request("tools/call", {
    name: "check_server",
    arguments: {
      command: `${NODE} ${path.join(ZOO, "stdout-polluter.js")}`,
      timeoutMs: 3000,
    },
  });
  const result = res.result;
  // A NOT GREEN verdict is not a tool error: the tool worked, the
  // server under test failed.
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.match(result.content[0].text, /VERDICT: NOT GREEN/);
  assert.equal(result.structuredContent.verdict, "NOT GREEN");
  assert.equal(result.structuredContent.green, false);
  const l1 = result.structuredContent.layers.find((l) => l.layer === "L1");
  assert.equal(l1.status, "FAIL");
  assert.match(l1.detail, /Loading config/);
});

test("0.1.7 serve: check_server with no command is a tool error naming the fix", async () => {
  const res = await client.request("tools/call", {
    name: "check_server",
    arguments: {},
  });
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /`command` is required/);
});

test("0.1.7 serve: an unknown tool name is a tool error", async () => {
  const res = await client.request("tools/call", {
    name: "do_things",
    arguments: {},
  });
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /unknown tool/);
});

test("0.1.7 serve: an unresolvable command is a tool error, not a crash", async () => {
  const res = await client.request("tools/call", {
    name: "check_server",
    arguments: { command: "plugpass-no-such-binary-xyz", timeoutMs: 3000 },
  });
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /could not run/);
});

// ---------------------------------------------------------- plumbing

test("0.1.7 serve: serve with arguments exits 2 and writes nothing to stdout", () => {
  const res = spawnSync(NODE, [CLI, "serve", "extra"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(res.status, 2);
  assert.equal(res.stdout, "");
  assert.match(res.stderr, /serve takes no arguments/);
});

test("0.1.7 serve: splitCommandLine splits like a shell", () => {
  assert.deepEqual(splitCommandLine("npx @playwright/mcp"), [
    "npx",
    "@playwright/mcp",
  ]);
  assert.deepEqual(splitCommandLine('node "my server.js" --flag'), [
    "node",
    "my server.js",
    "--flag",
  ]);
  assert.deepEqual(splitCommandLine("node 'a b.js'"), ["node", "a b.js"]);
  assert.deepEqual(splitCommandLine("  node   server.js  "), [
    "node",
    "server.js",
  ]);
  assert.throws(() => splitCommandLine('node "unterminated'), /unterminated/);
});
