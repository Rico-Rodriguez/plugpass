// Plugpass M5 test suite: regression tests for the red-team audit fixes.
// Each test names the audit item it covers (numbering follows
// ~/workspace/plugpass-audit/captures/red-team-synthesis.md, merged list).
// Conventions match the earlier suites: CLI-level tests spawn dist/cli.js;
// in-process tests drive runCheck / runUrlCheck directly. HTTP fixtures
// are spawned zoo servers or in-process node:http servers on 127.0.0.1
// ephemeral ports — no external network.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "dist", "cli.js");
const ZOO = path.join(ROOT, "fixtures", "zoo");
const NODE = process.execPath;

const { runCheck, runUrlCheck } = require(path.join(ROOT, "dist", "check.js"));

function runCli(args, opts = {}) {
  const res = spawnSync(NODE, [CLI, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    cwd: ROOT,
    ...opts,
  });
  assert.notEqual(res.status, null, `CLI did not exit (error: ${res.error})`);
  return res;
}

function writeTempConfig(servers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugpass-m5-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }));
  return file;
}

/** Spawn an HTTP zoo fixture; resolves with its announced /mcp URL. */
function startHttpFixture(fixture) {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [path.join(ZOO, fixture)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buf = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${fixture} did not announce a URL`));
    }, 10_000);
    child.stderr.on("data", (d) => {
      buf += d.toString();
      const m = /plugpass-fixture-url (\S+)/.exec(buf);
      if (m) {
        clearTimeout(timer);
        resolve({ child, url: m[1] });
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** Start an in-process HTTP server; resolves {server, url} for /mcp. */
function startHttpServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/mcp`, origin: `http://127.0.0.1:${port}` });
    });
  });
}

// ------------------------------------------------------- audit item #1 ---

test("audit #1: config --json keeps an errored server in the report and the denominator", () => {
  const config = writeTempConfig({
    good: { command: NODE, args: [path.join(ZOO, "good-server.js")] },
    missing: { command: "plugpass-definitely-not-a-command-xyz", args: [] },
  });
  const res = runCli(["check", "--json", "--timeout", "3000", "--config", config]);
  assert.equal(res.status, 2, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.green, false);
  assert.equal(parsed.summary, "plugpass: 1/2 servers green");
  assert.equal(parsed.servers.length, 2);
  const errored = parsed.servers.find((s) => s.name === "missing");
  assert.ok(errored, "the errored server must appear in the JSON servers array");
  assert.equal(errored.green, false);
  assert.equal(errored.verdict, "NOT GREEN");
  assert.match(errored.error, /could not run/);
  const good = parsed.servers.find((s) => s.green === true);
  assert.ok(good, "the healthy server is still reported green");
});

test("audit #1: config --json with only broken servers is 0/N and not green", () => {
  const config = writeTempConfig({
    missing: { command: "plugpass-definitely-not-a-command-xyz", args: [] },
  });
  const res = runCli(["check", "--json", "--config", config]);
  assert.equal(res.status, 2, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.green, false);
  assert.equal(parsed.summary, "plugpass: 0/1 servers green");
  assert.equal(parsed.servers.length, 1);
});

// ------------------------------------------------------- audit item #2 ---

test("audit #2: --only L6 on a stdio target checks nothing — exit 2, never GREEN", () => {
  const res = runCli([
    "check", "--timeout", "3000", "--only", "L6",
    "--", NODE, path.join(ZOO, "good-server.js"),
  ]);
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stderr, /nothing was checked/);
  assert.ok(!res.stdout.includes("GREEN"), res.stdout);
});

test("audit #2: --only L2 on a URL target checks nothing — exit 2, never GREEN", async () => {
  const { child, url } = await startHttpFixture("open-server.js");
  try {
    const res = runCli(["check", "--timeout", "3000", "--only", "L2", url]);
    assert.equal(res.status, 2, res.stdout + res.stderr);
    assert.match(res.stderr, /nothing was checked/);
  } finally {
    child.kill("SIGKILL");
  }
});

test("audit #2/#27: --only L1 on a server that dies during launch is NOT GREEN", () => {
  const res = runCli([
    "check", "--timeout", "3000", "--only", "L1",
    "--", NODE, path.join(ZOO, "silent-crasher.js"),
  ]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L1 stream\s+FAIL/);
  assert.match(res.stdout, /VERDICT: NOT GREEN/);
});

// ------------------------------------------------------- audit item #3 ---

test("audit #3: a reachable 503 endpoint is NOT 'no auth required' — L0 and L6 FAIL", async () => {
  const { server, url } = await startHttpServer((req, res) => {
    res.writeHead(503, { "content-type": "text/html" });
    res.end("<html><body>Service Unavailable</body></html>");
  });
  try {
    const report = await runUrlCheck(url, { timeoutMs: 3000 });
    assert.equal(report.green, false);
    const l0 = report.layers.find((l) => l.layer === "L0");
    assert.equal(l0.ok, false);
    assert.match(l0.detail, /HTTP 503/);
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.equal(l6.ok, false);
    assert.equal(l6.auth.outcome, "chain-failed");
  } finally {
    server.close();
  }
});

test("audit #3: a 200 HTML page (captive portal / CDN) does not pass as an MCP server", async () => {
  const { server, url } = await startHttpServer((req, res) => {
    if (req.url.startsWith("/.well-known/")) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body>Welcome to the portal</body></html>");
  });
  try {
    const report = await runUrlCheck(url, { timeoutMs: 3000 });
    assert.equal(report.green, false);
    assert.equal(report.layers.find((l) => l.layer === "L0").ok, false);
    assert.equal(report.layers.find((l) => l.layer === "L6").ok, false);
  } finally {
    server.close();
  }
});

// ------------------------------------------------------- audit item #4 ---

test("audit #4: a metadata body that trickles past the budget fails the step instead of hanging", async () => {
  let origin;
  const { server, url } = await startHttpServer((req, res) => {
    if (req.url === "/mcp") {
      res.writeHead(401, {
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.url === "/.well-known/oauth-protected-resource") {
      // Headers immediately, then a body that takes ~900ms to arrive.
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"resource":');
      setTimeout(() => {
        res.end(`"${origin}/mcp","authorization_servers":["${origin}"]}`);
      }, 900);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  origin = new URL(url).origin;
  try {
    const started = Date.now();
    const report = await runUrlCheck(url, { timeoutMs: 150 });
    const elapsed = Date.now() - started;
    assert.equal(report.green, false);
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.equal(l6.ok, false);
    assert.equal(l6.auth.outcome, "chain-failed");
    assert.match(l6.detail, /timed out|did not finish/);
    assert.ok(elapsed < 5_000, `check must stay bounded, took ${elapsed}ms`);
  } finally {
    server.close();
  }
});

test("audit #4: an oversized metadata body is rejected by the size cap", async () => {
  let origin;
  const big = JSON.stringify({
    resource: "x",
    authorization_servers: [],
    padding: "A".repeat(2 * 1024 * 1024),
  });
  const { server, url } = await startHttpServer((req, res) => {
    if (req.url === "/mcp") {
      res.writeHead(401, {
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      });
      res.end("{}");
      return;
    }
    if (req.url === "/.well-known/oauth-protected-resource") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(big);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  origin = new URL(url).origin;
  try {
    const report = await runUrlCheck(url, { timeoutMs: 3000 });
    assert.equal(report.green, false);
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.equal(l6.ok, false);
    assert.match(l6.detail, /exceeded the \d+-byte limit/);
  } finally {
    server.close();
  }
});

// ---------------------------------------------- audit items #10/#17/#22 ---

/** A configurable healthy-chain server: override pieces via `shape`. */
function chainHandler(shape) {
  return (req, res) => {
    const origin = `http://${req.headers.host}`;
    const asBase = shape.asBase ? shape.asBase(origin) : origin;
    if (req.url === "/mcp") {
      res.writeHead(401, {
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.url === "/.well-known/oauth-protected-resource") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          resource: shape.resource ? shape.resource(origin) : `${origin}/mcp`,
          authorization_servers: shape.authorizationServers
            ? shape.authorizationServers(origin)
            : [asBase],
        }),
      );
      return;
    }
    const asMetadata = {
      issuer: shape.issuer ? shape.issuer(origin) : asBase,
      authorization_endpoint: `${asBase}/authorize`,
      token_endpoint: `${asBase}/token`,
      ...(shape.omitRegistration ? {} : { registration_endpoint: `${asBase}/register` }),
      ...(shape.omitPkce ? {} : { code_challenge_methods_supported: ["S256"] }),
      ...(shape.metadataExtra || {}),
    };
    const asPath = new URL(asBase).pathname.replace(/\/$/, "");
    const metadataPaths = shape.oidcAppendedOnly
      ? [`${asPath}/.well-known/openid-configuration`]
      : [
          "/.well-known/oauth-authorization-server",
          `${asPath}/.well-known/openid-configuration`,
          "/.well-known/openid-configuration",
        ];
    if (metadataPaths.includes(req.url)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(asMetadata));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  };
}

test("audit #10: protected-resource metadata naming a different resource fails step 1", async () => {
  const { server, url } = await startHttpServer(
    chainHandler({ resource: (origin) => `${origin}/someone-elses-mcp` }),
  );
  try {
    const report = await runUrlCheck(url, { timeoutMs: 3000 });
    assert.equal(report.green, false);
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.equal(l6.ok, false);
    assert.equal(l6.auth.steps[0].ok, false);
    assert.match(l6.detail, /different resource/);
  } finally {
    server.close();
  }
});

test("audit #10: issuer differing only by a trailing slash fails step 3 (exact match)", async () => {
  const { server, url } = await startHttpServer(
    chainHandler({ issuer: (origin) => `${origin}/` }),
  );
  try {
    const report = await runUrlCheck(url, { timeoutMs: 3000 });
    assert.equal(report.green, false);
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.equal(l6.auth.outcome, "chain-failed");
    assert.equal(l6.auth.steps.length, 3);
    assert.equal(l6.auth.steps[2].ok, false);
    assert.match(l6.auth.steps[2].detail, /must match exactly/);
  } finally {
    server.close();
  }
});

test("audit #10: a whitespace-only endpoint fails step 2", async () => {
  const { server, url } = await startHttpServer(
    chainHandler({ metadataExtra: { token_endpoint: "   " } }),
  );
  try {
    const report = await runUrlCheck(url, { timeoutMs: 3000 });
    assert.equal(report.green, false);
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.equal(l6.auth.steps[1].ok, false);
    assert.match(l6.auth.steps[1].detail, /token_endpoint missing or blank/);
  } finally {
    server.close();
  }
});

test("audit #17: a chain without registration_endpoint passes when PKCE S256 is declared", async () => {
  const { server, url } = await startHttpServer(
    chainHandler({ omitRegistration: true }),
  );
  try {
    const report = await runUrlCheck(url, { timeoutMs: 3000 });
    assert.equal(report.green, true);
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.equal(l6.auth.outcome, "chain-ok");
    assert.match(l6.auth.steps[1].detail, /no registration_endpoint \(acceptable/);
  } finally {
    server.close();
  }
});

test("audit #17: a chain without PKCE S256 fails step 2", async () => {
  const { server, url } = await startHttpServer(
    chainHandler({ omitPkce: true }),
  );
  try {
    const report = await runUrlCheck(url, { timeoutMs: 3000 });
    assert.equal(report.green, false);
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.equal(l6.auth.steps[1].ok, false);
    assert.match(l6.auth.steps[1].detail, /PKCE with S256/);
  } finally {
    server.close();
  }
});

test("audit #22: an OIDC issuer publishing only the path-appended document passes", async () => {
  const { server, url } = await startHttpServer(
    chainHandler({
      asBase: (origin) => `${origin}/realms/acme`,
      oidcAppendedOnly: true,
    }),
  );
  try {
    const report = await runUrlCheck(url, { timeoutMs: 3000 });
    assert.equal(report.green, true, JSON.stringify(report.layers, null, 2));
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.equal(l6.auth.outcome, "chain-ok");
  } finally {
    server.close();
  }
});

test("audit #18: authorization_servers containing a non-URL fails step 1 cleanly (no crash)", async () => {
  const { server, url } = await startHttpServer(
    chainHandler({ authorizationServers: () => ["not a url"] }),
  );
  try {
    const report = await runUrlCheck(url, { timeoutMs: 3000 });
    assert.equal(report.green, false);
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.equal(l6.ok, false);
    assert.equal(l6.auth.steps[0].ok, false);
    // 0.1.5 (audit H17): the wording now names the stricter rule —
    // auth URLs must be https, or http on loopback only.
    assert.match(l6.auth.steps[0].detail, /not a usable auth URL \(https, or http on loopback only\)/);
  } finally {
    server.close();
  }
});

// ------------------------------------------------------ audit item #14 ---

test("audit #14: redirects are followed manually and the final URL is surfaced", async () => {
  let origin;
  const { server, url } = await startHttpServer((req, res) => {
    if (req.url === "/mcp") {
      res.writeHead(401, {
        "www-authenticate": `Bearer resource_metadata="${origin}/old-prm"`,
      });
      res.end("{}");
      return;
    }
    if (req.url === "/old-prm") {
      res.writeHead(302, { location: "/.well-known/oauth-protected-resource" });
      res.end();
      return;
    }
    if (req.url === "/.well-known/oauth-protected-resource") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
        }),
      );
      return;
    }
    if (req.url === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          code_challenge_methods_supported: ["S256"],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  origin = new URL(url).origin;
  try {
    const report = await runUrlCheck(url, { timeoutMs: 3000 });
    assert.equal(report.green, true, JSON.stringify(report.layers, null, 2));
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.equal(l6.auth.outcome, "chain-ok");
    assert.match(l6.detail, /redirected to/);
  } finally {
    server.close();
  }
});

// ------------------------------------------------------- audit item #5 ---

test("audit #5: a server that closes its stdin does not crash plugpass (no EPIPE stack, clean L2 FAIL)", () => {
  const res = runCli([
    "check", "--timeout", "1500",
    "--", NODE, path.join(ZOO, "stdin-closer-server.js"),
  ]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L2 handshake\s+FAIL/);
  assert.match(res.stdout, /VERDICT: NOT GREEN/);
  assert.ok(!res.stderr.includes("Unhandled 'error' event"), res.stderr);
  assert.ok(!res.stderr.includes("EPIPE"), res.stderr);
});

// ------------------------------------------------------ audit item #13 ---

const { buildChildEnv } = require(path.join(ROOT, "dist", "session.js"));
const { ProviderError } = require(path.join(ROOT, "dist", "models", "index.js"));
const { FakeProvider } = require("./fake-provider.js");

test("audit #13: the child environment is scrubbed — parent API keys never cross, config env does", async () => {
  process.env.ANTHROPIC_API_KEY = "sk-test-secret-must-not-leak";
  try {
    const scrubbed = buildChildEnv({ command: "x", args: [] });
    assert.equal(scrubbed.ANTHROPIC_API_KEY, undefined);
    assert.equal(typeof scrubbed.PATH, "string");
    const declared = buildChildEnv({
      command: "x",
      args: [],
      env: { PLUGPASS_MARKER: "from-config" },
    });
    assert.equal(declared.PLUGPASS_MARKER, "from-config");
    assert.equal(declared.ANTHROPIC_API_KEY, undefined);

    const report = await runCheck(
      {
        command: NODE,
        args: [path.join(ZOO, "env-report-server.js")],
        env: { PLUGPASS_MARKER: "from-config" },
      },
      { timeoutMs: 3000, eval: { provider: new FakeProvider({ mode: "auto" }) } },
    );
    const l4 = report.layers.find((l) => l.layer === "L4");
    const callEvent = l4.eval.tools[0].transcript.find((e) => e.kind === "tool-call");
    assert.ok(callEvent, "the env tool should have been called");
    assert.ok(
      callEvent.result.includes("ANTHROPIC_API_KEY=unset"),
      `server must not see the parent key: ${callEvent.result}`,
    );
    assert.ok(
      callEvent.result.includes("PLUGPASS_MARKER=from-config"),
      `config-declared env must reach the server: ${callEvent.result}`,
    );
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
});

// ------------------------------------------------------ audit item #19 ---

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie is dead for our purposes even if the OS still lists it.
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    if (stat.includes(") Z")) return false;
  } catch {
    /* non-Linux or already reaped */
  }
  return true;
}

async function waitForPidDeath(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!pidAlive(pid)) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("audit #19: a provider error mid-eval still disposes the child (no orphan)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugpass-m5-"));
  const pidFile = path.join(dir, "pid");
  const boomProvider = {
    id: "boom",
    model: "boom-1",
    async runToolLoop() {
      throw new ProviderError("simulated provider HTTP 429");
    },
  };
  await assert.rejects(
    runCheck(
      {
        command: NODE,
        args: [path.join(ZOO, "pid-server.js")],
        env: { PLUGPASS_PID_FILE: pidFile },
      },
      { timeoutMs: 3000, eval: { provider: boomProvider } },
    ),
    /eval could not run/,
  );
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(Number.isInteger(pid) && pid > 0);
  assert.equal(await waitForPidDeath(pid), true, `child ${pid} must be gone after the failed eval`);
});

// ------------------------------------------------------ audit item #20 ---

test("audit #20: dispose takes the whole process tree down (no orphaned grandchild)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugpass-m5-"));
  const gcFile = path.join(dir, "gc-pid");
  const report = await runCheck(
    {
      command: NODE,
      args: [path.join(ZOO, "grandchild-server.js")],
      env: { PLUGPASS_GC_FILE: gcFile },
    },
    { timeoutMs: 3000 },
  );
  assert.equal(report.green, true);
  const gcPid = Number(fs.readFileSync(gcFile, "utf8"));
  assert.ok(Number.isInteger(gcPid) && gcPid > 0);
  assert.equal(
    await waitForPidDeath(gcPid),
    true,
    `grandchild ${gcPid} must not survive the check`,
  );
});

test("audit #20: a shutdown banner printed on SIGTERM is teardown noise, not L1 pollution", async () => {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "shutdown-banner-server.js")] },
    { timeoutMs: 3000 },
  );
  const l1 = report.layers.find((l) => l.layer === "L1");
  assert.equal(l1.ok, true, l1.detail);
  assert.equal(report.green, true);
});

// ------------------------------------------------------ audit item #12 ---

test("audit #12: lazy stdout pollution after the handshake is caught by L1 and by strict profiles", async () => {
  const { getProfile } = require(path.join(ROOT, "dist", "profiles", "index.js"));
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "lazy-polluter-server.js")] },
    { timeoutMs: 3000, profiles: [getProfile("strict")] },
  );
  const l1 = report.layers.find((l) => l.layer === "L1");
  assert.equal(l1.ok, false, l1.detail);
  assert.match(l1.detail, /deprecated/);
  const l5 = report.layers.find((l) => l.layer === "L5");
  const strict = l5.profiles.results.find((r) => r.profile === "strict");
  assert.equal(strict.ok, false);
  assert.equal(strict.decidedBy, "stdoutTolerance");
});

// ------------------------------------------------------ audit item #30 ---

test("audit #30: the server's stderr is attached to the JSON report, not dropped", async () => {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "good-server.js")] },
    { timeoutMs: 3000 },
  );
  assert.ok(report.stderr, "stderr should be attached to the report");
  assert.match(report.stderr, /good-server/);
  const { renderJsonSingle } = require(path.join(ROOT, "dist", "report", "json.js"));
  const { renderSummary } = require(path.join(ROOT, "dist", "report", "render.js"));
  const parsed = JSON.parse(renderJsonSingle(report, renderSummary(report)));
  assert.match(parsed.stderr, /good-server/);
});

// ------------------------------------------------------- audit item #7 ---

test("audit #7: tools/list pagination is followed — page-2+ tools are checked", async () => {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "paginated-server.js")] },
    { timeoutMs: 3000 },
  );
  const l2 = report.layers.find((l) => l.layer === "L2");
  assert.equal(l2.ok, true, l2.detail);
  assert.match(l2.detail, /3 tool\(s\) \(across 3 pages\)/);
  // gamma_tool (page 3) has no description: its L3 finding can only
  // exist if pagination actually reached page 3.
  const l3 = report.layers.find((l) => l.layer === "L3");
  assert.equal(l3.ok, false, l3.detail);
  assert.ok(
    l3.findings.some((f) => f.tool === "gamma_tool"),
    `expected an L3 finding for gamma_tool, got: ${JSON.stringify(l3.findings)}`,
  );
});

test("audit #7: a looping nextCursor fails L2 as truncated instead of certifying page 1", async () => {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "looping-cursor-server.js")] },
    { timeoutMs: 3000 },
  );
  const l2 = report.layers.find((l) => l.layer === "L2");
  assert.equal(l2.ok, false, l2.detail);
  assert.match(l2.detail, /pagination could not be completed/);
  assert.equal(report.green, false);
});

// ------------------------------------------------------ audit item #15 ---

test("audit #15: a server ping with a colliding id cannot consume the initialize slot", async () => {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "ping-collision-server.js")] },
    { timeoutMs: 3000 },
  );
  const l2 = report.layers.find((l) => l.layer === "L2");
  assert.equal(l2.ok, true, l2.detail);
  assert.equal(report.green, true);
});

test("audit #15: string response ids resolve pending calls (JSON-RPC allows them)", async () => {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "string-id-server.js")] },
    { timeoutMs: 3000 },
  );
  assert.equal(report.green, true, JSON.stringify(report.layers.map((l) => l.detail)));
});

// ------------------------------------------------------- audit item #6 ---

test("audit #6: JSON-RPC validation rejects malformed frames the old check waved through", () => {
  const { isJsonRpcMessage } = require(path.join(ROOT, "dist", "adapter", "jsonrpc.js"));
  // Valid frames still pass.
  assert.equal(isJsonRpcMessage({ jsonrpc: "2.0", id: 1, result: {} }), true);
  assert.equal(isJsonRpcMessage({ jsonrpc: "2.0", id: "abc", method: "ping" }), true);
  assert.equal(isJsonRpcMessage({ jsonrpc: "2.0", method: "notifications/x" }), true);
  assert.equal(
    isJsonRpcMessage({ jsonrpc: "2.0", id: null, error: { code: -1, message: "x" } }),
    true,
  );
  // The malformed zoo from the audit.
  assert.equal(isJsonRpcMessage({ jsonrpc: "2.0", id: false }), false);
  assert.equal(isJsonRpcMessage({ jsonrpc: "2.0", result: {} }), false);
  assert.equal(
    isJsonRpcMessage({ jsonrpc: "2.0", id: 1, result: {}, error: { code: 1, message: "x" } }),
    false,
  );
  assert.equal(isJsonRpcMessage({ jsonrpc: "2.0", id: 1, error: "boom" }), false);
  assert.equal(
    isJsonRpcMessage({ jsonrpc: "2.0", id: 1, error: { code: "1", message: "x" } }),
    false,
  );
  assert.equal(isJsonRpcMessage({ jsonrpc: "2.0", id: {}, method: "ping" }), false);
  assert.equal(isJsonRpcMessage({ jsonrpc: "2.0", id: 1, result: null, method: "x" }), false);
});

test("audit #6: a malformed frame on stdout fails L1 (and the strict profile)", async () => {
  const { getProfile } = require(path.join(ROOT, "dist", "profiles", "index.js"));
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "malformed-frame-server.js")] },
    { timeoutMs: 3000, profiles: [getProfile("strict")] },
  );
  const l1 = report.layers.find((l) => l.layer === "L1");
  assert.equal(l1.ok, false, l1.detail);
  const l5 = report.layers.find((l) => l.layer === "L5");
  const strict = l5.profiles.results.find((r) => r.profile === "strict");
  assert.equal(strict.ok, false);
  assert.equal(strict.decidedBy, "stdoutTolerance");
});

// ------------------------------------------------------ audit item #16 ---

test("audit #16: a resources-only server (no tools capability) is GREEN with zero tools", async () => {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "resources-only-server.js")] },
    { timeoutMs: 3000 },
  );
  const l2 = report.layers.find((l) => l.layer === "L2");
  assert.equal(l2.ok, true, l2.detail);
  assert.match(l2.detail, /no tools capability/);
  assert.equal(report.green, true);
});

// ------------------------------------------------------ audit item #14 ---

test("audit #14: the adapter offers and accepts the current protocol revision", () => {
  const adapter = require(path.join(ROOT, "dist", "adapter", "index.js"));
  assert.equal(adapter.OFFERED_PROTOCOL_VERSION, "2026-07-28");
  assert.ok(adapter.ACCEPTED_PROTOCOL_VERSIONS.includes("2026-07-28"));
  assert.ok(adapter.ACCEPTED_PROTOCOL_VERSIONS.includes("2025-11-25"));
  assert.ok(adapter.ACCEPTED_PROTOCOL_VERSIONS.includes("2025-06-18"));
  const { getProfile } = require(path.join(ROOT, "dist", "profiles", "index.js"));
  assert.deepEqual(getProfile("strict").rules.acceptedProtocolVersions, ["2026-07-28"]);
});

// ------------------------------------------------------- audit item #8 ---

test("audit #8: a tools/call result of null is call-failed, never fabricated into a pass", async () => {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "null-result-server.js")] },
    { timeoutMs: 3000, eval: { provider: new FakeProvider({ mode: "auto" }) } },
  );
  const l4 = report.layers.find((l) => l.layer === "L4");
  assert.equal(l4.ok, false);
  const tool = l4.eval.tools[0];
  assert.equal(tool.verdict, "call-failed");
  const callEvent = tool.transcript.find((e) => e.kind === "tool-call");
  assert.match(callEvent.result, /invalid tools\/call result: null/);
  assert.equal(report.green, false);
});

// ------------------------------------------------------- audit item #9 ---

test("audit #9: --max-tools caps REAL executions server-side, and other tools are refused", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugpass-m5-"));
  const callsFile = path.join(dir, "calls");
  let refusal = null;
  const greedyProvider = {
    id: "greedy",
    model: "greedy-1",
    async runToolLoop(req) {
      for (let i = 0; i < 10; i++) {
        await req.execute({ name: "get_weather", arguments: { city: "Honolulu" } });
      }
      refusal = await req.execute({ name: "some_other_tool", arguments: {} });
      return { turnsUsed: 1, stopReason: "final", finalText: "done" };
    },
  };
  const report = await runCheck(
    {
      command: NODE,
      args: [path.join(ZOO, "counting-server.js")],
      env: { PLUGPASS_CALLS_FILE: callsFile },
    },
    { timeoutMs: 3000, eval: { provider: greedyProvider, maxTools: 3 } },
  );
  const seen = fs.readFileSync(callsFile, "utf8").trim().split("\n");
  assert.equal(seen.length, 3, `the server must see exactly the capped 3 executions, saw: ${seen.join(",")}`);
  assert.ok(seen.every((n) => n === "get_weather"));
  assert.ok(refusal && refusal.isError, "the cross-tool call must be refused");
  assert.match(refusal.text, /refused to execute/);
  const l4 = report.layers.find((l) => l.layer === "L4");
  assert.equal(l4.eval.tools[0].verdict, "called-ok");
});

// ------------------------------------------------------ audit item #11 ---

test("audit #11: a server that accepts the deliberately bad call FAILS L4", async () => {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "non-validating-server.js")] },
    { timeoutMs: 3000, eval: { provider: new FakeProvider({ mode: "auto" }) } },
  );
  const l4 = report.layers.find((l) => l.layer === "L4");
  assert.equal(l4.eval.tools[0].probeVerdict, "accepted-bad-input");
  assert.equal(l4.ok, false);
  assert.equal(report.green, false);
});

// ------------------------------------------------------ audit item #23 ---

test("audit #23: the error probe never fires at a destructiveHint tool", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugpass-m5-"));
  const callsFile = path.join(dir, "calls");
  const report = await runCheck(
    {
      command: NODE,
      args: [path.join(ZOO, "destructive-server.js")],
      env: { PLUGPASS_CALLS_FILE: callsFile },
    },
    { timeoutMs: 3000, eval: { provider: new FakeProvider({ mode: "auto" }) } },
  );
  const l4 = report.layers.find((l) => l.layer === "L4");
  const tool = l4.eval.tools[0];
  assert.equal(tool.probeVerdict, "not-probed");
  assert.match(tool.probeDetail, /destructiveHint/);
  // Run 2 synthesis #3 extended this guard to the happy path: the
  // verdict is now skipped-destructive and NO call reaches the server
  // (the calls file is never even created). The dedicated fix-3 test
  // lives in plugpass-m9.test.js.
  assert.equal(tool.verdict, "skipped-destructive");
  const calls = fs.existsSync(callsFile)
    ? fs.readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean)
    : [];
  assert.equal(calls.length, 0, "no call may reach a destructive tool during the eval");
});

// ------------------------------------------------------ audit item #24 ---

test("audit #24: L3 schema fixes — root type, duplicate required, $ref, boolean schemas, nullable anyOf, described letters, depth", () => {
  const { evaluateL3 } = require(path.join(ROOT, "dist", "layers", "l3-schema.js"));
  const tool = (inputSchema) => ({
    name: "t",
    description: "A tool that does a specific thing for testing purposes.",
    inputSchema,
  });
  const kinds = (schema) =>
    evaluateL3([tool(schema)]).findings.map((f) => `${f.kind}:${f.message}`);

  // Root type must be "object".
  assert.ok(
    kinds({ type: "array", properties: {} }).some((k) => k.includes("inputSchema.type")),
  );
  // Duplicate required entries.
  assert.ok(
    kinds({
      type: "object",
      properties: { city: { type: "string", description: "City" } },
      required: ["city", "city"],
    }).some((k) => k.includes("more than once")),
  );
  // Dangling $ref fails; resolving and recursive $refs pass.
  assert.ok(
    kinds({
      type: "object",
      properties: { a: { $ref: "#/$defs/nope", description: "A" } },
    }).some((k) => k.includes("does not resolve")),
  );
  const refOk = kinds({
    type: "object",
    properties: { node: { $ref: "#/$defs/node", description: "Root node" } },
    $defs: {
      node: {
        type: "object",
        properties: { child: { $ref: "#/$defs/node", description: "Child node" } },
      },
    },
  });
  assert.ok(!refOk.some((k) => k.startsWith("invalid-json-schema")), refOk.join(" | "));
  // Boolean schemas are valid (items: true).
  const boolOk = kinds({
    type: "object",
    properties: { tags: { type: "array", items: true, description: "Tags" } },
  });
  assert.ok(!boolOk.some((k) => k.startsWith("invalid-json-schema")), boolOk.join(" | "));
  // Nullable anyOf is not soup; a real 4-branch anyOf still is.
  const nullable = evaluateL3([
    tool({
      type: "object",
      properties: {
        when: { anyOf: [{ type: "string" }, { type: "null" }], description: "When" },
      },
    }),
  ]);
  assert.ok(!nullable.findings.some((f) => f.kind === "anyof-soup"));
  const soup = evaluateL3([
    tool({
      type: "object",
      properties: {
        v: {
          anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "integer" }],
          description: "V",
        },
      },
    }),
  ]);
  assert.ok(soup.findings.some((f) => f.kind === "anyof-soup"));
  // Described single-letter params are fine; undescribed ones are not.
  const letters = evaluateL3([
    tool({
      type: "object",
      properties: {
        x: { type: "number", description: "X coordinate in metres" },
        y: { type: "number", description: "Y coordinate in metres" },
        z: { type: "number" },
      },
    }),
  ]);
  const singleLetters = letters.findings.filter(
    (f) => f.kind === "single-letter-parameter",
  );
  assert.equal(singleLetters.length, 1);
  assert.equal(singleLetters[0].parameter, "z");
  // Depth counts nesting below the root: 4 nested levels pass, 5 fail.
  const nest = (levels) => {
    let inner = { type: "object", properties: {} };
    for (let i = 0; i < levels; i++) {
      inner = {
        type: "object",
        properties: { a: { ...inner, description: "Nested level" } },
      };
    }
    return inner;
  };
  assert.ok(
    !evaluateL3([tool(nest(4))]).findings.some((f) => f.kind === "pathological-nesting"),
  );
  assert.ok(
    evaluateL3([tool(nest(5))]).findings.some((f) => f.kind === "pathological-nesting"),
  );
});

test("audit #24: a null entry in tools/list does not crash L3 or the profile judge", async () => {
  const { getProfile } = require(path.join(ROOT, "dist", "profiles", "index.js"));
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "null-tool-server.js")] },
    { timeoutMs: 3000, profiles: [getProfile("strict")] },
  );
  const l3 = report.layers.find((l) => l.layer === "L3");
  assert.ok(l3.findings.some((f) => f.kind === "missing-tool-name"));
  const l5 = report.layers.find((l) => l.layer === "L5");
  const strict = l5.profiles.results.find((r) => r.profile === "strict");
  assert.equal(strict.ok, false);
  assert.ok(
    strict.findings.some(
      (f) => f.rule === "requireToolDescriptions" && /no name/.test(f.message),
    ),
    `expected an unnamed-tool finding, got: ${JSON.stringify(strict.findings)}`,
  );
});

// ------------------------------------------------------ audit item #26 ---

test("audit #26: provider error excerpts redact the API key the API echoed back", async () => {
  const { postJson, ProviderError } = require(path.join(ROOT, "dist", "models", "provider.js"));
  const srv = await startHttpServer((req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "invalid key sk-secret-123456 provided" }));
  });
  try {
    await assert.rejects(
      postJson("test", srv.url, { "x-api-key": "sk-secret-123456" }, {}),
      (err) => {
        assert.ok(err instanceof ProviderError);
        assert.ok(!err.message.includes("sk-secret-123456"), err.message);
        assert.ok(err.message.includes("[redacted]"), err.message);
        return true;
      },
    );
  } finally {
    srv.server.closeAllConnections?.();
    srv.server.close();
  }
});

// ------------------------------------------------------ audit item #29 ---

test("audit #29: --timeout above the timer ceiling is rejected instead of silently clamped", () => {
  const res = runCli(["check", "--timeout", "3000000000", "--", NODE, "-e", ""]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /--timeout/);
});

test("audit #29: an inner -- after the command starts reaches the server verbatim", () => {
  const res = runCli([
    "check", "--", NODE, path.join(ZOO, "argv-server.js"), "--", "hello",
  ]);
  assert.ok(
    res.stdout.includes("argv: -- hello"),
    `the server should have received its -- argument; report says:\n${res.stdout}`,
  );
});

test("audit #29: --config expands a leading ~", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "plugpass-home-"));
  const cfg = {
    mcpServers: {
      good: { command: NODE, args: [path.join(ZOO, "good-server.js")] },
    },
  };
  fs.writeFileSync(path.join(home, "plugcfg.json"), JSON.stringify(cfg));
  const res = spawnSync(NODE, [CLI, "check", "--config", "~/plugcfg.json"], {
    encoding: "utf8",
    timeout: 60000,
    env: { ...process.env, HOME: home },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /1\/1 servers green/);
});

// ------------------------------------------------------ audit item #28 ---

test("audit #28: config strictness — non-string args/env are errors, read failures are named honestly", () => {
  const badArgs = writeTempConfig({
    bad: { command: "node", args: [123] },
  });
  const r1 = runCli(["check", "--config", badArgs]);
  assert.equal(r1.status, 2);
  assert.match(r1.stderr, /"args" that is not an array of strings/);

  const badEnv = writeTempConfig({
    bad: { command: "node", env: { N: 5 } },
  });
  const r2 = runCli(["check", "--config", badEnv]);
  assert.equal(r2.status, 2);
  assert.match(r2.stderr, /"env" that is not an object of string values/);

  const r3 = runCli(["check", "--config", os.tmpdir()]);
  assert.equal(r3.status, 2);
  assert.match(r3.stderr, /could not read config file/);
});

// ------------------------------------------------------ audit item #35 ---

test("audit #35: URL entries in a config are checked as URL targets, not dropped", async () => {
  const fx = await startHttpFixture("healthy-auth-server.js");
  try {
    const cfgPath = writeTempConfig({
      remote: { url: fx.url },
      local: { command: NODE, args: [path.join(ZOO, "good-server.js")] },
    });
    const res = runCli(["check", "--json", "--config", cfgPath]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.green, true);
    assert.equal(parsed.servers.length, 2);
    const remote = parsed.servers.find((s) => s.target && s.target.name === "remote");
    assert.ok(remote, "the URL entry must appear in the report");
    assert.equal(remote.target.url, fx.url);
    assert.equal(remote.green, true);
  } finally {
    fx.child.kill("SIGKILL");
  }
});
