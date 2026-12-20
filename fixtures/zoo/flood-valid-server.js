// ZOO ANIMAL: flood-valid-server
// Floods >10,000 valid JSON-RPC notification lines during initialize
// (beyond the session retention cap) and nothing else wrong. L1 must
// PASS, disclosing how many lines were dropped beyond the cap.
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const reply = (result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
  if (msg.method === "initialize") {
    let flood = "";
    for (let i = 0; i < 10050; i++) {
      flood += JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { i } }) + "\n";
    }
    process.stdout.write(flood);
    reply({
      protocolVersion: msg.params && msg.params.protocolVersion ? msg.params.protocolVersion : "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "flood-valid", version: "1.0.0" },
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
  }
});
