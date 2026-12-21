// ZOO ANIMAL: legacy-protocol-server
// A healthy server that still negotiates the ORIGINAL MCP protocol
// revision, 2024-11-05 — the shape of the reference GitHub, Puppeteer
// and database servers. Real hosts accept that revision, so plugpass
// must pass L2 and reach GREEN, with the legacy revision DISCLOSED in
// the L2 detail (owner decision, Dec 20 2026). Everything else about
// this server is the good-server shape.
const readline = require("readline");

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const reply = (result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");

  if (msg.method === "initialize") {
    reply({
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "legacy-weather", version: "1.0.0" },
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
    } else {
      reply({ content: [{ type: "text", text: `Sunny, 84F in ${city}` }] });
    }
  }
});
