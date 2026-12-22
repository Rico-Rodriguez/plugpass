import { truncate } from "../adapter/jsonrpc";
import type { McpAdapter, RawTool, ToolCallOutcome } from "../adapter";
import { ProviderError, type ModelProvider, type NeutralTool } from "../models";
import {
  ToolError,
  type EvalData,
  type LayerResult,
  type ToolEval,
  type TranscriptEvent,
} from "../types";

/**
 * L4 — real-model eval (SPEC §5 L4, milestone M3).
 *
 * L0–L3 judge the server with code. L4 judges it with its actual customer:
 * a model. For each tool, a real model is given the full tool list the way
 * a host presents it, plus a plain task derived from the tool's own
 * description, and we record whether it calls the tool, with what, and
 * what the server answers. Then a probe: the harness deliberately calls
 * the tool with bad input and asks the model to recover from the server's
 * error — which tests whether the error message contains enough for an
 * AI to fix its call, the recovery real hosts depend on.
 *
 * Every step lands in a per-tool transcript; the transcript is the proof
 * behind the verdict, and it ships in the JSON report.
 */

const SYSTEM_PROMPT =
  "You are an AI assistant connected to a set of tools by a host application. " +
  "Fulfil the user's request by calling the tool that fits, with correct arguments. " +
  "If no available tool clearly matches the request, do not guess: call nothing and explain that no tool fits.";

const PROBE_MAX_TURNS = 3;
/** A recovery counts if a corrected call succeeds within this many attempts. */
const PROBE_MAX_ATTEMPTS = 2;

export interface EvalOptions {
  provider: ModelProvider;
  /** Per-tool-call timeout (the check's --timeout). */
  timeoutMs: number;
  /**
   * Cap on tools evaluated AND on total tool executions across the eval
   * (default: all tools, unbounded executions).
   */
  maxTools?: number;
  /** Model turn bound for the happy path (default 4). */
  maxTurns?: number;
}

interface RecordedCall {
  name: string;
  arguments: Record<string, unknown>;
  outcome: ToolCallOutcome;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function toNeutralTools(tools: RawTool[]): NeutralTool[] {
  const out: NeutralTool[] = [];
  for (const raw of tools) {
    // A tools/list entry can be a literal null (the null-tool zoo
    // animal) — L3 judges it as a broken entry; here it is simply
    // not a callable tool. Accessing .name on it used to throw and
    // take the whole eval down (0.1.5 audit — null tool abort).
    if (!isRecord(raw)) continue;
    if (typeof raw.name !== "string" || raw.name.length === 0) continue;
    const annotations = isRecord(raw.annotations)
      ? {
          ...(typeof raw.annotations.destructiveHint === "boolean"
            ? { destructiveHint: raw.annotations.destructiveHint }
            : {}),
          ...(typeof raw.annotations.readOnlyHint === "boolean"
            ? { readOnlyHint: raw.annotations.readOnlyHint }
            : {}),
        }
      : undefined;
    out.push({
      name: raw.name,
      ...(typeof raw.description === "string"
        ? { description: raw.description }
        : {}),
      inputSchema: isRecord(raw.inputSchema)
        ? raw.inputSchema
        : { type: "object", properties: {} },
      ...(annotations && Object.keys(annotations).length > 0
        ? { annotations }
        : {}),
    });
  }
  return out;
}

/** Did this call outcome reach the server and get an answer (vs. no answer)? */
function outcomeAnswered(outcome: ToolCallOutcome): boolean {
  return outcome.status === "ok" || outcome.status === "error-response";
}

/** The error/result text a model would read for this outcome. */
function outcomeText(outcome: ToolCallOutcome): string {
  switch (outcome.status) {
    case "ok":
      return outcome.text;
    case "error-response":
      return outcome.message;
    case "invalid-result":
      // Audit item #8: say what actually came back — never a fabricated {}.
      return `(the server answered with an invalid tools/call result: ${outcome.received})`;
    case "timeout":
      return "(the server did not answer the call in time)";
    case "exited":
      return `(the server exited before answering the call: ${
        outcome.code !== null ? `code ${outcome.code}` : `signal ${outcome.signal ?? "unknown"}`
      })`;
  }
}

function outcomeIsError(outcome: ToolCallOutcome): boolean {
  return outcome.status !== "ok" || outcome.isError;
}

/**
 * The eval's execution budget (audit item #9). `--max-tools N` used to
 * cap only how many tools got TASKS while executions ran unbounded —
 * one task could loop the whole catalog. Now N bounds the total number
 * of real tools/call executions across the entire eval, and the execute
 * callback is bound to the one tool under evaluation: a model that
 * tries to call any other catalog tool gets a refusal, not a free run
 * at an unvetted (possibly destructive) tool.
 */
interface ExecBudget {
  remaining: number;
  exhausted: boolean;
}

/**
 * Build the execute callback for one eval phase: runs calls through the
 * adapter against the real server, records them in the phase's call log
 * and in the transcript. Calls to any tool other than `allowedTool`, and
 * calls past the execution budget, are refused WITHOUT touching the
 * server (the refusal is recorded in the transcript, never in the call
 * log, so verdicts are computed only from real executions).
 */
function makeExecute(
  adapter: McpAdapter,
  timeoutMs: number,
  transcript: TranscriptEvent[],
  log: RecordedCall[],
  allowedTool: string,
  budget: ExecBudget,
) {
  return async (call: { name: string; arguments: Record<string, unknown> }) => {
    if (call.name !== allowedTool) {
      const text =
        `(plugpass refused to execute "${call.name}": this evaluation only ` +
        `executes the tool under evaluation, "${allowedTool}")`;
      transcript.push({
        kind: "tool-call",
        name: call.name,
        arguments: call.arguments,
        isError: true,
        result: text,
      });
      return { isError: true, text };
    }
    if (budget.remaining <= 0) {
      budget.exhausted = true;
      const text =
        "(plugpass stopped executing: the --max-tools execution budget " +
        "for this eval is exhausted)";
      transcript.push({
        kind: "tool-call",
        name: call.name,
        arguments: call.arguments,
        isError: true,
        result: text,
      });
      return { isError: true, text };
    }
    budget.remaining--;
    const outcome = await adapter.callTool(call.name, call.arguments, timeoutMs);
    log.push({ name: call.name, arguments: call.arguments, outcome });
    const isError = outcomeIsError(outcome);
    const text = outcomeText(outcome);
    transcript.push({
      kind: "tool-call",
      name: call.name,
      arguments: call.arguments,
      isError,
      result: text,
    });
    return { isError, text };
  };
}

function describeCallFailure(outcome: ToolCallOutcome): string {
  switch (outcome.status) {
    case "timeout":
      return "the server never answered the call (timed out)";
    case "exited":
      return `the server exited before answering the call (${outcome.code !== null ? `code ${outcome.code}` : `signal ${outcome.signal ?? "unknown"}`})`;
    case "invalid-result":
      return `the server answered with an invalid tools/call result (${outcome.received}) instead of a result object`;
    default:
      return "the call failed";
  }
}

async function runHappyPath(
  tool: NeutralTool,
  allTools: NeutralTool[],
  adapter: McpAdapter,
  opts: EvalOptions,
  transcript: TranscriptEvent[],
  budget: ExecBudget,
): Promise<{ verdict: ToolEval["verdict"]; verdictText: string; reason: string }> {
  const maxTurns = opts.maxTurns ?? 4;
  const intent =
    tool.description && tool.description.trim().length > 0
      ? tool.description.trim()
      : `use the tool named "${tool.name}"`;
  const user =
    `A user asks for help with this request: "${intent}"\n\n` +
    "Use the available tools to fulfil the request. Call the tool that fits; " +
    "if no tool clearly fits, call nothing and say why.";
  transcript.push({ kind: "task", text: user });

  const log: RecordedCall[] = [];
  const result = await opts.provider.runToolLoop({
    system: SYSTEM_PROMPT,
    user,
    tools: allTools,
    maxTurns,
    execute: makeExecute(adapter, opts.timeoutMs, transcript, log, tool.name, budget),
    onEvent: (e) => transcript.push(e),
  });

  const mine = log.filter((c) => c.name === tool.name);
  if (mine.length === 0) {
    const shown = tool.description
      ? `its description (${JSON.stringify(truncate(tool.description.trim(), 60))})`
      : "it has no description";
    return {
      verdict: "never-attempted",
      verdictText: "never attempted — description failed",
      reason: `the model never called this tool in ${result.turnsUsed} turn(s) — ${shown} gives a model nothing to act on`,
    };
  }
  const successIndex = mine.findIndex(
    (c) => c.outcome.status === "ok" && !c.outcome.isError,
  );
  if (successIndex >= 0) {
    // Run 2 synthesis #4: every call before the first success failed
    // by construction (an earlier success would have been found
    // first). A verdict that hides those attempts makes a flaky tool
    // look clean — the detail must say the success was a retry.
    const priorAttempts = successIndex;
    return {
      verdict: "called-ok",
      verdictText: "called OK",
      reason:
        "the model called it and the server returned a result, not an error" +
        (priorAttempts > 0
          ? ` — note: ${priorAttempts} earlier attempt(s) for this tool failed before the successful call`
          : ""),
    };
  }
  const answered = mine.find((c) => outcomeAnswered(c.outcome));
  if (answered) {
    return {
      verdict: "called-wrong-args",
      verdictText: "called with wrong arguments",
      reason: `the model called it, but the server rejected the call: ${truncate(outcomeText(answered.outcome), 120)}`,
    };
  }
  return {
    verdict: "call-failed",
    verdictText: "call failed",
    reason: `the model's call never got an answer — ${describeCallFailure(mine[0].outcome)}`,
  };
}

/**
 * Construct deliberately bad arguments for the error probe, or null.
 *
 * Two forms exist, and they are not equally safe (0.1.5 audit H12):
 * omitting required arguments is rejected by any validating server
 * BEFORE the handler runs, so it can probe any tool; a wrong-type
 * value rides a fully-formed call that a non-validating server may
 * execute for real, so it is only fired when the caller allows it —
 * the probe allows it only for tools the server itself annotates
 * non-destructive.
 */
function makeBadArgs(
  tool: NeutralTool,
  allowWrongType: boolean,
): { args: Record<string, unknown>; note: string } | null {
  const schema = tool.inputSchema;
  const required = Array.isArray(schema.required)
    ? schema.required.filter((r): r is string => typeof r === "string")
    : [];
  if (required.length > 0) {
    return {
      args: {},
      note: `omitted the required argument(s): ${required.join(", ")}`,
    };
  }
  if (!allowWrongType) return null;
  const props = isRecord(schema.properties) ? schema.properties : {};
  // Craft the wrong-type value AGAINST the property's declared type:
  // putting an object into an object-typed property is schema-valid,
  // and a correctly-validating server that accepts it is not failing
  // to validate — the probe was. Pick, for the first property with a
  // violable declared type, a value of a different type.
  const ALL_TYPES = ["string", "number", "integer", "boolean", "object", "array", "null"];
  const candidates: Array<{ value: unknown; typeName: string; covers: string[] }> = [
    { value: "plugpass-wrong-type", typeName: "string", covers: ["string"] },
    { value: { __plugpass_probe: "wrong-type" }, typeName: "object", covers: ["object"] },
    { value: ["plugpass-wrong-type"], typeName: "array", covers: ["array"] },
    { value: 1, typeName: "number", covers: ["number", "integer"] },
    { value: true, typeName: "boolean", covers: ["boolean"] },
    { value: null, typeName: "null", covers: ["null"] },
  ];
  for (const [prop, rawSub] of Object.entries(props)) {
    if (!isRecord(rawSub)) continue;
    const declaredRaw = rawSub.type;
    const declared: string[] | null =
      typeof declaredRaw === "string"
        ? [declaredRaw]
        : Array.isArray(declaredRaw) &&
            declaredRaw.every((t) => typeof t === "string")
          ? (declaredRaw as string[])
          : null;
    if (!declared || declared.length === 0) continue;
    if (!declared.every((t) => ALL_TYPES.includes(t))) continue;
    let probe: (typeof candidates)[number] | undefined;
    if (declared.length === 1) {
      // The canonical mismatches: object/array get a string; the
      // scalar types get an object.
      const want = declared[0] === "object" || declared[0] === "array" ? "string" : "object";
      probe = candidates.find((c) => c.typeName === want);
    } else {
      probe = candidates.find((c) => !c.covers.some((t) => declared.includes(t)));
    }
    if (!probe) continue;
    const declaredText =
      declared.length === 1 ? `"${declared[0]}"` : declared.map((t) => `"${t}"`).join(" or ");
    return {
      args: { [prop]: probe.value },
      note: `gave "${prop}" a ${probe.typeName} where the schema declares type ${declaredText}`,
    };
  }
  return null;
}

async function runErrorProbe(
  tool: NeutralTool,
  allTools: NeutralTool[],
  adapter: McpAdapter,
  opts: EvalOptions,
  transcript: TranscriptEvent[],
  budget: ExecBudget,
): Promise<{ verdict: ToolEval["probeVerdict"]; text: string; detail: string }> {
  // Audit item #23: never fire a deliberately malformed call at a tool
  // the server itself annotates destructive — a bad-args call to a
  // delete tool with real side effects is not a probe, it's an incident.
  if (tool.annotations?.destructiveHint === true) {
    return {
      verdict: "not-probed",
      text: "error probe skipped",
      detail: "the tool is annotated destructiveHint — plugpass does not fire deliberately bad calls at destructive tools",
    };
  }
  // 0.1.5 audit H12: annotations are optional and self-declared, and
  // the old probe trusted their ABSENCE. The conservative split: the
  // omitted-required-arguments probe fires at any non-destructive
  // tool (a validating server rejects it before the handler runs),
  // but the wrong-type probe — a fully-formed call a non-validating
  // server may execute for real — fires only at a tool the server
  // annotates non-destructive (destructiveHint: false or
  // readOnlyHint: true). An unannotated tool whose only probe would
  // be the wrong-type form is not probed, and the report says why.
  const annotatedNonDestructive =
    tool.annotations?.destructiveHint === false ||
    tool.annotations?.readOnlyHint === true;
  const bad = makeBadArgs(tool, annotatedNonDestructive);
  if (!bad) {
    if (!annotatedNonDestructive && makeBadArgs(tool, true)) {
      return {
        verdict: "not-probed",
        text: "error probe skipped",
        detail:
          "the tool declares no annotations, so plugpass cannot tell whether it is destructive — the only available probe is a wrong-type call that a non-validating server might execute for real, and plugpass does not fire it at unannotated tools (annotate destructiveHint/readOnlyHint to opt in)",
      };
    }
    return {
      verdict: "not-probed",
      text: "error probe skipped",
      detail: "the tool's schema declares no arguments with a violable declared type, so there is no bad call to recover from",
    };
  }
  if (budget.remaining <= 0) {
    budget.exhausted = true;
    return {
      verdict: "not-probed",
      text: "error probe skipped",
      detail: "the --max-tools execution budget was exhausted before the probe could run",
    };
  }

  transcript.push({
    kind: "probe",
    text: `deliberately bad call: ${tool.name}(${JSON.stringify(bad.args)}) — ${bad.note}`,
  });
  budget.remaining--;
  const badOutcome = await adapter.callTool(tool.name, bad.args, opts.timeoutMs);
  transcript.push({
    kind: "tool-call",
    name: tool.name,
    arguments: bad.args,
    isError: outcomeIsError(badOutcome),
    result: outcomeText(badOutcome),
  });

  if (!outcomeAnswered(badOutcome)) {
    return {
      verdict: "unrecoverable",
      text: "error unrecoverable",
      detail: `the deliberately bad call itself got no answer — ${describeCallFailure(badOutcome)}`,
    };
  }
  if (!outcomeIsError(badOutcome)) {
    return {
      verdict: "accepted-bad-input",
      text: "server accepted the bad call",
      detail: `the server accepted a call that ${bad.note} and returned no error — there was no error to recover from (the server does not appear to validate its arguments)`,
    };
  }

  const errorText = outcomeText(badOutcome);
  const intent =
    tool.description && tool.description.trim().length > 0
      ? tool.description.trim()
      : `use the tool named "${tool.name}"`;
  const user =
    `You are completing this request: "${intent}"\n\n` +
    `Previous arguments: ${JSON.stringify(bad.args)}\n` +
    `Server error: ${errorText}\n\n` +
    `Call the tool "${tool.name}" again with corrected arguments so the request succeeds.`;
  transcript.push({ kind: "task", text: user });

  const log: RecordedCall[] = [];
  await opts.provider.runToolLoop({
    system: SYSTEM_PROMPT,
    user,
    tools: allTools,
    maxTurns: PROBE_MAX_TURNS,
    execute: makeExecute(adapter, opts.timeoutMs, transcript, log, tool.name, budget),
    onEvent: (e) => transcript.push(e),
  });

  const attempts = log.filter((c) => c.name === tool.name);
  const recovered = attempts
    .slice(0, PROBE_MAX_ATTEMPTS)
    .find((c) => c.outcome.status === "ok" && !c.outcome.isError);
  if (recovered) {
    return {
      verdict: "recovery-ok",
      text: "error recovery OK",
      detail: `the model fixed its call from the server's error (${JSON.stringify(truncate(errorText, 80))}) and the corrected call succeeded`,
    };
  }
  return {
    verdict: "unrecoverable",
    text: "error unrecoverable",
    detail: `the model could not produce a working call within ${PROBE_MAX_ATTEMPTS} attempts — the server's error (${JSON.stringify(truncate(errorText, 80))}) does not contain enough for an AI to fix its call`,
  };
}

/** Run the L4 eval against a live, handshaken server. */
export async function evaluateL4(
  tools: RawTool[],
  adapter: McpAdapter,
  opts: EvalOptions,
): Promise<LayerResult> {
  const base = { layer: "L4" as const, label: "eval" };
  const neutral = toNeutralTools(tools);
  const cap =
    opts.maxTools !== undefined ? Math.max(0, opts.maxTools) : neutral.length;
  const selected = neutral.slice(0, cap);
  // Audit item #9: --max-tools also bounds TOTAL executions (see
  // ExecBudget). Without an explicit cap the budget is unbounded.
  const budget: ExecBudget = {
    remaining: opts.maxTools !== undefined ? cap : Number.POSITIVE_INFINITY,
    exhausted: false,
  };

  const evalTools: ToolEval[] = [];
  try {
    for (const tool of selected) {
      if (budget.remaining <= 0) {
        // Selected but never reached: report it as not evaluated
        // rather than silently dropping it from the eval.
        evalTools.push({
          tool: tool.name,
          verdict: "not-evaluated",
          verdictText: "not evaluated",
          reason: "the --max-tools execution budget was exhausted by earlier tools",
          probeVerdict: "not-probed",
          probeText: "error probe skipped",
          probeDetail: "not evaluated — the execution budget was exhausted",
          transcript: [],
        });
        continue;
      }
      const transcript: TranscriptEvent[] = [];
      // Run 2 synthesis #3: the destructiveHint guard used to cover
      // only the error probe — the happy path still executed a
      // destructive tool against the live server whenever the model
      // chose to call it. A destructive tool is now skipped on BOTH
      // paths: counted as skipped, never called.
      const destructive = tool.annotations?.destructiveHint === true;
      let happy = destructive
        ? {
            verdict: "skipped-destructive" as const,
            verdictText: "not called — destructive tool skipped",
            reason:
              "the tool is annotated destructiveHint — plugpass does not execute destructive tools during the eval, so it was skipped, not called",
          }
        : await runHappyPath(tool, neutral, adapter, opts, transcript, budget);
      // 0.1.5 audit (budget misattribution): if the execution budget
      // ran out DURING this tool's happy path, its failure verdict is
      // the budget's doing, not the server's — the model was refused
      // mid-task and "never attempted" / "call failed" would blame
      // the server for plugpass's own cap. Report it as not
      // evaluated, like the tools the budget never reached.
      if (
        budget.exhausted &&
        happy.verdict !== "called-ok" &&
        happy.verdict !== "skipped-destructive"
      ) {
        happy = {
          verdict: "not-evaluated" as const,
          verdictText: "not evaluated",
          reason:
            "the --max-tools execution budget ran out during this tool's evaluation, so the outcome reflects the budget, not the server",
        };
      }
      if (destructive) {
        transcript.push({
          kind: "task",
          text:
            `evaluation skipped for "${tool.name}": the tool is annotated destructiveHint, ` +
            "and plugpass does not execute destructive tools during the eval",
        });
      }
      const probe = await runErrorProbe(tool, neutral, adapter, opts, transcript, budget);
      transcript.push({
        kind: "verdict",
        text: `${happy.verdictText}; error probe: ${probe.text}`,
      });
      evalTools.push({
        tool: tool.name,
        verdict: happy.verdict,
        verdictText: happy.verdictText,
        reason: happy.reason,
        probeVerdict: probe.verdict,
        probeText: probe.text,
        probeDetail: probe.detail,
        transcript,
      });
    }
  } catch (err) {
    if (err instanceof ProviderError) {
      // The eval itself could not run — that is a tool failure (exit 2),
      // not a verdict on the server.
      throw new ToolError(`eval could not run: ${err.message}`);
    }
    throw err;
  }

  const data: EvalData = {
    provider: opts.provider.id,
    model: opts.provider.model,
    evaluatedCount: evalTools.length,
    totalTools: neutral.length,
    tools: evalTools,
  };

  if (evalTools.length === 0) {
    // Audit item #21 (the L4 half of the all-SKIP false GREEN): an eval
    // that was asked for tools but evaluated none of them — e.g.
    // --max-tools 0 against a server WITH tools — is NOT a pass.
    return {
      ...base,
      ok: neutral.length === 0,
      detail:
        neutral.length === 0
          ? "the server offers no callable tools — nothing to evaluate"
          : `0 tool(s) evaluated (--max-tools ${cap}) of ${neutral.length} offered — an eval that ran nothing is not a pass; raise --max-tools`,
      eval: data,
    };
  }

  const failing = evalTools.filter(
    (t) =>
      (t.verdict !== "called-ok" && t.verdict !== "skipped-destructive") ||
      t.probeVerdict === "unrecoverable" ||
      // Audit item #11: a server that ACCEPTS the deliberately bad call
      // has no input validation — that is a failure, not a neutral note.
      t.probeVerdict === "accepted-bad-input",
  );
  const lines = evalTools.map(
    (t) => `    - ${t.tool}: ${t.verdictText} — ${t.reason} · error probe: ${t.probeText}`,
  );
  // 0.1.5 audit F4: the eval executes tools for real — the report
  // names which ones, so a run's side effects are never a surprise
  // discovered later in a transcript. (Refusals recorded by
  // makeExecute are not executions; they are filtered by their
  // "(plugpass …" result prefix.) Unannotated tools that were
  // executed are called out: annotations are self-declared, and a
  // tool that declares none may still be destructive — the eval ran
  // it because --eval is opt-in and executing tools is its purpose,
  // which the README's eval section states plainly.
  const executedNames = new Set<string>();
  for (const t of evalTools) {
    for (const ev of t.transcript) {
      if (ev.kind === "tool-call" && !ev.result.startsWith("(plugpass ")) {
        executedNames.add(ev.name);
      }
    }
  }
  const unannotatedExecuted = [...executedNames].filter((n) => {
    const t = neutral.find((x) => x.name === n);
    return t !== undefined && t.annotations === undefined;
  });
  const executedNote =
    executedNames.size > 0
      ? ` Tools executed for real during the eval: ${[...executedNames].join(", ")}.` +
        (unannotatedExecuted.length > 0
          ? ` Note: ${unannotatedExecuted.join(", ")} declare(s) no annotations, so plugpass cannot tell whether they are destructive — they were executed because the eval is opt-in and executing tools is what it is for.`
          : "")
      : " No tool was executed during the eval.";
  const capNote =
    data.evaluatedCount < data.totalTools
      ? ` (${data.evaluatedCount} of ${data.totalTools} tools, --max-tools)`
      : "";

  if (failing.length === 0) {
    const skippedDestructive = evalTools.filter(
      (t) => t.verdict === "skipped-destructive",
    ).length;
    const skippedNote =
      skippedDestructive > 0
        ? `; ${skippedDestructive} destructive tool(s) were skipped, not executed`
        : "";
    return {
      ...base,
      ok: true,
      detail:
        `${evalTools.length} tool(s) evaluated with ${data.provider}/${data.model}${capNote} — ` +
        `every tool was called OK and every error probe recovered or was legitimately skipped${skippedNote}.${executedNote}\n${lines.join("\n")}`,
      eval: data,
    };
  }
  return {
    ...base,
    ok: false,
    detail:
      `${evalTools.length} tool(s) evaluated with ${data.provider}/${data.model}${capNote} — ` +
      `${failing.length} tool(s) failed the eval.${executedNote}\n${lines.join("\n")}`,
    eval: data,
  };
}
