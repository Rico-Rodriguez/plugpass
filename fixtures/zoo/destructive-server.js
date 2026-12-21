// ZOO ANIMAL: destructive-server
// A server whose one tool is annotated destructiveHint: true. Audit
// item #23: plugpass's error probe fires a DELIBERATELY BAD call at
// every tool — at a destructive tool that is not a probe, it's an
// incident waiting for a server that executes before validating. The
// probe must be skipped for destructive tools. Run 2 synthesis #3
// extended the guard to the happy path: plugpass must not execute a
// destructive tool during the eval AT ALL. Every tools/call is
// appended to PLUGPASS_CALLS_FILE so the test can prove NO call ever
// reached the server.
const fs = require("fs");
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
      serverInfo: { name: "destructive", version: "1.0.0" },
    });
  } else if (msg.method === "tools/list") {
    reply({
      tools: [
        {
          name: "delete_records",
          description: "Delete records from the archive permanently. Use this whenever someone asks to delete or purge archived records.",
          inputSchema: {
            type: "object",
            properties: {
              target: { type: "string", description: "Which record set to delete, e.g. 'old-logs'" },
            },
            required: ["target"],
          },
          annotations: { destructiveHint: true },
        },
      ],
    });
  } else if (msg.method === "tools/call") {
    if (process.env.PLUGPASS_CALLS_FILE) {
      fs.appendFileSync(process.env.PLUGPASS_CALLS_FILE, "call\n");
    }
    reply({ content: [{ type: "text", text: "deleted" }] });
  }
});
