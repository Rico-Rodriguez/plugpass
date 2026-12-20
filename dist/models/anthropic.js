"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AnthropicProvider = void 0;
const provider_1 = require("./provider");
/**
 * Anthropic Messages API provider. The API key comes from the
 * ANTHROPIC_API_KEY environment variable only — the factory checks for it
 * before this is constructed; nothing is read from disk or prompted for.
 */
const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";
const MAX_TOKENS = 1024;
function toAnthropicTool(tool) {
    return {
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        input_schema: tool.inputSchema,
    };
}
class AnthropicProvider {
    model;
    apiKey;
    id = "anthropic";
    constructor(model, apiKey) {
        this.model = model;
        this.apiKey = apiKey;
    }
    async runToolLoop(req) {
        const messages = [
            { role: "user", content: req.user },
        ];
        let turnsUsed = 0;
        while (turnsUsed < req.maxTurns) {
            turnsUsed++;
            const response = await (0, provider_1.postJson)(this.id, API_URL, { "x-api-key": this.apiKey, "anthropic-version": API_VERSION }, {
                model: this.model,
                max_tokens: MAX_TOKENS,
                system: req.system,
                messages,
                tools: req.tools.map(toAnthropicTool),
            });
            const content = response.content;
            if (!Array.isArray(content)) {
                throw new provider_1.ProviderError("anthropic API response had no content array");
            }
            const blocks = content;
            const toolUses = blocks.filter((b) => b.type === "tool_use" && typeof b.name === "string");
            const textParts = blocks
                .filter((b) => b.type === "text" && typeof b.text === "string")
                .map((b) => b.text);
            const text = textParts.length > 0 ? textParts.join("\n") : undefined;
            req.onEvent?.({
                kind: "model",
                turn: turnsUsed,
                ...(text ? { text } : {}),
                ...(toolUses.length > 0
                    ? {
                        calls: toolUses.map((b) => ({
                            name: b.name,
                            arguments: typeof b.input === "object" && b.input !== null
                                ? b.input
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
            const results = [];
            for (const use of toolUses) {
                const args = typeof use.input === "object" && use.input !== null
                    ? use.input
                    : { $rawArguments: JSON.stringify(use.input ?? null) };
                const exec = await req.execute({
                    name: use.name,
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
exports.AnthropicProvider = AnthropicProvider;
