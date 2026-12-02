# omp-antigravity-acp

**Google ToS §6-compliant native Agent Client Protocol (ACP) bridge and multi-profile account router for [`oh-my-pi` (`omp`)](https://github.com/can1357/oh-my-pi).**

`omp-antigravity-acp` runs immediately as a zero-dependency Bun/TypeScript extension for OMP `19.4.1+` and is structured for clean upstream submission to `can1357/oh-my-pi` (see [`upstream-omp/UPSTREAM_PR_GUIDE.md`](./upstream-omp/UPSTREAM_PR_GUIDE.md)).

> *Nota rápida em português:* esta extensão conecta o `omp` ao binário oficial `agy acp` em total conformidade com os Termos de Serviço §6 do Google Antigravity (revisão de 1º de dezembro de 2026), com suporte nativo a múltiplos perfis isolados (`default`, `work`, `personal`, overflow oficial por API key), esforço de raciocínio (`low`/`medium`/`high`/`xhigh`), concorrência real para subagentes e zero dependências externas.

---

## Key Features

- **100% Google ToS §6 Compliant (Dec 1, 2026)**
  - Spawns the user-installed, unmodified `agy acp` binary over JSON-RPC 2.0 stdio with `AGY_CLI_DISABLE_AUTO_UPDATE=true` and honest `clientInfo: { name: "oh-my-pi-antigravity", version }`.
  - Runs without `--agent` (1.00× standard quota; avoids the 4.00× custom-agent quota tax).
  - Never forwards OMP's raw `systemPrompt`, never rewrites/cloaks prompts, and never scrapes or refreshes Google OAuth tokens outside `agy`.
  - Keeps `agy`'s native coding tools primary (gated via ACP `session/request_permission` → OMP approval UI) and exposes only **additive** OMP tools over a per-session loopback HTTP MCP server (`127.0.0.1:0`, 256-bit bearer token, supporting both `MCP-Protocol-Version: 2025-11-25` and `2026-07-28`).
  - Explicitly classifies `403 TOS_VIOLATION` (including deceptive `end_turn` text notices) as terminal (`retryable: false, rotatable: false`) — never masked as `stop` and never rotated across profiles.

- **Native Multi-Profile Account Router**
  - **Zero-config default profile**: uses your existing `~/.gemini` sign-in out of the box.
  - **Isolated profiles**: optional named profiles (`work`, `personal`, `client-a`) with `0700`/`0600` isolated `--gemini-dir` / `--app-data-dir` directories and explicit macOS Keychain safety warnings.
  - **Official metered overflow**: opt-in fallback to official `gemini-api-key` (read from an env var, never stored on disk) or `agent-platform` (Vertex/ADC) with visible user notices and fail-closed defaults.
  - **Sticky-first continuity**: explicit `/agy use <id>` pins are sacred (fail-closed if unavailable), workspace/role/depth/family rules are deterministic, cooldowns are counter-scoped (`counter:gemini` vs `counter:3p`), and recovery uses half-open single-probe admission.
  - **On-demand quota**: integrates `agy usage --json` as an OMP `UsageProvider` with lazy-TTL coalescing and zero unattended background polling.

- **Battle-Tested OMP Operational Reliability**
  - `#1884`-immune per-profile `agy acp` host pool with `--process-per-session` and `options.sessionId`-keyed state for concurrent subagents across OMP's worker-thread `ModelRegistry` mirror.
  - Full effort ladders (`low`/`medium`/`high`/`xhigh`, `requiresEffort: true`) re-applied after every `session/resume` and `session/load`.
  - Monotonic `toolsStartedCount > 0` no-replay guard, exact `usage_update.used` → `contextTokens`, 12k clipped display cards, park-paused silence warnings (`inactivityTimeoutMin: 0` default), instant `AbortSignal` → `session/cancel`, and synchronous atomic `0600` session binding flushes for `omp -p` / `omp -c`.
  - Does **not** hook `session_before_compact` by default (preserving OMP async compaction for all providers).

---

## Quick Start (OMP 19.4.1+ Extension)

### Prerequisites

1. [Bun](https://bun.sh) `>= 1.3.0`
2. User-installed official Google Antigravity CLI (`agy` `>= 1.5.22`), signed in via `agy acp --login`.

### Load in OMP

Point OMP at the unique entry file (named `omp-antigravity-acp.ts` so it never collides with `src/entry.ts` extensions):

```bash
omp -e /path/to/omp-antigravity-acp/src/omp-extension/omp-antigravity-acp.ts \
    --model antigravity-native/gemini-4-neon --thinking xhigh \
    -p "Summarize this repository."
```

Or add the path to your OMP extensions configuration (`~/.omp/agent/config.yml`).

### Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `OMP_ANTIGRAVITY_PROVIDER_ID` | `antigravity-native` | Provider ID registered with OMP (avoids colliding with legacy `antigravity` / disabled `antigravity-cli`; set to `antigravity` when promoted). |
| `OMP_ANTIGRAVITY_API_ID` | `antigravity-native-acp` | Extension-owned API ID (must not collide with reserved built-in `antigravity-acp`). |
| `OMP_ANTIGRAVITY_BINARY` | `agy` | Path to the user-installed `agy` binary. |
| `OMP_ANTIGRAVITY_ROOT_DIR` | `~/.omp/agent/antigravity-acp` | Directory for `profiles.json`, `sessions.json`, router cooldown state, and isolated profiles (`0700`/`0600`). |
| `OMP_ANTIGRAVITY_APPROVAL_MODE` | `default` | Permission handling for native `agy` tools: `default`, `auto_edit`, or `yolo`. |
| `OMP_ANTIGRAVITY_NXT_POLICY` | *(auto if file exists)* | Set to `0` to disable optional `~/.omp/agent/billing-policy.json` auto-loading. |

> **CLI `--model prov/id:effort` note:** On OMP `19.4.1`, pass `--model antigravity-native/gemini-4-neon --thinking xhigh` until the 5-line deferral patch in [`upstream-omp/patches/main-ts-extension-effort-fix.md`](./upstream-omp/patches/main-ts-extension-effort-fix.md) is merged upstream. Subagent pins (`task.agentModelOverrides`) already support `:xhigh` directly.

---

## Slash Commands (`/agy` & `/antigravity`)

| Command | Description |
|---|---|
| `/agy accounts` | Show registered profiles (`id`, `label`, `kind`, `billingClass`, `storage`, `priority`, `reservePct`, cooldown status, active `*`). |
| `/agy login <id> [--isolated\|--default] [--method oauth-personal\|oauth-business\|gemini-api-key\|agent-platform]` | Register a profile and run official `agy acp --login` (includes macOS Keychain safety check). |
| `/agy logout <id> [--force]` | Safely remove an isolated profile directory (protects `default` unless `--force`). |
| `/agy use <id>` | Explicitly pin the current session to `<id>` (sacred sticky pin; fails closed if unavailable). |
| `/agy unpin` | Clear the explicit session pin and return to automatic routing rules. |
| `/agy status` | Display active profile, effective routing rule, warm ACP host pool stats, cooldowns, and step display mode. |
| `/agy quota [--refresh]` | Show on-demand Gemini & 3P `5h`/`weekly` quota buckets from `agy usage --json`. |
| `/agy routing [--bind-workspace <profileId>]` | Inspect effective routing rules for `cwd` or bind the current workspace to `<profileId>`. |
| `/agy steps <inline\|cards\|off>` | Toggle native ACP step trace display mode. |
| `/agy help` | Show command reference. |

---

## Architecture Overview

See [`DESIGN.md`](./DESIGN.md) for the full compliance matrix and module architecture:

```text
src/
├── core/                      # Zero-UI, pure Bun/TS engine (upstream PR target)
│   ├── types.ts               # Structural OMP + ACP + Router contracts
│   ├── compliance.ts          # ToS §6 guardrails, redaction, #2038 schema sanitizer
│   ├── process-cleanup.ts     # Detached PGID tracking & host-safe cleanup
│   ├── acp-client.ts          # JSON-RPC 2.0 ACP v1 stdio client
│   ├── acp-host-pool.ts       # #1884-safe per-profile host pool & semaphore
│   ├── profiles.ts            # Dual-mode profile registry & isolated env builder
│   ├── usage.ts               # On-demand `agy usage --json` + OmpUsageProvider
│   ├── account-router.ts      # Sticky-first, affinity-driven, fail-closed router
│   ├── mcp-bridge.ts          # Loopback Bun.serve Streamable HTTP MCP server
│   ├── context-sync.ts        # ToS-compliant delta context sync (3 MiB cap)
│   ├── models.ts              # Live `agy models` parser & effort-ladder catalog
│   ├── event-stream.ts        # Zero-dep OMP AssistantMessageEventStream
│   ├── step-writer.ts         # OMP event writer, 12k clipped cards, exact contextTokens
│   ├── session-store.ts       # Atomic synchronous 0600 session binding store
│   ├── engine.ts              # Main streamSimple turn orchestrator
│   └── index.ts               # Barrel export
├── omp-extension/             # Drop-in OMP 19.4.1+ extension
│   ├── omp-antigravity-acp.ts # Provider registration, UI approval/elicitation, status bar
│   ├── commands.ts            # `/agy` & `/antigravity` command suite
│   └── nxt-policy-adapter.ts  # Optional local RouterPolicyAdapter (zero upstream coupling)
└── upstream-omp/              # Upstream PR kit for can1357/oh-my-pi
    ├── providers/antigravity-acp.kdl
    ├── auth/antigravity-acp.kdl
    ├── patches/main-ts-extension-effort-fix.md
    ├── DISCORD_PROPOSAL.md
    └── UPSTREAM_PR_GUIDE.md
```

---

## Development & Verification

```bash
bun run typecheck
bun test
bun run check
```

Compliance invariants (forbidden flags, honest `clientInfo`, `AGY_CLI_DISABLE_AUTO_UPDATE="true"`, core-tool MCP exclusion, zero `systemPrompt` leakage, terminal `403 TOS_VIOLATION` classification, secret redaction, and forbidden symbol scans across `src/`) are enforced automatically in [`test/compliance.test.ts`](./test/compliance.test.ts).

## License

MIT
