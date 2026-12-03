/**
 * Shared contracts for omp-antigravity-acp.
 *
 * Strictly zero external dependencies and structurally compatible with
 * `@oh-my-pi/pi-ai` and `@oh-my-pi/pi-coding-agent` (19.4.1 and upstream main).
 * Follows oh-my-pi TypeScript conventions: no `any`, no `ReturnType<>`,
 * ES `#private` fields in classes.
 */

// ============================================================================
// Effort, Models & OMP Message / Event Stream Contracts
// ============================================================================

export type Effort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ThinkingControlMode = "effort" | "budget" | "toggle";

export interface ModelThinkingConfig {
	mode: ThinkingControlMode;
	efforts: Effort[];
	defaultLevel?: Effort;
	requiresEffort?: boolean;
}

export interface ModelCostConfig {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export type ModelKind = "chat" | "tiny" | "image" | "search" | "tts" | "stt" | "embedding" | "rerank" | "video" | "judge";

export interface ProviderModelConfig {
	id: string;
	name: string;
	api?: string;
	kind?: ModelKind;
	reasoning?: boolean;
	thinking?: ModelThinkingConfig;
	input: ("text" | "image")[];
	cost: ModelCostConfig;
	contextWindow: number;
	maxTokens: number;
}

export interface OmpModel extends ProviderModelConfig {
	provider: string;
	api: string;
}

export interface TextContent {
	type: "text";
	text: string;
}

export interface ThinkingContent {
	type: "thinking";
	thinking: string;
	summary?: boolean;
}

export interface ImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

export interface ToolCall {
	type: "toolCall";
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

export type AssistantContentBlock = TextContent | ThinkingContent | ToolCall;
export type UserContentBlock = TextContent | ImageContent;

export interface UserMessage {
	role: "user";
	content: string | UserContentBlock[];
	timestamp?: number;
}

export interface DeveloperMessage {
	role: "developer";
	content: string | TextContent[];
	timestamp?: number;
}

export interface ToolResultMessage {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	content: (TextContent | ImageContent)[];
	isError?: boolean;
	timestamp?: number;
	/** Set by OMP when stale/uneventful tool-result content has been pruned in-place. */
	prunedAt?: number;
}

export interface UsageCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

export interface MessageUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	contextTokens?: number;
	reasoningTokens?: number;
	cost: UsageCost;
}

export type StopReason = "stop" | "length" | "toolUse" | "error" | "aborted";

export interface AntigravityProviderPayload {
	conversationId?: string;
	profileId: string;
	profileHash: string;
	billingClass: BillingClass;
	modelSlug: string;
	effort?: Effort;
	mode?: AgySessionMode;
	overflowFrom?: string;
	overflowReason?: string;
	nativeFileOps?: NativeFileOperation[];
}

export interface AssistantMessage {
	role: "assistant";
	content: AssistantContentBlock[];
	api: string;
	provider: string;
	model: string;
	usage: MessageUsage;
	stopReason: StopReason;
	timestamp: number;
	errorMessage?: string;
	errorStatus?: number;
	errorId?: number;
	/** Set when a failed turn hit a usage/quota limit scoped strictly to the requested model. */
	errorModelScoped?: boolean;
	providerPayload?: AntigravityProviderPayload;
}

export type ContextMessage = UserMessage | DeveloperMessage | AssistantMessage | ToolResultMessage;

export interface OmpToolSchema {
	name: string;
	description?: string;
	parameters?: Record<string, unknown>;
}

export interface OmpContext {
	/**
	 * Present on OMP Context, intentionally NEVER forwarded as a raw harness
	 * system prompt to `agy` (Google ToS §6 compliance).
	 */
	systemPrompt?: string;
	messages: ContextMessage[];
	tools?: OmpToolSchema[];
}

export interface SimpleStreamOptions {
	reasoning?: Effort;
	disableReasoning?: boolean;
	forceReasoningOff?: boolean;
	/**
	 * Hint from OMP (`agent-loop.ts`) to run at the model's lowest effort where
	 * supported without forfeiting cached prefix (e.g. auxiliary/title turns).
	 */
	minimizeEffort?: boolean;
	/**
	 * Mid-turn user steering source supplied by OMP 19.4.1 `agent-loop.ts`
	 * (`LiveSteeringChannel`).
	 */
	liveSteering?: OmpLiveSteering;
	signal?: AbortSignal;
	sessionId?: string;
	cwd?: string;
	apiKey?: string;
	temperature?: number;
	maxTokens?: number;
	/** Optional routing hints when called from OMP or subagent executor. */
	agentRole?: string;
	taskDepth?: number;
	parentSessionId?: string;
	approvalMode?: AgyApprovalMode;
	sessionMode?: AgySessionMode;
	extraDirectories?: string[];
	/**
	 * OMP's `providerSessionState` Map (only present on main thread, never
	 * serialized across worker threads; never rely on it as sole state store).
	 */
	providerSessionState?: Map<string, unknown>;
}

/**
 * Steering batch claimed from an OMP `LiveSteeringChannel`.
 * The provider settles it at most once (`accept()` on handoff, `reject()` to defer).
 */
export interface OmpLiveSteeringClaim {
	readonly messages: readonly UserMessage[];
	/** The server owns the input: OMP records it right after the current response. */
	accept(): void;
	/** Not delivered: OMP sends the input at the next turn boundary. */
	reject(): void;
}

/**
 * Structural contract matching OMP 19.4.1 `LiveSteering` / `LiveSteeringChannel`
 * (`packages/ai/src/types.ts` and `packages/agent/src/live-steering.ts`).
 */
export interface OmpLiveSteering {
	/** Resolves once steering may be claimable, or when `signal` aborts. Never consumes input. */
	wait(signal: AbortSignal): Promise<void>;
	/** Takes the queued steering as provider messages; `undefined` when none is deliverable now. */
	claim(signal: AbortSignal): Promise<OmpLiveSteeringClaim | undefined>;
}

/**
 * Zero-dependency TUI row renderer structurally compatible with OMP 19.4.1
 * `ExtensionRows` (`packages/coding-agent/src/extensibility/extensions/render-types.ts`).
 */
export interface OmpExtensionRows {
	render(width: number): readonly string[];
	isTranscriptBlockCompact?(): boolean;
	handleInput?(data: string): void;
	dispose?(): void;
}

export type AssistantMessageEvent =
	| { type: "start"; partial: AssistantMessage }
	| { type: "text_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "text_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "text_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "thinking_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "thinking_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "thinking_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "toolcall_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "toolcall_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall; partial: AssistantMessage }
	| { type: "done"; reason: "stop" | "length" | "toolUse"; message: AssistantMessage }
	| { type: "error"; reason: "aborted" | "error"; error: AssistantMessage };

export interface AssistantMessageEventStream extends AsyncIterable<AssistantMessageEvent> {
	readonly done: boolean;
	push(event: AssistantMessageEvent): void;
	end(result?: AssistantMessage): void;
	result(): Promise<AssistantMessage>;
}

export type StreamFactory = () => AssistantMessageEventStream;

// ============================================================================
// ACP Protocol Types (JSON-RPC 2.0 over stdio — agy 1.5.22+)
// ============================================================================

export type AcpAuthMethodId =
	| "oauth-personal"
	| "oauth-business"
	| "gemini-api-key"
	| "agent-platform"
	| "terminal-login";

/** Canonical ACP v1 session mode IDs exposed by `agy 1.5.22+`. */
export type AgyCanonicalSessionMode = "default" | "accept-edits" | "auto" | "plan";

/**
 * Approval mode configuration. Includes canonical ACP v1 IDs (`accept-edits`, `auto`)
 * plus legacy aliases (`auto_edit`, `yolo`) for backward compatibility.
 */
export type AgyApprovalMode = "default" | "accept-edits" | "auto" | "auto_edit" | "yolo";

/**
 * Session mode IDs accepted across bridge config, commands, and ACP requests.
 * Legacy aliases (`auto_edit`, `yolo`) normalize via {@link normalizeAgyModeId}.
 */
export type AgySessionMode = "default" | "accept-edits" | "auto" | "plan" | "auto_edit" | "yolo";

/**
 * Normalize legacy or variant Antigravity mode IDs onto canonical ACP v1 mode
 * IDs (`default` | `accept-edits` | `auto` | `plan`).
 *
 * - `auto_edit` / `auto-edit` / `accept_edits` -> `"accept-edits"`
 * - `yolo` -> `"auto"`
 * - `default` / `accept-edits` / `auto` / `plan` -> preserved
 * - empty or unrecognized strings -> `undefined`
 */
export function normalizeAgyModeId(mode: string | undefined | null): AgyCanonicalSessionMode | undefined {
	if (!mode) return undefined;
	const normalized = mode.trim().toLowerCase().replaceAll("_", "-");
	switch (normalized) {
		case "default":
			return "default";
		case "accept-edits":
		case "auto-edit":
		case "autoedit":
			return "accept-edits";
		case "auto":
		case "yolo":
			return "auto";
		case "plan":
			return "plan";
		default:
			return undefined;
	}
}

/**
 * Opt-in, ToS-compliant `agy` CLI/environment knobs (`agy 1.5.5–1.5.22`).
 * Strictly excludes forbidden flags (`--agent`, `--override_user_agent_name`, etc.).
 */
export interface AgyProcessKnobs {
	/** Pass `--sandbox` to `agy acp` (blocks `~/.config` and `~/.git-credentials`). */
	sandbox?: boolean;
	/** Pass `--disable-telemetry` to `agy acp`. */
	disableTelemetry?: boolean;
	/** Sets `AGY_CLI_AUTO_COMPACT_OVERRIDE` (e.g. `"700000"`, `"800K"`, `"80%"`). */
	autoCompactOverride?: string;
	/** Sets `ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP=true`. */
	disableEmbeddedRipgrep?: boolean;
	/** Sets `AGY_CLI_HIDE_ACCOUNT_INFO=true`. */
	hideAccountInfo?: boolean;
}

/**
 * Read-only Antigravity subscription/plan tier metadata surfaced by `agy acp`
 * under `_meta.antigravity.tier` (either a string label or structured object).
 */
export interface AgyTierInfo {
	id?: string;
	name?: string;
	upgradeUri?: string;
	raw?: string | Record<string, unknown>;
}

/**
 * Read-only `_meta` envelope parsed from ACP `initialize` and `session/*`
 * responses. `_meta.antigravity.systemPrompt.append` is intentionally never
 * populated or sent (Google ToS §6 compliance).
 */
export interface AgyClientMeta {
	antigravity?: {
		tier?: AgyTierInfo;
	};
}

export interface AcpAvailableCommand {
	name: string;
	description?: string;
	input?: {
		hint?: string;
	};
}

export interface AcpClientInfo {
	name: string;
	version: string;
}

export interface AcpAuthMethod {
	id: string;
	name: string;
	description?: string;
}

export interface AcpInitializeResult {
	protocolVersion: number;
	agentInfo?: { name: string; version?: string };
	agentCapabilities?: Record<string, unknown>;
	authMethods?: AcpAuthMethod[];
	/** Read-only Antigravity tier metadata parsed from `_meta.antigravity.tier` (if present). */
	tier?: AgyTierInfo;
	/** Read-only parsed `_meta` metadata (strictly read-only; never forwards systemPrompt.append). */
	_meta?: AgyClientMeta;
}

export interface AcpConfigOptionValue {
	value: string;
	name?: string;
	description?: string;
}

export interface AcpConfigOption {
	id: string;
	name?: string;
	type?: string;
	category?: string;
	currentValue?: string;
	options?: AcpConfigOptionValue[];
}

export interface AcpMcpServerHttp {
	type: "http";
	name: string;
	url: string;
	headers?: Array<{ name: string; value: string }>;
}

export interface AcpMcpServerStdio {
	type?: "stdio";
	name: string;
	command: string;
	args?: string[];
	env?: Array<{ name: string; value: string }>;
}

export type AcpMcpServerSpec = AcpMcpServerHttp | AcpMcpServerStdio;

export interface AcpSessionInfo {
	sessionId: string;
	configOptions?: AcpConfigOption[];
	modes?: {
		currentModeId?: string;
		availableModes?: Array<{ id: string; name?: string; description?: string }>;
	};
	/** Read-only Antigravity tier metadata parsed from `_meta.antigravity.tier` (if present). */
	tier?: AgyTierInfo;
	/** Read-only parsed `_meta` metadata. */
	_meta?: AgyClientMeta;
}

export type AcpPromptContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string }
	| {
			type: "resource";
			resource: {
				uri: string;
				mimeType?: string;
				text: string;
			};
	  }
	| { type: "resource_link"; uri: string; name?: string; mimeType?: string };

export interface AcpTurnUsage {
	inputTokens: number;
	outputTokens: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
	thoughtTokens?: number;
	totalTokens?: number;
}

export interface AcpPromptResult {
	stopReason: string;
	usage?: AcpTurnUsage;
}

export interface AcpPermissionOption {
	optionId: string;
	name: string;
	kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface AcpPermissionRequest {
	sessionId: string;
	toolCall?: {
		toolCallId?: string;
		title?: string;
		kind?: string;
		rawInput?: Record<string, unknown>;
		locations?: Array<{ path: string; line?: number }>;
		content?: unknown[];
	};
	options: AcpPermissionOption[];
}

export interface AcpPermissionResponse {
	outcome:
		| { outcome: "selected"; optionId: string }
		| { outcome: "cancelled" };
}

export interface AcpElicitationRequest {
	sessionId?: string;
	message: string;
	mode?: "form" | "url";
	requestedSchema?: Record<string, unknown>;
	url?: string;
}

export interface AcpElicitationResponse {
	action: "accept" | "decline" | "cancel";
	content?: Record<string, unknown>;
}

export interface NativeFileOperation {
	kind: "read" | "edit" | "write" | "delete" | "other";
	path: string;
}

export type AcpSessionUpdate =
	| { kind: "agent_message_chunk"; sessionId: string; text: string }
	| { kind: "agent_thought_chunk"; sessionId: string; text: string }
	| {
			kind: "tool_call";
			sessionId: string;
			toolCallId: string;
			title: string;
			toolKind?: string;
			status?: string;
			rawInput?: Record<string, unknown>;
			locations?: Array<{ path: string; line?: number }>;
	  }
	| {
			kind: "tool_call_update";
			sessionId: string;
			toolCallId: string;
			title?: string;
			status?: string;
			output?: string;
			diff?: string;
			rawOutput?: unknown;
			locations?: Array<{ path: string; line?: number }>;
	  }
	| { kind: "usage_update"; sessionId: string; used: number; size?: number }
	| { kind: "config_option_update"; sessionId: string; configOptions: AcpConfigOption[] }
	| { kind: "current_mode_update"; sessionId: string; currentModeId: string }
	| { kind: "session_info_update"; sessionId: string; title?: string; updatedAt?: string }
	| { kind: "available_commands_update"; sessionId: string; commands: AcpAvailableCommand[] }
	| { kind: "plan"; sessionId: string; entries: Array<{ content: string; status?: string }> }
	| { kind: "unknown"; sessionId: string; rawType: string };

// ============================================================================
// Profiles, Quota & Native Account Router Contracts
// ============================================================================

export type ProfileKind = "agy-acp" | "gemini-api-key" | "agent-platform";
export type BillingClass = "subscription" | "metered";
export type ProfileStorageMode = "default" | "isolated";
export type ModelFamily = "gemini" | "3p";

export interface AccountProfile {
	id: string;
	label: string;
	kind: ProfileKind;
	authMethod: AcpAuthMethodId;
	billingClass: BillingClass;
	storage: ProfileStorageMode;
	/** Optional environment variable name storing a user's official API key (never raw key on disk). */
	apiKeyEnvVar?: string;
	/** Optional Vertex / Agent Platform metadata. */
	vertexConfig?: {
		project?: string;
		location?: string;
	};
	priority: number;
	/** Soft quota reserve floor (0..100). Default 15 for primary subscription profiles. */
	reservePct?: number;
	/** Reclaim hysteresis threshold above reservePct before switching back. */
	reclaimAbovePct?: number;
	maxInFlight?: number;
	monthlyBudgetUsd?: number;
	/** Optional opt-in compliant CLI/env knobs for this profile's `agy acp` host. */
	processKnobs?: AgyProcessKnobs;
	enabled: boolean;
	createdAt?: string;
}

export interface RoutingRuleMatch {
	projectRoot?: string;
	workspaceGlob?: string;
	agentRole?: string;
	taskDepth?: "foreground" | "subagent" | number;
	modelFamily?: ModelFamily;
}

export interface RoutingRule {
	id: string;
	description?: string;
	match: RoutingRuleMatch;
	profileId: string;
	/** Explicit opt-in ordered overflow profiles. */
	overflow?: string[];
	/** Must be explicitly true to allow jumping from subscription to metered billing. */
	allowPaidOverflow?: boolean;
	/** Default true: always emit visible user notice on overflow. */
	notifyOnOverflow?: boolean;
}

export interface ProfilesConfigFile {
	version: 1;
	defaultProfileId: string;
	profiles: AccountProfile[];
	rules: RoutingRule[];
	/** Opt-in: keep false by default so OMP async compaction for other providers is never disabled. */
	interceptCompaction?: boolean;
	/** Non-fatal silence warning threshold in ms (default 600_000 = 10m). 0 disables silence warnings. */
	silenceWarningMs?: number;
	/** Optional hard inactivity timeout in minutes. Defaults to 0 (disabled). */
	inactivityTimeoutMin?: number;
	/** Step display mode in OMP TUI: inline thinking traces or compact cards. */
	stepDisplay?: "inline" | "cards" | "off";
	/** Optional default opt-in compliant CLI/env knobs applied to spawned `agy acp` hosts. */
	processKnobs?: AgyProcessKnobs;
}

export type CooldownScope = "counter:gemini" | "counter:3p" | `model:${string}` | "auth";
export type CooldownState = "healthy" | "reserve_soft" | "cooldown_timed" | "half_open" | "auth_required";

export interface CooldownEntry {
	profileId: string;
	scope: CooldownScope;
	state: CooldownState;
	untilMs?: number;
	consecutiveErrors: number;
	reason?: string;
	updatedAtMs: number;
	halfOpenProbeInFlight?: boolean;
}

export type QuotaBucketId = "gemini-weekly" | "gemini-5h" | "3p-weekly" | "3p-5h";

export interface QuotaBucket {
	id: QuotaBucketId;
	name: string;
	group: ModelFamily;
	window: "5h" | "weekly";
	remainingFraction: number;
	/** Undefined when agy emits epoch-0 sentinel (`1970-01-01T00:00:00Z`). */
	resetsAtMs?: number;
	description?: string;
}

export interface QuotaSnapshot {
	profileId: string;
	fetchedAtMs: number;
	buckets: Partial<Record<QuotaBucketId, QuotaBucket>>;
}

export interface RouteRequest {
	sessionId?: string;
	cwd?: string;
	modelId: string;
	modelFamily: ModelFamily;
	agentRole?: string;
	taskDepth?: number;
	explicitProfileId?: string;
}

export interface RouteDecision {
	profile: AccountProfile;
	profileHash: string;
	reason: "explicit_pin" | "sticky_session" | "rule_match" | "default" | "overflow";
	matchedRuleId?: string;
	overflowFrom?: string;
	overflowReason?: string;
	primaryResetAtMs?: number;
	notifyUser: boolean;
}

export interface RouteFailure {
	ok: false;
	code: "all_profiles_blocked" | "pinned_profile_unavailable" | "no_enabled_profiles";
	message: string;
	earliestResetAtMs?: number;
	profileId?: string;
	/** True when every blocked candidate failed strictly due to a per-model cooldown (`model:<id>`). */
	modelScoped?: boolean;
}

export type RouteOutcome = ({ ok: true } & RouteDecision) | RouteFailure;

/**
 * Optional policy hook allowing host environments (e.g. NXT local policies) to
 * filter/advise profile selection or budget caps without coupling core to any
 * external broker or daemon.
 */
export interface RouterPolicyAdapter {
	readonly name: string;
	/** Return false to forbid a candidate profile for this request (with reason). */
	evaluateCandidate?(
		profile: AccountProfile,
		request: RouteRequest,
	): { allowed: boolean; reason?: string };
	/** Optional monthly spend check for metered profiles. */
	isWithinMonthlyBudget?(profile: AccountProfile): Promise<boolean> | boolean;
	/** Optional callback when overflow or turn usage occurs. */
	onRouteSelected?(decision: RouteDecision, request: RouteRequest): void;
}

// ============================================================================
// OMP UsageProvider & CredentialRankingStrategy Compatible Interfaces
// ============================================================================

export interface OmpUsageLimit {
	id: string;
	label: string;
	scope: {
		provider: string;
		accountId?: string;
		modelId?: string;
		windowId?: string;
		shared?: boolean;
		sharedGroup?: string;
	};
	window?: {
		id: string;
		label: string;
		durationMs?: number;
		resetsAt?: number;
	};
	amount: {
		unit: "percent" | "requests" | "tokens" | "usd" | "unknown";
		usedFraction?: number;
		remainingFraction?: number;
		used?: number;
		remaining?: number;
		limit?: number;
	};
	status?: "ok" | "warning" | "exhausted" | "unknown";
	notes?: string[];
}

export interface OmpUsageReport {
	provider: string;
	fetchedAt: number;
	limits: OmpUsageLimit[];
	notes?: string[];
	metadata?: Record<string, unknown>;
}

export interface OmpUsageProvider {
	id: string;
	cacheVersion?: number;
	validatesCredentials?: boolean;
	retainLastGoodOnFailure?: boolean;
	failureBackoffMs?: number;
	usesRequestKey?: boolean;
	fetchUsage(
		params: {
			provider: string;
			accountId?: string;
			credential?: { accountId?: string };
			signal?: AbortSignal;
		},
		ctx?: { previousReport?: OmpUsageReport },
	): Promise<OmpUsageReport | null>;
}

// ============================================================================
// Error Classification & Session Store Contracts
// ============================================================================

export type ClassifiedErrorKind =
	| "tos_violation"
	| "quota_exhausted"
	| "rate_limit"
	| "auth_required"
	| "aborted"
	| "transport_error"
	| "protocol_error"
	| "unknown";

export interface ClassifiedError {
	kind: ClassifiedErrorKind;
	status: number;
	code: string;
	message: string;
	retryable: boolean;
	rotatable: boolean;
	resetsAtMs?: number;
	modelScoped?: boolean;
}

/** Per-entry digest recorded for delta-sync dedup so in-place OMP tool-result pruning stays matched. */
export interface DeltaLedgerEntry {
	digest: string;
	/** Set for `toolResult` messages so pruned entries (`prunedAt !== undefined`) keep matching by call ID. */
	toolCallId?: string;
}

export interface SessionBindingRecord {
	ompSessionId: string;
	agyConversationId: string;
	profileId: string;
	profileHash: string;
	cwd: string;
	modelId: string;
	modelSlug: string;
	effort?: Effort;
	mode?: AgySessionMode;
	lastSyncedTurnHash?: string;
	lastSyncedDeltaLedger?: DeltaLedgerEntry[];
	lastCompactionHash?: string;
	updatedAtMs: number;
}

// ============================================================================
// OMP Image Generation & Web Search Provider Hook Contracts (Zero External Deps)
// ============================================================================

export interface OmpImageInput {
	data: string;
	mimeType: string;
}

export interface OmpImageGenerationRequest {
	prompt: string;
	inputImages?: OmpImageInput[];
	aspectRatio?: string;
	imageSize?: string;
	count?: number;
}

export interface OmpGeneratedImage {
	data: string;
	mimeType: string;
	size?: string;
	quality?: string;
}

export interface OmpImageGenerationResult {
	images: OmpGeneratedImage[];
	text?: string;
	usage: MessageUsage;
	model?: string;
}

export interface OmpImageGenerationOptions {
	apiKey?: unknown;
	fetch?: unknown;
	signal?: AbortSignal;
	carrier?: OmpModel;
	sessionId?: string;
}

export interface OmpSearchSource {
	title: string;
	url: string;
	snippet?: string;
	publishedDate?: string;
	ageSeconds?: number;
	author?: string;
}

export interface OmpSearchCitation {
	url: string;
	title: string;
	citedText?: string;
}

export interface OmpSearchUsage {
	inputTokens?: number;
	outputTokens?: number;
	searchRequests?: number;
	totalTokens?: number;
}

export interface OmpSearchResponse {
	provider: string;
	answer?: string;
	sources: OmpSearchSource[];
	citations?: OmpSearchCitation[];
	searchQueries?: string[];
	relatedQuestions?: string[];
	usage?: OmpSearchUsage;
	model?: string;
	requestId?: string;
	authMode?: string;
}

export interface OmpSearchParsedQuery {
	raw?: string;
	text?: string;
	sites?: string[];
	excludedSites?: string[];
	inUrl?: string[];
	excludedInUrl?: string[];
	inTitle?: string[];
	excludedInTitle?: string[];
	filetypes?: string[];
	excludedFiletypes?: string[];
	after?: string;
	before?: string;
	language?: string;
}

export interface OmpSearchParams {
	query: string;
	parsedQuery?: OmpSearchParsedQuery;
	limit?: number;
	recency?: "day" | "week" | "month" | "year";
	systemPrompt?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	maxOutputTokens?: number;
	numSearchResults?: number;
	temperature?: number;
	model?: OmpModel;
	sessionId?: string;
}

// ============================================================================
// Injectable System Seams (Clean Offline Testing Without mock.module())
// ============================================================================

export interface SubprocessResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

export interface AgyCommandRunner {
	exec(
		binaryPath: string,
		args: string[],
		options: {
			cwd?: string;
			env: Record<string, string | undefined>;
			timeoutMs?: number;
			signal?: AbortSignal;
		},
	): Promise<SubprocessResult>;
}

export interface Clock {
	now(): number;
}

export interface BridgeLogger {
	debug(message: string, data?: Record<string, unknown>): void;
	info(message: string, data?: Record<string, unknown>): void;
	warn(message: string, data?: Record<string, unknown>): void;
	error(message: string, data?: Record<string, unknown>): void;
}
