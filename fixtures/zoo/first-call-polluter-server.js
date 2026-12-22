// ZOO ANIMAL: first-call-polluter-server
// A server with a spotless handshake that prints a non-protocol line
// to stdout the first time a tool is actually CALLED (a lazy logger
// initialized on first use). The default plugpass check issues no
// tools/call, so this pollution is outside its coverage — the L1
// pass must disclose that (0.1.5 audit K3). Under --eval, the real
// tool call happens and L1 must FAIL.
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
let polluted = false;
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const reply = (result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
  if (msg.method === "initialize") {
    reply({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "first-call-polluter", version: "1.0.0" },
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
    if (!polluted) {
      polluted = true;
      process.stdout.write("lazy logger initialized on first tool call\n");
    }
    reply({
      content: [{ type: "text", text: "Sunny in Honolulu, 84F." }],
      isError: false,
    });
  } else if (msg.method === "ping") {
    reply({});
  }
});
