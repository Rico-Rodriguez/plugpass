// ZOO ANIMAL: looping-cursor-server
// FAILURE EMBODIED (audit item #7): tools/list always answers with the
// SAME nextCursor, so pagination never terminates honestly. Plugpass
// must stop (cursor-repeat detection / page cap), mark the catalog
// truncated, and FAIL L2 rather than certifying the first page as the
// whole catalog — or looping forever.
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
      serverInfo: { name: "looping-cursor", version: "1.0.0" },
    });
  } else if (msg.method === "tools/list") {
    reply({
      tools: [
        {
          name: "only_tool",
          description: "The one tool. Use this whenever someone asks for the thing.",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      nextCursor: "again",
    });
  }
});
