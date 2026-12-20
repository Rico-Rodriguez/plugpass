// ZOO ANIMAL: string-id-server
// A correct MCP server that echoes response ids as STRINGS ("1"
// instead of 1). JSON-RPC permits string ids, and the spec's own
// examples use them. Audit item #15: plugpass keyed pending calls by
// the raw numeric id, so a string echo never matched and every call
// timed out — a false L2 failure against a spec-legal server.
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const reply = (result) =>
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: String(msg.id), result }) + "\n",
    );
  if (msg.method === "initialize") {
    reply({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "string-id", version: "1.0.0" },
    });
  } else if (msg.method === "tools/list") {
    reply({ tools: [] });
  }
});
