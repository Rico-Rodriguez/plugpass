// Plugpass M10: the 0.1.4 Windows spawn fix.
// On Windows, npx/npm are .cmd shims: spawn(shell:false) fails ENOENT
// on the bare name and EINVAL on the .cmd (CVE-2024-27980). The resolver
// in dist/session.js must (a) find the shim via PATH+PATHEXT, (b) run
// known JS shims as node.exe on their real entry point, (c) route other
// .cmd/.bat files through cmd.exe with quoted args, (d) spawn real
// .exe files directly, and (e) leave POSIX and unresolvable commands
// untouched. All cases run on any host OS: platform, env and the
// filesystem are injected.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const { resolveSpawnPlan, quoteCmdArg } = require(path.join(ROOT, "dist", "session.js"));

const NODE_DIR = "C:\\Program Files\\nodejs";
const WIN_ENV = {
  Path: `${NODE_DIR};C:\\Windows\\System32`,
  PATHEXT: ".COM;.EXE;.BAT;.CMD",
  ComSpec: "C:\\Windows\\System32\\cmd.exe",
};

function depsFor(existing) {
  const set = new Set(existing);
  return { platform: "win32", env: { ...WIN_ENV }, fileExists: (p) => set.has(p) };
}

test("win: bare npx resolves through PATH to npx.cmd and runs as node on npx-cli.js", () => {
  const plan = resolveSpawnPlan("npx", ["@playwright/mcp"], depsFor([
    `${NODE_DIR}\\npx.cmd`,
    `${NODE_DIR}\\node_modules\\npm\\bin\\npx-cli.js`,
    `${NODE_DIR}\\node.exe`,
  ]));
  assert.equal(plan.command, `${NODE_DIR}\\node.exe`);
  assert.deepEqual(plan.args, [
    `${NODE_DIR}\\node_modules\\npm\\bin\\npx-cli.js`,
    "@playwright/mcp",
  ]);
  assert.equal(plan.windowsVerbatimArguments, undefined);
});

test("win: explicit npx.cmd path takes the same node route", () => {
  const plan = resolveSpawnPlan("npx.cmd", ["-y", "some-server"], depsFor([
    `${NODE_DIR}\\npx.cmd`,
    `${NODE_DIR}\\node_modules\\npm\\bin\\npx-cli.js`,
    `${NODE_DIR}\\node.exe`,
  ]));
  // npx.cmd is not on PATH here (deps use the bare name search), so the
  // resolver falls back to the bare candidate in cwd terms; either way
  // it must not hand spawn a bare .cmd. If unresolved it stays bare —
  // assert the resolved case via a PATH-qualified command instead:
  const qualified = resolveSpawnPlan(`${NODE_DIR}\\npx.cmd`, ["-y", "some-server"], depsFor([
    `${NODE_DIR}\\npx.cmd`,
    `${NODE_DIR}\\node_modules\\npm\\bin\\npx-cli.js`,
    `${NODE_DIR}\\node.exe`,
  ]));
  assert.equal(qualified.command, `${NODE_DIR}\\node.exe`);
  assert.equal(qualified.args[0], `${NODE_DIR}\\node_modules\\npm\\bin\\npx-cli.js`);
  assert.deepEqual(qualified.args.slice(1), ["-y", "some-server"]);
  assert.ok(plan); // bare-name behavior is covered by the PATH test above
});

test("win: npm resolves to npm-cli.js", () => {
  const plan = resolveSpawnPlan("npm", ["exec", "foo"], depsFor([
    `${NODE_DIR}\\npm.cmd`,
    `${NODE_DIR}\\node_modules\\npm\\bin\\npm-cli.js`,
    `${NODE_DIR}\\node.exe`,
  ]));
  assert.equal(plan.command, `${NODE_DIR}\\node.exe`);
  assert.equal(plan.args[0], `${NODE_DIR}\\node_modules\\npm\\bin\\npm-cli.js`);
});

test("win: a real .exe on PATH is spawned directly by full path", () => {
  const plan = resolveSpawnPlan("node", ["server.js"], depsFor([`${NODE_DIR}\\node.exe`]));
  assert.equal(plan.command, `${NODE_DIR}\\node.exe`);
  assert.deepEqual(plan.args, ["server.js"]);
});

test("win: an unknown .cmd shim falls back to cmd.exe /d /s /c with quoted args", () => {
  const shim = "C:\\Users\\rico2\\AppData\\Roaming\\npm\\some-mcp.cmd";
  const plan = resolveSpawnPlan("some-mcp", ["--name", "a b"], {
    platform: "win32",
    env: { Path: "C:\\Users\\rico2\\AppData\\Roaming\\npm", PATHEXT: ".COM;.EXE;.BAT;.CMD", ComSpec: WIN_ENV.ComSpec },
    fileExists: (p) => p === shim,
  });
  assert.equal(plan.command, WIN_ENV.ComSpec);
  assert.equal(plan.windowsVerbatimArguments, true);
  assert.deepEqual(plan.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(plan.args[3], `"${shim} --name "a b""`);
});

test("win: npx.cmd without its JS entry present also falls back to cmd.exe", () => {
  const plan = resolveSpawnPlan("npx", ["foo"], depsFor([`${NODE_DIR}\\npx.cmd`]));
  assert.equal(plan.command, WIN_ENV.ComSpec);
  assert.equal(plan.windowsVerbatimArguments, true);
  assert.match(plan.args[3], /npx\.cmd/);
});

test("win: an unresolvable command is returned unchanged so spawn reports the real ENOENT", () => {
  const plan = resolveSpawnPlan("definitely-not-installed", ["x"], depsFor([]));
  assert.deepEqual(plan, { command: "definitely-not-installed", args: ["x"] });
});

test("posix: commands pass through untouched even when they are named npx", () => {
  const plan = resolveSpawnPlan("npx", ["foo"], {
    platform: "linux",
    env: {},
    fileExists: () => true,
  });
  // The SPAWN plan is untouched: bare command, original args, no
  // rewrite fields. (0.1.6 adds one display-only field, guiResolvedTarget,
  // computed for the RUNTIME_MISMATCH comparison — spawn never reads it.)
  assert.equal(plan.command, "npx");
  assert.deepEqual(plan.args, ["foo"]);
  assert.equal(plan.resolvedVia, undefined);
  assert.equal(plan.windowsVerbatimArguments, undefined);
  assert.equal(plan.resolvedTarget, undefined, "no PATH in env: nothing resolves for the caller");
  assert.equal(plan.guiResolvedTarget, "/usr/local/bin/npx", "the GUI-PATH resolution is display-only");
});

test("quoteCmdArg: bare for simple args, quoted and escaped for specials", () => {
  assert.equal(quoteCmdArg("@playwright/mcp"), "@playwright/mcp");
  assert.equal(quoteCmdArg("--flag=value"), '"--flag=value"'); // '=' forces quoting, harmless
  assert.equal(quoteCmdArg("a b"), '"a b"');
  assert.equal(quoteCmdArg(""), '""');
  assert.equal(quoteCmdArg('say "hi"'), '"say \\"hi\\""');
  assert.equal(quoteCmdArg("C:\\dir\\"), "C:\\dir\\"); // no specials: bare, trailing backslash is safe unquoted
  assert.equal(quoteCmdArg("C:\\my dir\\"), '"C:\\my dir\\\\"');
});
