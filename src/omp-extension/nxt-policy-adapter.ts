/**
 * Optional local policy adapter for NXT environments (`billing-policy.json` and
 * `subagent-model-policy.json`) plus zero-PII metered monthly spend tracking.
 *
 * Strictly zero coupling for upstream OMP users: auto-loaded ONLY when
 * `~/.omp/agent/billing-policy.json` exists AND `OMP_ANTIGRAVITY_NXT_POLICY !== "0"`.
 * Never reads, logs, or stores secrets, credentials, or user emails.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withSyncFileLock } from "../core/session-store.ts";
import type {
	AccountProfile,
	BillingClass,
	BridgeLogger,
	Clock,
	RouteDecision,
	RouteRequest,
	RouterPolicyAdapter,
} from "../core/types.ts";

export interface NxtBillingPolicyDocument {
	schema?: string;
	subscriptionProviders?: string[];
	meteredProviders?: string[];
}

export interface NxtSubagentModelPolicyDocument {
	schema?: string;
	proibidos?: string[];
	forbiddenModels?: string[];
	foregroundProfileIds?: string[];
	protectForegroundProfiles?: boolean;
}

export interface MeteredSpendTrackerOptions {
	/** Optional zero-PII JSON file path (`0600`) for cross-process monthly spend persistence. */
	filePath?: string;
	clock?: Clock;
	logger?: BridgeLogger;
	/** Maximum number of monthly buckets retained on disk (default 12). */
	maxMonths?: number;
}

interface PersistedMeteredSpendFile {
	version: 1;
	months: Record<string, Record<string, number>>;
}

export interface NxtPolicyAdapterOptions {
	providerId: string;
	billingPolicyPath?: string;
	subagentPolicyPath?: string;
	/** Pre-loaded policy documents for deterministic headless testing. */
	billingPolicy?: NxtBillingPolicyDocument | null;
	subagentPolicy?: NxtSubagentModelPolicyDocument | null;
	/** Optional monthly spend lookup (USD) for metered profiles with budgets. */
	getMonthlySpendUsd?: (profileId: string) => Promise<number> | number;
	/** Optional shared zero-PII metered spend tracker (used when `getMonthlySpendUsd` is omitted). */
	spendTracker?: MeteredSpendTracker;
	/** Optional file path for an internal `MeteredSpendTracker` when `spendTracker` is omitted. */
	spendFilePath?: string;
	clock?: Clock;
	/** Optional list of foreground-only profile IDs protected from subagents (taskDepth > 0). */
	foregroundProfileIds?: readonly string[];
	logger?: BridgeLogger;
}

export interface TryLoadNxtPolicyOptions {
	providerId: string;
	env?: Record<string, string | undefined>;
	billingPolicyPath?: string;
	subagentPolicyPath?: string;
	getMonthlySpendUsd?: (profileId: string) => Promise<number> | number;
	spendTracker?: MeteredSpendTracker;
	spendFilePath?: string;
	clock?: Clock;
	logger?: BridgeLogger;
}

const DEFAULT_AGENT_DIR = (): string => path.join(os.homedir(), ".omp", "agent");
const DEFAULT_CLOCK: Clock = { now: () => Date.now() };
const DEFAULT_MAX_RETAINED_MONTHS = 12;
const MONTH_KEY_RE = /^\d{4}-\d{2}$/;
const SAFE_PROFILE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export function resolveDefaultBillingPolicyPath(): string {
	return path.join(DEFAULT_AGENT_DIR(), "billing-policy.json");
}

export function resolveDefaultSubagentPolicyPath(): string {
	return path.join(DEFAULT_AGENT_DIR(), "subagent-model-policy.json");
}

function formatUtcMonthKey(timestampMs: number): string {
	const safeMs = Number.isFinite(timestampMs) ? timestampMs : Date.now();
	const date = new Date(safeMs);
	const year = date.getUTCFullYear();
	const month = String(date.getUTCMonth() + 1).padStart(2, "0");
	return `${year}-${month}`;
}

function roundUsd(amount: number): number {
	return Math.round(amount * 1_000_000) / 1_000_000;
}

/**
 * Zero-PII in-memory + optional `0600` file-backed monthly spend accumulator
 * scoped by UTC `YYYY-MM` and `profileId`.
 *
 * Strictly returns `0` and never accumulates or writes disk state for
 * `subscription` profiles.
 */
export class MeteredSpendTracker {
	readonly #filePath: string | undefined;
	readonly #clock: Clock;
	readonly #logger: BridgeLogger | undefined;
	readonly #maxMonths: number;
	readonly #months = new Map<string, Map<string, number>>();
	#lastDiskSig: string | undefined;

	constructor(options: MeteredSpendTrackerOptions = {}) {
		this.#filePath = options.filePath ? path.resolve(options.filePath) : undefined;
		this.#clock = options.clock ?? DEFAULT_CLOCK;
		this.#logger = options.logger;
		this.#maxMonths =
			typeof options.maxMonths === "number" && Number.isFinite(options.maxMonths) && options.maxMonths >= 1
				? Math.trunc(options.maxMonths)
				: DEFAULT_MAX_RETAINED_MONTHS;
		if (this.#filePath) {
			this.#mergeDiskIfModified();
		}
	}

	get filePath(): string | undefined {
		return this.#filePath;
	}

	/** Current UTC `YYYY-MM` accounting bucket. */
	getCurrentMonthKey(): string {
		return formatUtcMonthKey(this.#clock.now());
	}

	/**
	 * Record metered USD spend for `profileId` in the current UTC `YYYY-MM` bucket.
	 * Strictly returns `0` without recording or writing to disk when `billingClass === "subscription"`.
	 */
	recordMeteredSpendUsd(
		profileId: string,
		usd: number,
		billingClass?: BillingClass,
	): number {
		if (billingClass === "subscription") {
			return 0;
		}
		const trimmedId = profileId.trim();
		if (!trimmedId || !SAFE_PROFILE_ID_RE.test(trimmedId)) {
			return 0;
		}
		if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) {
			return this.getMonthlySpendUsd(trimmedId, billingClass);
		}

		const monthKey = this.getCurrentMonthKey();
		const delta = roundUsd(usd);

		if (this.#filePath) {
			return this.#recordWithDiskPersistence(monthKey, trimmedId, delta);
		}

		const bucket = this.#getOrCreateMonthBucket(monthKey);
		const nextTotal = roundUsd((bucket.get(trimmedId) ?? 0) + delta);
		bucket.set(trimmedId, nextTotal);
		this.#pruneOldMonths(this.#months);
		return nextTotal;
	}

	/**
	 * Return accumulated metered USD spend for `profileId` in the current UTC `YYYY-MM`
	 * (or an explicit `monthKey`). Strictly returns `0` for `subscription` profiles.
	 */
	getMonthlySpendUsd(
		profileId: string,
		billingClass?: BillingClass,
		monthKey?: string,
	): number {
		if (billingClass === "subscription") {
			return 0;
		}
		const trimmedId = profileId.trim();
		if (!trimmedId) {
			return 0;
		}
		if (this.#filePath) {
			this.#mergeDiskIfModified();
		}
		const resolvedMonth =
			monthKey && MONTH_KEY_RE.test(monthKey) ? monthKey : this.getCurrentMonthKey();
		return this.#months.get(resolvedMonth)?.get(trimmedId) ?? 0;
	}

	#getOrCreateMonthBucket(monthKey: string): Map<string, number> {
		let bucket = this.#months.get(monthKey);
		if (!bucket) {
			bucket = new Map<string, number>();
			this.#months.set(monthKey, bucket);
		}
		return bucket;
	}

	#recordWithDiskPersistence(monthKey: string, profileId: string, delta: number): number {
		const filePath = this.#filePath!;
		const dir = path.dirname(filePath);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		try {
			fs.chmodSync(dir, 0o700);
		} catch {
			// Best-effort on filesystems without POSIX permissions.
		}

		const lockPath = `${filePath}.lock`;
		return withSyncFileLock(lockPath, () => {
			const { months: diskMonths } = this.#readDiskMonthsSync();
			const merged = new Map<string, Map<string, number>>();

			for (const [mKey, entries] of diskMonths.entries()) {
				merged.set(mKey, new Map(entries));
			}
			for (const [mKey, entries] of this.#months.entries()) {
				let target = merged.get(mKey);
				if (!target) {
					target = new Map<string, number>();
					merged.set(mKey, target);
				}
				for (const [pId, amount] of entries.entries()) {
					const existing = target.get(pId) ?? 0;
					if (amount > existing) {
						target.set(pId, amount);
					}
				}
			}

			let monthBucket = merged.get(monthKey);
			if (!monthBucket) {
				monthBucket = new Map<string, number>();
				merged.set(monthKey, monthBucket);
			}
			const nextTotal = roundUsd((monthBucket.get(profileId) ?? 0) + delta);
			monthBucket.set(profileId, nextTotal);
			this.#pruneOldMonths(merged);

			const monthsObj: Record<string, Record<string, number>> = {};
			const sortedMonthKeys = Array.from(merged.keys()).sort();
			for (const key of sortedMonthKeys) {
				const entries = merged.get(key);
				if (!entries || entries.size === 0) continue;
				const profileMap: Record<string, number> = {};
				for (const [pId, amount] of entries.entries()) {
					if (amount > 0) {
						profileMap[pId] = roundUsd(amount);
					}
				}
				if (Object.keys(profileMap).length > 0) {
					monthsObj[key] = profileMap;
				}
			}

			const payload: PersistedMeteredSpendFile = {
				version: 1,
				months: monthsObj,
			};
			const serialized = `${JSON.stringify(payload, null, 2)}\n`;
			const nonce = crypto.randomBytes(6).toString("hex");
			const tmpPath = `${filePath}.${process.pid}.${nonce}.tmp`;

			try {
				fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
				try {
					fs.chmodSync(tmpPath, 0o600);
				} catch {
					// Best-effort on non-POSIX filesystems.
				}
				fs.renameSync(tmpPath, filePath);
			} catch (err) {
				try {
					if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
				} catch {
					// Ignore temp cleanup failure.
				}
				throw err;
			}

			this.#months.clear();
			for (const [mKey, entries] of merged.entries()) {
				this.#months.set(mKey, new Map(entries));
			}
			this.#lastDiskSig = this.#statDiskSig();
			return nextTotal;
		});
	}

	#pruneOldMonths(target: Map<string, Map<string, number>>): void {
		if (target.size <= this.#maxMonths) return;
		const sorted = Array.from(target.keys()).sort();
		const toDrop = sorted.length - this.#maxMonths;
		for (let i = 0; i < toDrop; i++) {
			const key = sorted[i];
			if (key !== undefined) {
				target.delete(key);
			}
		}
	}

	#statDiskSig(): string | undefined {
		if (!this.#filePath) return undefined;
		try {
			const st = fs.statSync(this.#filePath);
			return `${st.ino}:${st.mtimeMs}:${st.size}`;
		} catch {
			return undefined;
		}
	}

	#mergeDiskIfModified(): void {
		const sig = this.#statDiskSig();
		if (!sig || sig === this.#lastDiskSig) return;
		const { months } = this.#readDiskMonthsSync();
		this.#lastDiskSig = sig;
		for (const [mKey, entries] of months.entries()) {
			const bucket = this.#getOrCreateMonthBucket(mKey);
			for (const [pId, amount] of entries.entries()) {
				const existing = bucket.get(pId) ?? 0;
				if (amount > existing) {
					bucket.set(pId, amount);
				}
			}
		}
		this.#pruneOldMonths(this.#months);
	}

	#readDiskMonthsSync(): { months: Map<string, Map<string, number>>; sig: string | undefined } {
		const months = new Map<string, Map<string, number>>();
		if (!this.#filePath) return { months, sig: undefined };
		const sig = this.#statDiskSig();
		if (!sig) return { months, sig: undefined };

		try {
			const raw = fs.readFileSync(this.#filePath, "utf8");
			const parsed: unknown = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				return { months, sig };
			}
			const root = parsed as Record<string, unknown>;
			const rawMonths = root.months;
			if (!rawMonths || typeof rawMonths !== "object" || Array.isArray(rawMonths)) {
				return { months, sig };
			}
			for (const [monthKey, rawBucket] of Object.entries(rawMonths as Record<string, unknown>)) {
				if (!MONTH_KEY_RE.test(monthKey)) continue;
				if (!rawBucket || typeof rawBucket !== "object" || Array.isArray(rawBucket)) continue;
				const bucket = new Map<string, number>();
				for (const [pId, rawVal] of Object.entries(rawBucket as Record<string, unknown>)) {
					if (!SAFE_PROFILE_ID_RE.test(pId)) continue;
					if (typeof rawVal === "number" && Number.isFinite(rawVal) && rawVal > 0) {
						bucket.set(pId, roundUsd(rawVal));
					}
				}
				if (bucket.size > 0) {
					months.set(monthKey, bucket);
				}
			}
		} catch (error) {
			this.#logger?.warn("Failed to read metered spend store; continuing with in-memory state", {
				error: error instanceof Error ? error.message : String(error),
			});
		}

		return { months, sig };
	}
}

/**
 * Safely parse only non-secret allowlist fields from `billing-policy.json`.
 * Secret maps (`meteredApiKeys`, `creditGrants`) are intentionally ignored.
 */
function readBillingPolicySafe(filePath: string, logger?: BridgeLogger): NxtBillingPolicyDocument | null {
	if (!fs.existsSync(filePath)) return null;
	try {
		const raw = fs.readFileSync(filePath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return null;
		}
		const obj = parsed as Record<string, unknown>;
		return {
			schema: typeof obj.schema === "string" ? obj.schema : undefined,
			subscriptionProviders: toStringList(obj.subscriptionProviders),
			meteredProviders: toStringList(obj.meteredProviders),
		};
	} catch (error) {
		logger?.warn("Failed to parse NXT billing policy; ignoring file", {
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

/** Safely parse only non-secret model/profile rules from `subagent-model-policy.json`. */
function readSubagentPolicySafe(filePath: string, logger?: BridgeLogger): NxtSubagentModelPolicyDocument | null {
	if (!fs.existsSync(filePath)) return null;
	try {
		const raw = fs.readFileSync(filePath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return null;
		}
		const obj = parsed as Record<string, unknown>;
		return {
			schema: typeof obj.schema === "string" ? obj.schema : undefined,
			proibidos: toStringList(obj.proibidos),
			forbiddenModels: toStringList(obj.forbiddenModels),
			foregroundProfileIds: toStringList(obj.foregroundProfileIds),
			protectForegroundProfiles: obj.protectForegroundProfiles === true,
		};
	} catch (error) {
		logger?.warn("Failed to parse NXT subagent policy; ignoring file", {
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

function toStringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const out: string[] = [];
	for (const entry of value) {
		if (typeof entry === "string" && entry.trim().length > 0) {
			out.push(entry.trim());
		}
	}
	return out;
}

/**
 * Optional `RouterPolicyAdapter` enforcing NXT billing-class separation,
 * subagent (`taskDepth > 0`) foreground-protection rules, and fail-closed
 * metered monthly budget caps.
 */
export class NxtPolicyAdapter implements RouterPolicyAdapter {
	readonly name = "nxt-policy-adapter";

	readonly #providerId: string;
	readonly #subscriptionProviders: ReadonlySet<string>;
	readonly #meteredProviders: ReadonlySet<string>;
	readonly #forbiddenSubagentModels: ReadonlySet<string>;
	readonly #foregroundProfileIds: ReadonlySet<string>;
	readonly #protectForegroundProfiles: boolean;
	readonly #getMonthlySpendUsd?: (profileId: string) => Promise<number> | number;
	readonly #spendTracker: MeteredSpendTracker;
	readonly #logger?: BridgeLogger;

	constructor(options: NxtPolicyAdapterOptions) {
		this.#providerId = options.providerId.trim().toLowerCase();
		this.#getMonthlySpendUsd = options.getMonthlySpendUsd;
		this.#spendTracker =
			options.spendTracker ??
			new MeteredSpendTracker({
				filePath: options.spendFilePath,
				clock: options.clock,
				logger: options.logger,
			});
		this.#logger = options.logger;

		const billing =
			options.billingPolicy !== undefined
				? options.billingPolicy
				: readBillingPolicySafe(
						options.billingPolicyPath ?? resolveDefaultBillingPolicyPath(),
						options.logger,
					);

		const subagent =
			options.subagentPolicy !== undefined
				? options.subagentPolicy
				: readSubagentPolicySafe(
						options.subagentPolicyPath ?? resolveDefaultSubagentPolicyPath(),
						options.logger,
					);

		this.#subscriptionProviders = new Set((billing?.subscriptionProviders ?? []).map(p => p.toLowerCase()));
		this.#meteredProviders = new Set((billing?.meteredProviders ?? []).map(p => p.toLowerCase()));

		const forbidden = new Set<string>();
		for (const item of subagent?.proibidos ?? []) {
			forbidden.add(item.toLowerCase());
		}
		for (const item of subagent?.forbiddenModels ?? []) {
			forbidden.add(item.toLowerCase());
		}
		this.#forbiddenSubagentModels = forbidden;

		const foreground = new Set<string>();
		for (const id of subagent?.foregroundProfileIds ?? []) {
			foreground.add(id.toLowerCase());
		}
		for (const id of options.foregroundProfileIds ?? []) {
			foreground.add(id.toLowerCase());
		}
		this.#foregroundProfileIds = foreground;
		this.#protectForegroundProfiles = subagent?.protectForegroundProfiles === true;
	}

	/**
	 * Record metered USD spend for `profileId` in the current `YYYY-MM` bucket.
	 * Strictly returns `0` for subscription profiles.
	 */
	recordMeteredSpendUsd(profileId: string, usd: number, billingClass?: BillingClass): number {
		return this.#spendTracker.recordMeteredSpendUsd(profileId, usd, billingClass);
	}

	/**
	 * Read accumulated metered USD spend for `profileId` in the current `YYYY-MM` bucket.
	 * Strictly returns `0` for subscription profiles.
	 */
	async getMonthlySpendUsd(profileId: string, billingClass?: BillingClass): Promise<number> {
		if (billingClass === "subscription") {
			return 0;
		}
		if (this.#getMonthlySpendUsd) {
			const value = await this.#getMonthlySpendUsd(profileId);
			return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : Number.POSITIVE_INFINITY;
		}
		return this.#spendTracker.getMonthlySpendUsd(profileId, billingClass);
	}

	/** Resolve whether the active provider is classified as subscription, metered, ambiguous, or unclassified. */
	getProviderBillingClass(): "subscription" | "metered" | "ambiguous" | "unclassified" {
		const exactSub = this.#subscriptionProviders.has(this.#providerId);
		const exactMetered = this.#meteredProviders.has(this.#providerId);
		if (exactSub && exactMetered) return "ambiguous";
		if (exactSub) return "subscription";
		if (exactMetered) return "metered";

		// Fallback alias matching for side-by-side testing provider id `antigravity-native`
		if (this.#providerId === "antigravity-native" || this.#providerId === "antigravity-acp") {
			const aliasSub =
				this.#subscriptionProviders.has("antigravity-cli") ||
				this.#subscriptionProviders.has("antigravity");
			const aliasMetered =
				this.#meteredProviders.has("antigravity-cli") ||
				this.#meteredProviders.has("antigravity");
			if (aliasSub && aliasMetered) return "ambiguous";
			if (aliasSub) return "subscription";
			if (aliasMetered) return "metered";
		}

		return "unclassified";
	}

	evaluateCandidate(
		profile: AccountProfile,
		request: RouteRequest,
	): { allowed: boolean; reason?: string } {
		const providerClass = this.getProviderBillingClass();

		if (providerClass === "ambiguous") {
			return {
				allowed: false,
				reason: `NXT billing policy lists "${this.#providerId}" in both subscriptionProviders and meteredProviders.`,
			};
		}

		if (providerClass === "subscription" && profile.billingClass === "metered") {
			return {
				allowed: false,
				reason: `NXT billing policy classifies "${this.#providerId}" as subscription-only; metered profile "${profile.id}" is blocked.`,
			};
		}

		if (providerClass === "metered" && profile.billingClass === "subscription") {
			return {
				allowed: false,
				reason: `NXT billing policy classifies "${this.#providerId}" as metered-only; subscription profile "${profile.id}" is blocked.`,
			};
		}

		const depth = request.taskDepth ?? 0;
		if (depth > 0) {
			if (this.#isModelForbiddenForSubagent(request.modelId)) {
				return {
					allowed: false,
					reason: `NXT subagent policy forbids model "${request.modelId}" at taskDepth=${depth}.`,
				};
			}

			if (this.#foregroundProfileIds.has(profile.id.toLowerCase())) {
				return {
					allowed: false,
					reason: `NXT subagent policy protects foreground profile "${profile.id}" at taskDepth=${depth}.`,
				};
			}

			if (
				this.#protectForegroundProfiles &&
				profile.billingClass === "subscription" &&
				profile.storage === "default" &&
				profile.priority === 0
			) {
				return {
					allowed: false,
					reason: `NXT subagent policy protects default foreground subscription profile "${profile.id}" at taskDepth=${depth}.`,
				};
			}
		}

		return { allowed: true };
	}

	async isWithinMonthlyBudget(profile: AccountProfile): Promise<boolean> {
		if (profile.billingClass !== "metered") return true;
		if (profile.monthlyBudgetUsd === undefined) return true;
		if (profile.monthlyBudgetUsd <= 0) return false;

		try {
			const spent = await this.getMonthlySpendUsd(profile.id, profile.billingClass);
			return Number.isFinite(spent) && spent < profile.monthlyBudgetUsd;
		} catch (error) {
			this.#logger?.warn("Failed to evaluate monthly spend budget; failing closed", {
				profileId: profile.id,
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	}

	onRouteSelected(decision: RouteDecision, request: RouteRequest): void {
		if (decision.reason === "overflow") {
			this.#logger?.info("NXT policy observed overflow route", {
				profileId: decision.profile.id,
				billingClass: decision.profile.billingClass,
				overflowFrom: decision.overflowFrom,
				taskDepth: request.taskDepth ?? 0,
			});
		}
	}

	#isModelForbiddenForSubagent(modelId: string): boolean {
		const normalized = modelId.trim().toLowerCase();
		if (!normalized) return false;
		const bareModel = normalized.includes("/") ? normalized.slice(normalized.lastIndexOf("/") + 1) : normalized;
		if (this.#forbiddenSubagentModels.has(normalized)) return true;
		if (this.#forbiddenSubagentModels.has(bareModel)) return true;
		if (this.#forbiddenSubagentModels.has(`${this.#providerId}/${bareModel}`)) return true;
		if (this.#forbiddenSubagentModels.has(`antigravity/${bareModel}`)) return true;
		if (this.#forbiddenSubagentModels.has(`antigravity-cli/${bareModel}`)) return true;
		return false;
	}
}

/**
 * Auto-load `NxtPolicyAdapter` ONLY if `billing-policy.json` exists AND
 * `OMP_ANTIGRAVITY_NXT_POLICY !== "0"`. Returns `undefined` for standard
 * upstream OMP installations.
 */
export function tryLoadNxtPolicyAdapter(options: TryLoadNxtPolicyOptions): NxtPolicyAdapter | undefined {
	const env = options.env ?? process.env;
	if (env.OMP_ANTIGRAVITY_NXT_POLICY === "0") {
		return undefined;
	}

	const billingPath = options.billingPolicyPath ?? resolveDefaultBillingPolicyPath();
	if (!fs.existsSync(billingPath)) {
		return undefined;
	}

	const subagentPath = options.subagentPolicyPath ?? resolveDefaultSubagentPolicyPath();
	return new NxtPolicyAdapter({
		providerId: options.providerId,
		billingPolicyPath: billingPath,
		subagentPolicyPath: subagentPath,
		getMonthlySpendUsd: options.getMonthlySpendUsd,
		spendTracker: options.spendTracker,
		spendFilePath: options.spendFilePath,
		clock: options.clock,
		logger: options.logger,
	});
}
