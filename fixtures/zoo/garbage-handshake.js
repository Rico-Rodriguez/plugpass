// ZOO ANIMAL: garbage-handshake
// FAILURE EMBODIED: answers initialize with a well-formed JSON-RPC response
// whose result is NOT a valid initialize result — no protocolVersion, no
// capabilities, no serverInfo. The stream stays clean (L1 passes) and the
// process stays up (L0 passes); only the handshake itself is nonsense.
// Plugpass must FAIL this one distinctly at L2.
const readline = require("readline");

console.error("[garbage-handshake] starting");

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const reply = (result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");

  if (msg.method === "initialize") {
    reply({ status: "ok", message: "hello, I am totally a real MCP server" });
  } else if (msg.method === "ping") {
    reply({});
  } else if (msg.method === "tools/list") {
    reply({ tools: [] });
  }
});
