// ZOO ANIMAL: resources-only-server
// A correct MCP server that offers RESOURCES, not tools: its negotiated
// capabilities carry no `tools` entry, and it answers tools/list with
// -32601 (method not found), exactly as the spec allows. Audit item
// #16: plugpass used to demand tools/list anyway and fail L2. The
// negotiated capabilities decide what may be asked; this server is
// GREEN with zero tools.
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
      capabilities: { resources: {} },
      serverInfo: { name: "resources-only", version: "1.0.0" },
    });
  } else if (msg.method === "tools/list") {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "Method not found: tools/list" },
      }) + "\n",
    );
  }
});
