import { McpAdapter, type HandshakeOutcome, type RawTool } from "../adapter";
import { redactSecrets } from "../redact";
import { Session, OBSERVE_MS, SETTLE_MS } from "../session";
import type {
  HostProfile,
  ProfileFinding,
  ProfileResult,
  ProfilesData,
  ServerTarget,
} from "../types";

/**
 * The L5 replay engine.
 *
 * The same server can pass in one AI host and be dead in another, so each
 * profile gets a FRESH session: spawn the server the way a host would,
 * run the handshake under the profile's own initialize budget, then judge
 * the captured evidence against the profile's rules (data, in
 * src/profiles/*.json — this engine contains no per-host branches).
 *
 * Findings are recorded in a fixed order — launch/handshake, stdout,
 * protocol version, tool descriptions, described properties — and the
 * first failing rule is the one that decided the profile's verdict.
 */

export interface ProfileRunOptions {
  /** Per-step timeout for tools/list (the check's --timeout). */
  timeoutMs: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function hasDescription(v: unknown): boolean {
  return typeof v === "string" && v.trim().length > 0;
}

function describeExit(code: number | null, signal: string | null): string {
  return code !== null ? `exit code ${code}` : `signal ${signal ?? "unknown"}`;
}

/** Resolve a local JSON Pointer against a root schema (engine-local copy). */
function resolveLocalPointer(root: unknown, pointer: string): unknown {
  if (pointer === "") return root;
  if (!pointer.startsWith("/")) return undefined;
  let cur: unknown = root;
  for (const rawSeg of pointer.slice(1).split("/")) {
    const seg = rawSeg.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(cur)) {
      const i = Number(seg);
      if (!Number.isInteger(i) || i < 0 || i >= cur.length) return undefined;
      cur = cur[i];
    } else if (isRecord(cur) && seg in cur) {
      cur = cur[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

/** Collect "tool.param(.sub)" paths whose schema property has no description. */
function collectUndescribedProperties(
  schema: unknown,
  path: string,
  out: string[],
  root?: unknown,
  refChain: ReadonlySet<string> = new Set(),
): void {
  if (!isRecord(schema) || !isRecord(schema.properties)) return;
  const effectiveRoot = root ?? schema;
  for (const [key, rawSub] of Object.entries(schema.properties)) {
    const raw: Record<string, unknown> = isRecord(rawSub) ? rawSub : {};
    // Same $ref resolution as L3 (0.1.5 audit F11): judge the
    // referenced definition's description, not the bare pointer.
    let sub = raw;
    let chain = refChain;
    if (
      typeof raw.$ref === "string" &&
      raw.$ref.startsWith("#") &&
      !refChain.has(raw.$ref)
    ) {
      const target = resolveLocalPointer(effectiveRoot, raw.$ref.slice(1));
      if (isRecord(target)) {
        sub = { ...target, ...raw };
        chain = new Set([...refChain, raw.$ref]);
      }
    }
    const p = path ? `${path}.${key}` : key;
    if (!hasDescription(sub.description)) out.push(p);
    collectUndescribedProperties(sub, p, out, effectiveRoot, chain);
    if (isRecord(sub.items)) collectUndescribedProperties(sub.items, `${p}[]`, out, effectiveRoot, chain);
  }
}

function buildResult(
  profile: HostProfile,
  findings: ProfileFinding[],
): ProfileResult {
  const firstFail = findings.find((f) => f.severity === "fail");
  if (firstFail) {
    return {
      profile: profile.name,
      version: profile.version,
      ok: false,
      decidedBy: firstFail.rule,
      detail: `FAIL — ${firstFail.rule} fail: ${firstFail.message}`,
      findings,
    };
  }
  const warnings = findings.filter((f) => f.severity === "warn");
  if (warnings.length > 0) {
    const w = warnings[0];
    const more =
      warnings.length > 1 ? ` (+${warnings.length - 1} more warning(s))` : "";
    return {
      profile: profile.name,
      version: profile.version,
      ok: true,
      detail: `PASS — warning: ${w.rule}: ${w.message}${more}`,
      findings,
    };
  }
  return {
    profile: profile.name,
    version: profile.version,
    ok: true,
    detail: "PASS",
    findings,
  };
}

/** Map a failed handshake onto the profile rule it violates. */
function handshakeFailure(
  outcome: Exclude<HandshakeOutcome, { stage: "done" }>,
  profile: HostProfile,
  timeoutMs: number,
): ProfileFinding {
  const rules = profile.rules;
  if (outcome.stage === "initialize") {
    const o = outcome.outcome;
    switch (o.status) {
      case "timeout":
        return {
          rule: "initTimeoutMs",
          severity: "fail",
          message: `no initialize response within ${rules.initTimeoutMs}ms — this profile's initialize budget`,
        };
      case "exited":
        return {
          rule: "launch",
          severity: "fail",
          message: `server exited before answering initialize (${describeExit(o.code, o.signal)})`,
        };
      case "error-response":
        return {
          rule: "handshake",
          severity: "fail",
          message: `server answered initialize with a JSON-RPC error: ${o.message}`,
        };
      case "invalid-result":
        return {
          rule: "handshake",
          severity: "fail",
          message: `initialize response was not a valid initialize result — missing ${o.missing.join(", ")}. Received: ${o.received}`,
        };
      case "unsupported-protocol":
        return {
          rule: "acceptedProtocolVersions",
          severity: "fail",
          message: `server negotiated protocol ${JSON.stringify(o.version)}, which this profile does not accept (accepts: ${rules.acceptedProtocolVersions.join(", ")})`,
        };
    }
  }
  // stage === "tools": initialize succeeded, tools/list failed.
  const o = outcome.outcome;
  switch (o.status) {
    case "timeout":
      return {
        rule: "handshake",
        severity: "fail",
        message: `no tools/list response within ${timeoutMs}ms (timed out)`,
      };
    case "exited":
      return {
        rule: "launch",
        severity: "fail",
        message: `server exited before answering tools/list (${describeExit(o.code, o.signal)})`,
      };
    case "error-response":
      return {
        rule: "handshake",
        severity: "fail",
        message: `server answered tools/list with a JSON-RPC error: ${o.message}`,
      };
    case "invalid-result":
      return {
        rule: "handshake",
        severity: "fail",
        message: `tools/list response did not contain a tools array. Received: ${o.received}`,
      };
  }
}

/** Replay one fresh session under one profile and judge it. */
async function runOneProfile(
  target: ServerTarget,
  profile: HostProfile,
  opts: ProfileRunOptions,
): Promise<ProfileResult> {
  const session = Session.start(target);
  try {
    return await replayProfile(session, target, profile, opts);
  } finally {
    // Guaranteed on every path (audit item #19): dispose is idempotent,
    // so the explicit disposes inside replayProfile stay harmless.
    await session.dispose();
  }
}

async function replayProfile(
  session: Session,
  target: ServerTarget,
  profile: HostProfile,
  opts: ProfileRunOptions,
): Promise<ProfileResult> {
  const rules = profile.rules;
  const findings: ProfileFinding[] = [];
  const settle = await session.waitForSettle(SETTLE_MS);

  if (settle === "spawn-error") {
    const err = session.spawnError!;
    await session.dispose();
    findings.push({
      rule: "launch",
      severity: "fail",
      message: `could not run "${target.command}": ${err.message}`,
    });
    return buildResult(profile, findings);
  }
  if (settle === "exited") {
    const exit = session.exit;
    const stderrFirst = session.firstStderrLine();
    await session.dispose();
    findings.push({
      rule: "launch",
      severity: "fail",
      message:
        `server exited during launch (${describeExit(exit?.code ?? null, exit?.signal ?? null)})` +
        // Server stderr is quoted as evidence — scrub credential
        // shapes first (Run 2 synthesis #7; check.ts already redacts
        // the same line for the main report, the replay did not).
        (stderrFirst ? `. stderr: ${JSON.stringify(redactSecrets(stderrFirst))}` : ""),
    });
    return buildResult(profile, findings);
  }

  const adapter = new McpAdapter(session);
  const handshake = await adapter.handshake(opts.timeoutMs, rules.initTimeoutMs);
  if (handshake.stage === "done") {
    // Audit item #12: same observation window as the main check — a
    // profile must not certify a stream it stopped watching the instant
    // tools/list returned.
    await session.waitForSettle(OBSERVE_MS);
  }
  // Dispose before judging the stream: the flush is part of the evidence.
  await session.dispose();

  if (handshake.stage !== "done") {
    findings.push(handshakeFailure(handshake, profile, opts.timeoutMs));
    return buildResult(profile, findings);
  }

  // Audit item #7: an incompletely read catalog fails under every profile.
  if (handshake.truncated) {
    findings.push({
      rule: "handshake",
      severity: "fail",
      message:
        "tools/list pagination could not be completed — the catalog was not fully read",
    });
    return buildResult(profile, findings);
  }

  // FG-2: a catalog that changed between two lists in the same session
  // without a notifications/tools/list_changed announcement fails the
  // handshake rule under every profile, mirroring L2. (An announced
  // change is legitimate dynamic behavior and is not a finding; a
  // recheck that could not complete is L2 disclosure only.)
  if (
    handshake.catalogRecheck?.changed &&
    !handshake.catalogRecheck.listChangedNotified
  ) {
    const r = handshake.catalogRecheck;
    const fmt = (names: string[]): string =>
      names.length === 0
        ? "none"
        : names.slice(0, 5).join(", ") +
          (names.length > 5 ? `, +${names.length - 5} more` : "");
    findings.push({
      rule: "handshake",
      severity: "fail",
      message:
        `tools/list catalog changed between two lists in the same session without a ` +
        `notifications/tools/list_changed notification (added: ${fmt(r.added)}; removed: ${fmt(r.removed)}; changed: ${fmt(r.changedTools)})`,
    });
    return buildResult(profile, findings);
  }

  // stdout tolerance.
  const badLines = session.lines.filter((line) => !line.jsonRpc);
  // 0.1.5 audit F7: the retained lines are not all the evidence —
  // beyond the retention cap the session counts dropped lines, and
  // pollution that only exists in the dropped region used to pass
  // every profile while failing L1 on the same evidence. The two
  // judges now read the same counters.
  if (badLines.length === 0 && session.droppedBadLineCount > 0) {
    const firstRaw = session.firstDroppedBadLine ?? "";
    const firstSliced = firstRaw.length > 120 ? firstRaw.slice(0, 120) + "…" : firstRaw;
    const first = redactSecrets(firstSliced);
    findings.push({
      rule: "stdoutTolerance",
      severity: rules.stdoutTolerance,
      message:
        `${session.droppedBadLineCount} non-protocol line(s) on stdout beyond the retention cap of ${session.lines.length} retained line(s). First offender: ${JSON.stringify(first)} — ` +
        "hosts read stdout as the protocol stream",
    });
  }
  if (badLines.length > 0) {
    const firstRaw = badLines[0].raw;
    const firstSliced = firstRaw.length > 120 ? firstRaw.slice(0, 120) + "…" : firstRaw;
    // The offending stdout line is quoted verbatim in the finding —
    // redact credential shapes before quoting (synthesis #7).
    const first = redactSecrets(firstSliced);
    findings.push({
      rule: "stdoutTolerance",
      severity: rules.stdoutTolerance,
      message:
        `${badLines.length} non-protocol line(s) on stdout. First offender: ${JSON.stringify(first)} — ` +
        "hosts read stdout as the protocol stream",
    });
  }

  // Negotiated protocol version.
  if (!rules.acceptedProtocolVersions.includes(handshake.info.protocolVersion)) {
    findings.push({
      rule: "acceptedProtocolVersions",
      severity: "fail",
      message: `server negotiated protocol ${JSON.stringify(handshake.info.protocolVersion)}, which this profile does not accept (accepts: ${rules.acceptedProtocolVersions.join(", ")})`,
    });
  }

  // Audit item #24: tool entries are untrusted data — a null or
  // schema-less entry used to crash this judge outright (property
  // access on null). Coerce everything through isRecord first.
  const tools: Array<Record<string, unknown>> = (handshake.tools ?? []).map(
    (t) => (isRecord(t) ? t : {}),
  );

  // Unnamed tools: no host can offer a tool it cannot name.
  if (rules.requireToolDescriptions !== "ignore") {
    const unnamed = tools.filter(
      (t) => typeof t.name !== "string" || !t.name.trim(),
    ).length;
    if (unnamed > 0) {
      findings.push({
        rule: "requireToolDescriptions",
        severity: rules.requireToolDescriptions,
        message: `${unnamed} tool(s) in tools/list have no name — no host can offer an unnamed tool to a model`,
      });
    }
  }

  // Tool descriptions.
  if (rules.requireToolDescriptions !== "ignore") {
    const undescribed = tools
      .map((t) =>
        typeof t.name === "string" && t.name.trim() ? t.name : "(unnamed tool)",
      )
      .filter((_, i) => !hasDescription(tools[i].description));
    if (undescribed.length > 0) {
      findings.push({
        rule: "requireToolDescriptions",
        severity: rules.requireToolDescriptions,
        message: `${undescribed.length} tool(s) have no description: ${undescribed.join(", ")} — a model decides when to call a tool from its description, so these are unusable in this host`,
      });
    }
  }

  // Described properties.
  if (rules.requireDescribedProperties !== "ignore") {
    const undescribed: string[] = [];
    for (const tool of tools) {
      const toolName =
        typeof tool.name === "string" && tool.name.trim()
          ? tool.name
          : "(unnamed tool)";
      collectUndescribedProperties(tool.inputSchema, toolName, undescribed);
    }
    if (undescribed.length > 0) {
      findings.push({
        rule: "requireDescribedProperties",
        severity: rules.requireDescribedProperties,
        message: `${undescribed.length} parameter(s) have no description: ${undescribed.join(", ")} — the model fills these from their names alone and will often guess wrong`,
      });
    }
  }

  return buildResult(profile, findings);
}

/** Replay the target under each profile, in order, one fresh session each. */
export async function runProfiles(
  target: ServerTarget,
  profiles: HostProfile[],
  opts: ProfileRunOptions,
): Promise<ProfilesData> {
  const results: ProfileResult[] = [];
  for (const profile of profiles) {
    results.push(await runOneProfile(target, profile, opts));
  }
  return { results };
}
