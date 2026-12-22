"use strict";
/**
 * Redaction helpers (audit item #23). Reports and error messages are
 * written for CI logs: they must never carry credential material.
 * URLs can embed userinfo (`https://user:token@host/…`) and query
 * tokens (`?key=…`); provider error bodies can echo key fragments.
 * These helpers scrub both. Clean values pass through byte-identical —
 * redaction must not reformat the evidence it doesn't touch.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.redactUrl = redactUrl;
exports.redactSecrets = redactSecrets;
/** Blank out userinfo and query values in a URL, for display. */
function redactUrl(raw) {
    let u;
    try {
        u = new URL(raw);
    }
    catch {
        return raw;
    }
    if (!u.username && !u.password && !u.search)
        return raw;
    if (u.username)
        u.username = "redacted";
    if (u.password)
        u.password = "redacted";
    if (u.search) {
        for (const key of [...u.searchParams.keys()]) {
            u.searchParams.set(key, "redacted");
        }
    }
    return u.toString();
}
/**
 * Scrub secret material out of free text (e.g. an upstream API error
 * body): exact occurrences of any known secret, plus the recognizable
 * shapes of API keys and bearer tokens.
 */
function redactSecrets(text, secrets = []) {
    let out = text;
    for (const secret of secrets) {
        if (secret && secret.length >= 4) {
            out = out.split(secret).join("[redacted]");
        }
    }
    return out
        .replace(/\bsk-[A-Za-z0-9_-]{4,}/g, "sk-[redacted]")
        .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
        // The shapes the first two patterns miss (0.1.5 audit F1): GitHub
        // tokens, AWS access keys, Slack tokens, and JWTs are the
        // credentials MCP configs most often carry in `env` blocks, and a
        // server echoing its environment must not land them in a report.
        .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]")
        .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[redacted]")
        .replace(/\bAKIA[A-Z0-9]{16}\b/g, "[redacted]")
        .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, "[redacted]")
        .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted]");
}
