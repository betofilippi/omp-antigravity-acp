import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AccountRouter } from "../src/core/account-router.ts";
import { AgyModelCatalog } from "../src/core/models.ts";
import { ProfileStore } from "../src/core/profiles.ts";
import { SessionStore } from "../src/core/session-store.ts";
import type {
	AcpAvailableCommand,
	AgyCanonicalSessionMode,
	AgyCommandRunner,
	Clock,
	OmpExtensionRows,
	SubprocessResult,
} from "../src/core/types.ts";
import { AgyUsageService } from "../src/core/usage.ts";
import {
	executeAgyCommand,
	getAgyCommandCompletions,
	openAntigravityPanel,
	type AgyCommandDeps,
} from "../src/omp-extension/commands.ts";
import {
	DEFAULT_PROVIDER_ID,
	RingBufferLogger,
	type OmpCommandContext,
	type OmpCustomFactory,
	type OmpUiContext,
} from "../src/omp-extension/omp-antigravity-acp.ts";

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

interface TestCommandHarness {
	rootDir: string;
	profileStore: ProfileStore;
	accountRouter: AccountRouter;
	usageService: AgyUsageService;
	modelCatalog: AgyModelCatalog;
	sessionStore: SessionStore;
	logger: RingBufferLogger;
	runnerCalls: Array<{ args: string[]; env: Record<string, string | undefined> }>;
	evictedProfiles: string[];
	revokedProfiles: string[];
	closedSessions: string[];
	dispatchedCommands: string[];
	currentMode: AgyCanonicalSessionMode;
	activeConversationId: string | undefined;
	availableCommands: AcpAvailableCommand[];
	deps: AgyCommandDeps;
}

function createCommandHarness(overrides?: {
	env?: Record<string, string | undefined>;
	mcpListStdout?: string;
	remoteControlStdout?: string;
	creditsStdout?: string;
	conversationsStdout?: string;
	availableCommands?: AcpAvailableCommand[];
	activeConversationId?: string;
}): TestCommandHarness {
	const rootDir = makeTempDir("omp-agy-cmd-suite-");
	const clock: Clock = { now: () => Date.parse("2026-12-20T12:00:00Z") };
	const env = overrides?.env ?? { HOME: rootDir, PATH: "/usr/bin" };
	const logger = new RingBufferLogger({ clock });
	const runnerCalls: Array<{ args: string[]; env: Record<string, string | undefined> }> = [];
	const evictedProfiles: string[] = [];
	const revokedProfiles: string[] = [];
	const closedSessions: string[] = [];
	const dispatchedCommands: string[] = [];

	const runner: AgyCommandRunner = {
		async exec(_binary, args, options): Promise<SubprocessResult> {
			runnerCalls.push({ args: [...args], env: { ...options.env } });
			if (args[0] === "--version") {
				return { exitCode: 0, stdout: "agy 1.5.22\n", stderr: "" };
			}
			if (args[0] === "mcp" && args[1] === "list") {
				return {
					exitCode: 0,
					stdout: overrides?.mcpListStdout ?? "pi-bridge-stale-123  http://127.0.0.1:41234/mcp\n",
					stderr: "",
				};
			}
			if (args[0] === "remote-control" && args[1] === "status") {
				return {
					exitCode: 0,
					stdout: overrides?.remoteControlStdout ?? "Remote control is inactive.\n",
					stderr: "",
				};
			}
			if (args[0] === "conversations") {
				return {
					exitCode: 0,
					stdout: overrides?.conversationsStdout ?? `conversations ${args.slice(1).join(" ")} ok\n`,
					stderr: "",
				};
			}
			if (args.includes("/credits")) {
				return {
					exitCode: 0,
					stdout:
						overrides?.creditsStdout ??
						JSON.stringify({ command: { name: "credits", data: { remaining_credits: 420, total_credits: 500 } } }),
					stderr: "",
				};
			}
			if (args.includes("models")) {
				return {
					exitCode: 0,
					stdout: JSON.stringify({
						command: {
							name: "models",
							data: {
								models: [
									{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
									{ id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
								],
							},
						},
					}),
					stderr: "",
				};
			}
			if (args.includes("--login")) {
				return { exitCode: 0, stdout: "Logged in cleanly", stderr: "" };
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		},
	};

	const profileStore = new ProfileStore({ rootDir, platform: "linux", env, clock, logger });
	const usageService = new AgyUsageService({ binaryPath: "agy", profileStore, runner, clock, logger });
	const accountRouter = new AccountRouter({
		profileStore,
		usageService,
		providerId: DEFAULT_PROVIDER_ID,
		clock,
		logger,
		statePath: path.join(rootDir, "router-state.json"),
	});
	const modelCatalog = new AgyModelCatalog({ binaryPath: "agy", runner, clock, logger });
	const sessionStore = new SessionStore({ rootDir, clock, logger });

	const harness: TestCommandHarness = {
		rootDir,
		profileStore,
		accountRouter,
		usageService,
		modelCatalog,
		sessionStore,
		logger,
		runnerCalls,
		evictedProfiles,
		revokedProfiles,
		closedSessions,
		dispatchedCommands,
		currentMode: "default",
		activeConversationId: overrides?.activeConversationId,
		availableCommands: overrides?.availableCommands ?? [
			{ name: "plan", description: "Enter planning mode" },
			{ name: "grill-me", description: "Interactive design interview" },
			{ name: "swarm", description: "Launch multi-agent swarm" },
			{ name: "goal", description: "Autonomous long-running goal" },
		],
		deps: undefined as unknown as AgyCommandDeps,
	};

	harness.deps = {
		providerId: DEFAULT_PROVIDER_ID,
		binaryPath: "agy",
		rootDir,
		runner,
		profileStore,
		accountRouter,
		usageService,
		hostPool: {
			stats: () => ({ aliveHosts: 1, totalInFlight: 0, totalQueued: 0, profiles: [] }),
			async evictProfile(id: string) {
				evictedProfiles.push(id);
			},
			getTierInfo: () => ({ id: "ultra", name: "Google AI Ultra" }),
		},
		modelCatalog,
		sessionStore,
		capabilities: {
			async generateImage(_model, req) {
				return {
					images: [{ data: Buffer.from("fake-png-bytes").toString("base64"), mimeType: "image/png", size: "1024x1024" }],
					text: `Generated for: ${req.prompt}`,
					model: "antigravity-image-generator",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				};
			},
			async inspectMedia(params) {
				return {
					text: `Inspected ${params.paths[0]}: ${params.prompt ?? "summary"}`,
					files: params.paths,
					fileDetails: [{ path: params.paths[0]!, mediaKind: "audio", sizeBytes: 12_288 }],
					profileId: "default",
				};
			},
			async runResearch(params) {
				return {
					text: `Findings (${params.scope}): ${params.query}`,
					scope: params.scope ?? "both",
					profileId: "default",
				};
			},
		},
		getStepDisplay: () => "inline",
		setStepDisplay: () => {},
		getSilenceWarningMs: () => 600_000,
		getApprovalMode: () => "default",
		getSessionMode: () => harness.currentMode,
		setSessionMode: mode => {
			harness.currentMode = mode;
		},
		getActiveConversationId: () => harness.activeConversationId,
		closeSession: async id => {
			closedSessions.push(id);
			harness.activeConversationId = undefined;
		},
		getAvailableCommands: () => harness.availableCommands,
		getRecentLogs: limit => logger.getRecentLogs(limit),
		getMonthlySpendUsd: () => 3.5,
		revokeProfileAuth: async profile => {
			revokedProfiles.push(profile.id);
			return { ok: true };
		},
		dispatchAcpCommand: async cmdLine => {
			dispatchedCommands.push(cmdLine);
		},
		env,
		nowMs: () => clock.now(),
	};

	return harness;
}

function createCmdContext(options?: {
	hasUI?: boolean;
	cwd?: string;
	sessionId?: string;
	confirmAnswer?: boolean;
	customRunner?: <T>(factory: OmpCustomFactory<T>) => Promise<T>;
}): { ctx: OmpCommandContext; confirmCalls: Array<{ title: string; message: string }> } {
	const confirmCalls: Array<{ title: string; message: string }> = [];
	const ui: OmpUiContext = {
		async select() {
			return undefined;
		},
		async confirm(title, message) {
			confirmCalls.push({ title, message });
			return options?.confirmAnswer ?? false;
		},
		async input() {
			return undefined;
		},
		notify() {},
		setStatus() {},
		...(options?.customRunner
			? {
					custom: async <T,>(factory: OmpCustomFactory<T>) => await options.customRunner!(factory),
				}
			: {}),
	};

	return {
		confirmCalls,
		ctx: {
			ui,
			hasUI: options?.hasUI ?? true,
			cwd: options?.cwd ?? "/workspace/app",
			model: { id: "gemini-4-neon", provider: DEFAULT_PROVIDER_ID },
			sessionManager: { getSessionId: () => options?.sessionId ?? "omp-sess-1" },
		},
	};
}

describe("Wave 2B Enriched /agy Slash Command Suite", () => {
	test("/agy login supports terminal-login, --api-key-env, and agent-platform with Vertex ADC validation (no interactive login)", async () => {
		const adcDir = makeTempDir("omp-adc-");
		const adcFile = path.join(adcDir, "adc.json");
		fs.writeFileSync(adcFile, "{}", "utf8");

		const h = createCommandHarness({
			env: {
				HOME: adcDir,
				GOOGLE_APPLICATION_CREDENTIALS: adcFile,
				CUSTOM_API_KEY: "AIzaSySecretKeyNeverPrinted1234567890",
			},
		});
		const { ctx } = createCmdContext();

		// 1. agent-platform configures vertexConfig + validates ADC WITHOUT invoking `agy acp --login`
		const vertexRes = await executeAgyCommand(
			"login vertex-prod --method agent-platform --project my-gcp-proj --location us-central1",
			ctx,
			h.deps,
		);
		expect(vertexRes.ok).toBe(true);
		expect(vertexRes.level).toBe("info");
		expect(vertexRes.text).toContain("vertex-prod");
		expect(vertexRes.text).toContain("my-gcp-proj");
		expect(vertexRes.text).toContain("us-central1");
		expect(h.runnerCalls.some(c => c.args.includes("--login"))).toBe(false);
		expect(h.profileStore.getProfile("vertex-prod")?.vertexConfig).toEqual({
			project: "my-gcp-proj",
			location: "us-central1",
		});

		// 2. gemini-api-key accepts --api-key-env
		const apiRes = await executeAgyCommand(
			"login paygo --method gemini-api-key --api-key-env CUSTOM_API_KEY",
			ctx,
			h.deps,
		);
		expect(apiRes.ok).toBe(true);
		expect(apiRes.text).toContain("CUSTOM_API_KEY");
		expect(apiRes.text).not.toContain("AIzaSySecretKeyNeverPrinted");
		expect(h.profileStore.getProfile("paygo")?.apiKeyEnvVar).toBe("CUSTOM_API_KEY");

		// 3. terminal-login invokes official `agy acp --login`
		const termRes = await executeAgyCommand("login ssh-box --method terminal-login", ctx, h.deps);
		expect(termRes.ok).toBe(true);
		expect(h.runnerCalls.some(c => c.args.includes("--login"))).toBe(true);
		expect(h.profileStore.getProfile("ssh-box")?.authMethod).toBe("terminal-login");
	});

	test("/agy mode views, normalizes legacy aliases, sets canonical ACP modes, and rejects invalid values", async () => {
		const h = createCommandHarness();
		const { ctx } = createCmdContext();

		expect((await executeAgyCommand("mode", ctx, h.deps)).text).toContain("default");

		const setEdit = await executeAgyCommand("mode auto_edit", ctx, h.deps);
		expect(setEdit.ok).toBe(true);
		expect(h.currentMode).toBe("accept-edits");

		const setAuto = await executeAgyCommand("mode yolo", ctx, h.deps);
		expect(setAuto.ok).toBe(true);
		expect(h.currentMode).toBe("auto");
		expect(setAuto.text).toContain("Enterprise");

		const setPlan = await executeAgyCommand("mode plan", ctx, h.deps);
		expect(setPlan.ok).toBe(true);
		expect(h.currentMode).toBe("plan");

		const bad = await executeAgyCommand("mode nonexistent", ctx, h.deps);
		expect(bad.ok).toBe(false);
	});

	test("/agy models lists chat + @image/@web models and --refresh calls modelCatalog.discover", async () => {
		const h = createCommandHarness();
		const { ctx } = createCmdContext();

		const listRes = await executeAgyCommand("models", ctx, h.deps);
		expect(listRes.ok).toBe(true);
		expect(listRes.text).toContain("gemini-4-neon");
		expect(listRes.text).toContain("@image");
		expect(listRes.text).toContain("@web");

		const refreshRes = await executeAgyCommand("models --refresh", ctx, h.deps);
		expect(refreshRes.ok).toBe(true);
		expect(refreshRes.text).toContain("refreshed");
		expect(h.runnerCalls.some(c => c.args.includes("models"))).toBe(true);
	});

	test("/agy conversations supports list, attach, close, and enforces --dry-run default on compact/clean", async () => {
		const h = createCommandHarness({ activeConversationId: "conv-live-99" });
		const { ctx, confirmCalls } = createCmdContext({ confirmAnswer: true });

		// 1. compact without --yes runs strictly --dry-run (never mutates!)
		const dryCompact = await executeAgyCommand("conversations compact", ctx, h.deps);
		expect(dryCompact.ok).toBe(true);
		expect(dryCompact.text).toContain("dry-run");
		expect(h.runnerCalls.at(-1)?.args).toContain("--dry-run");
		expect(h.runnerCalls.at(-1)?.args).not.toContain("--yes");
		expect(confirmCalls).toHaveLength(0);

		// 2. clean without --yes runs strictly --dry-run with filters
		const dryClean = await executeAgyCommand("conversations clean --older-than 30d --keep-recent 5", ctx, h.deps);
		expect(dryClean.ok).toBe(true);
		expect(h.runnerCalls.at(-1)?.args).toContain("--dry-run");
		expect(h.runnerCalls.at(-1)?.args).toContain("--older-than");
		expect(h.runnerCalls.at(-1)?.args).toContain("30d");
		expect(h.runnerCalls.at(-1)?.args).toContain("--keep-recent");
		expect(h.runnerCalls.at(-1)?.args).toContain("5");

		// 3. Targeting active conversation is blocked!
		const blockedActive = await executeAgyCommand("conversations compact --yes conv-live-99", ctx, h.deps);
		expect(blockedActive.ok).toBe(false);
		expect(blockedActive.text).toContain("active");

		// 4. --yes explicitly executes mutation
		const appliedClean = await executeAgyCommand("conversations clean --older-than 30d --yes", ctx, h.deps);
		expect(appliedClean.ok).toBe(true);
		expect(appliedClean.text).toContain("applied");
		expect(h.runnerCalls.at(-1)?.args).toContain("--yes");

		// 5. --apply prompts ctx.ui.confirm (and cancels when declined)
		const { ctx: declineCtx } = createCmdContext({ confirmAnswer: false });
		const declined = await executeAgyCommand("conversations compact --apply", declineCtx, h.deps);
		expect(declined.ok).toBe(false);
		expect(declined.text).toContain("Cancelled");

		const confirmed = await executeAgyCommand("conversations compact --apply", ctx, h.deps);
		expect(confirmed.ok).toBe(true);
		expect(confirmCalls).toHaveLength(1);
		expect(h.runnerCalls.at(-1)?.args).toContain("--yes");

		// 6. attach binds OMP session and closes previous live session
		const attachRes = await executeAgyCommand("conversations attach conv-existing-42", ctx, h.deps);
		expect(attachRes.ok).toBe(true);
		expect(h.closedSessions).toContain("omp-sess-1");
		expect(h.sessionStore.get("omp-sess-1")?.agyConversationId).toBe("conv-existing-42");

		// 7. list shows both CLI conversations and OMP bindings
		const listRes = await executeAgyCommand("conversations list", ctx, h.deps);
		expect(listRes.ok).toBe(true);
		expect(listRes.text).toContain("conv-existing-42");

		// 8. close calls closeSession
		const closeRes = await executeAgyCommand("conversations close", ctx, h.deps);
		expect(closeRes.ok).toBe(true);
		expect(h.closedSessions.length).toBeGreaterThanOrEqual(2);
	});

	test("/agy doctor reports version, 0600 perms, tier, read-only MCP advisory (never mutating mcp_config.json), remote-control, credits, logs, and --prune", async () => {
		const h = createCommandHarness();
		const { ctx } = createCmdContext();

		// Create an isolated profile with a stale log + make sessions.json overly permissive to test 0600 check
		h.profileStore.upsertProfile({
			id: "work",
			label: "Work",
			kind: "agy-acp",
			authMethod: "oauth-business",
			billingClass: "subscription",
			storage: "isolated",
			priority: 1,
			enabled: true,
		});
		const dirs = h.profileStore.ensureIsolatedDirs("work");
		const logDir = path.join(dirs.appDataDir, "log");
		fs.mkdirSync(logDir, { recursive: true });
		const staleLog = path.join(logDir, "old.log");
		fs.writeFileSync(staleLog, "old", "utf8");
		const oldTime = new Date(Date.parse("2026-11-01T00:00:00Z"));
		fs.utimesSync(staleLog, oldTime, oldTime);

		// Create an mcp_config.json and assert doctor NEVER modifies it
		const mcpConfigPath = path.join(dirs.configDir, "mcp_config.json");
		const originalMcpJson = '{"mcpServers":{"pi-bridge-stale-123":{"url":"http://127.0.0.1:41234/mcp"}}}\n';
		fs.writeFileSync(mcpConfigPath, originalMcpJson, "utf8");

		// Trigger a warning log with a secret to verify redaction in doctor output
		h.logger.warn("Diagnostic test with Bearer super_secret_token_999999 and alice@example.com");

		// Make sessions.json 0644 to verify doctor flags non-0600 permissions
		h.sessionStore.flushSync();
		fs.chmodSync(path.join(h.rootDir, "sessions.json"), 0o644);

		const docRes = await executeAgyCommand("doctor --prune --credits", ctx, h.deps);
		expect(docRes.ok).toBe(true);
		expect(docRes.level).toBe("warning");
		expect(docRes.text).toContain("agy 1.5.22");
		expect(docRes.text).toContain("Google AI Ultra");
		expect(docRes.text).toContain("sessions.json=0644 [WARN expected 0600]");
		expect(docRes.text).toContain("pi-bridge-stale-123");
		expect(docRes.text).toContain("never modifies mcp_config.json");
		expect(docRes.text).toContain("Remote control: inactive");
		expect(docRes.text).toContain("420 / 500 remaining");
		expect(docRes.text).toContain("1 stale log(s)");
		expect(docRes.text).toContain("Bearer <redacted>");
		expect(docRes.text).toContain("<redacted-email>");
		expect(docRes.text).not.toContain("super_secret_token_999999");
		expect(docRes.text).not.toContain("alice@example.com");

		// mcp_config.json MUST remain byte-identical!
		expect(fs.readFileSync(mcpConfigPath, "utf8")).toBe(originalMcpJson);
		// Stale isolated log was pruned
		expect(fs.existsSync(staleLog)).toBe(false);
	});

	test("/agy logout --revoke calls ACP auth/logout before evicting and removing profile", async () => {
		const h = createCommandHarness();
		const { ctx } = createCmdContext();
		h.profileStore.upsertProfile({
			id: "work",
			label: "Work",
			kind: "agy-acp",
			authMethod: "oauth-business",
			billingClass: "subscription",
			storage: "isolated",
			priority: 1,
			enabled: true,
		});

		const res = await executeAgyCommand("logout work --revoke", ctx, h.deps);
		expect(res.ok).toBe(true);
		expect(res.text).toContain("auth/logout");
		expect(h.revokedProfiles).toEqual(["work"]);
		expect(h.evictedProfiles).toEqual(["work"]);
		expect(h.profileStore.getProfile("work")).toBeUndefined();
	});

	test("/agy profile tunes knobs (enable/disable, priority, reserve, budget, sandbox, telemetry) and recycles warm hosts", async () => {
		const h = createCommandHarness();
		const { ctx } = createCmdContext();
		h.profileStore.upsertProfile({
			id: "work",
			label: "Work",
			kind: "agy-acp",
			authMethod: "oauth-business",
			billingClass: "subscription",
			storage: "isolated",
			priority: 1,
			enabled: true,
		});

		const updateRes = await executeAgyCommand(
			"profile work --priority 3 --reserve 20 --budget 45 --sandbox on --telemetry off",
			ctx,
			h.deps,
		);
		expect(updateRes.ok).toBe(true);
		expect(h.evictedProfiles).toContain("work");
		const updated = h.profileStore.getProfile("work")!;
		expect(updated.priority).toBe(3);
		expect(updated.reservePct).toBe(20);
		expect(updated.monthlyBudgetUsd).toBe(45);
		expect(updated.processKnobs?.sandbox).toBe(true);
		expect(updated.processKnobs?.disableTelemetry).toBe(true);

		const inspectRes = await executeAgyCommand("profile work", ctx, h.deps);
		expect(inspectRes.ok).toBe(true);
		expect(inspectRes.text).toContain("sandbox=on");
		expect(inspectRes.text).toContain("telemetry=off");
		expect(inspectRes.text).toContain("$45");

		const disableRes = await executeAgyCommand("profile work --disable", ctx, h.deps);
		expect(disableRes.ok).toBe(true);
		expect(h.profileStore.getProfile("work")?.enabled).toBe(false);
	});

	test("/agy routing supports --overflow, --allow-paid-overflow, --unbind, and workspace profile autocomplete", async () => {
		const h = createCommandHarness();
		const { ctx } = createCmdContext({ cwd: "/workspace/client-z" });
		h.profileStore.upsertProfile({
			id: "work",
			label: "Work",
			kind: "agy-acp",
			authMethod: "oauth-business",
			billingClass: "subscription",
			storage: "isolated",
			priority: 1,
			enabled: true,
		});
		h.profileStore.upsertProfile({
			id: "paygo",
			label: "Paygo",
			kind: "gemini-api-key",
			authMethod: "gemini-api-key",
			billingClass: "metered",
			storage: "isolated",
			apiKeyEnvVar: "GEMINI_API_KEY",
			priority: 2,
			enabled: true,
		});

		// Autocomplete after `--bind-workspace ` suggests profile IDs
		const ac = getAgyCommandCompletions("routing --bind-workspace w", ["default", "work", "paygo"]);
		expect(ac?.map(i => i.value)).toEqual(["routing --bind-workspace work"]);

		const bindRes = await executeAgyCommand(
			"routing --bind-workspace work --overflow default,paygo --allow-paid-overflow",
			ctx,
			h.deps,
		);
		expect(bindRes.ok).toBe(true);
		const rule = h.profileStore.load().rules.find(r => r.profileId === "work");
		expect(rule?.overflow).toEqual(["default", "paygo"]);
		expect(rule?.allowPaidOverflow).toBe(true);

		const unbindRes = await executeAgyCommand("routing --unbind", ctx, h.deps);
		expect(unbindRes.ok).toBe(true);
		expect(h.profileStore.load().rules).toHaveLength(0);
	});

	test("/agy cmd enforces dynamic ACP allowlist, dynamic autocomplete, and confirmation gate for quota-heavy commands", async () => {
		const h = createCommandHarness();
		const { ctx: confirmCtx, confirmCalls } = createCmdContext({ confirmAnswer: true });
		const { ctx: declineCtx } = createCmdContext({ confirmAnswer: false });
		const { ctx: headlessCtx } = createCmdContext({ hasUI: false });

		// Dynamic autocomplete from announced commands
		const ac = getAgyCommandCompletions("cmd gr", [], h.availableCommands);
		expect(ac?.map(i => i.value)).toEqual(["cmd grill-me"]);

		// Reject unannounced command
		const blocked = await executeAgyCommand("cmd secret-unlisted", confirmCtx, h.deps);
		expect(blocked.ok).toBe(false);
		expect(blocked.text).toContain("allowlist");
		expect(h.dispatchedCommands).toHaveLength(0);

		// Dispatch normal allowlisted command
		const okRes = await executeAgyCommand("cmd grill-me focus on auth", confirmCtx, h.deps);
		expect(okRes.ok).toBe(true);
		expect(h.dispatchedCommands).toEqual(["/grill-me focus on auth"]);

		// Quota-heavy command (/swarm) requires confirmation!
		const headlessBlocked = await executeAgyCommand("cmd swarm build everything", headlessCtx, h.deps);
		expect(headlessBlocked.ok).toBe(false);
		expect(headlessBlocked.text).toContain("quota-heavy");

		const declined = await executeAgyCommand("cmd swarm build everything", declineCtx, h.deps);
		expect(declined.ok).toBe(false);
		expect(declined.text).toContain("Cancelled");

		const confirmed = await executeAgyCommand("cmd swarm build everything", confirmCtx, h.deps);
		expect(confirmed.ok).toBe(true);
		expect(confirmCalls).toHaveLength(1);
		expect(h.dispatchedCommands.at(-1)).toBe("/swarm build everything");
	});

	test("/agy status --verbose renders mode, silence, active conversation, tier, and redacted logs", async () => {
		const h = createCommandHarness({ activeConversationId: "agy-conv-77" });
		h.currentMode = "plan";
		h.logger.info("Turn started with AIzaSyShouldRedact1234567890abcdefghij");
		const { ctx } = createCmdContext();

		const res = await executeAgyCommand("status --verbose", ctx, h.deps);
		expect(res.ok).toBe(true);
		expect(res.text).toContain("Session mode: plan");
		expect(res.text).toContain("Silence warning: 10m");
		expect(res.text).toContain("Active conversation: agy-conv-77");
		expect(res.text).toContain("Plan tier: Google AI Ultra");
		expect(res.text).toContain("Recent telemetry logs");
		expect(res.text).toContain("<redacted-google-api-key>");
		expect(res.text).not.toContain("AIzaSyShouldRedact");
	});

	test("/agy panel renders interactive zero-dep OmpExtensionRows via ctx.ui.custom and falls back cleanly when headless", async () => {
		const h = createCommandHarness();
		h.profileStore.upsertProfile({
			id: "work",
			label: "Work",
			kind: "agy-acp",
			authMethod: "oauth-business",
			billingClass: "subscription",
			storage: "isolated",
			priority: 1,
			enabled: true,
		});

		// Headless fallback
		const { ctx: headlessCtx } = createCmdContext({ hasUI: false });
		const headlessRes = await openAntigravityPanel(headlessCtx, h.deps);
		expect(headlessRes.ok).toBe(true);
		expect(headlessRes.text).toContain("Antigravity ACP Panel");
		expect(headlessRes.text).toContain("work");

		// Interactive zero-dep custom overlay with keyboard navigation
		let renderedRows: readonly string[] = [];
		let renderRequests = 0;
		const { ctx: interactiveCtx } = createCmdContext({
			hasUI: true,
			customRunner: async <T,>(factory: OmpCustomFactory<T>): Promise<T> => {
				return await new Promise<T>(resolve => {
					const uiHost = {
						requestRender() {
							renderRequests += 1;
						},
						size: () => ({ columns: 80, rows: 24 }),
					};
					const theme = {
						bold: (t: string) => t,
						fg: (_c: string, t: string) => t,
						inverse: (t: string) => `[SEL] ${t}`,
					};
					const view = factory(uiHost, theme, {}, result => resolve(result)) as OmpExtensionRows;
					renderedRows = view.render(80);
					// Move down to "work", pin with Enter, cycle mode with "m", close with "q"
					view.handleInput?.("j");
					view.handleInput?.("\r");
					view.handleInput?.("m");
					renderedRows = view.render(80);
					view.handleInput?.("q");
				});
			},
		});

		const panelRes = await executeAgyCommand("panel", interactiveCtx, h.deps);
		expect(panelRes.ok).toBe(true);
		expect(renderRequests).toBeGreaterThanOrEqual(3);
		expect(renderedRows.some(r => r.includes("Antigravity ACP Panel"))).toBe(true);
		expect(h.accountRouter.getSessionPin("omp-sess-1")?.profileId).toBe("work");
		expect(h.currentMode).toBe("accept-edits");
	});

	test("direct shortcuts /agy image, /agy media, and /agy research delegate cleanly to capabilities", async () => {
		const h = createCommandHarness();
		const { ctx } = createCmdContext();

		const imgRes = await executeAgyCommand("image a neon lighthouse at dusk", ctx, h.deps);
		expect(imgRes.ok).toBe(true);
		expect(imgRes.text).toContain("Generated 1 image(s)");
		expect(imgRes.text).toContain("image/png");

		const mediaRes = await executeAgyCommand("media ./clip.mp3 transcribe speakers", ctx, h.deps);
		expect(mediaRes.ok).toBe(true);
		expect(mediaRes.text).toContain("clip.mp3");
		expect(mediaRes.text).toContain("audio");
		expect(mediaRes.text).toContain("transcribe speakers");

		const researchRes = await executeAgyCommand("research --scope codebase --effort high how auth works", ctx, h.deps);
		expect(researchRes.ok).toBe(true);
		expect(researchRes.text).toContain("Findings (codebase): how auth works");
	});
});
