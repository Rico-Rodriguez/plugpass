#!/usr/bin/env node
// Test fixture: a standalone OpenAI-compatible chat endpoint process.
// Spawned as its own process (like the zoo fixtures) so CLI tests that
// use spawnSync do not deadlock against an in-process server.
// Behavior: if the conversation already contains a tool result, answer
// with final text; otherwise call get_weather with valid arguments.
// Every request is appended as a JSON line to the file named by argv[2].
// Announces its base URL on stderr as "plugpass-fixture-url <url>".
const http = require("node:http");
const fs = require("node:fs");

const recordPath = process.argv[2];

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    let parsed = {};
    try { parsed = JSON.parse(body); } catch { /* recorded without model */ }
    if (recordPath) {
      fs.appendFileSync(recordPath, JSON.stringify({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization ?? null,
        model: parsed.model ?? null,
      }) + "\n");
    }
    const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
    const sawToolResult = messages.some((m) => m.role === "tool");
    const message = sawToolResult
      ? { role: "assistant", content: "The weather is sunny." }
      : {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "get_weather",
                arguments: JSON.stringify({ city: "Honolulu" }),
              },
            },
          ],
        };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
});

server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  console.error(`plugpass-fixture-url http://127.0.0.1:${port}`);
});
