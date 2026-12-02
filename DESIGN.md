# OMP Native Antigravity ACP Bridge & Account Router — Architecture & Compliance Design

## 1. Mission & Positioning

`omp-antigravity-acp` is a clean-room, zero-dependency Bun/TypeScript Agent Client Protocol (ACP) bridge and multi-profile account router built specifically for **`oh-my-pi` (`omp`)** — loadable immediately as a native OMP extension (19.4.1+) and architected for upstream submission to `can1357/oh-my-pi`.

It synthesizes every hard-won operational lesson from real-world OMP + `agy` usage while strictly complying with **Google Antigravity Additional Terms of Service §6 (revised Dec 1, 2026)** and **`oh-my-pi`'s engineering & contribution standards**.

---

## 2. Non-Negotiable Google ToS §6 Compliance Invariants (GREEN Matrix)

Every invariant below is enforced structurally in `src/core/compliance.ts` and verified by automated tests in `test/compliance.test.ts`:

| Area | Enforced Contract | Explicitly Forbidden (RED — Never Built) |
|---|---|---|
| **Runtime & Transport** | Spawn user-installed, unmodified `agy acp` (resolved via `realpath`, `AGY_CLI_DISABLE_AUTO_UPDATE=true`) over JSON-RPC 2.0 stdio. | Bundling/modifying `agy`, calling private local server APIs or polling internal SQLite protobuf DBs, passing `--override_user_agent_name` or `--cloud_code_endpoint`. |
| **Client Identity** | Always send honest `clientInfo: { name: "oh-my-pi-antigravity", version }` on ACP `initialize`. | Spoofing `clientInfo.name` (e.g. `"zed"`/`"jetbrains"`), omitting `clientInfo`. |
| **System Prompt & Agent Integrity** | Run default `agy acp` (zero `--agent` carrier → 1.00× standard quota, zero 4.00× tax). Let `agy` own its system prompt and natively read workspace `AGENTS.md`/`GEMINI.md`. Pass only genuine user turns, images, subagent task briefs, and truthful cross-provider/compaction deltas via ACP `session/prompt` (`text`, `image`, `resource`/`embeddedContext`). | Injecting OMP's `system-prompt.md` / identity (`"You are omp's trusted coding assistant"`), prompt cloaking/scrubbing/perturbation (`carrierScrubInfo`, `prompt-cloak`), stripping `agy`'s built-in tools (`tools: []`), or smuggling rejected harness prompts. |
| **Tool Execution** | Keep `agy`'s built-in coding tools primary and gate them via ACP `session/request_permission` mapped natively to OMP approval UI. Expose **only additive** OMP tools (custom user extensions, skills, `/plan` helpers) via per-session loopback ACP `mcpServers[]`. `AskAntigravity` cross-model delegation stays OFF. | Mirroring core coding builtins (`read`/`edit`/`write`/`bash`) over MCP with `TOOL_PRIORITY_NOTE` steering `agy` away from native tools; mutating `~/.gemini/config/mcp_config.json`; passing fake bridge dirs via `--add-dir` (CWD hijacking); PreToolUse double-prompting. |
| **Auth & Credentials** | `agy` exclusively owns all OAuth sign-in & refresh (`agy acp --login`, ACP `authenticate`: `oauth-personal`, `oauth-business`, `gemini-api-key`, `agent-platform`, `auth/logout`). Store only non-secret profile metadata and SHA-256 `credential_pin` hashes on disk (`0600`). | Reading/copying/replaying `antigravity-oauth-token`, `jetski-standalone-oauth-token`, `acp_token.json`, or OS keyring; embedding Google OAuth client IDs/secrets; calling `oauth2.googleapis.com/token` or `v1internal` directly. |
| **Account Routing** | Single-user legitimate multi-profile separation (`default` ~/.gemini zero-config + named `isolated` profiles like `work`/`personal`/`client-a` + official metered `gemini-api-key`/`agent-platform` overflow). Deterministic workspace/role/depth/family affinity, sticky session continuity, sacred explicit `/agy use` pins, counter-scoped cooldowns (`counter:gemini` vs `counter:3p`), respectful backoff honoring `reset_time`, half-open single-probe recovery, explicit opt-in overflow with visible user notice, fail-closed defaults. | Hidden Sybil consumer-account pooling/round-robin to evade 5h/weekly rate limits; sharing/reselling credentials across users; zero-backoff retry storms; silent billing jumps to paid APIs; unattended background polling of `agy usage --json`. |
| **Error Semantics** | Classify `403 TOS_VIOLATION` / suspension notices as non-retryable, non-rotatable terminal errors (NEVER masked as `stopReason: "stop"`). Classify `429` / `RESOURCE_EXHAUSTED` / `end_turn` quota notices into counter-scoped cooldowns. Never auto-retry after any tool has started (`toolsStartedCount > 0`). | Masking ToS errors as normal assistant text; rotating accounts on ToS violations; replaying prompts after side-effecting tools ran. |

---

## 3. Core Architecture & Module Map

```
src/
├── core/                      # Zero-UI, pure Bun/TS engine (upstream PR target for packages/ai/src/providers/)
│   ├── types.ts               # Shared contracts across transport, router, MCP, context, engine, extension
│   ├── compliance.ts          # Structural ToS guardrails, redaction, sanitizers, frame bounds, enum cleanup
│   ├── process-cleanup.ts     # Detached PGID tracking & host-aware signal/exit cleanup
│   ├── acp-client.ts          # JSON-RPC 2.0 ACP v1 stdio client (32 MiB/3 MiB guards, noise filter, cancel)
│   ├── acp-host-pool.ts       # #1884-safe per-profile host pool, sessionId keying, maxInFlight semaphore
│   ├── profiles.ts            # Dual-mode profile registry (default ~/.gemini + 0700 isolated profiles + macOS guard)
│   ├── usage.ts               # On-demand/lazy-TTL `agy usage --json` + OMP UsageProvider + CredentialRankingStrategy
│   ├── account-router.ts      # Sticky-first, affinity-driven, fail-closed Account Router + RouterPolicyAdapter
│   ├── mcp-bridge.ts          # Zero-dep Bun.serve loopback Streamable HTTP MCP (additive tools + early-ack poll)
│   ├── context-sync.ts        # Compliant delta context sync (FNV-1a dedup, 3 MiB cap, images, developer reminders)
│   ├── models.ts              # Live `agy models` parser + effort-ladder grouping + static fallback catalog
│   ├── event-stream.ts        # Zero-dep OMP-compatible AssistantMessageEventStream + injectable factory
│   ├── step-writer.ts         # OMP StepWriter (thinking/text/toolcall_delta, 12k clipped cards, exact contextTokens)
│   ├── session-store.ts       # Atomic synchronous 0600 session binding store (fast omp -p / omp -c durability)
│   ├── engine.ts              # Main streamSimple orchestrator (zero side-effect replay, 1x 401 guard, approvals)
│   └── index.ts               # Barrel export (`export * from`)
├── omp-extension/             # Immediate drop-in OMP 19.4.1+ extension (zero @earendil-works/pi-tui deps)
│   ├── omp-antigravity-acp.ts # Unique entry filename: registerProvider, UsageProvider, UI approval/elicitation hooks
│   ├── commands.ts            # `/agy` & `/antigravity` command suite (accounts/login/logout/use/status/quota/routing/steps)
│   └── nxt-policy-adapter.ts  # Optional local RouterPolicyAdapter for NXT billing/subagent policies
└── upstream-omp/              # Ready-to-PR artifacts for `can1357/oh-my-pi`
    ├── providers/antigravity-acp.kdl
    ├── auth/antigravity-acp.kdl
    ├── patches/main-ts-extension-effort-fix.md
    ├── DISCORD_PROPOSAL.md
    └── UPSTREAM_PR_GUIDE.md
```

---

## 4. Key Hard-Won Operational Solutions Built In

1. **`#1884` / `#1872` Split-Brain Immunity**: One long-lived `agy acp` host per active profile (using `--process-per-session` when HTTP `mcpServers[]` are attached) eliminates concurrent startup crash-recovery against shared `conversations/`.
2. **True Subagent & Worker-Thread Concurrency**: Keyed by `options.sessionId` (plain string crossing OMP's `model-registry-mirror` worker bridge), never a single serialized global `#queueTail` and never relying on `providerSessionState` Map crossing threads.
3. **Full Effort & Thinking Fidelity (`low`/`medium`/`high`/`xhigh`/`max`)**: Every reasoning model declares explicit `thinking: { mode: "effort", efforts, defaultLevel, requiresEffort: true }`; re-applies `model`, `thought_level`, and `mode` after every `session/resume` and `session/load`.
4. **Zero Side-Effect Replay**: Monotonic `toolsStartedCount > 0` guard forbids any prompt retry once any tool call begins.
5. **No Phantom Compaction & No Async Compaction Breakage**: Exact `usage_update.used` populates `usage.contextTokens`; native display cards clip at 12k chars (head + tail); `session_before_compact` is NOT registered by default (preserving OMP async compaction for all providers).
6. **Silent Long-Work Survival**: `inactivityTimeoutMin: 0` default (non-fatal 10m silence warning, park-paused deadlines during permission dialogs & parked MCP calls, instant `AbortSignal` → `session/cancel`).
7. **Zero MCP Protocol Drift & `#2038` Immunity**: Custom zero-dep `Bun.serve` MCP server handles both `2025-11-25` and `2026-07-28` cleanly, strips `null`/`""` from `enum` schemas, uses 256-bit bearer tokens on `127.0.0.1:0`, and escalates long tool calls via `bridge_poll_result` before `agy`'s 180s timeout.
8. **Fast `omp -p` / `omp -c` Durability**: Atomic `0600` temp+rename synchronous session binding flush on turn settlement.
