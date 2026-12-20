"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.KEY_ENV_VARS = exports.DEFAULT_MODELS = exports.PROVIDER_IDS = exports.ProviderError = void 0;
exports.isProviderId = isProviderId;
exports.createProvider = createProvider;
const types_1 = require("../types");
const anthropic_1 = require("./anthropic");
const ollama_1 = require("./ollama");
const openai_1 = require("./openai");
var provider_1 = require("./provider");
Object.defineProperty(exports, "ProviderError", { enumerable: true, get: function () { return provider_1.ProviderError; } });
exports.PROVIDER_IDS = ["anthropic", "openai", "ollama"];
/**
 * Default model per provider when --model is not passed: capable at tool
 * calling without being the flagship bill. The eval needs a model that
 * follows tool schemas, not a genius.
 */
exports.DEFAULT_MODELS = {
    anthropic: "claude-sonnet-4-5",
    openai: "gpt-4o-mini",
    ollama: "llama3.1",
};
/** Which environment variable each provider reads its key from. */
exports.KEY_ENV_VARS = {
    anthropic: "ANTHROPIC_API_KEY",
    openai: "OPENAI_API_KEY",
};
function isProviderId(value) {
    return exports.PROVIDER_IDS.includes(value);
}
/**
 * Build a provider. API keys are read from the environment only — never
 * from files, never prompted for. A missing key is a ToolError (exit 2)
 * that names the variable, raised before any server is spawned.
 */
function createProvider(id, model, opts) {
    if (opts?.baseUrl !== undefined && id !== "openai") {
        throw new types_1.ToolError(`--eval-base-url only applies to the openai provider — it points the OpenAI-compatible adapter at another endpoint; the ${id} provider has its own fixed API`);
    }
    const chosen = model ?? exports.DEFAULT_MODELS[id];
    switch (id) {
        case "anthropic": {
            const key = process.env.ANTHROPIC_API_KEY;
            if (!key) {
                throw new types_1.ToolError("ANTHROPIC_API_KEY is not set — the anthropic provider reads its API key from that environment variable only");
            }
            return new anthropic_1.AnthropicProvider(chosen, key);
        }
        case "openai": {
            const key = process.env.OPENAI_API_KEY;
            if (!key) {
                throw new types_1.ToolError("OPENAI_API_KEY is not set — the openai provider reads its API key from that environment variable only" +
                    (opts?.baseUrl
                        ? " (with --eval-base-url, any placeholder value works for endpoints that do not check keys)"
                        : ""));
            }
            return new openai_1.OpenAiProvider(chosen, key, opts?.baseUrl);
        }
        case "ollama":
            return new ollama_1.OllamaProvider(chosen);
    }
}
