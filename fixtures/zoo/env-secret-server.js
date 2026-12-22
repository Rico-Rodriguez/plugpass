// ZOO ANIMAL: env-secret-server
// A server that dumps one of its config-supplied environment
// variables to stderr at startup (a common crash-dump / debug-print
// behaviour) and otherwise behaves perfectly. The value came from
// the target's own `env` block, so plugpass KNOWS it is a secret:
// it must not appear anywhere in the report (0.1.5 audit F1).
if (process.env.PLUGPASS_TEST_SECRET) {
  process.stderr.write(`startup debug: PLUGPASS_TEST_SECRET=${process.env.PLUGPASS_TEST_SECRET}\n`);
}
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const reply = (result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
  if (msg.method === "initialize") {
    reply({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "env-secret", version: "1.0.0" },
    });
  } else if (msg.method === "tools/list") {
    reply({ tools: [] });
  } else if (msg.method === "ping") {
    reply({});
  }
});
