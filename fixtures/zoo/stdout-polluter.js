// ZOO ANIMAL: stdout-polluter
// FAILURE EMBODIED: prints "Loading config..." to STDOUT at startup.
// Hosts read stdout as the protocol stream; that line is not JSON-RPC, so
// strict hosts fail to load the server — silently. Everything else about
// this server is correct, which is exactly why the bug eats people's weeks:
// it cost a production builder three weeks (see SPEC.md §2).
// Plugpass must FAIL this one at L1, quoting the offending line.
process.stdout.write("Loading config...\n");

const readline = require("readline");
console.error("[stdout-polluter] starting");

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const reply = (result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");

  if (msg.method === "initialize") {
    reply({
      protocolVersion: msg.params && msg.params.protocolVersion ? msg.params.protocolVersion : "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "polluter-weather", version: "1.0.0" },
    });
  } else if (msg.method === "ping") {
    reply({});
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
  } else if (msg.method === "tools/call" && msg.params && msg.params.name === "get_weather") {
    reply({ content: [{ type: "text", text: `Sunny, 84F in ${msg.params.arguments.city}` }] });
  }
});
