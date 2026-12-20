import {
  ProviderError,
  postJson,
  type ModelProvider,
  type NeutralTool,
  type ToolLoopRequest,
  type ToolLoopResult,
} from "./provider";

/**
 * Local Ollama provider — no key, nothing leaves the machine.
 * Talks to the Ollama chat API at http://127.0.0.1:11434 (127.0.0.1, not
 * localhost: on some systems localhost resolves to IPv6 first and Ollama
 * is listening on IPv4 only). The model must support tool calling.
 */

const API_URL = "http://127.0.0.1:11434/api/chat";

function toOllamaTool(tool: NeutralTool) {
  return {
    type: "function",
    function: {
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      parameters: tool.inputSchema,
    },
  };
}

interface OllamaToolCall {
  function?: { name?: string; arguments?: unknown };
}

export class OllamaProvider implements ModelProvider {
  readonly id = "ollama";

  constructor(readonly model: string) {}

  async runToolLoop(req: ToolLoopRequest): Promise<ToolLoopResult> {
    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: req.system },
      { role: "user", content: req.user },
    ];
    let turnsUsed = 0;

    while (turnsUsed < req.maxTurns) {
      turnsUsed++;
      const response = await postJson(this.id, API_URL, {}, {
        model: this.model,
        stream: false,
        messages,
        tools: req.tools.map(toOllamaTool),
      });
      const message = response.message as Record<string, unknown> | undefined;
      if (!message) {
        throw new ProviderError(
          "ollama API response had no message (is the model pulled and tool-capable?)",
        );
      }
      const rawCalls = Array.isArray(message.tool_calls)
        ? (message.tool_calls as OllamaToolCall[])
        : [];
      const calls = rawCalls
        .filter((c) => typeof c.function?.name === "string")
        .map((c) => {
          let args: Record<string, unknown> = {};
          const raw = c.function?.arguments;
          if (typeof raw === "object" && raw !== null) {
            args = raw as Record<string, unknown>;
          } else if (typeof raw === "string") {
            try {
              const parsed: unknown = JSON.parse(raw);
              if (typeof parsed === "object" && parsed !== null) {
                args = parsed as Record<string, unknown>;
              } else {
                // Audit item #24: preserve, never silently rewrite to {}.
                args = { $rawArguments: raw };
              }
            } catch {
              args = { $rawArguments: raw };
            }
          } else if (raw !== undefined) {
            args = { $rawArguments: JSON.stringify(raw) };
          }
          return { name: c.function!.name as string, arguments: args };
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
        messages.push({ role: "tool", content: exec.text });
      }
    }

    return { turnsUsed, stopReason: "max-turns" };
  }
}
