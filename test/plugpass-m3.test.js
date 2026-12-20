// Plugpass M3 test suite: the L4 real-model eval, driven by a scripted fake
// provider (test/fake-provider.js) injected into runCheck in-process.
// No real API calls are ever made: the fake is a deterministic actor, and
// the only CLI-level eval tests are the guardrails (missing key, --only L4
// without --eval), which fail before any provider could be reached.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "dist", "cli.js");
const ZOO = path.join(ROOT, "fixtures", "zoo");
const NODE = process.execPath;

const { runCheck } = require(path.join(ROOT, "dist", "check.js"));
const { renderJsonSingle } = require(path.join(ROOT, "dist", "report", "json.js"));
const { renderSummary } = require(path.join(ROOT, "dist", "report", "render.js"));
const { FakeProvider } = require("./fake-provider.js");

function checkWithFake(fixture, fakeOpts, evalExtra = {}) {
  return runCheck(
    { command: NODE, args: [path.join(ZOO, fixture)] },
    {
      timeoutMs: 3000,
      eval: { provider: new FakeProvider(fakeOpts), ...evalExtra },
    },
  );
}

function l4Of(report) {
  const l4 = report.layers.find((l) => l.layer === "L4");
  assert.ok(l4, "report should contain an L4 layer");
  return l4;
}

test("L4: good server + cooperative fake — called OK, error recovery OK, exit-green", async () => {
  const report = await checkWithFake("good-server.js", { mode: "auto" });
  assert.equal(report.green, true);
  const l4 = l4Of(report);
  assert.equal(l4.ok, true);
  assert.equal(l4.eval.provider, "fake");
  assert.equal(l4.eval.tools.length, 1);
  const tool = l4.eval.tools[0];
  assert.equal(tool.tool, "get_weather");
  assert.equal(tool.verdict, "called-ok");
  assert.equal(tool.verdictText, "called OK");
  assert.equal(tool.probeVerdict, "recovery-ok");
  assert.equal(tool.probeText, "error recovery OK");
  // The transcript is the proof: task, model turns, tool calls, verdict.
  const kinds = tool.transcript.map((e) => e.kind);
  assert.ok(kinds.includes("task"), kinds.join(","));
  assert.ok(kinds.includes("model"), kinds.join(","));
  assert.ok(kinds.includes("tool-call"), kinds.join(","));
  assert.ok(kinds.includes("probe"), kinds.join(","));
  assert.equal(kinds[kinds.length - 1], "verdict");
});

test("L4: useless tools — never attempted (description failed), L4 FAIL, transcript in JSON", async () => {
  const report = await checkWithFake("useless-tools-server.js", { mode: "auto" });
  assert.equal(report.green, false);
  const l4 = l4Of(report);
  assert.equal(l4.ok, false);
  assert.match(l4.detail, /do_thing: never attempted — description failed/);
  const tool = l4.eval.tools[0];
  assert.equal(tool.tool, "do_thing");
  assert.equal(tool.verdict, "never-attempted");
  assert.equal(tool.verdictText, "never attempted — description failed");

  // The JSON report carries the transcript.
  const parsed = JSON.parse(renderJsonSingle(report, renderSummary(report)));
  const jl4 = parsed.layers.find((l) => l.layer === "L4");
  assert.equal(jl4.status, "FAIL");
  assert.ok(jl4.eval, "JSON L4 layer should carry eval data");
  const jtool = jl4.eval.tools[0];
  assert.equal(jtool.verdict, "never-attempted");
  assert.ok(Array.isArray(jtool.transcript) && jtool.transcript.length > 0);
  assert.ok(jtool.transcript.some((e) => e.kind === "task"));
  assert.ok(jtool.transcript.some((e) => e.kind === "model"));
});

test("L4: opaque errors — error probe unrecoverable; happy path still called OK", async () => {
  const report = await checkWithFake("opaque-error-server.js", { mode: "auto" });
  assert.equal(report.green, false);
  const l4 = l4Of(report);
  assert.equal(l4.ok, false);
  const tool = l4.eval.tools[0];
  assert.equal(tool.verdict, "called-ok");
  assert.equal(tool.probeVerdict, "unrecoverable");
  assert.equal(tool.probeText, "error unrecoverable");
  assert.match(tool.probeDetail, /ERR 47/);
});

test("L4: a model that never calls — never attempted even on the good server", async () => {
  const report = await checkWithFake("good-server.js", { mode: "never-call" });
  const tool = l4Of(report).eval.tools[0];
  assert.equal(tool.verdict, "never-attempted");
  assert.equal(l4Of(report).ok, false);
  assert.equal(report.green, false);
});

test("L4: a model that ignores errors — probe unrecoverable even when the error names the field", async () => {
  const report = await checkWithFake("good-server.js", {
    mode: "auto",
    recovery: "repeat-bad",
  });
  const tool = l4Of(report).eval.tools[0];
  assert.equal(tool.verdict, "called-ok");
  assert.equal(tool.probeVerdict, "unrecoverable");
  assert.equal(l4Of(report).ok, false);
});

test("L4: --max-tools 0 evaluates nothing and does NOT pass (audit item #21)", async () => {
  // UPDATED by the audit-fix run: this test originally asserted the
  // buggy behaviour (an eval of zero tools on a server WITH tools was
  // GREEN). The red-team audit flagged exactly that as a false GREEN:
  // an eval that ran nothing is not a pass.
  const report = await checkWithFake("good-server.js", { mode: "auto" }, { maxTools: 0 });
  const l4 = l4Of(report);
  assert.equal(l4.ok, false);
  assert.equal(l4.eval.evaluatedCount, 0);
  assert.equal(l4.eval.totalTools, 1);
  assert.equal(report.green, false);
});

test("CLI: --eval with a missing API key — exit 2 naming the variable", () => {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  const res = spawnSync(
    NODE,
    [CLI, "check", "--eval", "--provider", "anthropic", "--", NODE, path.join(ZOO, "good-server.js")],
    { encoding: "utf8", timeout: 30_000, cwd: ROOT, env },
  );
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stderr, /ANTHROPIC_API_KEY/);
});

test("CLI: --only L4 without --eval — exit 2", () => {
  const res = spawnSync(
    NODE,
    [CLI, "check", "--only", "L4", "--", NODE, path.join(ZOO, "good-server.js")],
    { encoding: "utf8", timeout: 30_000, cwd: ROOT },
  );
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stderr, /--only L4 needs the eval/);
});

test("CLI: without --eval, L4 shows SKIP and prior verdicts are unchanged", () => {
  const res = spawnSync(
    NODE,
    [CLI, "check", "--timeout", "3000", "--", NODE, path.join(ZOO, "good-server.js")],
    { encoding: "utf8", timeout: 30_000, cwd: ROOT },
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /L4 eval\s+SKIP/);
  assert.match(res.stdout, /VERDICT: GREEN/);
  assert.match(res.stdout, /4\/4 layers pass/);

  const polluter = spawnSync(
    NODE,
    [CLI, "check", "--timeout", "3000", "--", NODE, path.join(ZOO, "stdout-polluter.js")],
    { encoding: "utf8", timeout: 30_000, cwd: ROOT },
  );
  assert.equal(polluter.status, 1, polluter.stdout + polluter.stderr);
  assert.match(polluter.stdout, /L1 stream\s+FAIL/);
  assert.match(polluter.stdout, /L4 eval\s+SKIP/);
});
