// ZOO ANIMAL: lazy-polluter-server
// FAILURE EMBODIED (audit item #12): a perfectly behaved server at
// startup and through the handshake — that prints a deprecation warning
// to STDOUT ~700ms later, on a timer, the way real dependencies do.
// A checker that disposes the session the instant tools/list returns
// (the old L1/L5 behaviour) never sees the line and reports the stream
// clean. Plugpass must FAIL this one at L1 (and under strict profiles)
// because it keeps watching stdout through an observation window.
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
      serverInfo: { name: "lazy-polluter", version: "1.0.0" },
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
  }
});

setTimeout(() => {
  process.stdout.write("WARNING: the frobnicate option is deprecated and will be removed\n");
}, 700);
