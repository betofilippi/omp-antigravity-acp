# Discord Proposal: Clean-Room, ToS §6-Compliant `antigravity-acp` Provider Replacement

*Prepared for prior architectural alignment on [oh-my-pi Discord](https://discord.gg/4NMW9cdXZa) per `CONTRIBUTING.md` before opening any upstream PR.*

---

## Context

On Nov 27, 2026, maintainers retired the previous `antigravity-cli` integration (`#20351`, `#19688`, `#19526`, `#19343`) because it:

1. Injected OMP's system prompt and identity into `agy acp` and staged custom `--agent` carriers (causing `429` prompt-block whack-a-mole, `403 TOS_VIOLATION` bans, and a 4.00× quota multiplier per `antigravity-cli#1890`).
2. Scraped OAuth credentials from `agy`'s disk state, hardcoded `agy`'s OAuth client credentials, and refreshed tokens directly against `oauth2.googleapis.com/token`.
3. Masked ToS/quota notices as ordinary `stopReason: "stop"` replies and lacked a native `UsageProvider`.

On **Dec 1, 2026 (UTC)**, Google revised **Antigravity Additional Terms of Service §6** (confirmed by Google maintainers on `antigravity-cli#2065`), explicitly permitting third-party UIs and coding harnesses to host the **unmodified `agy` runtime over ACP** while prohibiting:
- (a) extracting/reusing Antigravity OAuth tokens outside `agy`,
- (b) turning `agy` into a stripped raw-model proxy or rewriting prompts/identities to bypass checks, and
- (c) pooling/reselling individual entitlements across users.

---

## Proposed Architecture (`antigravity-acp`)

A zero-dependency Bun/TypeScript ACP provider + optional multi-profile router that strictly honors Dec 1, 2026 ToS §6 and OMP's core conventions:

1. **Unmodified `agy acp` Host + Honest Identity**
   - Spawns the user's installed `agy acp` (resolved via `realpath`, `AGY_CLI_DISABLE_AUTO_UPDATE="true"` — strictly `"true"`, since `"1"` is ignored by `agy 1.5.22`).
   - Sends honest `clientInfo: { name: "oh-my-pi-antigravity", version }` on ACP `initialize`.
   - Runs **without `--agent`** (1.00× standard quota, zero 4.00× tax).
   - **Never forwards OMP's `context.systemPrompt`**, never rewrites/cloaks prompts, and lets `agy` own its system prompt and natively read workspace `AGENTS.md`/`GEMINI.md`.
   - Passes only genuine user turns, images, subagent task briefs, and FNV-1a-deduplicated cross-provider/compaction deltas via ACP `session/prompt` (`resource` / `embeddedContext`, capped at 3 MiB).

2. **Native Tools Primary + Additive Loopback MCP Only**
   - Keeps `agy`'s built-in coding tools (`read`/`edit`/`write`/`bash`/etc.) primary, gating them cleanly via ACP `session/request_permission` mapped to OMP's `approve` UI (fail-closed in headless mode without approval).
   - Never mirrors core coding builtins over MCP and never touches `~/.gemini/config/mcp_config.json`.
   - Exposes only **additive** OMP tools (custom extensions/skills/plan helpers) over a per-session `127.0.0.1:0` `Bun.serve` Streamable HTTP MCP server with a 256-bit bearer token, supporting both `MCP-Protocol-Version: 2025-11-25` and `2026-07-28`, `#2038` schema `enum` sanitization, and early-ack `bridge_poll_result` escalation under `agy`'s 180s timeout.

3. **Device-Bound Auth (`device-bound #true`) & Compliant Multi-Profile Router**
   - `agy` exclusively owns sign-in and OAuth refresh (`agy acp --login`, supporting `oauth-personal`, `oauth-business`, `gemini-api-key`, and `agent-platform`). Zero hardcoded Google OAuth client secrets; zero token scraping.
   - Single-user default (`~/.gemini`, zero re-login) plus explicit named isolated profiles (`0700`/`0600` `--gemini-dir`/`--app-data-dir`, with explicit macOS Keychain warning) and official metered `gemini-api-key`/`agent-platform` overflow.
   - Sticky-first session affinity, deterministic workspace/role/depth/family rules, sacred explicit `/agy use` pins, counter-scoped cooldowns (`counter:gemini` vs `counter:3p`), half-open single-probe recovery, visible overflow notices, and fail-closed defaults.
   - Zero-background-polling `OmpUsageProvider` + `CredentialRankingStrategy` backed by on-demand / lazy-TTL `agy usage --json`.

4. **Hardened Subagent & Turn Lifecycle**
   - One long-lived `agy acp` host per active profile (`--process-per-session` when HTTP MCP is attached) → immune to `antigravity-cli#1884` concurrent startup crash recovery.
   - All turn state keyed by `options.sessionId` (safe across OMP's worker-thread `ModelRegistry` mirror) with per-profile `maxInFlight` semaphore honoring `AbortSignal`.
   - Monotonic `toolsStartedCount > 0` no-replay guard, explicit `403 TOS_VIOLATION` classification (never masked as `stop`, never rotated), exact `usage_update.used` → `contextTokens`, 12k clipped display cards, and zero `session_before_compact` interference by default.

---

## Questions for Maintainers

1. Does this ToS §6-compliant ACP host architecture align with the planned "properly supported replacement" for `antigravity-cli`?
2. Should the upstream provider id reuse `antigravity-cli` (replacing the retired implementation cleanly) or ship under a fresh id `antigravity-acp`?
3. Would you prefer this landed as a scoped 2-PR stack:
   - **PR 1**: Core `antigravity-acp` provider, KDL catalog (`providers/antigravity-acp.kdl`, `auth/antigravity-acp.kdl`), and `UsageProvider` / `CredentialRankingStrategy`.
   - **PR 2**: Multi-profile account router + `/agy` slash command integration (and optionally the 5-line `main.ts` extension `:effort` deferral fix).

Working reference implementation and full automated compliance/contract test suite are already running as a drop-in OMP 19.4.1 extension (`omp-antigravity-acp`) and can be exercised live end-to-end before any PR is opened.
