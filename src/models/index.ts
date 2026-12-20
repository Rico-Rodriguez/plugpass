import { ToolError } from "../types";
import { AnthropicProvider } from "./anthropic";
import { OllamaProvider } from "./ollama";
import { OpenAiProvider } from "./openai";
import type { ModelProvider } from "./provider";

export type { ModelProvider, NeutralTool, ToolExecution, ToolLoopRequest, ToolLoopResult } from "./provider";
export { ProviderError } from "./provider";

export const PROVIDER_IDS = ["anthropic", "openai", "ollama"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/**
 * Default model per provider when --model is not passed: capable at tool
 * calling without being the flagship bill. The eval needs a model that
 * follows tool schemas, not a genius.
 */
export const DEFAULT_MODELS: Record<ProviderId, string> = {
  anthropic: "claude-sonnet-4-5",
  openai: "gpt-4o-mini",
  ollama: "llama3.1",
};

/** Which environment variable each provider reads its key from. */
export const KEY_ENV_VARS: Partial<Record<ProviderId, string>> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
};

export function isProviderId(value: string): value is ProviderId {
  return (PROVIDER_IDS as readonly string[]).includes(value);
}

/**
 * Build a provider. API keys are read from the environment only — never
 * from files, never prompted for. A missing key is a ToolError (exit 2)
 * that names the variable, raised before any server is spawned.
 */
export function createProvider(
  id: ProviderId,
  model?: string,
  opts?: { baseUrl?: string },
): ModelProvider {
  if (opts?.baseUrl !== undefined && id !== "openai") {
    throw new ToolError(
      `--eval-base-url only applies to the openai provider — it points the OpenAI-compatible adapter at another endpoint; the ${id} provider has its own fixed API`,
    );
  }
  const chosen = model ?? DEFAULT_MODELS[id];
  switch (id) {
    case "anthropic": {
      const key = process.env.ANTHROPIC_API_KEY;
      if (!key) {
        throw new ToolError(
          "ANTHROPIC_API_KEY is not set — the anthropic provider reads its API key from that environment variable only",
        );
      }
      return new AnthropicProvider(chosen, key);
    }
    case "openai": {
      const key = process.env.OPENAI_API_KEY;
      if (!key) {
        throw new ToolError(
          "OPENAI_API_KEY is not set — the openai provider reads its API key from that environment variable only" +
            (opts?.baseUrl
              ? " (with --eval-base-url, any placeholder value works for endpoints that do not check keys)"
              : ""),
        );
      }
      return new OpenAiProvider(chosen, key, opts?.baseUrl);
    }
    case "ollama":
      return new OllamaProvider(chosen);
  }
}
