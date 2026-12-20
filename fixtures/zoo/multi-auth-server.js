// ZOO ANIMAL: multi-auth-server — like healthy-auth-server, but the protected-resource metadata lists TWO authorization servers; the first is healthy. L6 walks only the first and must disclose that.
// A remote (HTTP) MCP-ish endpoint whose OAuth discovery chain is INTACT:
//   - /mcp answers 401 with a WWW-Authenticate resource_metadata pointer
//   - /.well-known/oauth-protected-resource names this origin as its
//     authorization server
//   - /.well-known/oauth-authorization-server serves metadata with a
//     matching issuer and all of authorization/token/registration endpoints
// Plugpass must PASS this one at L0 (reachable) and L6 (chain walked, all
// steps OK). Protocol-over-HTTP sessions are out of scope — the endpoint
// only needs to behave correctly at the transport + discovery level.
const http = require("http");

const server = http.createServer((req, res) => {
  const base = `http://${req.headers.host}`;
  const path = new URL(req.url, base).pathname;

  if (path === "/.well-known/oauth-protected-resource") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        resource: `${base}/mcp`,
        authorization_servers: [base, `${base}/second-as`],
      }),
    );
    return;
  }
  if (path === "/.well-known/oauth-authorization-server") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        code_challenge_methods_supported: ["S256"],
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
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  console.error(`plugpass-fixture-url http://127.0.0.1:${port}/mcp`);
});
