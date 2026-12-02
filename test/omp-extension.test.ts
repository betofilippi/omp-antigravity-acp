import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createLocalAssistantMessageEventStream } from "../src/core/event-stream.ts";
import type {
	AccountProfile,
	AgyCommandRunner,
	AssistantMessage,
	Clock,
	OmpContext,
	OmpModel,
	SimpleStreamOptions,
	SubprocessResult,
} from "../src/core/types.ts";
import {
	getAgyCommandCompletions,
	parseCommandArgs,
	sanitizeDisplayText,
} from "../src/omp-extension/commands.ts";
import {
	NxtPolicyAdapter,
	tryLoadNxtPolicyAdapter,
} from "../src/omp-extension/nxt-policy-adapter.ts";
import {
	DEFAULT_API_ID,
	DEFAULT_PROVIDER_ID,
	STATUS_BAR_KEY,
	createAntigravityExtension,
	formatStatusBadge,
	resolveElicitationWithUi,
	resolvePermissionWithUi,
	type AntigravityEngineLike,
	type OmpApprovalAnswer,
	type OmpApprovalPrompt,
	type OmpAskDialogQuestion,
	type OmpAskDialogResult,
	type OmpCommandContext,
	type OmpExtensionApi,
	type OmpExtensionContext,
	type OmpProviderRegistrationConfig,
	type OmpRegisteredCommandOptions,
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

const SAMPLE_USAGE_JSON = JSON.stringify({
	command: {
		name: "usage",
		data: {
			groups: [
				{
					name: "Gemini Models",
					buckets: [
						{
							id: "gemini-5h",
							name: "Gemini 5-Hour",
							remaining_fraction: 0.74,
							reset_time: "2026-12-02T22:00:00Z",
						},
						{
							id: "gemini-weekly",
							name: "Gemini Weekly",
							remaining_fraction: 0.91,
							reset_time: "1970-01-01T00:00:00Z",
						},
					],
				},
				{
					name: "Claude and GPT models",
					buckets: [
						{
							id: "3p-5h",
							name: "3P 5-Hour",
							remaining_fraction: 0.88,
							reset_time: "2026-12-02T21:30:00Z",
						},
						{
							id: "3p-weekly",
							name: "3P Weekly",
							remaining_fraction: 0.95,
							reset_time: "2026-12-08T00:00:00Z",
						},
					],
				},
			],
		},
	},
});

const SAMPLE_MODELS_TSV = [
	"gemini-4-neon-low\tGemini 4 Neon (Low)",
	"gemini-4-neon-medium\tGemini 4 Neon (Medium)",
	"gemini-4-neon-high\tGemini 4 Neon (High)",
	"gemini-4-neon-xhigh\tGemini 4 Neon (Extra High)",
	"claude-opus-5-5-high\tClaude Opus 5.5 (High)",
].join("\n");

function createFakeRunner(overrides?: {
	usageStdout?: string;
	modelsStdout?: string;
	loginExitCode?: number;
}): { runner: AgyCommandRunner; calls: Array<{ binaryPath: string; args: string[] }> } {
	const calls: Array<{ binaryPath: string; args: string[] }> = [];
	const runner: AgyCommandRunner = {
		async exec(binaryPath, args): Promise<SubprocessResult> {
			calls.push({ binaryPath, args: [...args] });
			if (args.includes("usage")) {
				return { exitCode: 0, stdout: overrides?.usageStdout ?? SAMPLE_USAGE_JSON, stderr: "" };
			}
			if (args.includes("models")) {
				return { exitCode: 0, stdout: overrides?.modelsStdout ?? SAMPLE_MODELS_TSV, stderr: "" };
			}
			if (args.includes("--login")) {
				const code = overrides?.loginExitCode ?? 0;
				return {
					exitCode: code,
					stdout: code === 0 ? "Login succeeded" : "",
					stderr: code === 0 ? "" : "Login cancelled by user",
				};
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		},
	};
	return { runner, calls };
}

function createFakeEngine(): {
	engine: AntigravityEngineLike;
	shutdownCalls: number;
	streamCalls: Array<{ model: OmpModel; options?: SimpleStreamOptions }>;
} {
	const state = {
		shutdownCalls: 0,
		streamCalls: [] as Array<{ model: OmpModel; options?: SimpleStreamOptions }>,
		engine: undefined as unknown as AntigravityEngineLike,
	};
	state.engine = {
		streamSimple(model: OmpModel, _context: OmpContext, options?: SimpleStreamOptions) {
			state.streamCalls.push({ model, options });
			const stream = createLocalAssistantMessageEventStream();
			const msg: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					contextTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
				providerPayload: {
					profileId: "work",
					profileHash: "abc123",
					billingClass: "subscription",
					modelSlug: `${model.id}-high`,
					overflowFrom: "default",
					overflowReason: "soft_reserve",
				},
			};
			stream.push({ type: "done", reason: "stop", message: msg });
			stream.end(msg);
			return stream;
		},
		async shutdown() {
			state.shutdownCalls += 1;
		},
	};
	return state;
}

interface RecordedHarness {
	api: OmpExtensionApi;
	providers: Map<string, OmpProviderRegistrationConfig>;
	commands: Map<string, OmpRegisteredCommandOptions>;
	events: Map<string, Array<(event: unknown, ctx: OmpExtensionContext) => Promise<void> | void>>;
}

function createMockOmpApi(existingCommands: string[] = []): RecordedHarness {
	const providers = new Map<string, OmpProviderRegistrationConfig>();
	const commands = new Map<string, OmpRegisteredCommandOptions>();
	const events = new Map<string, Array<(event: unknown, ctx: OmpExtensionContext) => Promise<void> | void>>();

	const api: OmpExtensionApi = {
		registerProvider(name, config) {
			providers.set(name, config);
		},
		unregisterProvider(name) {
			providers.delete(name);
		},
		registerCommand(name, options) {
			commands.set(name, options);
		},
		getCommands() {
			return [...existingCommands, ...commands.keys()].map(name => ({ name }));
		},
		on(event, handler) {
			const list = events.get(event) ?? [];
			list.push(handler as (event: unknown, ctx: OmpExtensionContext) => Promise<void> | void);
			events.set(event, list);
		},
	};

	return { api, providers, commands, events };
}

function createMockUiContext(options?: {
	hasUI?: boolean;
	cwd?: string;
	sessionId?: string;
	approveAnswer?: OmpApprovalAnswer;
	selectAnswer?: string | undefined;
	confirmAnswer?: boolean;
	inputAnswer?: string | undefined;
	askDialogResult?: OmpAskDialogResult | undefined;
}): {
	ctx: OmpCommandContext;
	notifications: Array<{ message: string; type?: "info" | "warning" | "error" }>;
	statuses: Array<{ key: string; text: string | undefined }>;
	approvePrompts: OmpApprovalPrompt[];
	askDialogCalls: OmpAskDialogQuestion[][];
} {
	const notifications: Array<{ message: string; type?: "info" | "warning" | "error" }> = [];
	const statuses: Array<{ key: string; text: string | undefined }> = [];
	const approvePrompts: OmpApprovalPrompt[] = [];
	const askDialogCalls: OmpAskDialogQuestion[][] = [];

	const ui: OmpUiContext = {
		async approve(prompt) {
			approvePrompts.push(prompt);
			return options?.approveAnswer ?? "once";
		},
		async select() {
			return options?.selectAnswer;
		},
		async confirm() {
			return options?.confirmAnswer ?? true;
		},
		async input() {
			return options?.inputAnswer;
		},
		async askDialog(questions) {
			askDialogCalls.push(questions);
			return options?.askDialogResult;
		},
		notify(message, type) {
			notifications.push({ message, type });
		},
		setStatus(key, text) {
			statuses.push({ key, text });
		},
	};

	const ctx: OmpCommandContext = {
		ui,
		hasUI: options?.hasUI ?? true,
		cwd: options?.cwd ?? "/workspace/project-a",
		model: { id: "gemini-4-neon", provider: DEFAULT_PROVIDER_ID },
		sessionManager: {
			getSessionId: () => options?.sessionId ?? "sess-1",
		},
	};

	return { ctx, notifications, statuses, approvePrompts, askDialogCalls };
}

describe("OMP Extension Provider Registration & Lifecycle", () => {
	test("registers provider with effort ladders, pricing-status included, usage provider, and NO session_before_compact by default", async () => {
		const rootDir = makeTempDir("omp-agy-ext-");
		const { runner } = createFakeRunner();
		const fakeEngine = createFakeEngine();
		const fixedClock: Clock = { now: () => Date.parse("2026-12-02T19:00:00Z") };

		const instance = createAntigravityExtension({
			rootDir,
			runner,
			clock: fixedClock,
			engine: fakeEngine.engine,
			disableAutoNxtPolicy: true,
			env: { HOME: rootDir, PATH: "/usr/bin" },
		});

		const harness = createMockOmpApi();
		instance.register(harness.api);

		const provider = harness.providers.get(DEFAULT_PROVIDER_ID);
		expect(provider).toBeDefined();
		expect(provider?.api).toBe(DEFAULT_API_ID);
		expect(provider?.baseUrl).toBe("acp://agy");
		expect(provider?.apiKey).toBe("agy-managed");
		expect(provider?.rules?.["pricing-status"]).toBe("included");
		expect(provider?.rules?.["requires-native-tools"]).toBe(true);
		expect(provider?.rules?.["preserves-max-output-tokens"]).toBe(false);

		// Effort ladders on registered models
		const neon = provider?.models.find(m => m.id === "gemini-4-neon");
		expect(neon).toBeDefined();
		expect(neon?.api).toBe(DEFAULT_API_ID);
		expect(neon?.thinking).toEqual({
			mode: "effort",
			efforts: ["low", "medium", "high", "xhigh"],
			defaultLevel: "high",
			requiresEffort: true,
		});
		expect(neon?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

		// UsageProvider works on demand
		expect(provider?.usage).toBeDefined();
		const report = await provider?.usage?.fetchUsage({ provider: DEFAULT_PROVIDER_ID });
		expect(report).not.toBeNull();
		expect(report?.provider).toBe(DEFAULT_PROVIDER_ID);
		expect(report?.limits.length).toBeGreaterThanOrEqual(4);

		// Dynamic model discovery stamps extension apiId
		const dynamicModels = await provider?.fetchDynamicModels?.("agy-managed");
		expect(dynamicModels?.length).toBeGreaterThan(0);
		expect(dynamicModels?.every(m => m.api === DEFAULT_API_ID)).toBe(true);

		// CRITICAL: session_before_compact MUST NOT be registered by default!
		expect(harness.events.has("session_before_compact")).toBe(false);
		expect(harness.events.has("session_start")).toBe(true);
		expect(harness.events.has("session_switch")).toBe(true);
		expect(harness.events.has("session_shutdown")).toBe(true);

		// Both /agy and /antigravity registered when non-colliding
		expect(harness.commands.has("agy")).toBe(true);
		expect(harness.commands.has("antigravity")).toBe(true);
	});

	test("registers session_before_compact ONLY when explicitly opted in and skips colliding /antigravity alias", () => {
		const rootDir = makeTempDir("omp-agy-compact-");
		const { runner } = createFakeRunner();
		const fakeEngine = createFakeEngine();

		const instance = createAntigravityExtension({
			rootDir,
			runner,
			engine: fakeEngine.engine,
			interceptCompaction: true,
			disableAutoNxtPolicy: true,
			env: { HOME: rootDir, OMP_ANTIGRAVITY_PROVIDER_ID: "antigravity" },
		});

		expect(instance.providerId).toBe("antigravity");

		const harness = createMockOmpApi(["antigravity"]);
		instance.register(harness.api);

		expect(harness.providers.has("antigravity")).toBe(true);
		expect(harness.events.has("session_before_compact")).toBe(true);
		expect(harness.commands.has("agy")).toBe(true);
		expect(harness.commands.has("antigravity")).toBe(false);
	});

	test("rejects reserved built-in apiId 'antigravity-acp' in extension mode", () => {
		const rootDir = makeTempDir("omp-agy-api-");
		expect(() =>
			createAntigravityExtension({
				rootDir,
				apiId: "antigravity-acp",
				disableAutoNxtPolicy: true,
			}),
		).toThrow(/reserved built-in KnownApi/);
	});

	test("updates status bar on session lifecycle, stream overflow, and clears on shutdown", async () => {
		const rootDir = makeTempDir("omp-agy-status-");
		const { runner } = createFakeRunner();
		const fakeEngine = createFakeEngine();
		const fixedClock: Clock = { now: () => Date.parse("2026-12-02T19:00:00Z") };

		const instance = createAntigravityExtension({
			rootDir,
			runner,
			clock: fixedClock,
			engine: fakeEngine.engine,
			disableAutoNxtPolicy: true,
			env: { HOME: rootDir },
		});
		const harness = createMockOmpApi();
		instance.register(harness.api);

		const uiMock = createMockUiContext();
		const startHandler = harness.events.get("session_start")?.[0];
		await startHandler?.({}, uiMock.ctx);
		expect(uiMock.statuses.at(-1)).toEqual({ key: STATUS_BAR_KEY, text: "[default]" });

		// Stream result with overflow updates status bar badge to [work · overflow]
		const provider = harness.providers.get(DEFAULT_PROVIDER_ID)!;
		const stream = provider.streamSimple(
			{
				...provider.models[0]!,
				provider: DEFAULT_PROVIDER_ID,
				api: DEFAULT_API_ID,
			},
			{ messages: [{ role: "user", content: "hi" }] },
			{ sessionId: "sess-1" },
		);
		await stream.result();
		await Bun.sleep(5);
		expect(uiMock.statuses.at(-1)).toEqual({ key: STATUS_BAR_KEY, text: "[work · overflow]" });

		// Shutdown clears status bar and stops engine
		const shutdownHandler = harness.events.get("session_shutdown")?.[0];
		await shutdownHandler?.({}, uiMock.ctx);
		expect(fakeEngine.shutdownCalls).toBe(1);
		expect(uiMock.statuses.at(-1)).toEqual({ key: STATUS_BAR_KEY, text: undefined });
	});
});

describe("ACP Permission & Elicitation UI Wiring + Status Badge Sanitization", () => {
	const samplePermissionReq = {
		sessionId: "agy-sess-1",
		toolCall: {
			toolCallId: "tc-1",
			title: "Run tests\twith Bearer secret1234567890abcdef",
			kind: "bash",
			locations: [{ path: "src/index.ts", line: 10 }],
			rawInput: { command: "bun test", token: "ya29.a0AfH6SMBxYz1234567890abcdefghijk" },
		},
		options: [
			{ optionId: "allow-1", name: "Allow once", kind: "allow_once" },
			{ optionId: "allow-all", name: "Allow for session", kind: "allow_always" },
			{ optionId: "deny-1", name: "Reject", kind: "reject_once" },
		],
	};

	test("fails closed when headless/non-interactive without approval", async () => {
		const headlessUi = createMockUiContext({ hasUI: false });
		const res = await resolvePermissionWithUi(samplePermissionReq, {
			profileId: "default",
			approvalMode: "default",
			ctx: headlessUi.ctx,
		});
		expect(res).toEqual({ outcome: { outcome: "cancelled" } });
		expect(headlessUi.approvePrompts.length).toBe(0);

		const elicitationRes = await resolveElicitationWithUi(
			{ message: "Pick target", requestedSchema: { properties: { env: { type: "string", enum: ["dev", "prod"] } } } },
			headlessUi.ctx,
		);
		expect(elicitationRes).toEqual({ action: "cancel" });
	});

	test("respects default, auto_edit, and yolo approval modes and redacts prompt secrets", async () => {
		// default mode prompts ctx.ui.approve and sanitizes tabs/secrets
		const uiOnce = createMockUiContext({ approveAnswer: "once" });
		const onceRes = await resolvePermissionWithUi(samplePermissionReq, {
			profileId: "work",
			approvalMode: "default",
			ctx: uiOnce.ctx,
		});
		expect(onceRes).toEqual({ outcome: { outcome: "selected", optionId: "allow-1" } });
		expect(uiOnce.approvePrompts.length).toBe(1);
		expect(uiOnce.approvePrompts[0]?.compact).not.toContain("\t");
		expect(uiOnce.approvePrompts[0]?.compact).not.toContain("secret1234567890abcdef");
		expect(uiOnce.approvePrompts[0]?.full).not.toContain("ya29.a0AfH6SM");

		// deny maps to reject_once
		const uiDeny = createMockUiContext({ approveAnswer: "deny" });
		const denyRes = await resolvePermissionWithUi(samplePermissionReq, {
			profileId: "work",
			approvalMode: "default",
			ctx: uiDeny.ctx,
		});
		expect(denyRes).toEqual({ outcome: { outcome: "selected", optionId: "deny-1" } });

		// auto_edit auto-approves safe edit tools without prompting, but still prompts for bash
		const uiAuto = createMockUiContext({ approveAnswer: "session" });
		const editRes = await resolvePermissionWithUi(
			{
				...samplePermissionReq,
				toolCall: { toolCallId: "tc-2", title: "Edit README.md", kind: "edit" },
			},
			{ profileId: "default", approvalMode: "auto_edit", ctx: uiAuto.ctx },
		);
		expect(editRes).toEqual({ outcome: { outcome: "selected", optionId: "allow-1" } });
		expect(uiAuto.approvePrompts.length).toBe(0);

		const bashInAuto = await resolvePermissionWithUi(samplePermissionReq, {
			profileId: "default",
			approvalMode: "auto_edit",
			ctx: uiAuto.ctx,
		});
		expect(bashInAuto).toEqual({ outcome: { outcome: "selected", optionId: "allow-all" } });
		expect(uiAuto.approvePrompts.length).toBe(1);

		// yolo auto-approves without prompting
		const yoloRes = await resolvePermissionWithUi(samplePermissionReq, {
			profileId: "default",
			approvalMode: "yolo",
		});
		expect(yoloRes).toEqual({ outcome: { outcome: "selected", optionId: "allow-1" } });
	});

	test("wires elicitation/create to ctx.ui.askDialog for choice schemas", async () => {
		const uiMock = createMockUiContext({
			askDialogResult: {
				kind: "submit",
				results: [
					{
						id: "region",
						question: "Choose region",
						options: ["us-central1", "europe-west4"],
						multi: false,
						selectedOptions: ["us-central1"],
					},
				],
			},
		});

		const res = await resolveElicitationWithUi(
			{
				message: "Select deployment region",
				requestedSchema: {
					type: "object",
					properties: {
						region: { type: "string", enum: ["us-central1", "europe-west4"], description: "Choose region" },
					},
				},
			},
			uiMock.ctx,
		);

		expect(uiMock.askDialogCalls.length).toBe(1);
		expect(res).toEqual({ action: "accept", content: { region: "us-central1" } });
	});

	test("formats compact sanitized status bar badges", () => {
		expect(
			formatStatusBadge({
				profileId: "default",
				quotaSnapshot: {
					profileId: "default",
					fetchedAtMs: 1000,
					buckets: {
						"gemini-5h": {
							id: "gemini-5h",
							name: "Gemini 5h",
							group: "gemini",
							window: "5h",
							remainingFraction: 0.74,
						},
					},
				},
			}),
		).toBe("[default · G:74%]");

		expect(formatStatusBadge({ profileId: "work", overflow: true })).toBe("[work · overflow]");
		expect(formatStatusBadge({ profileId: "bad\tname\x07" })).toBe("[bad name]");
	});
});

describe("/agy Slash Commands", () => {
	test("handles accounts, login, use, unpin, routing, steps, status, quota, logout, and sanitization", async () => {
		const rootDir = makeTempDir("omp-agy-cmds-");
		const { runner, calls } = createFakeRunner();
		const fakeEngine = createFakeEngine();
		const fixedClock: Clock = { now: () => Date.parse("2026-12-02T19:00:00Z") };

		const instance = createAntigravityExtension({
			rootDir,
			runner,
			clock: fixedClock,
			platform: "linux",
			engine: fakeEngine.engine,
			disableAutoNxtPolicy: true,
			env: { HOME: rootDir, MY_GEMINI_KEY: "AIzaSyTestKeyShouldNeverLeak1234567890" },
		});

		const harness = createMockOmpApi();
		instance.register(harness.api);
		const agyCmd = harness.commands.get("agy")!;
		const uiMock = createMockUiContext({ cwd: "/repo/client-work", sessionId: "sess-cmd" });

		// 1. /agy accounts (initial default profile)
		await agyCmd.handler("accounts", uiMock.ctx);
		const accountsOut = uiMock.notifications.at(-1)!;
		expect(accountsOut.type).toBe("info");
		expect(accountsOut.message).toContain("default");
		expect(accountsOut.message).toContain("*");
		expect(accountsOut.message).not.toContain("\t");

		// 2. /agy login work --isolated --method oauth-business
		await agyCmd.handler("login work --isolated --method oauth-business", uiMock.ctx);
		const loginOut = uiMock.notifications.at(-1)!;
		expect(loginOut.type).toBe("info");
		expect(loginOut.message).toContain('Authenticated Antigravity profile "work"');
		expect(calls.some(c => c.args.includes("--login"))).toBe(true);
		expect(instance.profileStore.getProfile("work")?.storage).toBe("isolated");

		// 3. /agy login api-overflow --method gemini-api-key --env MY_GEMINI_KEY (never prints key!)
		await agyCmd.handler("login api-overflow --method gemini-api-key --env MY_GEMINI_KEY", uiMock.ctx);
		const apiLoginOut = uiMock.notifications.at(-1)!;
		expect(apiLoginOut.message).toContain("MY_GEMINI_KEY");
		expect(apiLoginOut.message).not.toContain("AIzaSyTestKeyShouldNeverLeak");

		// 4. /agy use work & /agy status & /agy unpin
		await agyCmd.handler("use work", uiMock.ctx);
		expect(instance.accountRouter.getSessionPin("sess-cmd")?.profileId).toBe("work");
		expect(uiMock.statuses.at(-1)?.text).toContain("work");

		await agyCmd.handler("status", uiMock.ctx);
		const statusOut = uiMock.notifications.at(-1)!;
		expect(statusOut.message).toContain("Active profile: work");
		expect(statusOut.message).toContain("explicit_pin");
		expect(statusOut.message).toContain("Warm ACP hosts:");

		await agyCmd.handler("unpin", uiMock.ctx);
		expect(instance.accountRouter.getSessionPin("sess-cmd")).toBeUndefined();

		// 5. /agy routing --bind-workspace work
		await agyCmd.handler("routing --bind-workspace work", uiMock.ctx);
		expect(uiMock.notifications.at(-1)?.message).toContain('Bound workspace "/repo/client-work" to profile "work"');

		await agyCmd.handler("routing", uiMock.ctx);
		const routingOut = uiMock.notifications.at(-1)!;
		expect(routingOut.message).toContain("Effective profile: work");
		expect(routingOut.message).toContain("/repo/client-work");

		// 6. /agy steps cards (persists to profiles.json)
		await agyCmd.handler("steps cards", uiMock.ctx);
		expect(instance.getStepDisplay()).toBe("cards");
		expect(instance.profileStore.load().stepDisplay).toBe("cards");

		await agyCmd.handler("steps bogus", uiMock.ctx);
		expect(uiMock.notifications.at(-1)?.type).toBe("error");

		// 7. /agy quota --refresh
		await agyCmd.handler("quota --refresh", uiMock.ctx);
		const quotaOut = uiMock.notifications.at(-1)!;
		expect(quotaOut.type).toBe("info");
		expect(quotaOut.message).toContain("gemini-5h");
		expect(quotaOut.message).toContain("74%");
		expect(quotaOut.message).toContain("3p-5h");
		expect(quotaOut.message).toContain("88%");
		expect(quotaOut.message).toContain("n/a"); // epoch-0 weekly reset sentinel

		// 8. /agy logout default blocked without --force; /agy logout work succeeds
		await agyCmd.handler("logout default", uiMock.ctx);
		expect(uiMock.notifications.at(-1)?.type).toBe("warning");
		expect(instance.profileStore.getProfile("default")).toBeDefined();

		await agyCmd.handler("logout work", uiMock.ctx);
		expect(uiMock.notifications.at(-1)?.type).toBe("info");
		expect(instance.profileStore.getProfile("work")).toBeUndefined();
	});

	test("surfaces macOS Keychain safety warning on darwin isolated login and parses/sanitizes command args", async () => {
		const rootDir = makeTempDir("omp-agy-mac-");
		const { runner } = createFakeRunner();
		const fakeEngine = createFakeEngine();

		const instance = createAntigravityExtension({
			rootDir,
			runner,
			platform: "darwin",
			engine: fakeEngine.engine,
			disableAutoNxtPolicy: true,
			env: { HOME: rootDir },
		});
		const harness = createMockOmpApi();
		instance.register(harness.api);
		const uiMock = createMockUiContext();

		await harness.commands.get("agy")!.handler("login work --isolated", uiMock.ctx);
		const msg = uiMock.notifications.at(-1)!;
		expect(msg.type).toBe("warning");
		expect(msg.message.toLowerCase()).toContain("macos");
		expect(msg.message.toLowerCase()).toContain("keychain");

		expect(parseCommandArgs('login work --label "Work Account" --isolated')).toEqual([
			"login",
			"work",
			"--label",
			"Work Account",
			"--isolated",
		]);
		expect(sanitizeDisplayText("ok\tBearer abcdef1234567890_secret\x07")).toBe("ok  Bearer <redacted>");
		expect(getAgyCommandCompletions("ste")?.map(c => c.value)).toEqual(["steps"]);
		expect(getAgyCommandCompletions("steps c")?.map(c => c.value)).toEqual(["steps cards"]);
		expect(getAgyCommandCompletions("use w", ["default", "work"])?.map(c => c.value)).toEqual(["use work"]);
	});
});

describe("NxtPolicyAdapter (Optional Local Policy Hook)", () => {
	const subscriptionProfile: AccountProfile = {
		id: "default",
		label: "Default",
		kind: "agy-acp",
		authMethod: "oauth-personal",
		billingClass: "subscription",
		storage: "default",
		priority: 0,
		reservePct: 15,
		maxInFlight: 4,
		enabled: true,
	};

	const meteredProfile: AccountProfile = {
		id: "gemini-paygo",
		label: "Gemini API Key",
		kind: "gemini-api-key",
		authMethod: "gemini-api-key",
		billingClass: "metered",
		storage: "isolated",
		apiKeyEnvVar: "GEMINI_API_KEY",
		priority: 10,
		monthlyBudgetUsd: 50,
		enabled: true,
	};

	test("auto-loads ONLY when billing-policy.json exists and OMP_ANTIGRAVITY_NXT_POLICY !== '0'", () => {
		const tmpDir = makeTempDir("omp-agy-nxt-");
		const missingPath = path.join(tmpDir, "missing-billing-policy.json");

		expect(
			tryLoadNxtPolicyAdapter({
				providerId: "antigravity-native",
				billingPolicyPath: missingPath,
				env: {},
			}),
		).toBeUndefined();

		const billingPath = path.join(tmpDir, "billing-policy.json");
		fs.writeFileSync(
			billingPath,
			JSON.stringify({
				schema: "nxt.billing-policy.v1",
				subscriptionProviders: ["antigravity-cli", "antigravity"],
				meteredProviders: ["google"],
			}),
		);

		// Disabled via env flag
		expect(
			tryLoadNxtPolicyAdapter({
				providerId: "antigravity-native",
				billingPolicyPath: billingPath,
				env: { OMP_ANTIGRAVITY_NXT_POLICY: "0" },
			}),
		).toBeUndefined();

		// Enabled when file exists and env !== "0"
		const loaded = tryLoadNxtPolicyAdapter({
			providerId: "antigravity-native",
			billingPolicyPath: billingPath,
			subagentPolicyPath: path.join(tmpDir, "nonexistent-subagent.json"),
			env: {},
		});
		expect(loaded).toBeDefined();
		expect(loaded?.getProviderBillingClass()).toBe("subscription");
	});

	test("enforces subscription vs metered separation, ambiguous fail-closed, subagent foreground protection, and budget caps", async () => {
		const adapter = new NxtPolicyAdapter({
			providerId: "antigravity-native",
			billingPolicy: {
				schema: "nxt.billing-policy.v1",
				subscriptionProviders: ["antigravity-native"],
				meteredProviders: ["google"],
			},
			subagentPolicy: {
				schema: "nxt.subagent-model-policy.v1",
				proibidos: ["anthropic/claude-fable-5", "antigravity-native/gemini-4-neon"],
				foregroundProfileIds: ["primary-foreground"],
			},
			getMonthlySpendUsd: async id => (id === "gemini-paygo" ? 60 : 0),
		});

		// Subscription allowed, metered blocked under subscription provider
		expect(
			adapter.evaluateCandidate(subscriptionProfile, {
				modelId: "gemini-4-carbon",
				modelFamily: "gemini",
				taskDepth: 0,
			}).allowed,
		).toBe(true);

		const meteredVerdict = adapter.evaluateCandidate(meteredProfile, {
			modelId: "gemini-4-carbon",
			modelFamily: "gemini",
			taskDepth: 0,
		});
		expect(meteredVerdict.allowed).toBe(false);
		expect(meteredVerdict.reason).toContain("subscription-only");

		// Foreground (taskDepth 0) may use gemini-4-neon; subagent (taskDepth > 0) is blocked!
		expect(
			adapter.evaluateCandidate(subscriptionProfile, {
				modelId: "gemini-4-neon",
				modelFamily: "gemini",
				taskDepth: 0,
			}).allowed,
		).toBe(true);

		const subagentModelVerdict = adapter.evaluateCandidate(subscriptionProfile, {
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
			taskDepth: 1,
		});
		expect(subagentModelVerdict.allowed).toBe(false);
		expect(subagentModelVerdict.reason).toContain("taskDepth=1");

		// Foreground-protected profile blocked at taskDepth > 0
		const fgProfile: AccountProfile = { ...subscriptionProfile, id: "primary-foreground" };
		expect(
			adapter.evaluateCandidate(fgProfile, {
				modelId: "gemini-4-carbon",
				modelFamily: "gemini",
				taskDepth: 2,
			}).allowed,
		).toBe(false);

		// Monthly budget check
		expect(await adapter.isWithinMonthlyBudget(meteredProfile)).toBe(false);
		expect(await adapter.isWithinMonthlyBudget(subscriptionProfile)).toBe(true);

		// Ambiguous provider (listed in BOTH subscription and metered) fails closed!
		const ambiguous = new NxtPolicyAdapter({
			providerId: "antigravity-native",
			billingPolicy: {
				subscriptionProviders: ["antigravity-native"],
				meteredProviders: ["antigravity-native"],
			},
			subagentPolicy: null,
		});
		expect(ambiguous.getProviderBillingClass()).toBe("ambiguous");
		expect(
			ambiguous.evaluateCandidate(subscriptionProfile, {
				modelId: "gemini-4-carbon",
				modelFamily: "gemini",
			}).allowed,
		).toBe(false);
	});
});
