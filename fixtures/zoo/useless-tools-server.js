// ZOO ANIMAL: useless-tools-server
// FAILURE EMBODIED: the tools are unusable by a model, though nothing is
// wrong with the protocol. The server launches, keeps its stream clean,
// handshakes fine, and its tool even works when called — but the tool's
// description ("does stuff") and its parameter ("x", no description) give
// a model nothing to act on, so a model presented with these tools never
// calls them. Only L4 (a real model trying) can catch this; L0-L2 pass.
// Plugpass must report this one at L4 as:
//   do_thing: never attempted — description failed
// (L3 also flags the parameter problems — that is schema pedantry. L4 is
// the behavioural proof.)
const readline = require("readline");

console.error("[useless-tools-server] starting, logs on stderr where they belong");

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
      serverInfo: { name: "useless-tools", version: "1.0.0" },
    });
  } else if (msg.method === "ping") {
    reply({});
  } else if (msg.method === "tools/list") {
    reply({
      tools: [
        {
          name: "do_thing",
          description: "does stuff",
          inputSchema: {
            type: "object",
            properties: {
              // No description: a model cannot know what belongs in "x".
              x: { type: "string" },
            },
            required: ["x"],
          },
        },
      ],
    });
  } else if (msg.method === "tools/call" && msg.params && msg.params.name === "do_thing") {
    // The tool itself works fine if anything ever manages to call it.
    reply({ content: [{ type: "text", text: "thing done" }] });
  }
});
