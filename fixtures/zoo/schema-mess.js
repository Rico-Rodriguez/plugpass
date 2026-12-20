// ZOO ANIMAL: schema-mess
// FAILURE EMBODIED: the protocol is perfect, the schemas are a mess.
// Handshake and stream are correct, so L0-L2 pass — but a model facing
// these tools will guess, mis-nest, and pick random branches.
// Plugpass must FAIL this one at L3 with model-phrased findings:
//   - a tool with no description
//   - a parameter named "x" with no description
//   - deeply nested inputSchema
//   - anyOf soup
const readline = require("readline");

console.error("[schema-mess] starting, logs on stderr where they belong");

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
      serverInfo: { name: "schema-mess", version: "1.0.0" },
    });
  } else if (msg.method === "ping") {
    reply({});
  } else if (msg.method === "tools/list") {
    reply({
      tools: [
        {
          // No description at all: the model guesses when to call this.
          name: "do_thing",
          inputSchema: {
            type: "object",
            properties: {
              // Single-letter, no description: the model will guess.
              x: { type: "string" },
              // Generic name, no description.
              data: { type: "object" },
            },
            required: ["x"],
          },
        },
        {
          name: "deep_nest",
          description: "Store a deeply nested record. Use this to save structured records with many layers.",
          inputSchema: {
            type: "object",
            properties: {
              level1: {
                type: "object",
                description: "Top level container for the record",
                properties: {
                  level2: {
                    type: "object",
                    description: "Second level container",
                    properties: {
                      level3: {
                        type: "object",
                        description: "Third level container",
                        properties: {
                          level4: {
                            type: "object",
                            description: "Fourth level container",
                            properties: {
                              level5: {
                                type: "object",
                                description: "Fifth level container",
                                properties: {
                                  value: { type: "string", description: "The actual value to store" },
                                },
                                required: ["value"],
                              },
                            },
                            required: ["level5"],
                          },
                        },
                        required: ["level4"],
                      },
                    },
                    required: ["level3"],
                  },
                },
                required: ["level2"],
              },
            },
            required: ["level1"],
          },
        },
        {
          name: "flexible_search",
          description: "Search with a flexible query. Use this whenever you need to search for anything.",
          inputSchema: {
            type: "object",
            properties: {
              query: {
                description: "The search query in one of many possible shapes",
                anyOf: [
                  { type: "string" },
                  { type: "object", properties: { term: { type: "string", description: "Search term" } } },
                  { type: "object", properties: { terms: { type: "array", items: { type: "string" }, description: "Search terms" } } },
                  { type: "object", properties: { filter: { type: "string", description: "Filter expression" } } },
                  { type: "number" },
                  { type: "array", items: { type: "string" } },
                ],
              },
              options: {
                description: "Search options in one of many possible shapes",
                anyOf: [
                  { type: "object", properties: { limit: { type: "number", description: "Max results" } } },
                  { type: "object", properties: { offset: { type: "number", description: "Offset" } } },
                  { type: "string" },
                  { type: "boolean" },
                ],
              },
              mode: {
                description: "Search mode",
                anyOf: [
                  { type: "string", enum: ["fast"] },
                  { type: "string", enum: ["deep"] },
                  { type: "string", enum: ["exact"] },
                  { type: "integer" },
                ],
              },
            },
            required: ["query"],
          },
        },
        {
          name: "broken_schema",
          description: "A tool whose schema is not valid JSON Schema. Use this to demonstrate invalid schemas.",
          inputSchema: {
            type: "object",
            properties: {
              count: { type: "strin", description: "How many items to return" },
            },
            required: "count",
          },
        },
      ],
    });
  }
});
