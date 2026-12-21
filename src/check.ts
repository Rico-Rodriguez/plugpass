import { McpAdapter, type HandshakeOutcome } from "./adapter";
import { evaluateL0 } from "./layers/l0-launch";
import { evaluateL1 } from "./layers/l1-stream";
import { evaluateL2 } from "./layers/l2-handshake";
import { evaluateL3 } from "./layers/l3-schema";
import { evaluateL4 } from "./layers/l4-eval";
import { evaluateL5 } from "./layers/l5-profiles";
import { evaluateL0Url, evaluateL6, probeUrlTarget } from "./layers/l6-auth";
import type { ModelProvider } from "./models";
import { runProfiles } from "./profiles/engine";
import { redactSecrets, redactUrl } from "./redact";
import { Session, OBSERVE_MS, SETTLE_MS } from "./session";
import {
  ToolError,
  type ExitInfo,
  type HostProfile,
  type LayerId,
  type LayerResult,
  type ServerReport,
  type ServerTarget,
} from "./types";

export { SETTLE_MS };

export interface CheckOptions {
  /** Per-step timeout (initialize, tools/list, tool calls) in milliseconds. */
  timeoutMs: number;
  /** When set, only these layers are reported and counted in the verdict. */
  only?: ReadonlySet<LayerId>;
  /**
   * When set, the L4 real-model eval runs (with this provider) after the
   * handshake, against the live server. Without it, L4 reports SKIP.
   */
  eval?: {
    provider: ModelProvider;
    maxTools?: number;
    maxTurns?: number;
  };
  /**
   * When set, L5 replays the session under these host behavior profiles
   * (a fresh spawn per profile). Without it, L5 reports SKIP.
   */
  profiles?: HostProfile[];
}

function notReached(layer: LayerId, label: string, reason: string): LayerResult {
  return { layer, label, ok: false, detail: `not reached — ${reason}` };
}

/**
 * The verdict is computed over the layers that were actually JUDGED.
 * Skipped layers (ok: true by construction) must never manufacture a
 * GREEN: a run whose selected layers were all skipped checked nothing,
 * and calling that GREEN is how broken servers pass CI (audit items
 * #1/#2). Such a run is a ToolError — the check itself was misconceived.
 */
function judgeVerdict(layers: LayerResult[], only: CheckOptions["only"]): boolean {
  const judged = layers.filter((l) => !l.skipped);
  if (judged.length === 0) {
    const selected = only ? [...only].join(", ") : "all layers";
    throw new ToolError(
      `nothing was checked: every selected layer (${selected}) was skipped for this target, so there is no verdict to give — refusing to call an empty check GREEN`,
    );
  }
  return judged.every((l) => l.ok);
}

function describeExit(code: number | null, signal: string | null): string {
  return code !== null ? `exit code ${code}` : `signal ${signal ?? "unknown"}`;
}

/**
 * Run one target through L0–L4 and produce its report.
 * Throws ToolError when the check itself cannot run (e.g. spawn ENOENT).
 */
export async function runCheck(
  target: ServerTarget,
  opts: CheckOptions,
): Promise<ServerReport> {
  const startedAt = Date.now();
  const session = Session.start(target);
  const want = (layer: LayerId): boolean => !opts.only || opts.only.has(layer);

  let settle: "alive" | "exited" | "spawn-error" = "alive";
  let handshake: HandshakeOutcome | null = null;
  let adapter: McpAdapter | null = null;
  let l4Result: LayerResult | null = null;
  let exitBeforeDispose: ExitInfo | null = null;
  try {
    settle = await session.waitForSettle(SETTLE_MS);

    if (settle === "spawn-error") {
      const err = session.spawnError!;
      throw new ToolError(`could not run "${target.command}": ${err.message}`);
    }

    // Drive the handshake whenever any layer that needs traffic is selected:
    // L1 judges the stream the handshake produces, L2 judges the handshake,
    // L3 judges the tool schemas the handshake returns, L4 evaluates the
    // tools against the live server.
    if (
      settle === "alive" &&
      (want("L1") || want("L2") || want("L3") || want("L4"))
    ) {
      adapter = new McpAdapter(session);
      handshake = await adapter.handshake(opts.timeoutMs);
    }

    // L4 runs against the live session, after the handshake, before dispose:
    // the model's tool calls are real traffic on the same connection a host
    // would use (and their lines are part of what L1 judges).
    if (
      opts.eval &&
      want("L4") &&
      adapter !== null &&
      handshake !== null &&
      handshake.stage === "done"
    ) {
      l4Result = await evaluateL4(handshake.tools, adapter, {
        provider: opts.eval.provider,
        timeoutMs: opts.timeoutMs,
        maxTools: opts.eval.maxTools,
        maxTurns: opts.eval.maxTurns,
      });
    } else if (handshake !== null && handshake.stage === "done") {
      // Audit item #12: keep watching stdout for a short observation
      // window after the handshake instead of disposing the instant
      // tools/list returns — lazy pollution (a timer-fired deprecation
      // warning, a reconnect banner) is the flagship bug class, and it
      // does not happen during startup. (When L4 ran, its tool calls
      // already exercised the session well past this window.)
      await session.waitForSettle(OBSERVE_MS);
    }
    // Capture the exit state BEFORE the finally-block dispose: an exit
    // already recorded here is one the server did on its own, while an
    // exit that only appears after dispose is teardown plugpass itself
    // provoked. Disclosure only — no verdict reads this.
    exitBeforeDispose = session.exit;
  } finally {
    // Audit item #19: disposal is guaranteed on EVERY path — a provider
    // error mid-eval used to skip dispose() entirely, orphaning the
    // child process (and, in config mode, every later server still ran
    // while the leaked one lived on).
    await session.dispose();
  }

  const exit = session.exit;
  // stderr is quoted in layer details and attached to the report; a
  // server that logs credential material must not leak it into CI logs
  // through plugpass — redact before any use.
  const rawStderrFirst = session.firstStderrLine();
  const stderrFirst = rawStderrFirst
    ? redactSecrets(rawStderrFirst)
    : rawStderrFirst;
  const stderrFull = session.stderrText();

  // "Died during launch" is a judgement over the whole startup, not just the
  // settle window: a process that exits before it ever answers initialize
  // never launched successfully, however long its runtime took to boot.
  // (A process that answers initialize and dies later is an L2 failure.)
  const diedDuringLaunch =
    settle === "exited" ||
    (handshake !== null &&
      handshake.stage === "initialize" &&
      handshake.outcome.status === "exited");

  const layers: LayerResult[] = [];
  if (want("L0")) {
    const l0 = diedDuringLaunch
      ? evaluateL0({
          status: "exited",
          code: exit?.code ?? null,
          signal: exit?.signal ?? null,
          stderrFirst,
        })
      : evaluateL0({ status: "alive", settleMs: SETTLE_MS });
    // Disclosure only: a server that completed the handshake and then
    // exited on its own before dispose is worth a plain note, but no
    // layer fails for it (whether it should fail is an open decision).
    if (
      !diedDuringLaunch &&
      handshake !== null &&
      handshake.stage === "done" &&
      exitBeforeDispose
    ) {
      l0.detail += ` Note: the server exited on its own (${describeExit(exitBeforeDispose.code, exitBeforeDispose.signal)}) after the handshake completed.`;
    }
    layers.push(l0);
  }
  if (want("L1")) {
    // The stream evidence is real even when the server died during launch:
    // a polluter that crashes still polluted. Judge what was captured.
    // But a server that died during launch without writing a single line
    // never had a stream at all — passing L1 on zero lines would declare
    // a dead server GREEN under `--only L1` (audit item #27).
    if (diedDuringLaunch && session.lines.length === 0) {
      layers.push(
        notReached(
          "L1",
          "stream",
          `server exited during launch (${describeExit(exit?.code ?? null, exit?.signal ?? null)}) before writing anything to stdout`,
        ),
      );
    } else {
      layers.push(
        evaluateL1(session.lines, {
          droppedLineCount: session.droppedLineCount,
          droppedBadLineCount: session.droppedBadLineCount,
          firstDroppedBadLine: session.firstDroppedBadLine,
        }),
      );
    }
  }
  if (want("L2")) {
    layers.push(
      diedDuringLaunch
        ? notReached(
            "L2",
            "handshake",
            `server exited during launch (${describeExit(exit?.code ?? null, exit?.signal ?? null)})`,
          )
        : evaluateL2(handshake!, {
            timeoutMs: opts.timeoutMs,
            stderrFirst,
          }),
    );
  }
  if (want("L3")) {
    if (diedDuringLaunch) {
      layers.push(
        notReached(
          "L3",
          "schema",
          `server exited during launch (${describeExit(exit?.code ?? null, exit?.signal ?? null)})`,
        ),
      );
    } else if (!handshake || handshake.stage !== "done") {
      layers.push(
        notReached("L3", "schema", "handshake did not complete, so tools/list was never returned"),
      );
    } else {
      layers.push(evaluateL3(handshake.tools));
    }
  }
  if (want("L4")) {
    if (!opts.eval) {
      layers.push({
        layer: "L4",
        label: "eval",
        ok: true,
        skipped: true,
        detail:
          "not run — pass --eval --provider <anthropic|openai|ollama> to have a real model try the tools",
      });
    } else if (diedDuringLaunch) {
      layers.push(
        notReached(
          "L4",
          "eval",
          `server exited during launch (${describeExit(exit?.code ?? null, exit?.signal ?? null)})`,
        ),
      );
    } else if (!handshake || handshake.stage !== "done") {
      layers.push(
        notReached("L4", "eval", "handshake did not complete, so there are no tools to evaluate"),
      );
    } else {
      layers.push(l4Result!);
    }
  }
  if (want("L5")) {
    if (!opts.profiles) {
      layers.push({
        layer: "L5",
        label: "profiles",
        ok: true,
        skipped: true,
        detail:
          "not run — pass --profiles <strict,claude-style,cursor-style,lenient|all> to replay the session under host behavior profiles",
      });
    } else {
      // Profiles spawn their own fresh sessions (one per profile) and do
      // not depend on the session above — a server that died during launch
      // simply fails the launch rule under every profile.
      const data = await runProfiles(target, opts.profiles, {
        timeoutMs: opts.timeoutMs,
      });
      layers.push(evaluateL5(data));
    }
  }
  if (want("L6")) {
    layers.push({
      layer: "L6",
      label: "auth",
      ok: true,
      skipped: true,
      detail:
        "not applicable — L6 walks the OAuth discovery chain of a remote URL target; this target is a stdio command",
    });
  }

  const green = judgeVerdict(layers, opts.only);
  const serverInfo =
    handshake && handshake.stage === "done"
      ? {
          name: handshake.info.name,
          version: handshake.info.version,
          protocolVersion: handshake.info.protocolVersion,
          toolCount: handshake.toolCount,
        }
      : undefined;

  const elapsedMs = Date.now() - startedAt;
  const cmdline = [target.command, ...target.args].join(" ");
  const heading = `${target.name ? `[${target.name}] ` : "check: "}${cmdline} (${(elapsedMs / 1000).toFixed(1)}s)`;

  return {
    target,
    heading,
    layers,
    green,
    elapsedMs,
    serverInfo,
    ...(exitBeforeDispose ? { exit: exitBeforeDispose } : {}),
    // stderr is attached to the report (audit item #30), capped — it is
    // the server's own diagnostic channel and must not vanish silently.
    ...(stderrFull.trim()
      ? {
          stderr:
            redactSecrets(stderrFull.slice(0, 8192)) +
            (session.stderrTruncated
              ? "\n[stderr truncated — the server wrote more than plugpass retains]"
              : ""),
        }
      : {}),
  };
}

/**
 * Run one remote URL target: L0 (reachability) and L6 (auth chain) are
 * the layers that apply. L1–L5 judge stdio sessions and render SKIP —
 * protocol-over-HTTP sessions are future work, stated plainly rather
 * than faked (SPEC §5 L6, M4 scope).
 */
export async function runUrlCheck(
  url: string,
  opts: CheckOptions,
  name?: string,
): Promise<ServerReport> {
  const startedAt = Date.now();
  // The REPORT's copy of the target is redacted (Run 2 synthesis #2):
  // a credential-bearing URL (user:password@, ?key=…) must not leak
  // into terminal output or JSON reports through the heading or the
  // target fields. The functional URL above stays raw — the probe and
  // the L6 walk need the real thing; only what is rendered is scrubbed.
  const target: ServerTarget = {
    command: "",
    args: [],
    url: redactUrl(url),
    ...(name ? { name } : {}),
  };
  const want = (layer: LayerId): boolean => !opts.only || opts.only.has(layer);

  const probe = await probeUrlTarget(url, opts.timeoutMs);

  const layers: LayerResult[] = [];
  if (want("L0")) {
    layers.push(evaluateL0Url(url, probe));
  }
  const httpSkip =
    "not applicable to URL targets — plugpass checks reachability (L0) and the auth chain (L6) for remote servers; protocol-over-HTTP sessions are not checked yet";
  const skippedLayers: Array<[LayerId, string]> = [
    ["L1", "stream"],
    ["L2", "handshake"],
    ["L3", "schema"],
    ["L4", "eval"],
    ["L5", "profiles"],
  ];
  for (const [layer, label] of skippedLayers) {
    if (want(layer)) {
      layers.push({ layer, label, ok: true, skipped: true, detail: httpSkip });
    }
  }
  if (want("L6")) {
    if (!probe.reachable) {
      layers.push(
        notReached(
          "L6",
          "auth",
          `endpoint unreachable (${probe.error ?? "no response"})`,
        ),
      );
    } else {
      layers.push(await evaluateL6(url, probe, opts.timeoutMs));
    }
  }

  const green = judgeVerdict(layers, opts.only);
  const elapsedMs = Date.now() - startedAt;
  const heading = `${name ? `[${name}] ` : "check: "}${redactUrl(url)} (${(elapsedMs / 1000).toFixed(1)}s)`;
  return { target, heading, layers, green, elapsedMs };
}
