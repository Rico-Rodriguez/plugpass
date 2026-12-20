"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MODEL_REQUEST_TIMEOUT_MS = exports.ProviderError = void 0;
exports.postJson = postJson;
const redact_1 = require("../redact");
/** A provider-level failure (unreachable API, rejected key, bad response). */
class ProviderError extends Error {
}
exports.ProviderError = ProviderError;
/** Per-request timeout for model API calls. Models are slower than servers. */
exports.MODEL_REQUEST_TIMEOUT_MS = 60_000;
/**
 * POST JSON with a hard timeout and return the parsed body. Throws
 * ProviderError with the status and a body excerpt on any failure — the
 * caller never sees a raw fetch error.
 */
async function postJson(providerId, url, headers, body) {
    let res;
    try {
        res = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(exports.MODEL_REQUEST_TIMEOUT_MS),
        });
    }
    catch (err) {
        throw new ProviderError(`${providerId} request to ${url} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // The body read gets its own guard (audit item #29): a stream that
    // dies mid-body must surface as a ProviderError, not a raw rejection
    // that escapes the eval as an unknown crash.
    let text;
    try {
        text = await res.text();
    }
    catch (err) {
        throw new ProviderError(`${providerId} response body could not be read: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) {
        // Audit item #26: provider error bodies sometimes ECHO the caller's
        // API key back. Anything sent as a credential header value is
        // redacted from the excerpt before it can reach a report.
        const credentialValues = Object.values(headers)
            .flatMap((v) => [v, ...v.split(/\s+/)])
            .filter((s) => s.length >= 8);
        const collapsed = text.replace(/\s+/g, " ");
        const excerpt = (0, redact_1.redactSecrets)(collapsed.length > 300 ? collapsed.slice(0, 300) + "…" : collapsed, credentialValues);
        throw new ProviderError(`${providerId} API answered HTTP ${res.status}: ${excerpt}`);
    }
    try {
        const parsed = JSON.parse(text);
        if (typeof parsed !== "object" || parsed === null) {
            throw new Error("response was not a JSON object");
        }
        return parsed;
    }
    catch {
        throw new ProviderError(`${providerId} API returned a non-JSON response: ${text.slice(0, 200)}`);
    }
}
