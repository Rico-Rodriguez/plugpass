// ZOO ANIMAL: opaque-error-server
// FAILURE EMBODIED: error messages an AI cannot recover from. The tool is
// described well and works when called correctly — but a bad call comes
// back as "ERR 47", which names no field, no cause, and no fix. A model
// (or a person) has nothing to correct from, so the error-path probe can
// never recover. Compare good-server.js, whose error names the field.
// Plugpass must FAIL this one at L4 with:
//   error probe: error unrecoverable
const readline = require("readline");

console.error("[opaque-error-server] starting, logs on stderr where they belong");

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
      serverInfo: { name: "opaque-errors", version: "1.0.0" },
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
    const city = msg.params.arguments && msg.params.arguments.city;
    if (typeof city !== "string" || city.trim().length === 0) {
      // The whole failure, in four characters and a space: no field named,
      // no cause given, nothing an AI can fix its call from.
      reply({ content: [{ type: "text", text: "ERR 47" }], isError: true });
    } else {
      reply({ content: [{ type: "text", text: `Sunny, 84F in ${city}` }] });
    }
  }
});
