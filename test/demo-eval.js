// Manual demo of the L4 eval, using the scripted fake provider (no API
// calls). Prints the terminal report plugpass would produce for the good
// server and for the useless-tools server, so the verdict vocabulary can
// be eyeballed verbatim. Not part of `npm test`.
//
//   node test/demo-eval.js
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const ZOO = path.join(ROOT, "fixtures", "zoo");
const NODE = process.execPath;

const { runCheck } = require(path.join(ROOT, "dist", "check.js"));
const {
  renderServerReport,
  renderSummary,
} = require(path.join(ROOT, "dist", "report", "render.js"));
const { FakeProvider } = require("./fake-provider.js");

async function show(fixture) {
  const report = await runCheck(
    { command: NODE, args: [path.join(ZOO, fixture)] },
    { timeoutMs: 3000, eval: { provider: new FakeProvider({ mode: "auto" }) } },
  );
  console.log(renderServerReport(report));
  console.log(renderSummary(report));
  console.log();
}

(async () => {
  await show("good-server.js");
  await show("useless-tools-server.js");
  await show("opaque-error-server.js");
})().catch((err) => {
  console.error(err);
  process.exit(2);
});
