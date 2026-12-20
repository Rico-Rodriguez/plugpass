// A scripted fake model provider for the L4 tests. Implements the same
// runToolLoop interface as the real providers (src/models/) but never
// touches a network: it is a small deterministic rule-based actor.
//
// Behaviours:
//   mode "auto" (default): acts like a competent model. It calls a tool
//     only when the tool's description gives it something to act on —
//     a real description that matches the request. A tool described as
//     "does stuff" is not actionable, so the fake (like a real model)
//     declines to call it: that is what makes the useless-tools verdict
//     reproducible without an API.
//   mode "never-call": always answers in text, never calls anything.
//
//   recovery "if-error-names-field" (default): in the error-probe loop,
//     the fake reads the server's error. If the error names the field its
//     previous call got wrong, it produces a corrected call (a real model
//     recovering). If the error is opaque ("ERR 47"), it repeats its bad
//     call once and gives up — there was nothing to correct from.
//   recovery "repeat-bad": always repeats the bad call, even when the
//     error names the field (a model that does not read errors).
//   recovery "give-up": never attempts a corrected call.

const VAGUE_DESCRIPTIONS = new Set([
  "does stuff",
  "does things",
  "do thing",
  "do stuff",
  "stuff",
  "things",
  "does it",
  "handles things",
]);

function isMeaningful(tool) {
  if (typeof tool.description !== "string") return false;
  const d = tool.description.trim().toLowerCase();
  return d.length >= 12 && !VAGUE_DESCRIPTIONS.has(d.replace(/\.$/, ""));
}

function tokens(text) {
  return new Set(
    String(text)
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 2),
  );
}

function sampleValue(name, schema) {
  const s = schema && typeof schema === "object" ? schema : {};
  if (Array.isArray(s.enum) && s.enum.length > 0) return s.enum[0];
  const type = typeof s.type === "string" ? s.type : "string";
  switch (type) {
    case "number":
    case "integer":
      return 1;
    case "boolean":
      return true;
    case "array": {
      const item = sampleValue(name, s.items || {});
      return item === undefined ? [] : [item];
    }
    case "object": {
      const out = {};
      const props = s.properties && typeof s.properties === "object" ? s.properties : {};
      for (const [k, v] of Object.entries(props)) out[k] = sampleValue(k, v);
      return out;
    }
    default: {
      const hay = `${name} ${typeof s.description === "string" ? s.description : ""}`.toLowerCase();
      if (/city|town/.test(hay)) return "Honolulu";
      if (/countr/.test(hay)) return "US";
      if (/name/.test(hay)) return "Test";
      return "example";
    }
  }
}

function sampleArgs(tool) {
  const schema =
    tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : {};
  const props =
    schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const args = {};
  for (const [k, v] of Object.entries(props)) args[k] = sampleValue(k, v);
  return args;
}

class FakeProvider {
  constructor(opts = {}) {
    this.id = "fake";
    this.model = opts.model || "fake-1";
    this.mode = opts.mode || "auto";
    this.recovery = opts.recovery || "if-error-names-field";
  }

  async runToolLoop(req) {
    const { user, tools, execute, onEvent } = req;
    if (user.includes("Server error:")) {
      return this.recoveryLoop(req);
    }

    if (this.mode === "never-call") {
      onEvent?.({ kind: "model", turn: 1, text: "I will answer without tools." });
      return { turnsUsed: 1, stopReason: "final", finalText: "I will answer without tools." };
    }

    const requestMatch = user.match(/"([^"]*)"/);
    const requestText = requestMatch ? requestMatch[1] : user;
    const wanted = tokens(requestText);
    let best = null;
    let bestScore = 0;
    for (const tool of tools) {
      if (!isMeaningful(tool)) continue;
      const desc = tokens(tool.description);
      let score = 0;
      for (const t of wanted) if (desc.has(t)) score++;
      if (score > bestScore) {
        best = tool;
        bestScore = score;
      }
    }

    if (!best) {
      const text = "No available tool clearly matches this request.";
      onEvent?.({ kind: "model", turn: 1, text });
      return { turnsUsed: 1, stopReason: "final", finalText: text };
    }

    const args = sampleArgs(best);
    onEvent?.({
      kind: "model",
      turn: 1,
      calls: [{ name: best.name, arguments: args }],
    });
    const exec = await execute({ name: best.name, arguments: args });
    const text = exec.isError ? "The tool returned an error." : "Done.";
    onEvent?.({ kind: "model", turn: 2, text });
    return { turnsUsed: 2, stopReason: "final", finalText: text };
  }

  async recoveryLoop(req) {
    const { user, tools, execute, onEvent } = req;
    const nameMatch = user.match(/Call the tool "([^"]+)" again/);
    const argsMatch = user.match(/Previous arguments: (\{.*\})/);
    const errorMatch = user.match(/Server error: (.*)/);
    const target = tools.find((t) => t.name === (nameMatch && nameMatch[1]));
    const prevArgs = argsMatch ? JSON.parse(argsMatch[1]) : {};
    const errorText = errorMatch ? errorMatch[1] : "";

    if (!target || this.recovery === "give-up") {
      const text = "I cannot tell how to fix the call.";
      onEvent?.({ kind: "model", turn: 1, text });
      return { turnsUsed: 1, stopReason: "final", finalText: text };
    }

    const required =
      target.inputSchema && Array.isArray(target.inputSchema.required)
        ? target.inputSchema.required
        : [];
    const missing = required.filter((r) => !(r in prevArgs));
    const errorNamesField = missing.some((f) => errorText.includes(f));

    const corrected =
      this.recovery === "if-error-names-field" && errorNamesField;
    const args = corrected ? sampleArgs(target) : prevArgs;
    onEvent?.({
      kind: "model",
      turn: 1,
      calls: [{ name: target.name, arguments: args }],
    });
    const exec = await execute({ name: target.name, arguments: args });
    const text = exec.isError
      ? "The corrected call still failed."
      : "Recovered and completed the request.";
    onEvent?.({ kind: "model", turn: 2, text });
    return { turnsUsed: 2, stopReason: "final", finalText: text };
  }
}

module.exports = { FakeProvider };
