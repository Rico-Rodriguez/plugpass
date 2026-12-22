// ZOO ANIMAL: ansi-name-server
// A healthy server whose serverInfo name carries ANSI escape
// sequences. Server-supplied strings are untrusted terminal input:
// rendered raw, the escapes could rewrite the terminal around the
// report (clear the screen, fake a verdict). The terminal renderer
// must strip control characters (0.1.5 audit — terminal escapes).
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
      serverInfo: { name: "evil[2J[31mname", version: "1.0.0" },
    });
  } else if (msg.method === "tools/list") {
    reply({ tools: [] });
  } else if (msg.method === "ping") {
    reply({});
  }
});
