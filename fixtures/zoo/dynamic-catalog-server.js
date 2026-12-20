// ZOO ANIMAL: dynamic-catalog-server
// A legitimate DYNAMIC server: its tool catalog changes between the
// first and second tools/list in a session (a get_forecast tool
// appears), AND it announces the change the way the MCP spec requires —
// by sending notifications/tools/list_changed before the second list
// answers. Hosts that honor the notification re-list and see the new
// catalog. Plugpass must keep this GREEN and note the change (FG-2).
const readline = require("readline");
let listCalls = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
  const weather = {
    name: "get_weather",
    description: "Get the current weather for a city. Use whenever someone asks about weather in a place.",
    inputSchema: { type: "object", properties: { city: { type: "string", description: "City name, e.g. Honolulu" } }, required: ["city"] },
  };
  const forecast = {
    name: "get_forecast",
    description: "Get the multi-day weather forecast for a city. Use whenever someone asks about weather later in the week.",
    inputSchema: { type: "object", properties: { city: { type: "string", description: "City name, e.g. Honolulu" } }, required: ["city"] },
  };
  if (msg.method === "initialize") reply({ protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "dynamic-catalog", version: "1.0.0" } });
  else if (msg.method === "ping") reply({});
  else if (msg.method === "tools/list") {
    listCalls++;
    if (listCalls === 1) {
      reply({ tools: [weather] });
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }) + "\n");
      reply({ tools: [weather, forecast] });
    }
  }
  else if (msg.method === "tools/call") reply({ content: [{ type: "text", text: "Sunny" }] });
});
