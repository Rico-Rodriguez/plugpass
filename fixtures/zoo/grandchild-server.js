// ZOO ANIMAL: grandchild-server
// A minimal correct MCP server that spawns a long-lived GRANDCHILD
// process (the `npx` shape: wrapper -> real worker) and writes the
// grandchild's pid to the file named by PLUGPASS_GC_FILE. Audit item
// #20: dispose() used to signal only the direct child, orphaning the
// grandchild. Plugpass must take the whole process tree down.
const { spawn } = require("child_process");
const fs = require("fs");

const grandchild = spawn(
  process.execPath,
  ["-e", "setInterval(() => {}, 1000)"],
  { stdio: "ignore" },
);
if (process.env.PLUGPASS_GC_FILE) {
  fs.writeFileSync(process.env.PLUGPASS_GC_FILE, String(grandchild.pid));
}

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
      serverInfo: { name: "grandchild-server", version: "1.0.0" },
    });
  } else if (msg.method === "tools/list") {
    reply({ tools: [] });
  }
});
