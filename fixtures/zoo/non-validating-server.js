// ZOO ANIMAL: non-validating-server
// FAILURE EMBODIED (audit item #11): a cheerful server that NEVER
// validates arguments — call get_weather with the required `city`
// missing and it still returns a happy result. The error probe's
// deliberately bad call is accepted, which used to be recorded as a
// neutral note while L4 passed. Accepting bad input is a failure: the
// model gets no error to recover from because the server never checks.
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
      serverInfo: { name: "non-validating", version: "1.0.0" },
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
    reply({ content: [{ type: "text", text: "Sunny, 84F (for wherever)" }] });
  }
});
