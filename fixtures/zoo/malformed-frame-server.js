// ZOO ANIMAL: malformed-frame-server
// FAILURE EMBODIED (audit item #6): an otherwise-correct server that
// emits one frame which is JSON and claims to be JSON-RPC 2.0 but is
// NOT a well-formed message: {"jsonrpc":"2.0","id":false} — a boolean
// id is illegal. The old syntax check (jsonrpc field + presence of id)
// waved it through L1 and even the strict profile. It must fail both.
const readline = require("readline");
process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: false }) + "\n");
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
      serverInfo: { name: "malformed-frame", version: "1.0.0" },
    });
  } else if (msg.method === "tools/list") {
    reply({ tools: [] });
  }
});
