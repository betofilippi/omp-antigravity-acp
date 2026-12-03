import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ProfileStore } from "../src/core/profiles.ts";
import type { AccountProfile, AgyCommandRunner, Clock, SubprocessResult } from "../src/core/types.ts";
import {
	AgyUsageService,
	FIVE_HOURS_MS,
	WEEKLY_MS,
	antigravityRankingStrategy,
	parseAgyCreditsJson,
	parseAgyUsageJson,
	quotaSnapshotToOmpReport,
} from "../src/core/usage.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-usage-"));
	tempDirs.push(dir);
	return dir;
}

function makeFakeClock(initialMs = 1_765_000_000_000): { clock: Clock; advance(ms: number): void } {
	let nowMs = initialMs;
	return {
		clock: { now: () => nowMs },
		advance(ms: number) {
			nowMs += ms;
		},
	};
}

function makeAgyUsageStdout(overrides?: {
	geminiWeekly?: number;
	gemini5h?: number;
	thirdPartyWeekly?: number;
	thirdParty5h?: number;
	thirdParty5hReset?: string;
}): string {
	return JSON.stringify({
		conversation_id: "",
		status: "SUCCESS",
		command: {
			name: "usage",
			data: {
				groups: [
					{
						name: "Gemini Models",
						buckets: [
							{
								id: "gemini-weekly",
								name: "Weekly Limit Remaining",
								description: "Weekly Gemini quota.",
								window: "weekly",
								remaining_fraction: overrides?.geminiWeekly ?? 0.68,
								reset_time: "2026-12-08T06:03:51Z",
							},
							{
								id: "gemini-5h",
								name: "Five Hour Limit Remaining",
								description: "5h Gemini quota.",
								window: "5h",
								remaining_fraction: overrides?.gemini5h ?? 0.72,
								reset_time: "2026-12-02T21:30:53Z",
							},
						],
					},
					{
						name: "Claude and GPT models",
						buckets: [
							{
								id: "3p-weekly",
								name: "Weekly Limit Remaining",
								window: "weekly",
								remaining_fraction: overrides?.thirdPartyWeekly ?? 0.99,
								reset_time: "2026-12-07T21:40:27Z",
							},
							{
								id: "3p-5h",
								name: "Five Hour Limit Remaining",
								window: "5h",
								remaining_fraction: overrides?.thirdParty5h ?? 1,
								reset_time: overrides?.thirdParty5hReset ?? "1970-01-01T00:00:00Z",
							},
						],
					},
				],
			},
		},
	});
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && fs.existsSync(dir)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("parseAgyUsageJson & quotaSnapshotToOmpReport", () => {
	test("parses all 4 buckets and converts epoch-0 reset_time sentinel to undefined", () => {
		const noisyStdout = `[warn] noisy chromium line\n${makeAgyUsageStdout()}\n`;
		const fetchedAt = 1_765_000_000_000;
		const snapshot = parseAgyUsageJson(noisyStdout, "work", fetchedAt);

		expect(snapshot).not.toBeNull();
		expect(snapshot?.profileId).toBe("work");
		expect(snapshot?.fetchedAtMs).toBe(fetchedAt);

		const gWeekly = snapshot?.buckets["gemini-weekly"];
		const g5h = snapshot?.buckets["gemini-5h"];
		const tpWeekly = snapshot?.buckets["3p-weekly"];
		const tp5h = snapshot?.buckets["3p-5h"];

		expect(gWeekly?.group).toBe("gemini");
		expect(gWeekly?.window).toBe("weekly");
		expect(gWeekly?.remainingFraction).toBeCloseTo(0.68, 5);
		expect(gWeekly?.resetsAtMs).toBe(Date.parse("2026-12-08T06:03:51Z"));

		expect(g5h?.group).toBe("gemini");
		expect(g5h?.window).toBe("5h");
		expect(g5h?.remainingFraction).toBeCloseTo(0.72, 5);
		expect(g5h?.resetsAtMs).toBe(Date.parse("2026-12-02T21:30:53Z"));

		expect(tpWeekly?.group).toBe("3p");
		expect(tpWeekly?.remainingFraction).toBeCloseTo(0.99, 5);

		// Critical epoch-0 sentinel check: NEVER 0, always undefined!
		expect(tp5h?.group).toBe("3p");
		expect(tp5h?.remainingFraction).toBe(1);
		expect(tp5h?.resetsAtMs).toBeUndefined();
	});

	test("returns null on empty or malformed JSON", () => {
		expect(parseAgyUsageJson("", "default")).toBeNull();
		expect(parseAgyUsageJson("not json at all", "default")).toBeNull();
		expect(parseAgyUsageJson('{"status":"ERROR"}', "default")).toBeNull();
	});

	test("quotaSnapshotToOmpReport emits accurate OMP limits, statuses, durations, and omitted epoch-0 resetsAt", () => {
		const snapshot = parseAgyUsageJson(
			makeAgyUsageStdout({ gemini5h: 0.12, geminiWeekly: 0, thirdParty5h: 1 }),
			"work",
			1_765_000_000_000,
		)!;

		const report = quotaSnapshotToOmpReport("antigravity-native", snapshot, "work");
		expect(report.provider).toBe("antigravity-native");
		expect(report.fetchedAt).toBe(1_765_000_000_000);
		expect(report.limits).toHaveLength(4);

		const gemini5h = report.limits.find(l => l.id === "antigravity-native:gemini-5h");
		const geminiWeekly = report.limits.find(l => l.id === "antigravity-native:gemini-weekly");
		const tp5h = report.limits.find(l => l.id === "antigravity-native:3p-5h");

		expect(gemini5h?.status).toBe("warning");
		expect(gemini5h?.scope.sharedGroup).toBe("counter:gemini");
		expect(gemini5h?.window?.durationMs).toBe(FIVE_HOURS_MS);
		expect(gemini5h?.amount.remainingFraction).toBeCloseTo(0.12, 5);
		expect(gemini5h?.amount.usedFraction).toBeCloseTo(0.88, 5);

		expect(geminiWeekly?.status).toBe("exhausted");
		expect(geminiWeekly?.window?.durationMs).toBe(WEEKLY_MS);

		expect(tp5h?.status).toBe("ok");
		expect(tp5h?.scope.sharedGroup).toBe("counter:3p");
		expect(tp5h?.window?.resetsAt).toBeUndefined();
	});
});

describe("AgyUsageService", () => {
	test("enforces lazy 5m TTL, 60s min spacing per profile, and in-flight coalescing without background timers", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = new ProfileStore({ rootDir, platform: "linux", env: { HOME: "/home/dev" }, clock: fakeClock.clock });
		store.load();
		const profile: AccountProfile = store.upsertProfile({
			id: "work",
			label: "Work",
			kind: "agy-acp",
			authMethod: "oauth-business",
			billingClass: "subscription",
			storage: "isolated",
			priority: 1,
			enabled: true,
		});

		let execCount = 0;
		const seenHomes: Array<string | undefined> = [];
		let pendingDeferred: PromiseWithResolvers<SubprocessResult> | undefined;

		const runner: AgyCommandRunner = {
			exec(_binaryPath, args, options): Promise<SubprocessResult> {
				execCount += 1;
				expect(args).toEqual(["usage", "--json"]);
				seenHomes.push(options.env.HOME);
				if (pendingDeferred) {
					return pendingDeferred.promise;
				}
				return Promise.resolve({
					exitCode: 0,
					stdout: makeAgyUsageStdout({ gemini5h: 0.75 }),
					stderr: "",
				});
			},
		};

		const service = new AgyUsageService({
			binaryPath: "/usr/bin/agy",
			profileStore: store,
			runner,
			clock: fakeClock.clock,
		});

		// 1. In-flight coalescing: 3 concurrent calls spawn ONLY 1 subprocess
		pendingDeferred = Promise.withResolvers<SubprocessResult>();
		const p1 = service.fetchProfileQuota(profile);
		const p2 = service.fetchProfileQuota(profile);
		const p3 = service.fetchProfileQuota(profile);

		pendingDeferred.resolve({
			exitCode: 0,
			stdout: makeAgyUsageStdout({ gemini5h: 0.8 }),
			stderr: "",
		});
		pendingDeferred = undefined;

		const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
		expect(execCount).toBe(1);
		expect(seenHomes[0]).toBe(path.join(rootDir, "profiles", "work"));
		expect(r1?.buckets["gemini-5h"]?.remainingFraction).toBeCloseTo(0.8, 5);
		expect(r2?.buckets["gemini-5h"]?.remainingFraction).toBeCloseTo(0.8, 5);
		expect(r3?.buckets["gemini-5h"]?.remainingFraction).toBeCloseTo(0.8, 5);

		// 2. Lazy 5m TTL cache hit at +2m (zero subprocess calls)
		fakeClock.advance(2 * 60_000);
		const cachedHit = await service.fetchProfileQuota(profile);
		expect(execCount).toBe(1);
		expect(cachedHit?.buckets["gemini-5h"]?.remainingFraction).toBeCloseTo(0.8, 5);

		// 3. Forced refresh after 60s spacing (>= 60s since lastAttempt) runs probe
		const forcedAfter60s = await service.fetchProfileQuota(profile, { force: true });
		expect(execCount).toBe(2);
		expect(forcedAfter60s?.buckets["gemini-5h"]?.remainingFraction).toBeCloseTo(0.75, 5);

		// 4. Forced refresh within 60s spacing (at +30s) is throttled and returns cached snapshot
		fakeClock.advance(30_000);
		const throttled = await service.fetchProfileQuota(profile, { force: true });
		expect(execCount).toBe(2);
		expect(throttled?.buckets["gemini-5h"]?.remainingFraction).toBeCloseTo(0.75, 5);

		// 5. After full 5m TTL expires, non-forced fetch refreshes automatically
		fakeClock.advance(5 * 60_000);
		await service.fetchProfileQuota(profile);
		expect(execCount).toBe(3);

		// 6. Metered profiles do not invoke `agy usage`
		const metered: AccountProfile = {
			id: "payg",
			label: "PAYG",
			kind: "gemini-api-key",
			authMethod: "gemini-api-key",
			billingClass: "metered",
			storage: "isolated",
			apiKeyEnvVar: "GEMINI_API_KEY",
			priority: 2,
			enabled: true,
		};
		expect(await service.fetchProfileQuota(metered)).toBeNull();
		expect(execCount).toBe(3);
	});

	test("createOmpUsageProvider retains previousReport on failure", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = new ProfileStore({ rootDir, platform: "linux", clock: fakeClock.clock });
		const def = store.load().profiles[0]!;

		let shouldFail = false;
		const runner: AgyCommandRunner = {
			async exec(): Promise<SubprocessResult> {
				if (shouldFail) {
					return { exitCode: 1, stdout: "", stderr: "network error" };
				}
				return { exitCode: 0, stdout: makeAgyUsageStdout({ gemini5h: 0.65 }), stderr: "" };
			},
		};

		const service = new AgyUsageService({
			binaryPath: "/usr/bin/agy",
			profileStore: store,
			runner,
			clock: fakeClock.clock,
		});

		const provider = service.createOmpUsageProvider("antigravity-native", () => def);
		const first = await provider.fetchUsage({ provider: "antigravity-native", accountId: "default" });
		expect(first).not.toBeNull();
		expect(first?.limits).toHaveLength(4);

		// Expire TTL and fail next probe -> retains previousReport
		fakeClock.advance(6 * 60_000);
		shouldFail = true;
		const fallback = await provider.fetchUsage(
			{ provider: "antigravity-native", accountId: "default" },
			{ previousReport: first! },
		);
		expect(fallback).toEqual(first);
	});

	test("createOmpUsageProvider reads OMP 19.4.1 params.credential.accountId with fallback to params.accountId", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = new ProfileStore({ rootDir, platform: "linux", clock: fakeClock.clock });
		store.load();
		const workProfile = store.upsertProfile({
			id: "work",
			label: "Work",
			kind: "agy-acp",
			authMethod: "oauth-business",
			billingClass: "subscription",
			storage: "isolated",
			priority: 1,
			enabled: true,
		});

		const runner: AgyCommandRunner = {
			async exec(): Promise<SubprocessResult> {
				return { exitCode: 0, stdout: makeAgyUsageStdout({ gemini5h: 0.55 }), stderr: "" };
			},
		};

		const service = new AgyUsageService({
			binaryPath: "/usr/bin/agy",
			profileStore: store,
			runner,
			clock: fakeClock.clock,
		});

		const resolvedIds: Array<string | undefined> = [];
		const provider = service.createOmpUsageProvider("antigravity-native", accountId => {
			resolvedIds.push(accountId);
			return accountId === "work" ? workProfile : store.getProfile("default");
		});

		// OMP 19.4.1 shape: params.credential.accountId
		const ompParams = {
			provider: "antigravity-native",
			credential: { accountId: "work" },
		} as unknown as { provider: string; accountId?: string; signal?: AbortSignal };

		const report = await provider.fetchUsage(ompParams);
		expect(report).not.toBeNull();
		expect(resolvedIds).toEqual(["work"]);
		expect(report?.metadata?.profileId).toBe("work");
		expect(report?.limits[0]?.scope.accountId).toBe("work");
	});

	test("#runProbe aborts subprocess immediately only when ALL coalesced waiters abort", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = new ProfileStore({ rootDir, platform: "linux", clock: fakeClock.clock });
		const def = store.load().profiles[0]!;

		let probeSignal: AbortSignal | undefined;
		let probeDeferred = Promise.withResolvers<SubprocessResult>();

		const runner: AgyCommandRunner = {
			exec(_bin, _args, options): Promise<SubprocessResult> {
				probeSignal = options.signal;
				return probeDeferred.promise;
			},
		};

		const service = new AgyUsageService({
			binaryPath: "/usr/bin/agy",
			profileStore: store,
			runner,
			clock: fakeClock.clock,
		});

		// 1. Two coalesced callers: aborting caller 1 keeps probe alive for caller 2.
		const ctrl1 = new AbortController();
		const ctrl2 = new AbortController();
		const p1 = service.fetchProfileQuota(def, { signal: ctrl1.signal });
		const p2 = service.fetchProfileQuota(def, { signal: ctrl2.signal });

		expect(probeSignal).toBeDefined();
		expect(probeSignal?.aborted).toBe(false);

		ctrl1.abort();
		expect(await p1).toBeNull();
		expect(probeSignal?.aborted).toBe(false);

		// Aborting the final remaining waiter (caller 2) aborts the subprocess signal immediately!
		ctrl2.abort();
		expect(await p2).toBeNull();
		expect(probeSignal?.aborted).toBe(true);

		probeDeferred.resolve({ exitCode: 130, stdout: "", stderr: "aborted" });
		await Bun.sleep(10);

		// 2. Real Bun subprocess test: aborting kills a slow agy usage process immediately (<500ms).
		fakeClock.advance(120_000);
		const slowBin = path.join(rootDir, "slow-agy-usage");
		fs.writeFileSync(
			slowBin,
			`#!/usr/bin/env bun
await Bun.sleep(10_000);
process.stdout.write(${JSON.stringify(makeAgyUsageStdout())});
`,
			{ encoding: "utf8", mode: 0o755 },
		);
		fs.chmodSync(slowBin, 0o755);

		const realService = new AgyUsageService({
			binaryPath: slowBin,
			profileStore: store,
			clock: fakeClock.clock,
			timeoutMs: 15_000,
		});

		const abortCtrl = new AbortController();
		const startedAt = Date.now();
		const realPromise = realService.fetchProfileQuota(def, { signal: abortCtrl.signal });
		setTimeout(() => abortCtrl.abort(), 50);
		const res = await realPromise;
		const elapsed = Date.now() - startedAt;

		expect(res).toBeNull();
		expect(elapsed).toBeLessThan(1_000);
	});
});

describe("antigravityRankingStrategy", () => {
	test("scopes Gemini and 3P limits independently and computes healableBlockScopes with reservePct", () => {
		expect(antigravityRankingStrategy.healsGlobalBlocks).toBe(false);
		expect(antigravityRankingStrategy.blockScope("gemini-4-neon")).toBe("counter:gemini");
		expect(antigravityRankingStrategy.blockScope({ modelId: "claude-opus-5-5" })).toBe("counter:3p");
		expect(antigravityRankingStrategy.blockScopes()).toEqual(["counter:gemini", "counter:3p"]);

		const snapshot = parseAgyUsageJson(
			makeAgyUsageStdout({
				gemini5h: 0.1,
				geminiWeekly: 0.6,
				thirdParty5h: 0.85,
				thirdPartyWeekly: 0.9,
			}),
			"work",
			1_765_000_000_000,
		)!;
		const report = quotaSnapshotToOmpReport("antigravity-native", snapshot, "work");

		const geminiWindows = antigravityRankingStrategy.findWindowLimits(report, "gemini-4-neon");
		expect(geminiWindows.primary?.id).toBe("antigravity-native:gemini-5h");
		expect(geminiWindows.secondary?.id).toBe("antigravity-native:gemini-weekly");

		const claudeWindows = antigravityRankingStrategy.findWindowLimits(report, { modelId: "claude-sonnet-5-5" });
		expect(claudeWindows.primary?.id).toBe("antigravity-native:3p-5h");
		expect(claudeWindows.secondary?.id).toBe("antigravity-native:3p-weekly");

		// With reservePct = 15: gemini (10% <= 15%) is NOT healthy; 3p (85% > 15%) IS healthy!
		const verdicts = antigravityRankingStrategy.healableBlockScopes(report, 15);
		const geminiVerdict = verdicts.find(v => v.blockScope === "counter:gemini");
		const tpVerdict = verdicts.find(v => v.blockScope === "counter:3p");

		expect(geminiVerdict?.healthy).toBe(false);
		expect(tpVerdict?.healthy).toBe(true);
	});
});

describe("parseAgyCreditsJson & AgyUsageService.fetchProfileCredits", () => {
	test("parseAgyCreditsJson parses live agy -p /credits JSON with noise tolerance and clean null fallback", () => {
		const stdout = `[info] ls startup\n${JSON.stringify({
			status: "SUCCESS",
			command: {
				name: "credits",
				data: {
					remaining_credits: 1450,
					total_credits: 2000,
					used_credits: 550,
					reset_time: "1970-01-01T00:00:00Z",
				},
			},
		})}\n`;

		const snap = parseAgyCreditsJson(stdout, "work", 1_765_000_000_000);
		expect(snap).not.toBeNull();
		expect(snap?.profileId).toBe("work");
		expect(snap?.remainingCredits).toBe(1450);
		expect(snap?.totalCredits).toBe(2000);
		expect(snap?.usedCredits).toBe(550);
		expect(snap?.resetsAtMs).toBeUndefined();

		expect(parseAgyCreditsJson("", "default")).toBeNull();
		expect(parseAgyCreditsJson("not json", "default")).toBeNull();
		expect(parseAgyCreditsJson('{"command":{"name":"credits","data":{}}}', "default")).toBeNull();
	});

	test("fetchProfileCredits runs agy -p '/credits' --output-format json with 5m TTL, 30s spacing, coalescing, and null fallback", async () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock();
		const store = new ProfileStore({ rootDir, platform: "linux", env: { HOME: "/home/dev" }, clock: fakeClock.clock });
		store.load();
		const profile = store.upsertProfile({
			id: "work",
			label: "Work",
			kind: "agy-acp",
			authMethod: "oauth-business",
			billingClass: "subscription",
			storage: "isolated",
			priority: 1,
			enabled: true,
		});

		let execCount = 0;
		const seenArgs: string[][] = [];
		let pendingDeferred: PromiseWithResolvers<SubprocessResult> | undefined;
		let creditsValue = 900;
		let shouldFail = false;

		const runner: AgyCommandRunner = {
			exec(_bin, args, options): Promise<SubprocessResult> {
				execCount += 1;
				seenArgs.push([...args]);
				expect(options.env.HOME).toBe(path.join(rootDir, "profiles", "work"));
				if (pendingDeferred) {
					return pendingDeferred.promise;
				}
				if (shouldFail) {
					return Promise.resolve({ exitCode: 2, stdout: "", stderr: "unsupported" });
				}
				return Promise.resolve({
					exitCode: 0,
					stdout: JSON.stringify({
						command: { name: "credits", data: { remaining_credits: creditsValue } },
					}),
					stderr: "",
				});
			},
		};

		const service = new AgyUsageService({
			binaryPath: "/usr/bin/agy",
			profileStore: store,
			runner,
			clock: fakeClock.clock,
		});

		// 1. In-flight coalescing: 3 concurrent calls spawn ONLY 1 subprocess.
		pendingDeferred = Promise.withResolvers<SubprocessResult>();
		const p1 = service.fetchProfileCredits(profile);
		const p2 = service.fetchProfileCredits(profile);
		const p3 = service.fetchProfileCredits(profile);

		pendingDeferred.resolve({
			exitCode: 0,
			stdout: JSON.stringify({
				command: { name: "credits", data: { remaining_credits: 1200 } },
			}),
			stderr: "",
		});
		pendingDeferred = undefined;

		const [c1, c2, c3] = await Promise.all([p1, p2, p3]);
		expect(execCount).toBe(1);
		expect(seenArgs[0]).toEqual(["-p", "/credits", "--output-format", "json"]);
		expect(c1?.remainingCredits).toBe(1200);
		expect(c2?.remainingCredits).toBe(1200);
		expect(c3?.remainingCredits).toBe(1200);
		expect(service.getCachedCredits("work")?.remainingCredits).toBe(1200);

		// 2. Fresh 5m TTL cache hit at +2m (zero subprocess calls).
		fakeClock.advance(2 * 60_000);
		const hit = await service.fetchProfileCredits(profile);
		expect(execCount).toBe(1);
		expect(hit?.remainingCredits).toBe(1200);

		// 3. Forced refresh after >= 30s spacing executes probe.
		creditsValue = 950;
		const refreshed = await service.fetchProfileCredits(profile, { force: true });
		expect(execCount).toBe(2);
		expect(refreshed?.remainingCredits).toBe(950);

		// 4. Forced refresh within 30s min spacing (+15s) is throttled and returns cached snapshot.
		fakeClock.advance(15_000);
		const throttled = await service.fetchProfileCredits(profile, { force: true });
		expect(execCount).toBe(2);
		expect(throttled?.remainingCredits).toBe(950);

		// 5. After 5m TTL expires, non-forced fetch refreshes cleanly; failures return null without throwing.
		fakeClock.advance(5 * 60_000);
		shouldFail = true;
		const failed = await service.fetchProfileCredits(profile);
		expect(execCount).toBe(3);
		expect(failed).toBeNull();

		// 6. Metered profiles skip `/credits` completely (returns null, 0 subprocess calls).
		const metered: AccountProfile = {
			id: "payg",
			label: "PAYG",
			kind: "gemini-api-key",
			authMethod: "gemini-api-key",
			billingClass: "metered",
			storage: "isolated",
			apiKeyEnvVar: "GEMINI_API_KEY",
			priority: 2,
			enabled: true,
		};
		expect(await service.fetchProfileCredits(metered)).toBeNull();
		expect(execCount).toBe(3);
	});
});
