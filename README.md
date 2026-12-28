# Plugpass

**Which layer broke?** Plugpass checks an MCP server the way a host experiences it — launch, stream, handshake, tool schemas, (with `--eval`) a real model actually trying to use the tools, (with `--profiles`) the session replayed under different hosts' rules, and for remote servers the OAuth discovery chain — and tells you, in plain language, exactly which layer failed and what to fix. It runs entirely on your machine.

```sh
npx plugpass check -- npx my-mcp-server
npx plugpass check --config ~/.config/claude/claude_desktop_config.json
npx plugpass check --json -- npx my-mcp-server   # machine-readable, for CI
npx plugpass check --eval --provider ollama -- npx my-mcp-server   # + the model eval
npx plugpass check --profiles strict,claude-style -- npx my-mcp-server   # + host profiles
npx plugpass check https://my-server.example.com/mcp   # remote: reachability + auth chain
```

## Why

A production builder once spent three weeks chasing phantom JSON-RPC failures in his MCP server. The cause was one line: a dependency printing a deprecation warning to **stdout** — the stream hosts read as the protocol itself — corrupting every message. His tests passed the whole time; the failure was silent, intermittent, and invisible to every tool he had. Plugpass exists so that class of bug takes four seconds to find, with the offending line quoted.

## What it checks (M4: layers L0–L6)

- **L0 launch** — spawns your server the way a host would (command, args, the config's declared env and cwd), and its detail names the resolved spawn target (the absolute path actually executed, or the `cmd.exe` line for a Windows `.cmd` fallback), so what ran is never a guess. The child does **not** inherit your shell's environment: it gets a minimal platform set plus exactly what the config declares, so your `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` can never leak into the server under test. A server that dies during launch fails by name, with its exit code and stderr quoted — never a hang. On POSIX the whole process tree is cleaned up afterwards, so an `npx` wrapper's grandchildren are not orphaned.
- **L1 stream** — watches stdout for the whole session, including a short observation window after the handshake, so a warning a dependency prints on a timer is caught too. Every line that is not a well-formed JSON-RPC message is reported with the exact content quoted, plus the fix (send logs to stderr). Output the server prints while shutting down in response to Plugpass's own teardown is not counted against it.
- **L2 handshake** — performs the MCP `initialize` negotiation (offers protocol `2026-07-28`, accepts `2026-07-28`, `2025-11-25`, `2025-06-18`, or `2025-03-26`), then reads the **full** `tools/list`, following `nextCursor` pagination — if the catalog cannot be read completely, L2 fails rather than certifying the first page. A server that declares no tools capability is not asked for `tools/list` at all. A response that is not a valid initialize result fails here, distinctly.
- **L3 schema** — parses `tools/list` and sanity-checks every tool's `inputSchema`: JSON Schema validity (including a non-`object` root type, duplicate `required` entries, and dangling `$ref`s), missing/empty tool and parameter descriptions, parameter names a model will trip on (undescribed single-letter names like `x`, or generic names like `data`/`input` with no description), pathological nesting, and `anyOf` soup (the nullable idiom `anyOf: [X, {type: "null"}]` is not soup). Every finding is phrased as what a *model* will do with it — for example, "tool `do_thing` has no description — the model guesses when to call this tool" — not as schema pedantry.
- **L4 eval** (opt-in, `--eval`) — a real model tries to use the tools; see the next section. Without `--eval`, L4 reports SKIP and the verdict is decided by L0–L3 exactly as before.
- **L5 profiles** (opt-in, `--profiles`) — the session replayed under host behavior profiles (`strict`, `claude-style`, `cursor-style`, `lenient`); see [Host behavior profiles](#host-behavior-profiles-l5). Without `--profiles`, L5 reports SKIP.
- **L6 auth** (URL targets) — walks the OAuth discovery chain of a remote server step by step and names the step that breaks; see [Remote servers and the auth chain](#remote-servers-and-the-auth-chain-l6). For stdio targets L6 reports SKIP — it has no chain to walk.

## The eval (L4): a real model tries the tools

L0–L3 judge a server with code. But the customer of an MCP server is a model, and some failures only exist in a model's eyes: a tool can be protocol-perfect and schema-valid, yet described so vaguely that no model ever calls it — or its error messages can be so opaque that when a call fails, the model has nothing to fix its call from. L4 is the layer that catches those, by doing the thing itself:

- **Happy path.** The model is given your full tool list, the way a host presents it, plus a plain task derived from each tool's own description. Per tool you get one of: `called OK`, `called with wrong arguments` (the server rejected the model's call), `never attempted — description failed` (the model never called it — its description gave the model nothing to act on), or `call failed` (the call never got an answer).
- **Error probe.** Plugpass deliberately calls each tool with bad input (e.g. a required argument omitted), then shows the model the server's error and asks it to produce a corrected call. If the corrected call succeeds, the error message did its job: `error recovery OK`. If not: `error unrecoverable` — your error text doesn't contain enough for an AI to fix its call, which is exactly the situation real hosts hit. If the server *accepts* the bad call, that fails the eval too: the server is not validating its arguments, so there was no error to recover from. The probe is never fired at a tool annotated `destructiveHint` — a deliberately bad call to a destructive tool is not a probe, it's an incident. Since 0.1.5 the probe is conservative about annotations in the other direction too: the wrong-type form of the probe (a fully-formed call a non-validating server might execute for real) is fired only at tools annotated non-destructive (`destructiveHint: false` or `readOnlyHint: true`); for unannotated tools only the omitted-required-arguments form is used, and if that form doesn't apply the probe is skipped and the report says why.

**The eval executes tools for real.** That is what it's for, and it's why it's opt-in. The happy path lets the model call tools with arguments it invents, including tools that declare no annotations — plugpass cannot tell whether an unannotated tool is destructive. The report names every tool that was executed for real, and calls out the unannotated ones. Don't run `--eval` against a server connected to data you can't afford to have a model touch.

During an eval, executions are bound to the tool under evaluation: a model that tries to call a different catalog tool gets a refusal, not a free run at an unvetted tool. `--max-tools <n>` caps both how many tools are evaluated **and** the total number of real tool executions across the eval; tools the budget never reaches are reported as `not evaluated`, and an eval that evaluated nothing (e.g. `--max-tools 0` against a server with tools) is NOT GREEN.

Three built-in providers, all bring-your-own — keys stay in environment variables on your machine, and Plugpass has no backend to send them to:

```sh
# Local, no key (Ollama at 127.0.0.1:11434; the model must support tools):
plugpass check --eval --provider ollama --model llama3.1 -- npx my-mcp-server

# Anthropic (key from ANTHROPIC_API_KEY):
ANTHROPIC_API_KEY=... plugpass check --eval --provider anthropic -- npx my-mcp-server

# OpenAI (key from OPENAI_API_KEY):
OPENAI_API_KEY=... plugpass check --eval --provider openai --model gpt-4o-mini -- npx my-mcp-server
```

Most other providers speak the OpenAI wire format, so the OpenAI adapter doubles as the universal one: `--eval-base-url <url>` (or the `OPENAI_BASE_URL` environment variable) points it at any OpenAI-compatible endpoint — Groq, OpenRouter, Mistral, DeepSeek, xAI, Gemini's OpenAI endpoint, or a local LM Studio / llama.cpp / vLLM server. The key still comes from `OPENAI_API_KEY` (a placeholder works for endpoints that don't check keys), and `--model` names the model on that endpoint:

```sh
# Groq, for example:
OPENAI_API_KEY=... plugpass check --eval --eval-base-url https://api.groq.com/openai/v1 --model llama-3.3-70b-versatile -- npx my-mcp-server
```

`--provider` implies `--eval`; with neither flag the default provider is Ollama. Defaults: anthropic `claude-sonnet-4-5`, openai `gpt-4o-mini`, ollama `llama3.1`. Every eval run records a full transcript — the task, each model turn, each tool call with its arguments, the server's answers, and the verdict — into the `--json` report under the L4 layer, so a verdict is never an assertion: the transcript is the proof. An L4 failure (any tool not `called OK`, or an unrecoverable error probe) makes the verdict NOT GREEN with exit 1, same as any other layer; if the provider itself can't be reached or the key is missing, that's exit 2 naming what's wrong.

## Host behavior profiles (L5)

The same server can pass in one AI host and be dead in another: hosts differ in how much stray output they tolerate, how long they wait for the handshake, and how much schema sloppiness they let through. L5 replays your server — a fresh session per profile — under four hosts' rules and reports each verdict separately:

```sh
plugpass check --profiles strict,claude-style -- npx my-mcp-server
plugpass check --profiles all -- npx my-mcp-server
```

| Profile | Personality |
| --- | --- |
| `strict` | Zero tolerance: any non-protocol stdout line fails, a tight 2s initialize budget, tools *and* parameters fully described, current protocol revision only. |
| `claude-style` | Documented Claude behavior: stdout pollution fails loading, standard timeouts, a tool without a description is unusable; undescribed parameters warn. |
| `cursor-style` | Documented Cursor behavior: pollution fails, timeouts more lenient, thin descriptions warn instead of failing — the cost lands later, in the model's guesses. |
| `lenient` | The permissive reference: pollution is a warning, generous timeouts, minimal schema demands. **Passing only here is itself the finding.** |

Each profile reports PASS/FAIL plus the rule that decided it — `strict: FAIL — stdoutTolerance fail: 1 non-protocol line(s) on stdout…` — and warnings (rules a profile only warns on) are shown without failing the profile. L5 fails if any requested profile fails.

Profiles are **data, not code**: one JSON file per profile in [`src/profiles/`](src/profiles/), expressing five rule dimensions (`stdoutTolerance`, `initTimeoutMs`, `requireToolDescriptions`, `requireDescribedProperties`, `acceptedProtocolVersions`). The replay engine has no per-host branches — to model a host differently, or to propose a new host, open a PR against the JSON. Where a profile approximates a behavior the vendor hasn't pinned down publicly, its description in the JSON says so.

## Remote servers and the auth chain (L6)

Point plugpass at a URL and it checks what applies to a remote server today: **L0** reachability (the endpoint's HTTP status and transport facts) and **L6**, the OAuth discovery chain. L1–L5 judge stdio sessions and report SKIP for URL targets — protocol-over-HTTP sessions are future work, stated plainly rather than faked.

```sh
plugpass check https://my-server.example.com/mcp
```

A remote server's OAuth setup is a chain a host must walk, and every link breaks silently in the wild — the host just says "unauthorized." L6 walks it step by step and names the broken link, with the URL tried and what came back:

1. **Protected-resource metadata** (RFC 9728) — follows the `resource_metadata` pointer in the endpoint's 401 `WWW-Authenticate` challenge, or the well-known locations, and reads which authorization server it names. When the metadata names a `resource`, it must be the target itself.
2. **Authorization-server metadata** (RFC 8414, OIDC discovery as fallback) — checks the metadata exists and carries `issuer`, `authorization_endpoint`, and `token_endpoint` as usable URLs, and that PKCE `code_challenge_methods_supported` includes `S256`. (`registration_endpoint` is commonly absent and is not required.)
3. **Issuer consistency** — the metadata's `issuer` must match the authorization server step 1 named, exactly; hosts reject a chain whose issuer doesn't.

All L6 fetches are bounded — one timeout budget covers headers *and* body, bodies are size-capped, redirects are followed manually (at most 5 hops, never downgrading https→http) and the final URL is reported, and URLs printed in the report have credentials and query values redacted.

An endpoint only passes as "no auth required" when it **proves it is an MCP server** — a real `initialize` result behind the probe (or a genuine 401 challenge in front of a valid chain). Any other HTTP answer — a 503, a captive-portal HTML page, a CDN error — fails L0/L6: it is not an MCP server, whatever it is. Interactive OAuth login flows are out of scope — L6 verifies the chain is intact, it doesn't log in.

## Usage

```sh
# A stdio server, by command:
plugpass check -- <command> [args...]

# A remote server, by URL (L0 reachability + L6 auth chain):
plugpass check <url>

# Every server in a Claude Desktop / Cursor style host config:
plugpass check --config <path-to-config.json>

# Options:
#   --timeout <ms>    per-step timeout (default 10000)
#   --only L0,L1,L2,L3,L4,L5,L6   report and judge only these layers
#   --json            print a machine-readable JSON report instead of the terminal report
#   --eval            run the L4 real-model eval (off by default; L4 shows SKIP without it)
#   --provider <id>   anthropic | openai | ollama (implies --eval; default ollama)
#   --eval-base-url <url>   point the openai provider at any OpenAI-compatible
#                     endpoint (Groq, OpenRouter, Gemini, local servers, ...);
#                     implies --provider openai; env fallback OPENAI_BASE_URL
#   --model <name>    eval model (provider defaults listed above)
#   --max-tools <n>   evaluate at most n tools in L4, and cap total L4
#                     tool executions at n (default: all)
#   --profiles <list> run L5 under these profiles (comma-separated, or "all";
#                     L5 shows SKIP without it)
```

In config mode, plugpass prints which file it read and checks **every** entry under `mcpServers`, each reported by name.

## Plugpass as an MCP server: `plugpass serve`

Since 0.1.7, Plugpass can also run as an MCP server itself:

```sh
npx plugpass serve
```

Serve mode speaks MCP over stdio and exposes one tool, `check_server`. Give it the command line of the server to check (for example `npx @playwright/mcp`), plus optional `args`, an `only` layer list, and a `timeoutMs` budget, and it runs the same check the CLI runs and returns the report as tool content: the verdict (GREEN or NOT GREEN), the one-line summary, and one result per layer, as readable text and as structured content. A NOT GREEN verdict is a normal result, not a tool error; a tool error means the check itself could not run (for example a command that does not exist). L4, L5 and L6 report SKIP in serve mode: the eval needs a model provider, the profiles need a profile set, and L6 needs a URL target.

Any MCP host can load Plugpass this way (point the host's config at `npx plugpass serve`), and MCP directories that introspect servers, such as Glama, can list it: the Dockerfile in this repo builds an image whose entrypoint is serve mode. Stdout in serve mode carries JSON-RPC only and all logging goes to stderr, the same rule the L1 layer checks on other servers.

## JSON report (`--json`)

With `--json`, stdout is a single JSON document with the same content as the terminal report — target (`command`/`args`, or `url` for a remote target), per-layer results (`layer`, `label`, `ok`, `status`, `detail`, plus structured `findings` for L3, the full `eval` data — per-tool verdicts and transcripts — for L4 when the eval ran, per-profile `profiles` results for L5 when profiles ran, and the step-by-step `auth` chain for L6 on URL targets; a layer's status is `"SKIP"` when it didn't run), `serverInfo`, a one-line `summary`, and the overall `verdict` (`"GREEN"` / `"NOT GREEN"`) and `green` boolean. Terminal output is unchanged when `--json` is not passed, so the JSON form is safe to add to an existing CI job:

```sh
plugpass check --json -- npx my-mcp-server > report.json
echo "exit code: $?"   # 0 = GREEN, 1 = a layer failed (including L3), 2 = the check could not run
```

In config mode the JSON document instead has a `config` path, a top-level `summary`, and a `servers` array with one report object per server.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | GREEN — every checked layer passed |
| 1 | a layer failed |
| 2 | the check itself could not run (bad args, missing/invalid config, command not found) |

## The broken zoo

`fixtures/zoo/` holds deliberately broken toy servers — a stdout polluter, a silent crasher, a silent hanger, a garbage handshake, a schema mess (perfect protocol, schemas a model will trip on), a server whose tools are described too vaguely for any model to call, a server whose error messages ("ERR 47") give a model nothing to recover from, one healthy control, and three remote (HTTP) animals: a healthy auth chain, an auth chain broken at step 2, and an open no-auth endpoint. They are the test suite and the demo in one: if Plugpass can't catch every animal in the zoo, the build isn't done. The eval animals are exercised in tests by a scripted fake provider (`test/fake-provider.js`) — never by a real API call; `node test/demo-eval.js` shows the eval verdicts it produces.

```sh
npm test
```

## Known limitations

- **Windows `npx` shims (fixed in 0.1.4).** Servers are spawned with `shell: false` (a shell would make config-supplied commands an injection surface), which used to break on Windows: `npx` there is a `.cmd` shim, and Node refuses to spawn `.cmd` files directly (ENOENT on the bare name, EINVAL on the `.cmd` path, per the CVE-2024-27980 hardening). Plugpass now resolves commands through PATH + PATHEXT itself on Windows: real `.exe` files spawn directly, known JS shims (`npx`, `npm`, `pnpm`, `yarn`, `corepack`) run as `node.exe` on their real JS entry point, and any other `.cmd`/`.bat` goes through `cmd.exe /d /s /c` with every argument quoted. So `npx plugpass check -- npx my-mcp-server` works on Windows exactly as written.
- **What the Windows `.cmd` fallback and interpreter commands mean (disclosed in 0.1.5).** The fallback above deliberately runs `cmd.exe` as the launcher for a generic `.cmd`/`.bat` server — there is no other way to execute one with `shell: false` — with every argument single-quoted verbatim, so an argument cannot break out of the command line. One residue is unavoidable: `cmd.exe` expands `%VAR%` references inside the line before the server sees it, so a config argument containing `%...%` text does not reach a `.cmd` server literally (real `.exe` files and the JS shims are unaffected — they never go through `cmd.exe`). The same is true in spirit on every platform when a config names a shell or script interpreter (`sh`, `cmd`, `powershell`, a `.cmd`/`.bat` file) as the command: the command is trusted config — Plugpass runs what the config says — but argument *values* from the config are then subject to that interpreter's own parsing. L0 names the resolved spawn target in its detail and warns whenever either case applies. Plugpass does not maintain a launcher allowlist; a config is already trusted input, and a blocklist would only pretend otherwise.
- **Resolution uses your shell's PATH (0.1.5).** Plugpass resolves and spawns with the PATH of the shell it was launched from, after the environment scrub. A desktop app or IDE launches servers with its own PATH (on macOS, a GUI app's PATH often lacks the entries a login shell has), so a server that resolves under Plugpass can still be unresolvable for a GUI host, and vice versa. L0 reports the resolved target path so the difference is visible; Plugpass does not simulate any particular host's environment.
- **The default check never calls a tool (0.1.5).** Without `--eval`, the deepest request Plugpass sends is `tools/list` — no `tools/call` is issued. A server whose pollution or breakage only fires on its first real tool call passes the default check; L1's detail states this on every run, and the eval is the layer that covers it.
- **L6 fetches the URLs the target names.** The auth-chain walk fetches the metadata URLs the server itself advertises, including loopback/private addresses — deliberately, because checking a *local* remote server is a normal use of a local CLI. Redirects are validated (scheme, downgrade, hop cap, final URL reported), but Plugpass does not block private networks; don't point it at a URL whose metadata chain you don't trust to be fetched. Since 0.1.5, an auth chain only certifies when its URLs are https (http is accepted on loopback only — local development servers are a normal case): a chain that asks a host to fetch credentials metadata over plain http from a remote host fails L6.
- **Protocol lifecycle for newer versions.** Plugpass accepts the protocol versions servers commonly advertise (2024-11-05 through 2026-07-28) and exercises every one of them through the classic `initialize` request/response lifecycle. If a future version of the protocol changes the lifecycle itself, a server requiring the new form would be judged by the old one's rules until Plugpass grows a second lifecycle.
- **Protocol-over-HTTP sessions** (a full L1–L5 against a streamable-HTTP server) are future work; URL targets get L0 + L6 today, with L1–L5 reported as SKIP rather than faked.

## License

MIT — see [LICENSE](LICENSE).
