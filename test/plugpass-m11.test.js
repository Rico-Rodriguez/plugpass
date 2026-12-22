// Plugpass M11 test suite: the 0.1.5 audit fixes.
// Two audits landed on 0.1.4 — an internal adversarial pass (Kamal's
// three points K1–K3, confirmed, plus findings F1–F11) and an external
// ChatGPT pass (C01–C02, H01–H19, mediums/lows). Every CONFIRMED
// defect fixed in 0.1.5 has a regression test here; the triage with
// per-finding verdicts lives in the audit packet (TRIAGE.md).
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

const { runCheck } = require(path.join(ROOT, "dist", "check.js"));
const { FakeProvider } = require("./fake-provider.js");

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

// ------------------------------------------------------------ K2 ------
// The resolved spawn target is computed (all platforms) and reported.

test("K2: resolveSpawnPlan computes the POSIX resolved target for the report", () => {
  const { resolveSpawnPlan } = require(path.join(ROOT, "dist", "session.js"));
  const plan = resolveSpawnPlan("node", ["server.js"], {
    platform: "linux",
    env: { PATH: "/usr/bin:/bin" },
    fileExists: (p) => p === "/usr/bin/node",
  });
  assert.equal(plan.command, "node", "spawn still gets the bare command");
  assert.equal(plan.resolvedTarget, "/usr/bin/node");
  assert.equal(plan.resolvedViaPath, true);
});

test("K1/K2/C01/C02: describeSpawn names the target, the PATH, and the spawn warnings", () => {
  const { describeSpawn } = require(path.join(ROOT, "dist", "session.js"));
  // cmd.exe fallback (C01/F5): a shell interprets the line — say so.
  const fallback = describeSpawn(
    {
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "\"x.cmd\""],
      windowsVerbatimArguments: true,
      resolvedVia: "cmd.exe /c (.cmd shim)",
      resolvedTarget: "C:\\tools\\x.cmd",
    },
    { command: "x", args: [] },
    { Path: "C:\\Windows\\System32" },
  );
  assert.match(fallback.text, /Spawned: C:\\tools\\x\.cmd/);
  assert.match(fallback.text, /PATH used: C:\\Windows\\System32/);
  assert.ok(fallback.warnings.some((w) => /cmd\.exe fallback/.test(w) && /%VAR%/.test(w)), fallback.warnings.join(" | "));
  // Interpreter-as-command (C02): plugpass spawns what the config names.
  const interp = describeSpawn(
    { command: "bash", args: ["-c", "run.sh"] },
    { command: "bash", args: ["-c", "run.sh"] },
    { PATH: "/usr/bin" },
  );
  assert.ok(interp.warnings.some((w) => /shell\/script interpreter \(bash\)/.test(w)), interp.warnings.join(" | "));
  // PATH-resolved bare name (K1): the minimal-PATH caveat is stated.
  const viaPath = describeSpawn(
    { command: "node", args: [], resolvedTarget: "/usr/bin/node", resolvedViaPath: true },
    { command: "node", args: [] },
    { PATH: "/usr/bin" },
  );
  assert.ok(viaPath.warnings.some((w) => /minimal PATH/.test(w)), viaPath.warnings.join(" | "));
});

test("K2: a CLI report's L0 names the resolved spawn target", () => {
  const res = checkFixture("good-server.js");
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /L0 launch\s+PASS.*Spawned: /);
  assert.match(res.stdout, /PATH used: /);
});

// ------------------------------------------------------------ H01 -----
// Windows resolver probes resolve against the CHILD's cwd; the child
// env never carries case-variant duplicates; LC_* is an explicit set.

test("H01: the win32 resolver probes the bare-name fallback under the child's cwd", () => {
  const { resolveSpawnPlan } = require(path.join(ROOT, "dist", "session.js"));
  const plan = resolveSpawnPlan("tool", [], {
    platform: "win32",
    env: { Path: "", PATHEXT: ".EXE;.CMD" },
    cwd: "D:\\srv",
    fileExists: (p) => p === "D:\\srv\\tool.exe",
  });
  assert.equal(plan.command, "D:\\srv\\tool.exe");
});

test("H02: buildChildEnv passes only known LC_* names", () => {
  const { buildChildEnv } = require(path.join(ROOT, "dist", "session.js"));
  const saved = {};
  for (const k of ["LC_ALL", "LC_FOO_BAR"]) saved[k] = process.env[k];
  try {
    process.env.LC_ALL = "C";
    process.env.LC_FOO_BAR = "nope";
    const env = buildChildEnv({ command: "x", args: [] });
    assert.equal(env.LC_ALL, "C");
    assert.equal(env.LC_FOO_BAR, undefined, "unknown LC_* names do not cross over");
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("H01: buildChildEnv dedupes case-variant keys on win32 only", () => {
  // The inspect-one/run-another mismatch needs a case-insensitive
  // environment block, which only Windows has; on POSIX the two
  // spellings are distinct variables and both pass. The dedupe is
  // implemented behind a process.platform check, so this assertion
  // can only run where it applies.
  if (process.platform !== "win32") return;
  const { buildChildEnv } = require(path.join(ROOT, "dist", "session.js"));
  const saved = {};
  for (const k of ["Path", "PATH"]) saved[k] = process.env[k];
  try {
    delete process.env.Path;
    delete process.env.PATH;
    process.env.Path = "first-wins";
    process.env.PATH = "second-loses";
    const env = buildChildEnv({ command: "x", args: [] });
    const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === "path");
    assert.deepEqual(pathKeys, ["Path"], "exactly one PATH spelling reaches the child");
    assert.equal(env.Path, "first-wins");
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

// ------------------------------------------------------------ F3 ------
// A >1 MiB single-line tools/list response is legitimate traffic.

test("F3: a tools/list response larger than 1 MiB on one line passes cleanly", () => {
  const res = checkFixture("big-catalog-server.js");
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /L2 handshake\s+PASS.*700 tool\(s\)/);
  assert.match(res.stdout, /L1 stream\s+PASS/);
});

// ------------------------------------------------------------ K3 ------
// First-call pollution: disclosed by the default run, caught by eval.

test("K3: the default run discloses that no tools/call was issued", () => {
  const res = checkFixture("first-call-polluter-server.js");
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /L1 stream\s+PASS/);
  assert.match(res.stdout, /issued no tools\/call/);
  assert.match(res.stdout, /first tool call is not covered/);
});

test("K3: under --eval the first-call pollution is exercised and L1 FAILs", async () => {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "first-call-polluter-server.js")] },
    { timeoutMs: 5000, eval: { provider: new FakeProvider({ mode: "auto" }) } },
  );
  const l1 = report.layers.find((l) => l.layer === "L1");
  assert.equal(l1.ok, false, l1.detail);
  assert.match(l1.detail, /lazy logger initialized/);
});

// ------------------------------------------------------------ H08 -----
// A silent live server must not pass --only L1.

test("H08: --only L1 on a silent live server is NOT GREEN", () => {
  const res = runCli(["check", "--timeout", "3000", "--only", "L1", "--", NODE, path.join(ZOO, "silent-hanger.js")]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L1 stream\s+FAIL/);
  assert.match(res.stdout, /never answered the handshake/);
});

// ------------------------------------------------------------ F9 ------
// capabilities.tools present but not an object is malformed.

test("F9: capabilities {tools: true} fails L2 as an invalid initialize result", () => {
  const res = checkFixture("bad-capabilities-server.js");
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L2 handshake\s+FAIL/);
  assert.match(res.stdout, /capabilities\.tools/);
});

// ------------------------------------------------------------ F1 ------
// Config-declared secrets never reach the report, in any field.

test("F1: a secret from the target's env block is scrubbed from the whole report", async () => {
  const SECRET = "hunter2-secret-value-015";
  const report = await runCheck(
    {
      command: NODE,
      args: [path.join(ZOO, "env-secret-server.js"), SECRET],
      env: { PLUGPASS_TEST_SECRET: SECRET },
    },
    { timeoutMs: 5000 },
  );
  const everything = JSON.stringify(report);
  assert.ok(!everything.includes(SECRET), "the secret leaked into the report");
  assert.ok(report.stderr && report.stderr.includes("[redacted]"), report.stderr);
  assert.ok(!report.heading.includes(SECRET), report.heading);
  assert.ok(!report.target.args.includes(SECRET), JSON.stringify(report.target.args));
});

// ------------------------------------------------------------ H12 -----
// The wrong-type probe fires only at tools annotated non-destructive.

test("H12: an unannotated tool whose only probe is a wrong-type call is not probed", async () => {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "unannotated-probe-server.js")] },
    { timeoutMs: 5000, eval: { provider: new FakeProvider({ mode: "auto" }) } },
  );
  const l4 = report.layers.find((l) => l.layer === "L4");
  const tool = l4.eval.tools[0];
  assert.equal(tool.probeVerdict, "not-probed", tool.probeDetail);
  assert.match(tool.probeDetail, /no annotations/);
});

test("H12: the same tool annotated destructiveHint:false IS probed", async () => {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "object-probe-server.js")] },
    { timeoutMs: 5000, eval: { provider: new FakeProvider({ mode: "auto" }) } },
  );
  const l4 = report.layers.find((l) => l.layer === "L4");
  const tool = l4.eval.tools[0];
  assert.notEqual(tool.probeVerdict, "not-probed", tool.probeDetail);
});

test("F4: the L4 detail names the tools that were executed for real", async () => {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "good-server.js")] },
    { timeoutMs: 5000, eval: { provider: new FakeProvider({ mode: "auto" }) } },
  );
  const l4 = report.layers.find((l) => l.layer === "L4");
  assert.match(l4.detail, /Tools executed for real during the eval: get_weather/);
});

// ------------------------------------------------- null tool in eval --
// A literal null entry in tools/list must not crash the eval.

test("eval: a null tools/list entry does not abort the eval", async () => {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "null-tool-server.js")] },
    { timeoutMs: 5000, eval: { provider: new FakeProvider({ mode: "auto" }) } },
  );
  const l4 = report.layers.find((l) => l.layer === "L4");
  assert.ok(l4.eval, "the eval produced data");
  assert.equal(l4.eval.tools.length, 1, "only the real tool is evaluated");
  assert.equal(l4.eval.tools[0].tool, "get_weather");
});

// ------------------------------------------------ budget attribution --
// A failure caused by the execution budget is not the server's.

test("eval: budget exhaustion mid-tool is reported as not-evaluated, not a server failure", async () => {
  const { evaluateL4 } = require(path.join(ROOT, "dist", "layers", "l4-eval.js"));
  const failingAdapter = {
    callTool: async () => ({ status: "ok", isError: true, text: "nope", result: {} }),
  };
  const stubbornProvider = {
    id: "stub",
    model: "stub",
    async runToolLoop(req) {
      // Call three times: two real (budget 2), the third is refused by
      // plugpass itself — the failure that follows is the budget's.
      await req.execute({ name: "do_thing", arguments: {} });
      await req.execute({ name: "do_thing", arguments: {} });
      await req.execute({ name: "do_thing", arguments: {} });
      return { turnsUsed: 1, stopReason: "final" };
    },
  };
  const tools = [
    {
      name: "do_thing",
      description: "Do the thing the user asked for, completely and correctly.",
      inputSchema: { type: "object", properties: {} },
    },
  ];
  const result = await evaluateL4(tools, failingAdapter, {
    provider: stubbornProvider,
    timeoutMs: 1000,
    maxTools: 2,
  });
  assert.equal(result.eval.tools[0].verdict, "not-evaluated", result.eval.tools[0].reason);
  assert.match(result.eval.tools[0].reason, /budget/);
});

// ------------------------------------------------------------ F7 ------
// Profiles judge the same dropped-line evidence L1 judges.

test("F7: strict profile fails on pollution beyond the retention cap, like L1", async () => {
  const { getProfile } = require(path.join(ROOT, "dist", "profiles", "index.js"));
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "flood-polluter-server.js")] },
    { timeoutMs: 5000, profiles: [getProfile("strict")] },
  );
  const l5 = report.layers.find((l) => l.layer === "L5");
  const strict = l5.profiles.results[0];
  assert.equal(strict.ok, false, strict.detail);
  const finding = strict.findings.find((f) => f.rule === "stdoutTolerance");
  assert.ok(finding && /beyond the retention cap/.test(finding.message), JSON.stringify(strict.findings));
});

// ------------------------------------------------------------ F11 -----
// The L3 parameter judge follows $ref.

test("F11: a $ref'd parameter is judged by the referenced description", () => {
  const { evaluateL3 } = require(path.join(ROOT, "dist", "layers", "l3-schema.js"));
  const tools = [
    {
      name: "lookup",
      description: "Look something up in the catalog by its options.",
      inputSchema: {
        type: "object",
        $defs: {
          opts: {
            type: "object",
            description: "The lookup options object",
            properties: {
              mode: { type: "string" }, // no description — a real finding, one level down the ref
            },
          },
        },
        properties: {
          options: { $ref: "#/$defs/opts" },
        },
        required: ["options"],
      },
    },
  ];
  const result = evaluateL3(tools);
  const forOptions = result.findings.filter((f) => f.parameter === "options");
  assert.equal(forOptions.length, 0, JSON.stringify(forOptions));
  const forMode = result.findings.filter((f) => f.parameter === "mode");
  assert.equal(forMode.length, 1, JSON.stringify(result.findings));
  assert.match(forMode[0].message, /options\.mode/);
});

// ------------------------------------------------------------ F10 -----
// Teardown-window output: excluded from judgement, disclosed in size.

test("F10: shutdown output is not judged, and the exclusion is disclosed", async () => {
  // The non-judgement half is deterministic: the banner is teardown
  // noise and L1 passes with the server GREEN on every run. The
  // disclosure half depends on the fixture child being scheduled to
  // run its SIGTERM handler inside dispose's kill window — a
  // process-scheduling race in the FIXTURE, not in the code under
  // test — so the disclosure is asserted on any of up to 3 runs
  // (observed rate: ~11 of 12 runs disclose).
  let disclosed = false;
  for (let attempt = 0; attempt < 3 && !disclosed; attempt++) {
    const report = await runCheck(
      { command: NODE, args: [path.join(ZOO, "shutdown-banner-server.js")] },
      { timeoutMs: 5000 },
    );
    const l1 = report.layers.find((l) => l.layer === "L1");
    assert.equal(l1.ok, true, l1.detail);
    assert.equal(report.green, true);
    if (/were not judged/.test(l1.detail)) disclosed = true;
  }
  assert.ok(disclosed, "no run disclosed the teardown exclusion in L1's detail");
});

// -------------------------------------------------- filtered verdict --
// A filtered GREEN names its selection; it never says "all layers".

test("filtered runs: the verdict names the selection", () => {
  const res = runCli(["check", "--timeout", "5000", "--only", "L0,L1", "--", NODE, path.join(ZOO, "good-server.js")]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(res.stdout.includes("VERDICT: GREEN — all checked layers pass (ran only: L0, L1"), res.stdout);
  assert.ok(!res.stdout.includes("VERDICT: GREEN — all layers pass"), res.stdout);
});

// --------------------------------------------------- terminal escapes --
// Server-supplied strings cannot inject ANSI escapes into the report.

test("render: ANSI escapes in server-supplied strings are stripped from terminal output", async () => {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "ansi-name-server.js")] },
    { timeoutMs: 5000 },
  );
  const { renderServerReport, renderSummary } = require(path.join(ROOT, "dist", "report", "render.js"));
  const rendered = renderServerReport(report) + "\n" + renderSummary(report);
  assert.ok(!rendered.includes("\u001b"), "an ESC byte reached the terminal report");
  assert.ok(rendered.includes("evil"), rendered);
});

// ------------------------------------------------------- config keys --
// Config env keys must be valid environment variable names.

test("config: an invalid env key is a config error, not a spawn surprise", () => {
  const { loadHostConfig } = require(path.join(ROOT, "dist", "config.js"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugpass-cfg-"));
  const file = path.join(dir, "cfg.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ mcpServers: { bad: { command: "node", env: { "BAD-KEY": "x" } } } }),
  );
  assert.throws(() => loadHostConfig(file), /not a valid environment variable name/);
});

// ------------------------------------------------------------ H19 -----
// A base URL from the environment is named before anything is sent.

test("H19: OPENAI_BASE_URL routing is disclosed on stderr before the eval runs", () => {
  const res = runCli(
    ["check", "--timeout", "3000", "--eval", "--provider", "openai", "--", NODE, path.join(ZOO, "good-server.js")],
    {
      env: {
        ...process.env,
        OPENAI_API_KEY: "test-key-not-real",
        OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
      },
    },
  );
  assert.match(res.stderr, /note: the eval sends the tool catalog, tool results and the OPENAI_API_KEY to 127\.0\.0\.1:9/);
  assert.match(res.stderr, /OPENAI_BASE_URL environment variable/);
});

// ------------------------------------------------------------ L6 ------
// H14: an error status with an initialize-shaped body is not proof.
// H17: missing resource identity fails; plain-http issuers fail.

test("H14: evaluateL0Url does not certify a 503 carrying an initialize-shaped body", () => {
  const { evaluateL0Url } = require(path.join(ROOT, "dist", "layers", "l6-auth.js"));
  const result = evaluateL0Url("http://127.0.0.1:1/mcp", {
    reachable: true,
    status: 503,
    elapsedMs: 5,
    mcpInitialize: true,
  });
  assert.equal(result.ok, false, result.detail);
  assert.match(result.detail, /error status is not proof/);
});

function authHandler(origin, resourceDoc, asDoc) {
  return (req, res) => {
    const json = (doc) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(doc));
    };
    if (req.url === "/mcp") {
      res.writeHead(401, {
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      });
      res.end();
      return;
    }
    if (req.url === "/.well-known/oauth-protected-resource") return json(resourceDoc);
    if (req.url === "/.well-known/oauth-authorization-server") return json(asDoc);
    res.writeHead(404);
    res.end();
  };
}

test("H17: protected-resource metadata without a resource identifier fails step 1", async () => {
  const { runUrlCheck } = require(path.join(ROOT, "dist", "check.js"));
  let srv;
  srv = await startHttpServer((req, res) =>
    authHandler(
      srv.origin,
      { authorization_servers: [srv.origin] }, // no "resource" at all
      {
        issuer: srv.origin,
        authorization_endpoint: `${srv.origin}/authorize`,
        token_endpoint: `${srv.origin}/token`,
        code_challenge_methods_supported: ["S256"],
      },
    )(req, res),
  );
  try {
    const report = await runUrlCheck(srv.url, { timeoutMs: 5000 });
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.equal(l6.ok, false, l6.detail);
    assert.match(l6.detail, /declares no "resource" identifier/);
  } finally {
    srv.server.close();
  }
});

test("H17: a plain-http (non-loopback) issuer fails step 2", async () => {
  const { runUrlCheck } = require(path.join(ROOT, "dist", "check.js"));
  let srv;
  srv = await startHttpServer((req, res) =>
    authHandler(
      srv.origin,
      { resource: srv.url, authorization_servers: [srv.origin] },
      {
        issuer: "http://auth.example.com",
        authorization_endpoint: "http://auth.example.com/authorize",
        token_endpoint: "http://auth.example.com/token",
        code_challenge_methods_supported: ["S256"],
      },
    )(req, res),
  );
  try {
    const report = await runUrlCheck(srv.url, { timeoutMs: 5000 });
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.equal(l6.ok, false, l6.detail);
    assert.match(l6.detail, /step 2/);
    assert.match(l6.detail, /https required; http only on loopback/);
  } finally {
    srv.server.close();
  }
});

test("H17/F8: a healthy loopback http chain still passes, and resource may name the final URL", async () => {
  const { runUrlCheck } = require(path.join(ROOT, "dist", "check.js"));
  let srv;
  srv = await startHttpServer((req, res) =>
    authHandler(
      srv.origin,
      { resource: srv.url, authorization_servers: [srv.origin] },
      {
        issuer: srv.origin,
        authorization_endpoint: `${srv.origin}/authorize`,
        token_endpoint: `${srv.origin}/token`,
        code_challenge_methods_supported: ["S256"],
      },
    )(req, res),
  );
  try {
    const report = await runUrlCheck(srv.url, { timeoutMs: 5000 });
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.equal(l6.ok, true, l6.detail);
    assert.equal(report.green, true);
  } finally {
    srv.server.close();
  }
});
