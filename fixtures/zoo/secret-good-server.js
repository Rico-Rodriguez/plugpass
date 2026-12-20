// ZOO ANIMAL: secret-good-server — a healthy server whose stderr log line
// contains credential-shaped material; the report's stderr excerpt must
// redact it.
// A minimal, CORRECT MCP stdio server (hand-rolled JSON-RPC, no SDK).
// Logs go to stderr only; stdout carries protocol messages and nothing else.
// Plugpass must call this one GREEN.
const readline = require("readline");

console.error("[secret-good-server] key sk-abcdefgh12345678 and Bearer abcdef123456 on stderr");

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
      serverInfo: { name: "good-weather", version: "1.0.0" },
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
      // A good server's error tells an AI exactly what to fix: it names the
      // field, says what is wrong with it, and says what belongs there.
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
