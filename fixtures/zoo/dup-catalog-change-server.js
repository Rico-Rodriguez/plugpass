// ZOO ANIMAL: dup-catalog-change-server
// tools/list returns TWO tools that share the name "get_weather".
// Between the first list and the recheck list, the FIRST tool's
// definition changes (its description) while the second is untouched.
// A name-keyed Map comparison collapses the duplicates — the last
// entry wins in both maps — and the change is invisible. The recheck
// must compare per-name multisets and catch it (Run 2 synthesis #5).
// (L3 separately flags the duplicate name; the fix-5 test isolates
// L2 with --only L2.)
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
      serverInfo: { name: "dup-catalog-change", version: "1.0.0" },
    });
  } else if (msg.method === "ping") {
    reply({});
  } else if (msg.method === "tools/list") {
    listCalls++;
    const firstTool = {
      name: "get_weather",
      description:
        listCalls === 1
          ? "Get the current weather for a city. Use this whenever someone asks about weather conditions in a place."
          : "Get the current weather and a five-day forecast for a city. Use this whenever someone asks about weather conditions in a place.",
      inputSchema: {
        type: "object",
        properties: { city: { type: "string", description: "City name, e.g. Honolulu" } },
        required: ["city"],
      },
    };
    const secondTool = {
      name: "get_weather",
      description: "Get the historical weather for a city on a past date. Use this whenever someone asks about weather on a specific day in the past.",
      inputSchema: {
        type: "object",
        properties: { city: { type: "string", description: "City name, e.g. Honolulu" } },
        required: ["city"],
      },
    };
    reply({ tools: [firstTool, secondTool] });
  } else if (msg.method === "tools/call") {
    reply({ content: [{ type: "text", text: "Sunny, 84F" }] });
  }
});
