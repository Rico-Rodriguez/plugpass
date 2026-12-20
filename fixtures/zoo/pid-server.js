// ZOO ANIMAL: pid-server
// A minimal CORRECT MCP server that also writes its own pid to the file
// named by the PLUGPASS_PID_FILE env var (supplied via config env, so it
// survives plugpass's environment scrubbing). Tests use the pid file to
// prove the process is really gone after a check — including when the
// eval blows up mid-run (audit item #19: dispose() was skipped on
// provider errors, orphaning the child).
const fs = require("fs");
if (process.env.PLUGPASS_PID_FILE) {
  fs.writeFileSync(process.env.PLUGPASS_PID_FILE, String(process.pid));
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
      serverInfo: { name: "pid-server", version: "1.0.0" },
    });
  } else if (msg.method === "tools/list") {
    reply({
      tools: [
        {
          name: "get_weather",
          description: "Get the current weather for a city. Use this whenever someone asks about weather conditions in a place.",
          inputSchema: {
            type: "object",
            properties: { city: { type: "string", description: "City name, e.g. Honolulu" } },
            required: ["city"],
          },
        },
      ],
    });
  } else if (msg.method === "tools/call") {
    reply({ content: [{ type: "text", text: "Sunny, 84F" }] });
  }
});
