/**
 * Structural Google Antigravity ToS §6 (Dec 1, 2026) compliance guardrails,
 * error classifiers, secret redaction, schema sanitization (#2038), and
 * frame/card bounds shared across all modules.
 */

import * as crypto from "node:crypto";
import type {
	AcpClientInfo,
	ClassifiedError,
	ModelFamily,
} from "./types.ts";

// ============================================================================
// Canonical Compliance Constants
// ============================================================================

export const BRIDGE_CLIENT_INFO: Readonly<AcpClientInfo> = Object.freeze({
	name: "oh-my-pi-antigravity",
	version: "0.1.0",
});

/**
 * Empirically verified on agy 1.5.22: ONLY `"true"` disables self-update
 * (`"1"` is ignored and triggers in-place binary mutation).
 */
export const AGY_DISABLE_AUTO_UPDATE_ENV_KEY = "AGY_CLI_DISABLE_AUTO_UPDATE";
export const AGY_DISABLE_AUTO_UPDATE_ENV_VALUE = "true";

/** Inbound stdout line frame ceiling (32 MiB) to prevent OOM on malformed frames. */
export const MAX_STDOUT_FRAME_BYTES = 32 * 1024 * 1024;

/** Outbound ACP prompt frame ceiling (3 MiB; agy stdio frame truncates ~3.82 MiB, applies to images + text). */
export const MAX_OUTBOUND_FRAME_BYTES = 3 * 1024 * 1024;

/**
 * Empirically verified on agy acp 1.5.22: agy silently truncates concatenated
 * `<USER_REQUEST>` text at ~191.4 KiB (`<truncated N bytes>`), amputating trailing
 * blocks (including the user's actual turn!) if embedded context pushes past it.
 * Keep combined embedded context + user text well below that cliff.
 */
export const MAX_AGY_USER_REQUEST_TEXT_BYTES = 144 * 1024;

/** Dedicated UTF-8 byte ceiling for embedded context resources (compaction + delta). */
export const MAX_EMBEDDED_CONTEXT_BYTES = 100 * 1024;

/** Native display-card output ceiling (12k chars head + tail) to prevent transcript bloat. */
export const MAX_DISPLAY_CARD_CHARS = 12_000;

/** Hard MCP tool call ceiling below agy's 180s inline timeout. */
export const AGY_MCP_HARD_TIMEOUT_MS = 180_000;
export const MCP_EARLY_ACK_DEFAULT_MS = 20_000;
export const MCP_EARLY_ACK_DELEGATION_MS = 120_000;
export const MCP_POLL_LONG_WAIT_MS = 110_000;
export const MCP_MAX_POLL_CYCLES = 3;

/**
 * Flags strictly forbidden when spawning `agy acp`:
 * - `--agent`: triggers 4.00x quota tax (#1890) and proxy-carrier patterns (§6(b)).
 * - `--override_user_agent_name`: identity spoofing (§6(b)).
 * - `--cloud_code_endpoint`: undocumented backend redirection (§6(b)).
 * - `--use_stubby_auth`, `--is_google3_workspace`, `--is_google_internal`: internal flags.
 */
export const FORBIDDEN_AGY_FLAGS: ReadonlySet<string> = new Set([
	"--agent",
	"--override_user_agent_name",
	"--cloud_code_endpoint",
	"--use_stubby_auth",
	"--is_google3_workspace",
	"--is_google_internal",
]);

/**
 * Core coding builtins owned natively by `agy`.
 * Per Dec 1, 2026 ToS §6(b), `agy`'s own coding tools stay primary; the bridge
 * NEVER mirrors these builtins over MCP to turn `agy` into a stripped model proxy.
 */
export const NATIVE_AGY_CORE_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"read_file",
	"write",
	"write_file",
	"edit",
	"edit_file",
	"multi_edit",
	"bash",
	"shell",
	"run_command",
	"grep",
	"glob",
	"find",
	"ls",
	"list_dir",
	"ask_antigravity",
	"AskAntigravity",
]);

/**
 * Environment variables scrubbed before spawning an `isolated` profile so
 * unrelated credentials or host API keys cannot bleed across profiles.
 */
export const ISOLATED_PROFILE_SCRUB_ENV_KEYS: readonly string[] = [
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"GOOGLE_CLOUD_PROJECT",
	"GOOGLE_CLOUD_LOCATION",
	"AGY_ADC_AUTH",
	"GNOME_KEYRING_CONTROL",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_CACHE_HOME",
	"XDG_STATE_HOME",
];

// ============================================================================
// Structural Assertions
// ============================================================================

/**
 * Verify CLI arguments before spawning `agy`. Throws if any forbidden flag is
 * passed (structural compliance invariant).
 */
export function assertCompliantAgyArgs(args: readonly string[]): void {
	for (const arg of args) {
		const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
		if (FORBIDDEN_AGY_FLAGS.has(flagName)) {
			throw new Error(
				`Compliance violation blocked: forbidden agy flag "${flagName}" is disallowed under Google ToS §6 policy.`,
			);
		}
	}
}

/**
 * Verify honest ACP clientInfo (rejects empty names or spoofing official IDE names).
 */
const SPOOFED_CLIENT_NAMES = new Set(["zed", "jetbrains", "vscode", "cursor", "windsurf", "antigravity"]);

export function assertHonestClientInfo(info: AcpClientInfo): void {
	const normalized = info.name.trim().toLowerCase();
	if (!normalized || !info.version.trim()) {
		throw new Error("Compliance violation blocked: ACP clientInfo must include a non-empty name and version.");
	}
	if (SPOOFED_CLIENT_NAMES.has(normalized)) {
		throw new Error(
			`Compliance violation blocked: ACP clientInfo.name "${info.name}" must honestly identify this client.`,
		);
	}
}

// ============================================================================
// Hashing & Secret Redaction
// ============================================================================

/**
 * Non-reversible SHA-256 fingerprint for session `credential_pin` persistence
 * (matches OMP's zero-PII pin hashing pattern).
 */
export function hashProfilePin(provider: string, profileId: string): string {
	return crypto.createHash("sha256").update(`${provider}\0${profileId}`).digest("hex");
}

/** Generate a 256-bit cryptographically random hex bearer token. */
export function generateBearerToken(): string {
	return crypto.randomBytes(32).toString("hex");
}

/** Constant-time string comparison for bearer tokens. */
export function constantTimeEqual(a: string, b: string): boolean {
	const bufA = Buffer.from(a, "utf8");
	const bufB = Buffer.from(b, "utf8");
	if (bufA.length !== bufB.length) return false;
	return crypto.timingSafeEqual(bufA, bufB);
}

/** FNV-1a 64-bit hex digest for fast deterministic context/compaction deduplication. */
export function fnv1aHex(input: string): string {
	let hash = 0xcbf29ce484222325n;
	const prime = 0x100000001b3n;
	const mask = 0xffffffffffffffffn;
	for (let i = 0; i < input.length; i++) {
		hash ^= BigInt(input.charCodeAt(i));
		hash = (hash * prime) & mask;
	}
	return hash.toString(16).padStart(16, "0");
}

const REDACTION_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string | ((match: string) => string) }> = [
	{ pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, replacement: "Bearer <redacted>" },
	{ pattern: /\bya29\.[A-Za-z0-9._-]{20,}/g, replacement: "<redacted-oauth-token>" },
	{ pattern: /\bAIza[0-9A-Za-z_-]{30,}/g, replacement: "<redacted-google-api-key>" },
	{ pattern: /\b1\/\/[0-9A-Za-z_-]{20,}/g, replacement: "<redacted-refresh-token>" },
	{ pattern: /\bsk-[A-Za-z0-9_-]{20,}/g, replacement: "<redacted-api-key>" },
	{
		pattern: /"(?:access_token|refresh_token|id_token|client_secret|authorization|api_key|apiKey)"\s*:\s*"[^"]+"/gi,
		replacement: (match: string): string => {
			const colon = match.indexOf(":");
			return `${match.slice(0, colon + 1)} "<redacted>"`;
		},
	},
];

/** Redact tokens, keys, and sensitive JSON fields at log/UI boundaries. */
export function redactSecrets(input: string): string {
	let out = input;
	for (const entry of REDACTION_PATTERNS) {
		out =
			typeof entry.replacement === "function"
				? out.replace(entry.pattern, entry.replacement)
				: out.replace(entry.pattern, entry.replacement);
	}
	return out;
}

// ============================================================================
// Model Family & Quota Error Classification
// ============================================================================

export function classifyModelFamily(modelId: string): ModelFamily {
	const lower = modelId.toLowerCase();
	if (lower.includes("claude") || lower.includes("gpt") || lower.includes("anthropic") || lower.includes("openai")) {
		return "3p";
	}
	return "gemini";
}

const TOS_VIOLATION_RE =
	/\b(TOS_VIOLATION|terms of service|account.*suspend|access.*suspend|violation of.*terms|policy violation)\b/i;

const QUOTA_EXHAUSTED_RE =
	/\b(individual quota reached|quota reached|quota exceeded|RESOURCE_EXHAUSTED|rate limit exceeded|usage limit reached|per[- ]user\s+(?:daily\s+)?quota\s+limit|limit\s+for\s+this\s+model|resets in\s+\d)\b/i;

const ACCOUNT_WIDE_LIMIT_RE =
	/\b(overall\s+(?:message\s+)?(?:rate|usage|quota)\s+limit|account[- ]wide|workspace\s+(?:quota|rate|usage)\s+limit|all\s+models|free\s+model\s+rate\s+limit|not\s+supported\s+for\s+per[- ]user\s+quota|no\s+daily\s+allowance)\b/i;

const MODEL_SCOPED_LIMIT_PATTERNS: readonly RegExp[] = [
	/\b(?:rate|usage|quota|daily)\s+limit\s+for\s+this\s+model\b/i,
	/\blimit\s+for\s+this\s+model\b/i,
	/\bper[- ]model\s+(?:quota|rate|usage|daily)\b/i,
	/\bper[- ]user\s+(?:daily\s+)?quota\s+limit\s+for\s+\S+/i,
	/\btoday'?s\s+(?:per[- ]user\s+)?(?:quota|usage|rate)\s+limit\s+for\s+\S+/i,
	/\bdaily\s+(?:quota|usage|rate|request)\s+limit\s+(?:exceeded|reached)\s+for\s+(?:model\s+)?\S+/i,
	/\bquota\s+(?:limit\s+)?(?:exceeded|reached)\s+for\s+model\s+\S+/i,
	/\bmodel\s+['"`]?[a-z0-9._:/-]+['"`]?\s+(?:has\s+reached|reached|exceeded)\s+(?:its\s+)?(?:daily\s+)?(?:quota|rate|usage)\s+limit\b/i,
];

/**
 * Whether a 429 / quota refusal explicitly scopes the cap to the requested model
 * alone (e.g. Gemini per-user daily quota pool or "limit for this model"), so
 * cooldown bookkeeping blocks only `model:<id>` instead of the whole family pool.
 */
export function isModelScopedQuotaText(message: string): boolean {
	const trimmed = message.trim();
	if (!trimmed) return false;
	if (ACCOUNT_WIDE_LIMIT_RE.test(trimmed)) return false;
	return MODEL_SCOPED_LIMIT_PATTERNS.some(pattern => pattern.test(trimmed));
}

const AUTH_REQUIRED_RE =
	/\b(UNAUTHENTICATED|not authenticated|login required|authentication required|invalid credentials|token expired|code\s*401)\b/i;

/**
 * Parse agy reset hints such as:
 * - ISO timestamps: `2026-12-02T21:30:53Z`
 * - Relative durations: `Resets in 2 hours, 38 minutes` / `Resets in 45m` / `Resets in 3d 4h`
 */
export function parseResetTimeHintMs(text: string, nowMs: number): number | undefined {
	const isoMatch = text.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/);
	if (isoMatch?.[1]) {
		const parsed = Date.parse(isoMatch[1]);
		if (Number.isFinite(parsed) && parsed > 0) {
			return parsed;
		}
	}

	const relMatch = text.match(/resets?\s+in\s+([^\n.!?;]+)/i);
	if (!relMatch?.[1]) return undefined;

	const segment = relMatch[1];
	let deltaMs = 0;
	let matchedAny = false;
	const unitRe = /(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi;
	let match: RegExpExecArray | null;
	while ((match = unitRe.exec(segment)) !== null) {
		const qty = Number(match[1]);
		const unit = (match[2] ?? "").toLowerCase();
		if (!Number.isFinite(qty) || qty < 0) continue;
		matchedAny = true;
		if (unit.startsWith("d")) deltaMs += qty * 86_400_000;
		else if (unit.startsWith("h")) deltaMs += qty * 3_600_000;
		else if (unit.startsWith("m")) deltaMs += qty * 60_000;
		else if (unit.startsWith("s")) deltaMs += qty * 1_000;
	}
	return matchedAny && deltaMs > 0 ? nowMs + deltaMs : undefined;
}

/**
 * Classify ACP errors AND deceptive `end_turn` text notices (agy reports both
 * quota exhaustion and ToS suspension inside ordinary assistant text!).
 *
 * CRITICAL INVARIANT:
 * - `tos_violation` is NEVER retryable, NEVER rotatable, and NEVER masked as `stop`.
 */
export function classifyAgyError(
	message: string,
	statusHint?: number,
	nowMs = Date.now(),
): ClassifiedError {
	const safeMessage = redactSecrets(message).trim();

	if (statusHint === 403 || TOS_VIOLATION_RE.test(safeMessage)) {
		return {
			kind: "tos_violation",
			status: 403,
			code: "TOS_VIOLATION",
			message: safeMessage || "Antigravity service reported a Terms of Service / access restriction.",
			retryable: false,
			rotatable: false,
		};
	}

	if (statusHint === 401 || AUTH_REQUIRED_RE.test(safeMessage)) {
		return {
			kind: "auth_required",
			status: 401,
			code: "UNAUTHENTICATED",
			message: safeMessage || "Antigravity profile requires authentication (`agy acp --login`).",
			retryable: false,
			rotatable: false,
		};
	}

	if (statusHint === 429 || QUOTA_EXHAUSTED_RE.test(safeMessage)) {
		const resetsAtMs = parseResetTimeHintMs(safeMessage, nowMs);
		const isQuota = /quota|usage limit|resets in|daily\s+limit/i.test(safeMessage);
		const modelScoped = isModelScopedQuotaText(safeMessage) ? true : undefined;
		return {
			kind: isQuota ? "quota_exhausted" : "rate_limit",
			status: 429,
			code: "RESOURCE_EXHAUSTED",
			message: safeMessage || "Antigravity quota or rate limit reached.",
			retryable: true,
			rotatable: true,
			resetsAtMs,
			...(modelScoped ? { modelScoped: true } : {}),
		};
	}

	return {
		kind: "unknown",
		status: statusHint ?? 500,
		code: "ACP_ERROR",
		message: safeMessage || "Unknown Antigravity ACP error.",
		retryable: false,
		rotatable: false,
	};
}

/**
 * Detect whether an `end_turn` assistant response is actually a disguised
 * quota-exhausted or ToS-suspension notice (only inspects compact notice texts).
 */
export function detectDeceptiveEndTurnNotice(
	assistantText: string,
	nowMs = Date.now(),
): ClassifiedError | undefined {
	const trimmed = assistantText.trim();
	if (!trimmed || trimmed.length > 1_200) return undefined;

	if (
		/⚠\s*Individual quota reached/i.test(trimmed) ||
		/^Individual quota reached\b/i.test(trimmed) ||
		(/\bquota reached\b/i.test(trimmed) && /\bresets in\b/i.test(trimmed)) ||
		(isModelScopedQuotaText(trimmed) && /\bresets in\b/i.test(trimmed))
	) {
		return classifyAgyError(trimmed, 429, nowMs);
	}

	if (
		/\b(TOS_VIOLATION|Antigravity access.*suspended|suspended.*Antigravity)\b/i.test(trimmed) &&
		trimmed.length < 800
	) {
		return classifyAgyError(trimmed, 403, nowMs);
	}

	return undefined;
}

// ============================================================================
// MCP Schema Sanitizer (#2038), Card Clipper & <SYSTEM_MESSAGE> Sanitizer
// ============================================================================

/**
 * Recursively sanitize JSON Schema for MCP tools (`antigravity-cli#2038`):
 * Gemini rejects `enum` arrays containing `null` or `""` with `INVALID_ARGUMENT`.
 */
export function sanitizeMcpSchema(schema: unknown): Record<string, unknown> {
	const cleaned = sanitizeSchemaNode(schema);
	if (cleaned && typeof cleaned === "object" && !Array.isArray(cleaned)) {
		const obj = cleaned as Record<string, unknown>;
		if (!obj.type) obj.type = "object";
		return obj;
	}
	return { type: "object", properties: {} };
}

function sanitizeSchemaNode(node: unknown): unknown {
	if (Array.isArray(node)) {
		return node.map(item => sanitizeSchemaNode(item));
	}
	if (!node || typeof node !== "object") {
		return node;
	}
	const src = node as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(src)) {
		if (key === "enum" && Array.isArray(value)) {
			const filtered = value.filter(item => item !== null && item !== undefined && item !== "");
			if (filtered.length > 0) {
				out.enum = filtered;
			}
			continue;
		}
		out[key] = sanitizeSchemaNode(value);
	}
	return out;
}

/**
 * Clip oversized native tool outputs (head + tail) so OMP's transcript stays
 * crisp and does not inflate transcript token estimates 10x over real context.
 */
export function clipDisplayCardText(text: string, maxChars = MAX_DISPLAY_CARD_CHARS): string {
	if (text.length <= maxChars) return text;
	const headLen = Math.floor(maxChars * 0.6);
	const tailLen = Math.max(0, maxChars - headLen - 64);
	const omitted = text.length - headLen - tailLen;
	return `${text.slice(0, headLen)}\n\n… [${omitted} chars clipped for transcript] …\n\n${text.slice(text.length - tailLen)}`;
}

/**
 * Stateful fail-open sanitizer that strips stray `<SYSTEM_MESSAGE>...</SYSTEM_MESSAGE>`
 * blocks from streamed text deltas across chunk boundaries without stalling output.
 */
export class SystemMessageStreamSanitizer {
	static readonly #OPEN = "<SYSTEM_MESSAGE>";
	static readonly #CLOSE = "</SYSTEM_MESSAGE>";
	#insideTag = false;
	#carry = "";

	push(delta: string): string {
		if (!delta) return "";
		let buf = this.#carry + delta;
		this.#carry = "";
		let out = "";

		while (buf.length > 0) {
			if (this.#insideTag) {
				const closeIdx = buf.indexOf(SystemMessageStreamSanitizer.#CLOSE);
				if (closeIdx !== -1) {
					buf = buf.slice(closeIdx + SystemMessageStreamSanitizer.#CLOSE.length);
					this.#insideTag = false;
					continue;
				}
				const tailKeep = SystemMessageStreamSanitizer.#CLOSE.length - 1;
				this.#carry = buf.length > tailKeep ? buf.slice(buf.length - tailKeep) : buf;
				break;
			}

			const openIdx = buf.indexOf(SystemMessageStreamSanitizer.#OPEN);
			if (openIdx !== -1) {
				out += buf.slice(0, openIdx);
				buf = buf.slice(openIdx + SystemMessageStreamSanitizer.#OPEN.length);
				this.#insideTag = true;
				continue;
			}

			const partialPrefix = findPartialSuffixMatch(buf, SystemMessageStreamSanitizer.#OPEN);
			if (partialPrefix > 0) {
				out += buf.slice(0, buf.length - partialPrefix);
				this.#carry = buf.slice(buf.length - partialPrefix);
			} else {
				out += buf;
			}
			break;
		}
		return out;
	}

	/** Flush any buffered trailing non-tag text at stream end (fail-open). */
	flush(): string {
		if (this.#insideTag) {
			this.#carry = "";
			this.#insideTag = false;
			return "";
		}
		const rest = this.#carry;
		this.#carry = "";
		return rest;
	}
}

function findPartialSuffixMatch(text: string, needle: string): number {
	const maxCheck = Math.min(text.length, needle.length - 1);
	for (let len = maxCheck; len >= 1; len--) {
		if (text.endsWith(needle.slice(0, len))) {
			return len;
		}
	}
	return 0;
}

/** Parse agy's epoch-0 sentinel (`1970-01-01T00:00:00Z`) as `undefined`. */
export function parseAgyResetTimestamp(iso: string | undefined | null): number | undefined {
	if (!iso) return undefined;
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms) || ms <= 0) return undefined;
	return ms;
}
