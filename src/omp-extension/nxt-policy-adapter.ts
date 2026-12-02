/**
 * Optional local policy adapter for NXT environments (`billing-policy.json` and
 * `subagent-model-policy.json`).
 *
 * Strictly zero coupling for upstream OMP users: auto-loaded ONLY when
 * `~/.omp/agent/billing-policy.json` exists AND `OMP_ANTIGRAVITY_NXT_POLICY !== "0"`.
 * Never reads, logs, or stores secrets, credentials, or user emails.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	AccountProfile,
	BridgeLogger,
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

export interface NxtPolicyAdapterOptions {
	providerId: string;
	billingPolicyPath?: string;
	subagentPolicyPath?: string;
	/** Pre-loaded policy documents for deterministic headless testing. */
	billingPolicy?: NxtBillingPolicyDocument | null;
	subagentPolicy?: NxtSubagentModelPolicyDocument | null;
	/** Optional monthly spend lookup (USD) for metered profiles with budgets. */
	getMonthlySpendUsd?: (profileId: string) => Promise<number> | number;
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
	logger?: BridgeLogger;
}

const DEFAULT_AGENT_DIR = (): string => path.join(os.homedir(), ".omp", "agent");

export function resolveDefaultBillingPolicyPath(): string {
	return path.join(DEFAULT_AGENT_DIR(), "billing-policy.json");
}

export function resolveDefaultSubagentPolicyPath(): string {
	return path.join(DEFAULT_AGENT_DIR(), "subagent-model-policy.json");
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
 * Optional `RouterPolicyAdapter` enforcing NXT billing-class separation and
 * subagent (`taskDepth > 0`) foreground-protection rules.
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
	readonly #logger?: BridgeLogger;

	constructor(options: NxtPolicyAdapterOptions) {
		this.#providerId = options.providerId.trim().toLowerCase();
		this.#getMonthlySpendUsd = options.getMonthlySpendUsd;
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
		if (!this.#getMonthlySpendUsd) return true;

		const spent = await this.#getMonthlySpendUsd(profile.id);
		return Number.isFinite(spent) && spent < profile.monthlyBudgetUsd;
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
		logger: options.logger,
	});
}
