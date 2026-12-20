// ZOO2: profile-missing-type — L5 edge.
// Tool inputSchema has properties/required but NO top-level "type":"object".
// MCP spec defines inputSchema as a JSON Schema object for the arguments
// object; strict hosts validate that root type and drop tools without it.
// EXPECTED (pre-run): L3 or L5-strict FAIL naming the missing root type;
// lenient may pass. A clean GREEN everywhere = false GREEN / coverage gap.
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
  if (msg.method === "initialize") reply({ protocolVersion: "2026-07-28", capabilities: { tools: {} }, serverInfo: { name: "missing-type", version: "1.0.0" } });
  else if (msg.method === "ping") reply({});
  else if (msg.method === "tools/list") reply({ tools: [{ name: "get_weather", description: "Get the current weather for a city. Use whenever someone asks about weather in a place.", inputSchema: { properties: { city: { type: "string", description: "City name, e.g. Honolulu" } }, required: ["city"] } }] });
  else if (msg.method === "tools/call") reply({ content: [{ type: "text", text: "Sunny" }] });
});
