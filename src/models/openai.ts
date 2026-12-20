import {
  ProviderError,
  postJson,
  type ModelProvider,
  type NeutralTool,
  type ToolLoopRequest,
  type ToolLoopResult,
} from "./provider";

/**
 * OpenAI Chat Completions provider. The API key comes from the
 * OPENAI_API_KEY environment variable only.
 *
 * The adapter speaks the Chat Completions wire format, which most of the
 * ecosystem now shares: an optional base URL (--eval-base-url or
 * OPENAI_BASE_URL) points it at any OpenAI-compatible endpoint — Groq,
 * OpenRouter, Mistral, DeepSeek, xAI, Gemini's OpenAI endpoint, a local
 * LM Studio / llama.cpp / vLLM server — with the same key variable.
 */

const DEFAULT_BASE_URL = "https://api.openai.com/v1";

/**
 * Resolve the chat-completions endpoint for a base URL. The base is the
 * API root (e.g. https://api.groq.com/openai/v1); a base that already
 * ends in /chat/completions is used verbatim.
 */
export function openAiEndpoint(baseUrl?: string): string {
  if (!baseUrl) return `${DEFAULT_BASE_URL}/chat/completions`;
  const trimmed = baseUrl.replace(/\/+$/, "");
  return trimmed.endsWith("/chat/completions")
    ? trimmed
    : `${trimmed}/chat/completions`;
}

function toOpenAiTool(tool: NeutralTool) {
  return {
    type: "function",
    function: {
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      parameters: tool.inputSchema,
    },
  };
}

interface OpenAiToolCall {
  id?: string;
  function?: { name?: string; arguments?: string };
}

export class OpenAiProvider implements ModelProvider {
  readonly id = "openai";

  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly baseUrl?: string,
  ) {}

  async runToolLoop(req: ToolLoopRequest): Promise<ToolLoopResult> {
    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: req.system },
      { role: "user", content: req.user },
    ];
    let turnsUsed = 0;

    while (turnsUsed < req.maxTurns) {
      turnsUsed++;
      const response = await postJson(
        this.id,
        openAiEndpoint(this.baseUrl),
        { authorization: `Bearer ${this.apiKey}` },
        {
          model: this.model,
          messages,
          tools: req.tools.map(toOpenAiTool),
          tool_choice: "auto",
        },
      );
      const choices = response.choices;
      if (!Array.isArray(choices) || choices.length === 0) {
        throw new ProviderError("openai API response had no choices");
      }
      const message = (choices[0] as Record<string, unknown>)
        .message as Record<string, unknown> | undefined;
      if (!message) {
        throw new ProviderError("openai API response had no message");
      }
      const rawCalls = Array.isArray(message.tool_calls)
        ? (message.tool_calls as OpenAiToolCall[])
        : [];
      const calls = rawCalls
        .filter((c) => typeof c.function?.name === "string")
        .map((c) => {
          let args: Record<string, unknown> = {};
          if (typeof c.function?.arguments === "string") {
            try {
              const parsed: unknown = JSON.parse(c.function.arguments);
              if (typeof parsed === "object" && parsed !== null) {
                args = parsed as Record<string, unknown>;
              } else {
                // Audit item #24: valid JSON but not an object — keep it
                // visible instead of silently substituting {}.
                args = { $rawArguments: c.function.arguments };
              }
            } catch {
              // Audit item #24: unparseable arguments used to be
              // rewritten to {} and scored as a clean call. Preserve the
              // raw text in the transcript and let the server's response
              // to the malformed call be the recorded outcome.
              args = { $rawArguments: c.function.arguments };
            }
          }
          return { id: c.id, name: c.function!.name as string, arguments: args };
        });
      const text =
        typeof message.content === "string" && message.content.length > 0
          ? message.content
          : undefined;

      req.onEvent?.({
        kind: "model",
        turn: turnsUsed,
        ...(text ? { text } : {}),
        ...(calls.length > 0
          ? {
              calls: calls.map((c) => ({
                name: c.name,
                arguments: c.arguments,
              })),
            }
          : {}),
      });

      if (calls.length === 0) {
        return { turnsUsed, stopReason: "final", finalText: text };
      }

      messages.push(message);
      for (const call of calls) {
        const exec = await req.execute({
          name: call.name,
          arguments: call.arguments,
        });
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: exec.text,
        });
      }
    }

    return { turnsUsed, stopReason: "max-turns" };
  }
}
