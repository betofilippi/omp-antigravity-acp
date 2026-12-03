import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AccountRouter } from "../src/core/account-router.ts";
import { classifyAgyError, hashProfilePin } from "../src/core/compliance.ts";
import { ProfileStore } from "../src/core/profiles.ts";
import type {
	AccountProfile,
	AgyCommandRunner,
	Clock,
	QuotaSnapshot,
	RouteDecision,
	RouterPolicyAdapter,
	RoutingRule,
	SubprocessResult,
} from "../src/core/types.ts";
import { AgyUsageService } from "../src/core/usage.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-router-"));
	tempDirs.push(dir);
	return dir;
}

function makeFakeClock(initialMs = 1_765_000_000_000): { clock: Clock; advance(ms: number): void; set(ms: number): void } {
	let nowMs = initialMs;
	return {
		clock: { now: () => nowMs },
		advance(ms: number) {
			nowMs += ms;
		},
		set(ms: number) {
			nowMs = ms;
		},
	};
}

function makeUsagePayload(buckets: {
	gemini5h?: number;
	geminiWeekly?: number;
	tp5h?: number;
	tpWeekly?: number;
	gemini5hReset?: string;
}): string {
	return JSON.stringify({
		status: "SUCCESS",
		command: {
			name: "usage",
			data: {
				groups: [
					{
						name: "Gemini Models",
						buckets: [
							{
								id: "gemini-5h",
								name: "5h",
								window: "5h",
								remaining_fraction: buckets.gemini5h ?? 0.8,
								reset_time: buckets.gemini5hReset ?? "2026-12-02T22:00:00Z",
							},
							{
								id: "gemini-weekly",
								name: "Weekly",
								window: "weekly",
								remaining_fraction: buckets.geminiWeekly ?? 0.85,
								reset_time: "2026-12-08T00:00:00Z",
							},
						],
					},
					{
						name: "Claude and GPT models",
						buckets: [
							{
								id: "3p-5h",
								name: "5h",
								window: "5h",
								remaining_fraction: buckets.tp5h ?? 0.9,
								reset_time: "1970-01-01T00:00:00Z",
							},
							{
								id: "3p-weekly",
								name: "Weekly",
								window: "weekly",
								remaining_fraction: buckets.tpWeekly ?? 0.95,
								reset_time: "2026-12-07T00:00:00Z",
							},
						],
					},
				],
			},
		},
	});
}

function setupProfiles(rootDir: string, clock: Clock, rules: RoutingRule[] = []): ProfileStore {
	const store = new ProfileStore({ rootDir, platform: "linux", clock });
	const config = store.load();
	const extraProfiles: AccountProfile[] = [
		{
			id: "work",
			label: "Work",
			kind: "agy-acp",
			authMethod: "oauth-business",
			billingClass: "subscription",
			storage: "isolated",
			priority: 1,
			reservePct: 15,
			reclaimAbovePct: 25,
			maxInFlight: 4,
			enabled: true,
		},
		{
			id: "personal",
			label: "Personal",
			kind: "agy-acp",
			authMethod: "oauth-personal",
			billingClass: "subscription",
			storage: "isolated",
			priority: 2,
			reservePct: 15,
			reclaimAbovePct: 25,
			maxInFlight: 4,
			enabled: true,
		},
		{
			id: "gemini-payg",
			label: "Gemini API Pay-as-you-go",
			kind: "gemini-api-key",
			authMethod: "gemini-api-key",
			billingClass: "metered",
			storage: "isolated",
			apiKeyEnvVar: "GEMINI_API_KEY",
			priority: 3,
			monthlyBudgetUsd: 50,
			enabled: true,
		},
	];
	config.profiles.push(...extraProfiles);
	config.rules = rules;
	store.save(config);
	return store;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && fs.existsSync(dir)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("AccountRouter", () => {
	test("sacred explicit pin always wins and fails closed with reset ETA rather than jumping", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = setupProfiles(rootDir, fakeClock.clock, [
			{
				id: "rule-work",
				match: { projectRoot: "/work/app" },
				profileId: "work",
				overflow: ["personal"],
			},
		]);
		const router = new AccountRouter({ profileStore: store, clock: fakeClock.clock, random: () => 0.5 });

		// Explicitly pin session to "work"
		const pin = router.pinSession("sess-1", "work");
		expect(pin.explicit).toBe(true);
		expect(pin.profileHash).toBe(hashProfilePin("antigravity-native", "work"));

		const okOutcome = await router.selectProfile({
			sessionId: "sess-1",
			cwd: "/other/dir",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(okOutcome.ok).toBe(true);
		if (okOutcome.ok) {
			expect(okOutcome.profile.id).toBe("work");
			expect(okOutcome.reason).toBe("explicit_pin");
		}

		// Put "work" into cooldown -> explicit pin MUST fail closed, NEVER jump to "personal"!
		const resetAt = fakeClock.clock.now() + 180_000;
		router.recordError(
			"work",
			{
				kind: "quota_exhausted",
				status: 429,
				code: "RESOURCE_EXHAUSTED",
				message: "Quota reached",
				retryable: true,
				rotatable: true,
				resetsAtMs: resetAt,
			},
			"gemini",
		);

		const failOutcome = await router.selectProfile({
			sessionId: "sess-1",
			cwd: "/work/app",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(failOutcome.ok).toBe(false);
		if (!failOutcome.ok) {
			expect(failOutcome.code).toBe("pinned_profile_unavailable");
			expect(failOutcome.profileId).toBe("work");
			expect(failOutcome.earliestResetAtMs).toBe(resetAt);
		}

		// After unpin, overflow cleanly selects "personal"
		expect(router.unpinSession("sess-1")).toBe(true);
		const afterUnpin = await router.selectProfile({
			sessionId: "sess-1",
			cwd: "/work/app",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(afterUnpin.ok).toBe(true);
		if (afterUnpin.ok) {
			expect(afterUnpin.profile.id).toBe("personal");
			expect(afterUnpin.reason).toBe("overflow");
			expect(afterUnpin.overflowFrom).toBe("work");
			expect(afterUnpin.notifyUser).toBe(true);
		}
	});

	test("sticky sessions stay on bound profile and transition only on hard block or soft reservePct + overflow", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = setupProfiles(rootDir, fakeClock.clock, [
			{
				id: "work-rule",
				match: { projectRoot: "/work/repo" },
				profileId: "work",
				overflow: ["personal"],
				notifyOnOverflow: true,
			},
		]);

		let workGemini5h = 0.7;
		const runner: AgyCommandRunner = {
			async exec(_bin, _args, options): Promise<SubprocessResult> {
				const isWork = options.env.HOME?.endsWith("/work");
				return {
					exitCode: 0,
					stdout: makeUsagePayload({ gemini5h: isWork ? workGemini5h : 0.9 }),
					stderr: "",
				};
			},
		};
		const usageService = new AgyUsageService({
			binaryPath: "/usr/bin/agy",
			profileStore: store,
			runner,
			clock: fakeClock.clock,
		});
		const router = new AccountRouter({ profileStore: store, usageService, clock: fakeClock.clock });

		// Initial turn binds sticky session to "work"
		const first = await router.selectProfile({
			sessionId: "sess-sticky",
			cwd: "/work/repo",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		expect(first.profile.id).toBe("work");
		expect(first.reason).toBe("rule_match");

		// Next turn stays sticky even from a different cwd
		const second = await router.selectProfile({
			sessionId: "sess-sticky",
			cwd: "/unrelated",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(second.ok).toBe(true);
		if (second.ok) {
			expect(second.profile.id).toBe("work");
			expect(second.reason).toBe("sticky_session");
		}

		// Drop "work" quota to 10% (below reservePct 15%) -> sticky transitions to explicit overflow "personal"
		workGemini5h = 0.1;
		await usageService.fetchProfileQuota(store.getProfile("work")!, { force: true });
		await usageService.fetchProfileQuota(store.getProfile("personal")!, { force: true });

		const overflowed = await router.selectProfile({
			sessionId: "sess-sticky",
			cwd: "/work/repo",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(overflowed.ok).toBe(true);
		if (overflowed.ok) {
			expect(overflowed.profile.id).toBe("personal");
			expect(overflowed.reason).toBe("overflow");
			expect(overflowed.overflowFrom).toBe("work");
			expect(overflowed.overflowReason).toBe("reserve_pct_reached");
			expect(overflowed.notifyUser).toBe(true);
		}

		// restoreStickyBinding resolves by SHA-256 profileHash on a fresh router instance
		const router2 = new AccountRouter({ profileStore: store, clock: fakeClock.clock });
		const restored = router2.restoreStickyBinding("sess-resumed", first.profileHash);
		expect(restored?.profileId).toBe("work");
		expect(restored?.explicit).toBe(false);
	});

	test("deterministic rule evaluation follows projectRoot -> workspaceGlob -> agentRole+taskDepth -> modelFamily -> default", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = setupProfiles(rootDir, fakeClock.clock, [
			// Intentionally declared in reverse specificity order to verify deterministic precedence
			{
				id: "r-family",
				match: { modelFamily: "3p" },
				profileId: "personal",
			},
			{
				id: "r-subagent",
				match: { agentRole: "worker", taskDepth: "subagent" },
				profileId: "personal",
			},
			{
				id: "r-glob",
				match: { workspaceGlob: "/work/client-*/**" },
				profileId: "work",
			},
			{
				id: "r-root",
				match: { projectRoot: "/work/client-a" },
				profileId: "default",
			},
		]);

		const router = new AccountRouter({ profileStore: store, clock: fakeClock.clock });

		// 1. projectRoot beats workspaceGlob, agentRole+taskDepth, and modelFamily
		const rootMatch = router.inspectEffectiveRule({
			cwd: "/work/client-a/packages/web",
			agentRole: "worker",
			taskDepth: 1,
			modelId: "claude-opus-5-5",
			modelFamily: "3p",
		});
		expect(rootMatch.matchedRule?.id).toBe("r-root");
		expect(rootMatch.primaryProfileId).toBe("default");

		// 2. workspaceGlob beats agentRole+taskDepth and modelFamily
		const globMatch = router.inspectEffectiveRule({
			cwd: "/work/client-b/src",
			agentRole: "worker",
			taskDepth: 1,
			modelId: "claude-opus-5-5",
			modelFamily: "3p",
		});
		expect(globMatch.matchedRule?.id).toBe("r-glob");
		expect(globMatch.primaryProfileId).toBe("work");

		// 3. agentRole+taskDepth beats modelFamily
		const subagentMatch = router.inspectEffectiveRule({
			cwd: "/other/dir",
			agentRole: "worker",
			taskDepth: 2,
			modelId: "claude-opus-5-5",
			modelFamily: "3p",
		});
		expect(subagentMatch.matchedRule?.id).toBe("r-subagent");
		expect(subagentMatch.primaryProfileId).toBe("personal");

		// 4. modelFamily beats default
		const familyMatch = router.inspectEffectiveRule({
			cwd: "/other/dir",
			agentRole: "coordinator",
			taskDepth: 0,
			modelId: "claude-opus-5-5",
			modelFamily: "3p",
		});
		expect(familyMatch.matchedRule?.id).toBe("r-family");
		expect(familyMatch.primaryProfileId).toBe("personal");

		// 5. Fallback to defaultProfileId when no rule matches
		const defaultMatch = router.inspectEffectiveRule({
			cwd: "/other/dir",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(defaultMatch.matchedRule).toBeUndefined();
		expect(defaultMatch.primaryProfileId).toBe("default");
		expect(defaultMatch.source).toBe("default");

		// bindWorkspace creates/updates a projectRoot rule persisted in ProfileStore
		const boundRule = router.bindWorkspace("/projects/alpha", "work", { overflow: ["personal"] });
		expect(boundRule.profileId).toBe("work");
		const afterBind = router.inspectEffectiveRule({
			cwd: "/projects/alpha/sub",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(afterBind.primaryProfileId).toBe("work");
		expect(afterBind.overflowProfileIds).toEqual(["personal"]);
	});

	test("counter-scoped cooldowns isolate gemini vs 3p, merge longest-wins MAX, and heal ONLY cooldown_timed", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = setupProfiles(rootDir, fakeClock.clock);
		const router = new AccountRouter({ profileStore: store, clock: fakeClock.clock, random: () => 0.5 });

		// Put default into counter:gemini cooldown for 10m
		const tenMinMs = fakeClock.clock.now() + 600_000;
		const firstCd = router.recordError(
			"default",
			{
				kind: "quota_exhausted",
				status: 429,
				code: "RESOURCE_EXHAUSTED",
				message: "Gemini quota reached",
				retryable: true,
				rotatable: true,
				resetsAtMs: tenMinMs,
			},
			"gemini",
		);
		expect(firstCd?.scope).toBe("counter:gemini");
		expect(firstCd?.untilMs).toBe(tenMinMs);

		// Shorter second error (2m) MUST NOT shorten cooldown (longest-wins MAX merge)
		const secondCd = router.recordError(
			"default",
			{
				kind: "rate_limit",
				status: 429,
				code: "RESOURCE_EXHAUSTED",
				message: "Short retry",
				retryable: true,
				rotatable: true,
				resetsAtMs: fakeClock.clock.now() + 120_000,
			},
			"gemini",
		);
		expect(secondCd?.untilMs).toBe(tenMinMs);
		expect(secondCd?.consecutiveErrors).toBe(2);

		// counter:gemini is blocked, but counter:3p on the SAME profile is still healthy!
		const geminiBlocked = await router.selectProfile({ modelId: "gemini-4-neon", modelFamily: "gemini" });
		expect(geminiBlocked.ok).toBe(false);

		const claudeAllowed = await router.selectProfile({ modelId: "claude-opus-5-5", modelFamily: "3p" });
		expect(claudeAllowed.ok).toBe(true);
		if (claudeAllowed.ok) {
			expect(claudeAllowed.profile.id).toBe("default");
		}

		// healFromQuota: default has reclaimAbovePct = 25 (reservePct = 15).
		// At 20% remaining -> NOT above reclaimAbovePct (25%), stays in cooldown!
		const lowSnapshot: QuotaSnapshot = {
			profileId: "default",
			fetchedAtMs: fakeClock.clock.now(),
			buckets: {
				"gemini-5h": { id: "gemini-5h", name: "5h", group: "gemini", window: "5h", remainingFraction: 0.2 },
				"gemini-weekly": { id: "gemini-weekly", name: "w", group: "gemini", window: "weekly", remainingFraction: 0.8 },
			},
		};
		expect(router.healFromQuota(lowSnapshot)).toEqual([]);

		// At 30% remaining (> 25%) -> heals counter:gemini cooldown_timed!
		const healthySnapshot: QuotaSnapshot = {
			profileId: "default",
			fetchedAtMs: fakeClock.clock.now(),
			buckets: {
				"gemini-5h": { id: "gemini-5h", name: "5h", group: "gemini", window: "5h", remainingFraction: 0.3 },
				"gemini-weekly": { id: "gemini-weekly", name: "w", group: "gemini", window: "weekly", remainingFraction: 0.8 },
			},
		};
		expect(router.healFromQuota(healthySnapshot)).toEqual(["counter:gemini"]);

		// auth_required blocks ALL scopes and is NEVER healed by quota snapshots
		router.recordError(
			"default",
			classifyAgyError("UNAUTHENTICATED login required", 401, fakeClock.clock.now()),
			"gemini",
		);
		expect(router.healFromQuota(healthySnapshot)).toEqual([]);

		const blocked3p = await router.selectProfile({ modelId: "claude-opus-5-5", modelFamily: "3p" });
		expect(blocked3p.ok).toBe(false);
	});

	test("half-open recovery admits at most 1 probe and transitions to healthy on success or back to cooldown on failure", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = setupProfiles(rootDir, fakeClock.clock);
		// random() => 0.5 yields jitterFactor = 1.0 (exact 30s -> 60s -> 120s -> 300s)
		const router = new AccountRouter({ profileStore: store, clock: fakeClock.clock, random: () => 0.5 });

		// 1st error with no resetsAtMs -> 30s fallback backoff
		const cd1 = router.recordError(
			"default",
			{
				kind: "rate_limit",
				status: 429,
				code: "RESOURCE_EXHAUSTED",
				message: "429",
				retryable: true,
				rotatable: true,
			},
			"gemini",
		);
		expect(cd1?.untilMs).toBe(fakeClock.clock.now() + 30_000);

		// Advance past 30s -> transitions to half_open
		fakeClock.advance(30_000);

		// Probe #1 admitted
		const probe1 = await router.selectProfile({ modelId: "gemini-4-neon", modelFamily: "gemini" });
		expect(probe1.ok).toBe(true);

		// Concurrent Probe #2 MUST be blocked while Probe #1 is in flight!
		const probe2 = await router.selectProfile({ modelId: "gemini-4-neon", modelFamily: "gemini" });
		expect(probe2.ok).toBe(false);
		if (!probe2.ok) {
			expect(probe2.code).toBe("all_profiles_blocked");
		}

		// Probe #1 fails -> re-enters cooldown_timed with 2nd step (60s)
		const cd2 = router.recordError(
			"default",
			{
				kind: "rate_limit",
				status: 429,
				code: "RESOURCE_EXHAUSTED",
				message: "429 again",
				retryable: true,
				rotatable: true,
			},
			"gemini",
		);
		expect(cd2?.state).toBe("cooldown_timed");
		expect(cd2?.consecutiveErrors).toBe(2);
		expect(cd2?.untilMs).toBe(fakeClock.clock.now() + 60_000);

		// Advance 60s -> probe succeeds -> transitions to healthy, multiple requests admitted
		fakeClock.advance(60_000);
		const probe3 = await router.selectProfile({ modelId: "gemini-4-neon", modelFamily: "gemini" });
		expect(probe3.ok).toBe(true);
		router.recordSuccess("default", "gemini");

		const postHeal1 = await router.selectProfile({ modelId: "gemini-4-neon", modelFamily: "gemini" });
		const postHeal2 = await router.selectProfile({ modelId: "gemini-4-neon", modelFamily: "gemini" });
		expect(postHeal1.ok).toBe(true);
		expect(postHeal2.ok).toBe(true);
	});

	test("paid-overflow fail-closed gate enforces allowPaidOverflow === true and monthly budget adapter", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = setupProfiles(rootDir, fakeClock.clock, [
			{
				id: "no-paid",
				match: { projectRoot: "/work/free-only" },
				profileId: "work",
				overflow: ["gemini-payg"],
				allowPaidOverflow: false,
			},
			{
				id: "with-paid",
				match: { projectRoot: "/work/paid-ok" },
				profileId: "work",
				overflow: ["gemini-payg"],
				allowPaidOverflow: true,
				notifyOnOverflow: true,
			},
		]);

		let withinBudget = true;
		const selectedDecisions: RouteDecision[] = [];
		const adapter: RouterPolicyAdapter = {
			name: "test-budget-adapter",
			async isWithinMonthlyBudget(): Promise<boolean> {
				return withinBudget;
			},
			onRouteSelected(decision) {
				selectedDecisions.push(decision);
			},
		};

		const router = new AccountRouter({
			profileStore: store,
			policyAdapters: [adapter],
			clock: fakeClock.clock,
		});

		// Put "work" in cooldown
		router.recordError(
			"work",
			{
				kind: "quota_exhausted",
				status: 429,
				code: "RESOURCE_EXHAUSTED",
				message: "Exhausted",
				retryable: true,
				rotatable: true,
				resetsAtMs: fakeClock.clock.now() + 600_000,
			},
			"gemini",
		);

		// Rule with allowPaidOverflow: false MUST skip metered profile and fail closed!
		const blockedNoPaid = await router.selectProfile({
			cwd: "/work/free-only",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(blockedNoPaid.ok).toBe(false);
		if (!blockedNoPaid.ok) {
			expect(blockedNoPaid.code).toBe("all_profiles_blocked");
		}

		// Rule with allowPaidOverflow: true AND withinBudget: true overflows with notifyUser: true
		const paidOk = await router.selectProfile({
			cwd: "/work/paid-ok",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(paidOk.ok).toBe(true);
		if (paidOk.ok) {
			expect(paidOk.profile.id).toBe("gemini-payg");
			expect(paidOk.reason).toBe("overflow");
			expect(paidOk.notifyUser).toBe(true);
		}
		expect(selectedDecisions).toHaveLength(1);

		// When monthly budget is exceeded, metered overflow is blocked (fail-closed)
		withinBudget = false;
		const overBudget = await router.selectProfile({
			cwd: "/work/paid-ok",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(overBudget.ok).toBe(false);
	});

	test("ToS violation NEVER rotates/overflows to another profile and is never healed by quota", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = setupProfiles(rootDir, fakeClock.clock, [
			{
				id: "work-with-overflow",
				match: { projectRoot: "/work/app" },
				profileId: "work",
				overflow: ["personal", "gemini-payg"],
				allowPaidOverflow: true,
			},
		]);
		const router = new AccountRouter({ profileStore: store, clock: fakeClock.clock });

		const tosErr = classifyAgyError("403 TOS_VIOLATION: Antigravity access suspended", 403, fakeClock.clock.now());
		const entry = router.recordError("work", tosErr, "gemini", "gemini-4-neon");
		expect(entry?.scope).toBe("auth");
		expect(entry?.state).toBe("auth_required");
		expect(entry?.reason).toContain("tos_violation:");

		// Even with overflow: ["personal", "gemini-payg"] and allowPaidOverflow: true, MUST fail closed!
		const outcome = await router.selectProfile({
			cwd: "/work/app",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) {
			expect(outcome.code).toBe("all_profiles_blocked");
			expect(outcome.message).toMatch(/Terms of Service/i);
		}

		// Quota polling cannot heal ToS violation
		expect(
			router.healFromQuota({
				profileId: "work",
				fetchedAtMs: fakeClock.clock.now(),
				buckets: {
					"gemini-5h": { id: "gemini-5h", name: "5h", group: "gemini", window: "5h", remainingFraction: 1 },
				},
			}),
		).toEqual([]);
	});

	test("RouterPolicyAdapter.evaluateCandidate filters disallowed candidates cleanly", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = setupProfiles(rootDir, fakeClock.clock, [
			{
				id: "subagent-rule",
				match: { taskDepth: "subagent" },
				profileId: "work",
				overflow: ["personal"],
			},
		]);

		const policyAdapter: RouterPolicyAdapter = {
			name: "protect-foreground-work",
			evaluateCandidate(profile, request) {
				if (profile.id === "work" && (request.taskDepth ?? 0) > 0) {
					return { allowed: false, reason: "subagents may not drain foreground work profile" };
				}
				return { allowed: true };
			},
		};

		const router = new AccountRouter({
			profileStore: store,
			policyAdapters: [policyAdapter],
			clock: fakeClock.clock,
		});

		const outcome = await router.selectProfile({
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
			taskDepth: 1,
		});
		expect(outcome.ok).toBe(true);
		if (outcome.ok) {
			expect(outcome.profile.id).toBe("personal");
			expect(outcome.reason).toBe("overflow");
			expect(outcome.overflowReason).toContain("subagents may not drain");
		}
	});

	test("saveState & loadState persist atomic 0600 JSON with zero PII and longest-wins cooldown merge", () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = setupProfiles(rootDir, fakeClock.clock);
		const router1 = new AccountRouter({ profileStore: store, clock: fakeClock.clock, random: () => 0.5 });

		router1.pinSession("sess-persist", "work");
		const longUntil = fakeClock.clock.now() + 900_000;
		router1.recordError(
			"work",
			{
				kind: "quota_exhausted",
				status: 429,
				code: "RESOURCE_EXHAUSTED",
				message: "Quota reached for bob@example.com Bearer ya29.secret_token_value_1234567890",
				retryable: true,
				rotatable: true,
				resetsAtMs: longUntil,
			},
			"gemini",
		);
		router1.saveState();

		const stat = fs.statSync(router1.statePath);
		expect(stat.mode & 0o777).toBe(0o600);

		const rawText = fs.readFileSync(router1.statePath, "utf8");
		expect(rawText).not.toContain("bob@example.com");
		expect(rawText).not.toContain("ya29.");
		expect(rawText).toContain(hashProfilePin("antigravity-native", "work"));

		// Reload into fresh router with a shorter in-memory cooldown -> longest-wins MAX preserves longUntil
		const router2 = new AccountRouter({ profileStore: store, clock: fakeClock.clock, random: () => 0.5 });
		router2.recordError(
			"work",
			{
				kind: "rate_limit",
				status: 429,
				code: "RESOURCE_EXHAUSTED",
				message: "Shorter cooldown",
				retryable: true,
				rotatable: true,
				resetsAtMs: fakeClock.clock.now() + 60_000,
			},
			"gemini",
		);
		router2.loadState();

		const restoredPin = router2.getSessionPin("sess-persist");
		expect(restoredPin?.profileId).toBe("work");
		expect(restoredPin?.explicit).toBe(true);

		const workCd = router2.getCooldowns("work").find(cd => cd.scope === "counter:gemini");
		expect(workCd?.untilMs).toBe(longUntil);
		expect(workCd?.halfOpenProbeInFlight).toBe(false);
	});

	test("halfOpenProbeInFlight auto-expires after configurable halfOpenProbeTtlMs to prevent permanent deadlock", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = setupProfiles(rootDir, fakeClock.clock);
		const warnings: string[] = [];

		const router = new AccountRouter({
			profileStore: store,
			clock: fakeClock.clock,
			random: () => 0.5,
			halfOpenProbeTtlMs: 60_000,
			logger: {
				debug: () => {},
				info: () => {},
				warn: msg => warnings.push(msg),
				error: () => {},
			},
		});

		// Enter 30s cooldown then advance to half_open.
		router.recordError(
			"default",
			{
				kind: "rate_limit",
				status: 429,
				code: "RESOURCE_EXHAUSTED",
				message: "429",
				retryable: true,
				rotatable: true,
			},
			"gemini",
		);
		fakeClock.advance(30_000);

		// Admit probe #1 and intentionally never call recordSuccess / recordError (simulates stuck/abandoned turn).
		const probe1 = await router.selectProfile({ modelId: "gemini-4-neon", modelFamily: "gemini" });
		expect(probe1.ok).toBe(true);

		const cdInFlight = router.getCooldowns("default").find(c => c.scope === "counter:gemini");
		expect(cdInFlight?.halfOpenProbeInFlight).toBe(true);
		expect(cdInFlight?.halfOpenProbeStartedAtMs).toBe(fakeClock.clock.now());

		// Before TTL expires (+30s < 60s), probe #2 is still blocked.
		fakeClock.advance(30_000);
		const probe2Blocked = await router.selectProfile({ modelId: "gemini-4-neon", modelFamily: "gemini" });
		expect(probe2Blocked.ok).toBe(false);

		// After TTL expires (+30s -> 60s elapsed), stale probe lock clears and probe #3 is admitted!
		fakeClock.advance(30_000);
		const probe3Recovered = await router.selectProfile({ modelId: "gemini-4-neon", modelFamily: "gemini" });
		expect(probe3Recovered.ok).toBe(true);
		expect(warnings.some(w => w.includes("Half-open probe TTL expired"))).toBe(true);
	});

	test("loadState validates persisted cooldown entry.state against allowed CooldownState union and ignores invalid entries", () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = setupProfiles(rootDir, fakeClock.clock);
		const warnings: string[] = [];

		const router = new AccountRouter({
			profileStore: store,
			clock: fakeClock.clock,
			logger: {
				debug: () => {},
				info: () => {},
				warn: msg => warnings.push(msg),
				error: () => {},
			},
		});

		const futureUntil = fakeClock.clock.now() + 300_000;
		const persistedPayload = {
			version: 1,
			cooldowns: [
				{
					profileId: "work",
					scope: "counter:gemini",
					state: "cooldown_timed",
					untilMs: futureUntil,
					consecutiveErrors: 2,
					updatedAtMs: fakeClock.clock.now(),
				},
				{
					profileId: "personal",
					scope: "counter:gemini",
					state: "corrupted_unknown_state",
					untilMs: futureUntil,
					consecutiveErrors: 1,
					updatedAtMs: fakeClock.clock.now(),
				},
				{
					profileId: "default",
					scope: "auth",
					state: 42,
					consecutiveErrors: 1,
					updatedAtMs: fakeClock.clock.now(),
				},
			],
			sessionPins: [],
		};

		fs.writeFileSync(router.statePath, JSON.stringify(persistedPayload), { encoding: "utf8", mode: 0o600 });
		router.loadState();

		const loaded = router.getCooldowns();
		expect(loaded).toHaveLength(1);
		expect(loaded[0]?.profileId).toBe("work");
		expect(loaded[0]?.state).toBe("cooldown_timed");
		expect(warnings.filter(w => w.includes("invalid state"))).toHaveLength(2);
	});

	test("saveState merges concurrent router-state.json writes (cooldowns + pins) and honors explicit unpin/clearAuth tombstones", () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = setupProfiles(rootDir, fakeClock.clock);

		// Two concurrent OMP processes initialize AccountRouter before either saves
		const routerA = new AccountRouter({ profileStore: store, clock: fakeClock.clock, random: () => 0.5 });
		const routerB = new AccountRouter({ profileStore: store, clock: fakeClock.clock, random: () => 0.5 });

		// Process A records a 429 cooldown on "work" + pins sess-A and persists
		const workCooldownUntil = fakeClock.clock.now() + 600_000;
		routerA.pinSession("sess-A", "work");
		routerA.recordError(
			"work",
			{
				kind: "quota_exhausted",
				status: 429,
				code: "RESOURCE_EXHAUSTED",
				message: "Quota reached",
				retryable: true,
				rotatable: true,
				resetsAtMs: workCooldownUntil,
			},
			"gemini",
		);
		routerA.saveState();

		// Process B (with stale empty state!) pins sess-B and saves -> MUST preserve sess-A and work's cooldown!
		fakeClock.advance(1_000);
		routerB.pinSession("sess-B", "personal");
		routerB.saveState();

		const reloaded = new AccountRouter({ profileStore: store, clock: fakeClock.clock, random: () => 0.5 });
		reloaded.loadState();
		expect(reloaded.getSessionPin("sess-A")?.profileId).toBe("work");
		expect(reloaded.getSessionPin("sess-B")?.profileId).toBe("personal");
		const workCd = reloaded.getCooldowns("work").find(c => c.scope === "counter:gemini");
		expect(workCd?.state).toBe("cooldown_timed");
		expect(workCd?.untilMs).toBe(workCooldownUntil);

		// Explicit unpinSession and clearAuthCooldown tombstones are respected on saveState
		fakeClock.advance(1_000);
		reloaded.recordError(
			"personal",
			classifyAgyError("UNAUTHENTICATED login required", 401, fakeClock.clock.now()),
			"gemini",
		);
		reloaded.saveState();

		fakeClock.advance(1_000);
		expect(reloaded.clearAuthCooldown("personal")).toBe(true);
		expect(reloaded.unpinSession("sess-A")).toBe(true);
		reloaded.saveState();

		const afterTombstones = new AccountRouter({ profileStore: store, clock: fakeClock.clock, random: () => 0.5 });
		afterTombstones.loadState();
		expect(afterTombstones.getSessionPin("sess-A")).toBeUndefined();
		expect(afterTombstones.getSessionPin("sess-B")?.profileId).toBe("personal");
		expect(afterTombstones.getCooldowns("personal").find(c => c.scope === "auth")).toBeUndefined();
		// No leftover .lock files
		expect(fs.readdirSync(rootDir).filter(f => f.endsWith(".lock"))).toEqual([]);
	});

	test("saveState omits non-explicit sticky pins for ephemeral and :side: sessions while keeping main pins", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = setupProfiles(rootDir, fakeClock.clock);
		const router = new AccountRouter({ profileStore: store, clock: fakeClock.clock, random: () => 0.5 });

		await router.selectProfile({
			sessionId: "main-sess-1",
			cwd: "/workspace",
			modelId: "gemini-4-neon-teste",
			modelFamily: "gemini",
		});
		await router.selectProfile({
			sessionId: "main-sess-1:side:15e5795434b2ec45",
			cwd: "/workspace",
			modelId: "gemini-4-neon-teste",
			modelFamily: "gemini",
		});
		await router.selectProfile({
			sessionId: "ephemeral_deadbeef",
			cwd: "/workspace",
			modelId: "gemini-4-neon-teste",
			modelFamily: "gemini",
		});

		// In-memory sticky pin still works for multi-turn :side:conversation: within the same process
		expect(router.getSessionPin("main-sess-1:side:15e5795434b2ec45")?.profileId).toBe("default");

		router.saveState();

		const persisted = JSON.parse(fs.readFileSync(router.statePath, "utf8")) as {
			sessionPins: Array<{ sessionId: string }>;
		};
		expect(persisted.sessionPins.map(p => p.sessionId)).toEqual(["main-sess-1"]);
	});

	test("multi-process mtime/size merge syncs sibling 429/403/401 cooldowns and pins on selectProfile, getCooldowns, getSessionPin, and inspectEffectiveRule", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = setupProfiles(rootDir, fakeClock.clock, [
			{
				id: "work-rule",
				match: { projectRoot: "/work/shared" },
				profileId: "work",
				overflow: ["personal"],
			},
		]);

		// Two concurrent OMP processes share router-state.json.
		const procA = new AccountRouter({ profileStore: store, clock: fakeClock.clock, random: () => 0.5 });
		const procB = new AccountRouter({ profileStore: store, clock: fakeClock.clock, random: () => 0.5 });

		// Initial state: procB sees "work" as healthy.
		expect(procB.getCooldowns("work")).toEqual([]);
		expect(procB.getSessionPin("sess-shared")).toBeUndefined();

		// Sibling procA hits 429 on "work" + pins "sess-shared" to "personal", then saves.
		const resetAt = fakeClock.clock.now() + 300_000;
		procA.recordError(
			"work",
			{
				kind: "quota_exhausted",
				status: 429,
				code: "RESOURCE_EXHAUSTED",
				message: "Sibling 429 cooldown",
				retryable: true,
				rotatable: true,
				resetsAtMs: resetAt,
			},
			"gemini",
		);
		procA.pinSession("sess-shared", "personal");
		procA.saveState();

		// Without calling loadState() or saveState(), procB immediately sees:
		// 1. Sibling pin in getSessionPin & inspectEffectiveRule
		expect(procB.getSessionPin("sess-shared")?.profileId).toBe("personal");
		expect(procB.getSessionPin("sess-shared")?.explicit).toBe(true);
		const inspected = procB.inspectEffectiveRule({
			sessionId: "sess-shared",
			cwd: "/work/shared",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(inspected.source).toBe("explicit_pin");
		expect(inspected.primaryProfileId).toBe("personal");

		// 2. Sibling 429 cooldown in getCooldowns
		const syncedCd = procB.getCooldowns("work").find(cd => cd.scope === "counter:gemini");
		expect(syncedCd?.state).toBe("cooldown_timed");
		expect(syncedCd?.untilMs).toBe(resetAt);

		// 3. Sibling 429 cooldown respected immediately by selectProfile (overflows to "personal")
		const routed = await procB.selectProfile({
			cwd: "/work/shared",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(routed.ok).toBe(true);
		if (routed.ok) {
			expect(routed.profile.id).toBe("personal");
			expect(routed.reason).toBe("overflow");
			expect(routed.overflowFrom).toBe("work");
		}

		// 4. Sibling 403 ToS violation blocks rotation immediately in procB (non-rotatable)
		fakeClock.advance(1_000);
		procA.recordError(
			"personal",
			classifyAgyError("403 TOS_VIOLATION: suspended", 403, fakeClock.clock.now()),
			"gemini",
		);
		procA.saveState();

		const tosBlocked = await procB.selectProfile({
			sessionId: "sess-shared",
			cwd: "/work/shared",
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
		});
		expect(tosBlocked.ok).toBe(false);

		// 5. Sibling 401 auth_required blocks immediately in procB
		fakeClock.advance(1_000);
		procA.recordError(
			"default",
			classifyAgyError("401 UNAUTHENTICATED", 401, fakeClock.clock.now()),
			"gemini",
		);
		procA.saveState();

		const authEntry = procB.getCooldowns("default").find(cd => cd.scope === "auth");
		expect(authEntry?.state).toBe("auth_required");
	});

	test("releaseHalfOpenProbe clears in-flight half_open lock on aborted/timed-out turns (family-scoped and wildcard)", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = setupProfiles(rootDir, fakeClock.clock);
		const router = new AccountRouter({ profileStore: store, clock: fakeClock.clock, random: () => 0.5 });

		// Put both gemini and 3p counters into 30s cooldown, then expire into half_open.
		for (const family of ["gemini", "3p"] as const) {
			router.recordError(
				"default",
				{
					kind: "rate_limit",
					status: 429,
					code: "RESOURCE_EXHAUSTED",
					message: "429",
					retryable: true,
					rotatable: true,
				},
				family,
			);
		}
		fakeClock.advance(30_000);

		// Claim both half-open probes.
		const pGem = await router.selectProfile({ modelId: "gemini-4-neon", modelFamily: "gemini" });
		const p3p = await router.selectProfile({ modelId: "claude-opus-5-5", modelFamily: "3p" });
		expect(pGem.ok).toBe(true);
		expect(p3p.ok).toBe(true);

		// Both are blocked while in flight.
		expect((await router.selectProfile({ modelId: "gemini-4-neon", modelFamily: "gemini" })).ok).toBe(false);
		expect((await router.selectProfile({ modelId: "claude-opus-5-5", modelFamily: "3p" })).ok).toBe(false);

		// Family-scoped release unlocks ONLY gemini, leaving 3p probe lock intact.
		router.releaseHalfOpenProbe("default", "gemini");
		expect((await router.selectProfile({ modelId: "claude-opus-5-5", modelFamily: "3p" })).ok).toBe(false);
		expect((await router.selectProfile({ modelId: "gemini-4-neon", modelFamily: "gemini" })).ok).toBe(true);

		// Wildcard release (no family) unlocks all in-flight probes for the profile.
		router.releaseHalfOpenProbe("default");
		expect((await router.selectProfile({ modelId: "gemini-4-neon", modelFamily: "gemini" })).ok).toBe(true);
		expect((await router.selectProfile({ modelId: "claude-opus-5-5", modelFamily: "3p" })).ok).toBe(true);
	});

	test("modelScoped 429 blocks only model:<id>, honours provider reset without weekly bucket inflation, and sets RouteFailure.modelScoped", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = setupProfiles(rootDir, fakeClock.clock);

		const sevenDaysLater = fakeClock.clock.now() + 7 * 86_400_000;
		const fiveHoursLater = fakeClock.clock.now() + 5 * 3_600_000;
		const weeklySnapshot = {
			profileId: "default",
			fetchedAtMs: fakeClock.clock.now(),
			buckets: {
				"gemini-weekly": {
					id: "gemini-weekly" as const,
					name: "Gemini Weekly",
					group: "gemini" as const,
					window: "weekly" as const,
					remainingFraction: 0.75,
					resetsAtMs: sevenDaysLater,
				},
			},
		};
		const usageService = {
			getCached(profileId: string) {
				return profileId === "default" ? weeklySnapshot : undefined;
			},
		} as unknown as AgyUsageService;

		const router = new AccountRouter({
			profileStore: store,
			usageService,
			clock: fakeClock.clock,
			random: () => 0.5,
		});

		const dailyCapErr = classifyAgyError(
			"You've reached today's per-user quota limit for gemini-4-hydrogen; it resets in 5 hours.",
			429,
			fakeClock.clock.now(),
		);
		expect(dailyCapErr.modelScoped).toBe(true);

		const entry = router.recordError("default", dailyCapErr, "gemini", "gemini-4-hydrogen");
		expect(entry?.scope).toBe("model:gemini-4-hydrogen");
		// Must honour the provider-stated 5h daily reset rather than the 7-day gemini-weekly bucket reset!
		expect(entry?.untilMs).toBe(fiveHoursLater);

		// Sibling Gemini model on the SAME profile remains completely healthy.
		const sibling = await router.selectProfile({ modelId: "gemini-4-neon", modelFamily: "gemini" });
		expect(sibling.ok).toBe(true);
		if (sibling.ok) {
			expect(sibling.profile.id).toBe("default");
		}

		// Capped model on the default profile fails closed with modelScoped: true.
		const capped = await router.selectProfile({ modelId: "gemini-4-hydrogen", modelFamily: "gemini" });
		expect(capped.ok).toBe(false);
		if (!capped.ok) {
			expect(capped.code).toBe("all_profiles_blocked");
			expect(capped.modelScoped).toBe(true);
			expect(capped.earliestResetAtMs).toBe(fiveHoursLater);
		}

		// Pinned profile blocked only on that model also reports modelScoped: true.
		const pinnedCapped = await router.selectProfile({
			explicitProfileId: "default",
			modelId: "gemini-4-hydrogen",
			modelFamily: "gemini",
		});
		expect(pinnedCapped.ok).toBe(false);
		if (!pinnedCapped.ok) {
			expect(pinnedCapped.code).toBe("pinned_profile_unavailable");
			expect(pinnedCapped.modelScoped).toBe(true);
		}

		// Once a family-wide cooldown is ALSO recorded on counter:gemini, modelScoped must become false/undefined.
		router.recordError(
			"default",
			classifyAgyError("⚠ Individual quota reached. Resets in 2 hours.", 429, fakeClock.clock.now()),
			"gemini",
			"gemini-4-hydrogen",
		);
		const familyBlocked = await router.selectProfile({ modelId: "gemini-4-hydrogen", modelFamily: "gemini" });
		expect(familyBlocked.ok).toBe(false);
		if (!familyBlocked.ok) {
			expect(familyBlocked.modelScoped).toBeUndefined();
		}
	});
});
