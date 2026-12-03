# Discord & Discussion #17950 Proposal: ToS §6-Compliant `antigravity-acp` Provider + Native Multi-Profile Router

*Prepared for prior architectural alignment on [oh-my-pi Discord](https://discord.gg/4NMW9cdXZa) and [Discussion #17950](https://github.com/can1357/oh-my-pi/discussions/17950) per `CONTRIBUTING.md` before opening any upstream PR.*

---

## Context & Alignment with Discussion #17950

On Nov 27, 2026, maintainers retired the previous `antigravity-cli` integration (`#20351`, `#19688`, `#19526`, `#19343`) because it:

1. Injected OMP's system prompt and identity into `agy acp` and staged custom `--agent` carriers (causing `429` prompt-block whack-a-mole, `403 TOS_VIOLATION` bans, and a 4.00× quota multiplier per `antigravity-cli#1890`).
2. Scraped OAuth credentials from `agy`'s disk state, hardcoded `agy`'s OAuth client credentials, and refreshed tokens directly against `oauth2.googleapis.com/token`.
3. Masked ToS/quota notices as ordinary `stopReason: "stop"` replies and lacked a native `UsageProvider`.

On **Dec 1, 2026 (UTC)**, Google revised **Antigravity Additional Terms of Service §6** (confirmed by Google maintainers on `antigravity-cli#2065` and publicly highlighted by Google dev **Rody Davis** on X, pointing directly to [`can1357/oh-my-pi/discussions/17950`](https://github.com/can1357/oh-my-pi/discussions/17950)):
- **Permitted:** running the **unmodified** Antigravity harness over its official **ACP** interface (`agy acp`) or headless CLI from third-party UIs/harnesses like OMP, letting `agy` own sign-in and its native agent loop.
- **Prohibited:** (a) proxying/extracting Antigravity OAuth tokens outside `agy`, (b) turning `agy` into a stripped raw-model proxy or rewriting prompts/identities to bypass checks, and (c) sharing/pooling/reselling entitlements across users.
- **Enforcement scope:** ToS violations affect Antigravity access only (with appeal), not the broader Google account.

[`Discussion #17950`](https://github.com/can1357/oh-my-pi/discussions/17950) (`@Takalele`'s `feat/antigravity-acp-compliance`, last rebased Nov 30, 2026, no upstream PR opened yet) established the exact right foundation on the older `1.4.5` binary. Rather than competing with `#17950` or overlapping partial PRs (`#21239`, `#21240`, `#19414`, `#19427`), this proposal aligns directly with `#17950` and contributes a battle-tested **`agy 1.5.22+`** implementation with the missing pieces needed for daily multi-subagent & multi-profile OMP use.

---

## What This Adds Beyond the Initial `#17950` Draft

1. **Built-In `agy acp` (`1.5.22+`) with Zero External `.par` & Structural Compliance Guardrails**
   - Spawns the user's unmodified `agy acp` binary (`AGY_CLI_DISABLE_AUTO_UPDATE="true"` — strictly `"true"`, since `1.5.22` ignores `"1"`), passes **relative** `--app-data-dir antigravity-cli` (avoiding `1.5.22`'s `must not be absolute` language-server crash), sends honest `clientInfo: { name: "oh-my-pi-antigravity", version }`, and structurally blocks forbidden flags (`--agent`, `--override_user_agent_name`, `--cloud_code_endpoint`, `--use_stubby_auth`).
   - Runs **without `--agent`** (1.00× standard quota, zero 4.00× tax).
   - **Never forwards OMP's `context.systemPrompt`**, never rewrites/cloaks prompts, and lets `agy` own its system prompt and natively load workspace `AGENTS.md`/`GEMINI.md`.
   - Sends only genuine user turns, images, subagent task briefs, and FNV-1a-deduplicated cross-provider/compaction deltas via ACP `session/prompt` (`resource` / `embeddedContext`, 3 MiB outbound ceiling).

2. **Native `agy` Tools Primary + Strictly Additive Loopback MCP**
   - Keeps `agy`'s built-in coding tools (`read`/`edit`/`write`/`bash`/etc.) primary, gating them cleanly via ACP `session/request_permission` mapped to OMP's `approve` UI (fail-closed when headless without approval) and `elicitation/create` → `askDialog`.
   - Never mirrors core coding builtins (`NATIVE_AGY_CORE_TOOLS`) over MCP and never touches `~/.gemini/config/mcp_config.json`.
   - Exposes only **additive** OMP tools (custom extensions/skills/plan helpers) over a per-session `127.0.0.1:0` `Bun.serve` Streamable HTTP MCP server with a 256-bit bearer token, supporting both `MCP-Protocol-Version: 2025-11-25` and `2026-07-28`, `#2038` schema `enum` sanitization, and early-ack `bridge_poll_result` escalation under `agy`'s 180s timeout.

3. **All 4 Official Auth Methods (`device-bound #true`) & Compliant Multi-Profile Router**
   - Supports all 4 official `agy acp` auth methods (`oauth-personal`, `oauth-business`, `gemini-api-key`, `agent-platform`) plus interactive `stdin` code delivery for `agy acp --login` (ACP terminal auth) — zero hardcoded OAuth secrets, zero token scraping.
   - Zero-config `default` profile (`~/.gemini`) + explicit single-user isolated profiles (`0700`/`0600` `--gemini-dir` + relative `--app-data-dir antigravity-cli`, Linux keyring isolation, explicit macOS `>= 1.5.16` Keychain guard) + official metered `gemini-api-key`/`agent-platform` overflow.
   - Sticky-first session affinity (SHA-256 `credential_pin`, zero PII), deterministic workspace/role/depth/family rules, sacred explicit `/agy use` pins, counter-scoped cooldowns (`counter:gemini` vs `counter:3p`), half-open single-probe recovery with TTL, visible overflow notices, and fail-closed defaults (zero Sybil pooling or hidden round-robin).
   - Zero-background-polling `OmpUsageProvider` + `CredentialRankingStrategy` backed by on-demand / lazy-TTL `agy usage --json` (handling the `1970-01-01T00:00:00Z` unstarted-window sentinel).

4. **Hardened `#1884`-Safe Subagent Concurrency & Turn Lifecycle**
   - One long-lived `agy acp` host per active profile (`--process-per-session` when HTTP MCP is attached) → immune to `antigravity-cli#1884` concurrent startup crash recovery.
   - All turn state keyed by `options.sessionId` (safe across OMP's worker-thread `ModelRegistry` mirror) with per-profile `maxInFlight` semaphore honoring `AbortSignal`.
   - Monotonic `toolsStartedCount > 0` no-replay guard, explicit `403 TOS_VIOLATION` classification (numeric OMP `errorId` via `AIError.classifyMessage`, never masked as `stop`, never rotated), exact `usage_update.used` → `contextTokens`, 12k clipped display cards, full `thinking.efforts` ladders (`low`/`medium`/`high`/`xhigh`), mandatory config re-apply after `session/resume`/`session/load`, and zero `session_before_compact` interference by default.

5. **Rendering Note to Verify Jointly with `#17950`**
   - `#17950` flagged that on `1.4.5`, auto-approved edits sometimes emitted diffs only on the permission echo under a different `toolCallId` than the execution frame (resolved by correlating `(kind, targetPath)`), and provider-executed cards needed result attachment at `message_end`. We are testing `1.5.22` live (which added multi-hunk edit diff previews) to confirm whether that correlation is still needed on `1.5.22+` and can fold it straight into `StepWriter` / OMP's shared provider-executed card renderer if so.

---

## Questions for Maintainers & `#17950` Contributors

1. Should we collaborate directly on top of `#17950` (`@Takalele`'s branch) to combine its OMP-native card rendering fixes with our `agy 1.5.22` host pool (`#1884`), 4 `authMethods`, `agy usage --json` `UsageProvider`, and compliant multi-profile router?
2. Should the upstream provider id reuse `antigravity` / `antigravity-cli` (replacing the retired implementation cleanly) or ship under `antigravity-acp`?
3. Would you prefer landing this as a clean 2-PR stack:
   - **PR 1**: Core `antigravity-acp` provider (`agy 1.5.22+`), KDL catalog (`providers/antigravity-acp.kdl`, `auth/antigravity-acp.kdl` — already passing OMP 19.4.1's `compileProviders`/`compileCascade`/`compileAuth`), and `UsageProvider` / `CredentialRankingStrategy`.
   - **PR 2**: Compliant multi-profile account router + `/agy` slash command integration (and optionally the 5-line `main.ts` extension `:effort` deferral fix).

Working reference implementation (`omp-antigravity-acp`) is already verified live on `omp 19.4.1` and `agy 1.5.22` (**259 passing contract/E2E tests, 2,491 assertions, 0 `tsc` errors, 0 `oxlint` warnings/errors**).
