import { PLUGPASS_VERSION, type ServerReport } from "../types";

/**
 * Machine-readable report (--json). Same content as the terminal report:
 * same layers, same details, same findings, same verdict — structured
 * so CI / tooling can parse it instead of scraping terminal text.
 */
export interface JsonServerReport {
  target: {
    command?: string;
    args?: string[];
    /** Present instead of command/args when the target is a remote URL. */
    url?: string;
    name?: string;
  };
  heading: string;
  elapsedMs: number;
  green: boolean;
  verdict: "GREEN" | "NOT GREEN";
  layers: Array<{
    layer: string;
    label: string;
    ok: boolean;
    status: "PASS" | "FAIL" | "SKIP";
    detail: string;
    findings?: ServerReport["layers"][number]["findings"];
    eval?: ServerReport["layers"][number]["eval"];
    profiles?: ServerReport["layers"][number]["profiles"];
    auth?: ServerReport["layers"][number]["auth"];
  }>;
  serverInfo?: ServerReport["serverInfo"];
  /** The server's self-exit before dispose, when it exited on its own. */
  exit?: ServerReport["exit"];
  /** The server's stderr (capped excerpt), when it wrote any. */
  stderr?: string;
  summary: string;
}

export function toJsonServerReport(
  report: ServerReport,
  summary: string,
): JsonServerReport {
  const out: JsonServerReport = {
    target: report.target.url
      ? {
          url: report.target.url,
          ...(report.target.name ? { name: report.target.name } : {}),
        }
      : {
          command: report.target.command,
          args: report.target.args,
          ...(report.target.name ? { name: report.target.name } : {}),
        },
    heading: report.heading,
    elapsedMs: report.elapsedMs,
    green: report.green,
    verdict: report.green ? "GREEN" : "NOT GREEN",
    layers: report.layers.map((l) => ({
      layer: l.layer,
      label: l.label,
      ok: l.ok,
      status: l.skipped
        ? ("SKIP" as const)
        : l.ok
          ? ("PASS" as const)
          : ("FAIL" as const),
      detail: l.detail,
      ...(l.findings !== undefined ? { findings: l.findings } : {}),
      ...(l.eval !== undefined ? { eval: l.eval } : {}),
      ...(l.profiles !== undefined ? { profiles: l.profiles } : {}),
      ...(l.auth !== undefined ? { auth: l.auth } : {}),
    })),
    ...(report.serverInfo ? { serverInfo: report.serverInfo } : {}),
    ...(report.exit ? { exit: report.exit } : {}),
    ...(report.stderr ? { stderr: report.stderr } : {}),
    summary,
  };
  return out;
}

export function renderJsonSingle(report: ServerReport, summary: string): string {
  return JSON.stringify(
    {
      tool: "plugpass",
      version: PLUGPASS_VERSION,
      ...toJsonServerReport(report, summary),
    },
    null,
    2,
  );
}

/**
 * One config-mode entry in the JSON report: either a completed report or
 * a server that could not be checked at all (ToolError — missing command,
 * unreadable target, …). Errored entries MUST stay in the array and in
 * the summary denominator: dropping them is how a config with a missing
 * executable used to report `"green": true` (audit item #1).
 */
export type JsonConfigEntry =
  | { report: ServerReport; summary: string }
  | { error: { name: string; message: string } };

export function renderJsonConfig(
  configPath: string,
  entries: JsonConfigEntry[],
  greenCount: number,
  totalCount: number,
): string {
  return JSON.stringify(
    {
      tool: "plugpass",
      version: PLUGPASS_VERSION,
      config: configPath,
      green: totalCount > 0 && greenCount === totalCount,
      summary: `plugpass: ${greenCount}/${totalCount} servers green`,
      servers: entries.map((entry) =>
        "error" in entry
          ? {
              name: entry.error.name,
              green: false,
              verdict: "NOT GREEN" as const,
              error: entry.error.message,
            }
          : toJsonServerReport(entry.report, entry.summary),
      ),
    },
    null,
    2,
  );
}
