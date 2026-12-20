// Plugpass M6 test suite: the OpenAI-compatible endpoint option
// (--eval-base-url / OPENAI_BASE_URL). Conventions match the earlier
// suites: CLI-level tests spawn dist/cli.js with spawnSync; the
// "provider" is test/stub-openai.js spawned as its OWN process (an
// in-process server would deadlock against spawnSync's blocked event
// loop). No external network — 127.0.0.1 ephemeral ports only.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "dist", "cli.js");
const ZOO = path.join(ROOT, "fixtures", "zoo");
const NODE = process.execPath;

const { openAiEndpoint } = require(path.join(ROOT, "dist", "models", "openai.js"));

function runCli(args, env = {}) {
  const clean = { ...process.env };
  delete clean.OPENAI_BASE_URL;
  delete clean.OPENAI_API_KEY;
  delete clean.ANTHROPIC_API_KEY;
  const res = spawnSync(NODE, [CLI, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    cwd: ROOT,
    env: { ...clean, ...env },
  });
  assert.notEqual(res.status, null, `CLI did not exit (error: ${res.error})`);
  return res;
}

/** Spawn the stub provider process; resolves {child, origin, requests()}. */
function startStub() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plugpass-m6-"));
  const recordPath = path.join(dir, "requests.jsonl");
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [path.join(__dirname, "stub-openai.js"), recordPath], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let buf = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("stub-openai did not announce a URL"));
    }, 10_000);
    child.stderr.on("data", (d) => {
      buf += d.toString();
      const m = /plugpass-fixture-url (\S+)/.exec(buf);
      if (m) {
        clearTimeout(timer);
        resolve({
          child,
          origin: m[1],
          requests: () =>
            fs.existsSync(recordPath)
              ? fs.readFileSync(recordPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
              : [],
        });
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

const GOOD = path.join(ZOO, "good-server.js");
const KEY = { OPENAI_API_KEY: "test-key-123" };
const ONLY_L4 = ["check", "--timeout", "5000", "--only", "L0,L1,L2,L3,L4"];

// ------------------------------------------------------------- unit ---

test("endpoint resolution: default, base, trailing slash, full endpoint", () => {
  assert.equal(
    openAiEndpoint(undefined),
    "https://api.openai.com/v1/chat/completions",
  );
  assert.equal(
    openAiEndpoint("https://api.groq.com/openai/v1"),
    "https://api.groq.com/openai/v1/chat/completions",
  );
  assert.equal(
    openAiEndpoint("http://127.0.0.1:1234/v1/"),
    "http://127.0.0.1:1234/v1/chat/completions",
  );
  assert.equal(
    openAiEndpoint("https://example.com/v1/chat/completions"),
    "https://example.com/v1/chat/completions",
  );
});

// -------------------------------------------------------- end-to-end ---

test("eval runs against a custom OpenAI-compatible base URL", async () => {
  const stub = await startStub();
  try {
    const res = runCli(
      [
        ...ONLY_L4,
        "--eval", "--provider", "openai", "--model", "stub-model",
        "--eval-base-url", `${stub.origin}/v1`,
        "--", NODE, GOOD,
      ],
      KEY,
    );
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /GREEN/);
    const requests = stub.requests();
    assert.ok(requests.length >= 1, "the stub saw at least one request");
    for (const r of requests) {
      assert.equal(r.method, "POST");
      assert.equal(r.url, "/v1/chat/completions");
      assert.equal(r.authorization, "Bearer test-key-123");
      assert.equal(r.model, "stub-model");
    }
  } finally {
    stub.child.kill("SIGKILL");
  }
});

test("a base URL that already ends in /chat/completions is used verbatim", async () => {
  const stub = await startStub();
  try {
    const res = runCli(
      [
        ...ONLY_L4,
        "--eval-base-url", `${stub.origin}/custom/chat/completions`,
        "--", NODE, GOOD,
      ],
      KEY,
    );
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const requests = stub.requests();
    assert.ok(requests.length >= 1);
    assert.equal(requests[0].url, "/custom/chat/completions");
  } finally {
    stub.child.kill("SIGKILL");
  }
});

test("--eval-base-url alone implies the openai provider and the eval", async () => {
  const stub = await startStub();
  try {
    const res = runCli(
      [
        "check", "--timeout", "5000", "--only", "L4",
        "--eval-base-url", `${stub.origin}/v1`,
        "--", NODE, GOOD,
      ],
      KEY,
    );
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.ok(stub.requests().length >= 1);
  } finally {
    stub.child.kill("SIGKILL");
  }
});

test("OPENAI_BASE_URL is the fallback when the flag is absent", async () => {
  const stub = await startStub();
  try {
    const res = runCli(
      [
        ...ONLY_L4,
        "--eval", "--provider", "openai",
        "--", NODE, GOOD,
      ],
      { ...KEY, OPENAI_BASE_URL: `${stub.origin}/v1` },
    );
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const requests = stub.requests();
    assert.ok(requests.length >= 1);
    assert.equal(requests[0].url, "/v1/chat/completions");
  } finally {
    stub.child.kill("SIGKILL");
  }
});

// ------------------------------------------------------------- errors ---

test("--eval-base-url with a non-openai provider is a clear exit-2 error", () => {
  const res = runCli(
    [
      "check",
      "--eval", "--provider", "anthropic",
      "--eval-base-url", "http://127.0.0.1:9/v1",
      "--", NODE, GOOD,
    ],
    { ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "y" },
  );
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stderr, /--eval-base-url only applies to the openai provider/);
});

test("an invalid --eval-base-url is rejected before anything runs", () => {
  const res = runCli(
    ["check", "--eval-base-url", "not a url", "--", NODE, GOOD],
    KEY,
  );
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stderr, /--eval-base-url is not a valid URL/);
});

test("a missing key with a custom endpoint names the placeholder allowance", () => {
  const res = runCli(
    ["check", "--eval-base-url", "http://127.0.0.1:9/v1", "--", NODE, GOOD],
    {},
  );
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stderr, /OPENAI_API_KEY is not set/);
  assert.match(res.stderr, /placeholder/);
});
