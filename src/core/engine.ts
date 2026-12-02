/**
 * AntigravityEngine: main `streamSimple` orchestrator connecting AccountRouter,
 * AcpHostPool, AgyModelCatalog, McpBridgeServer, buildCompliantTurnPrompt,
 * SessionStore, and StepWriter.
 *
 * Critical operational & Google ToS §6 invariants enforced here:
 * 1. All active/parked turn state is keyed by `options?.sessionId` (supports
 *    true concurrent OMP subagents across worker threads).
 * 2. Additive OMP tool calls park the live ACP turn (`stopReason: "toolUse"`)
 *    and resume seamlessly on `role: "toolResult"` re-entry, including a
 *    single-use parked-outcome cache for ≤6ms turn-end races.
 * 3. OMP `role: "developer"` reminders emit a compact non-empty notice +
 *    `stopReason: "stop"` with zero crash or empty-stop retry loops.
 * 4. Monotonic `toolsStartedCount > 0` guard NEVER auto-retries or replays a
 *    prompt once ANY tool (native or MCP) has started.
 * 5. Bounded 1x mid-flight `401 UNAUTHENTICATED` re-auth retry per 5m per
 *    session ONLY when `toolsStartedCount === 0` and no output was emitted.
 * 6. Deceptive `end_turn` notices: `403 TOS_VIOLATION` fails immediately as
 *    `errorStatus: 403` (never `stop`, never rotated); `429` records cooldown
 *    and overflows cleanly ONLY BEFORE any tool/output if explicitly configured.
 * 7. Always re-applies `model`, `thought_level`, and `mode` after
 *    `session/resume` / `session/load`.
 * 8. Park-paused silence warning timer (default 10m; `inactivityTimeoutMin: 0`
 *    disables false kills), paused during permissions/elicitations/parked MCP.
 * 9. Instant `AbortSignal` -> `client.sessionCancel` + `reason: "aborted"`.
 * 10. Synchronous `sessionStore.flushSync()` before emitting terminal `done`.
 */

import * as crypto from "node:crypto";
import {
	AcpRpcError,
	type AcpSessionHandlers,
	type AcpSessionLoadParams,
	type AcpSessionNewParams,
	type AcpSessionPromptParams,
	type AcpSessionResumeParams,
	type AcpSessionSetConfigOptionParams,
	type AcpSessionSetModeParams,
} from "./acp-client.ts";
import type {
	AcpHostAcquireParams,
	AppliedSessionConfigResult,
	DesiredSessionConfig,
} from "./acp-host-pool.ts";
import {
	classifyAgyError,
	detectDeceptiveEndTurnNotice,
	redactSecrets,
} from "./compliance.ts";
import { buildCompliantTurnPrompt, DEVELOPER_REMINDER_NOTICE } from "./context-sync.ts";
import { createLocalAssistantMessageEventStream } from "./event-stream.ts";
import {
	filterAdditiveOmpTools,
	McpBridgeServer,
	type McpBridgeOptions,
	type McpToolResult,
	type ParkedToolCall,
} from "./mcp-bridge.ts";
import type { AcpConfigResolution, ResolvedAgyModelSpec } from "./models.ts";
import type { ProfileEnvBuild } from "./profiles.ts";
import { SessionStore } from "./session-store.ts";
import { StepWriter, type StepDisplayMode } from "./step-writer.ts";
import type {
	AccountProfile,
	AcpAuthMethodId,
	AcpConfigOption,
	AcpElicitationRequest,
	AcpElicitationResponse,
	AcpMcpServerHttp,
	AcpMcpServerSpec,
	AcpPermissionRequest,
	AcpPermissionResponse,
	AcpPromptResult,
	AcpSessionInfo,
	AcpSessionUpdate,
	AgyApprovalMode,
	AgySessionMode,
	AntigravityProviderPayload,
	AssistantMessageEventStream,
	BridgeLogger,
	ClassifiedError,
	Clock,
	CooldownEntry,
	Effort,
	ModelFamily,
	OmpContext,
	OmpModel,
	OmpToolSchema,
	ProfilesConfigFile,
	RouteDecision,
	RouteFailure,
	RouteOutcome,
	RouteRequest,
	SessionBindingRecord,
	SimpleStreamOptions,
	StreamFactory,
	ToolResultMessage,
} from "./types.ts";

const DEFAULT_SILENCE_WARNING_MS = 600_000;
const AUTH_RETRY_WINDOW_MS = 5 * 60 * 1000;
const MAX_OVERFLOW_HOPS = 2;
const MAX_DECEPTIVE_BUFFER_CHARS = 1_200;

const DEFAULT_CLOCK: Clock = { now: () => Date.now() };

const POTENTIAL_DECEPTIVE_PREFIXES: readonly string[] = [
	"⚠",
	"individual quota",
	"quota reached",
	"tos_violation",
	"antigravity access",
	"access suspended",
	"your account",
];

// ============================================================================
// Structural Dependency Interfaces (Satisfied by Real Core Classes & Test Stubs)
// ============================================================================

export interface EngineAcpClient {
	readonly alive: boolean;
	authenticate(methodId: AcpAuthMethodId | string): Promise<void>;
	sessionNew(params: AcpSessionNewParams): Promise<AcpSessionInfo>;
	sessionLoad(params: AcpSessionLoadParams): Promise<AcpSessionInfo>;
	sessionResume(params: AcpSessionResumeParams): Promise<AcpSessionInfo>;
	sessionSetConfigOption(params: AcpSessionSetConfigOptionParams): Promise<AcpConfigOption[]>;
	sessionSetMode(params: AcpSessionSetModeParams): Promise<void>;
	sessionPrompt(params: AcpSessionPromptParams): Promise<AcpPromptResult>;
	sessionCancel(sessionId: string): Promise<void>;
	sessionClose(sessionId: string): Promise<void>;
	close(forceKillMs?: number): Promise<void>;
}

export interface EngineHostLease {
	client: EngineAcpClient;
	profileId: string;
	bindSession(agySessionId: string, handlers?: AcpSessionHandlers): () => void;
	release(): void;
}

export interface EngineHostPool {
	acquire(params: AcpHostAcquireParams): Promise<EngineHostLease>;
	applySessionConfig(
		client: EngineAcpClient,
		session: AcpSessionInfo,
		desired: DesiredSessionConfig,
	): Promise<AppliedSessionConfigResult>;
	shutdownAll(forceKillMs?: number): Promise<void>;
}

export interface EngineProfileStore {
	load(): ProfilesConfigFile;
	getProfile(id: string): AccountProfile | undefined;
	listProfiles(): AccountProfile[];
	buildAgyRuntimeEnv(profile: AccountProfile): ProfileEnvBuild;
}

export interface EngineAccountRouter {
	selectProfile(request: RouteRequest): Promise<RouteOutcome>;
	recordSuccess(profileId: string, modelFamily: ModelFamily, modelId?: string): void;
	recordError(
		profileId: string,
		error: ClassifiedError,
		modelFamily: ModelFamily,
		modelId?: string,
	): CooldownEntry | undefined | void;
	restoreStickyBinding(sessionId: string, profileHash: string): unknown;
	getSessionPin(sessionId: string): unknown;
	pinSession(sessionId: string, profileId: string): unknown;
}

export interface EngineModelCatalog {
	resolveForTurn(
		modelId: string,
		effort?: Effort,
		options?: { disableReasoning?: boolean; forceReasoningOff?: boolean },
	): ResolvedAgyModelSpec;
	resolveAcpConfigValues(
		session: AcpSessionInfo,
		spec: ResolvedAgyModelSpec,
		mode?: AgySessionMode,
	): AcpConfigResolution;
}

export interface EngineMcpBridge {
	start(): Promise<void>;
	stop(): Promise<void>;
	setTools(tools: readonly OmpToolSchema[]): void;
	getAcpServerSpec(): AcpMcpServerHttp;
	resolveToolResult(callId: string, result: McpToolResult): boolean;
	cancelAllPending(reason: string): void;
}

export interface AntigravityEngineOptions {
	providerId: string;
	apiId: string;
	binaryPath: string;
	profileStore: EngineProfileStore;
	accountRouter: EngineAccountRouter;
	hostPool: EngineHostPool;
	modelCatalog: EngineModelCatalog;
	sessionStore: SessionStore;
	streamFactory?: StreamFactory;
	mcpBridgeFactory?: (options: McpBridgeOptions) => EngineMcpBridge;
	logger?: BridgeLogger;
	clock?: Clock;
	silenceWarningMs?: number;
	inactivityTimeoutMin?: number;
	stepDisplay?: StepDisplayMode;
	onPermissionRequest?: (
		req: AcpPermissionRequest,
		ctx: { sessionId: string; profileId: string; approvalMode?: AgyApprovalMode },
	) => Promise<AcpPermissionResponse>;
	onElicitationRequest?: (
		req: AcpElicitationRequest,
		ctx: { sessionId: string; profileId: string },
	) => Promise<AcpElicitationResponse>;
	onNotice?: (
		level: "info" | "warning" | "error",
		message: string,
		meta?: Record<string, unknown>,
	) => void;
}

// ============================================================================
// Park-Pausable Silence Warning & Optional Hard Inactivity Timer
// ============================================================================

class ParkPausableTimer {
	readonly #silenceWarningMs: number;
	readonly #inactivityTimeoutMs: number;
	readonly #clock: Clock;
	readonly #onSilenceWarning: (elapsedMs: number) => void;
	readonly #onInactivityTimeout: (elapsedMs: number) => void;

	#pauseDepth = 0;
	#accumulatedSilenceMs = 0;
	#accumulatedInactivityMs = 0;
	#lastResumedAtMs: number;
	#warningTimer: Timer | undefined;
	#inactivityTimer: Timer | undefined;
	#disposed = false;

	constructor(options: {
		silenceWarningMs: number;
		inactivityTimeoutMs: number;
		clock: Clock;
		onSilenceWarning: (elapsedMs: number) => void;
		onInactivityTimeout: (elapsedMs: number) => void;
	}) {
		this.#silenceWarningMs = Math.max(0, options.silenceWarningMs);
		this.#inactivityTimeoutMs = Math.max(0, options.inactivityTimeoutMs);
		this.#clock = options.clock;
		this.#onSilenceWarning = options.onSilenceWarning;
		this.#onInactivityTimeout = options.onInactivityTimeout;
		this.#lastResumedAtMs = this.#clock.now();
		this.#schedule();
	}

	get paused(): boolean {
		return this.#pauseDepth > 0;
	}

	touch(): void {
		if (this.#disposed) return;
		this.#accumulatedSilenceMs = 0;
		this.#accumulatedInactivityMs = 0;
		this.#lastResumedAtMs = this.#clock.now();
		if (this.#pauseDepth === 0) {
			this.#schedule();
		}
	}

	pause(): void {
		if (this.#disposed) return;
		if (this.#pauseDepth === 0) {
			const delta = Math.max(0, this.#clock.now() - this.#lastResumedAtMs);
			this.#accumulatedSilenceMs += delta;
			this.#accumulatedInactivityMs += delta;
			this.#clearTimers();
		}
		this.#pauseDepth += 1;
	}

	resume(): void {
		if (this.#disposed || this.#pauseDepth === 0) return;
		this.#pauseDepth -= 1;
		if (this.#pauseDepth === 0) {
			this.#lastResumedAtMs = this.#clock.now();
			this.#schedule();
		}
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#clearTimers();
	}

	#clearTimers(): void {
		if (this.#warningTimer) {
			clearTimeout(this.#warningTimer);
			this.#warningTimer = undefined;
		}
		if (this.#inactivityTimer) {
			clearTimeout(this.#inactivityTimer);
			this.#inactivityTimer = undefined;
		}
	}

	#schedule(): void {
		this.#clearTimers();
		if (this.#disposed || this.#pauseDepth > 0) return;

		if (this.#silenceWarningMs > 0) {
			const remaining = Math.max(1, this.#silenceWarningMs - this.#accumulatedSilenceMs);
			this.#warningTimer = setTimeout(() => {
				this.#warningTimer = undefined;
				if (this.#disposed || this.#pauseDepth > 0) return;
				const elapsed = this.#accumulatedSilenceMs + Math.max(0, this.#clock.now() - this.#lastResumedAtMs);
				this.#accumulatedSilenceMs = 0;
				this.#lastResumedAtMs = this.#clock.now();
				this.#onSilenceWarning(elapsed);
				this.#schedule();
			}, remaining);
		}

		if (this.#inactivityTimeoutMs > 0) {
			const remaining = Math.max(1, this.#inactivityTimeoutMs - this.#accumulatedInactivityMs);
			this.#inactivityTimer = setTimeout(() => {
				this.#inactivityTimer = undefined;
				if (this.#disposed || this.#pauseDepth > 0) return;
				const elapsed = this.#accumulatedInactivityMs + Math.max(0, this.#clock.now() - this.#lastResumedAtMs);
				this.#onInactivityTimeout(elapsed);
			}, remaining);
		}
	}
}

// ============================================================================
// Turn State & Helpers
// ============================================================================

interface NativeToolRecord {
	toolCallId: string;
	title: string;
	toolKind?: string;
	status?: string;
	rawInput?: Record<string, unknown>;
	locations?: Array<{ path: string; line?: number }>;
	output?: string;
	diff?: string;
	emitted: boolean;
}

type PromptOutcome =
	| { kind: "result"; result: AcpPromptResult }
	| { kind: "error"; error: unknown };

interface LiveSessionCacheEntry {
	agySessionId: string;
	profileId: string;
	cwd: string;
	client: EngineAcpClient;
	sessionInfo: AcpSessionInfo;
	modelSlug: string;
	effort?: Effort;
	mode?: AgySessionMode;
}

interface ActiveTurnState {
	sessionKey: string;
	agySessionId: string;
	profile: AccountProfile;
	profileHash: string;
	modelSpec: ResolvedAgyModelSpec;
	effectiveMode?: AgySessionMode;
	approvalMode?: AgyApprovalMode;
	cwd: string;
	overflowFrom?: string;
	overflowReason?: string;
	syncedTurnHash?: string;
	compactionHash?: string;

	lease: EngineHostLease;
	leaseReleased: boolean;
	unbindSession: () => void;
	mcpBridge?: EngineMcpBridge;
	timer: ParkPausableTimer;

	/** Monotonic set of started toolCallIds (native, MCP, permission). Never decremented. */
	startedToolIds: Set<string>;
	nativeTools: Map<string, NativeToolRecord>;

	/** Active OMP step's writer (`null` while parked awaiting toolResult re-entry). */
	writer: StepWriter | null;
	detachStepAbort?: () => void;
	/** Waiter for the current step (resolves when parked or finalized). */
	stepGate: PromiseWithResolvers<"parked" | "settled">;

	pendingMcpCalls: Map<string, ParkedToolCall>;
	queuedMcpCalls: ParkedToolCall[];
	emittedMcpCallIds: Set<string>;

	bufferedUpdates: AcpSessionUpdate[];
	/** Single-use outcome cache when ACP finishes while parked (≤6ms race fix). */
	parkedOutcome?: PromptOutcome;
	pendingNoticeBuffer: string;
	latestContextTokens?: number;

	/** True once the turn has parked at least once (detached from initial retry loop). */
	everParked: boolean;
	settled: boolean;
	aborted: boolean;
}

function isPotentialDeceptivePrefix(text: string): boolean {
	if (text.length > MAX_DECEPTIVE_BUFFER_CHARS) return false;
	const normalized = text.trimStart().toLowerCase();
	if (!normalized) return true;
	for (const prefix of POTENTIAL_DECEPTIVE_PREFIXES) {
		if (normalized.startsWith(prefix) || prefix.startsWith(normalized)) {
			return true;
		}
	}
	return false;
}

function isAbortError(err: unknown): boolean {
	return err instanceof Error && (err.name === "AbortError" || /\baborted\b/i.test(err.message));
}

function extractStatusHint(err: unknown): number | undefined {
	if (err instanceof AcpRpcError) {
		if (err.code === 401 || err.code === 403 || err.code === 429) {
			return err.code;
		}
		if (err.data && typeof err.data === "object" && !Array.isArray(err.data)) {
			const rec = err.data as Record<string, unknown>;
			for (const key of ["status", "httpStatus", "http_status", "statusCode", "code"]) {
				const value = rec[key];
				if (typeof value === "number" && value >= 400 && value <= 599) {
					return value;
				}
			}
		}
	}
	if (err && typeof err === "object") {
		const rec = err as Record<string, unknown>;
		for (const key of ["status", "errorStatus", "statusCode"]) {
			const value = rec[key];
			if (typeof value === "number" && value >= 400 && value <= 599) {
				return value;
			}
		}
	}
	return undefined;
}

function extractErrorMessage(err: unknown): string {
	if (err instanceof AcpRpcError) {
		if (err.data && typeof err.data === "object" && !Array.isArray(err.data)) {
			const rec = err.data as Record<string, unknown>;
			const detail =
				typeof rec.message === "string"
					? rec.message
					: typeof rec.details === "string"
						? rec.details
						: typeof rec.error === "string"
							? rec.error
							: undefined;
			if (detail && !err.message.includes(detail)) {
				return `${err.message}: ${detail}`;
			}
		}
		return err.message;
	}
	if (err instanceof Error) return err.message;
	return String(err);
}

function classifyEngineError(err: unknown, nowMs: number): ClassifiedError {
	if (isAbortError(err)) {
		return {
			kind: "aborted",
			status: 499,
			code: "ABORTED",
			message: err instanceof Error && err.message ? err.message : "Turn aborted.",
			retryable: false,
			rotatable: false,
		};
	}

	const rawMessage = extractErrorMessage(err);
	const statusHint = extractStatusHint(err);
	const classified = classifyAgyError(rawMessage, statusHint, nowMs);

	if (classified.kind === "unknown" && err instanceof AcpRpcError) {
		return {
			...classified,
			kind: "protocol_error",
			code: classified.code === "ACP_ERROR" ? `ACP_RPC_${err.code}` : classified.code,
		};
	}

	return classified;
}

function routeFailureToClassifiedError(failure: RouteFailure): ClassifiedError {
	if (failure.code === "pinned_profile_unavailable") {
		const isQuota = failure.earliestResetAtMs !== undefined;
		const isAuth = /\b(auth|login|unauthenticated)\b/i.test(failure.message);
		return {
			kind: isAuth ? "auth_required" : isQuota ? "quota_exhausted" : "unknown",
			status: isAuth ? 401 : isQuota ? 429 : 503,
			code: "PINNED_PROFILE_UNAVAILABLE",
			message: failure.message,
			retryable: false,
			rotatable: false,
			resetsAtMs: failure.earliestResetAtMs,
		};
	}

	if (failure.code === "all_profiles_blocked") {
		const isQuota = failure.earliestResetAtMs !== undefined;
		return {
			kind: isQuota ? "quota_exhausted" : "unknown",
			status: isQuota ? 429 : 503,
			code: "ALL_PROFILES_BLOCKED",
			message: failure.message,
			retryable: false,
			rotatable: false,
			resetsAtMs: failure.earliestResetAtMs,
		};
	}

	return {
		kind: "unknown",
		status: 503,
		code: "NO_ENABLED_PROFILES",
		message: failure.message,
		retryable: false,
		rotatable: false,
	};
}

function mapAcpStopReason(stopReason: string): "stop" | "length" | "aborted" {
	const lower = stopReason.trim().toLowerCase();
	if (lower === "max_tokens" || lower === "length") return "length";
	if (lower === "cancelled" || lower === "canceled" || lower === "aborted") return "aborted";
	return "stop";
}

function extractTrailingToolResults(context: OmpContext): ToolResultMessage[] {
	const out: ToolResultMessage[] = [];
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const msg = context.messages[i];
		if (!msg || msg.role !== "toolResult") break;
		out.unshift(msg);
	}
	return out;
}

function formatToolResultPayload(msg: ToolResultMessage): McpToolResult {
	const parts: string[] = [];
	for (const block of msg.content) {
		if (block.type === "text") {
			parts.push(block.text);
		} else if (block.type === "image") {
			parts.push(`[image: ${block.mimeType}, ${block.data.length} base64 chars]`);
		}
	}
	return {
		text: parts.join("\n"),
		isError: Boolean(msg.isError),
	};
}

function isTerminalNativeToolStatus(status?: string): boolean {
	if (!status) return false;
	const lower = status.trim().toLowerCase();
	return (
		lower === "completed" ||
		lower === "done" ||
		lower === "succeeded" ||
		lower === "success" ||
		lower === "ok" ||
		lower === "failed" ||
		lower === "error" ||
		lower === "cancelled" ||
		lower === "canceled" ||
		lower === "rejected" ||
		lower === "denied"
	);
}

function formatDurationMinutes(ms: number): string {
	const mins = Math.max(1, Math.round(ms / 60_000));
	return `${mins}m`;
}

// ============================================================================
// AntigravityEngine
// ============================================================================

export class AntigravityEngine {
	readonly #providerId: string;
	readonly #apiId: string;
	readonly #binaryPath: string;
	readonly #profileStore: EngineProfileStore;
	readonly #accountRouter: EngineAccountRouter;
	readonly #hostPool: EngineHostPool;
	readonly #modelCatalog: EngineModelCatalog;
	readonly #sessionStore: SessionStore;
	readonly #streamFactory: StreamFactory;
	readonly #mcpBridgeFactory: (options: McpBridgeOptions) => EngineMcpBridge;
	readonly #logger: BridgeLogger | undefined;
	readonly #clock: Clock;
	readonly #silenceWarningMs: number;
	readonly #inactivityTimeoutMin: number;
	#stepDisplay: StepDisplayMode;
	readonly #onPermissionRequest: AntigravityEngineOptions["onPermissionRequest"];
	readonly #onElicitationRequest: AntigravityEngineOptions["onElicitationRequest"];
	readonly #onNotice: AntigravityEngineOptions["onNotice"];

	/** Active/parked turn states keyed by `ompSessionId` (concurrent subagent safe). */
	readonly #activeTurns = new Map<string, ActiveTurnState>();
	/** Warm ACP sessions currently open on a live client, keyed by `ompSessionId`. */
	readonly #liveSessions = new Map<string, LiveSessionCacheEntry>();
	/** Per-session loopback MCP bridges (created lazily only when additive OMP tools exist). */
	readonly #mcpBridges = new Map<string, EngineMcpBridge>();
	/** Last 401 mid-flight retry timestamp per session (1x per 5m guard). */
	readonly #authRetryTimestamps = new Map<string, number>();

	constructor(options: AntigravityEngineOptions) {
		this.#providerId = options.providerId;
		this.#apiId = options.apiId;
		this.#binaryPath = options.binaryPath;
		this.#profileStore = options.profileStore;
		this.#accountRouter = options.accountRouter;
		this.#hostPool = options.hostPool;
		this.#modelCatalog = options.modelCatalog;
		this.#sessionStore = options.sessionStore;
		this.#streamFactory = options.streamFactory ?? createLocalAssistantMessageEventStream;
		this.#mcpBridgeFactory = options.mcpBridgeFactory ?? (opts => new McpBridgeServer(opts));
		this.#logger = options.logger;
		this.#clock = options.clock ?? DEFAULT_CLOCK;
		this.#silenceWarningMs = options.silenceWarningMs ?? DEFAULT_SILENCE_WARNING_MS;
		this.#inactivityTimeoutMin = Math.max(0, options.inactivityTimeoutMin ?? 0);
		this.#stepDisplay = options.stepDisplay ?? "inline";
		this.#onPermissionRequest = options.onPermissionRequest;
		this.#onElicitationRequest = options.onElicitationRequest;
		this.#onNotice = options.onNotice;
	}

	get providerId(): string {
		return this.#providerId;
	}

	get apiId(): string {
		return this.#apiId;
	}

	get binaryPath(): string {
		return this.#binaryPath;
	}

	getStepDisplay(): StepDisplayMode {
		return this.#stepDisplay;
	}

	setStepDisplay(mode: StepDisplayMode): void {
		this.#stepDisplay = mode;
	}

	streamSimple(
		model: OmpModel,
		context: OmpContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream {
		const stream = this.#streamFactory();
		const sessionKey = options?.sessionId?.trim() || `ephemeral_${crypto.randomUUID()}`;

		void this.#runStream(stream, sessionKey, model, context, options).catch(err => {
			this.#logger?.error("Unhandled AntigravityEngine error", {
				sessionId: sessionKey,
				error: err instanceof Error ? redactSecrets(err.message) : String(err),
			});
			if (!stream.done) {
				const fallbackWriter = new StepWriter({
					stream,
					model,
					stepDisplay: this.#stepDisplay,
					clock: this.#clock,
				});
				fallbackWriter.fail(classifyEngineError(err, this.#clock.now()));
			}
		});

		return stream;
	}

	async shutdown(): Promise<void> {
		const cancelTasks: Promise<void>[] = [];

		for (const state of this.#activeTurns.values()) {
			state.aborted = true;
			state.timer.dispose();
			state.detachStepAbort?.();
			state.unbindSession();
			for (const call of state.pendingMcpCalls.values()) {
				call.resolve({ text: "Antigravity engine shutting down.", isError: true });
			}
			state.pendingMcpCalls.clear();
			state.queuedMcpCalls.length = 0;
			if (!state.settled) {
				cancelTasks.push(state.lease.client.sessionCancel(state.agySessionId).catch(() => {}));
			}
			if (state.writer && !state.writer.finished) {
				state.writer.fail(
					{
						kind: "aborted",
						status: 499,
						code: "SHUTDOWN",
						message: "Antigravity engine shut down.",
						retryable: false,
						rotatable: false,
					},
					true,
				);
			}
			this.#releaseLeaseOnce(state);
			state.stepGate.resolve("settled");
		}
		this.#activeTurns.clear();
		this.#liveSessions.clear();

		const bridgeStops: Promise<void>[] = [];
		for (const bridge of this.#mcpBridges.values()) {
			bridgeStops.push(bridge.stop().catch(() => {}));
		}
		this.#mcpBridges.clear();

		await Promise.allSettled([...cancelTasks, ...bridgeStops]);
		await this.#hostPool.shutdownAll();
	}

	// ============================================================================
	// Core Turn Orchestration
	// ============================================================================

	async #runStream(
		stream: AssistantMessageEventStream,
		sessionKey: string,
		model: OmpModel,
		context: OmpContext,
		options?: SimpleStreamOptions,
	): Promise<void> {
		const signal = options?.signal;
		const modelSpec = this.#modelCatalog.resolveForTurn(model.id, options?.reasoning, {
			disableReasoning: options?.disableReasoning,
			forceReasoningOff: options?.forceReasoningOff,
		});

		// 1. Immediate pre-aborted check.
		if (signal?.aborted) {
			const writer = new StepWriter({
				stream,
				model,
				stepDisplay: this.#stepDisplay,
				clock: this.#clock,
			});
			writer.fail(
				{
					kind: "aborted",
					status: 499,
					code: "ABORTED",
					message: "Turn aborted before start.",
					retryable: false,
					rotatable: false,
				},
				true,
			);
			return;
		}

		// 2. Check parked MCP tool re-entry (including ≤6ms single-use parked-outcome cache!).
		const existingTurn = this.#activeTurns.get(sessionKey);
		if (existingTurn && existingTurn.writer === null) {
			const trailingResults = extractTrailingToolResults(context);
			const matchesParked = trailingResults.some(
				res =>
					existingTurn.pendingMcpCalls.has(res.toolCallId) ||
					existingTurn.emittedMcpCallIds.has(res.toolCallId),
			);

			if (matchesParked) {
				await this.#resumeParkedTurn(existingTurn, stream, model, trailingResults, signal);
				return;
			}

			// New non-matching turn replaces stale parked turn cleanly.
			await this.#abandonParkedTurn(existingTurn, "Replaced by a new user turn.");
		}

		// 3. Check OMP developer reminder-only follow-ups (zero ACP round-trip, zero empty-stop loop!).
		const precheck = buildCompliantTurnPrompt({
			context,
			providerId: this.#providerId,
			isResumedSession: true,
		});
		if (precheck.isDeveloperReminderOnly) {
			const writer = new StepWriter({
				stream,
				model,
				stepDisplay: this.#stepDisplay,
				clock: this.#clock,
			});
			writer.text(precheck.reminderNotice || DEVELOPER_REMINDER_NOTICE);
			writer.finish("stop");
			return;
		}

		// 4. Restore sticky profile binding from durable SessionStore (survives omp -c restarts).
		const cwd = options?.cwd ?? process.cwd();
		const persistedBinding = this.#sessionStore.get(sessionKey);
		if (persistedBinding) {
			this.#accountRouter.restoreStickyBinding(sessionKey, persistedBinding.profileHash);
		}

		// 5. Route profile selection.
		const routeRequest: RouteRequest = {
			sessionId: sessionKey,
			cwd,
			modelId: modelSpec.baseId,
			modelFamily: modelSpec.family,
			agentRole: options?.agentRole,
			taskDepth: options?.taskDepth,
		};
		const initialRoute = await this.#accountRouter.selectProfile(routeRequest);
		if (!initialRoute.ok) {
			const writer = new StepWriter({
				stream,
				model,
				stepDisplay: this.#stepDisplay,
				clock: this.#clock,
			});
			writer.fail(routeFailureToClassifiedError(initialRoute));
			return;
		}

		if (initialRoute.notifyUser && initialRoute.reason === "overflow") {
			this.#notifyOverflow(initialRoute);
		}

		// 6. Execute turn with strict zero-replay / 1x bounded 401 / pre-output overflow guards.
		await this.#executeRoutedTurn({
			stream,
			sessionKey,
			model,
			modelSpec,
			context,
			options,
			cwd,
			routeRequest,
			initialRoute,
			persistedBinding,
		});
	}

	async #executeRoutedTurn(params: {
		stream: AssistantMessageEventStream;
		sessionKey: string;
		model: OmpModel;
		modelSpec: ResolvedAgyModelSpec;
		context: OmpContext;
		options?: SimpleStreamOptions;
		cwd: string;
		routeRequest: RouteRequest;
		initialRoute: RouteDecision;
		persistedBinding?: SessionBindingRecord;
	}): Promise<void> {
		const {
			stream,
			sessionKey,
			model,
			modelSpec,
			context,
			options,
			cwd,
			routeRequest,
			persistedBinding,
		} = params;
		const signal = options?.signal;
		const desiredMode: AgySessionMode | undefined = options?.sessionMode ?? options?.approvalMode;

		// Filter additive OMP tools (ToS §6(b): native agy core tools are ALWAYS excluded).
		const additiveTools = filterAdditiveOmpTools(context.tools ?? []);
		let mcpBridge: EngineMcpBridge | undefined;
		let mcpServers: AcpMcpServerSpec[] = [];
		if (additiveTools.length > 0) {
			mcpBridge = await this.#ensureMcpBridge(sessionKey, additiveTools);
			mcpServers = [mcpBridge.getAcpServerSpec()];
		}

		let currentRoute = params.initialRoute;
		let overflowHops = 0;
		let authRetriedThisTurn = false;
		let writer = new StepWriter({
			stream,
			model,
			stepDisplay: this.#stepDisplay,
			billingClass: currentRoute.profile.billingClass,
			clock: this.#clock,
		});

		while (true) {
			if (signal?.aborted) {
				writer.fail(
					{
						kind: "aborted",
						status: 499,
						code: "ABORTED",
						message: "Turn aborted.",
						retryable: false,
						rotatable: false,
					},
					true,
				);
				return;
			}

			// Refresh writer billingClass if we hopped to a different billing class BEFORE any output.
			if (!writer.started) {
				writer = new StepWriter({
					stream,
					model,
					stepDisplay: this.#stepDisplay,
					billingClass: currentRoute.profile.billingClass,
					clock: this.#clock,
				});
			}

			let lease: EngineHostLease | undefined;
			let activeState: ActiveTurnState | undefined;

			try {
				lease = await this.#hostPool.acquire({
					profile: currentRoute.profile,
					cwd,
					ompSessionId: sessionKey,
					useHttpMcp: mcpServers.length > 0,
					signal,
				});

				const opened = await this.#openOrResumeAcpSession({
					sessionKey,
					client: lease.client,
					profile: currentRoute.profile,
					cwd,
					modelSpec,
					desiredMode,
					mcpServers,
					extraDirectories: options?.extraDirectories,
					persistedBinding:
						overflowHops === 0 && persistedBinding?.profileId === currentRoute.profile.id
							? persistedBinding
							: undefined,
				});

				const builtPrompt = buildCompliantTurnPrompt({
					context,
					providerId: this.#providerId,
					isResumedSession: opened.isResumedSession,
					lastSyncedTurnHash: opened.isResumedSession ? persistedBinding?.lastSyncedTurnHash : undefined,
					lastCompactionHash: opened.isResumedSession ? persistedBinding?.lastCompactionHash : undefined,
				});

				if (builtPrompt.blocks.length === 0) {
					lease.release();
					writer.fail({
						kind: "protocol_error",
						status: 400,
						code: "EMPTY_PROMPT",
						message: "No user prompt content available to send to Antigravity ACP.",
						retryable: false,
						rotatable: false,
					});
					return;
				}

				const state = this.#createTurnState({
					sessionKey,
					agySessionId: opened.sessionInfo.sessionId,
					route: currentRoute,
					modelSpec,
					effectiveMode: opened.effectiveMode ?? desiredMode,
					approvalMode: options?.approvalMode,
					cwd,
					syncedTurnHash: builtPrompt.syncedTurnHash,
					compactionHash: builtPrompt.compactionHash,
					lease,
					mcpBridge,
					writer,
				});
				activeState = state;
				this.#activeTurns.set(sessionKey, state);

				// Bind session callbacks right before session/prompt (ignores session/load history replay).
				state.unbindSession = lease.bindSession(state.agySessionId, this.#createSessionHandlers(state));
				this.#attachStepAbort(state, signal);

				// Dispatch prompt; attach single settlement hook so parked turns never lose outcomes!
				const promptPromise = lease.client.sessionPrompt({
					sessionId: state.agySessionId,
					prompt: builtPrompt.blocks,
				});

				const initialOutcome = Promise.withResolvers<
					{ kind: "parked" } | { kind: "already_settled" } | { kind: "settled"; outcome: PromptOutcome }
				>();

				void promptPromise.then(
					result => {
						const outcome: PromptOutcome = { kind: "result", result };
						if (state.everParked) {
							this.#handleDetachedPromptSettlement(state, outcome);
						} else {
							initialOutcome.resolve({ kind: "settled", outcome });
						}
					},
					error => {
						const outcome: PromptOutcome = { kind: "error", error };
						if (state.everParked) {
							this.#handleDetachedPromptSettlement(state, outcome);
						} else {
							initialOutcome.resolve({ kind: "settled", outcome });
						}
					},
				);

				void state.stepGate.promise.then(gate => {
					if (gate === "parked") {
						initialOutcome.resolve({ kind: "parked" });
					} else {
						initialOutcome.resolve({ kind: "already_settled" });
					}
				});

				const turnStepResult = await initialOutcome.promise;

				// If an additive MCP tool parked the turn, step 1 is already finished with `toolUse`!
				if (turnStepResult.kind === "parked") {
					return;
				}

				// If abort or inactivity timeout already finalized this step, exit immediately.
				if (turnStepResult.kind === "already_settled" || state.aborted || state.settled) {
					this.#cleanupCompletedState(state, { keepLiveSession: state.aborted });
					return;
				}

				// Evaluate prompt outcome (normal completion vs deceptive end_turn vs RPC error).
				const resolved = this.#evaluateOutcome(state, turnStepResult.outcome);

				if (resolved.kind === "success") {
					this.#finalizeSuccess(state, resolved.result);
					return;
				}

				if (resolved.kind === "aborted") {
					this.#finalizeAbort(state, resolved.error);
					return;
				}

				// Error path (either RPC error or deceptive end_turn notice):
				const classified = resolved.error;
				const toolsStartedCount = state.startedToolIds.size;
				const canSafelyRetry =
					toolsStartedCount === 0 && !writer.hasVisibleOutput && !state.aborted && !signal?.aborted;

				// 1. Bounded 1x mid-flight 401 retry per 5m per session ONLY when toolsStartedCount === 0!
				if (classified.kind === "auth_required" && canSafelyRetry && !authRetriedThisTurn) {
					const nowMs = this.#clock.now();
					const lastRetry = this.#authRetryTimestamps.get(sessionKey) ?? Number.NEGATIVE_INFINITY;
					if (nowMs - lastRetry >= AUTH_RETRY_WINDOW_MS) {
						authRetriedThisTurn = true;
						this.#authRetryTimestamps.set(sessionKey, nowMs);
						this.#logger?.info("Attempting bounded 1x mid-flight ACP re-authentication", {
							sessionId: sessionKey,
							profileId: currentRoute.profile.id,
						});
						try {
							await lease.client.authenticate(currentRoute.profile.authMethod);
							this.#cleanupCompletedState(state, { keepLiveSession: true });
							continue;
						} catch (reauthErr) {
							this.#logger?.warn("Mid-flight ACP re-authentication failed", {
								sessionId: sessionKey,
								profileId: currentRoute.profile.id,
								error: reauthErr instanceof Error ? redactSecrets(reauthErr.message) : String(reauthErr),
							});
						}
					}
				}

				// 2. Record error in AccountRouter (ToS non-rotatable, 401 auth_required, 429 cooldown).
				this.#accountRouter.recordError(
					currentRoute.profile.id,
					classified,
					modelSpec.family,
					modelSpec.baseId,
				);

				if (classified.kind === "tos_violation") {
					this.#onNotice?.("error", classified.message, {
						code: classified.code,
						status: classified.status,
						profileId: currentRoute.profile.id,
					});
					this.#finalizeError(state, classified);
					return;
				}

				// 3. Explicit opt-in overflow on rotatable 429 ONLY BEFORE any tool/output!
				if (classified.rotatable && canSafelyRetry && overflowHops < MAX_OVERFLOW_HOPS) {
					this.#cleanupCompletedState(state);
					const nextRoute = await this.#accountRouter.selectProfile(routeRequest);
					if (nextRoute.ok && nextRoute.profile.id !== currentRoute.profile.id) {
						overflowHops += 1;
						currentRoute = nextRoute;
						if (nextRoute.notifyUser) {
							this.#notifyOverflow(nextRoute);
						}
						continue;
					}
					// No overflow target available: fail immediately with the classified 429 error.
					state.settled = true;
					writer.fail(classified, false, this.#buildPayload(state));
					return;
				}

				// 4. Non-retryable or post-tool/post-output error: fail immediately (ZERO replay!).
				this.#finalizeError(state, classified);
				return;
			} catch (err) {
				// Pre-prompt setup failure (acquire, sessionNew/Resume, applySessionConfig).
				if (activeState) {
					this.#cleanupCompletedState(activeState);
				} else {
					lease?.release();
				}

				const classified = classifyEngineError(err, this.#clock.now());
				if (classified.kind === "aborted" || signal?.aborted) {
					writer.fail(classified, true);
					return;
				}

				const canRetryPrePrompt = !writer.hasVisibleOutput && !signal?.aborted;

				// Bounded 1x 401 retry even during sessionNew/sessionResume if no tools started!
				if (classified.kind === "auth_required" && canRetryPrePrompt && !authRetriedThisTurn) {
					const nowMs = this.#clock.now();
					const lastRetry = this.#authRetryTimestamps.get(sessionKey) ?? Number.NEGATIVE_INFINITY;
					if (nowMs - lastRetry >= AUTH_RETRY_WINDOW_MS) {
						authRetriedThisTurn = true;
						this.#authRetryTimestamps.set(sessionKey, nowMs);
						try {
							const retryLease = await this.#hostPool.acquire({
								profile: currentRoute.profile,
								cwd,
								ompSessionId: sessionKey,
								useHttpMcp: mcpServers.length > 0,
								signal,
							});
							try {
								await retryLease.client.authenticate(currentRoute.profile.authMethod);
							} finally {
								retryLease.release();
							}
							continue;
						} catch {
							// Fall through to fail cleanly.
						}
					}
				}

				this.#accountRouter.recordError(
					currentRoute.profile.id,
					classified,
					modelSpec.family,
					modelSpec.baseId,
				);

				if (classified.kind === "tos_violation") {
					this.#onNotice?.("error", classified.message, {
						code: classified.code,
						status: classified.status,
						profileId: currentRoute.profile.id,
					});
					writer.fail(classified);
					return;
				}

				if (classified.rotatable && canRetryPrePrompt && overflowHops < MAX_OVERFLOW_HOPS) {
					const nextRoute = await this.#accountRouter.selectProfile(routeRequest);
					if (nextRoute.ok && nextRoute.profile.id !== currentRoute.profile.id) {
						overflowHops += 1;
						currentRoute = nextRoute;
						if (nextRoute.notifyUser) {
							this.#notifyOverflow(nextRoute);
						}
						continue;
					}
				}

				writer.fail(classified);
				return;
			}
		}
	}

	// ============================================================================
	// Parked MCP Tool Round-Trip & ≤6ms Race Recovery
	// ============================================================================

	async #resumeParkedTurn(
		state: ActiveTurnState,
		stream: AssistantMessageEventStream,
		model: OmpModel,
		toolResults: readonly ToolResultMessage[],
		signal?: AbortSignal,
	): Promise<void> {
		const writer = new StepWriter({
			stream,
			model,
			stepDisplay: this.#stepDisplay,
			billingClass: state.profile.billingClass,
			clock: this.#clock,
		});

		state.writer = writer;
		state.stepGate = Promise.withResolvers<"parked" | "settled">();
		this.#attachStepAbort(state, signal);

		// Replay any ACP updates that arrived while parked (e.g. during ≤6ms race window).
		if (state.bufferedUpdates.length > 0) {
			const buffered = state.bufferedUpdates.splice(0);
			for (const update of buffered) {
				this.#applySessionUpdate(state, update);
			}
		}

		// Resume silence/inactivity timers now that host tool execution completed.
		state.timer.resume();

		// Deliver every matching toolResult to its parked MCP call.
		for (const res of toolResults) {
			const payload = formatToolResultPayload(res);
			const parkedCall = state.pendingMcpCalls.get(res.toolCallId);
			if (parkedCall) {
				state.pendingMcpCalls.delete(res.toolCallId);
				parkedCall.resolve(payload);
			} else {
				state.mcpBridge?.resolveToolResult(res.toolCallId, payload);
			}
		}

		// Single-use parked-outcome cache: if ACP finished right before re-entry (≤6ms race),
		// consume the cached outcome immediately and finish cleanly!
		if (state.parkedOutcome) {
			const cached = state.parkedOutcome;
			state.parkedOutcome = undefined;
			this.#settleDetachedWriter(state, cached);
			return;
		}

		// If another parallel MCP tool call arrived while parked, emit it immediately and park again.
		if (state.queuedMcpCalls.length > 0 && !state.settled && !state.aborted && state.writer !== null) {
			const nextCall = state.queuedMcpCalls.shift();
			if (nextCall) {
				this.#parkWithMcpToolCall(state, nextCall);
				return;
			}
		}

		// Wait until this re-entered step either parks on another tool call or finishes!
		await state.stepGate.promise;
	}

	#handleMcpToolCall(sessionKey: string, call: ParkedToolCall): void {
		const state = this.#activeTurns.get(sessionKey);
		if (!state || state.settled || state.aborted) {
			call.resolve({
				text: "No active Antigravity turn to execute this tool call.",
				isError: true,
			});
			return;
		}

		// Monotonic side-effect counter: NEVER decremented!
		state.startedToolIds.add(call.callId);
		state.pendingMcpCalls.set(call.callId, call);
		state.emittedMcpCallIds.add(call.callId);

		if (state.writer === null) {
			// Already parked on a previous tool call: queue for immediate dispatch on re-entry.
			state.queuedMcpCalls.push(call);
			return;
		}

		this.#parkWithMcpToolCall(state, call);
	}

	#parkWithMcpToolCall(state: ActiveTurnState, call: ParkedToolCall): void {
		const writer = state.writer;
		if (!writer || writer.finished) return;

		this.#flushPendingNoticeBuffer(state);
		state.everParked = true;
		state.timer.pause();
		state.detachStepAbort?.();
		state.detachStepAbort = undefined;

		// Persist binding synchronously before emitting toolUse so fast kills keep session ID.
		this.#persistSessionBindingSync(state);

		if (state.latestContextTokens !== undefined) {
			writer.usage(state.latestContextTokens);
		}
		writer.toolCall(call.callId, call.toolName, call.args);
		writer.finish("toolUse", this.#buildPayload(state));

		state.writer = null;
		state.stepGate.resolve("parked");
	}

	#handleDetachedPromptSettlement(state: ActiveTurnState, outcome: PromptOutcome): void {
		if (state.aborted || state.settled) {
			this.#releaseLeaseOnce(state);
			return;
		}

		// If OMP has not re-entered yet (≤6ms parked-outcome race), cache single-use outcome
		// and release the ACP host pool lease immediately so no slot is leaked!
		if (state.writer === null) {
			state.parkedOutcome = outcome;
			state.timer.dispose();
			state.unbindSession();
			this.#releaseLeaseOnce(state);
			return;
		}

		this.#settleDetachedWriter(state, outcome);
	}

	#settleDetachedWriter(state: ActiveTurnState, outcome: PromptOutcome): void {
		const resolved = this.#evaluateOutcome(state, outcome);
		if (resolved.kind === "success") {
			this.#finalizeSuccess(state, resolved.result);
			return;
		}
		if (resolved.kind === "aborted") {
			this.#finalizeAbort(state, resolved.error);
			return;
		}

		// Post-tool error (toolsStartedCount > 0 because an MCP tool ran): NEVER retry or replay!
		this.#accountRouter.recordError(
			state.profile.id,
			resolved.error,
			state.modelSpec.family,
			state.modelSpec.baseId,
		);
		if (resolved.error.kind === "tos_violation") {
			this.#onNotice?.("error", resolved.error.message, {
				code: resolved.error.code,
				status: resolved.error.status,
				profileId: state.profile.id,
			});
		}
		this.#finalizeError(state, resolved.error);
	}

	async #abandonParkedTurn(state: ActiveTurnState, reason: string): Promise<void> {
		this.#activeTurns.delete(state.sessionKey);
		state.aborted = true;
		state.timer.dispose();
		state.detachStepAbort?.();
		state.unbindSession();

		for (const call of state.pendingMcpCalls.values()) {
			call.resolve({ text: reason, isError: true });
		}
		state.pendingMcpCalls.clear();
		state.queuedMcpCalls.length = 0;

		if (!state.settled && !state.leaseReleased) {
			await state.lease.client.sessionCancel(state.agySessionId).catch(() => {});
		}
		this.#releaseLeaseOnce(state);
		state.stepGate.resolve("settled");
	}

	// ============================================================================
	// Session Establishment, Config Re-Application & Callbacks
	// ============================================================================

	async #openOrResumeAcpSession(params: {
		sessionKey: string;
		client: EngineAcpClient;
		profile: AccountProfile;
		cwd: string;
		modelSpec: ResolvedAgyModelSpec;
		desiredMode?: AgySessionMode;
		mcpServers: AcpMcpServerSpec[];
		extraDirectories?: string[];
		persistedBinding?: SessionBindingRecord;
	}): Promise<{
		sessionInfo: AcpSessionInfo;
		isResumedSession: boolean;
		effectiveMode?: AgySessionMode;
	}> {
		const {
			sessionKey,
			client,
			profile,
			cwd,
			modelSpec,
			desiredMode,
			mcpServers,
			extraDirectories,
			persistedBinding,
		} = params;

		// 1. Check warm in-memory session on this exact alive client.
		const cached = this.#liveSessions.get(sessionKey);
		if (
			cached &&
			cached.client === client &&
			client.alive &&
			cached.profileId === profile.id &&
			cached.cwd === cwd
		) {
			const needsConfigUpdate =
				cached.modelSlug !== modelSpec.modelSlug ||
				cached.effort !== modelSpec.effort ||
				(desiredMode !== undefined && cached.mode !== desiredMode);

			let effectiveMode = cached.mode;
			if (needsConfigUpdate) {
				const applied = await this.#applyModelAndModeConfig(
					client,
					cached.sessionInfo,
					modelSpec,
					desiredMode,
				);
				cached.sessionInfo = {
					...cached.sessionInfo,
					configOptions: applied.configOptions.length > 0 ? applied.configOptions : cached.sessionInfo.configOptions,
				};
				cached.modelSlug = modelSpec.modelSlug;
				cached.effort = modelSpec.effort;
				if (applied.modeApplied) {
					effectiveMode = applied.modeApplied as AgySessionMode;
					cached.mode = effectiveMode;
				} else if (desiredMode) {
					effectiveMode = desiredMode;
					cached.mode = desiredMode;
				}
			}

			return {
				sessionInfo: cached.sessionInfo,
				isResumedSession: true,
				effectiveMode,
			};
		}

		// 2. Try resuming/loading durable binding from SessionStore (e.g. after omp -c or host restart).
		let sessionInfo: AcpSessionInfo | undefined;
		let isResumedSession = false;

		if (persistedBinding && persistedBinding.profileId === profile.id && persistedBinding.cwd === cwd) {
			try {
				sessionInfo = await client.sessionResume({
					sessionId: persistedBinding.agyConversationId,
					cwd,
					mcpServers,
					additionalDirectories: extraDirectories,
				});
				isResumedSession = true;
			} catch (resumeErr) {
				this.#logger?.debug("ACP session/resume failed; attempting session/load", {
					sessionId: sessionKey,
					agyConversationId: persistedBinding.agyConversationId,
					error: resumeErr instanceof Error ? redactSecrets(resumeErr.message) : String(resumeErr),
				});
				try {
					sessionInfo = await client.sessionLoad({
						sessionId: persistedBinding.agyConversationId,
						cwd,
						mcpServers,
						additionalDirectories: extraDirectories,
					});
					isResumedSession = true;
				} catch (loadErr) {
					this.#logger?.debug("ACP session/load failed; creating fresh session with context recovery", {
						sessionId: sessionKey,
						agyConversationId: persistedBinding.agyConversationId,
						error: loadErr instanceof Error ? redactSecrets(loadErr.message) : String(loadErr),
					});
				}
			}
		}

		// 3. Fallback to fresh session/new.
		if (!sessionInfo) {
			sessionInfo = await client.sessionNew({
				cwd,
				mcpServers,
				additionalDirectories: extraDirectories,
			});
			isResumedSession = false;
		}

		// 4. ALWAYS re-apply model, thought_level, and mode after session/new, session/resume, or session/load!
		const applied = await this.#applyModelAndModeConfig(client, sessionInfo, modelSpec, desiredMode);
		const updatedSessionInfo: AcpSessionInfo = {
			...sessionInfo,
			configOptions: applied.configOptions.length > 0 ? applied.configOptions : sessionInfo.configOptions,
		};
		const effectiveMode = (applied.modeApplied as AgySessionMode | undefined) ?? desiredMode;

		this.#liveSessions.set(sessionKey, {
			agySessionId: updatedSessionInfo.sessionId,
			profileId: profile.id,
			cwd,
			client,
			sessionInfo: updatedSessionInfo,
			modelSlug: modelSpec.modelSlug,
			effort: modelSpec.effort,
			mode: effectiveMode,
		});

		return {
			sessionInfo: updatedSessionInfo,
			isResumedSession,
			effectiveMode,
		};
	}

	async #applyModelAndModeConfig(
		client: EngineAcpClient,
		sessionInfo: AcpSessionInfo,
		modelSpec: ResolvedAgyModelSpec,
		desiredMode?: AgySessionMode,
	): Promise<AppliedSessionConfigResult> {
		const resolved = this.#modelCatalog.resolveAcpConfigValues(sessionInfo, modelSpec, desiredMode);
		return this.#hostPool.applySessionConfig(client, sessionInfo, {
			model: resolved.model ?? modelSpec.modelSlug,
			modelSlug: resolved.model ?? modelSpec.modelSlug,
			thoughtLevel: resolved.thoughtLevel,
			effort: modelSpec.effort,
			mode: resolved.modeUpdate ?? resolved.mode ?? desiredMode,
			alwaysReapply: true,
		});
	}

	async #ensureMcpBridge(sessionKey: string, additiveTools: readonly OmpToolSchema[]): Promise<EngineMcpBridge> {
		let bridge = this.#mcpBridges.get(sessionKey);
		if (!bridge) {
			bridge = this.#mcpBridgeFactory({
				serverName: "omp-additive-tools",
				onToolCall: call => this.#handleMcpToolCall(sessionKey, call),
				logger: this.#logger,
			});
			this.#mcpBridges.set(sessionKey, bridge);
			await bridge.start();
		}
		bridge.setTools(additiveTools);
		return bridge;
	}

	#createTurnState(params: {
		sessionKey: string;
		agySessionId: string;
		route: RouteDecision;
		modelSpec: ResolvedAgyModelSpec;
		effectiveMode?: AgySessionMode;
		approvalMode?: AgyApprovalMode;
		cwd: string;
		syncedTurnHash?: string;
		compactionHash?: string;
		lease: EngineHostLease;
		mcpBridge?: EngineMcpBridge;
		writer: StepWriter;
	}): ActiveTurnState {
		const state: ActiveTurnState = {
			sessionKey: params.sessionKey,
			agySessionId: params.agySessionId,
			profile: params.route.profile,
			profileHash: params.route.profileHash,
			modelSpec: params.modelSpec,
			effectiveMode: params.effectiveMode,
			approvalMode: params.approvalMode,
			cwd: params.cwd,
			overflowFrom: params.route.overflowFrom,
			overflowReason: params.route.overflowReason,
			syncedTurnHash: params.syncedTurnHash,
			compactionHash: params.compactionHash,
			lease: params.lease,
			leaseReleased: false,
			unbindSession: () => {},
			mcpBridge: params.mcpBridge,
			timer: new ParkPausableTimer({
				silenceWarningMs: this.#silenceWarningMs,
				inactivityTimeoutMs: this.#inactivityTimeoutMin > 0 ? this.#inactivityTimeoutMin * 60_000 : 0,
				clock: this.#clock,
				onSilenceWarning: elapsedMs => {
					const msg = `Antigravity turn has been quiet for ${formatDurationMinutes(elapsedMs)} (still running; cancel/abort to stop).`;
					this.#logger?.warn(msg, {
						sessionId: params.sessionKey,
						profileId: params.route.profile.id,
						elapsedMs,
					});
					this.#onNotice?.("warning", msg, {
						sessionId: params.sessionKey,
						profileId: params.route.profile.id,
						elapsedMs,
					});
				},
				onInactivityTimeout: elapsedMs => {
					this.#handleInactivityTimeout(state, elapsedMs);
				},
			}),
			startedToolIds: new Set<string>(),
			nativeTools: new Map<string, NativeToolRecord>(),
			writer: params.writer,
			stepGate: Promise.withResolvers<"parked" | "settled">(),
			pendingMcpCalls: new Map<string, ParkedToolCall>(),
			queuedMcpCalls: [],
			emittedMcpCallIds: new Set<string>(),
			bufferedUpdates: [],
			pendingNoticeBuffer: "",
			everParked: false,
			settled: false,
			aborted: false,
		};
		return state;
	}

	#createSessionHandlers(state: ActiveTurnState): AcpSessionHandlers {
		return {
			onSessionUpdate: update => {
				if (state.settled || state.aborted) return;
				state.timer.touch();

				// Track monotonic started tools immediately even if parked!
				if (update.kind === "tool_call" || update.kind === "tool_call_update") {
					state.startedToolIds.add(update.toolCallId);
				}

				if (state.writer === null) {
					state.bufferedUpdates.push(update);
					return;
				}
				this.#applySessionUpdate(state, update);
			},
			onPermissionRequest: async req => {
				if (req.toolCall?.toolCallId) {
					state.startedToolIds.add(req.toolCall.toolCallId);
				} else {
					state.startedToolIds.add(`perm_${state.startedToolIds.size + 1}`);
				}
				if (!this.#onPermissionRequest) {
					return { outcome: { outcome: "cancelled" } };
				}
				state.timer.pause();
				try {
					return await this.#onPermissionRequest(req, {
						sessionId: state.sessionKey,
						profileId: state.profile.id,
						approvalMode: state.approvalMode,
					});
				} finally {
					state.timer.resume();
					state.timer.touch();
				}
			},
			onElicitationRequest: async req => {
				if (!this.#onElicitationRequest) {
					return { action: "decline" };
				}
				state.timer.pause();
				try {
					return await this.#onElicitationRequest(req, {
						sessionId: state.sessionKey,
						profileId: state.profile.id,
					});
				} finally {
					state.timer.resume();
					state.timer.touch();
				}
			},
		};
	}

	#applySessionUpdate(state: ActiveTurnState, update: AcpSessionUpdate): void {
		const writer = state.writer;
		if (!writer || writer.finished) return;

		switch (update.kind) {
			case "agent_thought_chunk": {
				this.#flushPendingNoticeBuffer(state);
				writer.thinking(update.text);
				return;
			}
			case "agent_message_chunk": {
				if (
					state.startedToolIds.size === 0 &&
					!writer.hasVisibleOutput &&
					isPotentialDeceptivePrefix(state.pendingNoticeBuffer + update.text)
				) {
					state.pendingNoticeBuffer += update.text;
					return;
				}
				this.#flushPendingNoticeBuffer(state);
				writer.text(update.text);
				return;
			}
			case "tool_call": {
				this.#flushPendingNoticeBuffer(state);
				state.startedToolIds.add(update.toolCallId);
				const rec: NativeToolRecord = {
					toolCallId: update.toolCallId,
					title: update.title,
					toolKind: update.toolKind,
					status: update.status,
					rawInput: update.rawInput,
					locations: update.locations,
					emitted: false,
				};
				state.nativeTools.set(update.toolCallId, rec);
				if (isTerminalNativeToolStatus(update.status)) {
					rec.emitted = true;
					writer.nativeToolStep(rec);
				}
				return;
			}
			case "tool_call_update": {
				this.#flushPendingNoticeBuffer(state);
				state.startedToolIds.add(update.toolCallId);
				const prev = state.nativeTools.get(update.toolCallId);
				const merged: NativeToolRecord = {
					toolCallId: update.toolCallId,
					title: update.title ?? prev?.title ?? "tool",
					toolKind: prev?.toolKind,
					status: update.status ?? prev?.status,
					rawInput: prev?.rawInput,
					locations: update.locations ?? prev?.locations,
					output: update.output ?? prev?.output,
					diff: update.diff ?? prev?.diff,
					emitted: prev?.emitted ?? false,
				};
				state.nativeTools.set(update.toolCallId, merged);

				if (isTerminalNativeToolStatus(merged.status) && !merged.emitted) {
					merged.emitted = true;
					writer.nativeToolStep(merged);
				}
				return;
			}
			case "usage_update": {
				state.latestContextTokens = update.used;
				writer.usage(update.used);
				return;
			}
			case "config_option_update": {
				const live = this.#liveSessions.get(state.sessionKey);
				if (live && live.agySessionId === state.agySessionId) {
					live.sessionInfo = {
						...live.sessionInfo,
						configOptions: update.configOptions,
					};
				}
				return;
			}
			case "current_mode_update": {
				const nextMode = update.currentModeId as AgySessionMode;
				state.effectiveMode = nextMode;
				const live = this.#liveSessions.get(state.sessionKey);
				if (live && live.agySessionId === state.agySessionId) {
					live.mode = nextMode;
				}
				return;
			}
			case "plan":
			case "unknown":
				return;
		}
	}

	#attachStepAbort(state: ActiveTurnState, signal?: AbortSignal): void {
		state.detachStepAbort?.();
		state.detachStepAbort = undefined;
		if (!signal) return;

		const onAbort = (): void => {
			if (state.settled || state.aborted) return;
			state.aborted = true;
			void state.lease.client.sessionCancel(state.agySessionId).catch(() => {});
			for (const call of state.pendingMcpCalls.values()) {
				call.resolve({ text: "Turn aborted by caller.", isError: true });
			}
			state.pendingMcpCalls.clear();
			state.queuedMcpCalls.length = 0;

			this.#finalizeAbort(state, {
				kind: "aborted",
				status: 499,
				code: "ABORTED",
				message: "Turn aborted by caller.",
				retryable: false,
				rotatable: false,
			});
		};

		if (signal.aborted) {
			onAbort();
			return;
		}

		signal.addEventListener("abort", onAbort, { once: true });
		state.detachStepAbort = () => {
			signal.removeEventListener("abort", onAbort);
		};
	}

	#handleInactivityTimeout(state: ActiveTurnState, elapsedMs: number): void {
		if (state.settled || state.aborted) return;
		void state.lease.client.sessionCancel(state.agySessionId).catch(() => {});
		const err: ClassifiedError = {
			kind: "transport_error",
			status: 408,
			code: "INACTIVITY_TIMEOUT",
			message: `Antigravity ACP turn exceeded configured inactivity timeout (${formatDurationMinutes(elapsedMs)}).`,
			retryable: false,
			rotatable: false,
		};
		this.#finalizeError(state, err);
	}

	// ============================================================================
	// Outcome Evaluation & Finalization
	// ============================================================================

	#evaluateOutcome(
		state: ActiveTurnState,
		outcome: PromptOutcome,
	):
		| { kind: "success"; result: AcpPromptResult }
		| { kind: "aborted"; error: ClassifiedError }
		| { kind: "error"; error: ClassifiedError } {
		if (outcome.kind === "error") {
			const classified = classifyEngineError(outcome.error, this.#clock.now());
			if (classified.kind === "aborted") {
				return { kind: "aborted", error: classified };
			}
			return { kind: "error", error: classified };
		}

		const mappedStop = mapAcpStopReason(outcome.result.stopReason);
		if (mappedStop === "aborted") {
			return {
				kind: "aborted",
				error: {
					kind: "aborted",
					status: 499,
					code: "ABORTED",
					message: "ACP turn cancelled.",
					retryable: false,
					rotatable: false,
				},
			};
		}

		// Inspect deceptive `end_turn` notices (`403 TOS_VIOLATION` / `429` quota exhaustion).
		const candidateText = state.pendingNoticeBuffer || state.writer?.streamedText || "";
		const deceptive = detectDeceptiveEndTurnNotice(candidateText, this.#clock.now());
		if (deceptive) {
			return { kind: "error", error: deceptive };
		}

		return { kind: "success", result: outcome.result };
	}

	#finalizeSuccess(state: ActiveTurnState, result: AcpPromptResult): void {
		if (state.settled) return;
		state.settled = true;

		const writer = state.writer;
		this.#flushPendingNoticeBuffer(state);
		this.#flushRemainingNativeTools(state);

		if (writer && !writer.finished) {
			writer.usage(state.latestContextTokens, result.usage);
		}

		this.#accountRouter.recordSuccess(
			state.profile.id,
			state.modelSpec.family,
			state.modelSpec.baseId,
		);

		// Synchronous atomic flush BEFORE emitting `done` so fast `omp -p` exits keep `omp -c` bindings!
		this.#persistSessionBindingSync(state);

		const mappedStop = mapAcpStopReason(result.stopReason);
		const finalReason: "stop" | "length" = mappedStop === "length" ? "length" : "stop";
		const payload = this.#buildPayload(state);

		this.#cleanupCompletedState(state, { keepLiveSession: true });

		if (writer && !writer.finished) {
			writer.finish(finalReason, payload);
		}
	}

	#finalizeError(state: ActiveTurnState, error: ClassifiedError): void {
		if (state.settled) return;
		state.settled = true;

		const writer = state.writer;
		const payload = this.#buildPayload(state);

		this.#cleanupCompletedState(state);

		if (writer && !writer.finished) {
			writer.fail(error, false, payload);
		}
	}

	#finalizeAbort(state: ActiveTurnState, error: ClassifiedError): void {
		if (state.settled) return;
		state.settled = true;
		state.aborted = true;

		const writer = state.writer;
		const payload = this.#buildPayload(state);

		this.#cleanupCompletedState(state, { keepLiveSession: true });

		if (writer && !writer.finished) {
			writer.fail(error, true, payload);
		}
	}

	#cleanupCompletedState(
		state: ActiveTurnState,
		options?: { keepLiveSession?: boolean },
	): void {
		if (this.#activeTurns.get(state.sessionKey) === state) {
			this.#activeTurns.delete(state.sessionKey);
		}
		if (!options?.keepLiveSession) {
			const live = this.#liveSessions.get(state.sessionKey);
			if (live && live.agySessionId === state.agySessionId) {
				this.#liveSessions.delete(state.sessionKey);
			}
		}
		state.timer.dispose();
		state.detachStepAbort?.();
		state.detachStepAbort = undefined;
		state.unbindSession();
		this.#releaseLeaseOnce(state);
		state.stepGate.resolve("settled");
	}

	#releaseLeaseOnce(state: ActiveTurnState): void {
		if (state.leaseReleased) return;
		state.leaseReleased = true;
		state.lease.release();
	}

	#flushPendingNoticeBuffer(state: ActiveTurnState): void {
		if (!state.pendingNoticeBuffer) return;
		const text = state.pendingNoticeBuffer;
		state.pendingNoticeBuffer = "";
		state.writer?.text(text);
	}

	#flushRemainingNativeTools(state: ActiveTurnState): void {
		const writer = state.writer;
		if (!writer || writer.finished) return;
		for (const rec of state.nativeTools.values()) {
			if (!rec.emitted) {
				rec.emitted = true;
				writer.nativeToolStep(rec);
			}
		}
	}

	#persistSessionBindingSync(state: ActiveTurnState): void {
		this.#sessionStore.set({
			ompSessionId: state.sessionKey,
			agyConversationId: state.agySessionId,
			profileId: state.profile.id,
			profileHash: state.profileHash,
			cwd: state.cwd,
			modelId: state.modelSpec.baseId,
			modelSlug: state.modelSpec.modelSlug,
			effort: state.modelSpec.effort,
			mode: state.effectiveMode,
			lastSyncedTurnHash: state.syncedTurnHash,
			lastCompactionHash: state.compactionHash,
			updatedAtMs: this.#clock.now(),
		});
		this.#sessionStore.flushSync();
	}

	#buildPayload(state: ActiveTurnState): AntigravityProviderPayload {
		const payload: AntigravityProviderPayload = {
			conversationId: state.agySessionId,
			profileId: state.profile.id,
			profileHash: state.profileHash,
			billingClass: state.profile.billingClass,
			modelSlug: state.modelSpec.modelSlug,
		};
		if (state.modelSpec.effort !== undefined) payload.effort = state.modelSpec.effort;
		if (state.effectiveMode !== undefined) payload.mode = state.effectiveMode;
		if (state.overflowFrom !== undefined) payload.overflowFrom = state.overflowFrom;
		if (state.overflowReason !== undefined) payload.overflowReason = state.overflowReason;
		return payload;
	}

	#notifyOverflow(decision: RouteDecision): void {
		const from = decision.overflowFrom ? ` from "${decision.overflowFrom}"` : "";
		const reason = decision.overflowReason ? ` (${decision.overflowReason})` : "";
		this.#onNotice?.(
			"warning",
			`Antigravity routed${from} to overflow profile "${decision.profile.id}"${reason}.`,
			{
				profileId: decision.profile.id,
				overflowFrom: decision.overflowFrom,
				overflowReason: decision.overflowReason,
				billingClass: decision.profile.billingClass,
			},
		);
	}
}
