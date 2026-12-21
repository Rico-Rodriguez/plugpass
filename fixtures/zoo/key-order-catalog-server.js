// ZOO ANIMAL: key-order-catalog-server
// tools/list returns the SAME tool twice over, but the second list
// serializes every object with its keys in a different order (tool,
// inputSchema, properties, and the property schemas themselves).
// The catalog did not change — only the serialization did. The FG-2
// recheck must compare canonically and report NO change (Run 2
// synthesis #5: raw JSON.stringify comparison read key order as a
// catalog change).
const readline = require("readline");
let listCalls = 0;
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
      serverInfo: { name: "key-order-catalog", version: "1.0.0" },
    });
  } else if (msg.method === "ping") {
    reply({});
  } else if (msg.method === "tools/list") {
    listCalls++;
    const tool =
      listCalls === 1
        ? {
            name: "get_weather",
            description: "Get the current weather for a city. Use this whenever someone asks about weather conditions in a place.",
            inputSchema: {
              type: "object",
              properties: {
                city: { type: "string", description: "City name, e.g. Honolulu" },
                units: { type: "string", description: "Unit system, metric or imperial" },
              },
              required: ["city"],
            },
          }
        : {
            inputSchema: {
              required: ["city"],
              properties: {
                units: { description: "Unit system, metric or imperial", type: "string" },
                city: { description: "City name, e.g. Honolulu", type: "string" },
              },
              type: "object",
            },
            description: "Get the current weather for a city. Use this whenever someone asks about weather conditions in a place.",
            name: "get_weather",
          };
    reply({ tools: [tool] });
  } else if (msg.method === "tools/call") {
    reply({ content: [{ type: "text", text: "Sunny, 84F" }] });
  }
});
