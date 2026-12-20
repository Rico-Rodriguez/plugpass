import {
  ProviderError,
  postJson,
  type ModelProvider,
  type NeutralTool,
  type ToolLoopRequest,
  type ToolLoopResult,
} from "./provider";

/**
 * Anthropic Messages API provider. The API key comes from the
 * ANTHROPIC_API_KEY environment variable only — the factory checks for it
 * before this is constructed; nothing is read from disk or prompted for.
 */

const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";
const MAX_TOKENS = 1024;

interface AnthropicTool {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

type ContentBlock = Record<string, unknown>;

function toAnthropicTool(tool: NeutralTool): AnthropicTool {
  return {
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    input_schema: tool.inputSchema,
  };
}

export class AnthropicProvider implements ModelProvider {
  readonly id = "anthropic";

  constructor(
    readonly model: string,
    private readonly apiKey: string,
  ) {}

  async runToolLoop(req: ToolLoopRequest): Promise<ToolLoopResult> {
    const messages: Array<{ role: string; content: unknown }> = [
      { role: "user", content: req.user },
    ];
    let turnsUsed = 0;

    while (turnsUsed < req.maxTurns) {
      turnsUsed++;
      const response = await postJson(
        this.id,
        API_URL,
        { "x-api-key": this.apiKey, "anthropic-version": API_VERSION },
        {
          model: this.model,
          max_tokens: MAX_TOKENS,
          system: req.system,
          messages,
          tools: req.tools.map(toAnthropicTool),
        },
      );
      const content = response.content;
      if (!Array.isArray(content)) {
        throw new ProviderError(
          "anthropic API response had no content array",
        );
      }
      const blocks = content as ContentBlock[];
      const toolUses = blocks.filter(
        (b) => b.type === "tool_use" && typeof b.name === "string",
      );
      const textParts = blocks
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text as string);
      const text = textParts.length > 0 ? textParts.join("\n") : undefined;

      req.onEvent?.({
        kind: "model",
        turn: turnsUsed,
        ...(text ? { text } : {}),
        ...(toolUses.length > 0
          ? {
              calls: toolUses.map((b) => ({
                name: b.name as string,
                arguments:
                  typeof b.input === "object" && b.input !== null
                    ? (b.input as Record<string, unknown>)
                    : // Audit item #24: a non-object input is preserved
                      // raw, not silently rewritten to {}.
                      { $rawArguments: JSON.stringify(b.input ?? null) },
              })),
            }
          : {}),
      });

      if (toolUses.length === 0) {
        return { turnsUsed, stopReason: "final", finalText: text };
      }

      messages.push({ role: "assistant", content: blocks });
      const results: ContentBlock[] = [];
      for (const use of toolUses) {
        const args =
          typeof use.input === "object" && use.input !== null
            ? (use.input as Record<string, unknown>)
            : { $rawArguments: JSON.stringify(use.input ?? null) };
        const exec = await req.execute({
          name: use.name as string,
          arguments: args,
        });
        results.push({
          type: "tool_result",
          tool_use_id: use.id,
          content: exec.text,
          ...(exec.isError ? { is_error: true } : {}),
        });
      }
      messages.push({ role: "user", content: results });
    }

    return { turnsUsed, stopReason: "max-turns" };
  }
}
