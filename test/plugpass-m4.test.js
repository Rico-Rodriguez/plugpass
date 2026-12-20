// Plugpass M4 test suite: L5 host behavior profiles (in-process via
// runCheck with resolved profile data, plus CLI guardrails) and L6 remote
// auth chain (against local HTTP zoo fixtures on ephemeral 127.0.0.1
// ports). No external network is touched: every URL points at a fixture
// this suite spawned.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "dist", "cli.js");
const ZOO = path.join(ROOT, "fixtures", "zoo");
const NODE = process.execPath;

const { runCheck, runUrlCheck } = require(path.join(ROOT, "dist", "check.js"));
const {
  renderJsonSingle,
} = require(path.join(ROOT, "dist", "report", "json.js"));
const {
  renderSummary,
} = require(path.join(ROOT, "dist", "report", "render.js"));
const {
  ALL_PROFILES,
  getProfile,
} = require(path.join(ROOT, "dist", "profiles", "index.js"));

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

function checkWithProfiles(fixture, profileNames, extra = {}) {
  return runCheck(
    { command: NODE, args: [path.join(ZOO, fixture)] },
    {
      timeoutMs: 3000,
      profiles: profileNames.map((n) => getProfile(n)),
      ...extra,
    },
  );
}

function l5Of(report) {
  const l5 = report.layers.find((l) => l.layer === "L5");
  assert.ok(l5, "report should contain an L5 layer");
  return l5;
}

function profileOf(l5, name) {
  const r = l5.profiles.results.find((p) => p.profile === name);
  assert.ok(r, `L5 results should include profile ${name}`);
  return r;
}

// ---------------------------------------------------------------- L5 ---

test("L5: polluter — strict FAIL on stdoutTolerance, lenient PASS with the pollution as a warning", async () => {
  const report = await checkWithProfiles("stdout-polluter.js", [
    "strict",
    "lenient",
  ]);
  const l5 = l5Of(report);
  assert.equal(l5.ok, false);

  const strict = profileOf(l5, "strict");
  assert.equal(strict.ok, false);
  assert.equal(strict.decidedBy, "stdoutTolerance");
  assert.match(strict.detail, /FAIL — stdoutTolerance fail: 1 non-protocol line/);
  assert.ok(strict.detail.includes('"Loading config..."'));

  const lenient = profileOf(l5, "lenient");
  assert.equal(lenient.ok, true);
  assert.match(lenient.detail, /PASS — warning: stdoutTolerance/);
  const warn = lenient.findings.find((f) => f.rule === "stdoutTolerance");
  assert.ok(warn, "lenient should record the pollution as a finding");
  assert.equal(warn.severity, "warn");
});

test("L5: polluter under all four profiles — strict/claude/cursor FAIL, lenient PASS", async () => {
  const report = await checkWithProfiles(
    "stdout-polluter.js",
    ALL_PROFILES.map((p) => p.name),
  );
  const l5 = l5Of(report);
  assert.equal(l5.ok, false);
  assert.equal(profileOf(l5, "strict").ok, false);
  assert.equal(profileOf(l5, "claude-style").ok, false);
  assert.equal(profileOf(l5, "claude-style").decidedBy, "stdoutTolerance");
  assert.equal(profileOf(l5, "cursor-style").ok, false);
  assert.equal(profileOf(l5, "cursor-style").decidedBy, "stdoutTolerance");
  assert.equal(profileOf(l5, "lenient").ok, true);
});

test("L5: good server passes every profile; L5 alone judges GREEN", async () => {
  const report = await checkWithProfiles(
    "good-server.js",
    ALL_PROFILES.map((p) => p.name),
    { only: new Set(["L5"]) },
  );
  const l5 = l5Of(report);
  assert.equal(l5.ok, true);
  assert.equal(report.green, true);
  assert.ok(l5.profiles.results.every((r) => r.ok));
  assert.ok(l5.profiles.results.every((r) => r.detail === "PASS"));
});

test("L5: schema-mess — strict FAILS on tool descriptions, cursor-style warns but passes", async () => {
  const report = await checkWithProfiles("schema-mess.js", [
    "strict",
    "cursor-style",
  ]);
  const l5 = l5Of(report);
  assert.equal(l5.ok, false);

  const strict = profileOf(l5, "strict");
  assert.equal(strict.ok, false);
  assert.equal(strict.decidedBy, "requireToolDescriptions");
  assert.match(strict.detail, /requireToolDescriptions fail/);
  assert.ok(strict.detail.includes("do_thing"));

  const cursor = profileOf(l5, "cursor-style");
  assert.equal(cursor.ok, true);
  assert.match(cursor.detail, /PASS — warning: requireToolDescriptions/);
  const warn = cursor.findings.find(
    (f) => f.rule === "requireToolDescriptions",
  );
  assert.ok(warn);
  assert.equal(warn.severity, "warn");
});

test("L5: JSON report carries the per-profile results", async () => {
  const report = await checkWithProfiles("stdout-polluter.js", [
    "strict",
    "lenient",
  ]);
  const parsed = JSON.parse(renderJsonSingle(report, renderSummary(report)));
  const jl5 = parsed.layers.find((l) => l.layer === "L5");
  assert.equal(jl5.status, "FAIL");
  assert.ok(jl5.profiles, "JSON L5 layer should carry profiles data");
  const strict = jl5.profiles.results.find((r) => r.profile === "strict");
  assert.equal(strict.ok, false);
  assert.equal(strict.decidedBy, "stdoutTolerance");
  const lenient = jl5.profiles.results.find((r) => r.profile === "lenient");
  assert.equal(lenient.ok, true);
});

test("CLI: --profiles strict,lenient on the polluter — split verdict, exit 1", () => {
  const res = runCli([
    "check",
    "--timeout",
    "3000",
    "--profiles",
    "strict,lenient",
    "--",
    NODE,
    path.join(ZOO, "stdout-polluter.js"),
  ]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /strict: FAIL — stdoutTolerance fail/);
  assert.match(res.stdout, /lenient: PASS — warning: stdoutTolerance/);
});

test("CLI: --profiles all on the good server — L5 PASS, exit 0", () => {
  const res = runCli([
    "check",
    "--timeout",
    "3000",
    "--profiles",
    "all",
    "--",
    NODE,
    path.join(ZOO, "good-server.js"),
  ]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /L5 profiles\s+PASS/);
  assert.match(res.stdout, /4 profile\(s\) replayed — all pass/);
});

test("CLI: --only L5 without --profiles — exit 2 with a clear message", () => {
  const res = runCli([
    "check",
    "--only",
    "L5",
    "--",
    NODE,
    path.join(ZOO, "good-server.js"),
  ]);
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stderr, /--only L5 needs --profiles/);
});

test("CLI: unknown profile name — exit 2 naming what is known", () => {
  const res = runCli([
    "check",
    "--profiles",
    "nope",
    "--",
    NODE,
    path.join(ZOO, "good-server.js"),
  ]);
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stderr, /unknown profile/);
});

test("CLI: --profiles with --only excluding L5 — exit 2", () => {
  const res = runCli([
    "check",
    "--profiles",
    "strict",
    "--only",
    "L1",
    "--",
    NODE,
    path.join(ZOO, "good-server.js"),
  ]);
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stderr, /--profiles was passed but --only excludes L5/);
});

test("CLI: without --profiles, L5 shows SKIP and the verdict is unchanged", () => {
  const res = runCli([
    "check",
    "--timeout",
    "3000",
    "--",
    NODE,
    path.join(ZOO, "good-server.js"),
  ]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /L5 profiles\s+SKIP/);
  assert.match(res.stdout, /L6 auth\s+SKIP/);
  assert.match(res.stdout, /4\/4 layers pass/);
});

// ---------------------------------------------------------------- L6 ---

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

function l6Of(report) {
  const l6 = report.layers.find((l) => l.layer === "L6");
  assert.ok(l6, "report should contain an L6 layer");
  return l6;
}

test("L6: healthy auth chain — L0 PASS, chain walked, L1–L5 SKIP, GREEN", async () => {
  const { child, url } = await startHttpFixture("healthy-auth-server.js");
  try {
    const report = await runUrlCheck(url, { timeoutMs: 3000 });
    assert.equal(report.green, true);
    const l0 = report.layers.find((l) => l.layer === "L0");
    assert.equal(l0.ok, true);
    assert.match(l0.detail, /HTTP 401/);
    for (const id of ["L1", "L2", "L3", "L4", "L5"]) {
      const layer = report.layers.find((l) => l.layer === id);
      assert.equal(layer.skipped, true, `${id} should be SKIP for URL targets`);
    }
    const l6 = l6Of(report);
    assert.equal(l6.ok, true);
    assert.equal(l6.auth.outcome, "chain-ok");
    assert.equal(l6.auth.steps.length, 3);
    assert.ok(l6.auth.steps.every((s) => s.ok));
    assert.equal(l6.auth.authorizationServer, new URL(url).origin);
    assert.equal(l6.auth.issuer, new URL(url).origin);
  } finally {
    child.kill("SIGKILL");
  }
});

test("L6: broken auth chain — FAIL at step 2, named", async () => {
  const { child, url } = await startHttpFixture("broken-auth-server.js");
  try {
    const report = await runUrlCheck(url, { timeoutMs: 3000 });
    assert.equal(report.green, false);
    const l6 = l6Of(report);
    assert.equal(l6.ok, false);
    assert.equal(l6.auth.outcome, "chain-failed");
    assert.equal(l6.auth.steps.length, 2);
    assert.equal(l6.auth.steps[0].ok, true);
    assert.equal(l6.auth.steps[1].ok, false);
    assert.equal(l6.auth.steps[1].step, 2);
    assert.match(l6.detail, /broken at step 2 \(authorization-server metadata\)/);
    assert.match(l6.auth.steps[1].detail, /HTTP 404/);
  } finally {
    child.kill("SIGKILL");
  }
});

test("L6: open server — no auth required is a PASS with the note, not a failure", async () => {
  const { child, url } = await startHttpFixture("open-server.js");
  try {
    const report = await runUrlCheck(url, { timeoutMs: 3000 });
    assert.equal(report.green, true);
    const l6 = l6Of(report);
    assert.equal(l6.ok, true);
    assert.equal(l6.auth.outcome, "no-auth");
    assert.match(l6.detail, /no auth required/);
  } finally {
    child.kill("SIGKILL");
  }
});

test("L6: JSON report carries the auth steps for a URL target", async () => {
  const { child, url } = await startHttpFixture("healthy-auth-server.js");
  try {
    const report = await runUrlCheck(url, { timeoutMs: 3000 });
    const parsed = JSON.parse(renderJsonSingle(report, renderSummary(report)));
    assert.equal(parsed.target.url, url);
    const jl6 = parsed.layers.find((l) => l.layer === "L6");
    assert.equal(jl6.status, "PASS");
    assert.equal(jl6.auth.outcome, "chain-ok");
    assert.equal(jl6.auth.steps.length, 3);
  } finally {
    child.kill("SIGKILL");
  }
});

test("CLI: healthy auth URL — exit 0, L6 PASS", async () => {
  const { child, url } = await startHttpFixture("healthy-auth-server.js");
  try {
    const res = runCli(["check", "--timeout", "3000", url]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /L0 launch\s+PASS/);
    assert.match(res.stdout, /L6 auth\s+PASS/);
    assert.match(res.stdout, /VERDICT: GREEN/);
  } finally {
    child.kill("SIGKILL");
  }
});

test("CLI: broken auth URL — exit 1, failure names step 2", async () => {
  const { child, url } = await startHttpFixture("broken-auth-server.js");
  try {
    const res = runCli(["check", "--timeout", "3000", url]);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout, /L6 auth\s+FAIL/);
    assert.match(res.stdout, /step 2 \(authorization-server metadata\)/);
    assert.match(res.stdout, /VERDICT: NOT GREEN/);
  } finally {
    child.kill("SIGKILL");
  }
});

test("CLI: unreachable URL — L0 FAIL, exit 1 (the check ran; the endpoint failed)", async () => {
  // Reserve an ephemeral port, then release it so nothing listens there.
  const port = await new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
  const res = runCli([
    "check",
    "--timeout",
    "2000",
    `http://127.0.0.1:${port}/mcp`,
  ]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L0 launch\s+FAIL/);
  assert.match(res.stdout, /endpoint unreachable/);
  assert.match(res.stdout, /L6 auth\s+FAIL/);
});

test("CLI: --eval with a URL target — exit 2 (eval needs a stdio server)", async () => {
  const { child, url } = await startHttpFixture("open-server.js");
  try {
    const res = runCli(["check", "--eval", "--provider", "ollama", url]);
    assert.equal(res.status, 2, res.stdout + res.stderr);
    assert.match(res.stderr, /--eval needs a stdio server/);
  } finally {
    child.kill("SIGKILL");
  }
});
