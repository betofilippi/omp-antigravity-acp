# Upstream PR Guide (`can1357/oh-my-pi`)

This guide maps `omp-antigravity-acp`'s zero-dependency core engine (`src/core/*`) and catalog rules (`upstream-omp/*`) directly into `can1357/oh-my-pi`'s monorepo layout, following `CONTRIBUTING.md`, `AGENTS.md`, `docs/adding-a-provider.md`, and coordinating with the active [`Discussion #17950`](https://github.com/can1357/oh-my-pi/discussions/17950) compliance track highlighted by Google dev Rody Davis (Dec 1, 2026).

> **Prerequisite (`CONTRIBUTING.md`):** Align on [oh-my-pi Discord](https://discord.gg/4NMW9cdXZa) and [Discussion #17950](https://github.com/can1357/oh-my-pi/discussions/17950) using [upstream-omp/DISCORD_PROPOSAL.md](./DISCORD_PROPOSAL.md) **before** opening a PR, and do **not** open a GitHub issue for work you plan to PR.

---

## 0. Coordination Map with Existing Upstream Activity

Before cutting PR branches, coordinate with these active threads so work stays additive and non-duplicative:

- **[Discussion #17950](https://github.com/can1357/oh-my-pi/discussions/17950)** (`@Takalele`, branch `feat/antigravity-acp-compliance`, updated Nov 30, 2026, highlighted on X by Google dev Rody Davis on Dec 1, 2026; no upstream PR opened yet):
  - Shares the exact same Dec 1, 2026 ToS §6 compliance posture (unmodified ACP binary, zero OAuth token proxying, honest `clientInfo`, `agy` owns native tools & sign-in).
  - Contributes OMP-side rendering fixes for server-executed tool cards (attaching results at `message_end` and correlating permission-echo edit diffs by `(kind, targetPath)` when auto-approved execution switches `toolCallId`). Verify during live `agy 1.5.22` tests whether `1.5.22`'s multi-hunk diff previews still exhibit that split ID and integrate the correlation into `StepWriter` if reproduced.
  - Our implementation adds: built-in `agy 1.5.22 acp` (no external `.par`), relative `--app-data-dir antigravity-cli`, interactive `stdin` code delivery for `agy acp --login`, `#1884` single-host-per-profile concurrency, `#2038` MCP enum sanitization, all 4 official `authMethods`, `agy usage --json` `UsageProvider` + `CredentialRankingStrategy`, full `thinking.efforts` ladders (`low`/`medium`/`high`/`xhigh`), additive-only loopback MCP, and the compliant multi-profile router.
- **Related open PRs to avoid duplicating**: `#19414` (`agy /usage`), `#19427` (host pooling), `#21239` (subagent delegation to `agy`), `#21240` (`omp stats` ingestion).

---

## 1. Exact File Mapping

| `omp-antigravity-acp` Source | `can1357/oh-my-pi` Target | Notes |
|---|---|---|
| `upstream-omp/providers/antigravity-acp.kdl` | `packages/catalog/src/compat/rules/providers/antigravity-acp.kdl` | Already verified against OMP 19.4.1's `compileProviders` & `compileCascade`. Run `bun run gen:compat && bun run gen:models`; never hand-edit generated JSON. |
| `upstream-omp/auth/antigravity-acp.kdl` | `packages/catalog/src/compat/rules/auth/antigravity-acp.kdl` | Already verified against OMP 19.4.1's `compileAuth`. Register ordering in `packages/catalog/src/compat/rules/auth/_order.kdl`. |
| `src/core/compliance.ts` | `packages/ai/src/providers/antigravity-acp/compliance.ts` | Structural ToS §6 guardrails, secret redaction, `#2038` schema sanitizer. |
| `src/core/process-cleanup.ts` | `packages/ai/src/providers/antigravity-acp/process-cleanup.ts` | Detached PGID lifecycle and host-safe signal handlers. |
| `src/core/acp-client.ts` | `packages/ai/src/providers/antigravity-acp/acp-client.ts` | JSON-RPC 2.0 ACP v1 stdio client (or adapt `@oh-my-pi/pi-utils/acp` where shared). |
| `src/core/acp-host-pool.ts` | `packages/ai/src/providers/antigravity-acp/acp-host-pool.ts` | `#1884`-safe per-profile host pool, `sessionId` keying, `maxInFlight` semaphore, `evictProfile`. |
| `src/core/profiles.ts` | `packages/ai/src/providers/antigravity-acp/profiles.ts` | Dual-mode profile registry (`default` `~/.gemini` + `0700` isolated profiles with relative `--app-data-dir antigravity-cli`, interactive `agy acp --login` stdin code flow, macOS Keychain guard). |
| `src/core/account-router.ts` | `packages/ai/src/providers/antigravity-acp/account-router.ts` | Sticky-first, affinity-driven, fail-closed router (`RouterPolicyAdapter` stays generic; do **not** upstream `nxt-policy-adapter.ts`). |
| `src/core/mcp-bridge.ts` | `packages/ai/src/providers/antigravity-acp/mcp-bridge.ts` | Loopback `Bun.serve` Streamable HTTP MCP server for strictly additive tools only (`NATIVE_AGY_CORE_TOOLS` excluded). |
| `src/core/context-sync.ts` | `packages/ai/src/providers/antigravity-acp/context-sync.ts` | ToS-compliant delta sync (FNV-1a dedup, 3 MiB outbound cap incl. oversized image handling, developer reminders). |
| `src/core/models.ts` | `packages/ai/src/providers/antigravity-acp/models.ts` | Live `agy models` parser (with `#inFlight` coalescing) + KDL-backed effort resolver (remove local `-teste` suffix helper if unneeded upstream). |
| `src/core/step-writer.ts` | `packages/ai/src/providers/antigravity-acp/step-writer.ts` | Uses OMP's `AssistantMessageEventStream` + numeric `AIError.classifyMessage` / `AIError.markModelScopedLimit` / `applyFinalizeResult` (never string `errorId`). |
| `src/core/session-store.ts` | `packages/ai/src/providers/antigravity-acp/session-store.ts` | Atomic `0600` synchronous flush for fast `omp -p` / `omp -c` durability. |
| `src/core/engine.ts` | `packages/ai/src/providers/antigravity-acp/engine.ts` | Main `streamSimpleAntigravityAcp` entrypoint (zero replay once `toolsStartedCount > 0`, 2s shutdown budget). |
| `src/core/usage.ts` | `packages/ai/src/usage/antigravity-acp.ts` | Register `antigravityAcpUsageProvider` & `antigravityAcpRankingStrategy` in `packages/ai/src/usage/registry.ts`. |
| `src/omp-extension/commands.ts` | `packages/coding-agent/src/slash-commands/agy.ts` (optional PR 2) | Wire `/agy` into built-in slash commands or keep as optional bundled extension. |
| `upstream-omp/patches/main-ts-extension-effort-fix.md` | `packages/coding-agent/src/main.ts` | Independent small PR allowing `--model <ext-provider>/<id>:<effort>` deferral. |

### Wire-Up Points in `packages/ai` & `packages/catalog`

1. **`packages/ai/src/types.ts`**: Add `"antigravity-acp"` to `KnownApi` (if not reusing existing id) and `ApiOptionsMap`.
2. **`packages/ai/src/providers/register-builtins.ts`**: Register lazy loader using a static string-literal `import("./antigravity-acp/engine.ts")` inside `createLazyProviderStream` (required by `Bun.build`).
3. **`packages/ai/src/stream.ts`**: Wire `mapOptionsForApi` for `antigravity-acp` (mapping `options.reasoning` directly without dropping `xhigh` or `requiresEffort`).
4. **`packages/ai/src/usage/registry.ts`**: Add `antigravityAcpUsageProvider` to `DEFAULT_USAGE_PROVIDERS` and `"antigravity-acp"` → `antigravityAcpRankingStrategy` to `DEFAULT_RANKING_STRATEGIES`.
5. **`packages/ai/src/registry/hooks/custom.ts`**: Register the `"antigravity-acp"` `CUSTOM_LOGIN_HOOKS` / `CUSTOM_SIGN_OUT_HOOKS` calling `agy acp --login` / `auth/logout` with zero token scraping.
6. **`packages/catalog/src/provider-models/descriptors.ts`**: Register live `agy models` discovery factory alongside static KDL seed rows.
7. **`CHANGELOG.md`**: Add concise entries under `## [Unreleased]` in `packages/ai/CHANGELOG.md`, `packages/catalog/CHANGELOG.md`, and `packages/coding-agent/CHANGELOG.md`.

### What Stays Local (Do NOT Upstream)

- `src/omp-extension/nxt-policy-adapter.ts` — NXT-specific `billing-policy.json` / `subagent-model-policy.json` adapter; stays completely outside upstream OMP (upstream only keeps the generic `RouterPolicyAdapter` interface).
- `src/core/event-stream.ts` — Standalone extension polyfill; upstream uses `@oh-my-pi/pi-ai`'s native `AssistantMessageEventStream` directly.
- Side-by-side test labeling (`testModelTag` / `-teste` suffix / `🧪` badge) in `src/omp-extension/omp-antigravity-acp.ts` — strictly for local side-by-side testing while legacy `pi-antigravity-bridge` is still installed.

---

## 2. Pre-PR Engineering & Compliance Checklist

Current standalone baseline verified on `omp 19.4.1` + `agy 1.5.22`: **153 pass / 0 fail (1,415 assertions across 14 files), `tsc --noEmit` 0 errors, `oxlint src test` 0 warnings / 0 errors, KDL compilers PASS**.

Before opening any PR on `can1357/oh-my-pi`:

- [ ] **Prior Discord + `#17950` alignment** completed in `discord.gg/4NMW9cdXZa` and `can1357/oh-my-pi/discussions/17950` (no duplicate GitHub issue opened).
- [ ] **Catalog compiled cleanly**:
  ```bash
  bun run gen:compat
  bun run gen:models
  ```
- [ ] **Zero lint/typecheck errors**:
  ```bash
  bun run check
  ```
- [ ] **Full test suite green** (no `mock.module()`, no source-grep assertions in upstream tests, `__saveDirsForTests()` used where touching dirs):
  ```bash
  bun run test
  ```
- [ ] **Code style verified (`AGENTS.md`)**:
  - Zero `any`, zero `ReturnType<>`, ES `#private` fields, `Promise.withResolvers()`.
  - Zero `console.*` in shared/TUI code (use OMP `logger` + `replaceTabs` / `truncateToWidth`).
  - Zero hardcoded Google OAuth client IDs/secrets, zero prompt rewriting/cloaking, zero `SSH_TTY` hacks for default profile, relative `--app-data-dir antigravity-cli`.
- [ ] **Human-written PR explanation & live E2E verification (`CONTRIBUTING.md`)**:
  - Include at least one sentence written in your own words explaining what changed and why.
  - Run and report exact live E2E verification scenarios:
    1. `omp --model antigravity-acp/gemini-4-neon:xhigh -p "Reply with PONG"` (streaming thinking + text + exact `contextTokens`, exit 0).
    2. `omp -c -p "Repeat your previous reply"` (resumes persisted session binding via `session/resume` and re-applies `model` + `thought_level`).
    3. Interactive `omp`: Shift+Tab cycles `low → medium → high → xhigh` on `gemini-4-neon` (no bogus `off`), `/usage` displays Gemini & 3P 5h/weekly buckets, native `agy` file edit triggers OMP `approve` dialog and renders clean edit diff (confirming whether `#17950`'s permission-echo diff correlation is still needed on `1.5.22`), Esc cancels cleanly via `session/cancel`.
    4. Parallel subagents (`taskDepth > 0`) run concurrently without `#1884` crash recovery or starving foreground turns.
    5. Isolated second-account Google login via `/agy login <profile> --isolated` completes official `agy acp --login` interactively and isolates auth cleanly from `~/.gemini`.
