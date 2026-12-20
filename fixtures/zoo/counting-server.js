// ZOO ANIMAL: counting-server
// A correct MCP server (one weather tool) that appends one line per
// tools/call to the file named by PLUGPASS_CALLS_FILE. Tests use the
// file to count REAL executions server-side — the ground truth for the
// --max-tools execution cap (audit item #9): the model may ask for ten
// calls; the server must only ever see the capped number.
const fs = require("fs");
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
      serverInfo: { name: "counting", version: "1.0.0" },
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
    if (process.env.PLUGPASS_CALLS_FILE) {
      fs.appendFileSync(
        process.env.PLUGPASS_CALLS_FILE,
        `${msg.params && msg.params.name}\n`,
      );
    }
    const city = msg.params && msg.params.arguments && msg.params.arguments.city;
    if (typeof city !== "string" || city.length === 0) {
      reply({
        content: [{ type: "text", text: 'Error: "city" is required — pass a city name, e.g. "Honolulu".' }],
        isError: true,
      });
    } else {
      reply({ content: [{ type: "text", text: `Sunny in ${city}, 84F` }] });
    }
  }
});
