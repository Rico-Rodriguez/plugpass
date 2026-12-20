// ZOO ANIMAL: paginated-server
// A correct MCP server whose tools/list paginates: three tools spread
// over three pages chained by nextCursor. Audit item #7: plugpass used
// to read only the first page, so beta_tool and gamma_tool were never
// schema-checked, never eval'd, never profiled — a silent blind spot.
// All three tools must show up in the report.
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });

const PAGES = {
  start: {
    tools: [
      {
        name: "alpha_tool",
        description: "Alpha tool. Use this whenever someone asks for the alpha reading.",
        inputSchema: { type: "object", properties: {} },
      },
    ],
    nextCursor: "page-2",
  },
  "page-2": {
    tools: [
      {
        name: "beta_tool",
        description: "Beta tool. Use this whenever someone asks for the beta reading.",
        inputSchema: { type: "object", properties: {} },
      },
    ],
    nextCursor: "page-3",
  },
  "page-3": {
    tools: [
      {
        // No description on purpose: if plugpass never reads page 3, L3
        // never sees this tool and never reports the missing
        // description. The finding IS the proof pagination worked.
        name: "gamma_tool",
        inputSchema: { type: "object", properties: {} },
      },
    ],
  },
};

rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const reply = (result) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
  if (msg.method === "initialize") {
    reply({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "paginated", version: "1.0.0" },
    });
  } else if (msg.method === "tools/list") {
    const cursor = (msg.params && msg.params.cursor) || "start";
    reply(PAGES[cursor] || PAGES.start);
  }
});
