# Plugpass — v1 Spec

**Status:** Draft for owner review · Dec 19, 2026
**Name:** Plugpass (chosen by the owner Dec 19, 2026; npm name verified free)
**License:** MIT · **Stack:** TypeScript / Node · **Form:** CLI, runs via `npx`

---

## 1. What it is

One command that answers the two questions every MCP server builder actually has:

1. **What broke?** — which layer failed: the config, the launch, the output stream, the handshake, the tool schemas, or the auth chain.
2. **Will it work in a real host?** — can an actual AI model, behaving the way Claude / Cursor / a strict host behaves, successfully call your tools?

```
npx plugpass check -- npx my-mcp-server
npx plugpass check https://my-server.example.com/mcp
```

Everything runs on the builder's own machine. Their model, their keys, their code. Nothing phones home. That is not a feature bullet — it is the entire wedge (see §3).

## 2. The problem, with evidence

MCP debugging today is a rite of passage because failures are silent and layered:

- A production builder spent **three weeks** chasing phantom JSON-RPC failures. Cause: a dependency printed a deprecation warning to **stdout**, corrupting the protocol stream. His tests passed; production broke intermittently. (HackerNoon, 2026)
- Claude Desktop's "Edit Config" can open a **different config file than the app reads**: "MCP servers silently fail to load — no errors, no warnings, no logs… users can spend hours troubleshooting." (anthropics/claude-code #26073)
- OAuth for remote servers is a multi-step discovery chain (RFC 9728 metadata → authorization server → dynamic client registration) that breaks opaquely; two separate SDK/client issues were filed about it on **Dec 17, 2026 alone** (Composio #5894, ruby-sdk #812).
- Of ~58,000 servers listed on Serverdex (Dec 19, 2026), only ~17,800 answer a live check. A huge tail of the ecosystem is quite possibly broken, and nobody's tooling tells their authors why.

The ecosystem is not small: ~523M MCP SDK downloads/month (Sep 2026, ~5× in nine months), 65k+ servers in the official registry.

## 3. The wedge — why this is unowned

A capability-by-capability review of ~31 MCP testing tools (Pournasserian, Oct 2, 2026) concluded: *"Every capability exists somewhere, but no open, local tool combines them."* Specifically unmet, in that review's words: **"a fully local, bring-your-own-model evaluation loop; an open, versioned rule pack for many hosts backed by live behavioural checks."** Plugpass v1 is those two sentences, built.

Why the incumbents won't simply take it:

- **MCP Inspector (official, ~10.7k stars)** is a protocol debugger and says so: *"the Inspector is not a host"* — no LLM, no evals, "none planned." For auth failures it gives, in a competitor's words, "just an error message."
- **MCPJam (~2.2k stars)** is the closest workbench, but its AI features run through **its hosted backend on credits** ($24/mo Pro), and its host-compatibility checking is "prototype · static checks." The local, free, behavioral version is unclaimed.
- The CLI-tester field is a graveyard (mcptools stale since May 2025; MCPSpec stalled at 7 stars). Small tools die here from spec churn and narrow scope — see §10 for how v1 survives that.

**Positioning line:** *The Inspector shows you the protocol. Plugpass tells you whether it works.*

## 4. Who it's for

Primary: anyone who has written an MCP server (stdio or remote HTTP) and is about to share it, ship it, or debug why a host won't talk to it.
Secondary: connector builders wiring MCP into products; teams who want a pass/fail gate in CI before a server ships.

Not for: end users of AI apps; people browsing for servers to install.

## 5. The check stack (v1 scope)

Checks run in layers, in order, and **stop being vague at the layer that failed**. Every failure quotes the actual offending bytes/response and names the fix in plain language. This layering is the product.

**L0 — Config & launch**
- Accepts: a command line (stdio server), a URL (Streamable HTTP server), or a host config file (Claude Desktop / Cursor style JSON) — the config path validates every server entry in it and reports which file was actually read, so the "wrong file" trap becomes a printed fact.
- Spawns the server exactly as a host would (same env handling, same cwd rules). Captures exit code, stderr, and time-to-first-byte. A server that never speaks is a named failure, not a hang: hard timeouts everywhere.

**L1 — Stream hygiene (stdio)**
- Byte-level watch on stdout during the whole session: anything that is not a well-formed JSON-RPC message is flagged with the exact lines shown. This is the three-week bug, caught in three seconds.
- Stderr is captured and attached to the report (where logs belong), never silently dropped.

**L2 — Handshake & protocol**
- `initialize` round-trip: protocol version negotiation, capability declaration, server info sanity.
- All protocol access goes through a thin **adapter layer** pinned to named spec revisions (v1 ships the current stable revision + the previous one). Nothing outside the adapter speaks raw protocol. (Spec churn is the known killer in this category — five revisions in twenty months — so the adapter is architecture, not cleanup.)

**L3 — Tool schema sanity**
- `tools/list` parsed and validated: JSON Schema validity per tool, missing/empty descriptions, parameter names a model will trip on, pathological nesting, `anyOf` soup.
- Each finding is phrased as what a *model* will do with it ("no description → the model guesses when to call this"), not as schema pedantry.

**L4 — Real-model eval (the headline)**
- Bring your own model: Anthropic API, OpenAI API, or a local model via Ollama. Keys stay in env vars on the user's machine; the tool has no backend to send them to.
- For each tool, the model gets plain-English tasks generated from the tool's own description ("use this tool to do what it says it does") plus one error-path probe (bad input — does the error message contain enough for an AI to fix its call and retry?).
- Verdict per tool: called successfully / called with wrong arguments / never attempted (description failed) / call failed (server's fault) / error unrecoverable. Full transcripts saved to the report.

**L5 — Host behavior profiles**
- A versioned, open **rule pack** that replays the session under different host personalities:
  - **Strict** — exact JSON-RPC framing, tight timeouts, no tolerance for stray output.
  - **Claude-style** — mirrors documented Claude host behaviors (config shape, lifecycle, size limits).
  - **Cursor-style** — mirrors documented Cursor behaviors.
  - **Lenient** — permissive reference behavior; if it only passes here, that's the finding.
- Profiles are data files in the repo, versioned and PR-able — the rule pack is designed to become the community artifact, the way lint rule sets do.

**L6 — Remote auth chain (HTTP servers only)**
- Walks the OAuth discovery chain step by step (protected-resource metadata → authorization-server metadata → client registration endpoints) and reports the exact step that fails, with the response shown. Full interactive OAuth login testing is **not** in v1 (see §7).

## 6. The report

Terminal output, layer by layer, pass/fail with evidence inline. Plus:

- `--json` machine-readable report (same content) for tooling.
- Exit codes: 0 = all layers pass, 1 = a layer failed, 2 = the tool itself couldn't run the check. CI-usable from day one; a GitHub Action wrapper is a v1.x fast-follow, not v1.
- A one-line summary built for READMEs and PR comments, e.g.:
  `plugpass: 6/6 layers · 4 tools called OK (claude-sonnet) · strict/claude/cursor profiles pass`

## 7. Non-goals for v1 (law, not aspirations)

- No GUI, no web app, no hosted anything, no accounts, no telemetry.
- No server registry, directory, or discovery features.
- No load/stress testing. No benchmarking suites.
- No automatic fixing of servers. Diagnose precisely; suggest the fix in words; never rewrite the user's code.
- No .NET-native implementation (the gap is real — C# SDK is Tier 1 with zero native tooling — but it's a second product, not a v1 feature).
- No interactive OAuth login flows (L6 checks the discovery chain only).
- No support for deprecated transports beyond what the two pinned spec revisions require.

## 8. Architecture sketch

- Single TypeScript package, Node ≥ 20, zero-config default path.
- `src/adapter/` — spec-revision adapters (the only protocol speakers).
- `src/layers/` — one module per layer L0–L6, each independently runnable (`--only L1` etc.).
- `src/models/` — provider interface; implementations: Anthropic, OpenAI, Ollama.
- `src/profiles/` — host rule packs as versioned data + the replay engine.
- `src/report/` — terminal renderer + JSON schema for reports.
- `fixtures/zoo/` — **the broken zoo**: deliberately broken toy servers, one per famous failure (stdout polluter, silent crasher, config trap, schema mess, OAuth chain broken at step 2, error-message dead end). The zoo is the test suite *and* the demo: if Plugpass can't catch every animal in the zoo, the build isn't done.

## 9. Milestones

- **M1 — "Which layer broke."** L0–L2 + terminal report + zoo fixtures for those layers. *Done when:* the stdout-pollution fixture is caught with the offending lines quoted, and a silent-crash fixture fails by name, in seconds.
- **M2 — Schema sanity.** L3 + JSON report + exit codes. *Done when:* the schema-mess fixture produces model-phrased findings, and the tool can gate a CI job.
- **M3 — Real-model eval.** L4 with all three providers. *Done when:* a tool with a useless description is reported as "never attempted — description failed," with the transcript to prove it.
- **M4 — Host profiles + auth chain.** L5 (strict, Claude-style, Cursor-style, lenient) + L6. *Done when:* a server that passes lenient but fails strict is reported exactly that way, and the broken-OAuth fixture fails at the correct step.
- **M5 — Launch.** README that leads with the three-week stdout story, a 60-second demo (asciinema/GIF) against the zoo, npm publish, Show HN + r/mcp + MCP community Discord, submissions to the awesome-mcp lists. *Done when:* a stranger can go from `npx` to a verdict with zero setup beyond a model key.

Realistic shape: M1–M2 are the shippable core (a tool worth starring even if M3 slipped); M3 is the headline; M4 is the moat; M5 is the Theo step — build in public the whole way, not just at the end.

## 10. Risks and mitigations

- **Spec churn** (5 revisions / 20 months, latest breaking): adapter layer, two pinned revisions, profiles as data. Maintenance is a budgeted cost, stated openly in the README.
- **Inspector adds evals someday:** they have publicly declined to ("not a host"). If that changes, Plugpass's ground is local + host profiles + CI, which an official debugger is structurally bad at prioritizing.
- **MCPJam out-executes:** funded and hosted-first; their model requires the backend. Plugpass never competes on hosted features — it wins the room MCPJam can't enter: offline, private, CI, no credits.
- **Solo maintenance death** (the category graveyard): narrow scope is the defense. The non-goals list exists so the tool stays small enough for one person to keep alive.
- **Model costs for eval:** user's own key/local model; default eval is one happy-path + one error-path probe per tool, with a `--max-tasks` cap.

## 11. What success looks like (the actual goal)

This is a portfolio product with real users, in that order of honesty:

- Shipped on GitHub + npm, README demo lands the story in under a minute.
- Listed in the MCP tooling roundups that currently conclude "no tool combines these."
- First external issues and PRs — especially profile rule-pack PRs (that's the community flywheel and the interview story in one).
- It becomes one of the owner's five interview stories: *agent workflow design, quality gate for AI output, spec-driven development* — the tool is literally claim #2 as a product.

Monetization is explicitly a later question. Optionality kept open by the JSON report format (a hosted CI dashboard could consume it someday) — but v1 optimizes for users and stars, not revenue.

## 12. Decisions needed from the owner

1. **The name.** RESOLVED Dec 19, 2026: **Plugpass** (owner's pick from an npm-checked shortlist; the first placeholder, MCPVet, was already taken by three live projects including doxuta/mcpvet — a Go drift/fuzz tool with no real-model eval and no host profiles, so the §3 wedge holds; full check in `~/workspace/proactivity/mcpvet-name-collision/FINDINGS.md`).
2. **License:** MIT recommended (matches the ecosystem's center of gravity).
3. **First build call:** M1 as specced, or M1+M2 before first public commit (build-in-public argues for M1 public early).

---

*Evidence base: need-hunt research, Dec 19, 2026 — `~/workspace/research_notes/need-hunt-dev-tools-20261220-0445/report.md` (Pournasserian MCP testing-tools review, Oct 2026; HackerNoon stdout production post; anthropics/claude-code #26073; Composio #5894; ruby-sdk #812; Serverdex state-of-MCP, Dec 19, 2026; MCP ecosystem download/registry counts).*
