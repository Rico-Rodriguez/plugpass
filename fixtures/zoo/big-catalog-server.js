// ZOO ANIMAL: big-catalog-server
// A healthy server whose tools/list response is a single JSON-RPC
// line larger than 1 MiB (hundreds of tools with long descriptions).
// MCP stdio framing is one message per line, so this is legitimate
// protocol traffic. Plugpass's old 1 MiB unterminated-line flush
// split the line into fragments: the handshake starved and L1 failed
// the fragments as pollution — a false FAIL for plugpass's own cap
// (0.1.5 audit F3). The cap is 16 MiB now; this catalog must pass.
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
const DESC =
  "A generated catalog tool with a deliberately long description so the tools/list response exceeds one mebibyte on a single line. " +
  "It does nothing but exist, in large numbers, with plenty of words around it. ".repeat(6);
const tools = [];
for (let i = 0; i < 700; i++) {
  tools.push({
    name: `catalog_tool_${i}`,
    description: `${DESC} (tool ${i})`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look up with this catalog tool" },
      },
      required: ["query"],
    },
  });
}
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const reply = (result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
  if (msg.method === "initialize") {
    reply({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "big-catalog", version: "1.0.0" },
    });
  } else if (msg.method === "tools/list") {
    reply({ tools });
  } else if (msg.method === "ping") {
    reply({});
  }
});
