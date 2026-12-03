/**
 * Sticky-first, affinity-driven, fail-closed Account Router for `omp-antigravity-acp`.
 *
 * Enforces Google Antigravity ToS §6 compliance:
 * - Sacred explicit user pins (fail-closed; never silently jumps).
 * - Sticky session continuity for prompt cache & ACP conversation stability.
 * - Deterministic workspace/role/depth/family affinity rules.
 * - Explicit opt-in overflow with fail-closed metered billing gate (`allowPaidOverflow === true`).
 * - Counter-scoped cooldowns (`counter:gemini` vs `counter:3p`), longest-wins MAX merge,
 *   exponential backoff with jitter (30s..300s), half-open single-probe recovery.
 * - Non-rotatable `tos_violation` (403) and non-quota-healable `auth_required` (401).
 * - Zero-PII, `0o600` atomic state persistence using SHA-256 `profileHash` pins.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fnv1aHex, hashProfilePin, redactSecrets } from "./compliance.ts";
import type { ProfileStore } from "./profiles.ts";
import { isTransientSessionId, withSyncFileLock } from "./session-store.ts";
import type {
	AccountProfile,
	BridgeLogger,
	ClassifiedError,
	Clock,
	CooldownEntry,
	CooldownScope,
	CooldownState,
	ModelFamily,
	ProfilesConfigFile,
	QuotaBucket,
	QuotaSnapshot,
	RouteDecision,
	RouteOutcome,
	RouteRequest,
	RouterPolicyAdapter,
	RoutingRule,
} from "./types.ts";
import type { AgyUsageService } from "./usage.ts";

// ============================================================================
// Constants & Exported Types
// ============================================================================

const DEFAULT_PROVIDER_ID = "antigravity-native";
const BACKOFF_STEPS_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000];
const MIN_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 300_000;
const DEFAULT_HALF_OPEN_PROBE_TTL_MS = 5 * 60_000;
const MAX_PERSISTED_SESSION_PINS = 500;
const RESERVE_EPSILON = 1e-9;
const TOS_REASON_PREFIX = "tos_violation:";
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

const VALID_COOLDOWN_STATES: ReadonlySet<string> = new Set<CooldownState>([
	"healthy",
	"reserve_soft",
	"cooldown_timed",
	"half_open",
	"auth_required",
]);

const SYSTEM_CLOCK: Clock = {
	now: () => Date.now(),
};

export interface TrackedCooldownEntry extends CooldownEntry {
	halfOpenProbeStartedAtMs?: number;
}

export interface AccountRouterOptions {
	profileStore: ProfileStore;
	usageService?: AgyUsageService;
	policyAdapters?: RouterPolicyAdapter[];
	providerId?: string;
	clock?: Clock;
	logger?: BridgeLogger;
	statePath?: string;
	/** Optional deterministic PRNG returning [0, 1) for backoff jitter testing. */
	random?: () => number;
	/** Maximum lifetime for an in-flight half-open probe before automatic expiry (default 5m). */
	halfOpenProbeTtlMs?: number;
}

export interface SessionPinRecord {
	sessionId: string;
	profileId: string;
	profileHash: string;
	explicit: boolean;
	pinGeneration: string;
	lastUsedAtMs: number;
}

export interface EffectiveRuleInspection {
	matchedRule?: RoutingRule;
	primaryProfileId: string;
	overflowProfileIds: string[];
	allowPaidOverflow: boolean;
	notifyOnOverflow: boolean;
	explicitPinProfileId?: string;
	stickyProfileId?: string;
	source: "explicit_pin" | "sticky_session" | "rule_match" | "default";
}

export interface BindWorkspaceOptions {
	overflow?: string[];
	allowPaidOverflow?: boolean;
	notifyOnOverflow?: boolean;
	description?: string;
}

interface PersistedSessionPin {
	sessionId: string;
	profileHash: string;
	explicit: boolean;
	pinGeneration: string;
	lastUsedAtMs: number;
}

interface PersistedRouterState {
	version: 1;
	cooldowns: CooldownEntry[];
	sessionPins: PersistedSessionPin[];
}

interface ProfileHealthEvaluation {
	hardBlocked: boolean;
	tosBlocked: boolean;
	softReserveHit: boolean;
	halfOpenScopes: CooldownScope[];
	reason?: string;
	resetAtMs?: number;
	/** True when hardBlocked strictly due to a per-model cooldown (`model:<id>`), not account/family. */
	modelScopedBlocked?: boolean;
}

// ============================================================================
// AccountRouter
// ============================================================================

export class AccountRouter {
	readonly #profileStore: ProfileStore;
	readonly #usageService?: AgyUsageService;
	readonly #policyAdapters: readonly RouterPolicyAdapter[];
	readonly #providerId: string;
	readonly #clock: Clock;
	readonly #logger?: BridgeLogger;
	readonly #statePath: string;
	readonly #random: () => number;
	readonly #halfOpenProbeTtlMs: number;

	readonly #cooldowns = new Map<string, TrackedCooldownEntry>();
	readonly #sessionPins = new Map<string, SessionPinRecord>();
	readonly #softReserveActive = new Set<string>();
	readonly #clearedAuthCooldowns = new Map<string, number>();
	readonly #unpinnedSessions = new Map<string, number>();
	#lastDiskSig: string | undefined;

	constructor(options: AccountRouterOptions) {
		this.#profileStore = options.profileStore;
		this.#usageService = options.usageService;
		this.#policyAdapters = options.policyAdapters ? [...options.policyAdapters] : [];
		this.#providerId = options.providerId ?? DEFAULT_PROVIDER_ID;
		this.#clock = options.clock ?? SYSTEM_CLOCK;
		this.#logger = options.logger;
		this.#statePath = options.statePath
			? path.resolve(options.statePath)
			: path.join(this.#profileStore.rootDir, "router-state.json");
		this.#random = options.random ?? Math.random;
		this.#halfOpenProbeTtlMs =
			typeof options.halfOpenProbeTtlMs === "number" &&
			Number.isFinite(options.halfOpenProbeTtlMs) &&
			options.halfOpenProbeTtlMs > 0
				? options.halfOpenProbeTtlMs
				: DEFAULT_HALF_OPEN_PROBE_TTL_MS;
	}

	get statePath(): string {
		return this.#statePath;
	}

	get providerId(): string {
		return this.#providerId;
	}

	// ========================================================================
	// Session Pinning & Sticky Bindings
	// ========================================================================

	pinSession(sessionId: string, profileId: string): SessionPinRecord {
		const profile = this.#profileStore.getProfile(profileId);
		if (!profile) {
			throw new Error(`Cannot pin session "${sessionId}": profile "${profileId}" does not exist.`);
		}

		const record: SessionPinRecord = {
			sessionId,
			profileId: profile.id,
			profileHash: hashProfilePin(this.#providerId, profile.id),
			explicit: true,
			pinGeneration: crypto.randomUUID(),
			lastUsedAtMs: this.#clock.now(),
		};
		this.#unpinnedSessions.delete(sessionId);
		this.#sessionPins.set(sessionId, record);
		return { ...record };
	}

	unpinSession(sessionId: string): boolean {
		const existed = this.#sessionPins.delete(sessionId);
		if (existed) {
			this.#unpinnedSessions.set(sessionId, this.#clock.now());
		}
		return existed;
	}

	getSessionPin(sessionId: string): SessionPinRecord | undefined {
		this.#mergeDiskChangesIfModified();
		const record = this.#sessionPins.get(sessionId);
		return record ? { ...record } : undefined;
	}

	restoreStickyBinding(sessionId: string, profileHash: string): SessionPinRecord | undefined {
		const existing = this.#sessionPins.get(sessionId);
		if (existing?.explicit) {
			return { ...existing };
		}

		const matched = this.#profileStore
			.listProfiles()
			.find(profile => hashProfilePin(this.#providerId, profile.id) === profileHash);
		if (!matched) {
			return undefined;
		}

		const record: SessionPinRecord = {
			sessionId,
			profileId: matched.id,
			profileHash,
			explicit: false,
			pinGeneration: crypto.randomUUID(),
			lastUsedAtMs: this.#clock.now(),
		};
		this.#unpinnedSessions.delete(sessionId);
		this.#sessionPins.set(sessionId, record);
		return { ...record };
	}

	// ========================================================================
	// Profile Selection (Sticky-First, Affinity-Driven, Fail-Closed)
	// ========================================================================

	async selectProfile(request: RouteRequest): Promise<RouteOutcome> {
		this.#mergeDiskChangesIfModified();
		const config = this.#profileStore.load();
		const profileMap = new Map<string, AccountProfile>();
		for (const profile of config.profiles) {
			profileMap.set(profile.id, profile);
		}

		const nowMs = this.#clock.now();
		this.#advanceExpiredCooldowns(nowMs);

		const existingPin = request.sessionId ? this.#sessionPins.get(request.sessionId) : undefined;
		const explicitPinnedId =
			request.explicitProfileId ?? (existingPin?.explicit ? existingPin.profileId : undefined);

		// 1. Sacred explicit user pin always wins; fail-closed if unavailable.
		if (explicitPinnedId !== undefined) {
			const pinnedProfile = profileMap.get(explicitPinnedId);
			if (!pinnedProfile) {
				return {
					ok: false,
					code: "pinned_profile_unavailable",
					profileId: explicitPinnedId,
					message: `Pinned profile "${explicitPinnedId}" does not exist.`,
				};
			}

			const health = await this.#evaluateProfileHealth(pinnedProfile, request, nowMs);
			if (health.hardBlocked) {
				return {
					ok: false,
					code: "pinned_profile_unavailable",
					profileId: pinnedProfile.id,
					earliestResetAtMs: health.resetAtMs,
					...(health.modelScopedBlocked ? { modelScoped: true } : {}),
					message: formatUnavailableMessage(
						`Pinned profile "${pinnedProfile.id}" is unavailable`,
						health.reason,
						health.resetAtMs,
						nowMs,
					),
				};
			}

			return this.#finalizeSelection({
				profile: pinnedProfile,
				request,
				reason: "explicit_pin",
				notifyUser: false,
				halfOpenScopes: health.halfOpenScopes,
				preserveExplicitPin: true,
			});
		}

		if (config.profiles.every(profile => !profile.enabled)) {
			return {
				ok: false,
				code: "no_enabled_profiles",
				message: "No enabled Antigravity profiles are configured.",
			};
		}

		const matchedRule = this.#matchRule(config, request);
		const overflowList = matchedRule?.overflow ?? [];
		const allowPaidOverflow = matchedRule?.allowPaidOverflow === true;
		const notifyOnOverflow = matchedRule?.notifyOnOverflow !== false;

		// 2. Existing sticky session binding stays put unless hard blocked or soft reserve hit + overflow exists.
		if (existingPin && !existingPin.explicit) {
			const stickyProfile = profileMap.get(existingPin.profileId);
			if (stickyProfile) {
				const stickyHealth = await this.#evaluateProfileHealth(stickyProfile, request, nowMs);

				if (!stickyHealth.hardBlocked && !stickyHealth.softReserveHit) {
					return this.#finalizeSelection({
						profile: stickyProfile,
						request,
						reason: "sticky_session",
						matchedRuleId: matchedRule?.id,
						notifyUser: false,
						halfOpenScopes: stickyHealth.halfOpenScopes,
					});
				}

				if (stickyHealth.tosBlocked) {
					return {
						ok: false,
						code: "all_profiles_blocked",
						profileId: stickyProfile.id,
						message: `Profile "${stickyProfile.id}" is blocked by a non-rotatable Terms of Service error (${stickyHealth.reason ?? "TOS_VIOLATION"}). Automatic overflow is disabled.`,
					};
				}

				const overflowAttempt = await this.#selectOverflowCandidate({
					fromProfileId: stickyProfile.id,
					fromHealth: stickyHealth,
					overflowList,
					allowPaidOverflow,
					notifyOnOverflow,
					matchedRuleId: matchedRule?.id,
					profileMap,
					request,
					nowMs,
					requireAboveSoftReserve: !stickyHealth.hardBlocked,
				});

				if (overflowAttempt.decision) {
					return overflowAttempt.decision;
				}

				// Soft reserve without any eligible overflow target still uses remaining quota on sticky profile.
				if (!stickyHealth.hardBlocked) {
					return this.#finalizeSelection({
						profile: stickyProfile,
						request,
						reason: "sticky_session",
						matchedRuleId: matchedRule?.id,
						notifyUser: false,
						halfOpenScopes: stickyHealth.halfOpenScopes,
					});
				}

				const earliestResetAtMs = minDefined(stickyHealth.resetAtMs, overflowAttempt.earliestResetAtMs);
				const allModelScoped = Boolean(stickyHealth.modelScopedBlocked && overflowAttempt.allBlockedModelScoped);
				return {
					ok: false,
					code: "all_profiles_blocked",
					profileId: stickyProfile.id,
					earliestResetAtMs,
					...(allModelScoped ? { modelScoped: true } : {}),
					message: formatUnavailableMessage(
						`Sticky profile "${stickyProfile.id}" and all eligible overflow profiles are blocked`,
						stickyHealth.reason,
						earliestResetAtMs,
						nowMs,
					),
				};
			}
		}

		// 3. Deterministic RoutingRule -> defaultProfileId resolution.
		const primaryId = matchedRule?.profileId ?? config.defaultProfileId;
		const primaryProfile = profileMap.get(primaryId);
		const primaryHealth = primaryProfile
			? await this.#evaluateProfileHealth(primaryProfile, request, nowMs)
			: {
					hardBlocked: true,
					tosBlocked: false,
					softReserveHit: false,
					halfOpenScopes: [] as CooldownScope[],
					reason: `profile "${primaryId}" not found`,
				};

		if (primaryProfile && !primaryHealth.hardBlocked && !primaryHealth.softReserveHit) {
			return this.#finalizeSelection({
				profile: primaryProfile,
				request,
				reason: matchedRule ? "rule_match" : "default",
				matchedRuleId: matchedRule?.id,
				notifyUser: false,
				halfOpenScopes: primaryHealth.halfOpenScopes,
			});
		}

		if (primaryHealth.tosBlocked) {
			return {
				ok: false,
				code: "all_profiles_blocked",
				profileId: primaryProfile?.id ?? primaryId,
				message: `Profile "${primaryProfile?.id ?? primaryId}" is blocked by a non-rotatable Terms of Service error (${primaryHealth.reason ?? "TOS_VIOLATION"}). Automatic overflow is disabled.`,
			};
		}

		// 4. Explicit opt-in overflow walk (respects allowPaidOverflow and budget caps).
		const overflowAttempt = await this.#selectOverflowCandidate({
			fromProfileId: primaryProfile?.id ?? primaryId,
			fromHealth: primaryHealth,
			overflowList,
			allowPaidOverflow,
			notifyOnOverflow,
			matchedRuleId: matchedRule?.id,
			profileMap,
			request,
			nowMs,
			requireAboveSoftReserve: !primaryHealth.hardBlocked,
		});

		if (overflowAttempt.decision) {
			return overflowAttempt.decision;
		}

		// Primary in soft reserve with remaining quota > 0 and no eligible overflow remains usable.
		if (primaryProfile && !primaryHealth.hardBlocked) {
			return this.#finalizeSelection({
				profile: primaryProfile,
				request,
				reason: matchedRule ? "rule_match" : "default",
				matchedRuleId: matchedRule?.id,
				notifyUser: false,
				halfOpenScopes: primaryHealth.halfOpenScopes,
			});
		}

		// 5. Fail closed when all eligible profiles are blocked.
		const earliestResetAtMs = minDefined(primaryHealth.resetAtMs, overflowAttempt.earliestResetAtMs);
		const allModelScoped = Boolean(primaryHealth.modelScopedBlocked && overflowAttempt.allBlockedModelScoped);
		return {
			ok: false,
			code: "all_profiles_blocked",
			profileId: primaryProfile?.id ?? primaryId,
			earliestResetAtMs,
			...(allModelScoped ? { modelScoped: true } : {}),
			message: formatUnavailableMessage(
				`All eligible profiles for "${primaryId}" are currently blocked`,
				primaryHealth.reason,
				earliestResetAtMs,
				nowMs,
			),
		};
	}

	// ========================================================================
	// Success, Error & Half-Open Recovery State Machine
	// ========================================================================

	recordSuccess(profileId: string, modelFamily: ModelFamily, modelId?: string): void {
		const nowMs = this.#clock.now();
		const scopes: CooldownScope[] = [`counter:${modelFamily}`];
		if (modelId) {
			scopes.push(`model:${modelId}`);
		}

		for (const scope of scopes) {
			const key = cooldownKey(profileId, scope);
			const existing = this.#cooldowns.get(key);
			if (!existing || existing.state === "auth_required") continue;

			this.#cooldowns.set(key, {
				profileId,
				scope,
				state: "healthy",
				consecutiveErrors: 0,
				updatedAtMs: nowMs,
				halfOpenProbeInFlight: false,
			});
		}
	}

	recordError(
		profileId: string,
		error: ClassifiedError,
		modelFamily: ModelFamily,
		modelId?: string,
	): CooldownEntry | undefined {
		const nowMs = this.#clock.now();
		const safeReason = sanitizeReason(error.message || error.code);

		// 1. ToS violations: NEVER rotate or pool; mark non-rotatable terminal block.
		if (error.kind === "tos_violation") {
			const scope: CooldownScope = error.modelScoped && modelId ? `model:${modelId}` : "auth";
			const key = cooldownKey(profileId, scope);
			const prev = this.#cooldowns.get(key);
			const entry: CooldownEntry = {
				profileId,
				scope,
				state: "auth_required",
				consecutiveErrors: (prev?.consecutiveErrors ?? 0) + 1,
				reason: `${TOS_REASON_PREFIX} ${safeReason}`,
				updatedAtMs: nowMs,
				halfOpenProbeInFlight: false,
			};
			this.#clearedAuthCooldowns.delete(profileId);
			this.#cooldowns.set(key, entry);
			this.#releaseHalfOpenProbe(profileId, modelFamily, modelId);
			return { ...entry };
		}

		// 2. Authentication failures: block all scopes; never healable via quota polling.
		if (error.kind === "auth_required") {
			const key = cooldownKey(profileId, "auth");
			const prev = this.#cooldowns.get(key);
			const entry: CooldownEntry = {
				profileId,
				scope: "auth",
				state: "auth_required",
				consecutiveErrors: (prev?.consecutiveErrors ?? 0) + 1,
				reason: safeReason,
				updatedAtMs: nowMs,
				halfOpenProbeInFlight: false,
			};
			this.#clearedAuthCooldowns.delete(profileId);
			this.#cooldowns.set(key, entry);
			this.#releaseHalfOpenProbe(profileId, modelFamily, modelId);
			return { ...entry };
		}

		// 3. Quota / rate-limit errors: model-scoped (`model:<id>`) or family-scoped (`counter:<family>`).
		if (error.kind === "quota_exhausted" || error.kind === "rate_limit") {
			const isModelScoped = Boolean(error.modelScoped && modelId);
			const scope: CooldownScope = isModelScoped ? `model:${modelId}` : `counter:${modelFamily}`;
			const key = cooldownKey(profileId, scope);
			const prev = this.#cooldowns.get(key);
			const nextErrors = (prev?.consecutiveErrors ?? 0) + 1;
			const backoffMs = this.#computeBackoffWithJitterMs(nextErrors);
			// A model-scoped daily/rate cap honours the provider-stated reset (or backoff)
			// rather than an account/family usage-report window (e.g. a 7-day weekly bucket).
			const cachedQuotaResetMs = isModelScoped
				? undefined
				: this.#findCachedQuotaResetMs(profileId, modelFamily, nowMs);

			const prevUntil = prev?.state === "cooldown_timed" ? (prev.untilMs ?? 0) : 0;
			const untilMs = Math.max(
				prevUntil,
				error.resetsAtMs ?? 0,
				cachedQuotaResetMs ?? 0,
				nowMs + backoffMs,
			);

			const entry: CooldownEntry = {
				profileId,
				scope,
				state: "cooldown_timed",
				untilMs,
				consecutiveErrors: nextErrors,
				reason: safeReason,
				updatedAtMs: nowMs,
				halfOpenProbeInFlight: false,
			};
			this.#cooldowns.set(key, entry);
			this.#releaseHalfOpenProbe(profileId, modelFamily, modelId);
			return { ...entry };
		}

		// Non-cooldown errors (aborted/transport/protocol): release any in-flight half-open probe.
		this.#releaseHalfOpenProbe(profileId, modelFamily, modelId);
		return undefined;
	}

	/**
	 * Explicitly release an in-flight `half_open` probe lock (e.g. when a capability
	 * turn aborts or times out before `recordSuccess` / `recordError` runs).
	 */
	releaseHalfOpenProbe(profileId: string, family?: ModelFamily, modelId?: string): void {
		if (family !== undefined) {
			this.#releaseHalfOpenProbe(profileId, family, modelId);
			return;
		}
		const nowMs = this.#clock.now();
		if (modelId !== undefined) {
			const entry = this.#cooldowns.get(cooldownKey(profileId, `model:${modelId}`));
			if (entry && entry.state === "half_open" && entry.halfOpenProbeInFlight) {
				entry.halfOpenProbeInFlight = false;
				entry.halfOpenProbeStartedAtMs = undefined;
				entry.updatedAtMs = nowMs;
			}
			return;
		}
		for (const entry of this.#cooldowns.values()) {
			if (entry.profileId === profileId && entry.state === "half_open" && entry.halfOpenProbeInFlight) {
				entry.halfOpenProbeInFlight = false;
				entry.halfOpenProbeStartedAtMs = undefined;
				entry.updatedAtMs = nowMs;
			}
		}
	}

	/**
	 * Clear an `auth_required` cooldown explicitly (e.g. after official `agy acp --login`).
	 */
	clearAuthCooldown(profileId: string): boolean {
		const existed = this.#cooldowns.delete(cooldownKey(profileId, "auth"));
		if (existed) {
			this.#clearedAuthCooldowns.set(profileId, this.#clock.now());
		}
		return existed;
	}

	/**
	 * Heal `cooldown_timed` entries ONLY (never `auth_required`) when every reported
	 * bucket for that model family has remaining percentage strictly above
	 * `profile.reclaimAbovePct ?? profile.reservePct`.
	 */
	healFromQuota(snapshot: QuotaSnapshot): CooldownScope[] {
		const profile = this.#profileStore.getProfile(snapshot.profileId);
		const reclaimPct = profile?.reclaimAbovePct ?? profile?.reservePct ?? 15;
		const nowMs = this.#clock.now();
		const healed: CooldownScope[] = [];

		for (const family of ["gemini", "3p"] as const) {
			const buckets = getFamilyBuckets(snapshot, family);
			if (buckets.length === 0) continue;

			const allAboveReclaim = buckets.every(bucket => bucket.remainingFraction * 100 > reclaimPct + RESERVE_EPSILON);
			if (!allAboveReclaim) continue;

			this.#softReserveActive.delete(reserveKey(snapshot.profileId, family));

			const scope: CooldownScope = `counter:${family}`;
			const key = cooldownKey(snapshot.profileId, scope);
			const entry = this.#cooldowns.get(key);
			if (!entry || entry.state !== "cooldown_timed") continue;

			this.#cooldowns.set(key, {
				profileId: snapshot.profileId,
				scope,
				state: "healthy",
				consecutiveErrors: 0,
				updatedAtMs: nowMs,
				halfOpenProbeInFlight: false,
			});
			healed.push(scope);
		}

		return healed;
	}

	getCooldowns(profileId?: string): TrackedCooldownEntry[] {
		this.#mergeDiskChangesIfModified();
		this.#advanceExpiredCooldowns(this.#clock.now());
		const out: TrackedCooldownEntry[] = [];
		for (const entry of this.#cooldowns.values()) {
			if (profileId !== undefined && entry.profileId !== profileId) continue;
			out.push({ ...entry });
		}
		return out;
	}

	// ========================================================================
	// Workspace Binding & Rule Inspection
	// ========================================================================

	bindWorkspace(projectRoot: string, profileId: string, options?: BindWorkspaceOptions): RoutingRule {
		const profile = this.#profileStore.getProfile(profileId);
		if (!profile) {
			throw new Error(`Cannot bind workspace to unknown profile "${profileId}".`);
		}

		const normalizedRoot = path.resolve(projectRoot);
		const config = this.#profileStore.load();

		const existingIdx = config.rules.findIndex(
			rule =>
				rule.match.projectRoot !== undefined &&
				path.resolve(rule.match.projectRoot) === normalizedRoot &&
				rule.match.workspaceGlob === undefined &&
				rule.match.agentRole === undefined &&
				rule.match.taskDepth === undefined &&
				rule.match.modelFamily === undefined,
		);

		const ruleId =
			existingIdx >= 0
				? (config.rules[existingIdx]?.id ?? `workspace-${fnv1aHex(normalizedRoot).slice(0, 8)}`)
				: `workspace-${fnv1aHex(normalizedRoot).slice(0, 8)}`;

		const rule: RoutingRule = {
			id: ruleId,
			description: options?.description ?? `Workspace binding for ${normalizedRoot}`,
			match: { projectRoot: normalizedRoot },
			profileId: profile.id,
			...(options?.overflow && options.overflow.length > 0 ? { overflow: [...options.overflow] } : {}),
			...(options?.allowPaidOverflow !== undefined ? { allowPaidOverflow: options.allowPaidOverflow } : {}),
			notifyOnOverflow: options?.notifyOnOverflow !== false,
		};

		if (existingIdx >= 0) {
			config.rules[existingIdx] = rule;
		} else {
			config.rules.push(rule);
		}

		this.#profileStore.save(config);
		return structuredClone(rule);
	}

	inspectEffectiveRule(request: RouteRequest): EffectiveRuleInspection {
		this.#mergeDiskChangesIfModified();
		const config = this.#profileStore.load();
		const existingPin = request.sessionId ? this.#sessionPins.get(request.sessionId) : undefined;
		const explicitPinProfileId =
			request.explicitProfileId ?? (existingPin?.explicit ? existingPin.profileId : undefined);
		const stickyProfileId = existingPin && !existingPin.explicit ? existingPin.profileId : undefined;

		const matchedRule = this.#matchRule(config, request);
		const rulePrimaryId = matchedRule?.profileId ?? config.defaultProfileId;

		let source: EffectiveRuleInspection["source"] = matchedRule ? "rule_match" : "default";
		let primaryProfileId = rulePrimaryId;

		if (explicitPinProfileId) {
			source = "explicit_pin";
			primaryProfileId = explicitPinProfileId;
		} else if (stickyProfileId) {
			source = "sticky_session";
			primaryProfileId = stickyProfileId;
		}

		return {
			matchedRule: matchedRule ? structuredClone(matchedRule) : undefined,
			primaryProfileId,
			overflowProfileIds: matchedRule?.overflow ? [...matchedRule.overflow] : [],
			allowPaidOverflow: matchedRule?.allowPaidOverflow === true,
			notifyOnOverflow: matchedRule?.notifyOnOverflow !== false,
			explicitPinProfileId,
			stickyProfileId,
			source,
		};
	}

	// ========================================================================
	// Atomic Zero-PII State Persistence (`0o600`)
	// ========================================================================

	saveState(): void {
		const parentDir = path.dirname(this.#statePath);
		if (!fs.existsSync(parentDir)) {
			fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
		}
		fs.chmodSync(parentDir, 0o700);

		const lockPath = `${this.#statePath}.lock`;
		withSyncFileLock(lockPath, () => {
			// Read-merge-write so concurrent OMP processes never wipe each other's cooldowns or session pins.
			const disk = this.#readStateFileFromDisk();
			const mergedCooldowns = new Map<string, CooldownEntry>();

			for (const entry of disk.cooldowns) {
				if (entry.scope === "auth") {
					const clearedAt = this.#clearedAuthCooldowns.get(entry.profileId);
					if (clearedAt !== undefined && entry.updatedAtMs <= clearedAt) {
						continue;
					}
				}
				mergedCooldowns.set(cooldownKey(entry.profileId, entry.scope), entry);
			}

			for (const [key, local] of this.#cooldowns.entries()) {
				const cleanLocal: CooldownEntry = {
					profileId: local.profileId,
					scope: local.scope,
					state: local.state,
					consecutiveErrors: local.consecutiveErrors,
					updatedAtMs: local.updatedAtMs,
					halfOpenProbeInFlight: false,
				};
				if (local.untilMs !== undefined) cleanLocal.untilMs = local.untilMs;
				if (local.reason !== undefined) cleanLocal.reason = sanitizeReason(local.reason);

				const existingDisk = mergedCooldowns.get(key);
				if (!existingDisk) {
					mergedCooldowns.set(key, cleanLocal);
					continue;
				}
				mergedCooldowns.set(key, mergePersistedCooldown(existingDisk, cleanLocal));
			}

			const mergedPins = new Map<string, PersistedSessionPin>();
			for (const pin of disk.sessionPins) {
				if (!pin.explicit && isTransientSessionId(pin.sessionId)) {
					continue;
				}
				const unpinnedAt = this.#unpinnedSessions.get(pin.sessionId);
				if (unpinnedAt !== undefined && pin.lastUsedAtMs <= unpinnedAt) {
					continue;
				}
				mergedPins.set(pin.sessionId, pin);
			}

			for (const pin of this.#sessionPins.values()) {
				if (!pin.explicit && isTransientSessionId(pin.sessionId)) {
					continue;
				}
				const existingDisk = mergedPins.get(pin.sessionId);
				if (!existingDisk || pin.lastUsedAtMs >= existingDisk.lastUsedAtMs) {
					mergedPins.set(pin.sessionId, {
						sessionId: pin.sessionId,
						profileHash: pin.profileHash,
						explicit: pin.explicit,
						pinGeneration: pin.pinGeneration,
						lastUsedAtMs: pin.lastUsedAtMs,
					});
				}
			}

			const sessionPins = Array.from(mergedPins.values())
				.sort((a, b) => b.lastUsedAtMs - a.lastUsedAtMs)
				.slice(0, MAX_PERSISTED_SESSION_PINS);

			const payload: PersistedRouterState = {
				version: 1,
				cooldowns: Array.from(mergedCooldowns.values()),
				sessionPins,
			};

			const tmpPath = path.join(
				parentDir,
				`.router-state.json.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
			);
			const serialized = `${JSON.stringify(payload, null, 2)}\n`;

			try {
				fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
				fs.chmodSync(tmpPath, 0o600);
				fs.renameSync(tmpPath, this.#statePath);
			} catch (err) {
				try {
					if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
				} catch {
					// Best-effort cleanup.
				}
				throw err;
			}

			this.#applyDiskState(disk, true);
			this.#clearedAuthCooldowns.clear();
			this.#unpinnedSessions.clear();
			this.#lastDiskSig = this.#statDiskSig();
		});
	}

	loadState(): void {
		const disk = this.#readStateFileFromDisk();
		this.#lastDiskSig = disk.sig;
		this.#applyDiskState(disk, false);
	}

	#statDiskSig(): string | undefined {
		try {
			const st = fs.statSync(this.#statePath);
			return `${st.ino}:${st.mtimeMs}:${st.size}`;
		} catch {
			return undefined;
		}
	}

	#mergeDiskChangesIfModified(): void {
		const sig = this.#statDiskSig();
		if (!sig || sig === this.#lastDiskSig) return;
		const disk = this.#readStateFileFromDisk();
		this.#lastDiskSig = disk.sig ?? sig;
		this.#applyDiskState(disk, true);
	}

	#applyDiskState(
		disk: { cooldowns: CooldownEntry[]; sessionPins: PersistedSessionPin[] },
		respectTombstones: boolean,
	): void {
		for (const entry of disk.cooldowns) {
			if (respectTombstones && entry.scope === "auth") {
				const clearedAt = this.#clearedAuthCooldowns.get(entry.profileId);
				if (clearedAt !== undefined && entry.updatedAtMs <= clearedAt) {
					continue;
				}
			}
			const key = cooldownKey(entry.profileId, entry.scope);
			this.#mergeCooldownLongestWins(key, { ...entry, halfOpenProbeInFlight: false });
		}

		if (disk.sessionPins.length > 0) {
			const hashToProfileId = new Map<string, string>();
			for (const profile of this.#profileStore.listProfiles()) {
				hashToProfileId.set(hashProfilePin(this.#providerId, profile.id), profile.id);
			}

			for (const pin of disk.sessionPins) {
				if (respectTombstones) {
					const unpinnedAt = this.#unpinnedSessions.get(pin.sessionId);
					if (unpinnedAt !== undefined && pin.lastUsedAtMs <= unpinnedAt) {
						continue;
					}
				}
				const profileId = hashToProfileId.get(pin.profileHash);
				if (!profileId) continue;

				const existing = this.#sessionPins.get(pin.sessionId);
				if (existing) {
					if (existing.lastUsedAtMs > pin.lastUsedAtMs) {
						continue;
					}
					if (existing.lastUsedAtMs === pin.lastUsedAtMs && existing.explicit && !pin.explicit) {
						continue;
					}
				}
				this.#unpinnedSessions.delete(pin.sessionId);
				this.#sessionPins.set(pin.sessionId, {
					sessionId: pin.sessionId,
					profileId,
					profileHash: pin.profileHash,
					explicit: pin.explicit === true,
					pinGeneration: pin.pinGeneration,
					lastUsedAtMs: pin.lastUsedAtMs,
				});
			}
		}
	}

	#readStateFileFromDisk(): { cooldowns: CooldownEntry[]; sessionPins: PersistedSessionPin[]; sig?: string } {
		const sig = this.#statDiskSig();
		if (!sig) {
			return { cooldowns: [], sessionPins: [], sig: undefined };
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(fs.readFileSync(this.#statePath, "utf8")) as unknown;
		} catch (err) {
			this.#logger?.warn("Failed to parse persisted router state; starting fresh", {
				statePath: this.#statePath,
				error: err instanceof Error ? err.message : String(err),
			});
			return { cooldowns: [], sessionPins: [], sig };
		}

		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { cooldowns: [], sessionPins: [], sig };
		}
		const state = parsed as Partial<PersistedRouterState>;
		const cooldowns: CooldownEntry[] = [];
		const sessionPins: PersistedSessionPin[] = [];

		if (Array.isArray(state.cooldowns)) {
			for (const entry of state.cooldowns) {
				if (!entry || typeof entry !== "object") continue;
				if (typeof entry.profileId !== "string" || typeof entry.scope !== "string") continue;
				if (typeof entry.state !== "string" || !VALID_COOLDOWN_STATES.has(entry.state)) {
					this.#logger?.warn("Ignoring persisted cooldown entry with invalid state", {
						profileId: entry.profileId,
						scope: entry.scope,
						state: String(entry.state),
					});
					continue;
				}
				const clean: CooldownEntry = {
					profileId: entry.profileId,
					scope: entry.scope,
					state: entry.state as CooldownState,
					consecutiveErrors:
						typeof entry.consecutiveErrors === "number" && Number.isFinite(entry.consecutiveErrors)
							? entry.consecutiveErrors
							: 0,
					updatedAtMs:
						typeof entry.updatedAtMs === "number" && Number.isFinite(entry.updatedAtMs)
							? entry.updatedAtMs
							: this.#clock.now(),
					halfOpenProbeInFlight: false,
				};
				if (typeof entry.untilMs === "number" && Number.isFinite(entry.untilMs)) {
					clean.untilMs = entry.untilMs;
				}
				if (typeof entry.reason === "string") {
					clean.reason = sanitizeReason(entry.reason);
				}
				cooldowns.push(clean);
			}
		}

		if (Array.isArray(state.sessionPins)) {
			for (const pin of state.sessionPins) {
				if (!pin || typeof pin !== "object") continue;
				if (typeof pin.sessionId !== "string" || typeof pin.profileHash !== "string") continue;
				sessionPins.push({
					sessionId: pin.sessionId,
					profileHash: pin.profileHash,
					explicit: pin.explicit === true,
					pinGeneration: typeof pin.pinGeneration === "string" ? pin.pinGeneration : crypto.randomUUID(),
					lastUsedAtMs: typeof pin.lastUsedAtMs === "number" ? pin.lastUsedAtMs : this.#clock.now(),
				});
			}
		}

		return { cooldowns, sessionPins, sig };
	}

	// ========================================================================
	// Private Routing, Health, Backoff & Matching Helpers
	// ========================================================================

	async #selectOverflowCandidate(params: {
		fromProfileId: string;
		fromHealth: ProfileHealthEvaluation;
		overflowList: readonly string[];
		allowPaidOverflow: boolean;
		notifyOnOverflow: boolean;
		matchedRuleId?: string;
		profileMap: Map<string, AccountProfile>;
		request: RouteRequest;
		nowMs: number;
		requireAboveSoftReserve: boolean;
	}): Promise<{ decision?: RouteOutcome; earliestResetAtMs?: number; allBlockedModelScoped: boolean }> {
		let earliestResetAtMs: number | undefined;
		let allBlockedModelScoped = true;
		let softFallback: { profile: AccountProfile; health: ProfileHealthEvaluation } | undefined;

		for (const candidateId of params.overflowList) {
			if (candidateId === params.fromProfileId) continue;
			const candidate = params.profileMap.get(candidateId);
			if (!candidate) continue;

			// Fail-closed metered billing gate: NEVER jump to metered unless explicitly opted in.
			if (candidate.billingClass === "metered" && !params.allowPaidOverflow) {
				continue;
			}

			const health = await this.#evaluateProfileHealth(candidate, params.request, params.nowMs);
			if (health.hardBlocked) {
				earliestResetAtMs = minDefined(earliestResetAtMs, health.resetAtMs);
				if (!health.modelScopedBlocked) {
					allBlockedModelScoped = false;
				}
				continue;
			}

			if (health.softReserveHit) {
				if (params.requireAboveSoftReserve) {
					continue;
				}
				if (!softFallback) {
					softFallback = { profile: candidate, health };
				}
				continue;
			}

			return {
				decision: this.#finalizeSelection({
					profile: candidate,
					request: params.request,
					reason: "overflow",
					matchedRuleId: params.matchedRuleId,
					overflowFrom: params.fromProfileId,
					overflowReason: params.fromHealth.hardBlocked
						? (params.fromHealth.reason ?? "cooldown")
						: "reserve_pct_reached",
					primaryResetAtMs: params.fromHealth.resetAtMs,
					notifyUser: params.notifyOnOverflow,
					halfOpenScopes: health.halfOpenScopes,
				}),
				earliestResetAtMs,
				allBlockedModelScoped,
			};
		}

		if (softFallback) {
			return {
				decision: this.#finalizeSelection({
					profile: softFallback.profile,
					request: params.request,
					reason: "overflow",
					matchedRuleId: params.matchedRuleId,
					overflowFrom: params.fromProfileId,
					overflowReason: params.fromHealth.reason ?? "cooldown",
					primaryResetAtMs: params.fromHealth.resetAtMs,
					notifyUser: params.notifyOnOverflow,
					halfOpenScopes: softFallback.health.halfOpenScopes,
				}),
				earliestResetAtMs,
				allBlockedModelScoped,
			};
		}

		return { earliestResetAtMs, allBlockedModelScoped };
	}

	async #evaluateProfileHealth(
		profile: AccountProfile,
		request: RouteRequest,
		nowMs: number,
	): Promise<ProfileHealthEvaluation> {
		if (!profile.enabled) {
			return {
				hardBlocked: true,
				tosBlocked: false,
				softReserveHit: false,
				halfOpenScopes: [],
				reason: "profile disabled",
			};
		}

		// 1. Policy adapters (evaluateCandidate + monthly budget gate).
		for (const adapter of this.#policyAdapters) {
			if (adapter.evaluateCandidate) {
				const verdict = adapter.evaluateCandidate(profile, request);
				if (!verdict.allowed) {
					return {
						hardBlocked: true,
						tosBlocked: false,
						softReserveHit: false,
						halfOpenScopes: [],
						reason: verdict.reason ?? `denied by policy adapter "${adapter.name}"`,
					};
				}
			}

			if (profile.billingClass === "metered" && adapter.isWithinMonthlyBudget) {
				const withinBudget = await adapter.isWithinMonthlyBudget(profile);
				if (!withinBudget) {
					return {
						hardBlocked: true,
						tosBlocked: false,
						softReserveHit: false,
						halfOpenScopes: [],
						reason: `monthly budget exceeded (${adapter.name})`,
					};
				}
			}
		}

		// 2. Cooldown & auth state checks (auth -> model:<id> -> counter:<family>).
		const authEntry = this.#cooldowns.get(cooldownKey(profile.id, "auth"));
		if (authEntry && authEntry.state === "auth_required") {
			const tosBlocked = isTosEntry(authEntry);
			return {
				hardBlocked: true,
				tosBlocked,
				softReserveHit: false,
				halfOpenScopes: [],
				reason: authEntry.reason ?? "authentication required",
			};
		}

		const halfOpenScopes: CooldownScope[] = [];
		const familyScope: CooldownScope = `counter:${request.modelFamily}`;
		const familyEntry = this.#cooldowns.get(cooldownKey(profile.id, familyScope));
		const familyHardBlocked = Boolean(
			familyEntry &&
				(familyEntry.state === "auth_required" ||
					(familyEntry.state === "cooldown_timed" &&
						familyEntry.untilMs !== undefined &&
						familyEntry.untilMs > nowMs)),
		);
		const scopesToCheck: CooldownScope[] = [`model:${request.modelId}`, familyScope];

		for (const scope of scopesToCheck) {
			const entry = this.#cooldowns.get(cooldownKey(profile.id, scope));
			if (!entry) continue;

			if (entry.state === "auth_required") {
				return {
					hardBlocked: true,
					tosBlocked: isTosEntry(entry),
					softReserveHit: false,
					halfOpenScopes: [],
					reason: entry.reason ?? `blocked on ${scope}`,
				};
			}

			if (entry.state === "cooldown_timed") {
				if (entry.untilMs !== undefined && entry.untilMs > nowMs) {
					return {
						hardBlocked: true,
						tosBlocked: false,
						softReserveHit: false,
						halfOpenScopes: [],
						reason: entry.reason ?? `cooldown active on ${scope}`,
						resetAtMs: entry.untilMs,
						modelScopedBlocked: scope.startsWith("model:") && !familyHardBlocked,
					};
				}
				entry.state = "half_open";
				entry.halfOpenProbeInFlight = false;
				entry.halfOpenProbeStartedAtMs = undefined;
				entry.updatedAtMs = nowMs;
			}

			if (entry.state === "half_open") {
				if (entry.halfOpenProbeInFlight) {
					const startedAt = entry.halfOpenProbeStartedAtMs ?? entry.updatedAtMs;
					if (nowMs - startedAt >= this.#halfOpenProbeTtlMs) {
						this.#logger?.warn("Half-open probe TTL expired; releasing stale probe lock", {
							profileId: entry.profileId,
							scope: entry.scope,
							elapsedMs: nowMs - startedAt,
							ttlMs: this.#halfOpenProbeTtlMs,
						});
						entry.halfOpenProbeInFlight = false;
						entry.halfOpenProbeStartedAtMs = undefined;
						entry.updatedAtMs = nowMs;
					} else {
						return {
							hardBlocked: true,
							tosBlocked: false,
							softReserveHit: false,
							halfOpenScopes: [],
							reason: `half-open probe already in flight on ${scope}`,
							resetAtMs: startedAt + this.#halfOpenProbeTtlMs,
							modelScopedBlocked: scope.startsWith("model:") && !familyHardBlocked,
						};
					}
				}
				halfOpenScopes.push(scope);
			}
		}

		// 3. Cached quota snapshot checks (hard exhaustion at 0% + soft reservePct with hysteresis).
		const snapshot = this.#usageService?.getCached(profile.id);
		if (snapshot && profile.kind === "agy-acp") {
			const familyBuckets = getFamilyBuckets(snapshot, request.modelFamily);
			if (familyBuckets.length > 0) {
				let minRemaining = 1;
				let exhaustedResetAtMs: number | undefined;
				let lowResetAtMs: number | undefined;

				for (const bucket of familyBuckets) {
					if (bucket.remainingFraction < minRemaining) {
						minRemaining = bucket.remainingFraction;
					}
					if (bucket.remainingFraction <= RESERVE_EPSILON) {
						exhaustedResetAtMs = maxDefined(exhaustedResetAtMs, bucket.resetsAtMs);
					}
				}

				if (minRemaining <= RESERVE_EPSILON) {
					return {
						hardBlocked: true,
						tosBlocked: false,
						softReserveHit: false,
						halfOpenScopes: [],
						reason: `quota exhausted on counter:${request.modelFamily}`,
						resetAtMs: exhaustedResetAtMs,
					};
				}

				const reservePct = profile.reservePct;
				if (reservePct !== undefined && reservePct > 0) {
					const rKey = reserveKey(profile.id, request.modelFamily);
					const reclaimPct = profile.reclaimAbovePct ?? reservePct;
					const minPct = minRemaining * 100;
					const wasInSoftReserve = this.#softReserveActive.has(rKey);

					let inSoftReserve = false;
					if (minPct <= reservePct + RESERVE_EPSILON) {
						this.#softReserveActive.add(rKey);
						inSoftReserve = true;
					} else if (wasInSoftReserve && minPct <= reclaimPct + RESERVE_EPSILON) {
						inSoftReserve = true;
					} else if (wasInSoftReserve) {
						this.#softReserveActive.delete(rKey);
					}

					if (inSoftReserve) {
						for (const bucket of familyBuckets) {
							if (bucket.remainingFraction * 100 <= reclaimPct + RESERVE_EPSILON) {
								lowResetAtMs = minDefined(lowResetAtMs, bucket.resetsAtMs);
							}
						}
						return {
							hardBlocked: false,
							tosBlocked: false,
							softReserveHit: true,
							halfOpenScopes,
							reason: `soft reserve (${reservePct}%) reached on counter:${request.modelFamily}`,
							resetAtMs: lowResetAtMs,
						};
					}
				}
			}
		}

		return {
			hardBlocked: false,
			tosBlocked: false,
			softReserveHit: false,
			halfOpenScopes,
		};
	}

	#finalizeSelection(params: {
		profile: AccountProfile;
		request: RouteRequest;
		reason: RouteDecision["reason"];
		matchedRuleId?: string;
		overflowFrom?: string;
		overflowReason?: string;
		primaryResetAtMs?: number;
		notifyUser: boolean;
		halfOpenScopes: CooldownScope[];
		preserveExplicitPin?: boolean;
	}): RouteOutcome {
		const nowMs = this.#clock.now();

		// Claim at most 1 half-open probe on selected profile.
		for (const scope of params.halfOpenScopes) {
			const entry = this.#cooldowns.get(cooldownKey(params.profile.id, scope));
			if (entry && entry.state === "half_open") {
				entry.halfOpenProbeInFlight = true;
				entry.halfOpenProbeStartedAtMs = nowMs;
				entry.updatedAtMs = nowMs;
			}
		}

		const profileHash = hashProfilePin(this.#providerId, params.profile.id);

		// Maintain sticky binding for session continuity (preserving explicit pins).
		if (params.request.sessionId) {
			const existing = this.#sessionPins.get(params.request.sessionId);
			if (params.preserveExplicitPin && existing?.explicit && existing.profileId === params.profile.id) {
				existing.lastUsedAtMs = nowMs;
			} else if (!params.preserveExplicitPin) {
				this.#unpinnedSessions.delete(params.request.sessionId);
				this.#sessionPins.set(params.request.sessionId, {
					sessionId: params.request.sessionId,
					profileId: params.profile.id,
					profileHash,
					explicit: false,
					pinGeneration: existing?.pinGeneration ?? crypto.randomUUID(),
					lastUsedAtMs: nowMs,
				});
			}
		}

		const decision: RouteDecision = {
			profile: structuredClone(params.profile),
			profileHash,
			reason: params.reason,
			notifyUser: params.notifyUser,
		};
		if (params.matchedRuleId !== undefined) decision.matchedRuleId = params.matchedRuleId;
		if (params.overflowFrom !== undefined) decision.overflowFrom = params.overflowFrom;
		if (params.overflowReason !== undefined) decision.overflowReason = params.overflowReason;
		if (params.primaryResetAtMs !== undefined) decision.primaryResetAtMs = params.primaryResetAtMs;

		for (const adapter of this.#policyAdapters) {
			adapter.onRouteSelected?.(decision, params.request);
		}

		return {
			ok: true,
			...decision,
		};
	}

	#matchRule(config: ProfilesConfigFile, request: RouteRequest): RoutingRule | undefined {
		let bestRule: RoutingRule | undefined;
		let bestRank: RuleSpecificityRank | undefined;

		for (let idx = 0; idx < config.rules.length; idx += 1) {
			const rule = config.rules[idx];
			if (!rule) continue;
			const rank = evaluateRuleMatch(rule, request, idx);
			if (!rank) continue;

			if (!bestRank || compareSpecificityRank(rank, bestRank) > 0) {
				bestRule = rule;
				bestRank = rank;
			}
		}

		return bestRule;
	}

	#advanceExpiredCooldowns(nowMs: number): void {
		for (const entry of this.#cooldowns.values()) {
			if (entry.state === "cooldown_timed" && entry.untilMs !== undefined && nowMs >= entry.untilMs) {
				entry.state = "half_open";
				entry.halfOpenProbeInFlight = false;
				entry.halfOpenProbeStartedAtMs = undefined;
				entry.updatedAtMs = nowMs;
			} else if (entry.state === "half_open" && entry.halfOpenProbeInFlight) {
				const startedAt = entry.halfOpenProbeStartedAtMs ?? entry.updatedAtMs;
				if (nowMs - startedAt >= this.#halfOpenProbeTtlMs) {
					this.#logger?.warn("Half-open probe TTL expired; releasing stale probe lock", {
						profileId: entry.profileId,
						scope: entry.scope,
						elapsedMs: nowMs - startedAt,
						ttlMs: this.#halfOpenProbeTtlMs,
					});
					entry.halfOpenProbeInFlight = false;
					entry.halfOpenProbeStartedAtMs = undefined;
					entry.updatedAtMs = nowMs;
				}
			}
		}
	}

	#releaseHalfOpenProbe(profileId: string, modelFamily: ModelFamily, modelId?: string): void {
		const scopes: CooldownScope[] = [`counter:${modelFamily}`];
		if (modelId) scopes.push(`model:${modelId}`);

		for (const scope of scopes) {
			const entry = this.#cooldowns.get(cooldownKey(profileId, scope));
			if (entry && entry.state === "half_open" && entry.halfOpenProbeInFlight) {
				entry.halfOpenProbeInFlight = false;
				entry.halfOpenProbeStartedAtMs = undefined;
				entry.updatedAtMs = this.#clock.now();
			}
		}
	}

	#computeBackoffWithJitterMs(consecutiveErrors: number): number {
		const stepIdx = Math.max(0, Math.min(BACKOFF_STEPS_MS.length - 1, consecutiveErrors - 1));
		const baseMs = BACKOFF_STEPS_MS[stepIdx] ?? MAX_BACKOFF_MS;
		// ±15% jitter, strictly clamped within [30s, 300s].
		const rand = Math.max(0, Math.min(1, this.#random()));
		const jitterFactor = 0.85 + rand * 0.3;
		return Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, Math.round(baseMs * jitterFactor)));
	}

	#findCachedQuotaResetMs(profileId: string, modelFamily: ModelFamily, nowMs: number): number | undefined {
		const snapshot = this.#usageService?.getCached(profileId);
		if (!snapshot) return undefined;

		const buckets = getFamilyBuckets(snapshot, modelFamily);
		if (buckets.length === 0) return undefined;

		let exhaustedReset: number | undefined;
		for (const bucket of buckets) {
			if (bucket.remainingFraction <= RESERVE_EPSILON && bucket.resetsAtMs !== undefined && bucket.resetsAtMs > nowMs) {
				exhaustedReset = maxDefined(exhaustedReset, bucket.resetsAtMs);
			}
		}
		if (exhaustedReset !== undefined) return exhaustedReset;

		// If cache is slightly stale (non-zero remaining), prefer the 5h bucket's reset hint if in future.
		const shortBucket = snapshot.buckets[`${modelFamily}-5h`];
		if (shortBucket?.resetsAtMs !== undefined && shortBucket.resetsAtMs > nowMs) {
			return shortBucket.resetsAtMs;
		}
		return undefined;
	}

	#mergeCooldownLongestWins(key: string, incoming: TrackedCooldownEntry): void {
		const existing = this.#cooldowns.get(key);
		if (!existing) {
			this.#cooldowns.set(key, incoming);
			return;
		}

		if (existing.state === "auth_required" || incoming.state === "auth_required") {
			const preferExistingTos = isTosEntry(existing) && !isTosEntry(incoming);
			const reason = preferExistingTos ? existing.reason : (incoming.reason ?? existing.reason);
			this.#cooldowns.set(key, {
				profileId: existing.profileId,
				scope: existing.scope,
				state: "auth_required",
				consecutiveErrors: Math.max(existing.consecutiveErrors, incoming.consecutiveErrors),
				reason,
				updatedAtMs: Math.max(existing.updatedAtMs, incoming.updatedAtMs),
				halfOpenProbeInFlight: false,
			});
			return;
		}

		if (existing.state === "healthy" && existing.updatedAtMs > incoming.updatedAtMs) {
			return;
		}
		if (incoming.state === "healthy" && incoming.updatedAtMs > existing.updatedAtMs) {
			this.#cooldowns.set(key, {
				profileId: existing.profileId,
				scope: existing.scope,
				state: "healthy",
				consecutiveErrors: 0,
				updatedAtMs: incoming.updatedAtMs,
				halfOpenProbeInFlight: false,
			});
			return;
		}

		const maxUntil = maxDefined(existing.untilMs, incoming.untilMs);
		const useCooldownTimed = existing.state === "cooldown_timed" || incoming.state === "cooldown_timed";
		const keepProbe = !useCooldownTimed && existing.halfOpenProbeInFlight === true;
		this.#cooldowns.set(key, {
			profileId: existing.profileId,
			scope: existing.scope,
			state: useCooldownTimed ? "cooldown_timed" : incoming.state,
			untilMs: maxUntil,
			consecutiveErrors: Math.max(existing.consecutiveErrors, incoming.consecutiveErrors),
			reason: (incoming.untilMs ?? 0) >= (existing.untilMs ?? 0) ? (incoming.reason ?? existing.reason) : existing.reason,
			updatedAtMs: Math.max(existing.updatedAtMs, incoming.updatedAtMs),
			halfOpenProbeInFlight: keepProbe,
			...(keepProbe && existing.halfOpenProbeStartedAtMs !== undefined
				? { halfOpenProbeStartedAtMs: existing.halfOpenProbeStartedAtMs }
				: {}),
		});
	}
}

// ============================================================================
// Private Pure Helpers (Specificity, Globs, Formatting)
// ============================================================================

interface RuleSpecificityRank {
	projectRootLen: number;
	hasWorkspaceGlob: number;
	roleAndDepthScore: number;
	hasModelFamily: number;
	ruleIndex: number;
}

function evaluateRuleMatch(
	rule: RoutingRule,
	request: RouteRequest,
	ruleIndex: number,
): RuleSpecificityRank | undefined {
	const match = rule.match;
	let projectRootLen = 0;
	let hasWorkspaceGlob = 0;
	let roleAndDepthScore = 0;
	let hasModelFamily = 0;

	if (match.projectRoot !== undefined) {
		if (!request.cwd) return undefined;
		const normRoot = path.resolve(match.projectRoot);
		const normCwd = path.resolve(request.cwd);
		const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
		if (normCwd !== normRoot && !normCwd.startsWith(prefix)) {
			return undefined;
		}
		projectRootLen = normRoot.length;
	}

	if (match.workspaceGlob !== undefined) {
		if (!request.cwd) return undefined;
		if (!matchWorkspaceGlob(request.cwd, match.workspaceGlob)) {
			return undefined;
		}
		hasWorkspaceGlob = 1;
	}

	if (match.agentRole !== undefined) {
		if (!request.agentRole) return undefined;
		if (request.agentRole.trim().toLowerCase() !== match.agentRole.trim().toLowerCase()) {
			return undefined;
		}
		roleAndDepthScore += 2;
	}

	if (match.taskDepth !== undefined) {
		const depth = request.taskDepth ?? 0;
		if (match.taskDepth === "foreground") {
			if (depth !== 0) return undefined;
		} else if (match.taskDepth === "subagent") {
			if (depth <= 0) return undefined;
		} else if (depth !== match.taskDepth) {
			return undefined;
		}
		roleAndDepthScore += 1;
	}

	if (match.modelFamily !== undefined) {
		if (request.modelFamily !== match.modelFamily) {
			return undefined;
		}
		hasModelFamily = 1;
	}

	return {
		projectRootLen,
		hasWorkspaceGlob,
		roleAndDepthScore,
		hasModelFamily,
		ruleIndex,
	};
}

function compareSpecificityRank(a: RuleSpecificityRank, b: RuleSpecificityRank): number {
	const aHasRoot = a.projectRootLen > 0 ? 1 : 0;
	const bHasRoot = b.projectRootLen > 0 ? 1 : 0;
	if (aHasRoot !== bHasRoot) return aHasRoot - bHasRoot;
	if (a.projectRootLen !== b.projectRootLen) return a.projectRootLen - b.projectRootLen;
	if (a.hasWorkspaceGlob !== b.hasWorkspaceGlob) return a.hasWorkspaceGlob - b.hasWorkspaceGlob;
	if (a.roleAndDepthScore !== b.roleAndDepthScore) return a.roleAndDepthScore - b.roleAndDepthScore;
	if (a.hasModelFamily !== b.hasModelFamily) return a.hasModelFamily - b.hasModelFamily;
	// Earlier rule in declaration order wins ties.
	return b.ruleIndex - a.ruleIndex;
}

function matchWorkspaceGlob(cwd: string, pattern: string): boolean {
	const normCwd = path.resolve(cwd).replace(/\\/g, "/");
	const normPattern = pattern.replace(/\\/g, "/");
	const regex = globToRegExp(normPattern);
	return regex.test(normCwd);
}

function globToRegExp(pattern: string): RegExp {
	let out = "^";
	let i = 0;

	while (i < pattern.length) {
		const ch = pattern[i];
		if (ch === "*") {
			if (pattern[i + 1] === "*") {
				if (pattern[i + 2] === "/") {
					out += "(?:.*/)?";
					i += 3;
					continue;
				}
				out += ".*";
				i += 2;
				continue;
			}
			out += "[^/]*";
			i += 1;
			continue;
		}
		if (ch === "/" && pattern.slice(i) === "/**") {
			out += "(?:/.*)?";
			i += 3;
			continue;
		}
		if (ch === "?") {
			out += "[^/]";
			i += 1;
			continue;
		}
		if (ch !== undefined && /[.+^${}()|[\]\\]/.test(ch)) {
			out += `\\${ch}`;
		} else {
			out += ch ?? "";
		}
		i += 1;
	}

	out += "$";
	return new RegExp(out);
}

function getFamilyBuckets(snapshot: QuotaSnapshot, family: ModelFamily): QuotaBucket[] {
	const buckets: QuotaBucket[] = [];
	const shortBucket = snapshot.buckets[`${family}-5h`];
	const weeklyBucket = snapshot.buckets[`${family}-weekly`];
	if (shortBucket) buckets.push(shortBucket);
	if (weeklyBucket) buckets.push(weeklyBucket);
	return buckets;
}

function cooldownKey(profileId: string, scope: CooldownScope): string {
	return `${profileId}\0${scope}`;
}

function reserveKey(profileId: string, family: ModelFamily): string {
	return `${profileId}\0${family}`;
}

function isTosEntry(entry: CooldownEntry): boolean {
	return entry.reason?.startsWith(TOS_REASON_PREFIX) === true;
}

function mergePersistedCooldown(disk: CooldownEntry, local: CooldownEntry): CooldownEntry {
	if (disk.state === "auth_required" || local.state === "auth_required") {
		const preferDiskTos = isTosEntry(disk) && !isTosEntry(local);
		const reason = preferDiskTos ? disk.reason : (local.reason ?? disk.reason);
		const merged: CooldownEntry = {
			profileId: local.profileId,
			scope: local.scope,
			state: "auth_required",
			consecutiveErrors: Math.max(disk.consecutiveErrors, local.consecutiveErrors),
			updatedAtMs: Math.max(disk.updatedAtMs, local.updatedAtMs),
			halfOpenProbeInFlight: false,
		};
		if (reason !== undefined) merged.reason = reason;
		return merged;
	}

	if (local.state === "healthy" && local.updatedAtMs > disk.updatedAtMs) {
		return { ...local, halfOpenProbeInFlight: false };
	}
	if (disk.state === "healthy" && disk.updatedAtMs > local.updatedAtMs) {
		return { ...disk, halfOpenProbeInFlight: false };
	}

	const maxUntil = maxDefined(disk.untilMs, local.untilMs);
	const useCooldownTimed = disk.state === "cooldown_timed" || local.state === "cooldown_timed";
	const reason = (local.untilMs ?? 0) >= (disk.untilMs ?? 0) ? (local.reason ?? disk.reason) : disk.reason;
	const merged: CooldownEntry = {
		profileId: local.profileId,
		scope: local.scope,
		state: useCooldownTimed ? "cooldown_timed" : local.state,
		consecutiveErrors: Math.max(disk.consecutiveErrors, local.consecutiveErrors),
		updatedAtMs: Math.max(disk.updatedAtMs, local.updatedAtMs),
		halfOpenProbeInFlight: false,
	};
	if (maxUntil !== undefined) merged.untilMs = maxUntil;
	if (reason !== undefined) merged.reason = reason;
	return merged;
}

function sanitizeReason(text: string): string {
	return redactSecrets(text).replace(EMAIL_RE, "<redacted-email>").trim();
}

function minDefined(a: number | undefined, b: number | undefined): number | undefined {
	if (a === undefined) return b;
	if (b === undefined) return a;
	return Math.min(a, b);
}

function maxDefined(a: number | undefined, b: number | undefined): number | undefined {
	if (a === undefined) return b;
	if (b === undefined) return a;
	return Math.max(a, b);
}

function formatUnavailableMessage(
	prefix: string,
	reason: string | undefined,
	resetAtMs: number | undefined,
	nowMs: number,
): string {
	const reasonPart = reason ? ` (${reason})` : "";
	if (resetAtMs !== undefined && resetAtMs > nowMs) {
		const etaSec = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
		return `${prefix}${reasonPart}. Earliest reset in ${etaSec}s (${new Date(resetAtMs).toISOString()}).`;
	}
	return `${prefix}${reasonPart}.`;
}
