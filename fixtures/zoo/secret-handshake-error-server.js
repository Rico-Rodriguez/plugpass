// ZOO ANIMAL: secret-handshake-error-server
// Answers initialize with a JSON-RPC error whose message carries
// credential-shaped material (a bearer token and an sk- key). That
// message is server-controlled text: it reaches L2's detail and the
// L5 profiles' handshake findings via the adapter's describeError,
// and must be redacted on every one of those paths (Run 2
// synthesis #7). The strings below are fake test values.
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32000,
          message:
            "upstream auth failed for Bearer testleakbearer0123456789 using key sk-testleakkey0123456789abcdef",
        },
      }) + "\n",
    );
  }
});
