// Plugpass M1 test suite: drives the compiled CLI (dist/cli.js) against the
// broken zoo and asserts the verdict each animal deserves.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "dist", "cli.js");
const ZOO = path.join(ROOT, "fixtures", "zoo");
const FIXTURES = path.join(ROOT, "fixtures");
const NODE = process.execPath;

function run(args, opts = {}) {
  const res = spawnSync(NODE, [CLI, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    cwd: opts.cwd || ROOT,
  });
  assert.notEqual(res.status, null, `CLI did not exit (error: ${res.error})`);
  return res;
}

function checkFixture(fixture, extra = []) {
  return run([
    "check",
    "--timeout",
    "3000",
    ...extra,
    "--",
    NODE,
    path.join(ZOO, fixture),
  ]);
}

test("good server: GREEN, exit 0", () => {
  const res = checkFixture("good-server.js");
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /L0 launch\s+PASS/);
  assert.match(res.stdout, /L1 stream\s+PASS/);
  assert.match(res.stdout, /L2 handshake\s+PASS/);
  assert.match(res.stdout, /VERDICT: GREEN/);
  assert.match(res.stdout, /good-weather v1\.0\.0/);
});

test("stdout polluter: L1 FAIL quoting the offending line, exit 1", () => {
  const res = checkFixture("stdout-polluter.js");
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L0 launch\s+PASS/);
  assert.match(res.stdout, /L1 stream\s+FAIL/);
  assert.ok(
    res.stdout.includes('"Loading config..."'),
    `offending line not quoted in output:\n${res.stdout}`,
  );
  assert.match(res.stdout, /VERDICT: NOT GREEN/);
});

test("silent crasher: L0 FAIL, exit 1", () => {
  const res = checkFixture("silent-crasher.js");
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L0 launch\s+FAIL/);
  assert.match(res.stdout, /exit code 1/);
  assert.match(res.stdout, /VERDICT: NOT GREEN/);
});

test("silent hanger: FAIL by timeout, in bounded time", () => {
  const started = Date.now();
  const res = run([
    "check",
    "--timeout",
    "1200",
    "--",
    NODE,
    path.join(ZOO, "silent-hanger.js"),
  ]);
  const elapsed = Date.now() - started;
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L2 handshake\s+FAIL/);
  assert.match(res.stdout, /timed out/);
  assert.ok(elapsed < 20_000, `check took too long: ${elapsed}ms`);
});

test("garbage handshake: L2 FAIL while L0 and L1 pass, exit 1", () => {
  const res = checkFixture("garbage-handshake.js");
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L0 launch\s+PASS/);
  assert.match(res.stdout, /L1 stream\s+PASS/);
  assert.match(res.stdout, /L2 handshake\s+FAIL/);
  assert.match(res.stdout, /not a valid initialize result/);
});

test("config file: every server checked by name, overall exit 1", () => {
  // The fixture config's args are relative to the fixtures/ directory,
  // so run the CLI from there, the way a host config's owner would.
  const res = run(
    [
      "check",
      "--config",
      path.join(FIXTURES, "test-config.json"),
      "--timeout",
      "3000",
    ],
    { cwd: FIXTURES },
  );
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /config: .*test-config\.json — 2 server\(s\)/);
  assert.match(res.stdout, /\[good\]/);
  assert.match(res.stdout, /\[polluter\]/);
  assert.match(res.stdout, /\[good\][\s\S]*VERDICT: GREEN/);
  assert.match(res.stdout, /\[polluter\][\s\S]*L1 stream\s+FAIL/);
  assert.match(res.stdout, /plugpass: 1\/2 servers green/);
});

test("missing config file: exit 2", () => {
  const res = run(["check", "--config", path.join(FIXTURES, "nope.json")]);
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stderr, /config file not found/);
});

test("command not found: exit 2", () => {
  const res = run(["check", "--", "plugpass-definitely-not-a-command-xyz"]);
  assert.equal(res.status, 2, res.stdout + res.stderr);
});

test("no target at all: exit 2", () => {
  const res = run(["check"]);
  assert.equal(res.status, 2, res.stdout + res.stderr);
});

test("--only L1: polluter fails on the stream layer alone", () => {
  const res = checkFixture("stdout-polluter.js", ["--only", "L1"]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L1 stream\s+FAIL/);
  assert.ok(
    !res.stdout.includes("L2 handshake"),
    `L2 should not be reported under --only L1:\n${res.stdout}`,
  );
});

test("good server: L3 schema PASS in the default run", () => {
  const res = checkFixture("good-server.js");
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /L3 schema\s+PASS/);
});

test("schema-mess: L3 FAIL with multiple model-phrased findings, exit 1", () => {
  const res = checkFixture("schema-mess.js");
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L0 launch\s+PASS/);
  assert.match(res.stdout, /L1 stream\s+PASS/);
  assert.match(res.stdout, /L2 handshake\s+PASS/);
  assert.match(res.stdout, /L3 schema\s+FAIL/);
  // No tool description -> model guesses when to call it.
  assert.match(res.stdout, /do_thing.*no description/);
  assert.match(res.stdout, /model guesses when to call/);
  // Param named x with no description.
  assert.match(res.stdout, /parameter "x"/);
  assert.match(res.stdout, /single letter/);
  // Deep nesting and anyOf soup, both model-phrased.
  assert.match(res.stdout, /deep_nest.*nests its inputSchema/);
  assert.match(res.stdout, /model will lose track/);
  assert.match(res.stdout, /anyOf soup/);
  assert.match(res.stdout, /VERDICT: NOT GREEN/);
});

test("--only L3: schema-mess fails on the schema layer alone", () => {
  const res = checkFixture("schema-mess.js", ["--only", "L3"]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L3 schema\s+FAIL/);
  assert.ok(!res.stdout.includes("L2 handshake"), res.stdout);
  assert.ok(!res.stdout.includes("L1 stream"), res.stdout);
});

test("--only L3: good server passes", () => {
  const res = checkFixture("good-server.js", ["--only", "L3"]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /L3 schema\s+PASS/);
});

test("--only L0,L1,L2,L3: good server passes all four layers", () => {
  const res = checkFixture("good-server.js", ["--only", "L0,L1,L2,L3"]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /L3 schema\s+PASS/);
  assert.match(res.stdout, /4\/4 layers pass/);
});

test("--json: good server parses, contains layer results + verdict, exit 0", () => {
  const res = checkFixture("good-server.js", ["--json"]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.tool, "plugpass");
  assert.equal(report.verdict, "GREEN");
  assert.equal(report.green, true);
  assert.ok(Array.isArray(report.layers));
  assert.deepEqual(
    report.layers.map((l) => l.layer),
    ["L0", "L1", "L2", "L3", "L4", "L5", "L6"],
  );
  // L0–L3 pass; L4/L5/L6 are present but SKIP — no --eval, no --profiles,
  // and L6 only applies to URL targets.
  assert.ok(
    report.layers
      .filter((l) => !["L4", "L5", "L6"].includes(l.layer))
      .every((l) => l.ok && l.status === "PASS"),
  );
  const l4 = report.layers.find((l) => l.layer === "L4");
  assert.equal(l4.status, "SKIP");
  assert.equal(l4.ok, true);
  const l5 = report.layers.find((l) => l.layer === "L5");
  assert.equal(l5.status, "SKIP");
  assert.equal(l5.ok, true);
  const l6 = report.layers.find((l) => l.layer === "L6");
  assert.equal(l6.status, "SKIP");
  assert.equal(l6.ok, true);
  const l3 = report.layers.find((l) => l.layer === "L3");
  assert.deepEqual(l3.findings, []);
  assert.equal(report.serverInfo.name, "good-weather");
  assert.match(report.summary, /GREEN/);
});

test("--json: schema-mess parses, L3 findings are structured, exit 1", () => {
  const res = checkFixture("schema-mess.js", ["--json"]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.verdict, "NOT GREEN");
  assert.equal(report.green, false);
  const l3 = report.layers.find((l) => l.layer === "L3");
  assert.equal(l3.ok, false);
  assert.equal(l3.status, "FAIL");
  assert.ok(Array.isArray(l3.findings), "L3 findings should be an array");
  assert.ok(l3.findings.length >= 4, `expected >=4 findings, got ${l3.findings.length}`);
  const kinds = new Set(l3.findings.map((f) => f.kind));
  assert.ok(kinds.has("missing-tool-description"), [...kinds].join(","));
  assert.ok(kinds.has("pathological-nesting"), [...kinds].join(","));
  assert.ok(kinds.has("anyof-soup"), [...kinds].join(","));
  assert.ok(
    l3.findings.some((f) => f.parameter === "x"),
    "expected a finding about parameter x",
  );
  assert.ok(
    l3.findings.every((f) => typeof f.message === "string" && f.message.includes("model")),
    "every L3 finding should be phrased as what a model will do",
  );
});

test("--json with --only L3: only the L3 layer is reported", () => {
  const res = checkFixture("good-server.js", ["--json", "--only", "L3"]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const report = JSON.parse(res.stdout);
  assert.deepEqual(report.layers.map((l) => l.layer), ["L3"]);
  assert.equal(report.verdict, "GREEN");
});

test("--only L2: polluter passes the handshake it was asked about", () => {
  const res = checkFixture("stdout-polluter.js", ["--only", "L2"]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /L2 handshake\s+PASS/);
  assert.ok(!res.stdout.includes("L1 stream"));
});
