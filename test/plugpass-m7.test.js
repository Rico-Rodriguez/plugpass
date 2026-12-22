// Plugpass M7 test suite: the Dec 20 verified-defect fixes.
// CLI-driven black-box tests (plus a few in-process unit tests where the
// defect lives in an exported helper), fixtures in fixtures/zoo/.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "dist", "cli.js");
const ZOO = path.join(ROOT, "fixtures", "zoo");
const NODE = process.execPath;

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

// ------------------------------------------------------------- defect 1 ---

test("L1: non-protocol line dropped beyond the retention cap still FAILs L1, quoting it", () => {
  const res = checkFixture("flood-polluter-server.js");
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L1 stream\s+FAIL/);
  assert.ok(res.stdout.includes("POLLUTED-AFTER-CAP"), res.stdout);
});

test("L1: >10,000 valid lines only — L1 PASS disclosing the dropped count", () => {
  const res = checkFixture("flood-valid-server.js");
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /L1 stream\s+PASS/);
  assert.match(res.stdout, /plus \d+ more beyond the retention cap, all valid JSON-RPC/);
});

// ------------------------------------------------------------- defect 2 ---

test("buildChildEnv: Windows 'Path' casing passes through; non-allowlisted vars do not", () => {
  const { buildChildEnv } = require(path.join(ROOT, "dist", "session.js"));
  const savedPath = process.env.Path;
  const savedSecret = process.env.PLUGPASS_TEST_SECRET;
  process.env.Path = "C:\\sentinel\\plugpass-path";
  process.env.PLUGPASS_TEST_SECRET = "should-not-cross";
  try {
    const env = buildChildEnv({ command: "x", args: [] });
    assert.equal(env.Path, "C:\\sentinel\\plugpass-path");
    assert.equal(env.PLUGPASS_TEST_SECRET, undefined);
  } finally {
    if (savedPath === undefined) delete process.env.Path; else process.env.Path = savedPath;
    if (savedSecret === undefined) delete process.env.PLUGPASS_TEST_SECRET; else process.env.PLUGPASS_TEST_SECRET = savedSecret;
  }
});

// ------------------------------------------------------------- defect 3 ---

test("redaction: launch-failure stderr secrets never appear raw in CLI output", () => {
  const res = checkFixture("secret-crasher.js");
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L0 launch\s+FAIL/);
  const all = res.stdout + res.stderr;
  assert.ok(!all.includes("sk-abcdefgh12345678"), "raw sk- secret leaked");
  assert.ok(!all.includes("Bearer abcdef123456"), "raw bearer token leaked");
  assert.ok(all.includes("[redacted]"), all);
});

test("redaction: --json report stderr field is redacted for a healthy server", () => {
  const res = checkFixture("secret-good-server.js", ["--json"]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.ok(typeof parsed.stderr === "string", "report should carry a stderr excerpt");
  assert.ok(!parsed.stderr.includes("sk-abcdefgh12345678"), parsed.stderr);
  assert.ok(!parsed.stderr.includes("Bearer abcdef123456"), parsed.stderr);
  assert.ok(parsed.stderr.includes("[redacted]"), parsed.stderr);
});

// ------------------------------------------------------------- defect 4 ---

test("L4: wrong-type probe against an object-typed property is not accepted-bad-input", async () => {
  const { runCheck } = require(path.join(ROOT, "dist", "check.js"));
  const { FakeProvider } = require("./fake-provider.js");
  // The stock fake recovers only from missing-required errors. This
  // variant also recovers from a type error that names the field and
  // its expected type — what a real model does with such an error:
  // it re-calls with a value of the named type.
  class TypeAwareFakeProvider extends FakeProvider {
    async runToolLoop(req) {
      if (req.user.includes("Server error:") && req.user.includes('"options" must be an object')) {
        const target = req.tools.find((t) => t.name === "configure_display");
        const args = { options: { theme: "dark" } };
        req.onEvent?.({ kind: "model", turn: 1, calls: [{ name: target.name, arguments: args }] });
        const exec = await req.execute({ name: target.name, arguments: args });
        const text = exec.isError ? "The corrected call still failed." : "Recovered.";
        req.onEvent?.({ kind: "model", turn: 2, text });
        return { turnsUsed: 2, stopReason: "final", finalText: text };
      }
      return super.runToolLoop(req);
    }
  }
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "object-probe-server.js")] },
    { timeoutMs: 3000, eval: { provider: new TypeAwareFakeProvider({ mode: "auto" }) } },
  );
  const l4 = report.layers.find((l) => l.layer === "L4");
  assert.ok(l4 && l4.eval, "L4 should have run");
  const tool = l4.eval.tools[0];
  assert.equal(tool.tool, "configure_display");
  assert.notEqual(tool.probeVerdict, "accepted-bad-input", tool.probeDetail);
  assert.equal(tool.probeVerdict, "recovery-ok", tool.probeDetail);
});

// ------------------------------------------------------------- defect 5 ---

test("exit disclosure: server exiting on its own after the handshake is reported, verdict unchanged", () => {
  const asJson = checkFixture("exit-after-handshake-server.js", ["--json"]);
  assert.equal(asJson.status, 0, asJson.stdout + asJson.stderr);
  const parsed = JSON.parse(asJson.stdout);
  assert.ok(parsed.exit, "JSON report should carry the exit field");
  assert.equal(parsed.exit.code, 3);
  assert.equal(parsed.green, true);

  const term = checkFixture("exit-after-handshake-server.js");
  assert.equal(term.status, 0, term.stdout + term.stderr);
  assert.match(term.stdout, /exited on its own \(exit code 3\) after the handshake completed/);
  assert.match(term.stdout, /VERDICT: GREEN/);
});

// ------------------------------------------------------------- defect 6 ---

test("config mode: URL entry warnings — --profiles skip note and dropped headers warning", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugpass-m7-"));
  const cfg = path.join(dir, "config.json");
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      mcpServers: {
        "remote-thing": {
          url: "http://127.0.0.1:9/mcp",
          headers: { Authorization: "Bearer x" },
        },
      },
    }),
  );
  try {
    const res = runCli(["check", "--config", cfg, "--profiles", "strict"]);
    assert.ok(res.stderr.includes("[remote-thing] note: --profiles do not apply to URL targets — skipped for this entry"), res.stderr);
    assert.ok(res.stderr.includes("remote-thing") && res.stderr.includes("headers"), res.stderr);
    assert.match(res.stderr, /headers in the config are not sent/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------- defect 7 ---

test("L3: two tools sharing one name FAIL with a duplicate-tool-name finding; good server still passes", () => {
  const res = checkFixture("duplicate-tools-server.js", ["--json"]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  const l3 = parsed.layers.find((l) => l.layer === "L3");
  assert.equal(l3.status, "FAIL");
  const dup = (l3.findings || []).filter((f) => f.kind === "duplicate-tool-name");
  assert.equal(dup.length, 1, JSON.stringify(l3.findings));
  assert.match(dup[0].message, /all but one of the 2 tools named "get_weather" are unreachable/);

  const good = checkFixture("good-server.js");
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /L3 schema\s+PASS/);
});

// ------------------------------------------------------------- defect 8 ---

test("adapter: capabilities as an array is an invalid initialize result — L2 FAIL", () => {
  const res = checkFixture("array-capabilities-server.js");
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L2 handshake\s+FAIL/);
  assert.match(res.stdout, /not a valid initialize result/);
});

// ------------------------------------------------------------- defect 9 ---

test("L6: multiple authorization servers — step 1 discloses only the first was walked", async () => {
  const { spawn } = require("node:child_process");
  const { runUrlCheck } = require(path.join(ROOT, "dist", "check.js"));
  const { child, url } = await new Promise((resolve, reject) => {
    const c = spawn(NODE, [path.join(ZOO, "multi-auth-server.js")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buf = "";
    const timer = setTimeout(() => { c.kill("SIGKILL"); reject(new Error("fixture did not announce a URL")); }, 10_000);
    c.stderr.on("data", (d) => {
      buf += d.toString();
      const m = /plugpass-fixture-url (\S+)/.exec(buf);
      if (m) { clearTimeout(timer); resolve({ child: c, url: m[1] }); }
    });
    c.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
  try {
    const report = await runUrlCheck(url, { timeoutMs: 3000 });
    const l6 = report.layers.find((l) => l.layer === "L6");
    assert.ok(l6, "report should contain an L6 layer");
    assert.equal(l6.ok, true);
    assert.equal(l6.auth.outcome, "chain-ok");
    const step1 = l6.auth.steps.find((s) => s.step === 1);
    assert.match(step1.detail, /2 authorization servers were listed; only the first was walked/);
  } finally {
    child.kill("SIGKILL");
  }
});

// ------------------------------------------------------------ defect 10 ---

test("verdict headline: skipped layers are named — 'all checked layers pass', not 'all layers pass'", () => {
  const res = checkFixture("good-server.js");
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(
    res.stdout.includes("VERDICT: GREEN — all checked layers pass (not run: L4 eval, L5 profiles, L6 auth)"),
    res.stdout,
  );
  assert.ok(!res.stdout.includes("VERDICT: GREEN — all layers pass"), res.stdout);
  // The one-line summary is scoped the same way.
  assert.match(res.stdout, /plugpass: GREEN · 4\/4 layers pass · good-weather v1\.0\.0 · 1 tool\(s\) \(not run: L4 eval, L5 profiles, L6 auth\)/);
});

// 0.1.5 audit correction: this test used to pin "all layers pass" for
// a run filtered with --only L0–L5 (nothing skipped WITHIN the report,
// but L6 never ran). A filtered run claiming "all layers pass" is the
// overstatement the 0.1.5 audit flagged — the verdict now names the
// selection. The test below pins the corrected wording for the same
// run, and the unfiltered-wording branch survives only for runs whose
// selection covers all seven layers.
test("verdict headline: a filtered run names its selection instead of claiming all layers", async () => {
  const { runCheck } = require(path.join(ROOT, "dist", "check.js"));
  const { renderServerReport } = require(path.join(ROOT, "dist", "report", "render.js"));
  const { getProfile } = require(path.join(ROOT, "dist", "profiles", "index.js"));
  const { FakeProvider } = require("./fake-provider.js");
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, "good-server.js")] },
    {
      timeoutMs: 3000,
      only: new Set(["L0", "L1", "L2", "L3", "L4", "L5"]),
      eval: { provider: new FakeProvider({ mode: "auto" }) },
      profiles: [getProfile("strict")],
    },
  );
  assert.equal(report.green, true);
  assert.ok(report.layers.every((l) => !l.skipped), "this run must skip nothing");
  const rendered = renderServerReport(report);
  assert.ok(
    rendered.includes("VERDICT: GREEN — all checked layers pass (ran only: L0, L1, L2, L3, L4, L5)"),
    rendered,
  );
  assert.ok(!rendered.includes("VERDICT: GREEN — all layers pass"), rendered);
});

// ------------------------------------------------------------ defect 11 ---

test("L1: a malformed JSON-RPC frame gets malformed-frame fix advice, not logs-to-stderr", () => {
  const res = checkFixture("malformed-frame-server.js");
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L1 stream\s+FAIL/);
  assert.ok(res.stdout.includes("this line is JSON but not a valid JSON-RPC message"), res.stdout);
  assert.ok(res.stdout.includes('a message needs "jsonrpc": "2.0"'), res.stdout);
  assert.ok(res.stdout.includes("an id that is a string, number, or null"), res.stdout);
  assert.ok(res.stdout.includes("Fix: emit only well-formed JSON-RPC messages on stdout"), res.stdout);
  assert.ok(!res.stdout.includes("send logs to stderr"), res.stdout);
});

test("L1: a plain-text polluter keeps the original logs-to-stderr wording exactly", () => {
  const res = checkFixture("stdout-polluter.js");
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L1 stream\s+FAIL/);
  assert.ok(res.stdout.includes("Fix: send logs to stderr, keep stdout for protocol only."), res.stdout);
  assert.ok(!res.stdout.includes("not a valid JSON-RPC message"), res.stdout);
});
