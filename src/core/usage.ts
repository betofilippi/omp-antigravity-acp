/**
 * On-demand and lazy-TTL `agy usage --json` parser, OMP `UsageProvider` adapter,
 * and bucket-scoped `CredentialRankingStrategy` (`counter:gemini` vs `counter:3p`).
 *
 * Strictly Google ToS §6 compliant:
 * - Zero `setInterval` or unattended background polling.
 * - Enforces lazy 5-minute TTL, minimum 60-second spacing per profile, and
 *   in-flight request coalescing.
 * - Handles agy's epoch-0 reset sentinel (`1970-01-01T00:00:00Z`) as `undefined`.
 */

import {
	assertCompliantAgyArgs,
	classifyModelFamily,
	parseAgyResetTimestamp,
	redactSecrets,
} from "./compliance.ts";
import { createBunAgyCommandRunner, type ProfileStore } from "./profiles.ts";
import type {
	AccountProfile,
	AgyCommandRunner,
	BridgeLogger,
	Clock,
	ModelFamily,
	OmpUsageLimit,
	OmpUsageProvider,
	OmpUsageReport,
	QuotaBucket,
	QuotaBucketId,
	QuotaSnapshot,
} from "./types.ts";

// ============================================================================
// Constants
// ============================================================================

export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
export const WEEKLY_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_USAGE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_MIN_POLL_SPACING_MS = 60_000;
export const DEFAULT_CREDITS_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_CREDITS_MIN_SPACING_MS = 30_000;
const DEFAULT_USAGE_TIMEOUT_MS = 15_000;
const RESERVE_BOUNDARY_EPSILON = 1e-9;

const KNOWN_BUCKET_IDS: ReadonlySet<string> = new Set<QuotaBucketId>([
	"gemini-weekly",
	"gemini-5h",
	"3p-weekly",
	"3p-5h",
]);

const ORDERED_BUCKET_IDS: readonly QuotaBucketId[] = [
	"gemini-5h",
	"gemini-weekly",
	"3p-5h",
	"3p-weekly",
];

const SYSTEM_CLOCK: Clock = {
	now: () => Date.now(),
};

// ============================================================================
// agy usage --json Parser & OMP UsageReport Converter
// ============================================================================

interface RawAgyBucket {
	id?: unknown;
	name?: unknown;
	description?: unknown;
	window?: unknown;
	remaining_fraction?: unknown;
	reset_time?: unknown;
}

interface RawAgyGroup {
	name?: unknown;
	description?: unknown;
	buckets?: unknown;
}

/**
 * Parse stdout from `agy usage --json` into a normalized `QuotaSnapshot`.
 *
 * Tolerates surrounding non-JSON log noise, validates all numeric bounds, and
 * converts epoch-0 sentinel timestamps (`1970-01-01T00:00:00Z`) to `undefined`
 * via `parseAgyResetTimestamp`.
 */
export function parseAgyUsageJson(
	rawStdout: string,
	profileId: string,
	fetchedAtMs = Date.now(),
): QuotaSnapshot | null {
	const parsed = parseJsonTolerant(rawStdout);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return null;
	}

	const root = parsed as Record<string, unknown>;
	const groups = extractGroupsArray(root);
	if (!groups) {
		return null;
	}

	const buckets: Partial<Record<QuotaBucketId, QuotaBucket>> = {};
	let count = 0;

	for (const groupEntry of groups) {
		if (!groupEntry || typeof groupEntry !== "object" || Array.isArray(groupEntry)) continue;
		const groupObj = groupEntry as RawAgyGroup;
		const groupName = typeof groupObj.name === "string" ? groupObj.name : "";
		if (!Array.isArray(groupObj.buckets)) continue;

		for (const bucketEntry of groupObj.buckets) {
			if (!bucketEntry || typeof bucketEntry !== "object" || Array.isArray(bucketEntry)) continue;
			const rawBucket = bucketEntry as RawAgyBucket;
			const rawId = typeof rawBucket.id === "string" ? rawBucket.id.trim() : "";
			if (!KNOWN_BUCKET_IDS.has(rawId)) continue;

			const id = rawId as QuotaBucketId;
			const rawFraction = rawBucket.remaining_fraction;
			if (typeof rawFraction !== "number" || !Number.isFinite(rawFraction)) continue;

			const remainingFraction = clamp01(rawFraction);
			const family = resolveBucketFamily(id, groupName);
			const window = resolveBucketWindow(id, typeof rawBucket.window === "string" ? rawBucket.window : undefined);
			const resetsAtMs = parseAgyResetTimestamp(
				typeof rawBucket.reset_time === "string" ? rawBucket.reset_time : undefined,
			);

			const bucket: QuotaBucket = {
				id,
				name: typeof rawBucket.name === "string" && rawBucket.name.trim() ? rawBucket.name.trim() : id,
				group: family,
				window,
				remainingFraction,
			};
			if (resetsAtMs !== undefined) {
				bucket.resetsAtMs = resetsAtMs;
			}
			if (typeof rawBucket.description === "string" && rawBucket.description.trim()) {
				bucket.description = rawBucket.description.trim();
			}

			buckets[id] = bucket;
			count += 1;
		}
	}

	if (count === 0) {
		return null;
	}

	return {
		profileId,
		fetchedAtMs,
		buckets,
	};
}

/**
 * Convert a `QuotaSnapshot` into an OMP-compatible `OmpUsageReport`.
 */
export function quotaSnapshotToOmpReport(
	providerId: string,
	snapshot: QuotaSnapshot,
	accountId?: string,
): OmpUsageReport {
	const limits: OmpUsageLimit[] = [];
	const resolvedAccountId = accountId ?? snapshot.profileId;

	for (const bucketId of ORDERED_BUCKET_IDS) {
		const bucket = snapshot.buckets[bucketId];
		if (!bucket) continue;

		const remainingFraction = clamp01(bucket.remainingFraction);
		const usedFraction = clamp01(1 - remainingFraction);
		const durationMs = bucket.window === "5h" ? FIVE_HOURS_MS : WEEKLY_MS;
		const groupLabel = bucket.group === "gemini" ? "Gemini" : "Claude/GPT";
		const windowLabel = bucket.window === "5h" ? "5 Hour" : "Weekly";
		const status: OmpUsageLimit["status"] =
			remainingFraction <= 0 ? "exhausted" : remainingFraction <= 0.15 ? "warning" : "ok";

		const limit: OmpUsageLimit = {
			id: `${providerId}:${bucket.id}`,
			label: `${groupLabel} ${windowLabel}`,
			scope: {
				provider: providerId,
				accountId: resolvedAccountId,
				windowId: bucket.window,
				shared: true,
				sharedGroup: `counter:${bucket.group}`,
			},
			window: {
				id: bucket.window,
				label: windowLabel,
				durationMs,
				...(bucket.resetsAtMs !== undefined ? { resetsAt: bucket.resetsAtMs } : {}),
			},
			amount: {
				unit: "percent",
				usedFraction,
				remainingFraction,
				used: Math.round(usedFraction * 1000) / 10,
				remaining: Math.round(remainingFraction * 1000) / 10,
				limit: 100,
			},
			status,
		};

		if (bucket.description) {
			limit.notes = [bucket.description];
		}

		limits.push(limit);
	}

	return {
		provider: providerId,
		fetchedAt: snapshot.fetchedAtMs,
		limits,
		metadata: {
			profileId: snapshot.profileId,
		},
	};
}

// ============================================================================
// agy -p "/credits" --output-format json Parser
// ============================================================================

export interface CreditsSnapshot {
	profileId: string;
	fetchedAtMs: number;
	remainingCredits: number;
	totalCredits?: number;
	usedCredits?: number;
	resetsAtMs?: number;
}

export interface FetchProfileCreditsOptions {
	force?: boolean;
	signal?: AbortSignal;
}

/**
 * Parse stdout from `agy -p "/credits" --output-format json` into a normalized
 * `CreditsSnapshot` (`{ command: { name: "credits", data: { remaining_credits: N } } }`).
 * Returns `null` on malformed/empty output or missing numeric balance.
 */
export function parseAgyCreditsJson(
	rawStdout: string,
	profileId: string,
	fetchedAtMs = Date.now(),
): CreditsSnapshot | null {
	const parsed = parseJsonTolerant(rawStdout);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return null;
	}

	const root = parsed as Record<string, unknown>;
	const data = extractCreditsDataObject(root);
	if (!data) {
		return null;
	}

	const remaining = extractFiniteNonNegativeNumber(data, [
		"remaining_credits",
		"remainingCredits",
		"available_credits",
		"availableCredits",
		"credits",
		"balance",
	]);
	if (remaining === undefined) {
		return null;
	}

	const snapshot: CreditsSnapshot = {
		profileId,
		fetchedAtMs,
		remainingCredits: remaining,
	};

	const total = extractFiniteNonNegativeNumber(data, ["total_credits", "totalCredits"]);
	if (total !== undefined) snapshot.totalCredits = total;

	const used = extractFiniteNonNegativeNumber(data, ["used_credits", "usedCredits"]);
	if (used !== undefined) snapshot.usedCredits = used;

	const rawReset =
		typeof data.reset_time === "string"
			? data.reset_time
			: typeof data.resetTime === "string"
				? data.resetTime
				: undefined;
	const resetsAtMs = parseAgyResetTimestamp(rawReset);
	if (resetsAtMs !== undefined) snapshot.resetsAtMs = resetsAtMs;

	return snapshot;
}

// ============================================================================
// AgyUsageService (On-Demand + Lazy TTL + Spacing + In-Flight Coalescing)
// ============================================================================

export interface AgyUsageServiceOptions {
	binaryPath: string;
	profileStore: ProfileStore;
	runner?: AgyCommandRunner;
	clock?: Clock;
	logger?: BridgeLogger;
	ttlMs?: number;
	minSpacingMs?: number;
	creditsTtlMs?: number;
	creditsMinSpacingMs?: number;
	timeoutMs?: number;
	onSnapshot?: (snapshot: QuotaSnapshot) => void;
}

export interface FetchProfileQuotaOptions {
	force?: boolean;
	signal?: AbortSignal;
}

interface InFlightProbe<T> {
	promise: Promise<T | null>;
	controller: AbortController;
	activeWaiters: number;
	settled: boolean;
}

export class AgyUsageService {
	readonly #binaryPath: string;
	readonly #profileStore: ProfileStore;
	readonly #runner: AgyCommandRunner;
	readonly #clock: Clock;
	readonly #logger?: BridgeLogger;
	readonly #ttlMs: number;
	readonly #minSpacingMs: number;
	readonly #creditsTtlMs: number;
	readonly #creditsMinSpacingMs: number;
	readonly #timeoutMs: number;
	readonly #onSnapshot?: (snapshot: QuotaSnapshot) => void;

	readonly #cache = new Map<string, QuotaSnapshot>();
	readonly #lastAttemptMs = new Map<string, number>();
	readonly #inFlight = new Map<string, InFlightProbe<QuotaSnapshot>>();

	readonly #creditsCache = new Map<string, CreditsSnapshot>();
	readonly #lastCreditsAttemptMs = new Map<string, number>();
	readonly #creditsInFlight = new Map<string, InFlightProbe<CreditsSnapshot>>();

	constructor(options: AgyUsageServiceOptions) {
		this.#binaryPath = options.binaryPath;
		this.#profileStore = options.profileStore;
		this.#runner = options.runner ?? createBunAgyCommandRunner();
		this.#clock = options.clock ?? SYSTEM_CLOCK;
		this.#logger = options.logger;
		this.#ttlMs = options.ttlMs ?? DEFAULT_USAGE_TTL_MS;
		this.#minSpacingMs = options.minSpacingMs ?? DEFAULT_MIN_POLL_SPACING_MS;
		this.#creditsTtlMs = options.creditsTtlMs ?? DEFAULT_CREDITS_TTL_MS;
		this.#creditsMinSpacingMs = options.creditsMinSpacingMs ?? DEFAULT_CREDITS_MIN_SPACING_MS;
		this.#timeoutMs = options.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS;
		this.#onSnapshot = options.onSnapshot;
	}

	getCached(profileId: string): QuotaSnapshot | undefined {
		const cached = this.#cache.get(profileId);
		return cached ? structuredClone(cached) : undefined;
	}

	getCachedCredits(profileId: string): CreditsSnapshot | undefined {
		const cached = this.#creditsCache.get(profileId);
		return cached ? structuredClone(cached) : undefined;
	}

	/**
	 * Fetch quota for an `agy-acp` profile on demand with lazy TTL (default 5m),
	 * minimum spacing per profile (default 60s), and in-flight coalescing.
	 * Never creates timers or background polling loops.
	 */
	async fetchProfileQuota(
		profile: AccountProfile,
		options?: FetchProfileQuotaOptions,
	): Promise<QuotaSnapshot | null> {
		if (profile.kind !== "agy-acp") {
			return null;
		}

		const nowMs = this.#clock.now();
		const cached = this.#cache.get(profile.id);

		// 1. Fresh cache hit when not forced.
		if (options?.force !== true && cached && nowMs - cached.fetchedAtMs < this.#ttlMs) {
			return structuredClone(cached);
		}

		// 2. Coalesce concurrent requests for the same profile.
		const existingFlight = this.#inFlight.get(profile.id);
		if (existingFlight && !existingFlight.controller.signal.aborted) {
			return await this.#awaitFlightWithOptionalAbort(existingFlight, options?.signal);
		}

		// 3. Enforce respectful minimum spacing per profile (60s default).
		const lastAttempt = this.#lastAttemptMs.get(profile.id);
		if (lastAttempt !== undefined && nowMs - lastAttempt < this.#minSpacingMs) {
			return cached ? structuredClone(cached) : null;
		}

		if (options?.signal?.aborted) {
			return null;
		}

		const controller = new AbortController();
		const deferred = Promise.withResolvers<QuotaSnapshot | null>();
		const flight: InFlightProbe<QuotaSnapshot> = {
			promise: deferred.promise,
			controller,
			activeWaiters: 0,
			settled: false,
		};
		this.#inFlight.set(profile.id, flight);
		this.#lastAttemptMs.set(profile.id, nowMs);

		// Register the initiating waiter before starting the probe so immediate
		// aborts and synchronous test runners observe an accurate waiter count.
		const waiterPromise = this.#awaitFlightWithOptionalAbort(flight, options?.signal);

		void this.#runProbe(profile, controller.signal)
			.then(snapshot => {
				flight.settled = true;
				deferred.resolve(snapshot);
			})
			.catch(err => {
				flight.settled = true;
				const msg = err instanceof Error ? err.message : String(err);
				this.#logger?.warn("agy usage probe threw unexpectedly", {
					profileId: profile.id,
					error: redactSecrets(msg),
				});
				deferred.resolve(null);
			})
			.finally(() => {
				flight.settled = true;
				if (this.#inFlight.get(profile.id) === flight) {
					this.#inFlight.delete(profile.id);
				}
			});

		return await waiterPromise;
	}

	/**
	 * On-demand `/credits` JSON query (`agy -p "/credits" --output-format json`)
	 * with strict lazy TTL (default 5m), minimum spacing per profile (default 30s),
	 * in-flight coalescing, and clean `null` fallback.
	 * ZERO timers or automatic background polling (`#1884` safe).
	 */
	async fetchProfileCredits(
		profile: AccountProfile,
		options?: FetchProfileCreditsOptions,
	): Promise<CreditsSnapshot | null> {
		if (profile.kind !== "agy-acp") {
			return null;
		}

		const nowMs = this.#clock.now();
		const cached = this.#creditsCache.get(profile.id);

		// 1. Fresh cache hit when not forced.
		if (options?.force !== true && cached && nowMs - cached.fetchedAtMs < this.#creditsTtlMs) {
			return structuredClone(cached);
		}

		// 2. Coalesce concurrent requests for the same profile.
		const existingFlight = this.#creditsInFlight.get(profile.id);
		if (existingFlight && !existingFlight.controller.signal.aborted) {
			return await this.#awaitFlightWithOptionalAbort(existingFlight, options?.signal);
		}

		// 3. Enforce respectful minimum spacing per profile (30s default).
		const lastAttempt = this.#lastCreditsAttemptMs.get(profile.id);
		if (lastAttempt !== undefined && nowMs - lastAttempt < this.#creditsMinSpacingMs) {
			return cached ? structuredClone(cached) : null;
		}

		if (options?.signal?.aborted) {
			return null;
		}

		const controller = new AbortController();
		const deferred = Promise.withResolvers<CreditsSnapshot | null>();
		const flight: InFlightProbe<CreditsSnapshot> = {
			promise: deferred.promise,
			controller,
			activeWaiters: 0,
			settled: false,
		};
		this.#creditsInFlight.set(profile.id, flight);
		this.#lastCreditsAttemptMs.set(profile.id, nowMs);

		const waiterPromise = this.#awaitFlightWithOptionalAbort(flight, options?.signal);

		void this.#runCreditsProbe(profile, controller.signal)
			.then(snapshot => {
				flight.settled = true;
				deferred.resolve(snapshot);
			})
			.catch(err => {
				flight.settled = true;
				const msg = err instanceof Error ? err.message : String(err);
				this.#logger?.warn("agy /credits probe threw unexpectedly", {
					profileId: profile.id,
					error: redactSecrets(msg),
				});
				deferred.resolve(null);
			})
			.finally(() => {
				flight.settled = true;
				if (this.#creditsInFlight.get(profile.id) === flight) {
					this.#creditsInFlight.delete(profile.id);
				}
			});

		return await waiterPromise;
	}

	/**
	 * Build an OMP `UsageProvider` compatible with OMP's `/usage` command and
	 * native usage registry.
	 */
	createOmpUsageProvider(
		providerId: string,
		resolveProfile: (accountId?: string) => AccountProfile | undefined,
	): OmpUsageProvider {
		return {
			id: providerId,
			cacheVersion: 1,
			validatesCredentials: true,
			retainLastGoodOnFailure: true,
			failureBackoffMs: this.#minSpacingMs,
			usesRequestKey: false,
			fetchUsage: async (params, ctx) => {
				const rawParams = params as {
					provider: string;
					credential?: { accountId?: string };
					accountId?: string;
					signal?: AbortSignal;
				};
				const accountId = rawParams.credential?.accountId ?? rawParams.accountId;
				const profile = resolveProfile(accountId);
				if (!profile) return null;

				const snapshot = await this.fetchProfileQuota(profile, {
					signal: rawParams.signal,
				});
				if (!snapshot) {
					return ctx?.previousReport ?? null;
				}
				return quotaSnapshotToOmpReport(rawParams.provider || providerId, snapshot, profile.id);
			},
		};
	}

	async #awaitFlightWithOptionalAbort<T>(
		flight: InFlightProbe<T>,
		signal?: AbortSignal,
	): Promise<T | null> {
		if (signal?.aborted) {
			return null;
		}

		flight.activeWaiters += 1;
		let detached = false;
		const detachWaiter = (triggerAbortIfEmpty: boolean): void => {
			if (detached) return;
			detached = true;
			flight.activeWaiters = Math.max(0, flight.activeWaiters - 1);
			if (
				triggerAbortIfEmpty &&
				!flight.settled &&
				flight.activeWaiters === 0 &&
				!flight.controller.signal.aborted
			) {
				flight.controller.abort();
			}
		};

		if (!signal) {
			try {
				const snap = await flight.promise;
				return snap ? structuredClone(snap) : null;
			} finally {
				detachWaiter(false);
			}
		}

		const abortDeferred = Promise.withResolvers<null>();
		const onAbort = (): void => {
			detachWaiter(true);
			abortDeferred.resolve(null);
		};
		signal.addEventListener("abort", onAbort, { once: true });

		try {
			const snap = await Promise.race([flight.promise, abortDeferred.promise]);
			return snap ? structuredClone(snap) : null;
		} finally {
			signal.removeEventListener("abort", onAbort);
			detachWaiter(false);
		}
	}

	async #runProbe(profile: AccountProfile, signal: AbortSignal): Promise<QuotaSnapshot | null> {
		if (signal.aborted) {
			return null;
		}
		const probeEnv = this.#profileStore.buildUsageProbeEnv(profile);
		const args = ["usage", "--json"];
		assertCompliantAgyArgs(args);
		const result = await this.#runner.exec(this.#binaryPath, args, {
			env: probeEnv.env,
			timeoutMs: this.#timeoutMs,
			signal,
		});

		if (signal.aborted) {
			return null;
		}

		if (result.exitCode !== 0) {
			this.#logger?.warn("agy usage --json returned non-zero exit code", {
				profileId: profile.id,
				exitCode: result.exitCode,
				stderr: redactSecrets(result.stderr.trim()),
			});
			return null;
		}

		const snapshot = parseAgyUsageJson(result.stdout, profile.id, this.#clock.now());
		if (!snapshot) {
			this.#logger?.warn("Failed to parse agy usage --json output", {
				profileId: profile.id,
			});
			return null;
		}

		this.#cache.set(profile.id, snapshot);
		this.#onSnapshot?.(structuredClone(snapshot));
		return structuredClone(snapshot);
	}

	async #runCreditsProbe(profile: AccountProfile, signal: AbortSignal): Promise<CreditsSnapshot | null> {
		if (signal.aborted) {
			return null;
		}
		const probeEnv = this.#profileStore.buildUsageProbeEnv(profile);
		const args = ["-p", "/credits", "--output-format", "json"];
		assertCompliantAgyArgs(args);
		const result = await this.#runner.exec(this.#binaryPath, args, {
			env: probeEnv.env,
			timeoutMs: this.#timeoutMs,
			signal,
		});

		if (signal.aborted) {
			return null;
		}

		if (result.exitCode !== 0) {
			this.#logger?.warn('agy -p "/credits" --output-format json returned non-zero exit code', {
				profileId: profile.id,
				exitCode: result.exitCode,
				stderr: redactSecrets(result.stderr.trim()),
			});
			return null;
		}

		const snapshot = parseAgyCreditsJson(result.stdout, profile.id, this.#clock.now());
		if (!snapshot) {
			this.#logger?.warn('Failed to parse agy -p "/credits" --output-format json output', {
				profileId: profile.id,
			});
			return null;
		}

		this.#creditsCache.set(profile.id, snapshot);
		return structuredClone(snapshot);
	}
}

// ============================================================================
// AntigravityRankingStrategy (OMP CredentialRankingStrategy Compatible)
// ============================================================================

export type RankingModelInput = string | { modelId?: string } | undefined;

export interface HealableBlockScopeVerdict {
	blockScope: "counter:gemini" | "counter:3p";
	limits: OmpUsageLimit[];
	healthy: boolean;
}

export interface AntigravityRankingStrategy {
	blockScope(modelOrContext?: RankingModelInput): "counter:gemini" | "counter:3p";
	blockScopes(modelOrContext?: RankingModelInput): ("counter:gemini" | "counter:3p")[];
	findWindowLimits(
		report: OmpUsageReport,
		modelOrContext?: RankingModelInput,
	): {
		primary?: OmpUsageLimit;
		secondary?: OmpUsageLimit;
	};
	scopeLimits(report: OmpUsageReport, modelOrContext?: RankingModelInput): OmpUsageLimit[];
	healableBlockScopes(report: OmpUsageReport, reservePct?: number): HealableBlockScopeVerdict[];
	readonly healsGlobalBlocks: boolean;
	readonly windowDefaults: {
		readonly primaryMs: number;
		readonly secondaryMs: number;
	};
}

function extractModelId(input?: RankingModelInput): string | undefined {
	if (typeof input === "string") return input;
	if (input && typeof input === "object") return input.modelId;
	return undefined;
}

function limitMatchesFamily(limit: OmpUsageLimit, family: ModelFamily): boolean {
	const expectedGroup = `counter:${family}`;
	if (limit.scope.sharedGroup === expectedGroup) return true;
	const lowerId = limit.id.toLowerCase();
	return lowerId.includes(`:${family}-`) || lowerId.startsWith(`${family}-`);
}

function resolveLimitRemainingFraction(limit: OmpUsageLimit): number | undefined {
	const amount = limit.amount;
	if (typeof amount.remainingFraction === "number" && Number.isFinite(amount.remainingFraction)) {
		return clamp01(amount.remainingFraction);
	}
	if (typeof amount.usedFraction === "number" && Number.isFinite(amount.usedFraction)) {
		return clamp01(1 - amount.usedFraction);
	}
	if (amount.unit === "percent" && typeof amount.remaining === "number" && Number.isFinite(amount.remaining)) {
		return clamp01(amount.remaining / 100);
	}
	if (amount.unit === "percent" && typeof amount.used === "number" && Number.isFinite(amount.used)) {
		return clamp01(1 - amount.used / 100);
	}
	return undefined;
}

export const antigravityRankingStrategy: AntigravityRankingStrategy = {
	healsGlobalBlocks: false,
	windowDefaults: {
		primaryMs: FIVE_HOURS_MS,
		secondaryMs: WEEKLY_MS,
	},

	blockScope(modelOrContext?: RankingModelInput): "counter:gemini" | "counter:3p" {
		const modelId = extractModelId(modelOrContext);
		const family = modelId ? classifyModelFamily(modelId) : "gemini";
		return `counter:${family}`;
	},

	blockScopes(modelOrContext?: RankingModelInput): ("counter:gemini" | "counter:3p")[] {
		const modelId = extractModelId(modelOrContext);
		if (!modelId) {
			return ["counter:gemini", "counter:3p"];
		}
		return [this.blockScope(modelId)];
	},

	scopeLimits(report: OmpUsageReport, modelOrContext?: RankingModelInput): OmpUsageLimit[] {
		const modelId = extractModelId(modelOrContext);
		const family = modelId ? classifyModelFamily(modelId) : "gemini";
		return report.limits.filter(limit => limitMatchesFamily(limit, family));
	},

	findWindowLimits(
		report: OmpUsageReport,
		modelOrContext?: RankingModelInput,
	): { primary?: OmpUsageLimit; secondary?: OmpUsageLimit } {
		const scoped = this.scopeLimits(report, modelOrContext);
		let primary: OmpUsageLimit | undefined;
		let secondary: OmpUsageLimit | undefined;

		for (const limit of scoped) {
			const windowId = (limit.window?.id ?? limit.scope.windowId ?? "").toLowerCase();
			const lowerId = limit.id.toLowerCase();
			if (windowId === "5h" || lowerId.endsWith("-5h")) {
				primary = limit;
			} else if (windowId === "weekly" || windowId === "7d" || lowerId.endsWith("-weekly")) {
				secondary = limit;
			}
		}

		return { primary, secondary };
	},

	healableBlockScopes(report: OmpUsageReport, reservePct = 0): HealableBlockScopeVerdict[] {
		const thresholdFraction = Math.max(0, Math.min(100, reservePct)) / 100;
		const verdicts: HealableBlockScopeVerdict[] = [];

		for (const family of ["gemini", "3p"] as const) {
			const scopedLimits = report.limits.filter(limit => limitMatchesFamily(limit, family));
			if (scopedLimits.length === 0) continue;

			const allHealthy = scopedLimits.every(limit => {
				const remaining = resolveLimitRemainingFraction(limit);
				return remaining !== undefined && remaining > thresholdFraction + RESERVE_BOUNDARY_EPSILON;
			});

			verdicts.push({
				blockScope: `counter:${family}`,
				limits: scopedLimits,
				healthy: allHealthy,
			});
		}

		return verdicts;
	},
};

// ============================================================================
// Private Utility Functions
// ============================================================================

function clamp01(value: number): number {
	if (!Number.isFinite(value)) return 0;
	if (value < 0) return 0;
	if (value > 1) return 1;
	return value;
}

function parseJsonTolerant(rawStdout: string): unknown {
	const trimmed = rawStdout.trim();
	if (!trimmed) return null;

	try {
		return JSON.parse(trimmed) as unknown;
	} catch {
		// Tolerate surrounding non-JSON log lines.
	}

	const firstBrace = trimmed.indexOf("{");
	const lastBrace = trimmed.lastIndexOf("}");
	if (firstBrace >= 0 && lastBrace > firstBrace) {
		try {
			return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as unknown;
		} catch {
			return null;
		}
	}
	return null;
}

function extractGroupsArray(root: Record<string, unknown>): unknown[] | null {
	const command = root.command;
	if (command && typeof command === "object" && !Array.isArray(command)) {
		const data = (command as Record<string, unknown>).data;
		if (data && typeof data === "object" && !Array.isArray(data)) {
			const groups = (data as Record<string, unknown>).groups;
			if (Array.isArray(groups)) return groups;
		}
	}

	const topData = root.data;
	if (topData && typeof topData === "object" && !Array.isArray(topData)) {
		const groups = (topData as Record<string, unknown>).groups;
		if (Array.isArray(groups)) return groups;
	}

	if (Array.isArray(root.groups)) {
		return root.groups;
	}
	return null;
}

function extractCreditsDataObject(root: Record<string, unknown>): Record<string, unknown> | null {
	const command = root.command;
	if (command && typeof command === "object" && !Array.isArray(command)) {
		const data = (command as Record<string, unknown>).data;
		if (data && typeof data === "object" && !Array.isArray(data)) {
			return data as Record<string, unknown>;
		}
	}

	const topData = root.data;
	if (topData && typeof topData === "object" && !Array.isArray(topData)) {
		return topData as Record<string, unknown>;
	}

	return root;
}

function extractFiniteNonNegativeNumber(
	obj: Record<string, unknown>,
	keys: readonly string[],
): number | undefined {
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
			return value;
		}
	}
	return undefined;
}

function resolveBucketFamily(id: QuotaBucketId, groupName: string): ModelFamily {
	if (id.startsWith("3p-")) return "3p";
	if (id.startsWith("gemini-")) return "gemini";
	const lower = groupName.toLowerCase();
	return lower.includes("claude") || lower.includes("gpt") ? "3p" : "gemini";
}

function resolveBucketWindow(id: QuotaBucketId, rawWindow?: string): "5h" | "weekly" {
	if (rawWindow === "5h" || id.endsWith("-5h")) return "5h";
	return "weekly";
}
