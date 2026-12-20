"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.OpenAiProvider = void 0;
exports.openAiEndpoint = openAiEndpoint;
const provider_1 = require("./provider");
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
function openAiEndpoint(baseUrl) {
    if (!baseUrl)
        return `${DEFAULT_BASE_URL}/chat/completions`;
    const trimmed = baseUrl.replace(/\/+$/, "");
    return trimmed.endsWith("/chat/completions")
        ? trimmed
        : `${trimmed}/chat/completions`;
}
function toOpenAiTool(tool) {
    return {
        type: "function",
        function: {
            name: tool.name,
            ...(tool.description ? { description: tool.description } : {}),
            parameters: tool.inputSchema,
        },
    };
}
class OpenAiProvider {
    model;
    apiKey;
    baseUrl;
    id = "openai";
    constructor(model, apiKey, baseUrl) {
        this.model = model;
        this.apiKey = apiKey;
        this.baseUrl = baseUrl;
    }
    async runToolLoop(req) {
        const messages = [
            { role: "system", content: req.system },
            { role: "user", content: req.user },
        ];
        let turnsUsed = 0;
        while (turnsUsed < req.maxTurns) {
            turnsUsed++;
            const response = await (0, provider_1.postJson)(this.id, openAiEndpoint(this.baseUrl), { authorization: `Bearer ${this.apiKey}` }, {
                model: this.model,
                messages,
                tools: req.tools.map(toOpenAiTool),
                tool_choice: "auto",
            });
            const choices = response.choices;
            if (!Array.isArray(choices) || choices.length === 0) {
                throw new provider_1.ProviderError("openai API response had no choices");
            }
            const message = choices[0]
                .message;
            if (!message) {
                throw new provider_1.ProviderError("openai API response had no message");
            }
            const rawCalls = Array.isArray(message.tool_calls)
                ? message.tool_calls
                : [];
            const calls = rawCalls
                .filter((c) => typeof c.function?.name === "string")
                .map((c) => {
                let args = {};
                if (typeof c.function?.arguments === "string") {
                    try {
                        const parsed = JSON.parse(c.function.arguments);
                        if (typeof parsed === "object" && parsed !== null) {
                            args = parsed;
                        }
                        else {
                            // Audit item #24: valid JSON but not an object — keep it
                            // visible instead of silently substituting {}.
                            args = { $rawArguments: c.function.arguments };
                        }
                    }
                    catch {
                        // Audit item #24: unparseable arguments used to be
                        // rewritten to {} and scored as a clean call. Preserve the
                        // raw text in the transcript and let the server's response
                        // to the malformed call be the recorded outcome.
                        args = { $rawArguments: c.function.arguments };
                    }
                }
                return { id: c.id, name: c.function.name, arguments: args };
            });
            const text = typeof message.content === "string" && message.content.length > 0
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
exports.OpenAiProvider = OpenAiProvider;
