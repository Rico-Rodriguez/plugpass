// Plugpass M8 test suite: the Dec 20 self-improvement loop fixes (round 2).
// CLI-driven black-box tests, fixtures in fixtures/zoo/.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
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

// ------------------------------------------------------------- fix 1 ------

test("version: built CLI --version matches package.json version exactly", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const res = runCli(["--version"]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.stdout.trim(), pkg.version);
  // The --help header carries the same version.
  const help = runCli(["--help"]);
  assert.equal(help.status, 0, help.stdout + help.stderr);
  assert.ok(help.stdout.includes(`plugpass ${pkg.version} `), help.stdout.split("\n")[0]);
});

// ------------------------------------------------------------- fix 2 ------

test("L3 FG-1: inputSchema with NO root type FAILs L3 naming the missing type; good server still passes", () => {
  const res = checkFixture("missing-type-server.js", ["--json"]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.green, false);
  const l3 = parsed.layers.find((l) => l.layer === "L3");
  assert.equal(l3.status, "FAIL");
  const hits = (l3.findings || []).filter(
    (f) => f.kind === "invalid-json-schema" && /inputSchema\.type is missing/.test(f.message),
  );
  assert.equal(hits.length, 1, JSON.stringify(l3.findings));
  assert.match(hits[0].message, /must declare "type": "object"/);

  const good = checkFixture("good-server.js");
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /L3 schema\s+PASS/);
});

// ------------------------------------------------------------- fix 3 ------

test("L2 FG-2: catalog that changes between two lists with NO list_changed notification FAILs L2", () => {
  const res = checkFixture("stateful-catalog-server.js");
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /L2 handshake\s+FAIL/);
  assert.ok(res.stdout.includes("without a notifications/tools/list_changed notification"), res.stdout);
  assert.ok(res.stdout.includes("delete_everything"), res.stdout);
  assert.ok(res.stdout.includes("get_weather"), res.stdout);
  assert.match(res.stdout, /VERDICT: NOT GREEN|VERDICT: .*FAIL/);
});

test("L2 FG-2: catalog change WITH notifications/tools/list_changed stays GREEN, change noted", () => {
  const res = checkFixture("dynamic-catalog-server.js");
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /L2 handshake\s+PASS/);
  assert.ok(res.stdout.includes("notifications/tools/list_changed"), res.stdout);
  assert.ok(res.stdout.includes("get_forecast"), res.stdout);
  assert.match(res.stdout, /VERDICT: GREEN/);
});

test("FG-2: good-server and paginated-server still pass after the catalog recheck", () => {
  const good = checkFixture("good-server.js");
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /L2 handshake\s+PASS/);
  const paginated = checkFixture("paginated-server.js", ["--json"]);
  const parsed = JSON.parse(paginated.stdout);
  const l2 = parsed.layers.find((l) => l.layer === "L2");
  assert.equal(l2.status, "PASS", JSON.stringify(l2));
});
