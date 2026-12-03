# omp-antigravity-acp

**Google ToS §6-compliant native Agent Client Protocol (ACP) bridge, universal Antigravity capability gateway, and multi-profile account router for [`oh-my-pi` (`omp`)](https://github.com/can1357/oh-my-pi).**

`omp-antigravity-acp` runs immediately as a zero-dependency Bun/TypeScript extension for OMP `19.4.1+` against the official Google Antigravity CLI (`agy 1.5.22+`).

> *Nota rápida em português:* esta extensão conecta o `omp` ao binário oficial `agy acp` em conformidade com os Termos de Serviço §6 do Google Antigravity (revisão de 1º de dezembro de 2026), com suporte nativo a múltiplos perfis isolados, geração de imagem (`@image`), busca Google (`@web`), inspeção de mídia/áudio/vídeo, pesquisa/workflows/navegador delegados para todos os modelos do `omp`, live steering no meio do turno, esforço de raciocínio (`low`/`medium`/`high`/`xhigh`), concorrência real para subagentes e zero dependências externas.

---

## Key Features

- **100% Google ToS §6 Compliant (Dec 1, 2026)**
  - Spawns the user-installed, unmodified `agy acp` binary over JSON-RPC 2.0 stdio with `AGY_CLI_DISABLE_AUTO_UPDATE="true"` and honest `clientInfo: { name: "oh-my-pi-antigravity", version }`.
  - Runs without `--agent` (1.00× standard quota; avoids the 4.00× custom-agent quota tax).
  - Never forwards OMP's raw `context.systemPrompt`, structurally blocks outbound `_meta.antigravity.systemPrompt`, never rewrites/cloaks user prompts, never mutates `~/.gemini/config/mcp_config.json`, and never scrapes or refreshes Google OAuth tokens outside `agy`.
  - Keeps `agy`'s native coding tools primary (gated via ACP `session/request_permission` → OMP approval UI with multi-hunk diff previews & folder/target grants, plus `elicitation/create` → HTML-escaped `declinableFormDialog` / `askDialog`).
  - Exposes only **additive** OMP tools over a per-session loopback Streamable HTTP MCP server (`127.0.0.1:0`, 256-bit bearer token, `MCP-Protocol-Version: 2025-11-25` & `2026-07-28`, `#2038` schema sanitization, `ImageContent` forwarding, `notifications/cancelled`, and early-ack `bridge_poll_result`).
  - Classifies `403 TOS_VIOLATION` (direct and deceptive `end_turn` text) as strictly terminal (`retryable: false, rotatable: false`) — never masked as `stop` and never rotated.

- **Universal Antigravity Capabilities for ALL OMP Models**
  - **`@image` (`generate_image`):** registers `antigravity-image-generator` (`kind: "image"`, `api: "google-generative-ai"`) so any OMP model can generate and edit images via `agy`'s native image generator.
  - **`@web` (`web_search`):** registers `google` (`kind: "search"`, `api: "web-search"`) backed by `agy`'s Google Search grounding (`mode: "default"`, site/exclusion filters, authoritative query capture).
  - **Discoverable tools for every model:** `antigravity_inspect_media` (audio `.mp3`/`.wav`/`.ogg`/`.m4a`/`.flac`, video, PDF, images, with automatic lightweight audio/video read nudge), `antigravity_research`, `antigravity_workflow`, and `antigravity_browser` (fail-closed headless, anti-CAPTCHA guardrail, self-recursion blocked).

- **Native Multi-Profile Account Router**
  - **Zero-config default profile:** uses your existing `~/.gemini` sign-in out of the box.
  - **Isolated profiles:** optional named profiles (`work`, `personal`, `client-a`) with `0700`/`0600` isolated `--gemini-dir` / relative `--app-data-dir antigravity-cli`, interactive stdin OAuth login, and explicit macOS Keychain safety guard.
  - **All 4 official auth methods:** `oauth-personal`, `oauth-business`, `gemini-api-key` (from env var, never stored on disk), and `agent-platform` (Vertex AI / ADC).
  - **Sticky-first & model-aware routing:** sacred explicit `/agy use <id>` pins, deterministic workspace/role/depth/family rules, per-model daily-cap cooldowns (`model:<id>` with `errorModelScoped` propagation) separate from family counters (`counter:gemini` vs `counter:3p`), half-open single-probe recovery, multi-process atomic state merge, and optional metered spend tracking.
  - **On-demand quota & credits:** integrates `agy usage --json` as an OMP `UsageProvider` + `CredentialRankingStrategy` with lazy-TTL coalescing, auto-heal on quota recovery, and on-demand `/credits` inspection (zero background polling).

- **Battle-Tested OMP Operational Reliability**
  - **Mid-turn live steering:** wires OMP `options.liveSteering` onto `agy 1.5.22`'s native ACP `session/prompt` handoff (`id1 → id2` with combined usage and clean abort handling).
  - **`#1884`-immune host pool:** one long-lived `agy acp` process per profile with `--process-per-session`, `options.sessionId`-keyed concurrent subagent multiplexing, and bounded `session/close` cleanup on ephemeral/subagent turns.
  - **Canonical ACP v1 modes & full effort ladders:** `default`, `accept-edits`, `auto`, `plan` (with graceful alias & Enterprise fallback), `low`/`medium`/`high`/`xhigh` re-applied after every `session/resume` / `session/load`, `disableReasoning`/`minimizeEffort` clamping, and Orchestrator + custom model discovery (`agy --output-format json models` + warm ACP sync).
  - **Context & session resilience:** FNV-1a delta sync with prune-tolerant ledger (`prunedAt` tolerance for OMP tool-result pruning), `resource_link` prompt blocks, `nativeFileOps` tracking, exact `usage_update.used` → `contextTokens`, live working status + `"antigravity-plan"` widget, park-paused silence warnings, instant `AbortSignal` → `session/cancel`, and synchronous atomic `0600` `sessions.json` persistence (skipping ephemeral and `:side:` keys).
  - Does **not** hook `session_before_compact` by default (opt-in only via `OMP_ANTIGRAVITY_COMPACT_HOOK=1`).

---

## Quick Start (OMP 19.4.1+ Extension)

### Prerequisites

1. [Bun](https://bun.sh) `>= 1.3.0`
2. Official Google Antigravity CLI (`agy` `>= 1.5.22`), signed in via `agy acp --login`.

### Install & Load in OMP

```bash
git clone https://github.com/betofilippi/omp-antigravity-acp.git
ln -s "$(pwd)/omp-antigravity-acp/src/omp-extension/omp-antigravity-acp.ts" \
  ~/.omp/agent/extensions/omp-antigravity-acp.ts
```

Or pass it directly with `-e`:

```bash
omp -e ./omp-antigravity-acp/src/omp-extension/omp-antigravity-acp.ts \
    --model antigravity-native/gemini-4-neon --thinking xhigh \
    -p "Summarize this repository."
```

To enable universal `@image` and `@web` roles for all OMP models, point `modelRoles` in `~/.omp/agent/config.yml`:

```yaml
modelRoles:
  image: antigravity-native/antigravity-image-generator
  web: antigravity-native/google
```

### Environment Variables & CLI Flags

| Variable / Flag | Default | Purpose |
|---|---|---|
| `OMP_ANTIGRAVITY_PROVIDER_ID` | `antigravity-native` | Provider ID registered with OMP (set to `antigravity` when promoting as primary). |
| `OMP_ANTIGRAVITY_API_ID` | `antigravity-native-acp` | Extension-owned API ID (avoids colliding with built-in `antigravity-acp`). |
| `OMP_ANTIGRAVITY_BINARY` | `agy` | Path to the user-installed `agy` binary. |
| `OMP_ANTIGRAVITY_ROOT_DIR` | `~/.omp/agent/antigravity-acp` | Directory for `profiles.json`, `sessions.json`, `router-state.json`, and isolated profiles (`0700`/`0600`). |
| `OMP_ANTIGRAVITY_APPROVAL_MODE` | `default` | Permission handling for native `agy` tools (`default`, `accept-edits`, `auto`, `plan`; legacy `auto_edit`/`yolo` normalized). |
| `OMP_ANTIGRAVITY_TEST_TAG` | *(auto when side-by-side)* | Set `0` to disable `-teste` / `🧪` side-by-side test labeling, or `1` to force it. |
| `OMP_ANTIGRAVITY_NXT_POLICY` | *(auto if file exists)* | Set `0` to disable optional `~/.omp/agent/billing-policy.json` auto-loading. |
| `--agy-profile`, `--agy-mode`, `--agy-sandbox` | *(unset)* | Optional OMP extension CLI flags (`Alt+G` opens the interactive `/agy panel`). |

---

## Slash Commands (`/agy` & `/antigravity`)

| Command | Description |
|---|---|
| `/agy panel` *(or `Alt+G`)* | Open interactive zero-dep Antigravity control panel (`profiles`, `mode`, `quota`, `conversations`, `doctor`). |
| `/agy accounts` | List profiles (`id`, `label`, `kind`, `billingClass`, `storage`, `priority`, `reservePct`, cooldowns, active `*`). |
| `/agy login <id> [--isolated\|--default] [--method oauth-personal\|oauth-business\|gemini-api-key\|agent-platform]` | Register and authenticate a profile via official `agy acp --login`, env API key, or Vertex ADC. |
| `/agy logout <id> [--revoke] [--force]` | Optionally call ACP `auth/logout`, evict live host, and clean up an isolated profile. |
| `/agy use <id>` / `/agy unpin` | Explicitly pin the current session to `<id>` (sacred sticky pin) or clear the pin. |
| `/agy mode [default\|accept-edits\|auto\|plan]` | Inspect or switch canonical ACP session execution mode. |
| `/agy models [--refresh]` | List chat + `@image`/`@web` models (with live `agy --output-format json models` discovery). |
| `/agy cmd <name> [args]` | Run dynamically advertised `agy` ACP commands/skills with autocomplete & quota-heavy confirmation gate. |
| `/agy conversations [list\|attach\|close\|compact\|clean]` | Manage `agy` conversations (`compact`/`clean` enforce `--dry-run` by default). |
| `/agy doctor [--prune] [--credits]` | Read-only health report (permissions, tier, MCP advisory, `remote-control` status, logs, optional prune/credits). |
| `/agy profile <id> ...` | Tune profile settings (`enable`/`disable`, priority, reserve, budget, sandbox, telemetry). |
| `/agy routing [...]` | Inspect effective routing rules, bind/unbind workspaces, and manage opt-in overflow rules. |
| `/agy quota [--refresh]` | Show on-demand Gemini & 3P `5h`/`weekly` quota buckets from `agy usage --json`. |
| `/agy status [--verbose]` | Show active profile, mode, tier, warm pool stats, cooldowns, and redacted telemetry ring-buffer. |
| `/agy steps <inline\|cards\|off>` / `/agy silence <min\|off>` | Configure native ACP step cards and park-paused silence warnings. |
| `/agy image` / `/agy media` / `/agy research` | Direct slash shortcuts to universal Antigravity capabilities. |

---

## Architecture Overview

See [`DESIGN.md`](./DESIGN.md) for the compliance matrix and module layout:

```text
src/
├── core/                      # Zero-UI, pure Bun/TS engine
│   ├── types.ts               # Structural OMP + ACP + Router + Capability contracts
│   ├── compliance.ts          # ToS §6 guardrails, redaction, model-scoped 429 classifier, #2038 sanitizer
│   ├── process-cleanup.ts     # Detached PGID tracking & host-safe cleanup
│   ├── acp-client.ts          # JSON-RPC 2.0 ACP v1 stdio client (live steering, $/cancel_request, tier meta)
│   ├── acp-host-pool.ts       # #1884-safe per-profile host pool, semaphore, command/info buffering
│   ├── profiles.ts            # Dual-mode profile registry, Vertex/ADC + API key env, conversations/doctor helpers
│   ├── usage.ts               # On-demand `agy usage --json`, `/credits`, OmpUsageProvider & auto-heal
│   ├── account-router.ts      # Sticky-first, model- & counter-scoped, multi-process fail-closed router
│   ├── mcp-bridge.ts          # Loopback Bun.serve Streamable HTTP MCP server (ImageContent, cancellations)
│   ├── context-sync.ts        # ToS-compliant delta sync (prunedAt ledger, resource_link, 3 MiB cap)
│   ├── models.ts              # Live `agy --output-format json models` parser, Orchestrators, effort ladders
│   ├── event-stream.ts        # Zero-dep OMP AssistantMessageEventStream
│   ├── step-writer.ts         # OMP event writer, 12k clipped cards, errorModelScoped, exact contextTokens
│   ├── session-store.ts       # Atomic synchronous 0600 session binding store (multi-process merge)
│   ├── capabilities.ts        # Universal @image, @web, media, research, workflow, browser & JSON schema
│   ├── engine.ts              # Main streamSimple turn orchestrator (mid-turn steering, parked MCP)
│   └── index.ts               # Barrel export
├── omp-extension/             # Drop-in OMP 19.4.1+ extension
│   ├── omp-antigravity-acp.ts # Provider registration, UI dialogs, live widgets, flags, shortcuts
│   ├── tools.ts               # Discoverable antigravity_* tools & zero-dep ExtensionRows renderers
│   ├── commands.ts            # `/agy` & `/antigravity` command suite + interactive panel
│   └── nxt-policy-adapter.ts  # Optional local RouterPolicyAdapter + MeteredSpendTracker (opt-in)
└── upstream-omp/              # Reference KDL catalog & upstream alignment notes for can1357/oh-my-pi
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

Current verified baseline on `omp 19.4.1` + `agy 1.5.22`: **259 passing tests, 0 failures (2,491 assertions across 17 test files)**, `0` TypeScript errors, `0` `oxlint` warnings/errors, and zero external runtime dependencies.

Compliance invariants (forbidden flags, honest `clientInfo`, `AGY_CLI_DISABLE_AUTO_UPDATE="true"`, outbound `_meta.antigravity.systemPrompt` blocking, core-tool & self-recursion MCP exclusion, zero `systemPrompt` leakage, terminal `403 TOS_VIOLATION`, secret redaction, and forbidden symbol scans across `src/`) are enforced automatically in [`test/compliance.test.ts`](./test/compliance.test.ts).

## License

[MIT](./LICENSE)
