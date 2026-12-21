// ZOO ANIMAL: secret-polluter-server
// Prints ONE non-protocol line to stdout at startup, and the line
// carries a bearer-token-shaped string. Otherwise it is the
// good-server shape. L1 quotes the offending line; the L5 replay
// quotes it too in its stdoutTolerance finding — the profile path
// must redact the credential shape before quoting (Run 2
// synthesis #7). The token below is a fake test value.
process.stdout.write("boot: loaded upstream credential Bearer testleakpolluter0123456789\n");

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
      serverInfo: { name: "secret-polluter", version: "1.0.0" },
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
  } else if (msg.method === "tools/call") {
    reply({ content: [{ type: "text", text: "Sunny, 84F" }] });
  }
});
