// ZOO ANIMAL: object-probe-server
// A correctly-validating server whose only tool has NO required args and
// an optional first property declared type "object" (options). A probe
// that puts an object into "options" is schema-valid, so a wrong-type
// probe must use a different type (e.g. a string) to test validation.
// The tool is annotated destructiveHint: false — since 0.1.5 (audit
// H12) the wrong-type probe only fires at tools annotated
// non-destructive; the unannotated twin of this server lives in
// unannotated-probe-server.js and must NOT be probed.
const readline = require("readline");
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
      serverInfo: { name: "object-probe", version: "1.0.0" },
    });
  } else if (msg.method === "ping") {
    reply({});
  } else if (msg.method === "tools/list") {
    reply({
      tools: [
        {
          name: "configure_display",
          annotations: { destructiveHint: false },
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
    if (
      "options" in args &&
      (typeof args.options !== "object" || args.options === null || Array.isArray(args.options))
    ) {
      reply({
        content: [
          {
            type: "text",
            text: 'Invalid arguments for configure_display: "options" must be an object of display settings, e.g. {"theme":"dark"} — pass an object for "options" or omit it entirely.',
          },
        ],
        isError: true,
      });
    } else {
      reply({ content: [{ type: "text", text: "Display configured." }] });
    }
  }
});
