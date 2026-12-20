// ZOO ANIMAL: array-capabilities-server
// Its initialize result carries `capabilities: []` — an ARRAY, not the
// capabilities object the protocol requires. That is an invalid
// initialize result: L2 must FAIL, not treat it as a tools-less server.
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const reply = (result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
  if (msg.method === "initialize") {
    reply({
      protocolVersion: msg.params && msg.params.protocolVersion ? msg.params.protocolVersion : "2025-06-18",
      capabilities: [],
      serverInfo: { name: "array-capabilities", version: "1.0.0" },
    });
  } else if (msg.method === "ping") {
    reply({});
  } else if (msg.method === "tools/list") {
    reply({ tools: [] });
  }
});
