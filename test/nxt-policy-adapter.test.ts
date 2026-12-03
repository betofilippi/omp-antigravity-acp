import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AccountRouter } from "../src/core/account-router.ts";
import { ProfileStore } from "../src/core/profiles.ts";
import type { AccountProfile, Clock } from "../src/core/types.ts";
import { AgyUsageService } from "../src/core/usage.ts";
import {
	MeteredSpendTracker,
	NxtPolicyAdapter,
	tryLoadNxtPolicyAdapter,
} from "../src/omp-extension/nxt-policy-adapter.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && fs.existsSync(dir)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
});

const SUBSCRIPTION_PROFILE: AccountProfile = {
	id: "default",
	label: "Default Subscription",
	kind: "agy-acp",
	authMethod: "oauth-personal",
	billingClass: "subscription",
	storage: "default",
	priority: 0,
	reservePct: 15,
	maxInFlight: 4,
	enabled: true,
};

const METERED_PROFILE: AccountProfile = {
	id: "gemini-paygo",
	label: "Gemini API Key",
	kind: "gemini-api-key",
	authMethod: "gemini-api-key",
	billingClass: "metered",
	storage: "isolated",
	apiKeyEnvVar: "GEMINI_API_KEY",
	priority: 10,
	monthlyBudgetUsd: 25,
	enabled: true,
};

describe("MeteredSpendTracker (Zero-PII YYYY-MM Spend Accumulator)", () => {
	test("accumulates metered USD per UTC YYYY-MM, resets across month rollover, and strictly returns 0 for subscription profiles", () => {
		let nowMs = Date.parse("2026-12-15T12:00:00Z");
		const clock: Clock = { now: () => nowMs };
		const tracker = new MeteredSpendTracker({ clock });

		expect(tracker.getCurrentMonthKey()).toBe("2026-12");
		expect(tracker.getMonthlySpendUsd("gemini-paygo", "metered")).toBe(0);

		// Subscription profiles NEVER record or report non-zero spend
		expect(tracker.recordMeteredSpendUsd("default", 99.5, "subscription")).toBe(0);
		expect(tracker.getMonthlySpendUsd("default", "subscription")).toBe(0);

		// Metered profile accumulates within 2026-12
		expect(tracker.recordMeteredSpendUsd("gemini-paygo", 10.25, "metered")).toBe(10.25);
		expect(tracker.recordMeteredSpendUsd("gemini-paygo", 5.5, "metered")).toBe(15.75);
		expect(tracker.getMonthlySpendUsd("gemini-paygo", "metered")).toBe(15.75);

		// Non-positive or non-finite values are safely ignored
		expect(tracker.recordMeteredSpendUsd("gemini-paygo", -5, "metered")).toBe(15.75);
		expect(tracker.recordMeteredSpendUsd("gemini-paygo", Number.NaN, "metered")).toBe(15.75);

		// Month rollover starts a fresh 2027-01 bucket cleanly
		nowMs = Date.parse("2027-01-01T00:01:00Z");
		expect(tracker.getCurrentMonthKey()).toBe("2027-01");
		expect(tracker.getMonthlySpendUsd("gemini-paygo", "metered")).toBe(0);
		expect(tracker.recordMeteredSpendUsd("gemini-paygo", 2.1, "metered")).toBe(2.1);
		// Previous month remains queryable when requested explicitly
		expect(tracker.getMonthlySpendUsd("gemini-paygo", "metered", "2026-12")).toBe(15.75);
	});

	test("persists atomically with 0600 permissions, merges sibling processes, and never creates disk file for subscription profiles", () => {
		const tmpDir = makeTempDir("omp-agy-spend-");
		const spendPath = path.join(tmpDir, "metered-spend.json");
		const fixedClock: Clock = { now: () => Date.parse("2026-12-20T08:00:00Z") };

		const trackerA = new MeteredSpendTracker({ filePath: spendPath, clock: fixedClock });

		// Subscription spend must NOT create file on disk
		expect(trackerA.recordMeteredSpendUsd("default", 12, "subscription")).toBe(0);
		expect(fs.existsSync(spendPath)).toBe(false);

		// Metered spend writes 0600 zero-PII JSON
		expect(trackerA.recordMeteredSpendUsd("gemini-paygo", 8.5, "metered")).toBe(8.5);
		expect(fs.existsSync(spendPath)).toBe(true);
		const mode = fs.statSync(spendPath).mode & 0o777;
		expect(mode).toBe(0o600);

		// Sibling process reads persisted spend and adds more
		const trackerB = new MeteredSpendTracker({ filePath: spendPath, clock: fixedClock });
		expect(trackerB.getMonthlySpendUsd("gemini-paygo", "metered")).toBe(8.5);
		expect(trackerB.recordMeteredSpendUsd("gemini-paygo", 4.25, "metered")).toBe(12.75);

		// Original process observes sibling write automatically via mtime/size merge
		expect(trackerA.getMonthlySpendUsd("gemini-paygo", "metered")).toBe(12.75);
	});
});

describe("NxtPolicyAdapter Monthly Budget Cap Enforcement", () => {
	test("enforces fail-closed monthlyBudgetUsd caps via internal spend tracker and ignores subscription profiles", async () => {
		const tmpDir = makeTempDir("omp-agy-nxt-budget-");
		const spendPath = path.join(tmpDir, "metered-spend.json");
		const fixedClock: Clock = { now: () => Date.parse("2026-12-20T09:00:00Z") };

		const adapter = new NxtPolicyAdapter({
			providerId: "antigravity-native",
			billingPolicy: {
				schema: "nxt.billing-policy.v1",
				subscriptionProviders: [],
				meteredProviders: [],
			},
			subagentPolicy: null,
			spendFilePath: spendPath,
			clock: fixedClock,
		});

		// Under budget -> allowed
		expect(await adapter.isWithinMonthlyBudget(METERED_PROFILE)).toBe(true);
		adapter.recordMeteredSpendUsd("gemini-paygo", 20, "metered");
		expect(await adapter.getMonthlySpendUsd("gemini-paygo", "metered")).toBe(20);
		expect(await adapter.isWithinMonthlyBudget(METERED_PROFILE)).toBe(true);

		// Reaching budget cap ($25) -> fail-closed!
		adapter.recordMeteredSpendUsd("gemini-paygo", 5, "metered");
		expect(await adapter.getMonthlySpendUsd("gemini-paygo", "metered")).toBe(25);
		expect(await adapter.isWithinMonthlyBudget(METERED_PROFILE)).toBe(false);

		// Zero budget cap fails closed immediately
		expect(await adapter.isWithinMonthlyBudget({ ...METERED_PROFILE, monthlyBudgetUsd: 0 })).toBe(false);

		// Subscription profile ALWAYS stays within budget and reports $0 spend
		expect(adapter.recordMeteredSpendUsd("default", 100, "subscription")).toBe(0);
		expect(await adapter.getMonthlySpendUsd("default", "subscription")).toBe(0);
		expect(await adapter.isWithinMonthlyBudget(SUBSCRIPTION_PROFILE)).toBe(true);
	});

	test("fails closed when custom getMonthlySpendUsd throws or returns NaN", async () => {
		const throwingAdapter = new NxtPolicyAdapter({
			providerId: "antigravity-native",
			billingPolicy: null,
			subagentPolicy: null,
			getMonthlySpendUsd: () => {
				throw new Error("ledger unavailable");
			},
		});
		expect(await throwingAdapter.isWithinMonthlyBudget(METERED_PROFILE)).toBe(false);

		const nanAdapter = new NxtPolicyAdapter({
			providerId: "antigravity-native",
			billingPolicy: null,
			subagentPolicy: null,
			getMonthlySpendUsd: () => Number.NaN,
		});
		expect(await nanAdapter.isWithinMonthlyBudget(METERED_PROFILE)).toBe(false);
	});

	test("integrates with AccountRouter and tryLoadNxtPolicyAdapter to block over-budget metered overflow", async () => {
		const tmpDir = makeTempDir("omp-agy-nxt-router-");
		const billingPath = path.join(tmpDir, "billing-policy.json");
		fs.writeFileSync(
			billingPath,
			JSON.stringify({
				schema: "nxt.billing-policy.v1",
				subscriptionProviders: [],
				meteredProviders: [],
			}),
		);

		const fixedClock: Clock = { now: () => Date.parse("2026-12-20T10:00:00Z") };
		const tracker = new MeteredSpendTracker({
			filePath: path.join(tmpDir, "metered-spend.json"),
			clock: fixedClock,
		});

		const adapter = tryLoadNxtPolicyAdapter({
			providerId: "antigravity-native",
			billingPolicyPath: billingPath,
			subagentPolicyPath: path.join(tmpDir, "missing-subagent.json"),
			spendTracker: tracker,
			clock: fixedClock,
			env: {},
		});
		expect(adapter).toBeDefined();

		const profileStore = new ProfileStore({ rootDir: tmpDir, platform: "linux", env: { HOME: tmpDir }, clock: fixedClock });
		profileStore.upsertProfile(METERED_PROFILE);
		const cfg = profileStore.load();
		cfg.rules.push({
			id: "paid-overflow-rule",
			match: { modelFamily: "gemini" },
			profileId: "default",
			overflow: ["gemini-paygo"],
			allowPaidOverflow: true,
			notifyOnOverflow: true,
		});
		profileStore.save(cfg);

		const usageService = new AgyUsageService({ binaryPath: "agy", profileStore, clock: fixedClock });
		const router = new AccountRouter({
			profileStore,
			usageService,
			policyAdapters: [adapter!],
			providerId: "antigravity-native",
			clock: fixedClock,
		});

		// Cool down primary subscription profile
		router.recordError(
			"default",
			{
				kind: "quota_exhausted",
				status: 429,
				code: "RESOURCE_EXHAUSTED",
				message: "Quota exhausted",
				retryable: true,
				rotatable: true,
				resetsAtMs: fixedClock.now() + 3_600_000,
			},
			"gemini",
		);

		// While spend ($10) < budget ($25), overflow to gemini-paygo succeeds
		tracker.recordMeteredSpendUsd("gemini-paygo", 10, "metered");
		const first = await router.selectProfile({
			sessionId: "sess-budget-1",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(first.ok).toBe(true);
		if (first.ok) {
			expect(first.profile.id).toBe("gemini-paygo");
		}

		// Once spend hits $25, overflow to gemini-paygo fails closed!
		tracker.recordMeteredSpendUsd("gemini-paygo", 15, "metered");
		const second = await router.selectProfile({
			sessionId: "sess-budget-2",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(second.ok).toBe(false);
	});
});
