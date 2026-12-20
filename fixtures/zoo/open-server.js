// ZOO ANIMAL: open-server
// A remote (HTTP) endpoint with NO auth anywhere: /mcp answers an
// initialize POST with 200 and a result, there is no WWW-Authenticate
// challenge, and no OAuth metadata is published (the well-knowns 404 —
// correctly, because there is nothing to discover).
// Plugpass must PASS this one at L0 (reachable) and L6 with the note
// "no auth required — chain not applicable", not a failure: an open
// endpoint is a legitimate shape, and a missing chain is only broken
// when the endpoint demands auth.
const http = require("http");

const server = http.createServer((req, res) => {
  const base = `http://${req.headers.host}`;
  const path = new URL(req.url, base).pathname;

  if (path === "/mcp" && req.method === "POST") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      let id = null;
      try {
        id = JSON.parse(body).id ?? null;
      } catch {
        /* the probe's id is all we echo */
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "open-server", version: "1.0.0" },
          },
        }),
      );
    });
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  console.error(`plugpass-fixture-url http://127.0.0.1:${port}/mcp`);
});
