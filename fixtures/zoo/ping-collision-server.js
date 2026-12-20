// ZOO ANIMAL: ping-collision-server
// A correct MCP server that, on initialize, FIRST sends its own
// server-initiated `ping` request using id 1 — the same id plugpass is
// using for the initialize call — and only then sends the initialize
// result. Audit item #15: plugpass used to resolve the pending
// initialize call with the ping request (it has an id and no result),
// failing L2 with a bogus "missing serverInfo". Server requests must
// never consume client-call slots; ping gets an answer, the real
// result completes the handshake.
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n",
    );
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "ping-collision", version: "1.0.0" },
        },
      }) + "\n",
    );
  } else if (msg.method === "tools/list") {
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }) + "\n",
    );
  }
  // Responses to our ping (id 1, with result) are simply ignored.
});
