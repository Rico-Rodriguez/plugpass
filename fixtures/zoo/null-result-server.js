// ZOO ANIMAL: null-result-server
// FAILURE EMBODIED (audit item #8): tools/call is answered with
// `result: null` — not a CallToolResult object at all. Plugpass used to
// fabricate `{}` from the null and score the call "called OK". The
// truthful verdict is call-failed: the server did not return a result.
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
      serverInfo: { name: "null-result", version: "1.0.0" },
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
    reply(null);
  }
});
