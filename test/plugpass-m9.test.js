// Plugpass M9 test suite: the 0.1.3 fix round (Ricommit Run 2 synthesis).
// Each test names the synthesis finding it covers. Conventions match the
// earlier suites: CLI-level tests spawn dist/cli.js; in-process tests
// drive runCheck / runUrlCheck / the layer evaluators directly. HTTP
// fixtures are in-process node:http servers on 127.0.0.1 ephemeral
// ports — no external network.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "dist", "cli.js");
const ZOO = path.join(ROOT, "fixtures", "zoo");
const NODE = process.execPath;

const { runCheck, runUrlCheck } = require(path.join(ROOT, "dist", "check.js"));
const { FakeProvider } = require(path.join(ROOT, "test", "fake-provider.js"));

function runCli(args, opts = {}) {
  const res = spawnSync(NODE, [CLI, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    cwd: ROOT,
    ...opts,
  });
  assert.notEqual(res.status, null, `CLI did not exit (error: ${res.error})`);
  return res;
}

function checkFixture(fixture, extra = []) {
  return runCli(["check", "--timeout", "5000", ...extra, "--", NODE, path.join(ZOO, fixture)]);
}

/** Start an in-process HTTP server; resolves {server, url, origin} for /mcp. */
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

// ------------------------------------------------------------- fix 1 ------
// Synthesis finding 1 (owner-decided): protocol 2024-11-05 must be
// accepted at L2 with the legacy revision disclosed, not failed.

test("fix 1: a server negotiating protocol 2024-11-05 passes L2 and reaches GREEN, legacy note disclosed", () => {
  const res = checkFixture("legacy-protocol-server.js", ["--json"]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.green, true);
  assert.equal(parsed.serverInfo.protocolVersion, "2024-11-05");
  const l2 = parsed.layers.find((l) => l.layer === "L2");
  assert.equal(l2.status, "PASS", JSON.stringify(l2));
  assert.match(l2.detail, /legacy protocol revision 2024-11-05 — accepted/);
  assert.match(l2.detail, /prefer 2025-03-26\+/);

  // The note is in the terminal rendering too, not only the JSON.
  const term = checkFixture("legacy-protocol-server.js");
  assert.equal(term.status, 0, term.stdout + term.stderr);
  assert.match(term.stdout, /L2 handshake\s+PASS/);
  assert.ok(term.stdout.includes("legacy protocol revision 2024-11-05"), term.stdout);
  assert.match(term.stdout, /VERDICT: GREEN/);
});

// ------------------------------------------------------------- fix 2 ------
// Synthesis finding 2: the check target URL (userinfo + query) must be
// redacted everywhere it renders — terminal heading and JSON fields.

test("fix 2: a credential-bearing target URL is redacted in the heading, terminal render and JSON report", async () => {
  const srv = await startHttpServer((req, res) => {
    if (req.method === "POST") {
      res.writeHead(401, { "www-authenticate": "Bearer" });
      res.end();
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  try {
    const raw = `http://user:secretpw@127.0.0.1:${srv.server.address().port}/mcp?key=querysecret`;
    const report = await runUrlCheck(raw, { timeoutMs: 3000 });
    const { renderServerReport } = require(path.join(ROOT, "dist", "report", "render.js"));
    const { renderJsonSingle } = require(path.join(ROOT, "dist", "report", "json.js"));
    const terminal = renderServerReport(report);
    const json = renderJsonSingle(report, "summary");
    for (const [label, text] of [["heading", report.heading], ["terminal", terminal], ["json", json]]) {
      assert.ok(!text.includes("secretpw"), `${label} leaked the URL password: ${text.slice(0, 200)}`);
      assert.ok(!text.includes("querysecret"), `${label} leaked the URL query value: ${text.slice(0, 200)}`);
    }
    assert.ok(report.heading.includes("redacted"), report.heading);
    const parsed = JSON.parse(json);
    assert.equal(parsed.target.url, report.target.url);
    assert.ok(parsed.target.url.includes("redacted"), parsed.target.url);
    assert.ok(!parsed.target.url.includes("secretpw"), parsed.target.url);
    // Node's fetch refuses credential-bearing URLs outright, and its
    // error message embeds the raw URL — that error text reaches the
    // L0/L6 details, so it is part of the leak surface under test.
    const l0 = report.layers.find((l) => l.layer === "L0");
    assert.ok(!l0.detail.includes("secretpw"), l0.detail);
    assert.ok(!l0.detail.includes("querysecret"), l0.detail);
  } finally {
    srv.server.close();
  }
});

test("fix 2: a query-bearing target still checks normally — redaction is display-only", async () => {
  const srv = await startHttpServer((req, res) => {
    if (req.method === "POST") {
      res.writeHead(401, { "www-authenticate": "Bearer" });
      res.end();
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  try {
    const raw = `${srv.url}?key=querysecret`;
    const report = await runUrlCheck(raw, { timeoutMs: 3000 });
    const l0 = report.layers.find((l) => l.layer === "L0");
    assert.equal(l0.ok, true, JSON.stringify(l0));
    assert.ok(!report.heading.includes("querysecret"), report.heading);
    assert.ok(report.heading.includes("key=redacted"), report.heading);
    assert.ok(!report.target.url.includes("querysecret"), report.target.url);
  } finally {
    srv.server.close();
  }
});

// ------------------------------------------------------------- fix 3 ------
// Synthesis finding 3: the L4 happy path must not execute tools
// annotated destructiveHint:true — skip them, visibly, on both paths.

test("fix 3: the eval never executes a destructiveHint tool — skipped on the happy path too, and L4 still passes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugpass-m9-"));
  const callsFile = path.join(dir, "calls");
  const report = await runCheck(
    {
      command: NODE,
      args: [path.join(ZOO, "destructive-server.js")],
      env: { PLUGPASS_CALLS_FILE: callsFile },
    },
    { timeoutMs: 3000, eval: { provider: new FakeProvider({ mode: "auto" }) } },
  );
  const calls = fs.existsSync(callsFile)
    ? fs.readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean)
    : [];
  assert.equal(calls.length, 0, `no tools/call may reach the destructive tool, saw ${calls.length}`);
  const l4 = report.layers.find((l) => l.layer === "L4");
  const tool = l4.eval.tools[0];
  assert.equal(tool.verdict, "skipped-destructive");
  assert.match(tool.reason, /destructiveHint/);
  assert.equal(tool.probeVerdict, "not-probed");
  assert.equal(l4.ok, true, l4.detail);
  assert.match(l4.detail, /destructive tool\(s\) were skipped, not executed/);
  assert.equal(report.green, true);
});

// ------------------------------------------------------------- fix 4 ------
// Synthesis finding 4: when a later successful call decides a tool's
// L4 outcome, earlier failed attempts must be noted in the detail.

test("fix 4: a tool that succeeds only on retry is reported called-ok WITH the earlier failed attempt noted", async () => {
  // A model that retries once after an error, and answers the probe's
  // recovery task with a corrected call.
  const retryingProvider = {
    id: "retrying",
    model: "retrying-1",
    async runToolLoop(req) {
      const tool = req.tools[0];
      if (req.user.includes("Server error:")) {
        await req.execute({ name: tool.name, arguments: { city: "Honolulu" } });
        return { turnsUsed: 1, stopReason: "final", finalText: "recovered" };
      }
      const first = await req.execute({ name: tool.name, arguments: { city: "Honolulu" } });
      if (first.isError) {
        await req.execute({ name: tool.name, arguments: { city: "Honolulu" } });
      }
      return { turnsUsed: 2, stopReason: "final", finalText: "done" };
    },
  };
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "flaky-server.js")] },
    { timeoutMs: 3000, eval: { provider: retryingProvider } },
  );
  const l4 = report.layers.find((l) => l.layer === "L4");
  const tool = l4.eval.tools[0];
  assert.equal(tool.verdict, "called-ok");
  assert.match(tool.reason, /1 earlier attempt\(s\) for this tool failed before the successful call/);
  assert.match(l4.detail, /earlier attempt\(s\) for this tool failed/);
  assert.equal(tool.probeVerdict, "recovery-ok");
  assert.equal(l4.ok, true, l4.detail);
});

test("fix 4: a first-try success carries NO earlier-attempt note", async () => {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "good-server.js")] },
    { timeoutMs: 3000, eval: { provider: new FakeProvider({ mode: "auto" }) } },
  );
  const l4 = report.layers.find((l) => l.layer === "L4");
  const tool = l4.eval.tools[0];
  assert.equal(tool.verdict, "called-ok");
  assert.ok(!/earlier attempt/.test(tool.reason), tool.reason);
});

// ------------------------------------------------------------- fix 5 ------
// Synthesis finding 5: the catalog recheck comparison must be
// key-order insensitive and must not let duplicate tool names
// overwrite each other.

test("fix 5: a catalog re-serialized with different key order is NOT a change — server stays GREEN", () => {
  const res = checkFixture("key-order-catalog-server.js", ["--json"]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.green, true);
  const l2 = parsed.layers.find((l) => l.layer === "L2");
  assert.equal(l2.status, "PASS", JSON.stringify(l2));
  assert.ok(!/catalog changed/.test(l2.detail), l2.detail);
});

test("fix 5: a change to one of two same-named tools IS caught by the recheck (no Map collapse)", () => {
  const res = checkFixture("dup-catalog-change-server.js", ["--only", "L2"]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L2 handshake\s+FAIL/);
  assert.ok(res.stdout.includes("catalog changed between two lists"), res.stdout);
  assert.ok(res.stdout.includes("get_weather"), res.stdout);
});

// ------------------------------------------------------------- fix 6 ------
// Synthesis finding 6: a tool whose `required` names a property
// absent from `properties` gets an L3 finding.

test("fix 6: required naming an undeclared property FAILs L3; declared required and composed schemas pass", () => {
  const { evaluateL3 } = require(path.join(ROOT, "dist", "layers", "l3-schema.js"));
  const tool = (inputSchema) => ({
    name: "t",
    description: "A tool that does a specific thing for testing purposes.",
    inputSchema,
  });
  const ghost = evaluateL3([
    tool({
      type: "object",
      properties: { city: { type: "string", description: "City name" } },
      required: ["city", "country"],
    }),
  ]);
  assert.equal(ghost.ok, false);
  const hits = ghost.findings.filter(
    (f) => f.kind === "invalid-json-schema" && /required lists "country"/.test(f.message),
  );
  assert.equal(hits.length, 1, JSON.stringify(ghost.findings));

  // Nested objects are cross-checked too.
  const nested = evaluateL3([
    tool({
      type: "object",
      properties: {
        where: {
          type: "object",
          description: "Place to look up",
          properties: { city: { type: "string", description: "City name" } },
          required: ["zip"],
        },
      },
    }),
  ]);
  assert.ok(
    nested.findings.some((f) => /required lists "zip"/.test(f.message)),
    JSON.stringify(nested.findings),
  );

  // Declared required entries pass, and a schema with no properties
  // object to compare against is not second-guessed.
  const declared = evaluateL3([
    tool({
      type: "object",
      properties: { city: { type: "string", description: "City name" } },
      required: ["city"],
    }),
  ]);
  assert.ok(!declared.findings.some((f) => /required lists/.test(f.message)), JSON.stringify(declared.findings));
  const composed = evaluateL3([
    tool({ type: "object", allOf: [{ type: "object", properties: { city: { type: "string", description: "City" } } }], required: ["city"] }),
  ]);
  assert.ok(!composed.findings.some((f) => /required lists/.test(f.message)), JSON.stringify(composed.findings));
});

// ------------------------------------------------------------- fix 7 ------
// Synthesis finding 7: profile-replay server-output quotes and
// describeError-derived detail text (L2/L5) must pass the redactor.

const RAW_SECRET_SHAPE = /\bsk-(?!\[redacted\])[A-Za-z0-9_-]{4,}|Bearer\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]{8,}/;

test("fix 7: a server error message carrying credential shapes is redacted in L2 detail and L5 findings", async () => {
  const { getProfile } = require(path.join(ROOT, "dist", "profiles", "index.js"));
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "secret-handshake-error-server.js")] },
    { timeoutMs: 3000, profiles: [getProfile("strict")] },
  );
  const l2 = report.layers.find((l) => l.layer === "L2");
  assert.equal(l2.ok, false);
  assert.ok(!RAW_SECRET_SHAPE.test(l2.detail), l2.detail);
  assert.ok(l2.detail.includes("Bearer [redacted]"), l2.detail);
  assert.ok(l2.detail.includes("sk-[redacted]"), l2.detail);

  const l5 = report.layers.find((l) => l.layer === "L5");
  const strict = l5.profiles.results.find((r) => r.profile === "strict");
  assert.equal(strict.ok, false);
  assert.ok(!RAW_SECRET_SHAPE.test(strict.detail), strict.detail);
  assert.ok(strict.detail.includes("Bearer [redacted]"), strict.detail);
  for (const f of strict.findings) {
    assert.ok(!RAW_SECRET_SHAPE.test(f.message), f.message);
  }
});

test("fix 7: profile replay redacts credential shapes in quoted stdout lines and quoted stderr", async () => {
  const { getProfile } = require(path.join(ROOT, "dist", "profiles", "index.js"));
  // stdout quote: the stdoutTolerance finding quotes the first offender.
  const polluted = await runCheck(
    { command: NODE, args: [path.join(ZOO, "secret-polluter-server.js")] },
    { timeoutMs: 3000, profiles: [getProfile("strict")] },
  );
  const l5a = polluted.layers.find((l) => l.layer === "L5");
  const strictA = l5a.profiles.results.find((r) => r.profile === "strict");
  const stdoutFinding = strictA.findings.find((f) => f.rule === "stdoutTolerance");
  assert.ok(stdoutFinding, JSON.stringify(strictA.findings));
  assert.ok(!RAW_SECRET_SHAPE.test(stdoutFinding.message), stdoutFinding.message);
  assert.ok(stdoutFinding.message.includes("Bearer [redacted]"), stdoutFinding.message);

  // stderr quote: the launch finding quotes the first stderr line.
  const crashed = await runCheck(
    { command: NODE, args: [path.join(ZOO, "secret-crasher.js")] },
    { timeoutMs: 3000, profiles: [getProfile("strict")] },
  );
  const l5b = crashed.layers.find((l) => l.layer === "L5");
  const strictB = l5b.profiles.results.find((r) => r.profile === "strict");
  assert.equal(strictB.ok, false);
  assert.ok(!RAW_SECRET_SHAPE.test(strictB.detail), strictB.detail);
  assert.ok(strictB.detail.includes("[redacted]"), strictB.detail);
});

// ------------------------------------------------------------- fix 8 ------
// Synthesis finding 8: fetchBounded's timeout is ONE deadline across
// the whole redirect chain, not a fresh budget per hop.

test("fix 8: a slow redirect chain is bounded by ONE deadline, not a fresh budget per hop", async () => {
  const { probeUrlTarget } = require(path.join(ROOT, "dist", "layers", "l6-auth.js"));
  const HOPS = 5;
  const DELAY_MS = 300;
  const srv = await startHttpServer((req, res) => {
    const m = /^\/hop\/(\d+)$/.exec(req.url || "");
    const n = m ? Number(m[1]) : 0;
    setTimeout(() => {
      if (n < HOPS) {
        res.writeHead(302, { location: `/hop/${n + 1}` });
        res.end();
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", result: {} }));
      }
    }, DELAY_MS);
  });
  try {
    // Per-hop budgeting would take 6 × 300ms ≈ 1800ms and complete;
    // one shared 800ms deadline must cut the chain off mid-flight.
    const probe = await probeUrlTarget(`${srv.origin}/hop/0`, 800);
    assert.equal(probe.reachable, false, JSON.stringify(probe));
    assert.match(probe.error || "", /timed out/);
    assert.ok(
      probe.elapsedMs < (HOPS + 1) * DELAY_MS - 300,
      `chain ran ${probe.elapsedMs}ms — the budget was not shared across hops`,
    );
  } finally {
    srv.server.close();
  }
});

// ------------------------------------------------------------- fix 9 ------
// Synthesis finding 9: when a well-known candidate returns JSON that
// fails the identity checks, the walk continues to the remaining
// candidate URLs instead of stopping.

function fix9Handler(origin, rootDoc, suffixedDoc) {
  return (req, res) => {
    const json = (doc) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(doc));
    };
    if (req.url === "/mcp") {
      res.writeHead(401, { "www-authenticate": "Bearer" });
      res.end();
      return;
    }
    if (req.url === "/.well-known/oauth-protected-resource") return json(rootDoc);
    if (req.url === "/.well-known/oauth-protected-resource/mcp") return json(suffixedDoc);
    if (req.url === "/.well-known/oauth-authorization-server") {
      return json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        code_challenge_methods_supported: ["S256"],
      });
    }
    res.writeHead(404);
    res.end();
  };
}

test("fix 9: an unrelated JSON document at the root well-known path falls through to the path-suffixed document", async () => {
  let srv;
  srv = await startHttpServer((req, res) =>
    fix9Handler(
      srv.origin,
      { status: "ok" }, // unrelated object: no authorization_servers
      { resource: `${srv.origin}/mcp`, authorization_servers: [srv.origin] },
    )(req, res),
  );
  try {
    const report = await runUrlCheck(srv.url, { timeoutMs: 3000 });
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.equal(l6.auth.outcome, "chain-ok", JSON.stringify(l6, null, 2));
    assert.equal(report.green, true);
    assert.ok(
      l6.auth.steps[0].detail.includes("/.well-known/oauth-protected-resource/mcp"),
      l6.auth.steps[0].detail,
    );
  } finally {
    srv.server.close();
  }
});

test("fix 9: when EVERY candidate fails the identity checks, step 1 still fails with the first rejection", async () => {
  let srv;
  srv = await startHttpServer((req, res) =>
    fix9Handler(
      srv.origin,
      { resource: `${srv.origin}/someone-else`, authorization_servers: [srv.origin] },
      { resource: `${srv.origin}/another-tenant`, authorization_servers: [srv.origin] },
    )(req, res),
  );
  try {
    const report = await runUrlCheck(srv.url, { timeoutMs: 3000 });
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.equal(l6.ok, false);
    assert.equal(l6.auth.steps[0].ok, false);
    assert.match(l6.auth.steps[0].detail, /different resource/);
    assert.equal(report.green, false);
  } finally {
    srv.server.close();
  }
});

test("fix 1: a current-revision server gets NO legacy note", () => {
  const res = checkFixture("good-server.js", ["--json"]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  const l2 = parsed.layers.find((l) => l.layer === "L2");
  assert.equal(l2.status, "PASS");
  assert.ok(!/legacy protocol revision/.test(l2.detail), l2.detail);
});
