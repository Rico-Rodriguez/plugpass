// ZOO ANIMAL: flaky-server
// A valid server with a transient fault: the FIRST well-formed call to
// get_weather fails with a temporary error; every later well-formed
// call succeeds. Malformed calls always get the good descriptive
// error. Used by the fix-4 test: when a retry succeeds, the L4 detail
// must disclose the earlier failed attempt instead of reporting a
// clean first-try success (Run 2 synthesis #4).
const readline = require("readline");
let validCalls = 0;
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
      serverInfo: { name: "flaky-weather", version: "1.0.0" },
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
      reply({
        content: [
          {
            type: "text",
            text: 'Invalid arguments for get_weather: "city" is required and must be a non-empty string — it is the name of the city to get the current weather for, e.g. "Honolulu".',
          },
        ],
        isError: true,
      });
      return;
    }
    validCalls++;
    if (validCalls === 1) {
      reply({
        content: [{ type: "text", text: "temporary upstream failure — please retry the same call" }],
        isError: true,
      });
    } else {
      reply({ content: [{ type: "text", text: `Sunny, 84F in ${city}` }] });
    }
  }
});
