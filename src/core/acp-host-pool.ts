/**
 * `#1884`-safe per-profile `agy acp` host pool with concurrent session
 * multiplexing, per-profile `maxInFlight` admission semaphore honoring
 * `AbortSignal`, session-keyed callback routing, and post-resume config
 * re-application.
 *
 * Key invariant (`antigravity-cli#1884` / `#1872`):
 * Never spawn two concurrent `agy acp` processes against the same profile
 * `app-data-dir` / `conversations/`. Maintain ONE long-lived host per
 * `profileId` (adding `--process-per-session` when enabled or when HTTP MCP
 * servers are attached) and coalesce cold starts across concurrent subagents.
 */

import {
	AcpClient,
	type AcpClientOptions,
	type AcpSessionHandlers,
} from "./acp-client.ts";
import { redactSecrets } from "./compliance.ts";
import { ProcessRegistry, defaultProcessRegistry } from "./process-cleanup.ts";
import type {
	AccountProfile,
	AcpClientInfo,
	AcpConfigOption,
	AcpElicitationRequest,
	AcpElicitationResponse,
	AcpPermissionRequest,
	AcpPermissionResponse,
	AcpSessionInfo,
	AcpSessionUpdate,
	AgySessionMode,
	BridgeLogger,
	Effort,
} from "./types.ts";

const DEFAULT_MAX_IN_FLIGHT = 4;
const DEFAULT_IDLE_EVICT_MS = 5 * 60 * 1000;

export interface AcpHostLease {
	client: AcpClient;
	profileId: string;
	/**
	 * Bind or update session-scoped callbacks for `agySessionId` on this lease.
	 * Automatically cleaned up when `release()` is called (or via the returned
	 * unsubscribe function).
	 */
	bindSession(agySessionId: string, handlers?: AcpSessionHandlers): () => void;
	/** Release the semaphore slot and unregister this lease's session bindings. */
	release(): void;
}

export interface AcpHostPoolOptions {
	binaryPath: string;
	processPerSession?: boolean;
	maxSessionsPerProcess?: number;
	idleEvictMs?: number;
	clientInfo?: AcpClientInfo;
	logger?: BridgeLogger;
	processRegistry?: ProcessRegistry;
	buildProfileEnv: (profile: AccountProfile) => {
		args: string[];
		env: Record<string, string | undefined>;
		cwd?: string;
	};
	clientFactory?: (options: AcpClientOptions) => AcpClient;
}

export interface AcpHostAcquireParams {
	profile: AccountProfile;
	cwd: string;
	ompSessionId?: string;
	agySessionId?: string;
	useHttpMcp?: boolean;
	signal?: AbortSignal;
	handlers?: AcpSessionHandlers;
	onSessionUpdate?: (update: AcpSessionUpdate) => void;
	onPermissionRequest?: (
		req: AcpPermissionRequest,
		options?: { signal?: AbortSignal },
	) => Promise<AcpPermissionResponse>;
	onElicitationRequest?: (
		req: AcpElicitationRequest,
		options?: { signal?: AbortSignal },
	) => Promise<AcpElicitationResponse>;
}

export interface DesiredSessionConfig {
	model?: string;
	modelSlug?: string;
	thoughtLevel?: string;
	thought_level?: string;
	effort?: Effort;
	mode?: AgySessionMode | string;
	/**
	 * Default `true`: always re-apply desired config even if `session.configOptions`
	 * reports matching `currentValue` (required after `session/resume` / `session/load`).
	 */
	alwaysReapply?: boolean;
}

export interface AppliedSessionConfigResult {
	modelApplied?: string;
	thoughtLevelApplied?: string;
	modeApplied?: string;
	configOptions: AcpConfigOption[];
}

export interface AcpHostProfileStats {
	profileId: string;
	alive: boolean;
	pid?: number;
	inFlight: number;
	queued: number;
	maxInFlight: number;
	activeSessions: number;
	sessions: number;
	processPerSession: boolean;
	startedAtMs?: number;
	lastUsedAtMs?: number;
}

export interface AcpHostPoolStats {
	totalHosts: number;
	aliveHosts: number;
	activeHosts: number;
	totalInFlight: number;
	totalQueued: number;
	queuedRequests: number;
	profiles: AcpHostProfileStats[];
}

interface SemaphoreWaiter {
	resolve: () => void;
	reject: (err: Error) => void;
	signal?: AbortSignal;
	onAbort?: () => void;
}

interface ProfileHostEntry {
	profileId: string;
	client?: AcpClient;
	pendingClient?: AcpClient;
	starting?: Promise<AcpClient>;
	processPerSession: boolean;
	inFlight: number;
	maxInFlight: number;
	waitQueue: SemaphoreWaiter[];
	sessionHandlers: Map<string, AcpSessionHandlers>;
	ompToAgySession: Map<string, string>;
	idleTimer?: Timer;
	startedAtMs?: number;
	lastUsedAtMs?: number;
	evicted: boolean;
	generation: number;
}

function createAbortError(message: string): Error {
	const err = new Error(message);
	err.name = "AbortError";
	return err;
}

function buildSpawnArgs(profileArgs: readonly string[], enableProcessPerSession: boolean): string[] {
	const args = [...profileArgs];
	// Prepend "acp" for normal agy CLI invocations (empty args or flag-only args),
	// while preserving explicit "acp" or script-path args used by test harnesses.
	if (args.length === 0 || (args[0] !== undefined && args[0].startsWith("-"))) {
		args.unshift("acp");
	}
	if (enableProcessPerSession && !args.includes("--process-per-session")) {
		args.push("--process-per-session");
	}
	return args;
}

function mergeHandlers(params: AcpHostAcquireParams): AcpSessionHandlers | undefined {
	const onSessionUpdate = params.handlers?.onSessionUpdate ?? params.onSessionUpdate;
	const onPermissionRequest = params.handlers?.onPermissionRequest ?? params.onPermissionRequest;
	const onElicitationRequest = params.handlers?.onElicitationRequest ?? params.onElicitationRequest;
	if (!onSessionUpdate && !onPermissionRequest && !onElicitationRequest) {
		return undefined;
	}
	return {
		...(onSessionUpdate ? { onSessionUpdate } : {}),
		...(onPermissionRequest ? { onPermissionRequest } : {}),
		...(onElicitationRequest ? { onElicitationRequest } : {}),
	};
}

function effortCandidates(raw: string): string[] {
	const lower = raw.trim().toLowerCase();
	switch (lower) {
		case "minimal":
			return ["minimal", "min", "low"];
		case "low":
			return ["low"];
		case "medium":
		case "med":
			return ["medium", "med"];
		case "high":
			return ["high"];
		case "xhigh":
		case "extra":
		case "extra_high":
		case "extra-high":
		case "extra high":
			return ["xhigh", "extra", "extra_high", "extra-high", "extra high", "high"];
		case "max":
		case "maximum":
			return ["max", "maximum", "extra", "xhigh", "high"];
		default:
			return [lower];
	}
}

function resolveOptionValue(
	option: AcpConfigOption,
	candidates: readonly string[],
): string | undefined {
	const values = option.options;
	if (!values || values.length === 0) {
		return candidates[0];
	}
	for (const candidate of candidates) {
		const exact = values.find(opt => opt.value === candidate);
		if (exact) return exact.value;
		const lower = candidate.toLowerCase();
		const ciValue = values.find(opt => opt.value.toLowerCase() === lower);
		if (ciValue) return ciValue.value;
		const ciName = values.find(opt => opt.name?.toLowerCase() === lower);
		if (ciName) return ciName.value;
	}
	return undefined;
}

function findConfigOption(
	options: readonly AcpConfigOption[],
	ids: readonly string[],
	category?: string,
): AcpConfigOption | undefined {
	for (const id of ids) {
		const match = options.find(opt => opt.id === id);
		if (match) return match;
	}
	if (category) {
		const byCategory = options.find(opt => opt.category === category);
		if (byCategory) return byCategory;
	}
	return undefined;
}

/**
 * Manages long-lived per-profile `agy acp` hosts and bounded per-profile
 * concurrency across foreground turns and parallel OMP subagents.
 */
export class AcpHostPool {
	#options: AcpHostPoolOptions;
	#processRegistry: ProcessRegistry;
	#logger?: BridgeLogger;
	#idleEvictMs: number;
	#hosts = new Map<string, ProfileHostEntry>();
	#evicting = new Map<string, Promise<void>>();
	#shuttingDown = false;
	#shutdownGeneration = 0;
	#activeShutdowns = 0;

	constructor(options: AcpHostPoolOptions) {
		this.#options = options;
		this.#processRegistry = options.processRegistry ?? defaultProcessRegistry;
		this.#logger = options.logger;
		this.#idleEvictMs = options.idleEvictMs ?? DEFAULT_IDLE_EVICT_MS;
	}

	/**
	 * Acquire a concurrency slot and live `AcpClient` for `params.profile`.
	 *
	 * - Enforces per-profile `maxInFlight` semaphore (default 4).
	 * - Honors `params.signal` while queued or starting so cancelled subagents
	 *   release slots immediately.
	 * - Guarantees at most ONE live `agy acp` process per `profile.id` (`#1884`).
	 */
	async acquire(params: AcpHostAcquireParams): Promise<AcpHostLease> {
		if (this.#shuttingDown) {
			throw new Error("AcpHostPool is shutting down.");
		}
		if (params.signal?.aborted) {
			throw createAbortError("ACP host acquire aborted before admission.");
		}

		const entry = this.#getOrCreateEntry(params.profile);
		const limit = Math.max(
			1,
			params.profile.maxInFlight ?? this.#options.maxSessionsPerProcess ?? DEFAULT_MAX_IN_FLIGHT,
		);
		entry.maxInFlight = limit;

		await this.#acquireSemaphoreSlot(entry, limit, params.signal);

		const needsProcessPerSession = Boolean(this.#options.processPerSession || params.useHttpMcp);
		let client: AcpClient;
		try {
			client = await this.#ensureAliveClient(entry, params.profile, params.cwd, needsProcessPerSession);
			if (this.#shuttingDown || entry.evicted) {
				throw new Error(
					this.#shuttingDown
						? "AcpHostPool shut down during host startup."
						: `ACP host for profile "${params.profile.id}" was evicted during startup.`,
				);
			}
			if (params.signal?.aborted) {
				throw createAbortError("ACP host acquire aborted during host startup.");
			}
		} catch (err) {
			this.#releaseSemaphoreSlot(entry);
			throw err;
		}

		entry.lastUsedAtMs = Date.now();

		const leaseHandlers = mergeHandlers(params);
		const boundSessionIds = new Map<string, AcpSessionHandlers>();
		let released = false;

		const bindSession = (agySessionId: string, overrideHandlers?: AcpSessionHandlers): (() => void) => {
			const effective = overrideHandlers ?? leaseHandlers;
			if (!effective) {
				return () => {};
			}
			entry.sessionHandlers.set(agySessionId, effective);
			boundSessionIds.set(agySessionId, effective);
			if (params.ompSessionId) {
				entry.ompToAgySession.set(params.ompSessionId, agySessionId);
			}
			return () => {
				if (entry.sessionHandlers.get(agySessionId) === effective) {
					entry.sessionHandlers.delete(agySessionId);
				}
				if (boundSessionIds.get(agySessionId) === effective) {
					boundSessionIds.delete(agySessionId);
				}
				if (params.ompSessionId && entry.ompToAgySession.get(params.ompSessionId) === agySessionId) {
					entry.ompToAgySession.delete(params.ompSessionId);
				}
			};
		};

		if (params.agySessionId && leaseHandlers) {
			bindSession(params.agySessionId, leaseHandlers);
		}

		const release = (): void => {
			if (released) return;
			released = true;

			for (const [agySessionId, registered] of boundSessionIds.entries()) {
				if (entry.sessionHandlers.get(agySessionId) === registered) {
					entry.sessionHandlers.delete(agySessionId);
				}
				if (params.ompSessionId && entry.ompToAgySession.get(params.ompSessionId) === agySessionId) {
					entry.ompToAgySession.delete(params.ompSessionId);
				}
			}
			boundSessionIds.clear();

			entry.lastUsedAtMs = Date.now();
			this.#releaseSemaphoreSlot(entry);
		};

		return {
			client,
			profileId: params.profile.id,
			bindSession,
			release,
		};
	}

	/**
	 * Register or replace session-scoped callbacks directly on the pool for a
	 * given `(profileId, agySessionId)` pair (optionally indexed by `ompSessionId`).
	 */
	registerSessionHandlers(
		profileId: string,
		agySessionId: string,
		handlers: AcpSessionHandlers,
		ompSessionId?: string,
	): () => void {
		const entry = this.#hosts.get(profileId);
		if (!entry) return () => {};
		entry.sessionHandlers.set(agySessionId, handlers);
		if (ompSessionId) {
			entry.ompToAgySession.set(ompSessionId, agySessionId);
		}
		return () => {
			if (entry.sessionHandlers.get(agySessionId) === handlers) {
				entry.sessionHandlers.delete(agySessionId);
			}
			if (ompSessionId && entry.ompToAgySession.get(ompSessionId) === agySessionId) {
				entry.ompToAgySession.delete(ompSessionId);
			}
		};
	}

	/**
	 * Inspect `session.configOptions` and `session.modes` and apply desired
	 * `model`, `thought_level`, and `mode`.
	 *
	 * By default (`alwaysReapply !== false`), ALWAYS re-applies desired values
	 * even if `session` reports matching `currentValue`, because `agy 1.5.22`
	 * does not reliably preserve model/effort/mode across `session/resume` or
	 * `session/load`.
	 */
	async applySessionConfig(
		client: AcpClient,
		session: AcpSessionInfo,
		desired: DesiredSessionConfig,
	): Promise<AppliedSessionConfigResult> {
		const alwaysReapply = desired.alwaysReapply !== false;
		const hadExplicitConfigOptions = session.configOptions !== undefined;
		let currentConfigOptions: AcpConfigOption[] = session.configOptions ? [...session.configOptions] : [];

		let modelApplied: string | undefined;
		let thoughtLevelApplied: string | undefined;
		let modeApplied: string | undefined;

		const desiredModel = desired.modelSlug ?? desired.model;
		const desiredThought = desired.thoughtLevel ?? desired.thought_level ?? desired.effort;

		// 1. Model selection (applied first because switching models may update thought_level options).
		if (desiredModel) {
			const modelOpt = findConfigOption(currentConfigOptions, ["model"], "model");
			const modelCandidates = desiredThought
				? [desiredModel, `${desiredModel}-${desiredThought}`]
				: [desiredModel];
			const targetModelValue = modelOpt
				? resolveOptionValue(modelOpt, modelCandidates) ?? desiredModel
				: !hadExplicitConfigOptions || currentConfigOptions.length === 0
					? desiredModel
					: undefined;

			if (targetModelValue) {
				const shouldApplyModel = alwaysReapply || modelOpt?.currentValue !== targetModelValue;
				if (shouldApplyModel) {
					const updated = await client.sessionSetConfigOption({
						sessionId: session.sessionId,
						configId: modelOpt?.id ?? "model",
						value: targetModelValue,
					});
					if (updated.length > 0) {
						currentConfigOptions = updated;
					}
					modelApplied = targetModelValue;
				}
			}
		}

		// 2. Thought / effort level selection.
		if (desiredThought) {
			const thoughtOpt = findConfigOption(
				currentConfigOptions,
				["thought_level", "reasoning_effort", "effort"],
				"thought_level",
			);
			const candidates = effortCandidates(desiredThought);
			if (thoughtOpt) {
				const targetThoughtValue = resolveOptionValue(thoughtOpt, candidates);
				if (targetThoughtValue) {
					const shouldApplyThought = alwaysReapply || thoughtOpt.currentValue !== targetThoughtValue;
					if (shouldApplyThought) {
						const updated = await client.sessionSetConfigOption({
							sessionId: session.sessionId,
							configId: thoughtOpt.id,
							value: targetThoughtValue,
						});
						if (updated.length > 0) {
							currentConfigOptions = updated;
						}
						thoughtLevelApplied = targetThoughtValue;
					}
				}
			} else if (!hadExplicitConfigOptions || currentConfigOptions.length === 0) {
				// Minimal resume/load response omitted configOptions: attempt standard `thought_level`.
				const updated = await client.sessionSetConfigOption({
					sessionId: session.sessionId,
					configId: "thought_level",
					value: desiredThought,
				});
				if (updated.length > 0) {
					currentConfigOptions = updated;
				}
				thoughtLevelApplied = desiredThought;
			}
		}

		// 3. Session mode (`default` / `auto_edit` / `yolo` / `plan`).
		if (desired.mode) {
			const availableModes = session.modes?.availableModes;
			if (availableModes && availableModes.length > 0) {
				const matched =
					availableModes.find(m => m.id === desired.mode) ??
					availableModes.find(m => m.id.toLowerCase() === desired.mode?.toLowerCase());
				if (matched) {
					const shouldApplyMode = alwaysReapply || session.modes?.currentModeId !== matched.id;
					if (shouldApplyMode) {
						await client.sessionSetMode({
							sessionId: session.sessionId,
							modeId: matched.id,
						});
						modeApplied = matched.id;
					}
				} else {
					this.#logger?.debug("Requested ACP session mode is not in availableModes; skipping", {
						sessionId: session.sessionId,
						requestedMode: desired.mode,
					});
				}
			} else {
				const modeOpt = findConfigOption(currentConfigOptions, ["mode"], "mode");
				if (modeOpt) {
					const resolvedMode = resolveOptionValue(modeOpt, [desired.mode]) ?? desired.mode;
					if (alwaysReapply || modeOpt.currentValue !== resolvedMode) {
						const updated = await client.sessionSetConfigOption({
							sessionId: session.sessionId,
							configId: modeOpt.id,
							value: resolvedMode,
						});
						if (updated.length > 0) {
							currentConfigOptions = updated;
						}
						modeApplied = resolvedMode;
					}
				} else {
					const shouldApplyMode = alwaysReapply || session.modes?.currentModeId !== desired.mode;
					if (shouldApplyMode) {
						await client.sessionSetMode({
							sessionId: session.sessionId,
							modeId: desired.mode,
						});
						modeApplied = desired.mode;
					}
				}
			}
		}

		return {
			...(modelApplied !== undefined ? { modelApplied } : {}),
			...(thoughtLevelApplied !== undefined ? { thoughtLevelApplied } : {}),
			...(modeApplied !== undefined ? { modeApplied } : {}),
			configOptions: currentConfigOptions,
		};
	}

	/** Return a live diagnostic snapshot of pooled hosts and admission queues. */
	stats(): AcpHostPoolStats {
		const profiles: AcpHostProfileStats[] = [];
		let aliveHosts = 0;
		let totalInFlight = 0;
		let totalQueued = 0;

		for (const entry of this.#hosts.values()) {
			const alive = Boolean(entry.client?.alive);
			if (alive) aliveHosts += 1;
			totalInFlight += entry.inFlight;
			totalQueued += entry.waitQueue.length;
			profiles.push({
				profileId: entry.profileId,
				alive,
				...(entry.client?.pid !== undefined ? { pid: entry.client.pid } : {}),
				inFlight: entry.inFlight,
				queued: entry.waitQueue.length,
				maxInFlight: entry.maxInFlight,
				activeSessions: entry.sessionHandlers.size,
				sessions: entry.sessionHandlers.size,
				processPerSession: entry.processPerSession,
				...(entry.startedAtMs !== undefined ? { startedAtMs: entry.startedAtMs } : {}),
				...(entry.lastUsedAtMs !== undefined ? { lastUsedAtMs: entry.lastUsedAtMs } : {}),
			});
		}

		return {
			totalHosts: this.#hosts.size,
			aliveHosts,
			activeHosts: aliveHosts,
			totalInFlight,
			totalQueued,
			queuedRequests: totalQueued,
			profiles,
		};
	}

	/**
	 * Close and remove any pooled host for `profileId`, including any in-flight
	 * cold start or upgrade, rejecting queued waiters cleanly.
	 */
	public async evictProfile(profileId: string, forceKillMs = 1_200): Promise<void> {
		const previousEvict = this.#evicting.get(profileId);
		const entry = this.#hosts.get(profileId);
		if (!entry) {
			if (previousEvict) {
				await previousEvict;
			}
			return;
		}

		this.#hosts.delete(profileId);
		const closeTasks = this.#teardownEntry(
			entry,
			forceKillMs,
			`ACP host for profile "${profileId}" was evicted.`,
		);
		if (previousEvict) {
			closeTasks.push(previousEvict);
		}

		const evictPromise = Promise.allSettled(closeTasks).then(() => {});
		this.#evicting.set(profileId, evictPromise);
		try {
			await evictPromise;
		} finally {
			if (this.#evicting.get(profileId) === evictPromise) {
				this.#evicting.delete(profileId);
			}
		}
	}

	/** Gracefully terminate all pooled `agy acp` hosts and reject queued waiters. */
	async shutdownAll(forceKillMs = 1_200): Promise<void> {
		this.#shutdownGeneration += 1;
		this.#activeShutdowns += 1;
		this.#shuttingDown = true;

		const entries = [...this.#hosts.values()];
		this.#hosts.clear();

		const closeTasks: Promise<void>[] = [];
		for (const entry of entries) {
			closeTasks.push(
				...this.#teardownEntry(
					entry,
					forceKillMs,
					"AcpHostPool shut down while request was queued.",
				),
			);
		}
		for (const evictTask of this.#evicting.values()) {
			closeTasks.push(evictTask);
		}

		try {
			await Promise.allSettled(closeTasks);
		} finally {
			this.#activeShutdowns = Math.max(0, this.#activeShutdowns - 1);
			this.#shuttingDown = this.#activeShutdowns > 0;
		}
	}

	#teardownEntry(entry: ProfileHostEntry, forceKillMs: number, waiterMessage: string): Promise<void>[] {
		entry.evicted = true;
		entry.generation += 1;
		this.#clearIdleTimer(entry);

		const waiters = entry.waitQueue.splice(0);
		for (const waiter of waiters) {
			if (waiter.signal && waiter.onAbort) {
				waiter.signal.removeEventListener("abort", waiter.onAbort);
			}
			waiter.reject(new Error(waiterMessage));
		}
		entry.sessionHandlers.clear();
		entry.ompToAgySession.clear();
		entry.inFlight = 0;

		const closeTasks: Promise<void>[] = [];

		const client = entry.client;
		entry.client = undefined;
		if (client) {
			closeTasks.push(client.close(forceKillMs));
		}

		const pendingClient = entry.pendingClient;
		entry.pendingClient = undefined;
		if (pendingClient && pendingClient !== client) {
			closeTasks.push(pendingClient.close(forceKillMs));
		}

		const starting = entry.starting;
		if (starting) {
			closeTasks.push(
				starting.then(
					startedClient => startedClient.close(forceKillMs),
					async () => {
						const latePending = entry.pendingClient;
						entry.pendingClient = undefined;
						if (latePending && latePending !== client && latePending !== pendingClient) {
							await latePending.close(forceKillMs);
						}
					},
				),
			);
		}

		return closeTasks;
	}

	#isEntryInvalidated(entry: ProfileHostEntry, poolGen: number, entryGen: number): boolean {
		return (
			this.#shuttingDown ||
			poolGen !== this.#shutdownGeneration ||
			entry.evicted ||
			entry.generation !== entryGen
		);
	}

	#getOrCreateEntry(profile: AccountProfile): ProfileHostEntry {
		let entry = this.#hosts.get(profile.id);
		if (!entry) {
			entry = {
				profileId: profile.id,
				processPerSession: Boolean(this.#options.processPerSession),
				inFlight: 0,
				maxInFlight: Math.max(
					1,
					profile.maxInFlight ?? this.#options.maxSessionsPerProcess ?? DEFAULT_MAX_IN_FLIGHT,
				),
				waitQueue: [],
				sessionHandlers: new Map<string, AcpSessionHandlers>(),
				ompToAgySession: new Map<string, string>(),
				evicted: false,
				generation: 0,
			};
			this.#hosts.set(profile.id, entry);
		}
		return entry;
	}

	async #acquireSemaphoreSlot(
		entry: ProfileHostEntry,
		limit: number,
		signal?: AbortSignal,
	): Promise<void> {
		if (signal?.aborted) {
			throw createAbortError("ACP host acquire aborted.");
		}
		this.#clearIdleTimer(entry);

		if (entry.inFlight < limit) {
			entry.inFlight += 1;
			return;
		}

		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const waiter: SemaphoreWaiter = { resolve, reject, signal };

		if (signal) {
			const onAbort = (): void => {
				const idx = entry.waitQueue.indexOf(waiter);
				if (idx !== -1) {
					entry.waitQueue.splice(idx, 1);
				}
				reject(createAbortError("ACP host acquire aborted while waiting for profile concurrency slot."));
			};
			waiter.onAbort = onAbort;
			signal.addEventListener("abort", onAbort, { once: true });
		}

		entry.waitQueue.push(waiter);
		return promise;
	}

	#releaseSemaphoreSlot(entry: ProfileHostEntry): void {
		if (entry.evicted) {
			entry.inFlight = 0;
			return;
		}
		if (entry.inFlight > 0) {
			entry.inFlight -= 1;
		}

		while (entry.waitQueue.length > 0 && entry.inFlight < entry.maxInFlight) {
			const next = entry.waitQueue.shift();
			if (!next) break;
			if (next.signal && next.onAbort) {
				next.signal.removeEventListener("abort", next.onAbort);
			}
			if (next.signal?.aborted) {
				continue;
			}
			entry.inFlight += 1;
			next.resolve();
			return;
		}

		if (entry.inFlight === 0 && entry.waitQueue.length === 0) {
			this.#scheduleIdleEviction(entry);
		}
	}

	async #ensureAliveClient(
		entry: ProfileHostEntry,
		profile: AccountProfile,
		cwd: string,
		needsProcessPerSession: boolean,
	): Promise<AcpClient> {
		if (this.#shuttingDown || entry.evicted) {
			throw new Error(
				this.#shuttingDown
					? "AcpHostPool is shutting down."
					: `ACP host for profile "${entry.profileId}" was evicted.`,
			);
		}

		if (entry.starting) {
			return entry.starting;
		}

		// If a live host already exists without `--process-per-session`, upgrade it
		// cleanly only when no other turn is in flight, and wrap close + spawn
		// atomically inside `entry.starting` so concurrent `acquire()` calls NEVER
		// spawn a second host against the same profile dir (`#1884`).
		const shouldUpgrade = Boolean(
			entry.client?.alive &&
				needsProcessPerSession &&
				!entry.processPerSession &&
				entry.inFlight === 1,
		);

		if (entry.client?.alive && !shouldUpgrade) {
			return entry.client;
		}

		const previous = shouldUpgrade ? entry.client : undefined;
		if (shouldUpgrade) {
			entry.client = undefined;
		}

		const poolGen = this.#shutdownGeneration;
		const entryGen = entry.generation;

		const startPromise = (async (): Promise<AcpClient> => {
			const priorEvict = this.#evicting.get(profile.id);
			if (priorEvict) {
				await priorEvict;
			}
			if (previous) {
				await previous.close(1_200);
			}
			if (this.#isEntryInvalidated(entry, poolGen, entryGen)) {
				throw new Error(
					this.#shuttingDown || poolGen !== this.#shutdownGeneration
						? "AcpHostPool shut down during host startup."
						: `ACP host for profile "${entry.profileId}" was evicted during startup.`,
				);
			}
			return this.#spawnProfileHost(entry, profile, cwd, needsProcessPerSession, poolGen, entryGen);
		})();

		entry.starting = startPromise;

		try {
			const client = await startPromise;
			return client;
		} finally {
			if (entry.starting === startPromise) {
				entry.starting = undefined;
			}
		}
	}

	async #spawnProfileHost(
		entry: ProfileHostEntry,
		profile: AccountProfile,
		cwd: string,
		needsProcessPerSession: boolean,
		poolGen: number,
		entryGen: number,
	): Promise<AcpClient> {
		const built = this.#options.buildProfileEnv(profile);
		const spawnArgs = buildSpawnArgs(built.args, needsProcessPerSession);
		const spawnCwd = built.cwd ?? cwd;

		const clientOptions: AcpClientOptions = {
			binaryPath: this.#options.binaryPath,
			args: spawnArgs,
			cwd: spawnCwd,
			env: built.env,
			clientInfo: this.#options.clientInfo,
			logger: this.#logger,
			processRegistry: this.#processRegistry,
			onSessionUpdate: update => {
				const handlers = update.sessionId ? entry.sessionHandlers.get(update.sessionId) : undefined;
				handlers?.onSessionUpdate?.(update);
			},
			onPermissionRequest: async req => {
				const handlers = req.sessionId ? entry.sessionHandlers.get(req.sessionId) : undefined;
				if (handlers?.onPermissionRequest) {
					return handlers.onPermissionRequest(req);
				}
				return { outcome: { outcome: "cancelled" } };
			},
			onElicitationRequest: async req => {
				let handlers = req.sessionId ? entry.sessionHandlers.get(req.sessionId) : undefined;
				if (!req.sessionId && entry.sessionHandlers.size === 1) {
					handlers = entry.sessionHandlers.values().next().value;
				}
				if (handlers?.onElicitationRequest) {
					return handlers.onElicitationRequest(req);
				}
				return { action: "decline" };
			},
			onExit: code => {
				if (entry.client === client) {
					entry.client = undefined;
					this.#clearIdleTimer(entry);
					this.#logger?.debug("Pooled ACP host exited", {
						profileId: entry.profileId,
						code,
					});
				}
			},
		};

		const client = this.#options.clientFactory
			? this.#options.clientFactory(clientOptions)
			: new AcpClient(clientOptions);

		entry.pendingClient = client;

		try {
			if (this.#isEntryInvalidated(entry, poolGen, entryGen)) {
				throw new Error(
					this.#shuttingDown || poolGen !== this.#shutdownGeneration
						? "AcpHostPool shut down during host startup."
						: `ACP host for profile "${entry.profileId}" was evicted during startup.`,
				);
			}

			await client.start();

			if (this.#isEntryInvalidated(entry, poolGen, entryGen)) {
				throw new Error(
					this.#shuttingDown || poolGen !== this.#shutdownGeneration
						? "AcpHostPool shut down during host startup."
						: `ACP host for profile "${entry.profileId}" was evicted during startup.`,
				);
			}

			// Explicitly switch auth mode for API-key / Vertex profiles so agy does
			// not fall back to cached OAuth credentials.
			if (profile.kind === "gemini-api-key" || profile.kind === "agent-platform") {
				await client.authenticate(profile.authMethod);
			}

			if (this.#isEntryInvalidated(entry, poolGen, entryGen)) {
				throw new Error(
					this.#shuttingDown || poolGen !== this.#shutdownGeneration
						? "AcpHostPool shut down during host startup."
						: `ACP host for profile "${entry.profileId}" was evicted during startup.`,
				);
			}

			entry.pendingClient = undefined;
			entry.client = client;
			entry.processPerSession = needsProcessPerSession;
			entry.startedAtMs = Date.now();
			entry.lastUsedAtMs = entry.startedAtMs;
			return client;
		} catch (err) {
			if (entry.pendingClient === client) {
				entry.pendingClient = undefined;
			}
			if (!this.#isEntryInvalidated(entry, poolGen, entryGen)) {
				this.#logger?.warn("Failed to start pooled ACP host", {
					profileId: profile.id,
					error: err instanceof Error ? redactSecrets(err.message) : String(err),
				});
			}
			await client.close(1_000).catch(() => {});
			throw err;
		}
	}

	#scheduleIdleEviction(entry: ProfileHostEntry): void {
		this.#clearIdleTimer(entry);
		if (entry.evicted || this.#idleEvictMs <= 0 || !entry.client?.alive) return;

		entry.idleTimer = setTimeout(() => {
			entry.idleTimer = undefined;
			if (entry.evicted || entry.inFlight > 0 || entry.waitQueue.length > 0 || entry.starting) return;
			const client = entry.client;
			entry.client = undefined;
			if (client) {
				this.#logger?.debug("Evicting idle ACP host", { profileId: entry.profileId });
				void client.close(1_200);
			}
		}, this.#idleEvictMs);
		entry.idleTimer.unref?.();
	}

	#clearIdleTimer(entry: ProfileHostEntry): void {
		if (!entry.idleTimer) return;
		clearTimeout(entry.idleTimer);
		entry.idleTimer = undefined;
	}
}
