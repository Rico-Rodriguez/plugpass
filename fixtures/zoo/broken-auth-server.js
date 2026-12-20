// ZOO ANIMAL: broken-auth-server
// FAILURE EMBODIED: the OAuth discovery chain breaks at STEP 2.
// Step 1 works fine — /mcp 401s with a resource_metadata pointer, and the
// protected-resource metadata names this origin as its authorization
// server. But the authorization-server metadata endpoints
// (/.well-known/oauth-authorization-server and the OIDC fallback) 404:
// step 1 promised a server whose metadata does not exist, so a host
// walking the chain has nowhere to continue. This is the failure shape
// behind real-world "Failed to resolve OAuth client" reports.
// Plugpass must FAIL this one at L6, naming step 2.
const http = require("http");

const server = http.createServer((req, res) => {
  const base = `http://${req.headers.host}`;
  const path = new URL(req.url, base).pathname;

  if (path === "/.well-known/oauth-protected-resource") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        resource: `${base}/mcp`,
        authorization_servers: [base],
      }),
    );
    return;
  }
  if (path === "/mcp") {
    res.writeHead(401, {
      "content-type": "application/json",
      "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
    });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  // Everything else — including both authorization-server metadata
  // well-knowns — 404s. The chain breaks at step 2.
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  console.error(`plugpass-fixture-url http://127.0.0.1:${port}/mcp`);
});
