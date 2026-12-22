// ZOO ANIMAL: bad-capabilities-server
// initialize answers with `capabilities: { tools: true }` — the tools
// capability is present but is not an object, which the protocol does
// not allow. Plugpass used to read any non-object tools capability
// as "no tools capability" and certify a valid no-tools server
// (0.1.5 audit F9). L2 must fail this as an invalid initialize result.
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
      capabilities: { tools: true },
      serverInfo: { name: "bad-capabilities", version: "1.0.0" },
    });
  } else if (msg.method === "ping") {
    reply({});
  }
});
