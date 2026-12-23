// Plugpass M12 test suite: 0.1.6 RUNTIME_MISMATCH.
// Kamal Mosadegh's answer to the fail-vs-warn question 0.1.5 left
// open: a wrong-version spawn is its own warning category, not a
// fail. L0 now resolves the target command against a documented
// minimal GUI PATH as well as the caller's PATH (resolution only),
// probes versions ONLY for known runtimes (node, python) under a
// timeout, warns RUNTIME_MISMATCH when the resolutions disagree,
// and fails only when the GUI-resolved runtime violates a floor the
// server declares for itself (engines.node / requires-python).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const ZOO = path.join(ROOT, "fixtures", "zoo");
const REAL_NODE = process.execPath;

const { resolveSpawnPlan, minimalGuiPath } = require(path.join(ROOT, "dist", "session.js"));
const {
  runtimeKindOf,
  versionSatisfies,
  analyzeRuntimeMismatch,
} = require(path.join(ROOT, "dist", "runtime-compare.js"));
const { runCheck } = require(path.join(ROOT, "dist", "check.js"));

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "plugpass-016-"));
}

function writeShim(file, body) {
  fs.writeFileSync(file, body, { mode: 0o755 });
}

// ------------------------------------------------------- dual resolution

test("0.1.6: minimalGuiPath is the documented baseline per platform; POSIX resolves twice", () => {
  assert.equal(minimalGuiPath("darwin", {}), "/usr/bin:/bin:/usr/sbin:/sbin");
  assert.equal(minimalGuiPath("linux", {}), "/usr/local/bin:/usr/bin:/bin");
  assert.equal(
    minimalGuiPath("win32", { SystemRoot: "C:\\Win" }),
    "C:\\Win\\System32;C:\\Win;C:\\Win\\System32\\Wbem",
  );
  const plan = resolveSpawnPlan("node", ["server.js"], {
    platform: "linux",
    env: { PATH: "/opt/fake:/usr/bin" },
    fileExists: (p) => p === "/opt/fake/node" || p === "/usr/bin/node",
  });
  assert.equal(plan.command, "node", "spawn still gets the bare command");
  assert.equal(plan.resolvedTarget, "/opt/fake/node", "caller PATH resolution");
  assert.equal(plan.guiResolvedTarget, "/usr/bin/node", "minimal GUI PATH resolution");
});

test("0.1.6: the win32 resolver also computes the GUI-PATH resolution", () => {
  const NODE_DIR = "C:\\Program Files\\nodejs";
  const plan = resolveSpawnPlan("node", ["server.js"], {
    platform: "win32",
    env: { Path: NODE_DIR, PATHEXT: ".EXE;.CMD", SystemRoot: "C:\\Windows" },
    fileExists: (p) =>
      p === `${NODE_DIR}\\node.exe` || p === "C:\\Windows\\System32\\node.exe",
  });
  assert.equal(plan.resolvedTarget, `${NODE_DIR}\\node.exe`);
  assert.equal(plan.guiResolvedTarget, "C:\\Windows\\System32\\node.exe");
});

// ------------------------------------------------------- kinds & ranges

test("0.1.6: runtimeKindOf knows node and python only", () => {
  assert.equal(runtimeKindOf("/usr/bin/node"), "node");
  assert.equal(runtimeKindOf("C:\\nodejs\\node.exe"), "node");
  assert.equal(runtimeKindOf("/usr/bin/python3"), "python");
  assert.equal(runtimeKindOf("/usr/bin/python3.11"), "python");
  assert.equal(runtimeKindOf("/usr/local/bin/python"), "python");
  assert.equal(runtimeKindOf("/usr/bin/deno"), null);
  assert.equal(runtimeKindOf("/usr/bin/bun"), null);
  assert.equal(runtimeKindOf("/opt/bin/frobnicate"), null);
  assert.equal(runtimeKindOf("/usr/bin/npx"), null);
});

test("0.1.6: versionSatisfies reads node engines ranges", () => {
  const v = (s) => s.split(".").map(Number);
  assert.equal(versionSatisfies(v("18.19.0"), ">=20", "node"), false);
  assert.equal(versionSatisfies(v("20.0.0"), ">=20", "node"), true);
  assert.equal(versionSatisfies(v("24.22.1"), ">=20", "node"), true);
  assert.equal(versionSatisfies(v("20.5.0"), "^20.1.0", "node"), true);
  assert.equal(versionSatisfies(v("21.0.0"), "^20.1.0", "node"), false);
  assert.equal(versionSatisfies(v("20.1.9"), "~20.1", "node"), true);
  assert.equal(versionSatisfies(v("20.2.0"), "~20.1", "node"), false);
  assert.equal(versionSatisfies(v("21.0.0"), "~20.1", "node"), false);
  assert.equal(versionSatisfies(v("20.9.0"), "20.x", "node"), true);
  assert.equal(versionSatisfies(v("21.0.0"), "20.x", "node"), false);
  assert.equal(versionSatisfies(v("21.0.0"), ">=18 <22", "node"), true);
  assert.equal(versionSatisfies(v("22.0.0"), ">=18 <22", "node"), false);
  assert.equal(versionSatisfies(v("24.0.0"), "*", "node"), true);
  assert.equal(versionSatisfies(v("24.0.0"), "banana", "node"), null, "unreadable floor does not apply");
});

test("0.1.6: versionSatisfies reads python requires-python specifiers", () => {
  const v = (s) => s.split(".").map(Number);
  assert.equal(versionSatisfies(v("3.9.0"), ">=3.10", "python"), false);
  assert.equal(versionSatisfies(v("3.11.0"), ">=3.10", "python"), true);
  assert.equal(versionSatisfies(v("3.12.0"), ">=3.9, <4", "python"), true);
  assert.equal(versionSatisfies(v("4.0.0"), ">=3.9, <4", "python"), false);
  assert.equal(versionSatisfies(v("3.11.0"), "~=3.10", "python"), true);
  assert.equal(versionSatisfies(v("4.0.0"), "~=3.10", "python"), false);
  assert.equal(versionSatisfies(v("3.11.4"), "==3.11.*", "python"), true);
  assert.equal(versionSatisfies(v("3.12.0"), "==3.11.*", "python"), false);
});

// ------------------------------------------------------- the comparison

const okProbe = (display) => ({
  status: "ok",
  version: display.replace(/^v/, "").split(".").map(Number),
  display,
});

test("0.1.6: differing resolutions warn RUNTIME_MISMATCH and pass; identical ones stay silent", async () => {
  const probes = {
    "/opt/shim/node": okProbe("v99.0.0"),
    "/usr/bin/node": okProbe("v24.22.1"),
  };
  const analysis = await analyzeRuntimeMismatch(
    {
      callerTarget: "/opt/shim/node",
      guiTarget: "/usr/bin/node",
      target: { command: "node", args: ["server.js"] },
      cwd: "/nowhere",
    },
    {
      probe: async (binary) => probes[binary],
      fileExists: () => false,
    },
  );
  assert.ok(analysis, "a mismatch is reported");
  assert.equal(analysis.fail, false, "a mismatch is a warning, not a fail");
  assert.match(analysis.text, /RUNTIME_MISMATCH/);
  assert.match(analysis.text, /\/opt\/shim\/node \(v99\.0\.0\)/);
  assert.match(analysis.text, /\/usr\/bin\/node \(v24\.22\.1\)/);
  assert.match(analysis.text, /Pin the absolute path/);

  const silent = await analyzeRuntimeMismatch(
    {
      callerTarget: "/usr/bin/node",
      guiTarget: "/usr/bin/node",
      target: { command: "node", args: ["server.js"] },
      cwd: "/nowhere",
    },
    { probe: async () => okProbe("v24.22.1"), fileExists: () => false },
  );
  assert.equal(silent, null, "identical resolutions print nothing new");
});

test("0.1.6: a declared floor violated by the GUI-resolved runtime fails L0's analysis", async () => {
  const dir = tmpDir();
  const entry = path.join(dir, "server.js");
  const manifest = path.join(dir, "package.json");
  const analysis = await analyzeRuntimeMismatch(
    {
      callerTarget: "/usr/bin/node",
      guiTarget: "/usr/bin/node",
      target: { command: "node", args: [entry] },
      cwd: dir,
    },
    {
      probe: async () => okProbe("v18.19.0"),
      fileExists: (p) => p === entry || p === manifest,
      readFile: (p) =>
        p === manifest
          ? JSON.stringify({ name: "x", engines: { node: ">=20" } })
          : null,
    },
  );
  assert.ok(analysis, "a floor violation is reported");
  assert.equal(analysis.fail, true);
  assert.match(analysis.text, /RUNTIME_MISMATCH fail/);
  assert.match(analysis.text, /engines\.node ">=20"/);
  assert.match(analysis.text, /package\.json/);
});

test("0.1.6: unknown binaries are never probed; a hung probe degrades to a timeout note", async () => {
  let probeCalls = 0;
  const unknown = await analyzeRuntimeMismatch(
    {
      callerTarget: "/opt/bin/frobnicate",
      guiTarget: "/usr/bin/frobnicate",
      target: { command: "frobnicate", args: ["server.js"] },
      cwd: "/nowhere",
    },
    {
      probe: async () => {
        probeCalls++;
        return okProbe("v1.0.0");
      },
      fileExists: () => false,
    },
  );
  assert.equal(unknown, null);
  assert.equal(probeCalls, 0, "an unrecognised binary is never executed to label it");

  const degraded = await analyzeRuntimeMismatch(
    {
      callerTarget: "/opt/shim/node",
      guiTarget: "/usr/bin/node",
      target: { command: "node", args: ["server.js"] },
      cwd: "/nowhere",
    },
    {
      probe: async (binary) =>
        binary === "/opt/shim/node"
          ? { status: "timeout" }
          : okProbe("v24.22.1"),
      fileExists: () => false,
    },
  );
  assert.ok(degraded, "the path difference still warns");
  assert.equal(degraded.fail, false);
  assert.match(degraded.text, /version unprobed \(timeout\)/);
});

// ------------------------------------------------------- end to end
// The fixtures below drive real PATH shims through a full check.
// POSIX only: the shims are shell scripts.

const GUI_NODE = ["/usr/local/bin/node", "/usr/bin/node"].find((p) =>
  fs.existsSync(p),
);

test("0.1.6 fixture: a stub node early on the caller PATH warns RUNTIME_MISMATCH, verdict PASS", async (t) => {
  if (process.platform === "win32" || !GUI_NODE) {
    t.skip("needs a POSIX shell and a node on the minimal GUI PATH");
    return;
  }
  const dir = tmpDir();
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  writeShim(
    path.join(binDir, "node"),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v99.0.0"; exit 0; fi\nexec "${REAL_NODE}" "$@"\n`,
  );
  const report = await runCheck(
    {
      command: "node",
      args: [path.join(ZOO, "good-server.js")],
      env: { PATH: `${binDir}:${process.env.PATH}` },
    },
    { timeoutMs: 5000 },
  );
  const l0 = report.layers.find((l) => l.layer === "L0");
  assert.match(l0.detail, /RUNTIME_MISMATCH/, l0.detail);
  assert.match(l0.detail, /v99\.0\.0/, l0.detail);
  assert.equal(l0.ok, true, "a mismatch warns; it does not fail");
  assert.equal(report.green, true, "the healthy server still passes");
});

test("0.1.6 fixture: engines.node above the GUI-resolved version fails L0", async (t) => {
  if (process.platform === "win32" || !GUI_NODE) {
    t.skip("needs a POSIX shell and a node on the minimal GUI PATH");
    return;
  }
  const dir = tmpDir();
  const entry = path.join(dir, "server.js");
  fs.copyFileSync(path.join(ZOO, "good-server.js"), entry);
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "floor-fixture", engines: { node: ">=99" } }),
  );
  const report = await runCheck(
    { command: REAL_NODE, args: [entry] },
    { timeoutMs: 5000 },
  );
  const l0 = report.layers.find((l) => l.layer === "L0");
  const l2 = report.layers.find((l) => l.layer === "L2");
  assert.match(l0.detail, /RUNTIME_MISMATCH fail/, l0.detail);
  assert.match(l0.detail, />=99/, l0.detail);
  assert.equal(l0.ok, false, "the declared floor decides L0");
  assert.equal(l2.ok, true, "the server itself ran fine — the floor is the verdict");
  assert.equal(report.green, false);
});

test("0.1.6 fixture: an unrecognised binary is never probed with --version", async (t) => {
  if (process.platform === "win32" || !GUI_NODE) {
    t.skip("needs a POSIX shell and a node on the minimal GUI PATH");
    return;
  }
  const dir = tmpDir();
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  const marker = path.join(dir, "probe-marker");
  writeShim(
    path.join(binDir, "frobnicate"),
    `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "--version" ]; then echo probed >> "${marker}"; fi\ndone\nexec "${REAL_NODE}" "$@"\n`,
  );
  const report = await runCheck(
    {
      command: "frobnicate",
      args: [path.join(ZOO, "good-server.js")],
      env: { PATH: `${binDir}:${process.env.PATH}` },
    },
    { timeoutMs: 5000 },
  );
  const l0 = report.layers.find((l) => l.layer === "L0");
  assert.equal(report.green, true);
  assert.doesNotMatch(l0.detail, /RUNTIME_MISMATCH (—|fail)/, l0.detail);
  assert.equal(
    fs.existsSync(marker),
    false,
    "plugpass must not execute an unknown binary just to label it",
  );
});

test("0.1.6 fixture: a node shim that hangs on --version degrades, and the run does not hang", async (t) => {
  if (process.platform === "win32" || !GUI_NODE) {
    t.skip("needs a POSIX shell and a node on the minimal GUI PATH");
    return;
  }
  const dir = tmpDir();
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  writeShim(
    path.join(binDir, "node"),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then exec sleep 30; fi\nexec "${REAL_NODE}" "$@"\n`,
  );
  const started = Date.now();
  const report = await runCheck(
    {
      command: "node",
      args: [path.join(ZOO, "good-server.js")],
      env: { PATH: `${binDir}:${process.env.PATH}` },
    },
    { timeoutMs: 5000 },
  );
  const elapsed = Date.now() - started;
  const l0 = report.layers.find((l) => l.layer === "L0");
  assert.match(l0.detail, /RUNTIME_MISMATCH/, l0.detail);
  assert.match(l0.detail, /version unprobed \(timeout\)/, l0.detail);
  assert.equal(l0.ok, true);
  assert.equal(report.green, true);
  assert.ok(elapsed < 20_000, `the probe timeout bounds the run (took ${elapsed}ms)`);
});
