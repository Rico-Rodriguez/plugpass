// ZOO ANIMAL: unannotated-probe-server
// Like object-probe-server (a validating server whose only tool has
// NO required arguments and one object-typed property, so the only
// possible error probe is a wrong-type call) — but the tool declares
// NO annotations. Plugpass cannot tell whether the tool is
// destructive, and a wrong-type call is a fully-formed call a
// non-validating server might execute for real, so the probe must
// be skipped with that reason (0.1.5 audit H12).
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
      serverInfo: { name: "unannotated-probe", version: "1.0.0" },
    });
  } else if (msg.method === "tools/list") {
    reply({
      tools: [
        {
          name: "configure_display",
          description: "Configure the display options for the current session. Use this whenever someone asks to configure display settings.",
          inputSchema: {
            type: "object",
            properties: {
              options: { type: "object", description: "Display options object, e.g. { \"theme\": \"dark\" }" },
            },
          },
        },
      ],
    });
  } else if (msg.method === "tools/call" && msg.params && msg.params.name === "configure_display") {
    const args = (msg.params && msg.params.arguments) || {};
    if ("options" in args && (typeof args.options !== "object" || args.options === null || Array.isArray(args.options))) {
      reply({
        content: [{ type: "text", text: "Invalid arguments for configure_display: \"options\" must be an object." }],
        isError: true,
      });
    } else {
      reply({ content: [{ type: "text", text: "Display configured." }], isError: false });
    }
  } else if (msg.method === "ping") {
    reply({});
  }
});
