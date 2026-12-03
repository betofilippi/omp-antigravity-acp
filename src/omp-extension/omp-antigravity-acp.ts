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
import { BRIDGE_CLIENT_INFO, classifyModelFamily } from "../core/compliance.ts";
import { AntigravityEngine } from "../core/engine.ts";
import { AgyModelCatalog } from "../core/models.ts";
import { ProfileStore, createBunAgyCommandRunner } from "../core/profiles.ts";
import { SessionStore } from "../core/session-store.ts";
import type {
	AccountProfile,
	AcpClientInfo,
	AcpElicitationRequest,
	AcpElicitationResponse,
	AcpPermissionOption,
	AcpPermissionRequest,
	AcpPermissionResponse,
	AgyApprovalMode,
	AgyCommandRunner,
	AssistantMessageEventStream,
	BillingClass,
	BridgeLogger,
	Clock,
	OmpContext,
	OmpImageGenerationOptions,
	OmpImageGenerationRequest,
	OmpImageGenerationResult,
	OmpModel,
	OmpSearchParams,
	OmpSearchResponse,
	OmpUsageProvider,
	ProviderModelConfig,
	QuotaSnapshot,
	RouterPolicyAdapter,
	SimpleStreamOptions,
	StreamFactory,
} from "../core/types.ts";
import { AgyUsageService } from "../core/usage.ts";
import {
	registerAgyCommands,
	resolveAgentRoutingHints,
	sanitizeDisplayText,
	sanitizeSingleLine,
	type StepDisplayMode,
} from "./commands.ts";
import { tryLoadNxtPolicyAdapter } from "./nxt-policy-adapter.ts";
import { registerAgyTools, type OmpRegisteredToolDefinition } from "./tools.ts";

// ============================================================================
// Constants
// ============================================================================

export const DEFAULT_PROVIDER_ID = "antigravity-native";
export const DEFAULT_API_ID = "antigravity-native-acp";
export const RESERVED_BUILTIN_API_ID = "antigravity-acp";
export const STATUS_BAR_KEY = "antigravity-acp";
const SESSION_SHUTDOWN_TIMEOUT_MS = 1_600;
const MAX_TRACKED_SESSION_CONTEXTS = 256;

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
	notify(message: string, type?: "info" | "warning" | "error"): void;
	setStatus(key: string, text: string | undefined): void;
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

export interface OmpExtensionContext {
	ui: OmpUiContext;
	hasUI: boolean;
	cwd: string;
	mode?: string;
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
		event: "session_shutdown",
		handler: (event: unknown, ctx: OmpExtensionContext) => Promise<void> | void,
	): void;
	on(
		event: "session_before_compact",
		handler: (event: unknown, ctx: OmpExtensionContext) => Promise<unknown> | unknown,
	): void;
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
	readonly interceptCompaction: boolean;
	register(pi: OmpExtensionApi): void;
	resolvePermission(
		req: AcpPermissionRequest,
		ctxInfo: { sessionId: string; profileId: string; approvalMode?: AgyApprovalMode },
		uiContext?: OmpExtensionContext,
	): Promise<AcpPermissionResponse>;
	resolveElicitation(
		req: AcpElicitationRequest,
		ctxInfo: { sessionId: string; profileId: string },
		uiContext?: OmpExtensionContext,
	): Promise<AcpElicitationResponse>;
	updateStatusBar(ctx?: OmpExtensionContext, override?: Partial<StatusBadgeInput>): void;
	getStepDisplay(): StepDisplayMode;
	setStepDisplay(mode: StepDisplayMode): void;
	shutdown(): Promise<void>;
}

// ============================================================================
// Pure Helpers: Status Badge, Permission Approval, Elicitation
// ============================================================================

/**
 * Format a compact sanitized OMP status bar badge such as:
 * - `[default · G:74%]`
 * - `[default · G:74% 3P:88%]`
 * - `[work · overflow]`
 */
export function formatStatusBadge(input: StatusBadgeInput): string {
	const safeProfile = sanitizeSingleLine(input.profileId || "default", 24);
	const prefix = input.testModelTag ? "🧪 " : "";
	if (input.overflow) {
		return sanitizeSingleLine(`[${prefix}${safeProfile} · overflow]`, 64);
	}

	const parts: string[] = [];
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
			parts.push(`G:${Math.round(clampFraction(geminiFrac) * 100)}%`);
		}
		if (thirdPartyFrac !== undefined) {
			parts.push(`3P:${Math.round(clampFraction(thirdPartyFrac) * 100)}%`);
		}
	}

	if (parts.length > 0) {
		return sanitizeSingleLine(`[${prefix}${safeProfile} · ${parts.join(" ")}]`, 64);
	}
	if (input.billingClass === "metered") {
		return sanitizeSingleLine(`[${prefix}${safeProfile} · metered]`, 64);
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

/**
 * Resolve ACP `session/request_permission` cleanly against OMP's UI & approval mode.
 * Fails closed (`{ outcome: "cancelled" }`) whenever headless/non-interactive without approval.
 */
export async function resolvePermissionWithUi(
	req: AcpPermissionRequest,
	options: {
		profileId: string;
		approvalMode: AgyApprovalMode;
		ctx?: OmpExtensionContext;
	},
): Promise<AcpPermissionResponse> {
	const allowOnce = findOptionByKind(req.options, ["allow_once", "allow_always"]);
	const allowAlways = findOptionByKind(req.options, ["allow_always", "allow_once"]);
	const rejectOnce = findOptionByKind(req.options, ["reject_once", "reject_always"]);

	if (options.approvalMode === "yolo") {
		return allowOnce
			? { outcome: { outcome: "selected", optionId: allowOnce.optionId } }
			: { outcome: { outcome: "cancelled" } };
	}

	if (options.approvalMode === "auto_edit" && isAutoEditEligible(req.toolCall)) {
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
	}
	if (req.toolCall?.rawInput && Object.keys(req.toolCall.rawInput).length > 0) {
		let inputPreview = "";
		try {
			inputPreview = JSON.stringify(req.toolCall.rawInput);
		} catch {
			inputPreview = "[unserializable input]";
		}
		detailLines.push(`Input: ${sanitizeSingleLine(inputPreview, 300)}`);
	}
	const full = sanitizeDisplayText(detailLines.join("\n"));

	if (typeof ctx.ui.approve === "function") {
		const sessionOption = req.options.find(opt => opt.kind === "allow_always");
		const answer = await ctx.ui.approve({
			compact,
			full,
			...(sessionOption ? { session: sanitizeSingleLine(sessionOption.name, 60) } : {}),
		});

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
		const picked = await ctx.ui.select(compact, items);
		if (picked && labelToId.has(picked)) {
			return { outcome: { outcome: "selected", optionId: labelToId.get(picked)! } };
		}
		return { outcome: { outcome: "cancelled" } };
	}

	return { outcome: { outcome: "cancelled" } };
}

/**
 * Resolve ACP `elicitation/create` cleanly using OMP `askDialog`, `select`, `confirm`, or `input`.
 * Fails closed (`{ action: "cancel" }`) when headless / non-interactive.
 */
export async function resolveElicitationWithUi(
	req: AcpElicitationRequest,
	ctx?: OmpExtensionContext,
): Promise<AcpElicitationResponse> {
	if (!ctx || !ctx.hasUI) {
		return { action: "cancel" };
	}

	const message = sanitizeDisplayText(req.message || "Antigravity needs input");

	if (req.mode === "url" && req.url) {
		const confirmed = await ctx.ui.confirm(
			"Antigravity Authorization",
			sanitizeDisplayText(`${message}\n\nURL: ${req.url}`),
		);
		return confirmed ? { action: "accept" } : { action: "decline" };
	}

	const schema = req.requestedSchema;
	const propsObj =
		schema && typeof schema.properties === "object" && schema.properties !== null && !Array.isArray(schema.properties)
			? (schema.properties as Record<string, Record<string, unknown>>)
			: undefined;

	if (!propsObj || Object.keys(propsObj).length === 0) {
		const value = await ctx.ui.input(sanitizeSingleLine(message, 140));
		if (value === undefined) return { action: "cancel" };
		return { action: "accept", content: { value } };
	}

	const entries = Object.entries(propsObj);
	const allChoiceProps = entries.every(([, prop]) => Array.isArray(prop.enum) && prop.enum.length > 0);

	if (allChoiceProps && typeof ctx.ui.askDialog === "function") {
		const questions: OmpAskDialogQuestion[] = entries.map(([key, prop]) => ({
			id: key,
			header: sanitizeSingleLine(typeof prop.title === "string" ? prop.title : key, 40),
			question: sanitizeSingleLine(
				typeof prop.description === "string" ? prop.description : `${message} (${key})`,
				160,
			),
			options: (prop.enum as unknown[]).map(v => ({
				label: sanitizeSingleLine(String(v), 80),
			})),
		}));

		const dialogResult = await ctx.ui.askDialog(questions);
		if (!dialogResult || dialogResult.kind !== "submit") {
			return { action: "cancel" };
		}

		const content: Record<string, unknown> = {};
		for (const item of dialogResult.results) {
			const picked = item.selectedOptions[0] ?? item.customInput;
			if (picked !== undefined) {
				content[item.id] = picked;
			}
		}
		return { action: "accept", content };
	}

	const required = new Set<string>(
		Array.isArray(schema?.required)
			? (schema.required as unknown[]).filter((r): r is string => typeof r === "string")
			: [],
	);
	const content: Record<string, unknown> = {};

	for (const [key, prop] of entries) {
		const label = sanitizeSingleLine(
			typeof prop.description === "string"
				? prop.description
				: typeof prop.title === "string"
					? prop.title
					: `${message}: ${key}`,
			140,
		);

		if (Array.isArray(prop.enum) && prop.enum.length > 0) {
			const choices = prop.enum.map(v => sanitizeSingleLine(String(v), 80));
			const chosen = await ctx.ui.select(label, choices);
			if (chosen === undefined) {
				if (required.has(key) || entries.length === 1) return { action: "cancel" };
				continue;
			}
			content[key] = chosen;
		} else if (prop.type === "boolean") {
			content[key] = await ctx.ui.confirm(sanitizeSingleLine(key, 60), label);
		} else {
			const text = await ctx.ui.input(label);
			if (text === undefined) {
				if (required.has(key) || entries.length === 1) return { action: "cancel" };
				continue;
			}
			if (prop.type === "number" || prop.type === "integer") {
				const num = Number(text);
				content[key] = Number.isFinite(num) ? num : text;
			} else {
				content[key] = text;
			}
		}
	}

	return { action: "accept", content };
}

function parseApprovalMode(raw: string | undefined): AgyApprovalMode {
	const normalized = (raw ?? "").trim().toLowerCase();
	if (normalized === "yolo") return "yolo";
	if (normalized === "auto_edit" || normalized === "auto-edit") return "auto_edit";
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

	const profileStore =
		options.profileStore ??
		new ProfileStore({
			rootDir,
			platform: options.platform,
			env,
			clock: options.clock,
			logger: options.logger,
		});

	const initialConfig = profileStore.load();
	let stepDisplay: StepDisplayMode = initialConfig.stepDisplay ?? "inline";
	let silenceWarningMs: number = initialConfig.silenceWarningMs ?? 600_000;
	const interceptCompaction = options.interceptCompaction ?? initialConfig.interceptCompaction === true;

	const policyAdapters: RouterPolicyAdapter[] = [...(options.policyAdapters ?? [])];
	if (!options.disableAutoNxtPolicy) {
		const nxtAdapter = tryLoadNxtPolicyAdapter({
			providerId,
			env,
			billingPolicyPath: options.nxtBillingPolicyPath,
			subagentPolicyPath: options.nxtSubagentPolicyPath,
			logger: options.logger,
		});
		if (nxtAdapter) {
			policyAdapters.push(nxtAdapter);
		}
	}

	const sessionContexts = new Map<string, OmpExtensionContext>();
	const sessionOverflowState = new Map<string, { profileId: string; overflow: boolean }>();
	let lastActiveContext: OmpExtensionContext | undefined;
	let lastOverflowState: { profileId: string; overflow: boolean } | undefined;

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
			}
		}
		if (!isSubagentContext(ctx) || !lastActiveContext) {
			lastActiveContext = ctx;
		}
		return sessionId;
	};

	const usageService =
		options.usageService ??
		new AgyUsageService({
			binaryPath,
			profileStore,
			runner,
			clock: options.clock,
			logger: options.logger,
		});

	const accountRouter =
		options.accountRouter ??
		new AccountRouter({
			profileStore,
			usageService,
			policyAdapters,
			providerId,
			clock: options.clock,
			logger: options.logger,
			statePath: path.join(rootDir, "router-state.json"),
		});
	if (!options.accountRouter) {
		accountRouter.loadState();
	}

	const hostPool =
		options.hostPool ??
		new AcpHostPool({
			binaryPath,
			processPerSession: true,
			clientInfo,
			logger: options.logger,
			buildProfileEnv: (profile: AccountProfile) => profileStore.buildAgyRuntimeEnv(profile),
		});

	const modelCatalog =
		options.modelCatalog ??
		new AgyModelCatalog({
			binaryPath,
			runner,
			logger: options.logger,
			clock: options.clock,
		});

	const sessionStore =
		options.sessionStore ??
		new SessionStore({
			rootDir,
			clock: options.clock,
			logger: options.logger,
		});

	const resolvePermission = async (
		req: AcpPermissionRequest,
		ctxInfo: { sessionId: string; profileId: string; approvalMode?: AgyApprovalMode },
		uiContext?: OmpExtensionContext,
	): Promise<AcpPermissionResponse> => {
		return await resolvePermissionWithUi(req, {
			profileId: ctxInfo.profileId,
			approvalMode: ctxInfo.approvalMode ?? defaultApprovalMode,
			ctx: uiContext ?? getSessionContext(ctxInfo.sessionId),
		});
	};

	const resolveElicitation = async (
		req: AcpElicitationRequest,
		ctxInfo: { sessionId: string; profileId: string },
		uiContext?: OmpExtensionContext,
	): Promise<AcpElicitationResponse> => {
		return await resolveElicitationWithUi(req, uiContext ?? getSessionContext(ctxInfo.sessionId));
	};

	const updateStatusBar = (
		ctx?: OmpExtensionContext,
		override?: Partial<StatusBadgeInput>,
	): void => {
		const targetCtx = ctx ?? lastActiveContext;
		if (!targetCtx) return;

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

		const badge = formatStatusBadge({
			profileId,
			quotaSnapshot,
			overflow,
			billingClass: override?.billingClass ?? profile?.billingClass,
			testModelTag: override?.testModelTag ?? testModelTag,
		});
		targetCtx.ui.setStatus(STATUS_BAR_KEY, badge);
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
			logger: options.logger,
			clock: options.clock,
			silenceWarningMs: initialConfig.silenceWarningMs,
			inactivityTimeoutMin: initialConfig.inactivityTimeoutMin,
			stepDisplay,
			onPermissionRequest: async (req, ctxInfo) => await resolvePermission(req, ctxInfo),
			onElicitationRequest: async (req, ctxInfo) => await resolveElicitation(req, ctxInfo),
			onNotice: (level, message, meta) => {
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
			},
		});

	const capabilities = new AntigravityCapabilitiesService({
		accountRouter,
		hostPool,
		profileStore,
		defaultCwd: () => lastActiveContext?.cwd ?? process.cwd(),
		onInteractivePermissionRequest: async (req, ctxInfo) =>
			await resolvePermission(req, { ...ctxInfo, approvalMode: defaultApprovalMode }),
		clock: options.clock,
		logger: options.logger,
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
		const maybeMutable = engine as AntigravityEngineLike & { setStepDisplay?: (m: StepDisplayMode) => void };
		maybeMutable.setStepDisplay?.(mode);
	};
	const getSilenceWarningMs = (): number => silenceWarningMs;
	const setSilenceWarningMs = (ms: number): void => {
		silenceWarningMs = Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : 0;
		const maybeMutable = engine as AntigravityEngineLike & { setSilenceWarningMs?: (v: number) => void };
		maybeMutable.setSilenceWarningMs?.(silenceWarningMs);
	};

	const shutdown = async (): Promise<void> => {
		sessionStore.flushSync();
		accountRouter.saveState();
		const cleared = new Set<OmpExtensionContext>();
		for (const ctx of sessionContexts.values()) {
			cleared.add(ctx);
			ctx.ui.setStatus(STATUS_BAR_KEY, undefined);
		}
		if (lastActiveContext && !cleared.has(lastActiveContext)) {
			lastActiveContext.ui.setStatus(STATUS_BAR_KEY, undefined);
		}
		sessionContexts.clear();
		sessionOverflowState.clear();
		lastActiveContext = undefined;
		lastOverflowState = undefined;

		let timer: Timer | undefined;
		const shutdownPromise = Promise.resolve().then(() => engine.shutdown());
		void shutdownPromise.catch(err => {
			options.logger?.warn("Antigravity engine shutdown failed", {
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

	const register = (pi: OmpExtensionApi): void => {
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
				const probeEnv = profile ? profileStore.buildUsageProbeEnv(profile).env : env;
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

				const mergedOptions: SimpleStreamOptions = {
					...streamOptions,
					cwd: streamOptions?.cwd ?? sessionCtx?.cwd,
					approvalMode: streamOptions?.approvalMode ?? defaultApprovalMode,
					...(agentRole !== undefined ? { agentRole } : {}),
					taskDepth,
					...(parentSessionId !== undefined ? { parentSessionId } : {}),
				};
				const stream = engine.streamSimple(model, context, mergedOptions);
				void stream.result().then(
					msg => {
						const payload = msg.providerPayload;
						if (payload) {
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

		registerAgyCommands(pi, {
			providerId,
			binaryPath,
			runner,
			profileStore,
			accountRouter,
			usageService,
			hostPool,
			getStepDisplay,
			setStepDisplay,
			getSilenceWarningMs,
			setSilenceWarningMs,
			onStatusChanged: ctx => updateStatusBar(ctx),
			env,
			nowMs: options.clock ? () => options.clock!.now() : undefined,
		});

		pi.on("session_start", (_event, ctx) => {
			const sessionId = registerSessionContext(ctx);
			if (sessionId) {
				const binding = sessionStore.get(sessionId);
				if (binding) {
					accountRouter.restoreStickyBinding(sessionId, binding.profileHash);
				}
			}
			updateStatusBar(ctx);
		});

		pi.on("session_switch", (_event, ctx) => {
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

		pi.on("session_shutdown", async (_event, ctx) => {
			const sessionId = ctx?.sessionManager?.getSessionId?.();
			if (sessionId) {
				sessionContexts.delete(sessionId);
				sessionOverflowState.delete(sessionId);
			}
			ctx?.ui?.setStatus(STATUS_BAR_KEY, undefined);
			if (lastActiveContext === ctx) {
				lastActiveContext = sessionContexts.values().next().value;
			}
			if (isSubagentContext(ctx) && sessionContexts.size > 0) {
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
		interceptCompaction,
		register,
		resolvePermission,
		resolveElicitation,
		updateStatusBar,
		getStepDisplay,
		setStepDisplay,
		shutdown,
	};
}

/**
 * Default OMP extension factory entrypoint.
 */
export default function antigravityAcpExtension(pi: OmpExtensionApi): void {
	const providerId = process.env.OMP_ANTIGRAVITY_PROVIDER_ID?.trim() || DEFAULT_PROVIDER_ID;
	const testModelTag =
		process.env.OMP_ANTIGRAVITY_TEST_TAG !== "0" && providerId !== "antigravity";
	const instance = createAntigravityExtension({ testModelTag });
	instance.register(pi);
}
