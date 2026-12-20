// ZOO ANIMAL: shutdown-banner-server
// A correct MCP server that prints a farewell line to stdout when it
// receives SIGTERM. Audit item #20: plugpass's own dispose() provoked
// that line (stdin end + SIGTERM before flushing stdout) and then
// counted it as session pollution, failing L1 for output plugpass
// itself caused. Teardown noise must not be judged: this server is
// GREEN, banner and all.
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
      serverInfo: { name: "shutdown-banner", version: "1.0.0" },
    });
  } else if (msg.method === "tools/list") {
    reply({ tools: [] });
  }
});
process.on("SIGTERM", () => {
  process.stdout.write("server shutting down, goodbye\n", () => process.exit(0));
});
