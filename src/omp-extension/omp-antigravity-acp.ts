/**
 * Native oh-my-pi (OMP 19.4.1+) extension entry point for `omp-antigravity-acp`.
 *
 * Intentionally named `omp-antigravity-acp.ts` (never `src/entry.ts`) so it
 * never collides with other OMP extensions. Strictly zero external dependencies
 * and zero imports from legacy Pi/TUI packages.
 */

import * as os from "node:os";
import * as path from "node:path";
import { AccountRouter } from "../core/account-router.ts";
import { AcpHostPool } from "../core/acp-host-pool.ts";
import {
	AntigravityCapabilitiesService,
	buildCapabilityModels,
	getImageCapabilityModelId,
	WEB_SEARCH_CATALOG_MODEL_ID,
} from "../core/capabilities.ts";
import {
	BRIDGE_CLIENT_INFO,
	classifyModelFamily,
	clipDisplayCardText,
	hashProfilePin,
	redactSecrets,
} from "../core/compliance.ts";
import { AntigravityEngine } from "../core/engine.ts";
import { AgyModelCatalog } from "../core/models.ts";
import { ProfileStore, createBunAgyCommandRunner } from "../core/profiles.ts";
import { SessionStore } from "../core/session-store.ts";
import {
	normalizeAgyModeId,
	type AccountProfile,
	type AcpAvailableCommand,
	type AcpClientInfo,
	type AcpElicitationRequest,
	type AcpElicitationResponse,
	type AcpPermissionOption,
	type AcpPermissionRequest,
	type AcpPermissionResponse,
	type AgyApprovalMode,
	type AgyCanonicalSessionMode,
	type AgyCommandRunner,
	type AgySessionMode,
	type AssistantMessageEventStream,
	type BillingClass,
	type BridgeLogger,
	type Clock,
	type OmpContext,
	type OmpExtensionRows,
	type OmpImageGenerationOptions,
	type OmpImageGenerationRequest,
	type OmpImageGenerationResult,
	type OmpModel,
	type OmpSearchParams,
	type OmpSearchResponse,
	type OmpUsageProvider,
	type ProviderModelConfig,
	type QuotaSnapshot,
	type RouteRequest,
	type RouterPolicyAdapter,
	type SimpleStreamOptions,
	type StreamFactory,
} from "../core/types.ts";
import { AgyUsageService } from "../core/usage.ts";
import {
	openAntigravityPanel,
	registerAgyCommands,
	resolveAgentRoutingHints,
	sanitizeDisplayText,
	sanitizeSingleLine,
	type AgyCommandDeps,
	type StepDisplayMode,
} from "./commands.ts";
import { MeteredSpendTracker, tryLoadNxtPolicyAdapter } from "./nxt-policy-adapter.ts";
import { registerAgyTools, type OmpRegisteredToolDefinition } from "./tools.ts";

// ============================================================================
// Constants
// ============================================================================

export const DEFAULT_PROVIDER_ID = "antigravity-native";
export const DEFAULT_API_ID = "antigravity-native-acp";
export const RESERVED_BUILTIN_API_ID = "antigravity-acp";
export const STATUS_BAR_KEY = "antigravity-acp";
export const PLAN_WIDGET_KEY = "antigravity-plan";
export const DEFAULT_PANEL_SHORTCUT = "alt+g";

const SESSION_SHUTDOWN_TIMEOUT_MS = 1_600;
const AUTH_REVOKE_TIMEOUT_MS = 5_000;
const MAX_TRACKED_SESSION_CONTEXTS = 256;
const MAX_CACHED_COMMAND_SESSIONS = 64;
const DEFAULT_RING_BUFFER_MAX_ENTRIES = 200;
const MAX_PERMISSION_DIFF_CHARS = 4_000;
const MAX_PERMISSION_DIFF_HUNKS = 8;
const MAX_PLAN_WIDGET_ENTRIES = 8;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

const AUDIO_AND_VIDEO_EXTENSIONS = new Set([
	".mp3",
	".wav",
	".ogg",
	".opus",
	".m4a",
	".flac",
	".aac",
	".mp4",
	".mov",
	".mkv",
	".webm",
	".ogv",
	".avi",
]);

const MEDIA_READ_NUDGE_CONTEXT =
	"Tip: Use the `antigravity_inspect_media` tool to inspect local audio/video files via Google Antigravity's multimodal reader.";

const AUTO_EDIT_SAFE_TOOL_KINDS = new Set([
	"read",
	"edit",
	"write",
	"search",
	"fetch",
	"list",
	"glob",
	"grep",
	"view_file",
	"write_to_file",
	"replace_file_content",
	"multi_replace_file_content",
]);

const AUTO_EDIT_UNSAFE_TITLE_RE = /\b(bash|shell|exec|terminal|command|delete|remove|rm\b|unlink)\b/i;

const SYSTEM_CLOCK: Clock = { now: () => Date.now() };

// ============================================================================
// Structural OMP 19.4.1+ Extension Interfaces (Zero External Imports)
// ============================================================================

export interface OmpApprovalGrant {
	scope: "folder" | "target";
	label: string;
	alwaysLabel: string;
}

export interface OmpApprovalPrompt {
	full: string;
	compact: string;
	session?: string;
	grants?: readonly OmpApprovalGrant[];
}

export type OmpApprovalAnswer =
	| "once"
	| "session"
	| "deny"
	| { grant: OmpApprovalGrant["scope"]; always: boolean };

export interface OmpSelectOption {
	label: string;
	description?: string;
}

export type OmpSelectItem = string | OmpSelectOption;

export interface OmpDialogOptions {
	signal?: AbortSignal;
	timeout?: number;
	secret?: boolean;
	helpText?: string;
}

export interface OmpAskDialogOption {
	label: string;
	description?: string;
	preview?: string;
}

export interface OmpAskDialogQuestion {
	id: string;
	question: string;
	header?: string;
	options: OmpAskDialogOption[];
	multi?: boolean;
	recommended?: number;
}

export interface OmpAskDialogResultItem {
	id: string;
	question: string;
	options: string[];
	multi: boolean;
	selectedOptions: string[];
	customInput?: string;
	timedOut?: boolean;
}

export type OmpAskDialogResult =
	| { kind: "submit"; results: OmpAskDialogResultItem[] }
	| { kind: "chat" };

export type OmpHtmlFormValue = string | number | boolean | string[];
export type OmpHtmlFormData = Record<string, OmpHtmlFormValue>;

export interface OmpFormDialogResult {
	data: OmpHtmlFormData;
	timedOut?: boolean;
}

export type OmpFormDismissal = "decline" | "cancel";

export interface OmpUiTheme {
	fg?(color: string, text: string): string;
	bg?(color: string, text: string): string;
	bold?(text: string): string;
	italic?(text: string): string;
	underline?(text: string): string;
	strikethrough?(text: string): string;
	inverse?(text: string): string;
}

export interface OmpUiHost {
	requestRender(): void;
	size(): { readonly columns: number; readonly rows: number };
	suspend?<R>(run: () => Promise<R>): Promise<R>;
}

export type OmpWidgetFactory = (ui: OmpUiHost, theme: OmpUiTheme) => OmpExtensionRows;
export type OmpWidgetContent = readonly string[] | OmpWidgetFactory | undefined;

export interface OmpWidgetOptions {
	placement?: "aboveEditor" | "belowEditor";
}

export interface OmpCustomOptions {
	overlay?: boolean;
	fullscreen?: boolean;
	signal?: AbortSignal;
}

export type OmpCustomFactory<T> = (
	ui: OmpUiHost,
	theme: OmpUiTheme,
	keybindings: unknown,
	done: (result: T) => void,
) => OmpExtensionRows | Promise<OmpExtensionRows>;

export interface OmpUiContext {
	approve?(
		prompt: OmpApprovalPrompt,
		dialogOptions?: OmpDialogOptions,
	): Promise<OmpApprovalAnswer>;
	select(
		title: string,
		options: OmpSelectItem[],
		dialogOptions?: OmpDialogOptions,
	): Promise<string | undefined>;
	confirm(title: string, message: string, dialogOptions?: OmpDialogOptions): Promise<boolean>;
	input(
		title: string,
		placeholder?: string,
		dialogOptions?: OmpDialogOptions,
	): Promise<string | undefined>;
	askDialog?(
		questions: OmpAskDialogQuestion[],
		dialogOptions?: OmpDialogOptions,
	): Promise<OmpAskDialogResult | undefined>;
	formDialog?(
		html: string,
		dialogOptions?: OmpDialogOptions,
	): Promise<OmpFormDialogResult | undefined>;
	declinableFormDialog?(
		html: string,
		dialogOptions?: OmpDialogOptions,
	): Promise<OmpFormDialogResult | OmpFormDismissal>;
	notify(message: string, type?: "info" | "warning" | "error"): void;
	setStatus(key: string, text: string | undefined): void;
	setWorkingMessage?(message?: string): void;
	setWidget?(key: string, content: OmpWidgetContent, options?: OmpWidgetOptions): void;
	custom?<T>(factory: OmpCustomFactory<T>, options?: OmpCustomOptions): Promise<T>;
}

export interface OmpSessionManagerLike {
	getSessionId?(): string | undefined;
}

/**
 * Structural match for OMP 19.4.1+ `ExtensionAgentIdentity` (plus legacy
 * `{ role, depth }` test fixtures).
 */
export interface OmpAgentIdentity {
	kind?: "main" | "sub";
	id?: string;
	name?: string;
	role?: string;
	depth?: number;
	parentId?: string;
}

export interface OmpSessionModesLike {
	getState(): {
		plan?: { status?: string; planFilePath?: string };
		vibe?: { status?: string };
		goal?: { status?: string };
		loop?: { status?: string };
	};
}

export interface OmpExtensionContext {
	ui: OmpUiContext;
	hasUI: boolean;
	cwd: string;
	mode?: string;
	sessionModes?: OmpSessionModesLike;
	model?: { id: string; provider: string };
	sessionManager?: OmpSessionManagerLike;
	agent?: OmpAgentIdentity;
}

export interface OmpCommandContext extends OmpExtensionContext {
	reload?(): Promise<void>;
}

export interface OmpAutocompleteItem {
	value: string;
	label: string;
	description?: string;
}

export interface OmpRegisteredCommandOptions {
	description?: string;
	getArgumentCompletions?: (argumentPrefix: string) => OmpAutocompleteItem[] | null;
	handler: (args: string, ctx: OmpCommandContext) => Promise<void> | void;
}

export interface OmpShortcutConflict {
	kind: string;
}

export interface OmpToolResultEventResult {
	additionalContext?: string;
}

export interface OmpBeforeSubagentSpawnEventResult {
	model?: string | string[];
	block?: boolean;
	reason?: string;
	note?: string;
}

export interface OmpProviderRegistrationConfig {
	api: string;
	baseUrl: string;
	apiKey: string;
	models: ProviderModelConfig[];
	fetchDynamicModels?: (apiKey: string | undefined) => Promise<readonly ProviderModelConfig[]>;
	streamSimple: (
		model: OmpModel,
		context: OmpContext,
		options?: SimpleStreamOptions,
	) => AssistantMessageEventStream;
	generateImage?: (
		model: OmpModel,
		request: OmpImageGenerationRequest,
		options?: OmpImageGenerationOptions,
	) => Promise<OmpImageGenerationResult>;
	webSearch?: (params: OmpSearchParams) => Promise<OmpSearchResponse>;
	usage?: OmpUsageProvider;
	rules?: Record<string, unknown>;
}

export interface OmpExtensionApi {
	registerProvider(name: string, config: OmpProviderRegistrationConfig): void;
	unregisterProvider?(name: string): void;
	registerTool?(tool: OmpRegisteredToolDefinition): void;
	registerCommand(name: string, options: OmpRegisteredCommandOptions): void;
	registerFlag?(
		name: string,
		options: {
			description?: string;
			type: "boolean" | "string";
			default?: boolean | string;
		},
	): void;
	getFlag?(name: string): boolean | string | undefined;
	registerShortcut?(
		shortcut: string,
		options: {
			description?: string;
			handler: (ctx: OmpExtensionContext) => Promise<void> | void;
		},
	): void;
	getShortcutConflict?(shortcut: string): OmpShortcutConflict | undefined;
	appendEntry?<T = unknown>(customType: string, data?: T): void;
	getSessionName?(): string | undefined;
	setSessionName?(name: string): Promise<void> | void;
	sendUserMessage?(content: string): Promise<void> | void;
	getCommands?(): Array<{ name: string }>;
	on(
		event: "session_start",
		handler: (event: unknown, ctx: OmpExtensionContext) => Promise<void> | void,
	): void;
	on(
		event: "session_switch",
		handler: (event: unknown, ctx: OmpExtensionContext) => Promise<void> | void,
	): void;
	on(
		event: "session_clear",
		handler: (event: unknown, ctx: OmpExtensionContext) => Promise<void> | void,
	): void;
	on(
		event: "session_branch",
		handler: (event: unknown, ctx: OmpExtensionContext) => Promise<void> | void,
	): void;
	on(
		event: "session_tree",
		handler: (event: unknown, ctx: OmpExtensionContext) => Promise<void> | void,
	): void;
	on(
		event: "session_compact",
		handler: (event: unknown, ctx: OmpExtensionContext) => Promise<void> | void,
	): void;
	on(
		event: "session_shutdown",
		handler: (event: unknown, ctx: OmpExtensionContext) => Promise<void> | void,
	): void;
	on(
		event: "session_before_compact",
		handler: (event: unknown, ctx: OmpExtensionContext) => Promise<unknown> | unknown,
	): void;
	on(
		event: "turn_start",
		handler: (event: unknown, ctx: OmpExtensionContext) => Promise<void> | void,
	): void;
	on(
		event: "before_agent_start",
		handler: (event: unknown, ctx: OmpExtensionContext) => Promise<unknown> | unknown,
	): void;
	on(
		event: "retry_fallback_applied",
		handler: (event: unknown, ctx: OmpExtensionContext) => Promise<void> | void,
	): void;
	on(
		event: "mode_changed",
		handler: (event: unknown, ctx: OmpExtensionContext) => Promise<void> | void,
	): void;
	on(
		event: "tool_result",
		handler: (
			event: unknown,
			ctx: OmpExtensionContext,
		) => Promise<OmpToolResultEventResult | undefined> | OmpToolResultEventResult | undefined,
	): void;
	on(
		event: "before_subagent_spawn",
		handler: (
			event: unknown,
			ctx: OmpExtensionContext,
		) =>
			| Promise<OmpBeforeSubagentSpawnEventResult | undefined>
			| OmpBeforeSubagentSpawnEventResult
			| undefined,
	): void;
}

// ============================================================================
// In-Memory Redacted Ring-Buffer Telemetry Logger (Zero Disk Writes, Zero PII)
// ============================================================================

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface RedactedLogEntry {
	timestampMs: number;
	level: LogLevel;
	message: string;
	data?: string;
}

function redactTelemetryText(raw: string, maxLen: number): string {
	const withoutSecrets = redactSecrets(raw).replace(EMAIL_RE, "<redacted-email>");
	return sanitizeSingleLine(withoutSecrets, maxLen);
}

function safeStringifyTelemetryData(data?: Record<string, unknown>): string | undefined {
	if (!data || Object.keys(data).length === 0) return undefined;
	try {
		const raw = JSON.stringify(data);
		if (!raw || raw === "{}") return undefined;
		return redactTelemetryText(raw, 500);
	} catch {
		return "[unserializable metadata]";
	}
}

export function formatLogEntryLine(entry: RedactedLogEntry): string {
	const iso = new Date(entry.timestampMs).toISOString();
	const level = entry.level.toUpperCase().padEnd(5, " ");
	return entry.data
		? `${iso} [${level}] ${entry.message} ${entry.data}`
		: `${iso} [${level}] ${entry.message}`;
}

export class RingBufferLogger implements BridgeLogger {
	readonly #entries: RedactedLogEntry[] = [];
	readonly #maxEntries: number;
	readonly #clock: Clock;
	readonly #delegate: BridgeLogger | undefined;

	constructor(options?: { maxEntries?: number; clock?: Clock; delegate?: BridgeLogger }) {
		const rawMax = options?.maxEntries ?? DEFAULT_RING_BUFFER_MAX_ENTRIES;
		this.#maxEntries = Number.isFinite(rawMax) && rawMax >= 1 ? Math.trunc(rawMax) : DEFAULT_RING_BUFFER_MAX_ENTRIES;
		this.#clock = options?.clock ?? SYSTEM_CLOCK;
		this.#delegate = options?.delegate;
	}

	debug(message: string, data?: Record<string, unknown>): void {
		this.#record("debug", message, data);
		this.#delegate?.debug(message, data);
	}

	info(message: string, data?: Record<string, unknown>): void {
		this.#record("info", message, data);
		this.#delegate?.info(message, data);
	}

	warn(message: string, data?: Record<string, unknown>): void {
		this.#record("warn", message, data);
		this.#delegate?.warn(message, data);
	}

	error(message: string, data?: Record<string, unknown>): void {
		this.#record("error", message, data);
		this.#delegate?.error(message, data);
	}

	getRecentLogs(limit = 20): RedactedLogEntry[] {
		const bounded = Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : 20;
		const start = Math.max(0, this.#entries.length - bounded);
		return this.#entries.slice(start).map(entry => ({ ...entry }));
	}

	get size(): number {
		return this.#entries.length;
	}

	#record(level: LogLevel, message: string, data?: Record<string, unknown>): void {
		const entry: RedactedLogEntry = {
			timestampMs: this.#clock.now(),
			level,
			message: redactTelemetryText(String(message), 400),
		};
		const redactedData = safeStringifyTelemetryData(data);
		if (redactedData !== undefined) {
			entry.data = redactedData;
		}
		this.#entries.push(entry);
		while (this.#entries.length > this.#maxEntries) {
			this.#entries.shift();
		}
	}
}

// ============================================================================
// Extension Options & Runtime Contract
// ============================================================================

export interface AntigravityEngineLike {
	streamSimple(
		model: OmpModel,
		context: OmpContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream;
	shutdown(): Promise<void>;
	closeSession?(sessionId: string, timeoutMs?: number): Promise<void>;
	getAvailableCommands?(sessionId?: string): AcpAvailableCommand[];
	getActiveConversationId?(sessionId: string): string | undefined;
	getActiveMode?(sessionId: string): AgyCanonicalSessionMode | undefined;
	setStepDisplay?(mode: StepDisplayMode): void;
	setSilenceWarningMs?(ms: number): void;
}

export interface AntigravityExtensionOptions {
	providerId?: string;
	apiId?: string;
	binaryPath?: string;
	rootDir?: string;
	env?: Record<string, string | undefined>;
	platform?: NodeJS.Platform;
	approvalMode?: AgyApprovalMode;
	interceptCompaction?: boolean;
	clientInfo?: AcpClientInfo;
	runner?: AgyCommandRunner;
	clock?: Clock;
	logger?: BridgeLogger;
	streamFactory?: StreamFactory;
	policyAdapters?: RouterPolicyAdapter[];
	nxtBillingPolicyPath?: string;
	nxtSubagentPolicyPath?: string;
	disableAutoNxtPolicy?: boolean;
	/**
	 * When true, tags registered model IDs (`-teste`), display names (`🧪 ... [teste]`),
	 * and status badge (`🧪`) so side-by-side test models are unmistakable in Alt+M.
	 */
	testModelTag?: boolean;
	/** Optional pre-built core instances for headless integration tests. */
	profileStore?: ProfileStore;
	usageService?: AgyUsageService;
	accountRouter?: AccountRouter;
	hostPool?: AcpHostPool;
	modelCatalog?: AgyModelCatalog;
	sessionStore?: SessionStore;
	engine?: AntigravityEngineLike;
}

export interface StatusBadgeInput {
	profileId: string;
	quotaSnapshot?: QuotaSnapshot;
	overflow?: boolean;
	billingClass?: BillingClass;
	sessionMode?: AgyCanonicalSessionMode;
	testModelTag?: boolean;
}

export interface AntigravityExtensionInstance {
	readonly providerId: string;
	readonly apiId: string;
	readonly profileStore: ProfileStore;
	readonly usageService: AgyUsageService;
	readonly accountRouter: AccountRouter;
	readonly hostPool: AcpHostPool;
	readonly modelCatalog: AgyModelCatalog;
	readonly sessionStore: SessionStore;
	readonly engine: AntigravityEngineLike;
	readonly capabilities: AntigravityCapabilitiesService;
	readonly policyAdapters: readonly RouterPolicyAdapter[];
	readonly meteredSpendTracker: MeteredSpendTracker;
	readonly interceptCompaction: boolean;
	register(pi: OmpExtensionApi): void;
	resolvePermission(
		req: AcpPermissionRequest,
		ctxInfo: { sessionId: string; profileId: string; approvalMode?: AgyApprovalMode },
		uiContext?: OmpExtensionContext,
		options?: { signal?: AbortSignal },
	): Promise<AcpPermissionResponse>;
	resolveElicitation(
		req: AcpElicitationRequest,
		ctxInfo: { sessionId: string; profileId: string },
		uiContext?: OmpExtensionContext,
		options?: { signal?: AbortSignal },
	): Promise<AcpElicitationResponse>;
	updateStatusBar(ctx?: OmpExtensionContext, override?: Partial<StatusBadgeInput>): void;
	getStepDisplay(): StepDisplayMode;
	setStepDisplay(mode: StepDisplayMode): void;
	getSessionMode(sessionId?: string): AgyCanonicalSessionMode;
	setSessionMode(mode: AgyCanonicalSessionMode): void;
	getAvailableCommands(sessionId?: string): AcpAvailableCommand[];
	getRecentLogs(limit?: number): RedactedLogEntry[];
	shutdown(): Promise<void>;
}

// ============================================================================
// Pure Helpers: Status Badge, Diff Extraction, Permission Approval, Elicitation
// ============================================================================

/**
 * Format a compact sanitized OMP status bar badge such as:
 * - `[default · G:74%]`
 * - `[default · plan · G:74% 3P:88%]`
 * - `[work · overflow]`
 */
export function formatStatusBadge(input: StatusBadgeInput): string {
	const safeProfile = sanitizeSingleLine(input.profileId || "default", 24);
	const prefix = input.testModelTag ? "🧪 " : "";
	const modeTag =
		input.sessionMode && input.sessionMode !== "default" ? input.sessionMode : undefined;

	if (input.overflow) {
		const segments = [modeTag, "overflow"].filter((s): s is string => Boolean(s));
		return sanitizeSingleLine(`[${prefix}${safeProfile} · ${segments.join(" · ")}]`, 64);
	}

	const quotaParts: string[] = [];
	if (input.quotaSnapshot) {
		const geminiFrac = lowestRemainingFraction([
			input.quotaSnapshot.buckets["gemini-5h"]?.remainingFraction,
			input.quotaSnapshot.buckets["gemini-weekly"]?.remainingFraction,
		]);
		const thirdPartyFrac = lowestRemainingFraction([
			input.quotaSnapshot.buckets["3p-5h"]?.remainingFraction,
			input.quotaSnapshot.buckets["3p-weekly"]?.remainingFraction,
		]);
		if (geminiFrac !== undefined) {
			quotaParts.push(`G:${Math.round(clampFraction(geminiFrac) * 100)}%`);
		}
		if (thirdPartyFrac !== undefined) {
			quotaParts.push(`3P:${Math.round(clampFraction(thirdPartyFrac) * 100)}%`);
		}
	}

	const segments: string[] = [];
	if (modeTag) {
		segments.push(modeTag);
	}
	if (quotaParts.length > 0) {
		segments.push(quotaParts.join(" "));
	} else if (input.billingClass === "metered") {
		segments.push("metered");
	}

	if (segments.length > 0) {
		return sanitizeSingleLine(`[${prefix}${safeProfile} · ${segments.join(" · ")}]`, 64);
	}
	return sanitizeSingleLine(`[${prefix}${safeProfile}]`, 64);
}

function lowestRemainingFraction(values: readonly (number | undefined)[]): number | undefined {
	let min: number | undefined;
	for (const val of values) {
		if (typeof val === "number" && Number.isFinite(val)) {
			if (min === undefined || val < min) min = val;
		}
	}
	return min;
}

function clampFraction(value: number): number {
	return Math.max(0, Math.min(1, value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function findOptionByKind(
	options: readonly AcpPermissionOption[],
	kinds: readonly string[],
): AcpPermissionOption | undefined {
	for (const kind of kinds) {
		const found = options.find(opt => opt.kind === kind);
		if (found) return found;
	}
	return undefined;
}

function isAutoEditEligible(toolCall: AcpPermissionRequest["toolCall"]): boolean {
	if (!toolCall) return false;
	const title = toolCall.title ?? "";
	if (AUTO_EDIT_UNSAFE_TITLE_RE.test(title)) {
		return false;
	}
	const kind = (toolCall.kind ?? "").trim().toLowerCase();
	if (kind && AUTO_EDIT_SAFE_TOOL_KINDS.has(kind)) {
		return true;
	}
	return false;
}

function formatDiffHunk(filePath: string, oldText: string | undefined, newText: string): string {
	const lines: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];
	if (oldText !== undefined && oldText.length > 0) {
		for (const line of oldText.replace(/\r\n?/g, "\n").split("\n")) {
			lines.push(`-${line}`);
		}
	}
	if (newText.length > 0) {
		for (const line of newText.replace(/\r\n?/g, "\n").split("\n")) {
			lines.push(`+${line}`);
		}
	}
	return lines.join("\n");
}

function extractPermissionDiffPreview(content: readonly unknown[] | undefined): {
	preview?: string;
	paths: string[];
} {
	if (!Array.isArray(content) || content.length === 0) {
		return { paths: [] };
	}

	const diffBlocks: string[] = [];
	const paths: string[] = [];
	const seenPaths = new Set<string>();
	let hunkCount = 0;

	for (const item of content) {
		if (!isRecord(item) || item.type !== "diff") continue;
		const rawPath = asNonEmptyString(item.path)?.trim();
		const diffPath = rawPath || "file";
		if (rawPath && !seenPaths.has(rawPath)) {
			seenPaths.add(rawPath);
			paths.push(rawPath);
		}

		const oldText = typeof item.oldText === "string"
			? item.oldText
			: typeof item.old_text === "string"
				? item.old_text
				: undefined;
		const newText = typeof item.newText === "string"
			? item.newText
			: typeof item.new_text === "string"
				? item.new_text
				: undefined;
		const inlineDiff = typeof item.diff === "string" ? item.diff : undefined;

		if (Array.isArray(item.hunks) && item.hunks.length > 0) {
			for (const hunk of item.hunks) {
				if (hunkCount >= MAX_PERMISSION_DIFF_HUNKS) break;
				if (!isRecord(hunk)) continue;
				const hunkOld = typeof hunk.oldText === "string"
					? hunk.oldText
					: typeof hunk.old_text === "string"
						? hunk.old_text
						: undefined;
				const hunkNew = typeof hunk.newText === "string"
					? hunk.newText
					: typeof hunk.new_text === "string"
						? hunk.new_text
						: "";
				diffBlocks.push(formatDiffHunk(diffPath, hunkOld, hunkNew));
				hunkCount += 1;
			}
		} else if (inlineDiff !== undefined && oldText === undefined && newText === undefined) {
			if (hunkCount < MAX_PERMISSION_DIFF_HUNKS) {
				diffBlocks.push(inlineDiff);
				hunkCount += 1;
			}
		} else if (oldText !== undefined || newText !== undefined) {
			if (hunkCount < MAX_PERMISSION_DIFF_HUNKS) {
				diffBlocks.push(formatDiffHunk(diffPath, oldText, newText ?? ""));
				hunkCount += 1;
			}
		}
	}

	if (diffBlocks.length === 0) {
		return { paths };
	}

	const combined = sanitizeDisplayText(diffBlocks.join("\n\n"));
	return {
		preview: clipDisplayCardText(combined, MAX_PERMISSION_DIFF_CHARS),
		paths,
	};
}

function buildApprovalGrants(primaryPath: string | undefined): OmpApprovalGrant[] {
	if (!primaryPath) return [];
	const trimmed = primaryPath.trim();
	if (!trimmed) return [];
	const safeTarget = sanitizeSingleLine(trimmed, 80);
	const grants: OmpApprovalGrant[] = [
		{
			scope: "target",
			label: `Approve File: ${safeTarget}`,
			alwaysLabel: `Always Approve File: ${safeTarget}`,
		},
	];
	const dir = path.dirname(trimmed);
	if (dir && dir !== "." && dir !== trimmed) {
		const safeDir = sanitizeSingleLine(dir, 80);
		grants.push({
			scope: "folder",
			label: `Approve Directory: ${safeDir}`,
			alwaysLabel: `Always Approve Directory: ${safeDir}`,
		});
	}
	return grants;
}

/**
 * Resolve ACP `session/request_permission` cleanly against OMP's UI & approval mode.
 * Supports multi-hunk `diff` previews, file/folder `grants`, and `$/cancel_request`
 * `AbortSignal` forwarding. Fails closed (`{ outcome: "cancelled" }`) whenever
 * headless/non-interactive or aborted without approval.
 */
export async function resolvePermissionWithUi(
	req: AcpPermissionRequest,
	options: {
		profileId: string;
		approvalMode: AgyApprovalMode;
		ctx?: OmpExtensionContext;
		signal?: AbortSignal;
	},
	dialogOptions?: { signal?: AbortSignal },
): Promise<AcpPermissionResponse> {
	const signal = dialogOptions?.signal ?? options.signal;
	if (signal?.aborted) {
		return { outcome: { outcome: "cancelled" } };
	}

	const allowOnce = findOptionByKind(req.options, ["allow_once", "allow_always"]);
	const allowAlways = findOptionByKind(req.options, ["allow_always", "allow_once"]);
	const rejectOnce = findOptionByKind(req.options, ["reject_once", "reject_always"]);

	const canonicalMode = normalizeAgyModeId(options.approvalMode) ?? "default";
	if (canonicalMode === "auto") {
		return allowOnce
			? { outcome: { outcome: "selected", optionId: allowOnce.optionId } }
			: { outcome: { outcome: "cancelled" } };
	}

	if (canonicalMode === "accept-edits" && isAutoEditEligible(req.toolCall)) {
		return allowOnce
			? { outcome: { outcome: "selected", optionId: allowOnce.optionId } }
			: { outcome: { outcome: "cancelled" } };
	}

	// Interactive approval required — fail closed if no UI is attached!
	const ctx = options.ctx;
	if (!ctx || !ctx.hasUI) {
		return { outcome: { outcome: "cancelled" } };
	}

	const toolTitle = sanitizeSingleLine(req.toolCall?.title || req.toolCall?.kind || "Antigravity tool", 100);
	const compact = sanitizeSingleLine(`Antigravity (${options.profileId}): ${toolTitle}`, 140);

	const diffExtracted = extractPermissionDiffPreview(req.toolCall?.content);
	const detailLines: string[] = [compact];
	if (req.toolCall?.kind) {
		detailLines.push(`Kind: ${sanitizeSingleLine(req.toolCall.kind, 60)}`);
	}
	if (req.toolCall?.locations && req.toolCall.locations.length > 0) {
		const locSummary = req.toolCall.locations
			.slice(0, 5)
			.map(l => (l.line !== undefined ? `${l.path}:${l.line}` : l.path))
			.join(", ");
		detailLines.push(`Locations: ${sanitizeSingleLine(locSummary, 200)}`);
	} else if (diffExtracted.paths.length > 0) {
		detailLines.push(`Locations: ${sanitizeSingleLine(diffExtracted.paths.slice(0, 5).join(", "), 200)}`);
	}

	if (diffExtracted.preview) {
		detailLines.push(`Diff:\n${diffExtracted.preview}`);
	} else if (req.toolCall?.rawInput && Object.keys(req.toolCall.rawInput).length > 0) {
		let inputPreview = "";
		try {
			inputPreview = JSON.stringify(req.toolCall.rawInput);
		} catch {
			inputPreview = "[unserializable input]";
		}
		detailLines.push(`Input: ${sanitizeSingleLine(inputPreview, 300)}`);
	}
	const full = sanitizeDisplayText(detailLines.join("\n"));
	const uiDialogOptions: OmpDialogOptions | undefined = signal ? { signal } : undefined;

	try {
		if (typeof ctx.ui.approve === "function") {
			const sessionOption = req.options.find(opt => opt.kind === "allow_always");
			const primaryPath = req.toolCall?.locations?.[0]?.path ?? diffExtracted.paths[0];
			const grants = sessionOption ? buildApprovalGrants(primaryPath) : [];
			const answer = await ctx.ui.approve(
				{
					compact,
					full,
					...(sessionOption ? { session: sanitizeSingleLine(sessionOption.name, 60) } : {}),
					...(grants.length > 0 ? { grants } : {}),
				},
				uiDialogOptions,
			);

			if (signal?.aborted) {
				return { outcome: { outcome: "cancelled" } };
			}
			if (answer === "once") {
				return allowOnce
					? { outcome: { outcome: "selected", optionId: allowOnce.optionId } }
					: { outcome: { outcome: "cancelled" } };
			}
			if (answer === "session") {
				return allowAlways
					? { outcome: { outcome: "selected", optionId: allowAlways.optionId } }
					: { outcome: { outcome: "cancelled" } };
			}
			if (typeof answer === "object" && answer !== null && "grant" in answer) {
				const target = answer.always ? allowAlways : allowOnce;
				return target
					? { outcome: { outcome: "selected", optionId: target.optionId } }
					: { outcome: { outcome: "cancelled" } };
			}
			return rejectOnce
				? { outcome: { outcome: "selected", optionId: rejectOnce.optionId } }
				: { outcome: { outcome: "cancelled" } };
		}

		if (typeof ctx.ui.select === "function" && req.options.length > 0) {
			const labelToId = new Map<string, string>();
			const items: OmpSelectOption[] = req.options.map(opt => {
				const label = sanitizeSingleLine(opt.name || opt.optionId, 80);
				labelToId.set(label, opt.optionId);
				return { label, description: sanitizeSingleLine(opt.kind, 40) };
			});
			const picked = await ctx.ui.select(compact, items, uiDialogOptions);
			if (signal?.aborted) {
				return { outcome: { outcome: "cancelled" } };
			}
			if (picked && labelToId.has(picked)) {
				return { outcome: { outcome: "selected", optionId: labelToId.get(picked)! } };
			}
			return { outcome: { outcome: "cancelled" } };
		}
	} catch {
		return { outcome: { outcome: "cancelled" } };
	}

	return { outcome: { outcome: "cancelled" } };
}

interface ElicitationChoiceOption {
	value: string;
	label: string;
}

function escapeHtml(text: string): string {
	return sanitizeDisplayText(text)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function isSecretSchemaProp(prop: Record<string, unknown>): boolean {
	return prop.format === "password" || prop.writeOnly === true;
}

function extractTitledChoices(raw: unknown): ElicitationChoiceOption[] {
	if (!Array.isArray(raw)) return [];
	const out: ElicitationChoiceOption[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		if (entry.const === undefined || entry.const === null) continue;
		const val = String(entry.const);
		const label = typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : val;
		out.push({ value: val, label });
	}
	return out;
}

function extractSingleChoices(prop: Record<string, unknown>): ElicitationChoiceOption[] {
	const oneOf = extractTitledChoices(prop.oneOf);
	if (oneOf.length > 0) return oneOf;
	if (Array.isArray(prop.enum) && prop.enum.length > 0) {
		return prop.enum
			.filter(v => v !== null && v !== undefined)
			.map(v => ({ value: String(v), label: String(v) }));
	}
	return [];
}

function extractArrayChoices(prop: Record<string, unknown>): ElicitationChoiceOption[] {
	if (prop.type !== "array" || !isRecord(prop.items)) return [];
	const items = prop.items;
	const anyOf = extractTitledChoices(items.anyOf);
	if (anyOf.length > 0) return anyOf;
	if (Array.isArray(items.enum) && items.enum.length > 0) {
		return items.enum
			.filter(v => v !== null && v !== undefined)
			.map(v => ({ value: String(v), label: String(v) }));
	}
	return [];
}

function buildElicitationFormHtml(
	message: string,
	entries: ReadonlyArray<[string, Record<string, unknown>]>,
	required: ReadonlySet<string>,
): string {
	const parts: string[] = [
		"<form>",
		"<p><strong>Antigravity</strong> asks:</p>",
		`<p>${escapeHtml(message).replaceAll("\n", "<br>")}</p>`,
	];

	for (const [key, prop] of entries) {
		const isReq = required.has(key);
		const reqAttr = isReq ? " required" : "";
		const title = escapeHtml(typeof prop.title === "string" && prop.title.trim() ? prop.title.trim() : key);
		const descHtml =
			typeof prop.description === "string" && prop.description.trim()
				? `<p>${escapeHtml(prop.description.trim()).replaceAll("\n", "<br>")}</p>`
				: "";

		const arrayChoices = extractArrayChoices(prop);
		if (arrayChoices.length > 0) {
			const defaults = new Set<string>(
				Array.isArray(prop.default) ? prop.default.map(v => String(v)) : [],
			);
			const minItems = typeof prop.minItems === "number" && Number.isFinite(prop.minItems) ? prop.minItems : 0;
			const mustPick = minItems >= 1 ? " required" : "";
			parts.push(`<fieldset><legend>${title}</legend>`);
			if (descHtml) parts.push(descHtml);
			for (const opt of arrayChoices) {
				const checked = defaults.has(opt.value) ? " checked" : "";
				parts.push(
					`<label><input type="checkbox" name="${escapeHtml(key)}" value="${escapeHtml(opt.value)}"${checked}${mustPick}> ${escapeHtml(opt.label)}</label>`,
				);
			}
			parts.push("</fieldset>");
			continue;
		}

		const singleChoices = extractSingleChoices(prop);
		if (singleChoices.length > 0) {
			const defaultVal = prop.default !== undefined && prop.default !== null ? String(prop.default) : undefined;
			const hasSelected = defaultVal !== undefined && singleChoices.some(o => o.value === defaultVal);
			const optionTags = singleChoices.map(
				opt =>
					`<option value="${escapeHtml(opt.value)}"${opt.value === defaultVal ? " selected" : ""}>${escapeHtml(opt.label)}</option>`,
			);
			if (!isReq || !hasSelected) {
				optionTags.unshift(`<option value=""${!hasSelected ? " selected" : ""}>—</option>`);
			}
			if (descHtml) parts.push(descHtml);
			parts.push(`<label>${title} <select name="${escapeHtml(key)}"${reqAttr}>${optionTags.join("")}</select></label>`);
			continue;
		}

		if (prop.type === "boolean") {
			const defaultBool = typeof prop.default === "boolean" ? String(prop.default) : undefined;
			const hasSelected = defaultBool === "true" || defaultBool === "false";
			const optionTags = [
				`<option value="true"${defaultBool === "true" ? " selected" : ""}>Yes</option>`,
				`<option value="false"${defaultBool === "false" ? " selected" : ""}>No</option>`,
			];
			if (!isReq || !hasSelected) {
				optionTags.unshift(`<option value=""${!hasSelected ? " selected" : ""}>—</option>`);
			}
			if (descHtml) parts.push(descHtml);
			parts.push(`<label>${title} <select name="${escapeHtml(key)}"${reqAttr}>${optionTags.join("")}</select></label>`);
			continue;
		}

		if (prop.type === "number" || prop.type === "integer") {
			const attrs: string[] = [`name="${escapeHtml(key)}"`, 'type="number"'];
			if (typeof prop.minimum === "number" && Number.isFinite(prop.minimum)) {
				attrs.push(`min="${prop.minimum}"`);
			}
			if (typeof prop.maximum === "number" && Number.isFinite(prop.maximum)) {
				attrs.push(`max="${prop.maximum}"`);
			}
			if (typeof prop.default === "number" && Number.isFinite(prop.default)) {
				attrs.push(`value="${escapeHtml(String(prop.default))}"`);
			}
			if (descHtml) parts.push(descHtml);
			parts.push(`<label>${title} <input ${attrs.join(" ")}${reqAttr}></label>`);
			continue;
		}

		const secret = isSecretSchemaProp(prop);
		let inputType = "text";
		if (secret) inputType = "password";
		else if (prop.format === "email") inputType = "email";
		else if (prop.format === "uri" || prop.format === "url") inputType = "url";

		const attrs: string[] = [`name="${escapeHtml(key)}"`, `type="${inputType}"`];
		if (typeof prop.minLength === "number" && Number.isFinite(prop.minLength)) {
			attrs.push(`minlength="${Math.max(0, Math.trunc(prop.minLength))}"`);
		}
		if (typeof prop.maxLength === "number" && Number.isFinite(prop.maxLength)) {
			attrs.push(`maxlength="${Math.max(0, Math.trunc(prop.maxLength))}"`);
		}
		if (!secret && (typeof prop.default === "string" || typeof prop.default === "number")) {
			attrs.push(`value="${escapeHtml(String(prop.default))}"`);
		}
		if (descHtml) parts.push(descHtml);
		parts.push(`<label>${title} <input ${attrs.join(" ")}${reqAttr}></label>`);
	}

	parts.push("</form>");
	return parts.join("\n");
}

function coerceElicitationFormData(
	entries: ReadonlyArray<[string, Record<string, unknown>]>,
	required: ReadonlySet<string>,
	data: OmpHtmlFormData,
): Record<string, unknown> {
	const content: Record<string, unknown> = {};
	for (const [key, prop] of entries) {
		if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
		const hasKey = Object.prototype.hasOwnProperty.call(data, key);
		const raw = hasKey ? data[key] : undefined;

		if (prop.type === "array") {
			const values =
				raw === undefined
					? []
					: Array.isArray(raw)
						? raw.map(v => String(v)).filter(v => v !== "")
						: String(raw) !== ""
							? [String(raw)]
							: [];
			if (values.length > 0 || required.has(key)) {
				content[key] = values;
			}
			continue;
		}

		if (raw === undefined) {
			if (prop.default !== undefined && !isSecretSchemaProp(prop)) {
				content[key] = prop.default;
			}
			continue;
		}

		const text = Array.isArray(raw) ? raw.join(",") : String(raw);
		if (text === "") continue;

		if (prop.type === "boolean") {
			if (typeof raw === "boolean") content[key] = raw;
			else if (text === "true") content[key] = true;
			else if (text === "false") content[key] = false;
			else content[key] = text;
		} else if (prop.type === "number" || prop.type === "integer") {
			if (typeof raw === "number" && Number.isFinite(raw)) {
				content[key] = prop.type === "integer" ? Math.trunc(raw) : raw;
			} else {
				const num = Number(text);
				content[key] = Number.isFinite(num)
					? prop.type === "integer"
						? Math.trunc(num)
						: num
					: text;
			}
		} else {
			content[key] = text;
		}
	}
	return content;
}

/**
 * Resolve ACP `elicitation/create` cleanly using OMP `declinableFormDialog`,
 * `askDialog`, `select`, `confirm`, or `input` with `$/cancel_request` `signal`
 * propagation. Fails closed (`{ action: "cancel" }`) when headless or aborted.
 */
export async function resolveElicitationWithUi(
	req: AcpElicitationRequest,
	ctx?: OmpExtensionContext,
	options?: { signal?: AbortSignal },
): Promise<AcpElicitationResponse> {
	const signal = options?.signal;
	if (!ctx || !ctx.hasUI || signal?.aborted) {
		return { action: "cancel" };
	}

	const message = sanitizeDisplayText(req.message || "Antigravity needs input");
	const uiDialogOptions: OmpDialogOptions | undefined = signal ? { signal } : undefined;

	try {
		if (req.mode === "url" && req.url) {
			const confirmed = await ctx.ui.confirm(
				"Antigravity Authorization",
				sanitizeDisplayText(`${message}\n\nURL: ${req.url}`),
				uiDialogOptions,
			);
			if (signal?.aborted) return { action: "cancel" };
			return confirmed ? { action: "accept" } : { action: "decline" };
		}

		const schema = req.requestedSchema;
		const propsObj =
			schema && typeof schema.properties === "object" && schema.properties !== null && !Array.isArray(schema.properties)
				? (schema.properties as Record<string, Record<string, unknown>>)
				: undefined;

		if (!propsObj || Object.keys(propsObj).length === 0) {
			const value = await ctx.ui.input(sanitizeSingleLine(message, 140), undefined, uiDialogOptions);
			if (signal?.aborted || value === undefined) return { action: "cancel" };
			return { action: "accept", content: { value } };
		}

		const entries = Object.entries(propsObj);
		const required = new Set<string>(
			Array.isArray(schema?.required)
				? (schema.required as unknown[]).filter((r): r is string => typeof r === "string")
				: [],
		);

		// 1. Prefer rich HTML form dialog (`declinableFormDialog`) when available.
		if (typeof ctx.ui.declinableFormDialog === "function") {
			const html = buildElicitationFormHtml(message, entries, required);
			const formRes = await ctx.ui.declinableFormDialog(html, uiDialogOptions);
			if (signal?.aborted) return { action: "cancel" };
			if (formRes === "decline") return { action: "decline" };
			if (!formRes || formRes === "cancel" || formRes.timedOut) return { action: "cancel" };
			return {
				action: "accept",
				content: coerceElicitationFormData(entries, required, formRes.data),
			};
		}

		// 2. Multi/single choice dialog (`askDialog`) when all fields are enum or array-enum.
		const allChoiceProps = entries.every(([, prop]) => {
			return extractSingleChoices(prop).length > 0 || extractArrayChoices(prop).length > 0;
		});

		if (allChoiceProps && typeof ctx.ui.askDialog === "function") {
			const questions: OmpAskDialogQuestion[] = entries.map(([key, prop]) => {
				const arrayChoices = extractArrayChoices(prop);
				const isMulti = arrayChoices.length > 0;
				const choiceList = isMulti ? arrayChoices : extractSingleChoices(prop);
				const defaultVal =
					!isMulti && prop.default !== undefined && prop.default !== null
						? String(prop.default)
						: undefined;
				const recommendedIdx =
					defaultVal !== undefined ? choiceList.findIndex(c => c.value === defaultVal) : -1;

				return {
					id: key,
					header: sanitizeSingleLine(typeof prop.title === "string" ? prop.title : key, 40),
					question: sanitizeSingleLine(
						typeof prop.description === "string" ? prop.description : `${message} (${key})`,
						160,
					),
					options: choiceList.map(c => ({
						label: sanitizeSingleLine(c.label, 80),
					})),
					...(isMulti ? { multi: true } : {}),
					...(recommendedIdx >= 0 ? { recommended: recommendedIdx } : {}),
				};
			});

			const dialogResult = await ctx.ui.askDialog(questions, uiDialogOptions);
			if (signal?.aborted || !dialogResult || dialogResult.kind !== "submit") {
				return { action: "cancel" };
			}

			const content: Record<string, unknown> = {};
			for (const item of dialogResult.results) {
				const prop = propsObj[item.id];
				const arrayChoices = prop ? extractArrayChoices(prop) : [];
				if (item.multi || arrayChoices.length > 0) {
					const mapped = item.selectedOptions.map(lbl => {
						const match = arrayChoices.find(c => sanitizeSingleLine(c.label, 80) === lbl);
						return match ? match.value : lbl;
					});
					if (item.customInput && item.customInput.trim()) {
						mapped.push(item.customInput.trim());
					}
					content[item.id] = mapped;
				} else {
					const singleChoices = prop ? extractSingleChoices(prop) : [];
					const picked = item.selectedOptions[0] ?? item.customInput;
					if (picked !== undefined) {
						const match = singleChoices.find(c => sanitizeSingleLine(c.label, 80) === picked);
						content[item.id] = match ? match.value : picked;
					}
				}
			}
			return { action: "accept", content };
		}

		// 3. Field-by-field fallback (`select` / `confirm` / `input`)
		const content: Record<string, unknown> = {};

		for (const [key, prop] of entries) {
			if (signal?.aborted) return { action: "cancel" };
			const label = sanitizeSingleLine(
				typeof prop.description === "string"
					? prop.description
					: typeof prop.title === "string"
						? prop.title
						: `${message}: ${key}`,
				140,
			);

			const arrayChoices = extractArrayChoices(prop);
			const singleChoices = extractSingleChoices(prop);
			const secret = isSecretSchemaProp(prop);

			if (arrayChoices.length > 0) {
				const defaultList = Array.isArray(prop.default) ? prop.default.map(v => String(v)) : [];
				const placeholder = defaultList.length > 0
					? defaultList.join(", ")
					: arrayChoices.map(c => c.value).join(", ");
				const raw = await ctx.ui.input(`${label} (comma-separated)`, placeholder, uiDialogOptions);
				if (signal?.aborted || raw === undefined) {
					if (required.has(key) || entries.length === 1) return { action: "cancel" };
					continue;
				}
				const trimmed = raw.trim();
				content[key] = trimmed
					? trimmed.split(",").map(s => s.trim()).filter(Boolean)
					: defaultList;
			} else if (singleChoices.length > 0) {
				const choices = singleChoices.map(c => sanitizeSingleLine(c.label, 80));
				const chosen = await ctx.ui.select(label, choices, uiDialogOptions);
				if (signal?.aborted || chosen === undefined) {
					if (required.has(key) || entries.length === 1) return { action: "cancel" };
					continue;
				}
				const matched = singleChoices.find(c => sanitizeSingleLine(c.label, 80) === chosen);
				content[key] = matched ? matched.value : chosen;
			} else if (prop.type === "boolean") {
				const confirmed = await ctx.ui.confirm(sanitizeSingleLine(key, 60), label, uiDialogOptions);
				if (signal?.aborted) return { action: "cancel" };
				content[key] = confirmed;
			} else {
				const placeholder =
					!secret && (typeof prop.default === "string" || typeof prop.default === "number")
						? String(prop.default)
						: undefined;
				const inputOpts: OmpDialogOptions | undefined =
					signal || secret
						? { ...(signal ? { signal } : {}), ...(secret ? { secret: true } : {}) }
						: undefined;
				const text = await ctx.ui.input(label, placeholder, inputOpts);
				if (signal?.aborted || text === undefined) {
					if (required.has(key) || entries.length === 1) return { action: "cancel" };
					continue;
				}
				const effectiveText =
					text === "" && !secret && (typeof prop.default === "string" || typeof prop.default === "number")
						? String(prop.default)
						: text;
				if (prop.type === "number" || prop.type === "integer") {
					const num = Number(effectiveText);
					content[key] = Number.isFinite(num)
						? prop.type === "integer"
							? Math.trunc(num)
							: num
						: effectiveText;
				} else {
					content[key] = effectiveText;
				}
			}
		}

		return { action: "accept", content };
	} catch {
		return { action: "cancel" };
	}
}

// ============================================================================
// Zero-Dep Plan Widget Renderer (`OmpExtensionRows`)
// ============================================================================

interface PlanEntryItem {
	content: string;
	status: string;
	priority?: string;
}

function clampWidth(width: number): number {
	return Math.max(12, Number.isFinite(width) ? Math.floor(width) : 80);
}

function truncateLine(text: string, width: number): string {
	const limit = Math.max(1, width);
	if (text.length <= limit) return text;
	if (limit === 1) return "…";
	return `${text.slice(0, limit - 1)}…`;
}

function styleThemeFg(theme: OmpUiTheme | undefined, color: string, text: string): string {
	if (!text) return "";
	if (typeof theme?.fg === "function") {
		try {
			return theme.fg(color, text);
		} catch {
			return text;
		}
	}
	return text;
}

function styleThemeBold(theme: OmpUiTheme | undefined, text: string): string {
	if (!text) return "";
	if (typeof theme?.bold === "function") {
		try {
			return theme.bold(text);
		} catch {
			return text;
		}
	}
	return text;
}

function buildPlanWidgetFactory(entries: readonly PlanEntryItem[]): OmpWidgetFactory {
	const snapshot = entries.map(entry => ({
		content: sanitizeSingleLine(entry.content, 160),
		status: sanitizeSingleLine(entry.status || "pending", 24).toLowerCase(),
	}));
	const doneCount = snapshot.filter(e => e.status === "completed" || e.status === "done").length;

	return (_ui: OmpUiHost, theme: OmpUiTheme): OmpExtensionRows => ({
		render(width: number): readonly string[] {
			const maxWidth = clampWidth(width);
			const header = truncateLine(`Antigravity Plan (${doneCount}/${snapshot.length})`, maxWidth);
			const rows: string[] = [styleThemeBold(theme, styleThemeFg(theme, "accent", header))];
			const visible = snapshot.slice(0, MAX_PLAN_WIDGET_ENTRIES);

			for (const item of visible) {
				let icon = "○";
				let color = "muted";
				if (item.status === "completed" || item.status === "done") {
					icon = "✓";
					color = "success";
				} else if (item.status === "in_progress" || item.status === "running") {
					icon = "▸";
					color = "accent";
				} else if (item.status === "failed" || item.status === "cancelled") {
					icon = "✗";
					color = "error";
				}
				const line = truncateLine(`  ${icon} ${item.content}`, maxWidth);
				rows.push(styleThemeFg(theme, color, line));
			}

			if (snapshot.length > MAX_PLAN_WIDGET_ENTRIES) {
				const more = truncateLine(`  … +${snapshot.length - MAX_PLAN_WIDGET_ENTRIES} more`, maxWidth);
				rows.push(styleThemeFg(theme, "dim", more));
			}

			return rows;
		},
	});
}

// ============================================================================
// Pure Mode, Flag, Event & Pattern Helpers
// ============================================================================

function parseApprovalMode(raw: string | undefined): AgyApprovalMode {
	const canonical = normalizeAgyModeId(raw);
	if (canonical === "auto") return "auto";
	if (canonical === "accept-edits") return "accept-edits";
	return "default";
}

function resolveDefaultRootDir(env: Record<string, string | undefined>): string {
	const explicit = env.OMP_ANTIGRAVITY_ROOT_DIR?.trim();
	if (explicit) return path.resolve(explicit);
	return path.join(os.homedir(), ".omp", "agent", "antigravity-acp");
}

function stampModelApi(
	models: readonly ProviderModelConfig[],
	apiId: string,
	testModelTag = false,
): ProviderModelConfig[] {
	return models.map(model => ({
		...model,
		id: testModelTag && !model.id.endsWith("-teste") ? `${model.id}-teste` : model.id,
		name: testModelTag && !model.name.startsWith("🧪 ") ? `🧪 ${model.name} [teste]` : model.name,
		api: apiId,
		input: [...model.input],
		cost: { ...model.cost },
		...(model.thinking
			? {
					thinking: {
						...model.thinking,
						efforts: [...model.thinking.efforts],
					},
				}
			: {}),
	}));
}

function isOmpPlanModeActive(ctx: OmpExtensionContext | undefined, fallbackPlanActive: boolean): boolean {
	if (ctx?.mode === "plan") return true;
	const planStatus = ctx?.sessionModes?.getState?.()?.plan?.status;
	if (planStatus === "active") return true;
	if (planStatus === "inactive" || planStatus === "paused") return false;
	return fallbackPlanActive;
}

function extractProviderFromModelSpec(spec: string | undefined): { provider?: string; modelId?: string } {
	if (!spec) return {};
	const trimmed = spec.trim();
	if (!trimmed) return {};
	const slashIdx = trimmed.indexOf("/");
	if (slashIdx > 0) {
		const provider = trimmed.slice(0, slashIdx).trim();
		const rest = trimmed.slice(slashIdx + 1).trim();
		const colonIdx = rest.indexOf(":");
		const modelId = colonIdx > 0 ? rest.slice(0, colonIdx).trim() : rest;
		return { provider, modelId };
	}
	const colonIdx = trimmed.indexOf(":");
	const modelId = colonIdx > 0 ? trimmed.slice(0, colonIdx).trim() : trimmed;
	return { modelId };
}

function extractReadToolFilePath(input: unknown): string | undefined {
	if (!isRecord(input)) return undefined;
	for (const key of ["path", "file_path", "filePath", "target_file", "uri"]) {
		const raw = input[key];
		if (typeof raw === "string" && raw.trim().length > 0) {
			return raw.trim();
		}
	}
	return undefined;
}

function resolveReadToolMediaExtension(rawPath: string): string {
	const queryIdx = rawPath.indexOf("?");
	const withoutQuery = (queryIdx >= 0 ? rawPath.slice(0, queryIdx) : rawPath).trim();
	const directExt = path.extname(withoutQuery).toLowerCase();
	if (AUDIO_AND_VIDEO_EXTENSIONS.has(directExt)) {
		return directExt;
	}
	const withoutSelector = withoutQuery.replace(/:[^/\\]+$/, "");
	return path.extname(withoutSelector).toLowerCase();
}

function hasBinaryReadNotice(content: unknown): boolean {
	if (typeof content === "string") {
		return content.includes("[Cannot read binary file");
	}
	if (!Array.isArray(content)) {
		return false;
	}
	for (const block of content) {
		if (
			isRecord(block) &&
			(block.type === undefined || block.type === "text") &&
			typeof block.text === "string" &&
			block.text.includes("[Cannot read binary file")
		) {
			return true;
		}
	}
	return false;
}

// ============================================================================
// Extension Factory (Headless-Testable) & Default OMP Entrypoint
// ============================================================================

export function createAntigravityExtension(
	options: AntigravityExtensionOptions = {},
): AntigravityExtensionInstance {
	const env = options.env ?? process.env;
	const providerId = options.providerId?.trim() || env.OMP_ANTIGRAVITY_PROVIDER_ID?.trim() || DEFAULT_PROVIDER_ID;
	const apiId = options.apiId?.trim() || env.OMP_ANTIGRAVITY_API_ID?.trim() || DEFAULT_API_ID;

	if (apiId === RESERVED_BUILTIN_API_ID) {
		throw new Error(
			`Extension apiId "${RESERVED_BUILTIN_API_ID}" collides with OMP's reserved built-in KnownApi. Use "${DEFAULT_API_ID}" in extension mode.`,
		);
	}

	const binaryPath = options.binaryPath?.trim() || env.OMP_ANTIGRAVITY_BINARY?.trim() || "agy";
	const rootDir = options.rootDir ? path.resolve(options.rootDir) : resolveDefaultRootDir(env);
	const defaultApprovalMode = options.approvalMode ?? parseApprovalMode(env.OMP_ANTIGRAVITY_APPROVAL_MODE);
	const testModelTag = options.testModelTag ?? env.OMP_ANTIGRAVITY_TEST_TAG === "1";
	const runner = options.runner ?? createBunAgyCommandRunner();
	const clientInfo = options.clientInfo ?? BRIDGE_CLIENT_INFO;
	const clock = options.clock ?? SYSTEM_CLOCK;

	// Bounded in-memory redacted telemetry logger (zero disk writes, zero PII).
	const ringLogger = new RingBufferLogger({
		maxEntries: DEFAULT_RING_BUFFER_MAX_ENTRIES,
		clock,
		delegate: options.logger,
	});
	const effectiveLogger: BridgeLogger = ringLogger;

	const profileStore =
		options.profileStore ??
		new ProfileStore({
			rootDir,
			platform: options.platform,
			env,
			clock,
			logger: effectiveLogger,
		});

	const meteredSpendTracker = new MeteredSpendTracker({
		filePath: path.join(rootDir, "metered-spend.json"),
		clock,
		logger: effectiveLogger,
	});

	const initialConfig = profileStore.load();
	let stepDisplay: StepDisplayMode = initialConfig.stepDisplay ?? "inline";
	let silenceWarningMs: number = initialConfig.silenceWarningMs ?? 600_000;
	let runtimeSessionMode: AgyCanonicalSessionMode | undefined;
	let runtimeSandboxOverride: boolean | undefined;
	let ompPlanModeActive = false;
	const interceptCompaction = options.interceptCompaction ?? initialConfig.interceptCompaction === true;

	const policyAdapters: RouterPolicyAdapter[] = [...(options.policyAdapters ?? [])];
	if (!options.disableAutoNxtPolicy) {
		const nxtAdapter = tryLoadNxtPolicyAdapter({
			providerId,
			env,
			billingPolicyPath: options.nxtBillingPolicyPath,
			subagentPolicyPath: options.nxtSubagentPolicyPath,
			spendTracker: meteredSpendTracker,
			getMonthlySpendUsd: profileId =>
				meteredSpendTracker.getMonthlySpendUsd(
					profileId,
					profileStore.getProfile(profileId)?.billingClass,
				),
			clock,
			logger: effectiveLogger,
		});
		if (nxtAdapter) {
			policyAdapters.push(nxtAdapter);
		}
	}

	const sessionContexts = new Map<string, OmpExtensionContext>();
	const sessionOverflowState = new Map<string, { profileId: string; overflow: boolean }>();
	const availableCommandsBySession = new Map<string, AcpAvailableCommand[]>();
	let latestAvailableCommands: AcpAvailableCommand[] = [];
	let lastActiveContext: OmpExtensionContext | undefined;
	let lastOverflowState: { profileId: string; overflow: boolean } | undefined;
	let activePi: OmpExtensionApi | undefined;

	const isSubagentContext = (ctx?: OmpExtensionContext): boolean => {
		if (!ctx?.agent) return false;
		if (ctx.agent.kind === "sub") return true;
		return typeof ctx.agent.depth === "number" && ctx.agent.depth > 0;
	};

	const getSessionContext = (sessionId?: string): OmpExtensionContext | undefined => {
		if (sessionId) {
			const exact = sessionContexts.get(sessionId);
			if (exact) return exact;
		}
		return lastActiveContext;
	};

	const registerSessionContext = (ctx: OmpExtensionContext): string | undefined => {
		const rawSessionId = ctx.sessionManager?.getSessionId?.();
		const sessionId =
			typeof rawSessionId === "string" && rawSessionId.trim().length > 0 ? rawSessionId : undefined;
		if (sessionId) {
			if (sessionContexts.has(sessionId)) {
				sessionContexts.delete(sessionId);
			}
			sessionContexts.set(sessionId, ctx);
			while (sessionContexts.size > MAX_TRACKED_SESSION_CONTEXTS) {
				const oldestKey = sessionContexts.keys().next().value;
				if (oldestKey === undefined) break;
				sessionContexts.delete(oldestKey);
				sessionOverflowState.delete(oldestKey);
				availableCommandsBySession.delete(oldestKey);
			}
		}
		if (!isSubagentContext(ctx) || !lastActiveContext) {
			lastActiveContext = ctx;
		}
		return sessionId;
	};

	const clearContextTransientUi = (ctx?: OmpExtensionContext): void => {
		if (!ctx) return;
		ctx.ui.setWidget?.(PLAN_WIDGET_KEY, undefined);
		ctx.ui.setWorkingMessage?.(undefined);
	};

	const appendStateEntrySafe = (event: string, data: Record<string, unknown>): void => {
		if (!activePi?.appendEntry) return;
		try {
			activePi.appendEntry("antigravity-acp-state", {
				event,
				providerId,
				timestampMs: clock.now(),
				...data,
			});
		} catch {
			// Runtime may not be initialized or entry persistence may be unavailable.
		}
	};

	// Forward refs wired once router & status bar updater are initialized.
	let routerRef: AccountRouter | undefined;
	let updateStatusBarRef: ((ctx?: OmpExtensionContext, override?: Partial<StatusBadgeInput>) => void) | undefined;

	const usageService =
		options.usageService ??
		new AgyUsageService({
			binaryPath,
			profileStore,
			runner,
			clock,
			logger: effectiveLogger,
			onSnapshot: snapshot => {
				routerRef?.healFromQuota(snapshot);
				routerRef?.saveState();
				updateStatusBarRef?.();
			},
		});

	const accountRouter =
		options.accountRouter ??
		new AccountRouter({
			profileStore,
			usageService,
			policyAdapters,
			providerId,
			clock,
			logger: effectiveLogger,
			statePath: path.join(rootDir, "router-state.json"),
		});
	routerRef = accountRouter;

	if (!options.accountRouter) {
		accountRouter.loadState();
	}

	const hostPool =
		options.hostPool ??
		new AcpHostPool({
			binaryPath,
			processPerSession: true,
			clientInfo,
			logger: effectiveLogger,
			buildProfileEnv: (profile: AccountProfile) =>
				profileStore.buildAgyRuntimeEnv(
					profile,
					runtimeSandboxOverride !== undefined ? { sandbox: runtimeSandboxOverride } : undefined,
				),
		});

	const modelCatalog =
		options.modelCatalog ??
		new AgyModelCatalog({
			binaryPath,
			runner,
			logger: effectiveLogger,
			clock,
		});

	const sessionStore =
		options.sessionStore ??
		new SessionStore({
			rootDir,
			clock,
			logger: effectiveLogger,
		});

	const resolvePermission = async (
		req: AcpPermissionRequest,
		ctxInfo: { sessionId: string; profileId: string; approvalMode?: AgyApprovalMode },
		uiContext?: OmpExtensionContext,
		permOptions?: { signal?: AbortSignal },
	): Promise<AcpPermissionResponse> => {
		return await resolvePermissionWithUi(
			req,
			{
				profileId: ctxInfo.profileId,
				approvalMode: ctxInfo.approvalMode ?? defaultApprovalMode,
				ctx: uiContext ?? getSessionContext(ctxInfo.sessionId),
			},
			permOptions,
		);
	};

	const resolveElicitation = async (
		req: AcpElicitationRequest,
		ctxInfo: { sessionId: string; profileId: string },
		uiContext?: OmpExtensionContext,
		elicitOptions?: { signal?: AbortSignal },
	): Promise<AcpElicitationResponse> => {
		return await resolveElicitationWithUi(
			req,
			uiContext ?? getSessionContext(ctxInfo.sessionId),
			elicitOptions,
		);
	};

	const resolveEffectiveModeForContext = (
		ctx?: OmpExtensionContext,
		sessionId?: string,
	): AgyCanonicalSessionMode => {
		if (isOmpPlanModeActive(ctx, ompPlanModeActive)) {
			return "plan";
		}
		if (runtimeSessionMode !== undefined) {
			return runtimeSessionMode;
		}
		if (sessionId) {
			const engineMode = engine.getActiveMode?.(sessionId);
			if (engineMode) return engineMode;
		}
		return normalizeAgyModeId(defaultApprovalMode) ?? "default";
	};

	const updateStatusBar = (
		ctx?: OmpExtensionContext,
		override?: Partial<StatusBadgeInput>,
	): void => {
		const targetCtx = ctx ?? lastActiveContext;
		if (!targetCtx) return;

		// Hide status bar cleanly when the active OMP model belongs to a different provider.
		if (!override && targetCtx.model?.provider && targetCtx.model.provider !== providerId) {
			targetCtx.ui.setStatus(STATUS_BAR_KEY, undefined);
			return;
		}

		const sessionId = targetCtx.sessionManager?.getSessionId?.() ?? "interactive-default";
		const pin = accountRouter.getSessionPin(sessionId);
		const modelId = targetCtx.model?.id ?? "gemini-4-neon";
		const agentHints = resolveAgentRoutingHints(targetCtx.agent);
		const inspected = accountRouter.inspectEffectiveRule({
			sessionId,
			cwd: targetCtx.cwd,
			modelId,
			modelFamily: classifyModelFamily(modelId),
			agentRole: agentHints.agentRole,
			taskDepth: agentHints.taskDepth,
		});

		const profileId =
			override?.profileId ??
			(pin?.explicit ? pin.profileId : undefined) ??
			inspected.primaryProfileId ??
			profileStore.load().defaultProfileId;
		const profile = profileStore.getProfile(profileId);
		const quotaSnapshot = override?.quotaSnapshot ?? usageService.getCached(profileId);
		const trackedOverflow = sessionOverflowState.get(sessionId) ?? lastOverflowState;
		const overflow =
			override?.overflow ??
			(trackedOverflow?.profileId === profileId ? trackedOverflow.overflow : false);
		const sessionMode =
			override?.sessionMode ?? resolveEffectiveModeForContext(targetCtx, sessionId);

		const badge = formatStatusBadge({
			profileId,
			quotaSnapshot,
			overflow,
			billingClass: override?.billingClass ?? profile?.billingClass,
			sessionMode,
			testModelTag: override?.testModelTag ?? testModelTag,
		});
		targetCtx.ui.setStatus(STATUS_BAR_KEY, badge);
	};
	updateStatusBarRef = updateStatusBar;

	const handleBridgeNotice = (
		level: "info" | "warning" | "error",
		message: string,
		meta?: Record<string, unknown>,
	): void => {
		const clean = sanitizeDisplayText(message);
		const noticeSessionId =
			typeof meta?.sessionId === "string" && meta.sessionId.trim().length > 0
				? meta.sessionId
				: undefined;
		const targetCtx = getSessionContext(noticeSessionId);
		const isOverflow =
			meta?.overflow === true || typeof meta?.overflowFrom === "string";
		if (meta && typeof meta.profileId === "string" && isOverflow) {
			const overflowEntry = { profileId: meta.profileId, overflow: true };
			if (noticeSessionId) {
				sessionOverflowState.set(noticeSessionId, overflowEntry);
			}
			if (!isSubagentContext(targetCtx)) {
				lastOverflowState = overflowEntry;
			}
			updateStatusBar(targetCtx, { profileId: meta.profileId, overflow: true });
		}
		targetCtx?.ui.notify(clean, level);
	};

	const cacheAvailableCommands = (sessionId: string, commands: readonly AcpAvailableCommand[]): void => {
		const copy = commands.map(cmd => ({
			name: cmd.name,
			...(cmd.description !== undefined ? { description: cmd.description } : {}),
			...(cmd.input !== undefined
				? { input: cmd.input.hint !== undefined ? { hint: cmd.input.hint } : {} }
				: {}),
		}));
		if (sessionId) {
			if (availableCommandsBySession.has(sessionId)) {
				availableCommandsBySession.delete(sessionId);
			}
			availableCommandsBySession.set(sessionId, copy);
			while (availableCommandsBySession.size > MAX_CACHED_COMMAND_SESSIONS) {
				const oldest = availableCommandsBySession.keys().next().value;
				if (oldest === undefined) break;
				availableCommandsBySession.delete(oldest);
			}
		}
		if (copy.length > 0) {
			latestAvailableCommands = copy;
		}
	};

	const engine: AntigravityEngineLike =
		options.engine ??
		new AntigravityEngine({
			providerId,
			apiId,
			binaryPath,
			profileStore,
			accountRouter,
			hostPool,
			modelCatalog,
			sessionStore,
			streamFactory: options.streamFactory,
			logger: effectiveLogger,
			clock,
			silenceWarningMs: initialConfig.silenceWarningMs,
			inactivityTimeoutMin: initialConfig.inactivityTimeoutMin,
			stepDisplay,
			onPermissionRequest: async (req, ctxInfo, opts) =>
				await resolvePermission(req, ctxInfo, undefined, opts),
			onElicitationRequest: async (req, ctxInfo, opts) =>
				await resolveElicitation(req, ctxInfo, undefined, opts),
			onNotice: handleBridgeNotice,
			onSessionTitle: info => {
				const targetCtx = getSessionContext(info.sessionId);
				if (isSubagentContext(targetCtx)) return;
				const cleanTitle = sanitizeSingleLine(info.title, 80);
				if (!cleanTitle || !activePi?.setSessionName) return;
				try {
					const existingName = activePi.getSessionName?.();
					if (existingName && existingName.trim().length > 0) {
						return;
					}
					void Promise.resolve(activePi.setSessionName(cleanTitle)).catch(() => {});
				} catch {
					// Runtime action methods may be unavailable before initialization.
				}
			},
			onPlanUpdate: info => {
				const targetCtx = getSessionContext(info.sessionId);
				if (!targetCtx || isSubagentContext(targetCtx) || typeof targetCtx.ui.setWidget !== "function") {
					return;
				}
				if (!info.entries || info.entries.length === 0) {
					targetCtx.ui.setWidget(PLAN_WIDGET_KEY, undefined);
					return;
				}
				targetCtx.ui.setWidget(PLAN_WIDGET_KEY, buildPlanWidgetFactory(info.entries), {
					placement: "aboveEditor",
				});
			},
			onWorkingStatus: info => {
				const targetCtx = getSessionContext(info.sessionId);
				if (!targetCtx || isSubagentContext(targetCtx) || typeof targetCtx.ui.setWorkingMessage !== "function") {
					return;
				}
				if (info.text === undefined || info.text.trim().length === 0) {
					targetCtx.ui.setWorkingMessage(undefined);
				} else {
					targetCtx.ui.setWorkingMessage(sanitizeSingleLine(info.text, 96));
				}
			},
			onAvailableCommands: info => {
				cacheAvailableCommands(info.sessionId, info.commands);
			},
		});

	const capabilities = new AntigravityCapabilitiesService({
		accountRouter,
		hostPool,
		profileStore,
		modelCatalog,
		defaultCwd: () => lastActiveContext?.cwd ?? process.cwd(),
		onNotice: handleBridgeNotice,
		onInteractivePermissionRequest: (req, ctxInfo) =>
			resolvePermission(
				req,
				{ sessionId: ctxInfo.sessionId, profileId: ctxInfo.profileId, approvalMode: defaultApprovalMode },
				undefined,
				{ signal: ctxInfo.signal },
			),
		onInteractiveElicitationRequest: (req, ctxInfo) =>
			resolveElicitation(
				req,
				{ sessionId: ctxInfo.sessionId, profileId: ctxInfo.profileId },
				undefined,
				{ signal: ctxInfo.signal },
			),
		clock,
		logger: effectiveLogger,
	});

	const usageProvider: OmpUsageProvider = usageService.createOmpUsageProvider(
		providerId,
		(accountId?: string) => {
			if (accountId) {
				const explicit = profileStore.getProfile(accountId);
				if (explicit) return explicit;
			}
			const sessionId = lastActiveContext?.sessionManager?.getSessionId?.();
			if (sessionId) {
				const pin = accountRouter.getSessionPin(sessionId);
				if (pin) {
					const pinned = profileStore.getProfile(pin.profileId);
					if (pinned) return pinned;
				}
			}
			const cfg = profileStore.load();
			return profileStore.getProfile(cfg.defaultProfileId) ?? profileStore.listProfiles()[0];
		},
	);

	const getStepDisplay = (): StepDisplayMode => stepDisplay;
	const setStepDisplay = (mode: StepDisplayMode): void => {
		stepDisplay = mode;
		engine.setStepDisplay?.(mode);
	};
	const getSilenceWarningMs = (): number => silenceWarningMs;
	const setSilenceWarningMs = (ms: number): void => {
		silenceWarningMs = Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : 0;
		engine.setSilenceWarningMs?.(silenceWarningMs);
	};
	const getSessionMode = (sessionId?: string): AgyCanonicalSessionMode => {
		const ctx = sessionId ? getSessionContext(sessionId) : lastActiveContext;
		return resolveEffectiveModeForContext(ctx, sessionId);
	};
	const setSessionMode = (mode: AgyCanonicalSessionMode): void => {
		runtimeSessionMode = mode;
		updateStatusBar();
	};
	const getAvailableCommands = (sessionId?: string): AcpAvailableCommand[] => {
		if (sessionId) {
			const cached = availableCommandsBySession.get(sessionId);
			if (cached && cached.length > 0) {
				return cached.map(cmd => ({ ...cmd }));
			}
		}
		const fromEngine = engine.getAvailableCommands?.(sessionId);
		if (fromEngine && fromEngine.length > 0) {
			return fromEngine.map(cmd => ({ ...cmd }));
		}
		return latestAvailableCommands.map(cmd => ({ ...cmd }));
	};
	const getRecentLogs = (limit = 20): RedactedLogEntry[] => ringLogger.getRecentLogs(limit);

	const closeEngineSession = async (sessionId: string): Promise<void> => {
		try {
			await engine.closeSession?.(sessionId);
		} catch (error) {
			effectiveLogger.debug("Best-effort engine.closeSession failed", {
				sessionId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};

	const revokeProfileAuth = async (
		profile: AccountProfile,
		cwd: string,
	): Promise<{ ok: boolean; detail?: string }> => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), AUTH_REVOKE_TIMEOUT_MS);
		timer.unref?.();
		try {
			const lease = await hostPool.acquire({
				profile,
				cwd,
				signal: controller.signal,
			});
			try {
				await lease.client.logout();
				return { ok: true };
			} finally {
				lease.release();
			}
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			effectiveLogger.warn("ACP auth/logout failed during profile revoke", {
				profileId: profile.id,
				error: detail,
			});
			return { ok: false, detail: redactSecrets(detail) };
		} finally {
			clearTimeout(timer);
		}
	};

	const pruneAllIsolatedArtifactsSafe = (): { removedLogs: number; removedLocks: number } => {
		let removedLogs = 0;
		let removedLocks = 0;
		try {
			for (const profile of profileStore.listProfiles()) {
				if (profile.storage !== "isolated") continue;
				const pruned = profileStore.pruneIsolatedArtifacts(profile.id);
				removedLogs += pruned.removedLogs;
				removedLocks += pruned.removedLocks;
			}
		} catch (error) {
			effectiveLogger.debug("Best-effort isolated artifact pruning skipped", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return { removedLogs, removedLocks };
	};

	const shutdown = async (): Promise<void> => {
		sessionStore.flushSync();
		accountRouter.saveState();
		const cleared = new Set<OmpExtensionContext>();
		for (const ctx of sessionContexts.values()) {
			cleared.add(ctx);
			ctx.ui.setStatus(STATUS_BAR_KEY, undefined);
			clearContextTransientUi(ctx);
		}
		if (lastActiveContext && !cleared.has(lastActiveContext)) {
			lastActiveContext.ui.setStatus(STATUS_BAR_KEY, undefined);
			clearContextTransientUi(lastActiveContext);
		}
		sessionContexts.clear();
		sessionOverflowState.clear();
		availableCommandsBySession.clear();
		latestAvailableCommands = [];
		lastActiveContext = undefined;
		lastOverflowState = undefined;

		pruneAllIsolatedArtifactsSafe();

		let timer: Timer | undefined;
		const shutdownPromise = Promise.resolve().then(() => engine.shutdown());
		void shutdownPromise.catch(err => {
			effectiveLogger.warn("Antigravity engine shutdown failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		});

		const timeoutPromise = new Promise<void>(resolve => {
			timer = setTimeout(resolve, SESSION_SHUTDOWN_TIMEOUT_MS);
			timer.unref?.();
		});

		try {
			await Promise.race([shutdownPromise, timeoutPromise]);
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		}
	};

	const evaluateSubagentSpawnPolicy = async (
		event: unknown,
		ctx: OmpExtensionContext,
	): Promise<OmpBeforeSubagentSpawnEventResult | undefined> => {
		if (policyAdapters.length === 0 || !isRecord(event)) {
			return undefined;
		}
		const agentName = typeof event.agent === "string" && event.agent.trim() ? event.agent.trim() : "subagent";
		const rawPatterns = Array.isArray(event.patterns)
			? event.patterns.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
			: [];
		const activeIsOurs = ctx.model?.provider === providerId;
		const targetsOurProvider = (pattern: string): { isOurs: boolean; modelId: string } => {
			const parsed = extractProviderFromModelSpec(pattern);
			if (parsed.provider) {
				return {
					isOurs: parsed.provider === providerId,
					modelId: parsed.modelId || pattern,
				};
			}
			const bare = parsed.modelId || pattern;
			const isKnownOurs = activeIsOurs || Boolean(modelCatalog.getModel(bare));
			return { isOurs: isKnownOurs, modelId: bare };
		};

		const targeted = rawPatterns.map(pattern => ({ pattern, ...targetsOurProvider(pattern) }));
		const hasOurs = targeted.some(item => item.isOurs) || (rawPatterns.length === 0 && activeIsOurs);
		if (!hasOurs) {
			return undefined;
		}

		const nextDepth = Math.max(1, (ctx.agent?.depth ?? 0) + 1);
		const sessionId = ctx.sessionManager?.getSessionId?.();
		const enabledProfiles = profileStore.listProfiles().filter(p => p.enabled);

		const isModelAllowedForSubagent = async (
			modelId: string,
		): Promise<{ allowed: boolean; reason?: string }> => {
			if (enabledProfiles.length === 0) {
				return { allowed: false, reason: "No enabled Antigravity profiles available for subagent spawn." };
			}
			const routeReq: RouteRequest = {
				sessionId,
				cwd: ctx.cwd,
				modelId,
				modelFamily: classifyModelFamily(modelId),
				agentRole: agentName,
				taskDepth: nextDepth,
			};

			let lastDenial: string | undefined;
			for (const profile of enabledProfiles) {
				let profileAllowed = true;
				for (const adapter of policyAdapters) {
					const verdict = adapter.evaluateCandidate?.(profile, routeReq);
					if (verdict && !verdict.allowed) {
						profileAllowed = false;
						lastDenial = verdict.reason ?? `Blocked by policy adapter "${adapter.name}".`;
						break;
					}
					if (profile.billingClass === "metered" && adapter.isWithinMonthlyBudget) {
						const withinBudget = await adapter.isWithinMonthlyBudget(profile);
						if (!withinBudget) {
							profileAllowed = false;
							lastDenial = `Profile "${profile.id}" exceeded monthly metered budget.`;
							break;
						}
					}
				}
				if (profileAllowed) {
					return { allowed: true };
				}
			}

			return {
				allowed: false,
				reason: lastDenial ?? `Subagent model "${modelId}" blocked by policy.`,
			};
		};

		if (rawPatterns.length === 0) {
			const fallbackModelId = ctx.model?.id ?? "gemini-4-neon";
			const check = await isModelAllowedForSubagent(fallbackModelId);
			if (!check.allowed) {
				return { block: true, reason: check.reason };
			}
			return undefined;
		}

		const keptPatterns: string[] = [];
		const blockedReasons: string[] = [];
		for (const item of targeted) {
			if (!item.isOurs) {
				keptPatterns.push(item.pattern);
				continue;
			}
			const check = await isModelAllowedForSubagent(item.modelId);
			if (check.allowed) {
				keptPatterns.push(item.pattern);
			} else if (check.reason) {
				blockedReasons.push(check.reason);
			}
		}

		if (blockedReasons.length === 0) {
			return undefined;
		}
		if (keptPatterns.length === 0) {
			return { block: true, reason: blockedReasons[0] };
		}
		return {
			model: keptPatterns,
			note: blockedReasons[0],
		};
	};

	const register = (pi: OmpExtensionApi): void => {
		activePi = pi;

		// Register CLI flags (`--agy-profile`, `--agy-mode`, `--agy-sandbox`).
		if (typeof pi.registerFlag === "function") {
			pi.registerFlag("agy-profile", {
				type: "string",
				description: "Pin initial Antigravity ACP profile for this session",
			});
			pi.registerFlag("agy-mode", {
				type: "string",
				description: "Initial Antigravity ACP session mode (default|accept-edits|auto|plan)",
			});
			pi.registerFlag("agy-sandbox", {
				type: "boolean",
				description: "Enable `--sandbox` on spawned `agy acp` hosts",
				default: false,
			});
		}

		const applyCliFlags = (sessionId?: string): void => {
			if (typeof pi.getFlag !== "function") return;
			try {
				const rawMode = pi.getFlag("agy-mode");
				if (typeof rawMode === "string" && rawMode.trim().length > 0) {
					const normalized = normalizeAgyModeId(rawMode);
					if (normalized) {
						runtimeSessionMode = normalized;
					}
				}
				const rawSandbox = pi.getFlag("agy-sandbox");
				if (rawSandbox === true) {
					runtimeSandboxOverride = true;
				}
				const rawProfile = pi.getFlag("agy-profile");
				if (sessionId && typeof rawProfile === "string" && rawProfile.trim().length > 0) {
					const profile = profileStore.getProfile(rawProfile.trim());
					if (profile && profile.enabled) {
						accountRouter.pinSession(sessionId, profile.id);
					}
				}
			} catch {
				// `getFlag` may not be ready during load.
			}
		};
		applyCliFlags();

		const capabilityModels = buildCapabilityModels(testModelTag);
		const staticModels = [
			...stampModelApi(modelCatalog.getModels(), apiId, testModelTag),
			...capabilityModels,
		];

		pi.registerProvider(providerId, {
			api: apiId,
			baseUrl: "acp://agy",
			apiKey: "agy-managed",
			models: staticModels,
			fetchDynamicModels: async (): Promise<readonly ProviderModelConfig[]> => {
				const cfg = profileStore.load();
				const profile = profileStore.getProfile(cfg.defaultProfileId) ?? profileStore.listProfiles()[0];
				let probeEnv: Record<string, string | undefined> = env;
				if (profile) {
					try {
						probeEnv = profileStore.buildModelDiscoveryEnv(profile).env;
					} catch (error) {
						effectiveLogger.warn("Failed to build model discovery env; falling back to usage env", {
							profileId: profile.id,
							error: error instanceof Error ? error.message : String(error),
						});
						probeEnv = profileStore.buildUsageProbeEnv(profile).env;
					}
				}
				const discovered = await modelCatalog.discover({
					binaryPath,
					env: probeEnv,
				});
				return [
					...stampModelApi(discovered, apiId, testModelTag),
					...buildCapabilityModels(testModelTag),
				];
			},
			generateImage: (model, request, imgOptions) =>
				capabilities.generateImage(model, request, imgOptions),
			webSearch: params => capabilities.webSearch(params),
			streamSimple: (model, context, streamOptions) => {
				const sessionId = streamOptions?.sessionId;
				const sessionCtx =
					(sessionId ? sessionContexts.get(sessionId) : undefined) ?? lastActiveContext;
				const agentHints = resolveAgentRoutingHints(sessionCtx?.agent);
				const agentRole = streamOptions?.agentRole ?? agentHints.agentRole;
				const taskDepth = streamOptions?.taskDepth ?? agentHints.taskDepth;
				const parentSessionId = streamOptions?.parentSessionId ?? agentHints.parentSessionId;

				let resolvedSessionMode: AgySessionMode | undefined = streamOptions?.sessionMode;
				if (resolvedSessionMode === undefined) {
					if (isOmpPlanModeActive(sessionCtx, ompPlanModeActive)) {
						resolvedSessionMode = "plan";
					} else if (runtimeSessionMode !== undefined) {
						resolvedSessionMode = runtimeSessionMode;
					}
				}

				const mergedOptions: SimpleStreamOptions = {
					...streamOptions,
					cwd: streamOptions?.cwd ?? sessionCtx?.cwd,
					approvalMode: streamOptions?.approvalMode ?? defaultApprovalMode,
					...(resolvedSessionMode !== undefined ? { sessionMode: resolvedSessionMode } : {}),
					...(agentRole !== undefined ? { agentRole } : {}),
					taskDepth,
					...(parentSessionId !== undefined ? { parentSessionId } : {}),
				};
				const stream = engine.streamSimple(model, context, mergedOptions);
				void stream.result().then(
					msg => {
						const payload = msg.providerPayload;
						if (payload) {
							if (payload.billingClass === "metered" && msg.usage.cost.total > 0) {
								meteredSpendTracker.recordMeteredSpendUsd(
									payload.profileId,
									msg.usage.cost.total,
									payload.billingClass,
								);
							}
							const isOverflow = Boolean(payload.overflowFrom);
							const overflowEntry = { profileId: payload.profileId, overflow: isOverflow };
							if (sessionId) {
								sessionOverflowState.set(sessionId, overflowEntry);
							}
							const targetCtx =
								(sessionId ? sessionContexts.get(sessionId) : undefined) ??
								sessionCtx ??
								lastActiveContext;
							if (!isSubagentContext(targetCtx) && taskDepth === 0) {
								lastOverflowState = overflowEntry;
							}
							updateStatusBar(targetCtx, {
								profileId: payload.profileId,
								billingClass: payload.billingClass,
								overflow: isOverflow,
								...(payload.mode ? { sessionMode: normalizeAgyModeId(payload.mode) } : {}),
							});
						}
					},
					() => {
						// Stream errors are already surfaced to OMP via AssistantMessageEventStream.
					},
				);
				return stream;
			},
			usage: usageProvider,
			rules: {
				"pricing-status": "included",
				"preserves-max-output-tokens": false,
				"requires-native-tools": true,
				"image-model": getImageCapabilityModelId(testModelTag),
				"web-search-model": WEB_SEARCH_CATALOG_MODEL_ID,
			},
		});

		registerAgyTools(pi, capabilities);

		const commandDeps: AgyCommandDeps = {
			providerId,
			binaryPath,
			rootDir,
			runner,
			profileStore,
			accountRouter,
			usageService,
			hostPool,
			modelCatalog,
			sessionStore,
			capabilities,
			testModelTag,
			getStepDisplay,
			setStepDisplay,
			getSilenceWarningMs,
			setSilenceWarningMs,
			getApprovalMode: () => defaultApprovalMode,
			getSessionMode,
			setSessionMode,
			getActiveConversationId: sessionId => engine.getActiveConversationId?.(sessionId),
			closeSession: closeEngineSession,
			getAvailableCommands,
			getRecentLogs,
			getMonthlySpendUsd: (profileId, billingClass) =>
				meteredSpendTracker.getMonthlySpendUsd(profileId, billingClass),
			revokeProfileAuth,
			dispatchAcpCommand: async commandLine => {
				if (!pi.sendUserMessage) {
					throw new Error("OMP sendUserMessage runtime is unavailable.");
				}
				await pi.sendUserMessage(commandLine);
			},
			onProfilePinned: (sessionId, profileId) => {
				appendStateEntrySafe("profile_pin", {
					sessionId,
					profileHash: hashProfilePin(providerId, profileId),
				});
			},
			onStatusChanged: ctx => updateStatusBar(ctx),
			env,
			nowMs: () => clock.now(),
		};

		registerAgyCommands(pi, commandDeps);

		// Register non-colliding keyboard shortcut (`alt+g`) to open the Antigravity panel.
		if (typeof pi.registerShortcut === "function") {
			let hasConflict = false;
			if (typeof pi.getShortcutConflict === "function") {
				try {
					hasConflict = Boolean(pi.getShortcutConflict(DEFAULT_PANEL_SHORTCUT));
				} catch {
					// `getShortcutConflict` throws `ExtensionRuntimeNotInitializedError` during load in OMP 19.4.1;
					// proceed to register the default non-colliding chord safely.
					hasConflict = false;
				}
			}
			if (!hasConflict) {
				pi.registerShortcut(DEFAULT_PANEL_SHORTCUT, {
					description: "Open Antigravity ACP panel (accounts, quotas, mode, conversations)",
					handler: async ctx => {
						const res = await openAntigravityPanel(ctx, commandDeps);
						if (res.text) {
							ctx.ui.notify(sanitizeDisplayText(res.text), res.level);
						}
					},
				});
			}
		}

		// =====================================================================
		// OMP Lifecycle & Observability Events
		// =====================================================================

		pi.on("session_start", (_event, ctx) => {
			const sessionId = registerSessionContext(ctx);
			applyCliFlags(sessionId);
			if (sessionId) {
				const binding = sessionStore.get(sessionId);
				if (binding) {
					accountRouter.restoreStickyBinding(sessionId, binding.profileHash);
				}
			}
			updateStatusBar(ctx);
		});

		pi.on("session_switch", (_event, ctx) => {
			clearContextTransientUi(lastActiveContext);
			clearContextTransientUi(ctx);
			const sessionId = registerSessionContext(ctx);
			if (sessionId) {
				sessionOverflowState.delete(sessionId);
				const binding = sessionStore.get(sessionId);
				if (binding) {
					accountRouter.restoreStickyBinding(sessionId, binding.profileHash);
				}
			}
			if (!isSubagentContext(ctx)) {
				lastOverflowState = undefined;
			}
			updateStatusBar(ctx);
		});

		pi.on("session_clear", async (_event, ctx) => {
			const sessionId = registerSessionContext(ctx);
			clearContextTransientUi(ctx);
			if (sessionId) {
				await closeEngineSession(sessionId);
				sessionStore.delete(sessionId);
				sessionStore.flushSync();
				sessionOverflowState.delete(sessionId);
				availableCommandsBySession.delete(sessionId);
			}
			if (!isSubagentContext(ctx)) {
				lastOverflowState = undefined;
			}
			appendStateEntrySafe("session_clear", sessionId ? { sessionId } : {});
			updateStatusBar(ctx);
		});

		pi.on("session_branch", async (event, ctx) => {
			const sessionId = registerSessionContext(ctx);
			clearContextTransientUi(ctx);
			if (sessionId) {
				await closeEngineSession(sessionId);
				sessionOverflowState.delete(sessionId);
				availableCommandsBySession.delete(sessionId);
			}
			if (!isSubagentContext(ctx)) {
				lastOverflowState = undefined;
			}
			const reason = isRecord(event) && typeof event.reason === "string" ? event.reason : undefined;
			appendStateEntrySafe("session_branch", {
				...(sessionId ? { sessionId } : {}),
				...(reason ? { reason } : {}),
				mode: resolveEffectiveModeForContext(ctx, sessionId),
			});
			updateStatusBar(ctx);
		});

		pi.on("session_tree", async (event, ctx) => {
			const sessionId = registerSessionContext(ctx);
			clearContextTransientUi(ctx);
			if (sessionId) {
				await closeEngineSession(sessionId);
				sessionOverflowState.delete(sessionId);
				availableCommandsBySession.delete(sessionId);
			}
			if (!isSubagentContext(ctx)) {
				lastOverflowState = undefined;
			}
			const newLeafId =
				isRecord(event) && typeof event.newLeafId === "string" ? event.newLeafId : undefined;
			appendStateEntrySafe("session_tree", {
				...(sessionId ? { sessionId } : {}),
				...(newLeafId ? { newLeafId } : {}),
				mode: resolveEffectiveModeForContext(ctx, sessionId),
			});
			updateStatusBar(ctx);
		});

		// Flush bindings cleanly AFTER compaction without ever disabling OMP async compaction!
		pi.on("session_compact", () => {
			sessionStore.flushSync();
			accountRouter.saveState();
		});

		pi.on("turn_start", (_event, ctx) => {
			registerSessionContext(ctx);
			if (ctx.model?.provider && ctx.model.provider !== providerId) {
				ctx.ui.setStatus(STATUS_BAR_KEY, undefined);
				clearContextTransientUi(ctx);
				return;
			}
			updateStatusBar(ctx);
		});

		pi.on("before_agent_start", (_event, ctx) => {
			registerSessionContext(ctx);
			if (ctx.model?.provider && ctx.model.provider !== providerId) {
				ctx.ui.setStatus(STATUS_BAR_KEY, undefined);
				clearContextTransientUi(ctx);
				return undefined;
			}
			updateStatusBar(ctx);
			return undefined;
		});

		pi.on("retry_fallback_applied", (event, ctx) => {
			registerSessionContext(ctx);
			const toSpec = isRecord(event) && typeof event.to === "string" ? event.to : undefined;
			const targetProvider = extractProviderFromModelSpec(toSpec).provider ?? ctx.model?.provider;
			if (targetProvider && targetProvider !== providerId) {
				ctx.ui.setStatus(STATUS_BAR_KEY, undefined);
				clearContextTransientUi(ctx);
				return;
			}
			updateStatusBar(ctx);
		});

		pi.on("mode_changed", (event, ctx) => {
			registerSessionContext(ctx);
			if (isRecord(event) && isRecord(event.state) && isRecord(event.state.plan)) {
				ompPlanModeActive = event.state.plan.status === "active";
			}
			updateStatusBar(ctx);
		});

		// Lightweight 0ms nudge when OMP built-in `read` fails or hits binary audio/video media files.
		pi.on("tool_result", event => {
			if (!isRecord(event) || event.toolName !== "read") {
				return undefined;
			}
			const filePath = extractReadToolFilePath(event.input);
			if (!filePath) return undefined;
			const ext = resolveReadToolMediaExtension(filePath);
			if (!AUDIO_AND_VIDEO_EXTENSIONS.has(ext)) {
				return undefined;
			}
			if (event.isError !== true && !hasBinaryReadNotice(event.content)) {
				return undefined;
			}
			return { additionalContext: MEDIA_READ_NUDGE_CONTEXT };
		});

		pi.on("before_subagent_spawn", async (event, ctx) => {
			return await evaluateSubagentSpawnPolicy(event, ctx);
		});

		pi.on("session_shutdown", async (_event, ctx) => {
			const sessionId = ctx?.sessionManager?.getSessionId?.();
			if (sessionId) {
				sessionContexts.delete(sessionId);
				sessionOverflowState.delete(sessionId);
				availableCommandsBySession.delete(sessionId);
			}
			ctx?.ui?.setStatus(STATUS_BAR_KEY, undefined);
			clearContextTransientUi(ctx);
			if (lastActiveContext === ctx) {
				lastActiveContext = sessionContexts.values().next().value;
			}
			if (isSubagentContext(ctx) && sessionContexts.size > 0) {
				if (sessionId) {
					await closeEngineSession(sessionId);
				}
				sessionStore.flushSync();
				accountRouter.saveState();
				return;
			}
			await shutdown();
		});

		// Preserve OMP async compaction for all providers: ONLY register if explicitly opted in.
		if (interceptCompaction) {
			pi.on("session_before_compact", (_event, ctx) => {
				if (ctx.model?.provider !== providerId) {
					return undefined;
				}
				sessionStore.flushSync();
				return undefined;
			});
		}
	};

	return {
		providerId,
		apiId,
		profileStore,
		usageService,
		accountRouter,
		hostPool,
		modelCatalog,
		sessionStore,
		engine,
		capabilities,
		policyAdapters,
		meteredSpendTracker,
		interceptCompaction,
		register,
		resolvePermission,
		resolveElicitation,
		updateStatusBar,
		getStepDisplay,
		setStepDisplay,
		getSessionMode,
		setSessionMode,
		getAvailableCommands,
		getRecentLogs,
		shutdown,
	};
}

/**
 * Default OMP extension factory entrypoint.
 *
 * Registers clean canonical model IDs by default (`gemini-4-neon`,
 * `antigravity-image-generator`, `google`). Side-by-side `-teste` labeling
 * remains opt-in via `OMP_ANTIGRAVITY_TEST_TAG=1`.
 */
export default function antigravityAcpExtension(pi: OmpExtensionApi): void {
	const testModelTag = process.env.OMP_ANTIGRAVITY_TEST_TAG === "1";
	const instance = createAntigravityExtension({ testModelTag });
	instance.register(pi);
}
