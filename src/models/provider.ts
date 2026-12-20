import type { TranscriptEvent } from "../types";
import { redactSecrets } from "../redact";

/**
 * The model-provider layer for L4 (SPEC §8: src/models/).
 *
 * A provider runs one bounded tool-calling conversation: it presents the
 * tools to a model the way a host would, feeds it a task, and whenever the
 * model asks to call a tool, the harness's `execute` callback runs the call
 * against the real server and the result goes back to the model. The
 * provider knows nothing about MCP; the harness knows nothing about any
 * vendor's API. Transcripts are assembled by the harness from the events
 * the provider reports (`onEvent`) and the executions it performs.
 */

/** A tool in the neutral shape every provider can translate from. */
export interface NeutralTool {
  name: string;
  description?: string;
  /** JSON Schema object for the tool's arguments. */
  inputSchema: Record<string, unknown>;
  /** MCP tool annotations, when the server declares them. */
  annotations?: { destructiveHint?: boolean; readOnlyHint?: boolean };
}

/** What executing one model-requested tool call produced. */
export interface ToolExecution {
  isError: boolean;
  /** Result or error text, as the model would read it. */
  text: string;
}

export interface ToolLoopRequest {
  system: string;
  user: string;
  tools: NeutralTool[];
  /** Maximum number of model responses before the loop stops. */
  maxTurns: number;
  /** Runs one tool call against the real server and records it. */
  execute: (call: {
    name: string;
    arguments: Record<string, unknown>;
  }) => Promise<ToolExecution>;
  /** Receives each model turn, for the transcript. */
  onEvent?: (event: TranscriptEvent) => void;
}

export interface ToolLoopResult {
  turnsUsed: number;
  stopReason: "final" | "max-turns";
  finalText?: string;
}

export interface ModelProvider {
  /** "anthropic" | "openai" | "ollama" (tests inject their own). */
  readonly id: string;
  readonly model: string;
  runToolLoop(req: ToolLoopRequest): Promise<ToolLoopResult>;
}

/** A provider-level failure (unreachable API, rejected key, bad response). */
export class ProviderError extends Error {}

/** Per-request timeout for model API calls. Models are slower than servers. */
export const MODEL_REQUEST_TIMEOUT_MS = 60_000;

/**
 * POST JSON with a hard timeout and return the parsed body. Throws
 * ProviderError with the status and a body excerpt on any failure — the
 * caller never sees a raw fetch error.
 */
export async function postJson(
  providerId: string,
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(MODEL_REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ProviderError(
      `${providerId} request to ${url} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  // The body read gets its own guard (audit item #29): a stream that
  // dies mid-body must surface as a ProviderError, not a raw rejection
  // that escapes the eval as an unknown crash.
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    throw new ProviderError(
      `${providerId} response body could not be read: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!res.ok) {
    // Audit item #26: provider error bodies sometimes ECHO the caller's
    // API key back. Anything sent as a credential header value is
    // redacted from the excerpt before it can reach a report.
    const credentialValues = Object.values(headers)
      .flatMap((v) => [v, ...v.split(/\s+/)])
      .filter((s) => s.length >= 8);
    const collapsed = text.replace(/\s+/g, " ");
    const excerpt = redactSecrets(
      collapsed.length > 300 ? collapsed.slice(0, 300) + "…" : collapsed,
      credentialValues,
    );
    throw new ProviderError(
      `${providerId} API answered HTTP ${res.status}: ${excerpt}`,
    );
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error("response was not a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new ProviderError(
      `${providerId} API returned a non-JSON response: ${text.slice(0, 200)}`,
    );
  }
}
