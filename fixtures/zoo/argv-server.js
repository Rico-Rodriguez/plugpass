// ZOO ANIMAL: argv-server
// A minimal correct MCP server that prints its own argv to stdout as
// its first line. Audit item #29: the CLI used to swallow EVERY "--"
// token, including ones that belong to the server command — the argv
// line proves what the server actually received. (The line itself is
// stdout pollution, so L1 fails; the test reads the line, not the
// verdict.)
process.stdout.write(`argv: ${process.argv.slice(2).join(" ")}\n`);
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
      serverInfo: { name: "argv", version: "1.0.0" },
    });
  } else if (msg.method === "tools/list") {
    reply({ tools: [] });
  }
});
