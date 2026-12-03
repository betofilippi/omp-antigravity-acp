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
	executeAgyCommand,
	getAgyCommandCompletions,
	parseCommandArgs,
	resolveAgentRoutingHints,
	sanitizeDisplayText,
	type AgyCommandDeps,
} from "../src/omp-extension/commands.ts";
import {
	NxtPolicyAdapter,
	tryLoadNxtPolicyAdapter,
} from "../src/omp-extension/nxt-policy-adapter.ts";
import {
	DEFAULT_API_ID,
	DEFAULT_PANEL_SHORTCUT,
	DEFAULT_PROVIDER_ID,
	PLAN_WIDGET_KEY,
	RingBufferLogger,
	STATUS_BAR_KEY,
	createAntigravityExtension,
	formatLogEntryLine,
	formatStatusBadge,
	resolveElicitationWithUi,
	resolvePermissionWithUi,
	type AntigravityEngineLike,
	type OmpAgentIdentity,
	type OmpApprovalAnswer,
	type OmpApprovalPrompt,
	type OmpAskDialogQuestion,
	type OmpAskDialogResult,
	type OmpCommandContext,
	type OmpDialogOptions,
	type OmpExtensionApi,
	type OmpExtensionContext,
	type OmpFormDialogResult,
	type OmpFormDismissal,
	type OmpProviderRegistrationConfig,
	type OmpRegisteredCommandOptions,
	type OmpUiContext,
	type OmpWidgetContent,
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
	modelId?: string;
	agent?: OmpAgentIdentity;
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
		model: { id: options?.modelId ?? "gemini-4-neon", provider: DEFAULT_PROVIDER_ID },
		sessionManager: {
			getSessionId: () => options?.sessionId ?? "sess-1",
		},
		...(options?.agent !== undefined ? { agent: options.agent } : {}),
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

		// Dynamic model discovery stamps extension apiId on chat models and includes @image + @web capability rows
		const dynamicModels = await provider?.fetchDynamicModels?.("agy-managed");
		expect(dynamicModels?.length).toBeGreaterThan(0);
		const dynamicChatModels = dynamicModels?.filter(m => !m.kind || m.kind === "chat") ?? [];
		expect(dynamicChatModels.length).toBeGreaterThan(0);
		expect(dynamicChatModels.every(m => m.api === DEFAULT_API_ID)).toBe(true);
		expect(dynamicModels?.some(m => m.kind === "image" && m.api === "google-generative-ai")).toBe(true);
		expect(dynamicModels?.some(m => m.kind === "search" && m.id === "google" && m.api === "web-search")).toBe(true);

		// CRITICAL: session_before_compact MUST NOT be registered by default!
		expect(harness.events.has("session_before_compact")).toBe(false);
		expect(harness.events.has("session_start")).toBe(true);
		expect(harness.events.has("session_switch")).toBe(true);
		expect(harness.events.has("session_shutdown")).toBe(true);

		// In side-by-side mode (providerId === "antigravity-native"), registers /antigravity
		// without claiming /agy so it never collides with a legacy /agy bridge.
		expect(harness.commands.has("antigravity")).toBe(true);
		expect(harness.commands.has("agy")).toBe(false);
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
		const agyCmd = harness.commands.get("antigravity")!;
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

		await harness.commands.get("antigravity")!.handler("login work --isolated", uiMock.ctx);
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

describe("Audit Hardening Regressions (OMP 19.4.1 Runtime, Subagents, Logout, Login Stream, Shutdown)", () => {
	test("loads cleanly when pi.getCommands() throws ExtensionRuntimeNotInitializedError during load", () => {
		const rootDir = makeTempDir("omp-agy-runtime-init-");
		const { runner } = createFakeRunner();
		const fakeEngine = createFakeEngine();

		const instance = createAntigravityExtension({
			rootDir,
			runner,
			engine: fakeEngine.engine,
			disableAutoNxtPolicy: true,
			env: { HOME: rootDir },
		});

		const harness = createMockOmpApi();
		const throwingApi: OmpExtensionApi = {
			...harness.api,
			getCommands() {
				const err = new Error(
					"Extension runtime not initialized. Action methods cannot be called during extension loading.",
				);
				err.name = "ExtensionRuntimeNotInitializedError";
				throw err;
			},
		};

		expect(() => instance.register(throwingApi)).not.toThrow();
		expect(harness.providers.has(DEFAULT_PROVIDER_ID)).toBe(true);
		expect(harness.commands.has("antigravity")).toBe(true);
		expect(harness.commands.has("agy")).toBe(false);

		// In promoted mode (providerId === "antigravity"), registers /agy and skips colliding /antigravity alias cleanly
		const promoted = createAntigravityExtension({
			rootDir,
			runner,
			engine: fakeEngine.engine,
			disableAutoNxtPolicy: true,
			env: { HOME: rootDir, OMP_ANTIGRAVITY_PROVIDER_ID: "antigravity" },
		});
		const harness2 = createMockOmpApi();
		const collidingApi: OmpExtensionApi = {
			...harness2.api,
			getCommands() {
				const err = new Error("Extension runtime not initialized.");
				err.name = "ExtensionRuntimeNotInitializedError";
				throw err;
			},
			registerCommand(name, opts) {
				if (name === "antigravity") {
					throw new Error("Command /antigravity is already registered");
				}
				harness2.api.registerCommand(name, opts);
			},
		};

		expect(() => promoted.register(collidingApi)).not.toThrow();
		expect(harness2.commands.has("agy")).toBe(true);
		expect(harness2.commands.has("antigravity")).toBe(false);
	});

	test("propagates real OMP ctx.agent (including /tan clone depth 0) into AccountRouter and NxtPolicyAdapter", async () => {
		const rootDir = makeTempDir("omp-agy-subagent-");
		const { runner } = createFakeRunner();
		const fakeEngine = createFakeEngine();

		const nxtPolicy = new NxtPolicyAdapter({
			providerId: DEFAULT_PROVIDER_ID,
			billingPolicy: {
				schema: "nxt.billing-policy.v1",
				subscriptionProviders: [DEFAULT_PROVIDER_ID],
				meteredProviders: ["google"],
			},
			subagentPolicy: {
				schema: "nxt.subagent-model-policy.v1",
				proibidos: [`${DEFAULT_PROVIDER_ID}/gemini-4-neon`],
				foregroundProfileIds: ["default"],
			},
		});

		const instance = createAntigravityExtension({
			rootDir,
			runner,
			engine: fakeEngine.engine,
			disableAutoNxtPolicy: true,
			policyAdapters: [nxtPolicy],
			env: { HOME: rootDir },
		});

		// Register isolated subagent profile + role/depth routing rules
		instance.profileStore.upsertProfile({
			id: "research-pool",
			label: "Research Pool",
			kind: "agy-acp",
			authMethod: "oauth-personal",
			billingClass: "subscription",
			storage: "isolated",
			priority: 1,
			enabled: true,
		});
		const cfg = instance.profileStore.load();
		cfg.rules.push(
			{
				id: "rule-researcher",
				match: { agentRole: "researcher", taskDepth: "subagent" },
				profileId: "research-pool",
			},
			{
				id: "rule-subagent-generic",
				match: { taskDepth: "subagent" },
				profileId: "research-pool",
			},
		);
		instance.profileStore.save(cfg);

		const harness = createMockOmpApi();
		instance.register(harness.api);
		const startHandler = harness.events.get("session_start")?.[0];
		expect(startHandler).toBeDefined();
		const provider = harness.providers.get(DEFAULT_PROVIDER_ID)!;
		const carbonModel: OmpModel = {
			...provider.models.find(m => m.id === "gemini-4-carbon")!,
			provider: DEFAULT_PROVIDER_ID,
			api: DEFAULT_API_ID,
		};

		// 1. Real OMP 19.4.1 subagent identity: { kind: "sub", id: "sub-1", name: "researcher", depth: 1, parentId: "main-1" }
		const subUi = createMockUiContext({
			sessionId: "sess-sub-1",
			cwd: "/workspace/sub",
			modelId: "gemini-4-carbon",
			agent: { kind: "sub", id: "sub-1", name: "researcher", depth: 1, parentId: "main-1" },
		});
		await startHandler?.({}, subUi.ctx);

		const subStream = provider.streamSimple(
			carbonModel,
			{ messages: [{ role: "user", content: "research" }] },
			{ sessionId: "sess-sub-1" },
		);
		await subStream.result();

		const subMerged = fakeEngine.streamCalls.at(-1)?.options;
		expect(subMerged?.agentRole).toBe("researcher");
		expect(subMerged?.taskDepth).toBe(1);
		expect(subMerged?.parentSessionId).toBe("main-1");
		expect(subMerged?.cwd).toBe("/workspace/sub");

		// Verify AccountRouter matches rule-researcher using forwarded hints
		const subRoute = await instance.accountRouter.selectProfile({
			sessionId: "sess-sub-1",
			cwd: subMerged?.cwd,
			modelId: "gemini-4-carbon",
			modelFamily: "gemini",
			agentRole: subMerged?.agentRole,
			taskDepth: subMerged?.taskDepth,
		});
		expect(subRoute.ok).toBe(true);
		if (subRoute.ok) {
			expect(subRoute.profile.id).toBe("research-pool");
			expect(subRoute.matchedRuleId).toBe("rule-researcher");
		}

		// Verify NxtPolicyAdapter blocks forbidden subagent model (gemini-4-neon) at forwarded depth=1
		const blockedNeon = await instance.accountRouter.selectProfile({
			sessionId: "sess-sub-blocked",
			cwd: subMerged?.cwd,
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
			agentRole: subMerged?.agentRole,
			taskDepth: subMerged?.taskDepth,
		});
		expect(blockedNeon.ok).toBe(false);
		if (!blockedNeon.ok) {
			expect(blockedNeon.message).toContain("taskDepth=1");
		}

		// 2. /tan clone identity: { kind: "sub", id: "tan-1", name: "sub", depth: 0, parentId: "main-1" }
		const tanUi = createMockUiContext({
			sessionId: "sess-tan-1",
			cwd: "/workspace/tan",
			modelId: "gemini-4-carbon",
			agent: { kind: "sub", id: "tan-1", name: "sub", depth: 0, parentId: "main-1" },
		});
		await startHandler?.({}, tanUi.ctx);

		const tanStream = provider.streamSimple(
			carbonModel,
			{ messages: [{ role: "user", content: "tan clone" }] },
			{ sessionId: "sess-tan-1" },
		);
		await tanStream.result();

		const tanMerged = fakeEngine.streamCalls.at(-1)?.options;
		expect(tanMerged?.agentRole).toBe("sub");
		expect(tanMerged?.taskDepth).toBe(1);
		expect(tanMerged?.parentSessionId).toBe("main-1");

		// Verify /tan clone ALSO triggers NxtPolicyAdapter subagent protection & subagent routing rule
		const tanRoute = await instance.accountRouter.selectProfile({
			sessionId: "sess-tan-1",
			cwd: tanMerged?.cwd,
			modelId: "gemini-4-carbon",
			modelFamily: "gemini",
			agentRole: tanMerged?.agentRole,
			taskDepth: tanMerged?.taskDepth,
		});
		expect(tanRoute.ok).toBe(true);
		if (tanRoute.ok) {
			expect(tanRoute.profile.id).toBe("research-pool");
			expect(tanRoute.matchedRuleId).toBe("rule-subagent-generic");
		}

		const tanBlockedNeon = await instance.accountRouter.selectProfile({
			sessionId: "sess-tan-blocked",
			cwd: tanMerged?.cwd,
			modelId: "gemini-4-neon",
			modelFamily: "gemini",
			agentRole: tanMerged?.agentRole,
			taskDepth: tanMerged?.taskDepth,
		});
		expect(tanBlockedNeon.ok).toBe(false);
		if (!tanBlockedNeon.ok) {
			expect(tanBlockedNeon.message).toContain("taskDepth=1");
		}

		// 3. End-to-end with REAL AntigravityEngine: subagent requesting forbidden model fails closed via NxtPolicyAdapter!
		const realEngineExt = createAntigravityExtension({
			rootDir: makeTempDir("omp-agy-real-subagent-"),
			runner,
			disableAutoNxtPolicy: true,
			policyAdapters: [nxtPolicy],
			env: { HOME: rootDir },
		});
		const realHarness = createMockOmpApi();
		realEngineExt.register(realHarness.api);
		await realHarness.events.get("session_start")?.[0]?.({}, tanUi.ctx);
		const realProvider = realHarness.providers.get(DEFAULT_PROVIDER_ID)!;
		const neonModel: OmpModel = {
			...realProvider.models.find(m => m.id === "gemini-4-neon")!,
			provider: DEFAULT_PROVIDER_ID,
			api: DEFAULT_API_ID,
		};
		const blockedStream = realProvider.streamSimple(
			neonModel,
			{ messages: [{ role: "user", content: "should be blocked by subagent policy" }] },
			{ sessionId: "sess-tan-1" },
		);
		const blockedMsg = await blockedStream.result();
		expect(blockedMsg.stopReason).toBe("error");
		expect(blockedMsg.errorMessage).toContain("taskDepth=1");

		// 4. Verify /agy routing and /agy status resolve ctx.agent.name + /tan depth=1
		const agyCmd = harness.commands.get("antigravity")!;
		await agyCmd.handler("routing", subUi.ctx);
		expect(subUi.notifications.at(-1)?.message).toContain("Effective profile: research-pool");
		expect(subUi.notifications.at(-1)?.message).toContain("Agent: researcher (depth=1)");

		await agyCmd.handler("status", tanUi.ctx);
		expect(tanUi.notifications.at(-1)?.message).toContain("Active profile: research-pool");
		expect(tanUi.notifications.at(-1)?.message).toContain("Agent: sub (depth=1)");

		expect(resolveAgentRoutingHints({ kind: "main", id: "main-1", name: "main", depth: 0 })).toEqual({
			agentRole: "main",
			taskDepth: 0,
		});
	});

	test("maintains isolated sessionContexts for concurrent main + subagent sessions without clobbering UI or agent identity", async () => {
		const rootDir = makeTempDir("omp-agy-concurrent-ctx-");
		const { runner } = createFakeRunner();
		const fakeEngine = createFakeEngine();

		const instance = createAntigravityExtension({
			rootDir,
			runner,
			engine: fakeEngine.engine,
			disableAutoNxtPolicy: true,
			env: { HOME: rootDir },
		});

		const harness = createMockOmpApi();
		instance.register(harness.api);
		const startHandler = harness.events.get("session_start")?.[0];
		const shutdownHandler = harness.events.get("session_shutdown")?.[0];
		expect(startHandler).toBeDefined();
		expect(shutdownHandler).toBeDefined();
		const provider = harness.providers.get(DEFAULT_PROVIDER_ID)!;
		const model: OmpModel = {
			...provider.models[0]!,
			provider: DEFAULT_PROVIDER_ID,
			api: DEFAULT_API_ID,
		};

		const mainUi = createMockUiContext({
			sessionId: "sess-main",
			cwd: "/workspace/main-repo",
			hasUI: true,
			approveAnswer: "once",
			agent: { kind: "main", id: "main-1", name: "main", depth: 0 },
		});
		const subUi = createMockUiContext({
			sessionId: "sess-sub",
			cwd: "/workspace/sub-worktree",
			hasUI: false,
			agent: { kind: "sub", id: "sub-1", name: "researcher", depth: 1, parentId: "main-1" },
		});

		await startHandler?.({}, mainUi.ctx);
		await startHandler?.({}, subUi.ctx);

		// Concurrent streams must receive their own isolated agentRole, taskDepth, parentSessionId, and cwd
		const mainStream = provider.streamSimple(
			model,
			{ messages: [{ role: "user", content: "main turn" }] },
			{ sessionId: "sess-main" },
		);
		const subStream = provider.streamSimple(
			model,
			{ messages: [{ role: "user", content: "sub turn" }] },
			{ sessionId: "sess-sub" },
		);
		await Promise.all([mainStream.result(), subStream.result()]);
		await Bun.sleep(5);

		expect(fakeEngine.streamCalls).toHaveLength(2);
		expect(fakeEngine.streamCalls[0]?.options).toMatchObject({
			sessionId: "sess-main",
			cwd: "/workspace/main-repo",
			agentRole: "main",
			taskDepth: 0,
		});
		expect(fakeEngine.streamCalls[0]?.options?.parentSessionId).toBeUndefined();

		expect(fakeEngine.streamCalls[1]?.options).toMatchObject({
			sessionId: "sess-sub",
			cwd: "/workspace/sub-worktree",
			agentRole: "researcher",
			taskDepth: 1,
			parentSessionId: "main-1",
		});

		// Permission resolution routes to each session's own UI: subagent (hasUI=false) fails closed, main approves!
		const permReq = {
			sessionId: "agy-1",
			toolCall: { toolCallId: "tc-1", title: "Run command", kind: "bash" },
			options: [{ optionId: "allow-1", name: "Allow", kind: "allow_once" }],
		};
		const subPerm = await instance.resolvePermission(permReq, {
			sessionId: "sess-sub",
			profileId: "default",
			approvalMode: "default",
		});
		expect(subPerm).toEqual({ outcome: { outcome: "cancelled" } });
		expect(mainUi.approvePrompts).toHaveLength(0);

		const mainPerm = await instance.resolvePermission(permReq, {
			sessionId: "sess-main",
			profileId: "default",
			approvalMode: "default",
		});
		expect(mainPerm).toEqual({ outcome: { outcome: "selected", optionId: "allow-1" } });
		expect(mainUi.approvePrompts).toHaveLength(1);

		// Shutting down the subagent cleans up its status bar WITHOUT tearing down engine while main is active!
		await shutdownHandler?.({}, subUi.ctx);
		expect(subUi.statuses.at(-1)).toEqual({ key: STATUS_BAR_KEY, text: undefined });
		expect(fakeEngine.shutdownCalls).toBe(0);

		// Main can still stream after subagent shutdown with its intact context
		const mainStream2 = provider.streamSimple(
			model,
			{ messages: [{ role: "user", content: "main turn 2" }] },
			{ sessionId: "sess-main" },
		);
		await mainStream2.result();
		expect(fakeEngine.streamCalls[2]?.options).toMatchObject({
			sessionId: "sess-main",
			cwd: "/workspace/main-repo",
			agentRole: "main",
			taskDepth: 0,
		});

		// Shutting down main tears down the engine cleanly
		await shutdownHandler?.({}, mainUi.ctx);
		expect(fakeEngine.shutdownCalls).toBe(1);
		expect(mainUi.statuses.at(-1)).toEqual({ key: STATUS_BAR_KEY, text: undefined });
	});

	test("/agy logout <isolatedId> evicts live pooled host and deletes isolated directory on disk", async () => {
		const rootDir = makeTempDir("omp-agy-logout-");
		const { runner } = createFakeRunner();
		const fakeEngine = createFakeEngine();

		const instance = createAntigravityExtension({
			rootDir,
			runner,
			platform: "linux",
			engine: fakeEngine.engine,
			disableAutoNxtPolicy: true,
			env: { HOME: rootDir },
		});

		const evictedCalls: Array<{ profileId: string; forceKillMs?: number }> = [];
		const callOrder: string[] = [];

		// Attach a spyable evictProfile method to hostPool without touching real core files
		const hostPoolWithSpy = instance.hostPool as typeof instance.hostPool & {
			evictProfile?: (profileId: string, forceKillMs?: number) => Promise<void>;
		};
		const origEvict = hostPoolWithSpy.evictProfile?.bind(hostPoolWithSpy);
		hostPoolWithSpy.evictProfile = async (profileId: string, forceKillMs?: number) => {
			callOrder.push("evictProfile");
			evictedCalls.push({ profileId, forceKillMs });
			await origEvict?.(profileId, forceKillMs);
		};

		const origRemove = instance.profileStore.removeProfile.bind(instance.profileStore);
		instance.profileStore.removeProfile = (id, opts) => {
			callOrder.push("removeProfile");
			return origRemove(id, opts);
		};

		const harness = createMockOmpApi();
		instance.register(harness.api);
		const agyCmd = harness.commands.get("antigravity")!;
		const uiMock = createMockUiContext({ sessionId: "sess-logout" });

		// Create isolated profile & populate isolated directory on disk
		await agyCmd.handler("login work --isolated --method oauth-business", uiMock.ctx);
		const isolatedRoot = path.join(rootDir, "profiles", "work");
		const sentinelFile = path.join(isolatedRoot, ".gemini", "antigravity-cli", "sentinel.txt");
		fs.writeFileSync(sentinelFile, "isolated-state");
		expect(fs.existsSync(isolatedRoot)).toBe(true);
		expect(fs.existsSync(sentinelFile)).toBe(true);

		// Pin session to work, then run /agy logout work
		await agyCmd.handler("use work", uiMock.ctx);
		await agyCmd.handler("logout work", uiMock.ctx);

		const logoutMsg = uiMock.notifications.at(-1)!;
		expect(logoutMsg.type).toBe("info");
		expect(logoutMsg.message).toContain("deleted its isolated profile directory");
		expect(evictedCalls).toEqual([{ profileId: "work", forceKillMs: 1_000 }]);
		expect(callOrder).toEqual(["evictProfile", "removeProfile"]);
		expect(instance.profileStore.getProfile("work")).toBeUndefined();
		expect(instance.accountRouter.getSessionPin("sess-logout")).toBeUndefined();
		expect(fs.existsSync(isolatedRoot)).toBe(false);
	});

	test("/agy login streams sanitized, throttled live output including full OAuth URLs", async () => {
		const uiMock = createMockUiContext({ sessionId: "sess-login-stream" });
		let now = 1_000;
		const longAuthUrl =
			"https://accounts.google.com/o/oauth2/v2/auth?client_id=example-client&redirect_uri=http%3A%2F%2Flocalhost%3A43210%2Fcallback&response_type=code&scope=openid%20email%20profile&state=abcdefghijklmnop1234567890";

		const deps: AgyCommandDeps = {
			providerId: DEFAULT_PROVIDER_ID,
			binaryPath: "agy",
			profileStore: {
				load: () => ({
					version: 1,
					defaultProfileId: "default",
					profiles: [],
					rules: [],
				}),
				save: () => {},
				getProfile: () => undefined,
				listProfiles: () => [],
				upsertProfile: p => p,
				removeProfile: () => true,
				checkMacOsKeychainSafety: () => ({ safe: true }),
				async runOfficialLogin(_id, options) {
					expect(typeof options.onOutput).toBe("function");
					options.onOutput?.("\x1b[32mStarting auth\x1b[0m\tBearer supersecrettoken123456\n");
					now += 10;
					// Urgent auth URL must notify immediately (not truncated at 120 chars!)
					options.onOutput?.(`Open URL: ${longAuthUrl}\n`);
					now += 10;
					// Rapid non-URL chunks within 200ms window are coalesced instead of spamming
					options.onOutput?.("Waiting for callback 1\n");
					now += 10;
					options.onOutput?.("Waiting for callback 2\n");
					return { ok: true, exitCode: 0 };
				},
			},
			accountRouter: {
				pinSession: () => {},
				unpinSession: () => true,
				getSessionPin: () => undefined,
				getCooldowns: () => [],
				bindWorkspace: () => {},
				inspectEffectiveRule: () => undefined,
			},
			usageService: {
				fetchProfileQuota: async () => null,
				getCached: () => undefined,
			},
			hostPool: {
				stats: () => ({}),
			},
			getStepDisplay: () => "inline",
			setStepDisplay: () => {},
			nowMs: () => now,
		};

		const result = await executeAgyCommand("login work --isolated", uiMock.ctx, deps);
		expect(result.ok).toBe(true);
		// 3 streamed notifications: initial chunk, immediate URL chunk, coalesced final chunk
		expect(uiMock.notifications).toHaveLength(3);
		expect(uiMock.notifications[0]?.message).toBe("Starting auth  Bearer <redacted>");
		expect(uiMock.notifications[1]?.message).toBe(`Open URL: ${longAuthUrl}`);
		expect(uiMock.notifications[2]?.message).toBe("Waiting for callback 1\nWaiting for callback 2");
	});

	test("session_shutdown bounds hung engine.shutdown() cleanly within OMP 2s cap", async () => {
		const rootDir = makeTempDir("omp-agy-shutdown-cap-");
		const { runner } = createFakeRunner();
		let resolveHungShutdown: (() => void) | undefined;
		let shutdownStarted = false;

		const hangingEngine: AntigravityEngineLike = {
			streamSimple: createFakeEngine().engine.streamSimple,
			shutdown() {
				shutdownStarted = true;
				return new Promise<void>(resolve => {
					resolveHungShutdown = resolve;
				});
			},
		};

		const instance = createAntigravityExtension({
			rootDir,
			runner,
			engine: hangingEngine,
			disableAutoNxtPolicy: true,
			env: { HOME: rootDir },
		});

		const harness = createMockOmpApi();
		instance.register(harness.api);
		const uiMock = createMockUiContext({ sessionId: "sess-hang" });
		await harness.events.get("session_start")?.[0]?.({}, uiMock.ctx);

		const startedAt = Date.now();
		await harness.events.get("session_shutdown")?.[0]?.({}, uiMock.ctx);
		const elapsedMs = Date.now() - startedAt;

		expect(shutdownStarted).toBe(true);
		expect(elapsedMs).toBeGreaterThanOrEqual(1_500);
		expect(elapsedMs).toBeLessThan(1_950);
		expect(uiMock.statuses.at(-1)).toEqual({ key: STATUS_BAR_KEY, text: undefined });

		// Release the background shutdown promise cleanly
		resolveHungShutdown?.();
	});

	test("updates status bar overflow badge immediately on onNotice when overflowFrom is emitted", async () => {
		const rootDir = makeTempDir("omp-agy-overflow-notice-");
		const { runner } = createFakeRunner();
		const fixedClock: Clock = { now: () => Date.parse("2026-12-02T19:00:00Z") };

		// Create a minimal AcpHostPool-compatible stub that triggers an immediate deceptive 429 on default
		// and succeeds on work so real AntigravityEngine fires #notifyOverflow (passing overflowFrom)
		let acquiredCount = 0;
		const fakeHostPool = {
			stats: () => ({ totalHosts: 0, aliveHosts: 0, activeHosts: 0, totalInFlight: 0, totalQueued: 0, queuedRequests: 0, profiles: [] }),
			async acquire(params: { profile: AccountProfile; handlers?: { onSessionUpdate?: (u: unknown) => void } }) {
				acquiredCount += 1;
				let boundHandlers: { onSessionUpdate?: (u: unknown) => void } | undefined = params.handlers;
				return {
					profileId: params.profile.id,
					bindSession(_id: string, handlers?: { onSessionUpdate?: (u: unknown) => void }) {
						if (handlers) boundHandlers = handlers;
						return () => {};
					},
					release() {},
					client: {
						alive: true,
						async authenticate() {},
						async sessionNew() {
							return { sessionId: `agy-${acquiredCount}`, configOptions: [] };
						},
						async sessionLoad() {
							return { sessionId: `agy-${acquiredCount}`, configOptions: [] };
						},
						async sessionResume() {
							return { sessionId: `agy-${acquiredCount}`, configOptions: [] };
						},
						async sessionSetConfigOption() {
							return [];
						},
						async sessionSetMode() {},
						async sessionPrompt() {
							if (params.profile.id === "default") {
								boundHandlers?.onSessionUpdate?.({
									kind: "agent_message_chunk",
									sessionId: `agy-${acquiredCount}`,
									text: "⚠ Individual quota reached. Resets in 2 hours.",
								});
								return { stopReason: "end_turn" };
							}
							// Before returning from work's prompt, the overflow onNotice must already have fired!
							boundHandlers?.onSessionUpdate?.({
								kind: "agent_message_chunk",
								sessionId: `agy-${acquiredCount}`,
								text: "Completed on overflow profile.",
							});
							return { stopReason: "end_turn" };
						},
						async sessionCancel() {},
						async sessionClose() {},
						async close() {},
					},
				};
			},
			async applySessionConfig() {
				return { configOptions: [] };
			},
			async shutdownAll() {},
		};

		const instance = createAntigravityExtension({
			rootDir,
			runner,
			clock: fixedClock,
			hostPool: fakeHostPool as unknown as import("../src/core/acp-host-pool.ts").AcpHostPool,
			disableAutoNxtPolicy: true,
			env: { HOME: rootDir },
		});

		instance.profileStore.upsertProfile({
			id: "work",
			label: "Work",
			kind: "agy-acp",
			authMethod: "oauth-business",
			billingClass: "subscription",
			storage: "isolated",
			priority: 1,
			enabled: true,
		});
		const cfg = instance.profileStore.load();
		cfg.rules.push({
			id: "rule-default-overflow",
			match: { modelFamily: "gemini" },
			profileId: "default",
			overflow: ["work"],
			notifyOnOverflow: true,
		});
		instance.profileStore.save(cfg);

		const harness = createMockOmpApi();
		instance.register(harness.api);
		const uiMock = createMockUiContext({ sessionId: "sess-overflow" });
		await harness.events.get("session_start")?.[0]?.({}, uiMock.ctx);

		const provider = harness.providers.get(DEFAULT_PROVIDER_ID)!;
		const model: OmpModel = {
			...provider.models[0]!,
			provider: DEFAULT_PROVIDER_ID,
			api: DEFAULT_API_ID,
		};

		let badgeDuringStream: string | undefined;
		const stream = provider.streamSimple(
			model,
			{ messages: [{ role: "user", content: "trigger overflow" }] },
			{ sessionId: "sess-overflow" },
		);
		for await (const ev of stream) {
			if (ev.type === "text_delta") {
				badgeDuringStream = uiMock.statuses.at(-1)?.text;
			}
		}

		// Status bar MUST already show [work · overflow] mid-stream (via onNotice), BEFORE stream.result()!
		expect(badgeDuringStream).toBe("[work · overflow]");
		expect(uiMock.notifications.some(n => n.type === "warning" && n.message.includes('overflow profile "work"'))).toBe(true);
	});

	test("tags model IDs (-teste), display names (🧪 ... [teste]), and status badge in side-by-side test mode while resolving canonical agy slugs", async () => {
		const rootDir = makeTempDir("omp-agy-test-tag-");
		const { runner } = createFakeRunner();
		const fakeEngine = createFakeEngine();

		const instance = createAntigravityExtension({
			rootDir,
			runner,
			engine: fakeEngine.engine,
			disableAutoNxtPolicy: true,
			testModelTag: true,
			env: { HOME: rootDir },
		});

		const harness = createMockOmpApi();
		instance.register(harness.api);

		const provider = harness.providers.get(DEFAULT_PROVIDER_ID);
		expect(provider).toBeDefined();
		expect(provider?.rules?.["pricing-status"]).toBe("included");

		const neon = provider?.models?.find(m => m.id === "gemini-4-neon-teste");
		expect(neon).toBeDefined();
		expect(neon?.name).toBe("🧪 Gemini 4 Neon [teste]");

		const dynamic = await provider?.fetchDynamicModels?.("agy-managed");
		const dynamicNonSearch = dynamic?.filter(m => m.kind !== "search") ?? [];
		expect(dynamicNonSearch.every(m => m.id.endsWith("-teste") && m.name.startsWith("🧪 "))).toBe(true);
		const dynamicSearch = dynamic?.find(m => m.kind === "search");
		expect(dynamicSearch?.id).toBe("google");
		expect(dynamicSearch?.name.startsWith("🧪 ")).toBe(true);

		// ModelCatalog resolves `-teste` back to canonical upstream agy slug
		const resolved = instance.modelCatalog.resolveForTurn("gemini-4-neon-teste", "xhigh");
		expect(resolved.baseId).toBe("gemini-4-neon");
		expect(resolved.modelSlug).toBe("gemini-4-neon-xhigh");

		expect(formatStatusBadge({ profileId: "default", testModelTag: true })).toBe("[🧪 default]");

		// Default registration without testModelTag keeps canonical clean IDs (no `-teste` suffix).
		const cleanInstance = createAntigravityExtension({
			rootDir: makeTempDir("omp-agy-clean-ids-"),
			runner,
			engine: fakeEngine.engine,
			disableAutoNxtPolicy: true,
			env: { HOME: rootDir },
		});
		const cleanHarness = createMockOmpApi();
		cleanInstance.register(cleanHarness.api);
		const cleanProvider = cleanHarness.providers.get(DEFAULT_PROVIDER_ID);
		expect(cleanProvider?.models?.some(m => m.id === "gemini-4-neon")).toBe(true);
		expect(cleanProvider?.models?.some(m => m.id === "antigravity-image-generator")).toBe(true);
		expect(cleanProvider?.models?.some(m => m.id.endsWith("-teste"))).toBe(false);
		expect(cleanProvider?.rules?.["image-model"]).toBe("antigravity-image-generator");
	});

	test("/antigravity silence configures and persists silenceWarningMs (minutes or off)", async () => {
		const rootDir = makeTempDir("omp-agy-silence-cmd-");
		const { runner } = createFakeRunner();

		const instance = createAntigravityExtension({
			rootDir,
			runner,
			disableAutoNxtPolicy: true,
			env: { HOME: rootDir },
		});

		const harness = createMockOmpApi();
		instance.register(harness.api);
		const ui = createMockUiContext({ sessionId: "sess-silence" });
		const cmd = harness.commands.get("antigravity")!;

		// Default is 10m
		await cmd.handler("silence", ui.ctx);
		expect(ui.notifications.at(-1)?.message).toContain("10m");

		// Set to 30m -> persisted to profiles.json and live engine updated
		await cmd.handler("silence 30", ui.ctx);
		expect(ui.notifications.at(-1)?.message).toContain("30m");
		expect(instance.profileStore.load().silenceWarningMs).toBe(1_800_000);

		// Disable with "off"
		await cmd.handler("silence off", ui.ctx);
		expect(ui.notifications.at(-1)?.message).toContain("Disabled");
		expect(instance.profileStore.load().silenceWarningMs).toBe(0);

		// Invalid value rejected cleanly
		await cmd.handler("silence invalid", ui.ctx);
		expect(ui.notifications.at(-1)?.type).toBe("error");
		await instance.shutdown();
	});
});

describe("Wave 2B: Ring-Buffer Telemetry, Rich UI Dialogs, Engine Callbacks, OMP Events, Flags & Shortcuts", () => {
	test("RingBufferLogger bounds entries, redacts secrets & emails, performs zero disk writes, and formats lines", () => {
		let now = 1_700_000_000_000;
		const logger = new RingBufferLogger({ maxEntries: 3, clock: { now: () => (now += 1000) } });

		logger.info("First log Bearer secret_token_1234567890", { user: "alice@example.com", key: "AIzaSySecret1234567890abcdefghijklmnopqr" });
		logger.warn("Second log ya29.a0AfH6SMBxYz1234567890abcdefghijk");
		logger.error("Third log");
		logger.debug("Fourth log evicts first");

		expect(logger.size).toBe(3);
		const recent = logger.getRecentLogs(10);
		expect(recent).toHaveLength(3);
		expect(recent[0]?.message).toContain("<redacted-oauth-token>");
		expect(recent[0]?.message).not.toContain("ya29.a0AfH6SM");
		expect(recent[2]?.message).toBe("Fourth log evicts first");

		const singleLogger = new RingBufferLogger({ maxEntries: 5, clock: { now: () => 1_700_000_000_000 } });
		singleLogger.warn("Email bob@corp.test and Bearer secret_tok_9876543210", {
			apiKey: "tok_hidden",
			detail: "AIzaSySecretKey1234567890abcdefghijklmno",
		});
		const formatted = formatLogEntryLine(singleLogger.getRecentLogs(1)[0]!);
		expect(formatted).toContain("<redacted-email>");
		expect(formatted).toContain("Bearer <redacted>");
		expect(formatted).toContain('"apiKey": "<redacted>"');
		expect(formatted).toContain("<redacted-google-api-key>");
		expect(formatted).not.toContain("bob@corp.test");
		expect(formatted).not.toContain("secret_tok_9876543210");
		expect(formatted).not.toContain("tok_hidden");
		expect(formatted).not.toContain("AIzaSySecretKey");
	});

	test("resolvePermissionWithUi renders multi-hunk diff previews, populates target/folder grants, supports canonical modes, and forwards AbortSignal", async () => {
		const seenDialogOpts: Array<OmpDialogOptions | undefined> = [];
		const seenPrompts: OmpApprovalPrompt[] = [];
		const ctx: OmpExtensionContext = {
			hasUI: true,
			cwd: "/repo",
			ui: {
				async approve(prompt, dialogOptions) {
					seenPrompts.push(prompt);
					seenDialogOpts.push(dialogOptions);
					return { grant: "target", always: true };
				},
				async select() {
					return undefined;
				},
				async confirm() {
					return false;
				},
				async input() {
					return undefined;
				},
				notify() {},
				setStatus() {},
			},
		};

		const ac = new AbortController();
		const diffReq = {
			sessionId: "agy-diff-1",
			toolCall: {
				toolCallId: "tc-diff",
				title: "Edit src/app/auth.ts",
				kind: "edit",
				locations: [{ path: "src/app/auth.ts", line: 12 }],
				content: [
					{
						type: "diff",
						path: "src/app/auth.ts",
						hunks: [
							{ oldText: "const a = 1;", newText: "const a = 2;" },
							{ oldText: "const tok = 'Bearer secret1234567890abcdef';", newText: "const tok = env.TOKEN;" },
						],
					},
				],
				rawInput: { hugeRawField: "should_be_superseded_by_diff_preview" },
			},
			options: [
				{ optionId: "once-1", name: "Allow once", kind: "allow_once" },
				{ optionId: "always-1", name: "Allow always", kind: "allow_always" },
				{ optionId: "deny-1", name: "Reject", kind: "reject_once" },
			],
		};

		const res = await resolvePermissionWithUi(
			diffReq,
			{ profileId: "default", approvalMode: "default", ctx },
			{ signal: ac.signal },
		);
		expect(res).toEqual({ outcome: { outcome: "selected", optionId: "always-1" } });
		expect(seenDialogOpts[0]?.signal).toBe(ac.signal);
		expect(seenPrompts[0]?.full).toContain("--- a/src/app/auth.ts");
		expect(seenPrompts[0]?.full).toContain("-const a = 1;");
		expect(seenPrompts[0]?.full).toContain("+const a = 2;");
		expect(seenPrompts[0]?.full).not.toContain("secret1234567890abcdef");
		expect(seenPrompts[0]?.grants).toEqual([
			{
				scope: "target",
				label: "Approve File: src/app/auth.ts",
				alwaysLabel: "Always Approve File: src/app/auth.ts",
			},
			{
				scope: "folder",
				label: "Approve Directory: src/app",
				alwaysLabel: "Always Approve Directory: src/app",
			},
		]);

		// Canonical modes: accept-edits auto-approves safe edit; auto auto-approves bash
		const autoEditRes = await resolvePermissionWithUi(diffReq, {
			profileId: "default",
			approvalMode: "accept-edits",
			ctx,
		});
		expect(autoEditRes).toEqual({ outcome: { outcome: "selected", optionId: "once-1" } });
		expect(seenPrompts).toHaveLength(1);

		// Pre-aborted signal fails closed immediately without prompting UI
		const abortedController = new AbortController();
		abortedController.abort();
		const cancelled = await resolvePermissionWithUi(
			diffReq,
			{ profileId: "default", approvalMode: "default", ctx },
			{ signal: abortedController.signal },
		);
		expect(cancelled).toEqual({ outcome: { outcome: "cancelled" } });
		expect(seenPrompts).toHaveLength(1);
	});

	test("resolveElicitationWithUi supports declinableFormDialog (HTML escaping, accept/decline/cancel, secret, defaults, array checkboxes) and askDialog multi-select + signal", async () => {
		const seenHtml: string[] = [];
		const seenSignals: Array<AbortSignal | undefined> = [];
		let formResponse: OmpFormDialogResult | OmpFormDismissal = {
			data: {
				secretToken: "s3cr3t",
				tags: ["alpha", "gamma"],
				retries: "3",
				confirmDeploy: "true",
			},
		};

		const formCtx: OmpExtensionContext = {
			hasUI: true,
			cwd: "/repo",
			ui: {
				async select() {
					return undefined;
				},
				async confirm() {
					return false;
				},
				async input() {
					return undefined;
				},
				async declinableFormDialog(html, dialogOptions) {
					seenHtml.push(html);
					seenSignals.push(dialogOptions?.signal);
					return formResponse;
				},
				notify() {},
				setStatus() {},
			},
		};

		const ac = new AbortController();
		const schemaReq = {
			message: 'Configure <script>alert("xss")</script> deployment',
			requestedSchema: {
				type: "object",
				required: ["secretToken", "tags"],
				properties: {
					secretToken: {
						type: "string",
						title: 'API <Token> "quoted"',
						format: "password",
						writeOnly: true,
					},
					tags: {
						type: "array",
						title: "Targets",
						items: { type: "string", enum: ["alpha", "beta", "gamma"] },
						default: ["alpha"],
					},
					retries: {
						type: "integer",
						default: 2,
						minimum: 1,
						maximum: 10,
					},
					confirmDeploy: {
						type: "boolean",
						default: false,
					},
				},
			},
		};

		// 1. accept
		const accepted = await resolveElicitationWithUi(schemaReq, formCtx, { signal: ac.signal });
		expect(accepted).toEqual({
			action: "accept",
			content: {
				secretToken: "s3cr3t",
				tags: ["alpha", "gamma"],
				retries: 3,
				confirmDeploy: true,
			},
		});
		expect(seenSignals[0]).toBe(ac.signal);
		expect(seenHtml[0]).not.toContain("<script>");
		expect(seenHtml[0]).toContain("&lt;script&gt;");
		expect(seenHtml[0]).toContain('type="password"');
		expect(seenHtml[0]).toContain('type="checkbox"');
		expect(seenHtml[0]).toContain('value="alpha" checked');

		// 2. decline
		formResponse = "decline";
		expect(await resolveElicitationWithUi(schemaReq, formCtx)).toEqual({ action: "decline" });

		// 3. cancel
		formResponse = "cancel";
		expect(await resolveElicitationWithUi(schemaReq, formCtx)).toEqual({ action: "cancel" });

		// 4. askDialog multi-select array enums + signal forwarding when declinableFormDialog is absent
		const askQuestions: OmpAskDialogQuestion[][] = [];
		const askSignals: Array<AbortSignal | undefined> = [];
		const askCtx: OmpExtensionContext = {
			hasUI: true,
			cwd: "/repo",
			ui: {
				async select() {
					return undefined;
				},
				async confirm() {
					return false;
				},
				async input() {
					return undefined;
				},
				async askDialog(questions, dialogOptions) {
					askQuestions.push(questions);
					askSignals.push(dialogOptions?.signal);
					return {
						kind: "submit",
						results: [
							{
								id: "features",
								question: "Pick features",
								options: ["lint", "test", "docs"],
								multi: true,
								selectedOptions: ["lint", "docs"],
							},
						],
					};
				},
				notify() {},
				setStatus() {},
			},
		};

		const multiRes = await resolveElicitationWithUi(
			{
				message: "Select features",
				requestedSchema: {
					type: "object",
					properties: {
						features: {
							type: "array",
							description: "Pick features",
							items: { type: "string", enum: ["lint", "test", "docs"] },
						},
					},
				},
			},
			askCtx,
			{ signal: ac.signal },
		);
		expect(askQuestions[0]?.[0]?.multi).toBe(true);
		expect(askSignals[0]).toBe(ac.signal);
		expect(multiRes).toEqual({ action: "accept", content: { features: ["lint", "docs"] } });

		// 5. Field-by-field fallback honors secret: true and prop.default
		const inputCalls: Array<{ placeholder?: string; opts?: OmpDialogOptions }> = [];
		const fallbackCtx: OmpExtensionContext = {
			hasUI: true,
			cwd: "/repo",
			ui: {
				async select() {
					return undefined;
				},
				async confirm() {
					return true;
				},
				async input(_title, placeholder, opts) {
					inputCalls.push({ placeholder, opts });
					return opts?.secret ? "masked-pw" : "";
				},
				notify() {},
				setStatus() {},
			},
		};
		const fbRes = await resolveElicitationWithUi(
			{
				message: "Credentials",
				requestedSchema: {
					type: "object",
					properties: {
						pass: { type: "string", writeOnly: true },
						host: { type: "string", default: "localhost" },
					},
				},
			},
			fallbackCtx,
			{ signal: ac.signal },
		);
		expect(inputCalls[0]?.opts?.secret).toBe(true);
		expect(inputCalls[0]?.opts?.signal).toBe(ac.signal);
		expect(inputCalls[1]?.placeholder).toBe("localhost");
		expect(fbRes).toEqual({ action: "accept", content: { pass: "masked-pw", host: "localhost" } });
	});

	test("wires valid runtime rules (without KDL-only default-model), buildModelDiscoveryEnv for metered discovery, usage onSnapshot auto-heal, mode sync, flags, shortcuts, and OMP lifecycle events", async () => {
		const rootDir = makeTempDir("omp-agy-w2b-events-");
		const seenDiscoveryEnvs: Array<Record<string, string | undefined>> = [];
		const runner: AgyCommandRunner = {
			async exec(_bin, args, opts) {
				if (args.includes("models")) {
					seenDiscoveryEnvs.push({ ...opts.env });
					return { exitCode: 0, stdout: SAMPLE_MODELS_TSV, stderr: "" };
				}
				if (args.includes("usage")) {
					return { exitCode: 0, stdout: SAMPLE_USAGE_JSON, stderr: "" };
				}
				return { exitCode: 0, stdout: "", stderr: "" };
			},
		};

		const closedSessions: string[] = [];
		const fakeEngine = createFakeEngine();
		fakeEngine.engine.closeSession = async id => {
			closedSessions.push(id);
		};

		const fixedClock: Clock = { now: () => Date.parse("2026-12-20T12:00:00Z") };
		const nxtPolicy = new NxtPolicyAdapter({
			providerId: DEFAULT_PROVIDER_ID,
			billingPolicy: {
				schema: "nxt.billing-policy.v1",
				subscriptionProviders: [DEFAULT_PROVIDER_ID],
				meteredProviders: ["google"],
			},
			subagentPolicy: {
				schema: "nxt.subagent-model-policy.v1",
				proibidos: [`${DEFAULT_PROVIDER_ID}/gemini-4-neon`],
			},
		});

		const instance = createAntigravityExtension({
			rootDir,
			runner,
			clock: fixedClock,
			engine: fakeEngine.engine,
			disableAutoNxtPolicy: true,
			policyAdapters: [nxtPolicy],
			env: { HOME: rootDir, MY_DISCOVERY_KEY: "AIzaSyDiscoveryKey1234567890abcdefghijk" },
		});

		// Register flags, shortcuts, entries, session name capture
		const registeredFlags = new Map<string, { type: string; default?: boolean | string }>();
		const flagValues = new Map<string, boolean | string>([
			["agy-mode", "accept-edits"],
			["agy-sandbox", true],
		]);
		const registeredShortcuts = new Map<string, (ctx: OmpExtensionContext) => Promise<void> | void>();
		const appendedEntries: Array<{ customType: string; data: unknown }> = [];
		const harness = createMockOmpApi();
		const fullApi: OmpExtensionApi = {
			...harness.api,
			registerFlag(name, opts) {
				registeredFlags.set(name, opts);
			},
			getFlag(name) {
				return flagValues.get(name);
			},
			getShortcutConflict() {
				return undefined;
			},
			registerShortcut(shortcut, opts) {
				registeredShortcuts.set(shortcut, opts.handler);
			},
			appendEntry(customType, data) {
				appendedEntries.push({ customType, data });
			},
		};

		instance.register(fullApi);

		// 1. Valid runtime rules (never KDL-only `default-model`) + CLI flags + Alt+G shortcut registered
		const provider = harness.providers.get(DEFAULT_PROVIDER_ID)!;
		expect("default-model" in (provider.rules ?? {})).toBe(false);
		expect(provider.rules?.["pricing-status"]).toBe("included");
		expect(provider.rules?.["requires-native-tools"]).toBe(true);
		expect(registeredFlags.has("agy-profile")).toBe(true);
		expect(registeredFlags.has("agy-mode")).toBe(true);
		expect(registeredFlags.has("agy-sandbox")).toBe(true);
		expect(registeredShortcuts.has(DEFAULT_PANEL_SHORTCUT)).toBe(true);
		expect(harness.events.has("session_before_compact")).toBe(false);
		expect(harness.events.has("session_compact")).toBe(true);

		// 2. fetchDynamicModels uses buildModelDiscoveryEnv (preserving gemini-api-key env)
		instance.profileStore.upsertProfile({
			id: "api-default",
			label: "API Key Profile",
			kind: "gemini-api-key",
			authMethod: "gemini-api-key",
			billingClass: "metered",
			storage: "isolated",
			apiKeyEnvVar: "MY_DISCOVERY_KEY",
			priority: 0,
			enabled: true,
		});
		const cfg = instance.profileStore.load();
		cfg.defaultProfileId = "api-default";
		instance.profileStore.save(cfg);

		await provider.fetchDynamicModels?.("agy-managed");
		expect(seenDiscoveryEnvs.at(-1)?.GEMINI_API_KEY).toBe("AIzaSyDiscoveryKey1234567890abcdefghijk");

		// Restore default subscription profile for status & usage tests
		const cfg2 = instance.profileStore.load();
		cfg2.defaultProfileId = "default";
		instance.profileStore.save(cfg2);

		// 3. Status bar shows mode from --agy-mode and hides when foreign provider active
		const widgets: Array<{ key: string; content: OmpWidgetContent }> = [];
		const workingMessages: Array<string | undefined> = [];
		const uiMock = createMockUiContext({ sessionId: "sess-w2b" });
		uiMock.ctx.ui.setWidget = (key, content) => {
			widgets.push({ key, content });
		};
		uiMock.ctx.ui.setWorkingMessage = msg => {
			workingMessages.push(msg);
		};

		await harness.events.get("session_start")?.[0]?.({}, uiMock.ctx);
		expect(uiMock.statuses.at(-1)?.text).toBe("[default · accept-edits]");

		// Mode sync via ctx.mode === "plan" overrides sessionMode to "plan"
		uiMock.ctx.mode = "plan";
		const streamPlan = provider.streamSimple(
			{ ...provider.models[0]!, provider: DEFAULT_PROVIDER_ID, api: DEFAULT_API_ID },
			{ messages: [{ role: "user", content: "plan this" }] },
			{ sessionId: "sess-w2b" },
		);
		await streamPlan.result();
		expect(fakeEngine.streamCalls.at(-1)?.options?.sessionMode).toBe("plan");
		uiMock.ctx.mode = "tui";

		// Usage onSnapshot heals cooldown & refreshes status bar automatically
		instance.accountRouter.recordError(
			"default",
			{
				kind: "quota_exhausted",
				status: 429,
				code: "RESOURCE_EXHAUSTED",
				message: "Quota reached",
				retryable: true,
				rotatable: true,
				resetsAtMs: fixedClock.now() + 3_600_000,
			},
			"gemini",
		);
		expect(instance.accountRouter.getCooldowns("default").some(c => c.state === "cooldown_timed")).toBe(true);
		await provider.usage?.fetchUsage({ provider: DEFAULT_PROVIDER_ID });
		expect(instance.accountRouter.getCooldowns("default").every(c => c.state === "healthy")).toBe(true);
		expect(uiMock.statuses.at(-1)?.text).toContain("G:74%");

		// Foreign provider on turn_start / retry_fallback_applied hides STATUS_BAR_KEY cleanly!
		const foreignCtx: OmpExtensionContext = {
			...uiMock.ctx,
			model: { id: "claude-sonnet-4", provider: "anthropic" },
		};
		await harness.events.get("turn_start")?.[0]?.({ type: "turn_start" }, foreignCtx);
		expect(uiMock.statuses.at(-1)).toEqual({ key: STATUS_BAR_KEY, text: undefined });

		await harness.events.get("retry_fallback_applied")?.[0]?.(
			{ type: "retry_fallback_applied", from: `${DEFAULT_PROVIDER_ID}/gemini-4-neon`, to: "openai/gpt-5", role: "default" },
			uiMock.ctx,
		);
		expect(uiMock.statuses.at(-1)).toEqual({ key: STATUS_BAR_KEY, text: undefined });

		// 4. session_clear / session_branch / session_tree close live session, clear UI, and appendEntry
		await harness.events.get("session_branch")?.[0]?.({ reason: "fork" }, uiMock.ctx);
		expect(closedSessions).toContain("sess-w2b");
		expect(widgets.at(-1)).toEqual({ key: PLAN_WIDGET_KEY, content: undefined });
		expect(workingMessages.at(-1)).toBeUndefined();
		expect(appendedEntries.some(e => e.customType === "antigravity-acp-state")).toBe(true);

		await harness.events.get("session_clear")?.[0]?.({}, uiMock.ctx);
		expect(closedSessions.length).toBeGreaterThanOrEqual(2);

		// 5. tool_result 0ms audio/video nudge on failed `read` AND real OMP 19.4.1 non-error binary notice (+ selectors)
		const toolResultHandler = harness.events.get("tool_result")?.[0] as
			| ((event: unknown, ctx: OmpExtensionContext) => unknown)
			| undefined;
		const expectedMediaNudge = {
			additionalContext:
				"Tip: Use the `antigravity_inspect_media` tool to inspect local audio/video files via Google Antigravity's multimodal reader.",
		};
		expect(
			toolResultHandler?.(
				{ type: "tool_result", toolName: "read", isError: true, input: { path: "/tmp/interview.mp3" } },
				uiMock.ctx,
			),
		).toEqual(expectedMediaNudge);
		expect(
			toolResultHandler?.(
				{
					type: "tool_result",
					toolName: "read",
					isError: false,
					input: { path: "/tmp/interview.mp3?q=transcribe" },
					content: [
						{
							type: "text",
							text: "[Cannot read binary file '/tmp/interview.mp3' (audio/mpeg); not valid UTF-8 text. Use ':raw' to read bytes verbatim.]",
						},
					],
				},
				uiMock.ctx,
			),
		).toEqual(expectedMediaNudge);
		expect(
			toolResultHandler?.(
				{
					type: "tool_result",
					toolName: "read",
					isError: false,
					input: { path: "/tmp/demo.mp4:raw" },
					content: [
						{
							type: "text",
							text: "[Cannot read binary file '/tmp/demo.mp4' (video/mp4); not valid UTF-8 text. Use ':raw' to read bytes verbatim.]",
						},
					],
				},
				uiMock.ctx,
			),
		).toEqual(expectedMediaNudge);
		expect(
			toolResultHandler?.(
				{
					type: "tool_result",
					toolName: "read",
					isError: false,
					input: { path: "/tmp/interview.mp3" },
					content: [{ type: "text", text: "raw bytes or transcript text" }],
				},
				uiMock.ctx,
			),
		).toBeUndefined();
		expect(
			toolResultHandler?.(
				{
					type: "tool_result",
					toolName: "read",
					isError: false,
					input: { path: "/tmp/main.ts:1-20" },
					content: [{ type: "text", text: "[Cannot read binary file '/tmp/main.ts']" }],
				},
				uiMock.ctx,
			),
		).toBeUndefined();
		expect(
			toolResultHandler?.(
				{ type: "tool_result", toolName: "read", isError: true, input: { path: "/tmp/main.ts" } },
				uiMock.ctx,
			),
		).toBeUndefined();

		// 6. before_subagent_spawn evaluates NxtPolicyAdapter cleanly
		const spawnHandler = harness.events.get("before_subagent_spawn")?.[0] as
			| ((event: unknown, ctx: OmpExtensionContext) => Promise<unknown>)
			| undefined;
		const blockedSpawn = await spawnHandler?.(
			{
				type: "before_subagent_spawn",
				agent: "researcher",
				invocationKind: "task",
				patterns: [`${DEFAULT_PROVIDER_ID}/gemini-4-neon`],
			},
			uiMock.ctx,
		);
		expect(blockedSpawn).toMatchObject({ block: true });

		const filteredSpawn = await spawnHandler?.(
			{
				type: "before_subagent_spawn",
				agent: "researcher",
				invocationKind: "task",
				patterns: [`${DEFAULT_PROVIDER_ID}/gemini-4-neon`, `${DEFAULT_PROVIDER_ID}/gemini-4-carbon`],
			},
			uiMock.ctx,
		);
		expect(filteredSpawn).toMatchObject({ model: [`${DEFAULT_PROVIDER_ID}/gemini-4-carbon`] });

		// 7. getShortcutConflict skips registering shortcut when occupied
		const conflictHarness = createMockOmpApi();
		const conflictShortcuts = new Set<string>();
		instance.register({
			...conflictHarness.api,
			getShortcutConflict: () => ({ kind: "keybinding" }),
			registerShortcut: s => {
				conflictShortcuts.add(s);
			},
		});
		expect(conflictShortcuts.has(DEFAULT_PANEL_SHORTCUT)).toBe(false);

		await instance.shutdown();
	});

	test("wires real AntigravityEngine callbacks (onSessionTitle, onPlanUpdate, onWorkingStatus, onAvailableCommands) and guards subagents", async () => {
		const rootDir = makeTempDir("omp-agy-w2b-callbacks-");
		const { runner } = createFakeRunner();

		const fakeHostPool = {
			stats: () => ({ totalHosts: 1, aliveHosts: 1, activeHosts: 1, totalInFlight: 0, totalQueued: 0, queuedRequests: 0, profiles: [] }),
			async acquire(params: { handlers?: { onSessionUpdate?: (u: unknown) => void } }) {
				let updateHandler = params.handlers?.onSessionUpdate;
				return {
					profileId: "default",
					bindSession(_id: string, handlers?: { onSessionUpdate?: (u: unknown) => void }) {
						if (handlers?.onSessionUpdate) updateHandler = handlers.onSessionUpdate;
						return () => {};
					},
					release() {},
					client: {
						alive: true,
						async authenticate() {},
						async sessionNew() {
							return { sessionId: "agy-cb-1", configOptions: [] };
						},
						async sessionLoad() {
							return { sessionId: "agy-cb-1", configOptions: [] };
						},
						async sessionResume() {
							return { sessionId: "agy-cb-1", configOptions: [] };
						},
						async sessionSetConfigOption() {
							return [];
						},
						async sessionSetMode() {},
						async sessionPrompt() {
							updateHandler?.({
								kind: "available_commands_update",
								sessionId: "agy-cb-1",
								commands: [{ name: "grill-me", description: "Design Q&A" }],
							});
							updateHandler?.({
								kind: "session_info_update",
								sessionId: "agy-cb-1",
								title: "Refactor auth pipeline",
							});
							updateHandler?.({
								kind: "plan",
								sessionId: "agy-cb-1",
								entries: [
									{ content: "Audit routes", status: "completed" },
									{ content: "Add tests", status: "in_progress" },
								],
							});
							updateHandler?.({
								kind: "agent_thought_chunk",
								sessionId: "agy-cb-1",
								text: "Thinking...",
							});
							updateHandler?.({
								kind: "agent_message_chunk",
								sessionId: "agy-cb-1",
								text: "Done.",
							});
							return { stopReason: "end_turn" };
						},
						async sessionCancel() {},
						async sessionClose() {},
						async close() {},
					},
				};
			},
			async applySessionConfig() {
				return { configOptions: [] };
			},
			async shutdownAll() {},
		};

		const instance = createAntigravityExtension({
			rootDir,
			runner,
			hostPool: fakeHostPool as unknown as import("../src/core/acp-host-pool.ts").AcpHostPool,
			disableAutoNxtPolicy: true,
			env: { HOME: rootDir },
		});

		const sessionNames: string[] = [];
		const harness = createMockOmpApi();
		instance.register({
			...harness.api,
			getSessionName: () => undefined,
			setSessionName: name => {
				sessionNames.push(name);
			},
		});

		const widgets: Array<{ key: string; content: OmpWidgetContent }> = [];
		const workingMsgs: Array<string | undefined> = [];
		const mainUi = createMockUiContext({
			sessionId: "sess-cb-main",
			agent: { kind: "main", id: "main", name: "main", depth: 0 },
		});
		mainUi.ctx.ui.setWidget = (key, content) => widgets.push({ key, content });
		mainUi.ctx.ui.setWorkingMessage = msg => workingMsgs.push(msg);

		await harness.events.get("session_start")?.[0]?.({}, mainUi.ctx);

		const provider = harness.providers.get(DEFAULT_PROVIDER_ID)!;
		const stream = provider.streamSimple(
			{ ...provider.models[0]!, provider: DEFAULT_PROVIDER_ID, api: DEFAULT_API_ID },
			{ messages: [{ role: "user", content: "run callbacks" }] },
			{ sessionId: "sess-cb-main" },
		);
		await stream.result();

		expect(sessionNames).toEqual(["Refactor auth pipeline"]);
		expect(instance.getAvailableCommands("sess-cb-main").map(c => c.name)).toEqual(["grill-me"]);
		expect(workingMsgs.some(m => typeof m === "string" && m.length > 0)).toBe(true);
		expect(workingMsgs.at(-1)).toBeUndefined();

		const planWidget = widgets.find(w => w.key === PLAN_WIDGET_KEY && typeof w.content === "function");
		expect(planWidget).toBeDefined();
		if (planWidget && typeof planWidget.content === "function") {
			const rows = planWidget.content(
				{ requestRender() {}, size: () => ({ columns: 80, rows: 24 }) },
				{ bold: t => t, fg: (_c, t) => t },
			).render(80);
			expect(rows[0]).toContain("Antigravity Plan (1/2)");
			expect(rows.some(r => r.includes("✓ Audit routes"))).toBe(true);
			expect(rows.some(r => r.includes("▸ Add tests"))).toBe(true);
		}

		await instance.shutdown();
	});
});
