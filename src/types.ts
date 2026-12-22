/** Shared types for Plugpass. */

export const PLUGPASS_VERSION = "0.1.5";

/** A server to check: a command a host would spawn, plus optional config name. */
export interface ServerTarget {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Working directory to spawn in, when the target's config declares one. */
  cwd?: string;
  /** Entry name when the target came from a host config file. */
  name?: string;
  /**
   * Set when the target is a remote URL instead of a spawned command.
   * URL targets are checked at L0 (reachability) and L6 (auth chain);
   * command/args are unused (empty) for them.
   */
  url?: string;
}

export type LayerId = "L0" | "L1" | "L2" | "L3" | "L4" | "L5" | "L6";

/** One L3 finding, phrased as what a model will do with the schema. */
export interface SchemaFinding {
  /** Tool name the finding belongs to (or "(unnamed tool)"). */
  tool: string;
  /** Machine-readable kind, e.g. "missing-tool-description". */
  kind: string;
  /** Human / model-phrased message. */
  message: string;
  /** Parameter name when the finding is about a parameter. */
  parameter?: string;
}

/**
 * One event in an L4 eval transcript. The transcript is the proof behind a
 * verdict: the task the model was given, every model turn, every tool call
 * (with arguments, and the server's answer), and the verdict reached.
 */
export type TranscriptEvent =
  | { kind: "task"; text: string }
  | {
      kind: "model";
      turn: number;
      text?: string;
      calls?: Array<{ name: string; arguments: Record<string, unknown> }>;
    }
  | {
      kind: "tool-call";
      name: string;
      arguments: Record<string, unknown>;
      isError: boolean;
      result: string;
    }
  | { kind: "probe"; text: string }
  | { kind: "verdict"; text: string };

/** Happy-path verdict for one tool in L4. */
export type ToolVerdict =
  | "called-ok"
  | "called-wrong-args"
  | "never-attempted"
  | "call-failed"
  /** The tool was never reached — the --max-tools execution budget ran out. */
  | "not-evaluated"
  /**
   * The tool is annotated destructiveHint: plugpass does not execute
   * destructive tools during the eval, on either path (Run 2 synthesis #3).
   */
  | "skipped-destructive";

/** Error-probe verdict for one tool in L4. */
export type ProbeVerdict =
  | "recovery-ok"
  | "unrecoverable"
  | "accepted-bad-input"
  | "not-probed";

/** The L4 eval outcome for one tool, transcript included. */
export interface ToolEval {
  tool: string;
  verdict: ToolVerdict;
  /** Human label, e.g. "called OK", "never attempted — description failed". */
  verdictText: string;
  reason: string;
  probeVerdict: ProbeVerdict;
  /** Human label, e.g. "error recovery OK", "error unrecoverable". */
  probeText: string;
  probeDetail: string;
  transcript: TranscriptEvent[];
}

/** Structured L4 data, carried on the layer result into the JSON report. */
export interface EvalData {
  provider: string;
  model: string;
  /** How many tools were evaluated (may be < totalTools under --max-tools). */
  evaluatedCount: number;
  totalTools: number;
  tools: ToolEval[];
}

/**
 * The rule set of one host behavior profile (L5). Profiles are data
 * (src/profiles/*.json), not code: these five dimensions are all a
 * profile can express, and the replay engine judges a live session
 * against them.
 */
export interface ProfileRuleSet {
  /** Non-protocol stdout lines: a failure, or only a warning. */
  stdoutTolerance: "fail" | "warn";
  /** Budget for the initialize round-trip, in milliseconds. */
  initTimeoutMs: number;
  /** Tools without a description: failure, warning, or not judged. */
  requireToolDescriptions: "fail" | "warn" | "ignore";
  /** Schema properties without a description: failure, warning, or not judged. */
  requireDescribedProperties: "fail" | "warn" | "ignore";
  /** Negotiated protocol versions this host accepts. */
  acceptedProtocolVersions: string[];
}

/** One host behavior profile, as shipped in src/profiles/<name>.json. */
export interface HostProfile {
  name: string;
  version: string;
  /** What real host behavior this profile mirrors, and where it approximates. */
  description: string;
  rules: ProfileRuleSet;
}

/** One judged rule outcome under one profile. */
export interface ProfileFinding {
  /** The rule that produced this finding, e.g. "stdoutTolerance". */
  rule: string;
  severity: "fail" | "warn";
  message: string;
}

/** How one profile judged one server. */
export interface ProfileResult {
  profile: string;
  version: string;
  ok: boolean;
  /** The rule that decided a failure (the first failing rule), if any. */
  decidedBy?: string;
  /** One-line verdict, e.g. `FAIL — stdoutTolerance fail: 1 non-protocol line…`. */
  detail: string;
  findings: ProfileFinding[];
}

/** Structured L5 data, carried on the layer result into the JSON report. */
export interface ProfilesData {
  results: ProfileResult[];
}

/** One step of the L6 OAuth discovery chain, with its evidence. */
export interface AuthStep {
  step: number;
  /** e.g. "protected-resource metadata". */
  name: string;
  ok: boolean;
  detail: string;
  /** The URL this step fetched, when it fetched one. */
  url?: string;
}

/** Structured L6 data, carried on the layer result into the JSON report. */
export interface AuthData {
  /**
   * "chain-ok" — a full discovery chain was walked and is consistent;
   * "chain-failed" — the chain broke at a named step;
   * "no-auth" — the endpoint requires no auth, so no chain applies.
   */
  outcome: "chain-ok" | "chain-failed" | "no-auth";
  steps: AuthStep[];
  /** The authorization server named by step 1, when one was found. */
  authorizationServer?: string;
  /** The issuer the authorization server's metadata declares, when read. */
  issuer?: string;
}

export interface LayerResult {
  layer: LayerId;
  label: string;
  ok: boolean;
  detail: string;
  /**
   * True when the layer was not run at all (L4 without --eval, L5 without
   * --profiles, L1–L5 on a URL target). A skipped layer never decides the
   * verdict: ok stays true and renderers show SKIP and leave it out of
   * the pass counts.
   */
  skipped?: boolean;
  /** Structured findings — present for L3 (empty when L3 passes). */
  findings?: SchemaFinding[];
  /** Structured eval data — present for L4 when the eval ran. */
  eval?: EvalData;
  /** Structured per-profile data — present for L5 when profiles ran. */
  profiles?: ProfilesData;
  /** Structured auth-chain data — present for L6 on URL targets. */
  auth?: AuthData;
}

export interface ExitInfo {
  code: number | null;
  signal: string | null;
}

export interface ServerReport {
  target: ServerTarget;
  /** First line of the printed report, e.g. `check: node server.js (0.3s)`. */
  heading: string;
  layers: LayerResult[];
  green: boolean;
  elapsedMs: number;
  /**
   * What the server wrote to stderr (capped excerpt), attached to the
   * report — stderr is diagnostic evidence and must never be silently
   * dropped (audit item #30). Present only when the server wrote any.
   */
  stderr?: string;
  /**
   * Present when the server process exited on its own before plugpass
   * disposed of it (captured before dispose, so teardown exits plugpass
   * itself provoked are never reported here). Disclosure only — no
   * layer's verdict depends on it.
   */
  exit?: ExitInfo;
  /**
   * Present when the run was filtered with --only: the layers the
   * user selected. Renderers use it so a filtered GREEN never claims
   * "all layers pass" (0.1.5 audit — filtered-run overstatement).
   */
  onlyLayers?: LayerId[];
  /** Present only when the handshake completed. */
  serverInfo?: {
    name: string;
    version: string;
    protocolVersion: string;
    toolCount: number;
  };
}

/**
 * A condition that means the check itself could not be run (bad arguments,
 * missing/invalid config, command not found). Maps to exit code 2.
 */
export class ToolError extends Error {}
