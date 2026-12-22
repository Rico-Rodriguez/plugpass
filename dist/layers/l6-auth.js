"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.probeUrlTarget = probeUrlTarget;
exports.evaluateL0Url = evaluateL0Url;
exports.evaluateL6 = evaluateL6;
const adapter_1 = require("../adapter");
const redact_1 = require("../redact");
const types_1 = require("../types");
function isRecord(v) {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}
function describeFetchError(err) {
    if (err instanceof Error) {
        if (err.name === "AbortError")
            return "request timed out";
        const cause = err.cause;
        if (cause instanceof Error && cause.message) {
            return `${err.message} (${cause.message})`;
        }
        return err.message;
    }
    return String(err);
}
// ------------------------------------------------------------ fetching ---
const MAX_REDIRECTS = 5;
/** Metadata documents are small; a bigger body is not metadata. */
const MAX_METADATA_BYTES = 1 << 20; // 1 MiB
/** An initialize result is small; the probe reads at most this much. */
const MAX_PROBE_BODY_BYTES = 64 * 1024;
function decodeChunks(chunks) {
    let total = 0;
    for (const c of chunks)
        total += c.byteLength;
    const all = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
        all.set(c, off);
        off += c.byteLength;
    }
    return new TextDecoder().decode(all);
}
async function readBodyBounded(res, controller, opts) {
    if (!res.body)
        return { bodyText: "", bodyComplete: true };
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    let softExpired = false;
    const softTimer = setTimeout(() => {
        softExpired = true;
        reader.cancel().catch(() => { });
    }, opts.bodySoftMs);
    softTimer.unref();
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (softExpired) {
                // We stopped listening on purpose; what arrived is partial.
                return { bodyText: decodeChunks(chunks), bodyComplete: false };
            }
            if (done)
                return { bodyText: decodeChunks(chunks), bodyComplete: true };
            if (value) {
                total += value.byteLength;
                if (total > opts.maxBodyBytes) {
                    await reader.cancel().catch(() => { });
                    return {
                        bodyText: "",
                        bodyComplete: false,
                        bodyError: `response body exceeded the ${opts.maxBodyBytes}-byte limit`,
                    };
                }
                chunks.push(value);
            }
        }
    }
    catch (err) {
        if (controller.signal.aborted) {
            return { bodyText: "", bodyComplete: false, bodyError: "request timed out" };
        }
        return {
            bodyText: "",
            bodyComplete: false,
            bodyError: describeFetchError(err),
        };
    }
    finally {
        clearTimeout(softTimer);
    }
}
/**
 * Fetch with the discipline L6 requires:
 * - ONE deadline for the whole operation — every redirect hop and the
 *   body read share the same budget (the audit's slow-body repro —
 *   110 ms body under a 30 ms budget — times out; and since Run 2
 *   synthesis #8 a redirect chain no longer gets a fresh budget per
 *   hop, which used to stretch one check to ~6 × the budget);
 * - redirects followed MANUALLY, each hop validated: http/https only,
 *   no https→http downgrade, at most MAX_REDIRECTS hops, and the final
 *   URL reported back so the report shows where the chain really went;
 * - the body read under a byte cap.
 * Throws on transport failure (DNS, refused, timeout, bad redirect);
 * HTTP error statuses are returned, not thrown.
 */
async function fetchBounded(startUrl, init, opts) {
    let current;
    try {
        current = new URL(startUrl);
    }
    catch {
        throw new Error(`invalid URL: ${startUrl}`);
    }
    if (current.protocol !== "http:" && current.protocol !== "https:") {
        throw new Error(`refusing to fetch a non-HTTP(S) URL: ${(0, redact_1.redactUrl)(startUrl)}`);
    }
    const deadline = Date.now() + opts.timeoutMs;
    const redirects = [];
    for (let hop = 0;; hop++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            const err = new Error(`request timed out — the ${opts.timeoutMs}ms budget for the whole redirect chain was exhausted`);
            err.name = "AbortError";
            throw err;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), remaining);
        timer.unref();
        let res;
        try {
            res = await fetch(current.toString(), {
                ...init,
                redirect: "manual",
                signal: controller.signal,
            });
        }
        catch (err) {
            clearTimeout(timer);
            throw err;
        }
        const location = res.headers.get("location");
        if (res.status >= 300 && res.status < 400 && location) {
            try {
                await res.body?.cancel();
            }
            catch {
                /* the redirect target is the evidence */
            }
            clearTimeout(timer);
            let next;
            try {
                next = new URL(location, current);
            }
            catch {
                throw new Error(`redirect to an invalid Location header: ${JSON.stringify(location)}`);
            }
            if (next.protocol !== "http:" && next.protocol !== "https:") {
                throw new Error(`refusing a redirect to a non-HTTP(S) URL: ${(0, redact_1.redactUrl)(next.toString())}`);
            }
            if (current.protocol === "https:" && next.protocol === "http:") {
                throw new Error(`refusing a redirect that downgrades https to http: ${(0, redact_1.redactUrl)(current.toString())} -> ${(0, redact_1.redactUrl)(next.toString())}`);
            }
            if (hop >= MAX_REDIRECTS) {
                throw new Error(`too many redirects (more than ${MAX_REDIRECTS})`);
            }
            redirects.push(`${current.toString()} → ${next.toString()}`);
            current = next;
            continue;
        }
        try {
            const body = await readBodyBounded(res, controller, opts);
            return {
                status: res.status,
                headers: res.headers,
                finalUrl: current.toString(),
                redirects,
                ...body,
            };
        }
        finally {
            clearTimeout(timer);
        }
    }
}
// -------------------------------------------------------------- probing ---
function looksLikeInitializeResult(value) {
    if (!isRecord(value) || value.jsonrpc !== "2.0" || !isRecord(value.result)) {
        return false;
    }
    const r = value.result;
    return (typeof r.protocolVersion === "string" &&
        isRecord(r.capabilities) &&
        isRecord(r.serverInfo));
}
/** Did this response body carry a real MCP initialize result (JSON or SSE)? */
function detectInitializeResult(bodyText) {
    if (!bodyText)
        return false;
    try {
        if (looksLikeInitializeResult(JSON.parse(bodyText)))
            return true;
    }
    catch {
        /* not plain JSON — try the SSE framing below */
    }
    for (const line of bodyText.split("\n")) {
        const t = line.trim();
        if (!t.startsWith("data:"))
            continue;
        try {
            if (looksLikeInitializeResult(JSON.parse(t.slice(5).trim())))
                return true;
        }
        catch {
            /* not a JSON data line */
        }
    }
    return false;
}
/**
 * First contact: POST an initialize request, the way a host would open a
 * session, and READ the (bounded) answer — the status alone proves
 * nothing; "no auth required" may only be certified behind a real MCP
 * initialize result (audit item #3).
 */
async function probeUrlTarget(url, timeoutMs) {
    const startedAt = Date.now();
    try {
        const r = await fetchBounded(url, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                    protocolVersion: adapter_1.OFFERED_PROTOCOL_VERSION,
                    capabilities: {},
                    clientInfo: { name: "plugpass", version: types_1.PLUGPASS_VERSION },
                },
            }),
        }, {
            timeoutMs,
            maxBodyBytes: MAX_PROBE_BODY_BYTES,
            // An event-stream endpoint may hold its response open; the probe
            // only needs the first moments of body to spot an initialize
            // result, and never waits longer than this for the rest.
            bodySoftMs: Math.min(timeoutMs, 3000),
        });
        return {
            reachable: true,
            status: r.status,
            wwwAuthenticate: r.headers.get("www-authenticate") ?? undefined,
            elapsedMs: Date.now() - startedAt,
            mcpInitialize: detectInitializeResult(r.bodyText),
            finalUrl: r.finalUrl,
            redirects: r.redirects,
        };
    }
    catch (err) {
        return {
            reachable: false,
            elapsedMs: Date.now() - startedAt,
            // Transport errors can embed the raw target URL (Node's fetch
            // refuses credential-bearing URLs and says so, URL included) —
            // the error text lands in L0/L6 details, so scrub the URL out of
            // it the same way the heading is scrubbed (synthesis finding 2).
            error: describeFetchError(err).split(url).join((0, redact_1.redactUrl)(url)),
        };
    }
}
function redirectNote(probe) {
    if (!probe.redirects || probe.redirects.length === 0 || !probe.finalUrl) {
        return "";
    }
    return ` (after ${probe.redirects.length} redirect(s); final URL ${(0, redact_1.redactUrl)(probe.finalUrl)})`;
}
/** L0 for a URL target: did the endpoint respond, and is it an MCP server? */
function evaluateL0Url(url, probe) {
    const base = { layer: "L0", label: "launch" };
    const display = (0, redact_1.redactUrl)(url);
    if (!probe.reachable) {
        return {
            ...base,
            ok: false,
            detail: `endpoint unreachable — ${probe.error ?? "no response"} (tried ${display})`,
        };
    }
    if (probe.status === 401) {
        const challenge = probe.wwwAuthenticate
            ? "with a WWW-Authenticate challenge"
            : "(auth challenge, no WWW-Authenticate header)";
        return {
            ...base,
            ok: true,
            detail: `endpoint responded — HTTP 401 in ${probe.elapsedMs}ms, ${challenge}${redirectNote(probe)} — ` +
                "the endpoint is up and demands auth; L6 walks its discovery chain",
        };
    }
    if (probeProvedMcp(probe)) {
        return {
            ...base,
            ok: true,
            detail: `endpoint responded — HTTP ${probe.status} in ${probe.elapsedMs}ms with a valid MCP initialize result${redirectNote(probe)}`,
        };
    }
    if (probe.mcpInitialize) {
        // 0.1.5 audit H14: initialize-shaped body, error status.
        return {
            ...base,
            ok: false,
            detail: `endpoint answered HTTP ${probe.status} in ${probe.elapsedMs}ms with a body shaped like an MCP initialize result — ` +
                `an error status is not proof of an MCP server (an outage page or a proxy error can carry any body), ` +
                `so plugpass does not certify it${redirectNote(probe)}`,
        };
    }
    return {
        ...base,
        ok: false,
        detail: `endpoint answered HTTP ${probe.status} in ${probe.elapsedMs}ms, but the response was not an MCP initialize result ` +
            `and carried no auth challenge — nothing proves this URL is an MCP server (a typo'd path, an outage page, or a plain ` +
            `web page all look exactly like this)${redirectNote(probe)}`,
    };
}
async function fetchJson(url, timeoutMs) {
    let r;
    try {
        r = await fetchBounded(url, { headers: { accept: "application/json" } }, {
            timeoutMs,
            maxBodyBytes: MAX_METADATA_BYTES,
            bodySoftMs: timeoutMs,
        });
    }
    catch (err) {
        return { status: 0, error: describeFetchError(err) };
    }
    const meta = { finalUrl: r.finalUrl, redirects: r.redirects };
    if (r.status !== 200)
        return { status: r.status, ...meta };
    if (r.bodyError)
        return { status: 200, error: r.bodyError, ...meta };
    if (!r.bodyComplete) {
        return {
            status: 200,
            error: `response body did not finish within the ${timeoutMs}ms budget`,
            ...meta,
        };
    }
    try {
        const parsed = JSON.parse(r.bodyText);
        if (isRecord(parsed))
            return { status: 200, json: parsed, ...meta };
        return { status: 200, error: "response was JSON but not an object", ...meta };
    }
    catch {
        return { status: 200, error: "response was not valid JSON", ...meta };
    }
}
/** How one tried URL is described in step evidence, redirects included. */
function triedDescription(candidate, got) {
    const outcome = got.error
        ? got.error
        : `HTTP ${got.status}`;
    const redirected = got.finalUrl && got.finalUrl !== candidate
        ? ` (redirected to ${(0, redact_1.redactUrl)(got.finalUrl)})`
        : "";
    return `${(0, redact_1.redactUrl)(candidate)} → ${outcome}${redirected}`;
}
/** `/.well-known/<kind>` inserted before any path (RFC 8414 §3.1). */
function wellKnownUrl(base, kind) {
    try {
        const u = new URL(base);
        const path = u.pathname.replace(/\/$/, "");
        return `${u.origin}/.well-known/${kind}${path}`;
    }
    catch {
        return null;
    }
}
/** `/.well-known/openid-configuration` APPENDED to the issuer path (OIDC Discovery §4.1). */
function oidcAppendedUrl(base) {
    try {
        const u = new URL(base);
        const path = u.pathname.replace(/\/$/, "");
        return `${u.origin}${path}/.well-known/openid-configuration`;
    }
    catch {
        return null;
    }
}
/**
 * Candidate AS-metadata URLs, in host order: RFC 8414 insertion for
 * oauth-authorization-server, then OIDC discovery — which APPENDS the
 * well-known suffix to the issuer path (the Keycloak/Okta tenant shape;
 * insertion-only lookup was audit item #22) — then OIDC insertion.
 */
function asMetadataCandidates(authorizationServer) {
    const out = [];
    const push = (u) => {
        if (u && !out.includes(u))
            out.push(u);
    };
    push(wellKnownUrl(authorizationServer, "oauth-authorization-server"));
    push(oidcAppendedUrl(authorizationServer));
    push(wellKnownUrl(authorizationServer, "openid-configuration"));
    return out;
}
/** Candidate resource-metadata URLs for a target, root first, then path-suffixed. */
function resourceMetadataCandidates(target) {
    try {
        const u = new URL(target);
        const root = `${u.origin}/.well-known/oauth-protected-resource`;
        const path = u.pathname.replace(/\/$/, "");
        const suffixed = path ? `${root}${path}` : root;
        return suffixed === root ? [root] : [root, suffixed];
    }
    catch {
        return [];
    }
}
/** The resource_metadata pointer inside a WWW-Authenticate header, if any. */
function resourceMetadataPointer(header) {
    if (!header)
        return undefined;
    const quoted = /resource_metadata\s*=\s*"([^"]+)"/.exec(header);
    if (quoted)
        return quoted[1];
    const bare = /resource_metadata\s*=\s*([^\s,]+)/.exec(header);
    return bare ? bare[1] : undefined;
}
/** Parseable http(s) URL, or null. Discovered URLs are untrusted input. */
function parseHttpUrl(value) {
    try {
        const u = new URL(value);
        return u.protocol === "http:" || u.protocol === "https:" ? u : null;
    }
    catch {
        return null;
    }
}
function isLoopbackHost(hostname) {
    const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return h === "localhost" || h === "::1" || h === "127.0.0.1" || h.endsWith(".localhost");
}
/**
 * A URL an auth chain may rely on (0.1.5 audit H17): https, or http
 * only on a loopback host. Plain-http issuers and endpoints used to
 * pass — an authorization chain that sends users and tokens over
 * cleartext http to a remote host is not a chain a host should
 * trust. Loopback http stays usable: local development servers are
 * a normal L6 target, and loopback traffic never leaves the machine.
 */
function isSecureAuthUrl(value) {
    const u = parseHttpUrl(value);
    if (!u)
        return false;
    return u.protocol === "https:" || isLoopbackHost(u.hostname);
}
/**
 * Did the probe PROVE the endpoint speaks MCP (0.1.5 audit H14)?
 * An initialize-shaped body behind an error status (a 503 outage
 * page echoing a canned payload, a proxy error with a JSON body) is
 * not proof — only a 2xx answer carrying a valid initialize result
 * is.
 */
function probeProvedMcp(probe) {
    return (probe.mcpInitialize === true &&
        probe.status !== undefined &&
        probe.status >= 200 &&
        probe.status < 300);
}
const STEP1 = "protected-resource metadata";
const STEP2 = "authorization-server metadata";
const STEP3 = "issuer consistency";
function layerFromSteps(url, steps, data) {
    const base = { layer: "L6", label: "auth" };
    const display = (0, redact_1.redactUrl)(url);
    const lines = steps.map((s) => `    - step ${s.step} ${s.name}: ${s.detail}`);
    const failedAt = steps.find((s) => !s.ok);
    if (data.outcome === "no-auth") {
        return {
            ...base,
            ok: true,
            detail: `no auth required — the endpoint answered the initialize probe as an MCP server without an auth challenge and publishes no resource metadata; the discovery chain does not apply to ${display}:\n` +
                lines.join("\n"),
            auth: data,
        };
    }
    if (failedAt) {
        return {
            ...base,
            ok: false,
            detail: `auth chain broken at step ${failedAt.step} (${failedAt.name}) for ${display}:\n` +
                lines.join("\n"),
            auth: data,
        };
    }
    return {
        ...base,
        ok: true,
        detail: `auth chain walked for ${display} — all ${steps.length} step(s) OK:\n` +
            lines.join("\n"),
        auth: data,
    };
}
/**
 * Walk the OAuth discovery chain for a reachable URL target.
 * The caller guarantees the probe found the endpoint reachable.
 */
async function evaluateL6(url, probe, timeoutMs) {
    const steps = [];
    // ---- Step 1: protected-resource metadata (RFC 9728) ------------------
    // The real-world entry is the pointer in the 401 challenge; without
    // one, try the well-known locations (root, then path-suffixed).
    const pointer = resourceMetadataPointer(probe.wwwAuthenticate);
    if (pointer !== undefined && !parseHttpUrl(pointer)) {
        steps.push({
            step: 1,
            name: STEP1,
            ok: false,
            detail: `the 401 challenge points at resource_metadata ${JSON.stringify(pointer)}, which is not a usable http(s) URL — ` +
                "a host cannot follow the pointer, so the chain ends here",
        });
        return layerFromSteps(url, steps, { outcome: "chain-failed", steps });
    }
    const candidates = pointer ? [pointer] : resourceMetadataCandidates(url);
    let metadata;
    let metadataUrl;
    let metadataRedirect = "";
    const tried = [];
    // Run 2 synthesis #9: a candidate that returns JSON failing the
    // identity checks below (wrong resource, unusable
    // authorization_servers) no longer ends the walk — a multi-tenant
    // host can serve an unrelated document at the root well-known path
    // and the right one at the path-suffixed path. The first candidate
    // that PASSES the checks wins; if none does, the first rejection is
    // the reported failure (the same detail the walk used to produce
    // for that document).
    let firstRejection;
    for (const candidate of candidates) {
        const got = await fetchJson(candidate, timeoutMs);
        tried.push(triedDescription(candidate, got));
        if (!got.json)
            continue;
        const doc = got.json;
        // The metadata must name the resource it was fetched for
        // (RFC 9728 §3.3): metadata issued for a different resource is a
        // token-confusion vector, and hosts must refuse it (audit #10).
        // 0.1.5 audit H17: a MISSING resource identifier used to pass
        // with a note — RFC 9728 makes `resource` REQUIRED, so absent is
        // a rejection too. 0.1.5 audit F8: the comparison accepts the
        // probe's final URL as well as the typed target — when the
        // endpoint redirects to its canonical URL, the metadata naming
        // THAT URL is naming the right resource.
        const resourceOk = typeof doc.resource === "string" &&
            (doc.resource === url ||
                (probe.finalUrl !== undefined && doc.resource === probe.finalUrl));
        if (!resourceOk) {
            firstRejection ??= {
                url: candidate,
                detail: "resource" in doc
                    ? `metadata at ${(0, redact_1.redactUrl)(candidate)} names resource ${JSON.stringify(doc.resource)}, but the target is ${(0, redact_1.redactUrl)(url)} — ` +
                        "metadata issued for a different resource must be refused (RFC 9728 §3.3), so the chain ends here"
                    : `metadata at ${(0, redact_1.redactUrl)(candidate)} declares no "resource" identifier — RFC 9728 requires the metadata to name the resource it was issued for, so the chain ends here`,
            };
            continue;
        }
        const docServers = doc.authorization_servers;
        const docBadEntry = Array.isArray(docServers)
            ? docServers.findIndex((s) => typeof s !== "string" ||
                s.trim().length === 0 ||
                !isSecureAuthUrl(s))
            : -1;
        if (!Array.isArray(docServers) || docServers.length === 0 || docBadEntry >= 0) {
            const why = Array.isArray(docServers) && docServers.length > 0 && docBadEntry >= 0
                ? `entry ${docBadEntry + 1} (${JSON.stringify(docServers[docBadEntry])}) is not a usable auth URL (https, or http on loopback only)`
                : "it has no usable \"authorization_servers\" list";
            firstRejection ??= {
                url: candidate,
                detail: `metadata at ${(0, redact_1.redactUrl)(candidate)} cannot continue the chain — ${why}; a host has nowhere to go next`,
            };
            continue;
        }
        metadata = doc;
        metadataUrl = candidate;
        if (got.finalUrl && got.finalUrl !== candidate) {
            metadataRedirect = ` (redirected to ${(0, redact_1.redactUrl)(got.finalUrl)})`;
        }
        break;
    }
    if ((!metadata || !metadataUrl) && firstRejection) {
        steps.push({
            step: 1,
            name: STEP1,
            ok: false,
            detail: firstRejection.detail +
                (candidates.length > 1
                    ? ` (the other candidate document(s) failed the same identity checks or could not be fetched — tried: ${tried.join("; ")})`
                    : ""),
            url: firstRejection.url,
        });
        return layerFromSteps(url, steps, { outcome: "chain-failed", steps });
    }
    if (!metadata || !metadataUrl) {
        if (probe.status === 401) {
            steps.push({
                step: 1,
                name: STEP1,
                ok: false,
                detail: `endpoint demands auth (HTTP 401) but no protected-resource metadata could be fetched — tried: ${tried.join("; ")}. ` +
                    "Without it, a host cannot discover where to send the user to log in.",
            });
            return layerFromSteps(url, steps, { outcome: "chain-failed", steps });
        }
        if (probeProvedMcp(probe)) {
            steps.push({
                step: 1,
                name: STEP1,
                ok: true,
                detail: `not published (tried: ${tried.join("; ")}) and the endpoint answered the initialize probe with a valid MCP result and no auth challenge`,
                url: candidates[0],
            });
            return layerFromSteps(url, steps, { outcome: "no-auth", steps });
        }
        // Audit item #3: an endpoint that never proved it speaks MCP (404
        // typo, 503 outage, HTML page) must not be certified "no auth".
        steps.push({
            step: 1,
            name: STEP1,
            ok: false,
            detail: `no protected-resource metadata (tried: ${tried.join("; ")}), and the endpoint answered the initialize probe with HTTP ${probe.status} ` +
                "without a valid MCP initialize result or an auth challenge — plugpass cannot certify \"no auth required\" for an endpoint " +
                "that has not proven it speaks MCP",
        });
        return layerFromSteps(url, steps, { outcome: "chain-failed", steps });
    }
    // The accepted metadata already passed both identity checks in the
    // candidate loop above (resource match, and a usable
    // authorization_servers list) — what remains is reading the values.
    const servers = metadata.authorization_servers;
    const authorizationServer = servers[0];
    const multiServerNote = servers.length > 1
        ? ` (note: ${servers.length} authorization servers were listed; only the first was walked)`
        : "";
    steps.push({
        step: 1,
        name: STEP1,
        ok: true,
        detail: `found at ${(0, redact_1.redactUrl)(metadataUrl)}${metadataRedirect} — authorization server: ${(0, redact_1.redactUrl)(authorizationServer)}${multiServerNote}`,
        url: metadataUrl,
    });
    // ---- Step 2: authorization-server metadata (RFC 8414 / OIDC) ---------
    const asCandidates = asMetadataCandidates(authorizationServer);
    let asMetadata;
    let asMetadataUrl;
    let asRedirect = "";
    const asTried = [];
    for (const candidate of asCandidates) {
        const got = await fetchJson(candidate, timeoutMs);
        asTried.push(triedDescription(candidate, got));
        if (got.json) {
            asMetadata = got.json;
            asMetadataUrl = candidate;
            if (got.finalUrl && got.finalUrl !== candidate) {
                asRedirect = ` (redirected to ${(0, redact_1.redactUrl)(got.finalUrl)})`;
            }
            break;
        }
    }
    if (!asMetadata || !asMetadataUrl) {
        steps.push({
            step: 2,
            name: STEP2,
            ok: false,
            detail: `no authorization-server metadata at the server step 1 named (${(0, redact_1.redactUrl)(authorizationServer)}) — tried: ${asTried.join("; ")}. ` +
                "A host cannot find the login or token endpoints, so the chain ends here.",
        });
        return layerFromSteps(url, steps, {
            outcome: "chain-failed",
            steps,
            authorizationServer: (0, redact_1.redactUrl)(authorizationServer),
        });
    }
    // Required fields must be present, non-blank, and — for the endpoints
    // and the issuer — parseable URLs. Whitespace-only strings passed the
    // old length-only check (audit item #10). registration_endpoint is NOT
    // required: current MCP authorization deprecates dynamic client
    // registration in favour of pre-registered clients and Client ID
    // Metadata Documents (audit item #17). PKCE with S256 is required:
    // hosts must refuse to proceed without it (audit item #17).
    const REQUIRED_FIELDS = [
        "issuer",
        "authorization_endpoint",
        "token_endpoint",
    ];
    const missing = REQUIRED_FIELDS.filter((f) => typeof asMetadata[f] !== "string" ||
        asMetadata[f].trim().length === 0);
    const malformed = REQUIRED_FIELDS.filter((f) => typeof asMetadata[f] === "string" &&
        asMetadata[f].trim().length > 0 &&
        !isSecureAuthUrl(asMetadata[f]));
    if (typeof asMetadata.registration_endpoint === "string" &&
        !isSecureAuthUrl(asMetadata.registration_endpoint)) {
        malformed.push("registration_endpoint");
    }
    if (missing.length > 0 || malformed.length > 0) {
        const problems = [
            ...missing.map((f) => `${f} missing or blank`),
            ...malformed.map((f) => `${f} is not a usable URL (https required; http only on loopback)`),
        ];
        steps.push({
            step: 2,
            name: STEP2,
            ok: false,
            detail: `metadata at ${(0, redact_1.redactUrl)(asMetadataUrl)} has unusable field(s): ${problems.join(", ")} — a host cannot complete the flow with them`,
            url: asMetadataUrl,
        });
        return layerFromSteps(url, steps, {
            outcome: "chain-failed",
            steps,
            authorizationServer: (0, redact_1.redactUrl)(authorizationServer),
        });
    }
    const pkce = asMetadata.code_challenge_methods_supported;
    if (!Array.isArray(pkce) || !pkce.includes("S256")) {
        steps.push({
            step: 2,
            name: STEP2,
            ok: false,
            detail: `metadata at ${(0, redact_1.redactUrl)(asMetadataUrl)} does not declare PKCE with S256 (code_challenge_methods_supported) — ` +
                "current MCP authorization requires it, and hosts must refuse to proceed without it",
            url: asMetadataUrl,
        });
        return layerFromSteps(url, steps, {
            outcome: "chain-failed",
            steps,
            authorizationServer: (0, redact_1.redactUrl)(authorizationServer),
        });
    }
    const issuer = asMetadata.issuer;
    const registrationNote = typeof asMetadata.registration_endpoint === "string"
        ? "registration_endpoint present"
        : "no registration_endpoint (acceptable — pre-registered clients and Client ID Metadata Documents do not need one)";
    steps.push({
        step: 2,
        name: STEP2,
        ok: true,
        detail: `found at ${(0, redact_1.redactUrl)(asMetadataUrl)}${asRedirect} — issuer, authorization_endpoint, token_endpoint present and well-formed; PKCE S256 declared; ${registrationNote}`,
        url: asMetadataUrl,
    });
    // ---- Step 3: issuer consistency --------------------------------------
    // RFC 8414 §3.3: the issuer must match EXACTLY — no trailing-slash
    // normalization (audit item #10).
    if (issuer !== authorizationServer) {
        steps.push({
            step: 3,
            name: STEP3,
            ok: false,
            detail: `issuer mismatch — step 1 named authorization server ${JSON.stringify(authorizationServer)} ` +
                `but its metadata declares issuer ${JSON.stringify(issuer)}; the two must match exactly (RFC 8414 §3.3), and hosts reject a chain whose issuer does not match the server that was named`,
        });
        return layerFromSteps(url, steps, {
            outcome: "chain-failed",
            steps,
            authorizationServer: (0, redact_1.redactUrl)(authorizationServer),
            issuer: (0, redact_1.redactUrl)(issuer),
        });
    }
    steps.push({
        step: 3,
        name: STEP3,
        ok: true,
        detail: `metadata issuer ${JSON.stringify(issuer)} matches the authorization server named in step 1`,
    });
    return layerFromSteps(url, steps, {
        outcome: "chain-ok",
        steps,
        authorizationServer: (0, redact_1.redactUrl)(authorizationServer),
        issuer: (0, redact_1.redactUrl)(issuer),
    });
}
