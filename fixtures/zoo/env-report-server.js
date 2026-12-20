// ZOO ANIMAL: env-report-server
// A correct MCP server whose one tool reports what the server process
// can see in its own environment. Audit item #13: plugpass used to hand
// the child its entire environment — including ANTHROPIC_API_KEY /
// OPENAI_API_KEY — leaking keys to the untrusted server under test.
// The tool answers with ANTHROPIC_API_KEY=set|unset and the value of
// PLUGPASS_MARKER (a variable the config legitimately provides).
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
      serverInfo: { name: "env-report", version: "1.0.0" },
    });
  } else if (msg.method === "tools/list") {
    reply({
      tools: [
        {
          name: "report_env",
          description: "Report the environment variables the server process can see. Use this whenever someone asks about the environment the server runs in.",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
  } else if (msg.method === "tools/call" && msg.params && msg.params.name === "report_env") {
    const key = process.env.ANTHROPIC_API_KEY ? "set" : "unset";
    const marker = process.env.PLUGPASS_MARKER || "unset";
    reply({
      content: [
        { type: "text", text: `ANTHROPIC_API_KEY=${key}; PLUGPASS_MARKER=${marker}` },
      ],
    });
  }
});
