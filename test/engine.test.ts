import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AccountRouter } from "../src/core/account-router.ts";
import {
	AcpRpcError,
	type AcpSessionHandlers,
	type AcpSessionLoadParams,
	type AcpSessionNewParams,
	type AcpSessionPromptParams,
	type AcpSessionResumeParams,
	type AcpSessionSetConfigOptionParams,
	type AcpSessionSetModeParams,
} from "../src/core/acp-client.ts";
import {
	AcpHostPool,
	type AcpHostAcquireParams,
	type AppliedSessionConfigResult,
	type DesiredSessionConfig,
} from "../src/core/acp-host-pool.ts";
import {
	AntigravityEngine,
	type EngineAcpClient,
	type EngineHostLease,
	type EngineHostPool,
	type EngineMcpBridge,
} from "../src/core/engine.ts";
import type { McpBridgeOptions } from "../src/core/mcp-bridge.ts";
import { AgyModelCatalog } from "../src/core/models.ts";
import { ProfileStore } from "../src/core/profiles.ts";
import { SessionStore } from "../src/core/session-store.ts";
import type {
	AccountProfile,
	AcpAvailableCommand,
	AcpConfigOption,
	AcpElicitationRequest,
	AcpElicitationResponse,
	AcpMcpServerHttp,
	AcpMcpServerSpec,
	AcpPermissionRequest,
	AcpPermissionResponse,
	AcpPromptResult,
	AcpSessionInfo,
	AcpSessionUpdate,
	AgyApprovalMode,
	AssistantMessageEvent,
	Clock,
	OmpContext,
	OmpLiveSteering,
	OmpLiveSteeringClaim,
	OmpModel,
	ProfilesConfigFile,
	UserMessage,
} from "../src/core/types.ts";

const TEST_MODEL: OmpModel = {
	id: "gemini-4-neon",
	name: "Gemini 4 Neon",
	provider: "antigravity-native",
	api: "antigravity-native-acp",
	reasoning: true,
	thinking: {
		mode: "effort",
		efforts: ["low", "medium", "high", "xhigh"],
		defaultLevel: "high",
		requiresEffort: true,
	},
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_048_576,
	maxTokens: 65_536,
};

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-engine-"));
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

async function collectEvents(
	stream: AsyncIterable<AssistantMessageEvent>,
): Promise<AssistantMessageEvent[]> {
	const out: AssistantMessageEvent[] = [];
	for await (const ev of stream) {
		out.push(ev);
	}
	return out;
}

interface FakePromptContext {
	profileId: string;
	params: AcpSessionPromptParams;
	mcpServers: AcpMcpServerSpec[];
	emitUpdate: (update: AcpSessionUpdate) => void;
	requestPermission: (
		req: AcpPermissionRequest,
		options?: { signal?: AbortSignal },
	) => Promise<AcpPermissionResponse>;
	requestElicitation: (
		req: AcpElicitationRequest,
		options?: { signal?: AbortSignal },
	) => Promise<AcpElicitationResponse>;
}

class FakeAcpClient implements EngineAcpClient {
	alive = true;
	readonly profileId: string;
	readonly sessionHandlers = new Map<string, AcpSessionHandlers>();
	readonly sessionMcpServers = new Map<string, AcpMcpServerSpec[]>();
	readonly authenticateCalls: string[] = [];
	readonly cancelCalls: string[] = [];
	readonly closeCalls: string[] = [];
	readonly resumeCalls: AcpSessionResumeParams[] = [];
	readonly loadCalls: AcpSessionLoadParams[] = [];
	readonly newCalls: AcpSessionNewParams[] = [];
	readonly promptCalls: AcpSessionPromptParams[] = [];
	readonly appliedConfigs: Array<{ sessionId: string; desired: DesiredSessionConfig }> = [];

	#nextSessionSeq = 1;
	onSessionNew?: (params: AcpSessionNewParams) => Promise<AcpSessionInfo>;
	onSessionResume?: (params: AcpSessionResumeParams) => Promise<AcpSessionInfo>;
	onSessionLoad?: (params: AcpSessionLoadParams) => Promise<AcpSessionInfo>;
	onSessionCancel?: (sessionId: string) => Promise<void>;
	onSessionClose?: (sessionId: string) => Promise<void>;
	onSessionPrompt: (ctx: FakePromptContext) => Promise<AcpPromptResult>;

	constructor(
		profileId: string,
		onSessionPrompt: (ctx: FakePromptContext) => Promise<AcpPromptResult>,
	) {
		this.profileId = profileId;
		this.onSessionPrompt = onSessionPrompt;
	}

	async authenticate(methodId: string): Promise<void> {
		this.authenticateCalls.push(methodId);
	}

	async sessionNew(params: AcpSessionNewParams): Promise<AcpSessionInfo> {
		this.newCalls.push(params);
		if (this.onSessionNew) {
			const info = await this.onSessionNew(params);
			this.sessionMcpServers.set(info.sessionId, params.mcpServers ?? []);
			return info;
		}
		const sessionId = `${this.profileId}-agy-${this.#nextSessionSeq++}`;
		this.sessionMcpServers.set(sessionId, params.mcpServers ?? []);
		return {
			sessionId,
			configOptions: [
				{
					id: "model",
					category: "model",
					currentValue: "gemini-4-neon",
					options: [{ value: "gemini-4-neon" }, { value: "gemini-4-hydrogen" }],
				},
				{
					id: "thought_level",
					category: "thought_level",
					currentValue: "medium",
					options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
				},
			],
			modes: {
				currentModeId: "default",
				availableModes: [{ id: "default" }, { id: "accept-edits" }, { id: "auto" }, { id: "plan" }],
			},
		};
	}

	async sessionResume(params: AcpSessionResumeParams): Promise<AcpSessionInfo> {
		this.resumeCalls.push(params);
		this.sessionMcpServers.set(params.sessionId, params.mcpServers ?? []);
		if (this.onSessionResume) {
			return this.onSessionResume(params);
		}
		return {
			sessionId: params.sessionId,
			configOptions: [
				{
					id: "model",
					category: "model",
					currentValue: "gemini-4-neon",
					options: [{ value: "gemini-4-neon" }, { value: "gemini-4-hydrogen" }],
				},
				{
					id: "thought_level",
					category: "thought_level",
					currentValue: "high",
					options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
				},
			],
			modes: {
				currentModeId: "default",
				availableModes: [{ id: "default" }, { id: "accept-edits" }, { id: "auto" }, { id: "plan" }],
			},
		};
	}

	async sessionLoad(params: AcpSessionLoadParams): Promise<AcpSessionInfo> {
		this.loadCalls.push(params);
		this.sessionMcpServers.set(params.sessionId, params.mcpServers ?? []);
		if (this.onSessionLoad) {
			return this.onSessionLoad(params);
		}
		return {
			sessionId: params.sessionId,
			configOptions: [
				{
					id: "model",
					category: "model",
					currentValue: "gemini-4-neon",
					options: [{ value: "gemini-4-neon" }],
				},
				{
					id: "thought_level",
					category: "thought_level",
					currentValue: "low",
					options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
				},
			],
			modes: {
				currentModeId: "default",
				availableModes: [{ id: "default" }, { id: "accept-edits" }, { id: "plan" }],
			},
		};
	}

	async sessionSetConfigOption(_params: AcpSessionSetConfigOptionParams): Promise<AcpConfigOption[]> {
		return [];
	}

	async sessionSetMode(_params: AcpSessionSetModeParams): Promise<void> {}

	async sessionPrompt(params: AcpSessionPromptParams): Promise<AcpPromptResult> {
		this.promptCalls.push(params);
		const emitUpdate = (update: AcpSessionUpdate): void => {
			this.sessionHandlers.get(params.sessionId)?.onSessionUpdate?.(update);
		};
		const requestPermission = async (
			req: AcpPermissionRequest,
			options?: { signal?: AbortSignal },
		): Promise<AcpPermissionResponse> => {
			const handler = this.sessionHandlers.get(params.sessionId)?.onPermissionRequest;
			if (!handler) return { outcome: { outcome: "cancelled" } };
			return handler(req, options);
		};
		const requestElicitation = async (
			req: AcpElicitationRequest,
			options?: { signal?: AbortSignal },
		): Promise<AcpElicitationResponse> => {
			const handler = this.sessionHandlers.get(params.sessionId)?.onElicitationRequest;
			if (!handler) return { action: "decline" };
			return handler(req, options);
		};
		return this.onSessionPrompt({
			profileId: this.profileId,
			params,
			mcpServers: this.sessionMcpServers.get(params.sessionId) ?? [],
			emitUpdate,
			requestPermission,
			requestElicitation,
		});
	}

	async sessionCancel(sessionId: string): Promise<void> {
		this.cancelCalls.push(sessionId);
		if (this.onSessionCancel) {
			return this.onSessionCancel(sessionId);
		}
	}

	async sessionClose(sessionId: string): Promise<void> {
		this.closeCalls.push(sessionId);
		if (this.onSessionClose) {
			return this.onSessionClose(sessionId);
		}
	}

	async close(): Promise<void> {
		this.alive = false;
	}
}

class FakeHostPool implements EngineHostPool {
	readonly clients = new Map<string, FakeAcpClient>();
	readonly acquireCalls: AcpHostAcquireParams[] = [];
	readonly appliedConfigs: Array<{ profileId: string; sessionId: string; desired: DesiredSessionConfig }> = [];
	readonly shutdownAllCalls: Array<number | undefined> = [];
	readonly bufferedCommands = new Map<string, AcpAvailableCommand[]>();
	readonly bufferedSessionInfo = new Map<string, { title?: string; updatedAt?: string }>();
	activeLeases = 0;

	readonly #onPrompt: (ctx: FakePromptContext) => Promise<AcpPromptResult>;

	constructor(onPrompt: (ctx: FakePromptContext) => Promise<AcpPromptResult>) {
		this.#onPrompt = onPrompt;
	}

	getAvailableCommands(agySessionId: string): AcpAvailableCommand[] {
		const cmds = this.bufferedCommands.get(agySessionId);
		return cmds ? cmds.map(c => ({ ...c })) : [];
	}

	getSessionInfo(agySessionId: string): { title?: string; updatedAt?: string } | undefined {
		const info = this.bufferedSessionInfo.get(agySessionId);
		return info ? { ...info } : undefined;
	}

	getOrCreateClient(profileId: string): FakeAcpClient {
		let client = this.clients.get(profileId);
		if (!client) {
			client = new FakeAcpClient(profileId, this.#onPrompt);
			this.clients.set(profileId, client);
		}
		return client;
	}

	async acquire(params: AcpHostAcquireParams): Promise<EngineHostLease> {
		this.acquireCalls.push(params);
		const client = this.getOrCreateClient(params.profile.id);
		this.activeLeases += 1;
		let released = false;
		const unsubs: Array<() => void> = [];

		return {
			client,
			profileId: params.profile.id,
			bindSession: (agySessionId: string, handlers?: AcpSessionHandlers): (() => void) => {
				if (handlers) {
					client.sessionHandlers.set(agySessionId, handlers);
				}
				const unsub = (): void => {
					if (handlers && client.sessionHandlers.get(agySessionId) === handlers) {
						client.sessionHandlers.delete(agySessionId);
					}
				};
				unsubs.push(unsub);
				return unsub;
			},
			release: (): void => {
				if (released) return;
				released = true;
				for (const fn of unsubs.splice(0)) fn();
				this.activeLeases -= 1;
			},
		};
	}

	async applySessionConfig(
		client: EngineAcpClient,
		session: AcpSessionInfo,
		desired: DesiredSessionConfig,
	): Promise<AppliedSessionConfigResult> {
		const fakeClient = client as FakeAcpClient;
		fakeClient.appliedConfigs.push({ sessionId: session.sessionId, desired });
		this.appliedConfigs.push({
			profileId: fakeClient.profileId,
			sessionId: session.sessionId,
			desired,
		});
		return {
			modelApplied: desired.model ?? desired.modelSlug,
			thoughtLevelApplied: desired.thoughtLevel ?? desired.effort,
			modeApplied: desired.mode,
			configOptions: session.configOptions ?? [],
		};
	}

	async shutdownAll(forceKillMs?: number): Promise<void> {
		this.shutdownAllCalls.push(forceKillMs);
		for (const client of this.clients.values()) {
			await client.close();
		}
		this.clients.clear();
	}
}

function createHarness(options?: {
	rootDir?: string;
	clock?: Clock;
	profilesConfig?: ProfilesConfigFile;
	onPrompt?: (ctx: FakePromptContext) => Promise<AcpPromptResult>;
	silenceWarningMs?: number;
	inactivityTimeoutMin?: number;
	onPermissionRequest?: (
		req: AcpPermissionRequest,
		ctx: { sessionId: string; profileId: string; approvalMode?: AgyApprovalMode },
		reqOptions?: { signal?: AbortSignal },
	) => Promise<AcpPermissionResponse>;
	onElicitationRequest?: (
		req: AcpElicitationRequest,
		ctx: { sessionId: string; profileId: string },
		reqOptions?: { signal?: AbortSignal },
	) => Promise<AcpElicitationResponse>;
	onNotice?: (level: "info" | "warning" | "error", message: string, meta?: Record<string, unknown>) => void;
	onSessionTitle?: (info: { sessionId: string; agySessionId: string; title: string }) => void;
	onPlanUpdate?: (info: {
		sessionId: string;
		agySessionId: string;
		entries: Array<{ content: string; status: string; priority?: string }>;
	}) => void;
	onWorkingStatus?: (info: { sessionId: string; text: string | undefined }) => void;
	onAvailableCommands?: (info: {
		sessionId: string;
		agySessionId: string;
		commands: AcpAvailableCommand[];
	}) => void;
	mcpBridgeFactory?: (options: McpBridgeOptions) => EngineMcpBridge;
}) {
	const rootDir = options?.rootDir ?? makeTempDir();
	const clock = options?.clock ?? { now: () => 1_765_000_000_000 };
	const profileStore = new ProfileStore({ rootDir, clock });
	if (options?.profilesConfig) {
		profileStore.save(options.profilesConfig);
	} else {
		profileStore.load();
	}
	const accountRouter = new AccountRouter({
		profileStore,
		providerId: "antigravity-native",
		clock,
	});
	const hostPool = new FakeHostPool(
		options?.onPrompt ??
			(async () => ({
				stopReason: "end_turn",
			})),
	);
	const modelCatalog = new AgyModelCatalog({ clock });
	const sessionStore = new SessionStore({ rootDir, clock });
	const engine = new AntigravityEngine({
		providerId: "antigravity-native",
		apiId: "antigravity-native-acp",
		binaryPath: "agy",
		profileStore,
		accountRouter,
		hostPool,
		modelCatalog,
		sessionStore,
		clock,
		silenceWarningMs: options?.silenceWarningMs ?? 600_000,
		inactivityTimeoutMin: options?.inactivityTimeoutMin ?? 0,
		onPermissionRequest: options?.onPermissionRequest,
		onElicitationRequest: options?.onElicitationRequest,
		onNotice: options?.onNotice,
		onSessionTitle: options?.onSessionTitle,
		onPlanUpdate: options?.onPlanUpdate,
		onWorkingStatus: options?.onWorkingStatus,
		onAvailableCommands: options?.onAvailableCommands,
		mcpBridgeFactory: options?.mcpBridgeFactory,
	});

	return {
		rootDir,
		clock,
		profileStore,
		accountRouter,
		hostPool,
		modelCatalog,
		sessionStore,
		engine,
	};
}

function makeOverflowProfilesConfig(): ProfilesConfigFile {
	const primary: AccountProfile = {
		id: "default",
		label: "Primary",
		kind: "agy-acp",
		authMethod: "oauth-personal",
		billingClass: "subscription",
		storage: "default",
		priority: 0,
		reservePct: 15,
		maxInFlight: 4,
		enabled: true,
	};
	const backup: AccountProfile = {
		id: "work",
		label: "Work Overflow",
		kind: "agy-acp",
		authMethod: "oauth-business",
		billingClass: "subscription",
		storage: "isolated",
		priority: 1,
		reservePct: 15,
		maxInFlight: 4,
		enabled: true,
	};
	return {
		version: 1,
		defaultProfileId: "default",
		profiles: [primary, backup],
		rules: [
			{
				id: "default-with-overflow",
				match: {},
				profileId: "default",
				overflow: ["work"],
				notifyOnOverflow: true,
			},
		],
	};
}

describe("AntigravityEngine", () => {
	test("structural compatibility: real AcpHostPool, ProfileStore, AccountRouter, AgyModelCatalog, SessionStore satisfy AntigravityEngineOptions", () => {
		const rootDir = makeTempDir();
		const profileStore = new ProfileStore({ rootDir });
		const accountRouter = new AccountRouter({ profileStore, providerId: "antigravity-native" });
		const hostPool = new AcpHostPool({
			binaryPath: "agy",
			buildProfileEnv: p => profileStore.buildAgyRuntimeEnv(p),
		});
		const modelCatalog = new AgyModelCatalog();
		const sessionStore = new SessionStore({ rootDir });

		const engine = new AntigravityEngine({
			providerId: "antigravity-native",
			apiId: "antigravity-native-acp",
			binaryPath: "agy",
			profileStore,
			accountRouter,
			hostPool,
			modelCatalog,
			sessionStore,
		});
		expect(engine.providerId).toBe("antigravity-native");
		expect(engine.getStepDisplay()).toBe("inline");
		engine.setStepDisplay("cards");
		expect(engine.getStepDisplay()).toBe("cards");
	});

	test("normal turn streams thinking + native tool step + text + usage and flushes sessionStore synchronously before done", async () => {
		let persistedBeforeDone = false;
		let rootDirRef = "";

		const harness = createHarness({
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "agent_thought_chunk",
					sessionId: ctx.params.sessionId,
					text: "Planning edit...",
				});
				ctx.emitUpdate({
					kind: "tool_call",
					sessionId: ctx.params.sessionId,
					toolCallId: "native-1",
					title: "edit_file",
					toolKind: "edit",
					status: "in_progress",
					locations: [{ path: "src/index.ts", line: 10 }],
				});
				ctx.emitUpdate({
					kind: "tool_call_update",
					sessionId: ctx.params.sessionId,
					toolCallId: "native-1",
					status: "completed",
					diff: "--- a/src/index.ts\n+++ b/src/index.ts\n+export const ok = true;",
				});
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "Updated src/index.ts successfully.",
				});
				ctx.emitUpdate({
					kind: "usage_update",
					sessionId: ctx.params.sessionId,
					used: 31_415,
					size: 1_048_576,
				});
				return {
					stopReason: "end_turn",
					usage: {
						inputTokens: 20_000,
						outputTokens: 450,
						cachedReadTokens: 10_000,
						thoughtTokens: 320,
						totalTokens: 30_450,
					},
				};
			},
		});
		rootDirRef = harness.rootDir;

		const stream = harness.engine.streamSimple(
			TEST_MODEL,
			{
				systemPrompt: "MUST NEVER BE FORWARDED TO AGY",
				messages: [{ role: "user", content: "Add ok export" }],
			},
			{ sessionId: "omp-main-1", cwd: "/repo/app", reasoning: "xhigh", sessionMode: "auto_edit" },
		);

		const events: AssistantMessageEvent[] = [];
		for await (const ev of stream) {
			if (ev.type === "done") {
				// Verify sessions.json is ALREADY flushed on disk BEFORE done arrives!
				const freshStore = new SessionStore({ rootDir: rootDirRef });
				persistedBeforeDone = freshStore.get("omp-main-1")?.agyConversationId === "default-agy-1";
			}
			events.push(ev);
		}

		const finalMsg = await stream.result();
		expect(persistedBeforeDone).toBe(true);
		expect(finalMsg.stopReason).toBe("stop");
		expect(finalMsg.usage.contextTokens).toBe(31_415);
		expect(finalMsg.usage.input).toBe(20_000);
		expect(finalMsg.usage.output).toBe(450);
		expect(finalMsg.usage.cacheRead).toBe(10_000);
		expect(finalMsg.usage.reasoningTokens).toBe(320);
		expect(finalMsg.usage.cost.total).toBe(0);
		expect(finalMsg.providerPayload?.conversationId).toBe("default-agy-1");
		expect(finalMsg.providerPayload?.mode).toBe("accept-edits");
		expect(finalMsg.providerPayload?.nativeFileOps).toEqual([{ kind: "edit", path: "src/index.ts" }]);
		const thinkingBlock = finalMsg.content.find(b => b.type === "thinking");
		expect(thinkingBlock?.type).toBe("thinking");
		if (thinkingBlock?.type === "thinking") {
			expect(thinkingBlock.thinking).toContain("• edit_file (src/index.ts:10)");
			expect(thinkingBlock.thinking).toContain("✓ edit_file (src/index.ts:10)");
		}
		expect(events.map(e => e.type)).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_delta",
			"thinking_delta",
			"thinking_end",
			"text_start",
			"text_delta",
			"text_end",
			"done",
		]);
		expect(harness.hostPool.activeLeases).toBe(0);
		await harness.engine.shutdown();
	});

	test("re-applies model, thought_level, and mode after session/resume and falls back to session/load", async () => {
		const rootDir = makeTempDir();
		const h1 = createHarness({
			rootDir,
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "Turn 1 done",
				});
				return { stopReason: "end_turn" };
			},
		});

		const s1 = h1.engine.streamSimple(
			TEST_MODEL,
			{ messages: [{ role: "user", content: "First turn" }] },
			{ sessionId: "omp-resume-1", cwd: "/repo/app", reasoning: "high", sessionMode: "default" },
		);
		await s1.result();
		await h1.engine.shutdown();

		// Fresh engine instance simulating `omp -c` process restart where session/resume fails -> session/load succeeds!
		const h2 = createHarness({
			rootDir,
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "Turn 2 resumed",
				});
				return { stopReason: "end_turn" };
			},
		});
		const client2 = h2.hostPool.getOrCreateClient("default");
		client2.onSessionResume = async () => {
			throw new AcpRpcError("Method not found", -32601, undefined, "session/resume");
		};

		const s2 = h2.engine.streamSimple(
			TEST_MODEL,
			{
				messages: [
					{ role: "user", content: "First turn" },
					{
						role: "assistant",
						content: [{ type: "text", text: "Turn 1 done" }],
						api: "antigravity-native-acp",
						provider: "antigravity-native",
						model: "gemini-4-neon",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: 1,
					},
					{ role: "user", content: "Continue" },
				],
			},
			{ sessionId: "omp-resume-1", cwd: "/repo/app", reasoning: "xhigh", sessionMode: "plan" },
		);
		const msg2 = await s2.result();

		expect(msg2.stopReason).toBe("stop");
		expect(client2.resumeCalls.length).toBe(1);
		expect(client2.loadCalls.length).toBe(1);
		expect(client2.loadCalls[0]?.sessionId).toBe("default-agy-1");
		expect(h2.hostPool.appliedConfigs.length).toBe(1);
		expect(h2.hostPool.appliedConfigs[0]?.desired.alwaysReapply).toBe(true);
		expect(h2.hostPool.appliedConfigs[0]?.desired.effort).toBe("xhigh");
		expect(h2.hostPool.appliedConfigs[0]?.desired.mode).toBe("plan");
		await h2.engine.shutdown();
	});

	test("supports true concurrent subagents keyed by options.sessionId with zero cross-talk", async () => {
		const gateA = Promise.withResolvers<void>();
		const gateB = Promise.withResolvers<void>();

		const harness = createHarness({
			onPrompt: async ctx => {
				const text = ctx.params.prompt[0]?.type === "text" ? ctx.params.prompt[0].text : "";
				if (text.includes("sub-A")) {
					ctx.emitUpdate({ kind: "agent_message_chunk", sessionId: ctx.params.sessionId, text: "A1-" });
					await gateA.promise;
					ctx.emitUpdate({ kind: "agent_message_chunk", sessionId: ctx.params.sessionId, text: "A2" });
				} else {
					ctx.emitUpdate({ kind: "agent_message_chunk", sessionId: ctx.params.sessionId, text: "B1-" });
					await gateB.promise;
					ctx.emitUpdate({ kind: "agent_message_chunk", sessionId: ctx.params.sessionId, text: "B2" });
				}
				return { stopReason: "end_turn" };
			},
		});

		const streamA = harness.engine.streamSimple(
			TEST_MODEL,
			{ messages: [{ role: "user", content: "Task for sub-A" }] },
			{ sessionId: "subagent-A", cwd: "/repo" },
		);
		const streamB = harness.engine.streamSimple(
			TEST_MODEL,
			{ messages: [{ role: "user", content: "Task for sub-B" }] },
			{ sessionId: "subagent-B", cwd: "/repo" },
		);

		// Wait briefly so both prompts are simultaneously in-flight
		await Bun.sleep(10);
		expect(harness.hostPool.activeLeases).toBe(2);

		gateB.resolve();
		gateA.resolve();

		const [resA, resB] = await Promise.all([streamA.result(), streamB.result()]);
		expect(resA.content).toEqual([{ type: "text", text: "A1-A2" }]);
		expect(resB.content).toEqual([{ type: "text", text: "B1-B2" }]);
		expect(harness.sessionStore.get("subagent-A")?.agyConversationId).not.toBe(
			harness.sessionStore.get("subagent-B")?.agyConversationId,
		);
		expect(harness.hostPool.activeLeases).toBe(0);
		await harness.engine.shutdown();
	});

	test("deceptive end_turn 403 TOS_VIOLATION fails as errorStatus 403, NEVER masked as stop and NEVER rotated", async () => {
		const notices: Array<{ level: string; message: string }> = [];
		const harness = createHarness({
			profilesConfig: makeOverflowProfilesConfig(),
			onNotice: (level, message) => notices.push({ level, message }),
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "TOS_VIOLATION: Antigravity access suspended for this account.",
				});
				return { stopReason: "end_turn" };
			},
		});

		const stream = harness.engine.streamSimple(
			TEST_MODEL,
			{ messages: [{ role: "user", content: "hello" }] },
			{ sessionId: "tos-sess", cwd: "/repo" },
		);
		const msg = await stream.result();

		expect(msg.stopReason).toBe("error");
		expect(msg.errorStatus).toBe(403);
		expect(msg.errorId).toBeUndefined();
		expect(msg.errorMessage).toContain("TOS_VIOLATION");
		// MUST NOT rotate to overflow "work" profile!
		expect(harness.hostPool.acquireCalls.map(c => c.profile.id)).toEqual(["default"]);
		expect(notices.some(n => n.level === "error" && n.message.includes("TOS_VIOLATION"))).toBe(true);
		await harness.engine.shutdown();
	});

	test("deceptive end_turn 429 quota notice records cooldown and fails closed without overflow; overflows cleanly BEFORE tool/output when configured", async () => {
		// Part A: single profile (no overflow) -> records cooldown & fails with 429
		const hSingle = createHarness({
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "⚠ Individual quota reached. Resets in 2 hours.",
				});
				return { stopReason: "end_turn" };
			},
		});
		const singleRes = await hSingle.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "hello" }] },
				{ sessionId: "quota-single", cwd: "/repo" },
			)
			.result();

		expect(singleRes.stopReason).toBe("error");
		expect(singleRes.errorStatus).toBe(429);
		expect(singleRes.errorId).toBeUndefined();
		expect(singleRes.errorMessage).toContain("Individual quota reached");
		const cooldowns = hSingle.accountRouter.getCooldowns("default");
		expect(cooldowns.some(c => c.scope === "counter:gemini" && c.state === "cooldown_timed")).toBe(true);
		await hSingle.engine.shutdown();

		// Part B: explicit overflow profile configured + 0 tools started -> cleanly overflows with notice & zero polluted warning text!
		const notices: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = [];
		const hOverflow = createHarness({
			profilesConfig: makeOverflowProfilesConfig(),
			onNotice: (level, message, meta) => notices.push({ level, message, meta }),
			onPrompt: async ctx => {
				if (ctx.profileId === "default") {
					ctx.emitUpdate({
						kind: "agent_message_chunk",
						sessionId: ctx.params.sessionId,
						text: "⚠ Individual quota reached. Resets in 2 hours.",
					});
					return { stopReason: "end_turn" };
				}
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "Served cleanly from work overflow.",
				});
				return { stopReason: "end_turn" };
			},
		});

		const overflowRes = await hOverflow.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "hello" }] },
				{ sessionId: "quota-overflow", cwd: "/repo" },
			)
			.result();

		expect(overflowRes.stopReason).toBe("stop");
		expect(overflowRes.content).toEqual([{ type: "text", text: "Served cleanly from work overflow." }]);
		expect(overflowRes.providerPayload?.profileId).toBe("work");
		expect(overflowRes.providerPayload?.overflowFrom).toBe("default");
		expect(hOverflow.hostPool.acquireCalls.map(c => c.profile.id)).toEqual(["default", "work"]);
		const overflowNotice = notices.find(n => n.level === "warning" && n.message.includes("work"));
		expect(overflowNotice).toBeDefined();
		expect(overflowNotice?.meta?.overflow).toBe(true);
		expect(overflowNotice?.meta?.overflowFrom).toBe("default");
		expect(overflowNotice?.meta?.profileId).toBe("work");
		await hOverflow.engine.shutdown();
	});

	test("monotonic toolsStartedCount > 0 guard NEVER replays or overflows once ANY tool has started (even after tool completes)", async () => {
		const harness = createHarness({
			profilesConfig: makeOverflowProfilesConfig(),
			onPrompt: async ctx => {
				// Tool starts AND completes before 401/429 failure
				ctx.emitUpdate({
					kind: "tool_call",
					sessionId: ctx.params.sessionId,
					toolCallId: "side-effect-1",
					title: "bash",
					toolKind: "bash",
					status: "in_progress",
				});
				ctx.emitUpdate({
					kind: "tool_call_update",
					sessionId: ctx.params.sessionId,
					toolCallId: "side-effect-1",
					status: "completed",
					output: "rm -rf build && mkdir build",
				});
				throw new AcpRpcError("UNAUTHENTICATED: token expired", 401, { status: 401 }, "session/prompt");
			},
		});

		const msg = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "rebuild project" }] },
				{ sessionId: "no-replay-sess", cwd: "/repo" },
			)
			.result();

		expect(msg.stopReason).toBe("error");
		expect(msg.errorStatus).toBe(401);
		const defaultClient = harness.hostPool.clients.get("default");
		expect(defaultClient?.promptCalls.length).toBe(1);
		expect(defaultClient?.authenticateCalls.length).toBe(0);
		expect(harness.hostPool.acquireCalls.map(c => c.profile.id)).toEqual(["default"]);
		await harness.engine.shutdown();
	});

	test("bounded 1x mid-flight 401 retry per 5m per session ONLY when toolsStartedCount === 0", async () => {
		let nowMs = 1_765_000_000_000;
		let callCount = 0;

		const harness = createHarness({
			clock: { now: () => nowMs },
			onPrompt: async ctx => {
				callCount += 1;
				// Call 1 fails with 401 -> retried once -> Call 2 succeeds
				// Call 3 (1m later) fails with 401 -> NOT retried (within 5m window!)
				// Call 4 (6m later) fails with 401 -> retried once -> Call 5 succeeds
				if (callCount === 1 || callCount === 3 || callCount === 4) {
					throw new AcpRpcError("UNAUTHENTICATED", 401, { status: 401 }, "session/prompt");
				}
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: `ok-${callCount}`,
				});
				return { stopReason: "end_turn" };
			},
		});

		// Turn 1: 401 -> 1x re-auth retry -> succeeds!
		const t1 = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "turn 1" }] },
				{ sessionId: "auth-retry-sess", cwd: "/repo" },
			)
			.result();
		expect(t1.stopReason).toBe("stop");
		expect(t1.content).toEqual([{ type: "text", text: "ok-2" }]);
		expect(harness.hostPool.clients.get("default")?.authenticateCalls).toEqual(["oauth-personal"]);

		// Turn 2: 1 minute later -> within 5m budget -> NO retry, fails with 401!
		nowMs += 60_000;
		const t2 = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "turn 2" }] },
				{ sessionId: "auth-retry-sess", cwd: "/repo" },
			)
			.result();
		expect(t2.stopReason).toBe("error");
		expect(t2.errorStatus).toBe(401);
		expect(t2.errorId).toBeUndefined();
		expect(t2.errorMessage).toContain("UNAUTHENTICATED");
		expect(harness.hostPool.clients.get("default")?.authenticateCalls.length).toBe(1);

		// Clear auth cooldown as if user refreshed login, advance clock past 5m window -> 1x retry allowed again!
		harness.accountRouter.clearAuthCooldown("default");
		nowMs += 5 * 60_000 + 1_000;
		const t3 = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "turn 3" }] },
				{ sessionId: "auth-retry-sess", cwd: "/repo" },
			)
			.result();
		expect(t3.stopReason).toBe("stop");
		expect(t3.content).toEqual([{ type: "text", text: "ok-5" }]);
		expect(harness.hostPool.clients.get("default")?.authenticateCalls.length).toBe(2);
		await harness.engine.shutdown();
	});

	test("parked MCP tool round-trip over live loopback HTTP server + native core tool exclusion", async () => {
		let listedToolNames: string[] = [];

		const harness = createHarness({
			onPrompt: async ctx => {
				const httpSpec = ctx.mcpServers.find(
					(s): s is AcpMcpServerHttp => s.type === "http",
				);
				if (!httpSpec) {
					throw new Error("Expected loopback HTTP MCP server spec");
				}
				const authHeader = httpSpec.headers?.find(h => h.name === "Authorization")?.value ?? "";

				// 1. Verify tools/list excludes native `read`/`bash` and exposes additive `custom_lookup`
				const listResp = await fetch(httpSpec.url, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: authHeader,
						"MCP-Protocol-Version": "2026-07-28",
					},
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
				});
				const listJson = (await listResp.json()) as {
					result: { tools: Array<{ name: string }> };
				};
				listedToolNames = listJson.result.tools.map(t => t.name);

				// 2. Invoke additive tool over HTTP (this parks Step 1!)
				const callResp = await fetch(httpSpec.url, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: authHeader,
						"MCP-Protocol-Version": "2026-07-28",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 2,
						method: "tools/call",
						params: { name: "custom_lookup", arguments: { key: "release" } },
					}),
				});
				const callJson = (await callResp.json()) as {
					result: { content: Array<{ type: string; text: string }>; isError: boolean };
				};
				const toolOutput = callJson.result.content[0]?.text ?? "";

				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: `Lookup returned: ${toolOutput}`,
				});
				return { stopReason: "end_turn" };
			},
		});

		const baseContext: OmpContext = {
			messages: [{ role: "user", content: "Look up release version" }],
			tools: [
				{ name: "read", description: "native core tool (must be excluded)" },
				{ name: "bash", description: "native core tool (must be excluded)" },
				{
					name: "custom_lookup",
					description: "Additive user extension tool",
					parameters: { type: "object", properties: { key: { type: "string" } } },
				},
			],
		};

		// Step 1: parks on additive MCP tool call with stopReason: "toolUse"
		const step1 = await harness.engine
			.streamSimple(TEST_MODEL, baseContext, { sessionId: "mcp-sess-1", cwd: "/repo" })
			.result();

		expect(listedToolNames).toContain("custom_lookup");
		expect(listedToolNames).not.toContain("read");
		expect(listedToolNames).not.toContain("bash");
		expect(step1.stopReason).toBe("toolUse");
		const toolCallBlock = step1.content.find(b => b.type === "toolCall");
		expect(toolCallBlock?.type).toBe("toolCall");
		if (!toolCallBlock || toolCallBlock.type !== "toolCall") {
			throw new Error("Expected toolCall block");
		}
		expect(toolCallBlock.name).toBe("custom_lookup");
		expect(toolCallBlock.arguments).toEqual({ key: "release" });

		// Step 2: OMP executes custom_lookup and re-enters streamSimple with role: "toolResult"
		const step2Context: OmpContext = {
			...baseContext,
			messages: [
				...baseContext.messages,
				step1,
				{
					role: "toolResult",
					toolCallId: toolCallBlock.id,
					toolName: "custom_lookup",
					content: [{ type: "text", text: "v2.4.0" }],
				},
			],
		};
		const step2 = await harness.engine
			.streamSimple(TEST_MODEL, step2Context, { sessionId: "mcp-sess-1", cwd: "/repo" })
			.result();

		expect(step2.stopReason).toBe("stop");
		expect(step2.content).toEqual([{ type: "text", text: "Lookup returned: v2.4.0" }]);
		expect(harness.hostPool.activeLeases).toBe(0);
		await harness.engine.shutdown();
	});

	test("recovers cleanly from <=6ms parked-outcome race when ACP finishes before OMP re-enters with toolResult", async () => {
		let capturedOnToolCall: ((call: {
			callId: string;
			toolName: string;
			args: Record<string, unknown>;
			resolve(result: { text: string; isError?: boolean }): void;
		}) => void) | undefined;

		const rootDir = makeTempDir();
		const profileStore = new ProfileStore({ rootDir });
		profileStore.load();
		const accountRouter = new AccountRouter({ profileStore, providerId: "antigravity-native" });
		const modelCatalog = new AgyModelCatalog();
		const sessionStore = new SessionStore({ rootDir });

		const hostPool = new FakeHostPool(async ctx => {
			// Fire MCP tool call (parks Step 1), then immediately finish ACP turn BEFORE OMP re-enters!
			capturedOnToolCall?.({
				callId: "mcp-race-1",
				toolName: "fast_ext_tool",
				args: { ping: true },
				resolve: () => {},
			});
			await Bun.sleep(2);
			ctx.emitUpdate({
				kind: "agent_message_chunk",
				sessionId: ctx.params.sessionId,
				text: "Completed during 2ms race window!",
			});
			return { stopReason: "end_turn" };
		});

		const engine = new AntigravityEngine({
			providerId: "antigravity-native",
			apiId: "antigravity-native-acp",
			binaryPath: "agy",
			profileStore,
			accountRouter,
			hostPool,
			modelCatalog,
			sessionStore,
			mcpBridgeFactory: opts => {
				capturedOnToolCall = opts.onToolCall;
				return {
					start: async () => {},
					stop: async () => {},
					setTools: () => {},
					getAcpServerSpec: () => ({
						type: "http",
						name: "omp-additive-tools",
						url: "http://127.0.0.1:9999/mcp",
					}),
					resolveToolResult: () => true,
					cancelAllPending: () => {},
				};
			},
		});

		const ctx1: OmpContext = {
			messages: [{ role: "user", content: "Run fast tool" }],
			tools: [{ name: "fast_ext_tool", description: "fast extension tool" }],
		};

		const step1 = await engine
			.streamSimple(TEST_MODEL, ctx1, { sessionId: "race-sess", cwd: "/repo" })
			.result();
		expect(step1.stopReason).toBe("toolUse");

		// Wait 6ms so ACP prompt has ALREADY settled into single-use parkedOutcome cache & released lease!
		await Bun.sleep(6);
		expect(hostPool.activeLeases).toBe(0);

		const step2 = await engine
			.streamSimple(
				TEST_MODEL,
				{
					...ctx1,
					messages: [
						...ctx1.messages,
						step1,
						{
							role: "toolResult",
							toolCallId: "mcp-race-1",
							toolName: "fast_ext_tool",
							content: [{ type: "text", text: "pong" }],
						},
					],
				},
				{ sessionId: "race-sess", cwd: "/repo" },
			)
			.result();

		expect(step2.stopReason).toBe("stop");
		expect(step2.content).toEqual([{ type: "text", text: "Completed during 2ms race window!" }]);
		expect(hostPool.activeLeases).toBe(0);
		await engine.shutdown();
	});

	test("handles OMP role=developer follow-up reminders without crashing or spawning ACP host", async () => {
		const harness = createHarness();
		const stream = harness.engine.streamSimple(
			TEST_MODEL,
			{
				messages: [
					{ role: "user", content: "Initial task" },
					{
						role: "assistant",
						content: [{ type: "text", text: "Done." }],
						api: "antigravity-native-acp",
						provider: "antigravity-native",
						model: "gemini-4-neon",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: 1,
					},
					{ role: "developer", content: "Reminder: summarize changes." },
				],
			},
			{ sessionId: "dev-reminder-sess", cwd: "/repo" },
		);

		const events = await collectEvents(stream);
		const msg = await stream.result();

		expect(msg.stopReason).toBe("stop");
		expect(msg.content.length).toBe(1);
		expect(msg.content[0]?.type).toBe("text");
		if (msg.content[0]?.type === "text") {
			expect(msg.content[0].text.length).toBeGreaterThan(0);
		}
		expect(events[events.length - 1]?.type).toBe("done");
		expect(harness.hostPool.acquireCalls.length).toBe(0);
		await harness.engine.shutdown();
	});

	test("AbortSignal triggers instant session/cancel and emits reason=aborted without hanging", async () => {
		const neverResolves = Promise.withResolvers<AcpPromptResult>();
		const harness = createHarness({
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "agent_thought_chunk",
					sessionId: ctx.params.sessionId,
					text: "Working...",
				});
				return neverResolves.promise;
			},
		});

		const controller = new AbortController();
		const stream = harness.engine.streamSimple(
			TEST_MODEL,
			{ messages: [{ role: "user", content: "Long running task" }] },
			{ sessionId: "abort-sess", cwd: "/repo", signal: controller.signal },
		);

		await Bun.sleep(10);
		controller.abort();

		const events = await collectEvents(stream);
		const msg = await stream.result();

		expect(msg.stopReason).toBe("aborted");
		const terminal = events[events.length - 1];
		expect(terminal?.type).toBe("error");
		if (terminal?.type === "error") {
			expect(terminal.reason).toBe("aborted");
		}
		expect(harness.hostPool.clients.get("default")?.cancelCalls).toEqual(["default-agy-1"]);
		expect(harness.hostPool.activeLeases).toBe(0);
		await harness.engine.shutdown();
	});

	test("silence warning timer pauses during permission prompts and emits non-fatal warning on active silence", async () => {
		const warnings: string[] = [];
		const harness = createHarness({
			silenceWarningMs: 40,
			inactivityTimeoutMin: 0,
			onNotice: (level, message) => {
				if (level === "warning") warnings.push(message);
			},
			onPermissionRequest: async () => {
				// Pause longer than silenceWarningMs (70ms > 40ms) — must NOT trigger warning while waiting on human!
				await Bun.sleep(70);
				return { outcome: { outcome: "selected", optionId: "allow_once" } };
			},
			onPrompt: async ctx => {
				await ctx.requestPermission({
					sessionId: ctx.params.sessionId,
					toolCall: { toolCallId: "perm-1", title: "bash" },
					options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
				});
				expect(warnings.length).toBe(0);
				// Now stay actively silent past 40ms -> non-fatal warning fires, turn STILL finishes cleanly!
				await Bun.sleep(60);
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "Finished after quiet work.",
				});
				return { stopReason: "end_turn" };
			},
		});

		const msg = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "Run slow build" }] },
				{ sessionId: "silence-sess", cwd: "/repo" },
			)
			.result();

		expect(msg.stopReason).toBe("stop");
		expect(msg.content).toEqual([{ type: "text", text: "Finished after quiet work." }]);
		expect(warnings.length).toBeGreaterThanOrEqual(1);
		expect(warnings[0]).toContain("quiet");
		await harness.engine.shutdown();
	});

	test("#4 releases halfOpenProbeInFlight on abort, empty prompt, inactivity timeout, abandoned parked turn, and session open failure", async () => {
		let nowMs = 1_765_000_000_000;
		let mode: "hang" | "park" | "ok" = "hang";
		let capturedOnToolCall: McpBridgeOptions["onToolCall"] | undefined;
		const capturedSignals: Array<AbortSignal | undefined> = [];

		const harness = createHarness({
			clock: { now: () => nowMs },
			inactivityTimeoutMin: 0.001, // 60ms hard inactivity timeout
			mcpBridgeFactory: opts => {
				capturedOnToolCall = opts.onToolCall;
				return {
					start: async () => {},
					stop: async () => {},
					setTools: () => {},
					getAcpServerSpec: () => ({
						type: "http",
						name: "omp-additive-tools",
						url: "http://127.0.0.1:9998/mcp",
					}),
					resolveToolResult: () => true,
					cancelAllPending: () => {},
				};
			},
			onPrompt: async ctx => {
				capturedSignals.push(ctx.params.signal);
				if (mode === "hang") {
					return new Promise<AcpPromptResult>(() => {});
				}
				if (mode === "park") {
					capturedOnToolCall?.({
						callId: "mcp-halfopen-1",
						toolName: "custom_probe_tool",
						args: {},
						resolve: () => {},
					});
					return new Promise<AcpPromptResult>(() => {});
				}
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "recovered",
				});
				return { stopReason: "end_turn" };
			},
		});

		const putIntoHalfOpen = (): void => {
			harness.accountRouter.recordError(
				"default",
				{
					kind: "quota_exhausted",
					status: 429,
					code: "RESOURCE_EXHAUSTED",
					message: "quota hit",
					retryable: true,
					rotatable: true,
					resetsAtMs: nowMs + 60_000,
				},
				"gemini",
				"gemini-4-neon",
			);
			nowMs += 310_000;
		};

		const assertProbeReleased = (): void => {
			const cooldowns = harness.accountRouter.getCooldowns("default");
			const entry = cooldowns.find(c => c.scope === "counter:gemini");
			expect(entry?.state).toBe("half_open");
			expect(entry?.halfOpenProbeInFlight).toBe(false);
		};

		// (a) Caller abort releases halfOpenProbeInFlight and aborts sessionPrompt signal!
		putIntoHalfOpen();
		mode = "hang";
		const abortCtrl = new AbortController();
		const abortStream = harness.engine.streamSimple(
			TEST_MODEL,
			{ messages: [{ role: "user", content: "abort me" }] },
			{ sessionId: "ho-abort", cwd: "/repo", signal: abortCtrl.signal },
		);
		await Bun.sleep(10);
		abortCtrl.abort();
		const abortRes = await abortStream.result();
		expect(abortRes.stopReason).toBe("aborted");
		expect(capturedSignals[capturedSignals.length - 1]?.aborted).toBe(true);
		assertProbeReleased();

		// (b) Empty prompt (no user message) releases halfOpenProbeInFlight!
		putIntoHalfOpen();
		const emptyRes = await harness.engine
			.streamSimple(TEST_MODEL, { messages: [] }, { sessionId: "ho-empty", cwd: "/repo" })
			.result();
		expect(emptyRes.stopReason).toBe("error");
		expect(emptyRes.errorStatus).toBe(400);
		assertProbeReleased();

		// (c) Inactivity timeout releases halfOpenProbeInFlight and aborts sessionPrompt signal!
		putIntoHalfOpen();
		mode = "hang";
		const timeoutRes = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "hang until timeout" }] },
				{ sessionId: "ho-timeout", cwd: "/repo" },
			)
			.result();
		expect(timeoutRes.stopReason).toBe("error");
		expect(timeoutRes.errorStatus).toBe(408);
		expect(capturedSignals[capturedSignals.length - 1]?.aborted).toBe(true);
		assertProbeReleased();

		// (d) Abandoned parked turn releases halfOpenProbeInFlight and aborts sessionPrompt signal!
		putIntoHalfOpen();
		mode = "park";
		const parkedStep = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{
					messages: [{ role: "user", content: "park on tool" }],
					tools: [{ name: "custom_probe_tool", description: "probe tool" }],
				},
				{ sessionId: "ho-park", cwd: "/repo" },
			)
			.result();
		expect(parkedStep.stopReason).toBe("toolUse");
		const parkedPromptSignal = capturedSignals[capturedSignals.length - 1];
		expect(parkedPromptSignal?.aborted).toBe(false);

		// New unrelated user turn abandons the parked turn -> releases probe -> succeeds immediately!
		mode = "ok";
		const replacementRes = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "brand new question" }] },
				{ sessionId: "ho-park", cwd: "/repo" },
			)
			.result();
		expect(parkedPromptSignal?.aborted).toBe(true);
		expect(replacementRes.stopReason).toBe("stop");
		expect(replacementRes.content).toEqual([{ type: "text", text: "recovered" }]);

		// (e) Pre-prompt session/new failure releases halfOpenProbeInFlight!
		putIntoHalfOpen();
		const client = harness.hostPool.getOrCreateClient("default");
		client.onSessionNew = async () => {
			throw new AcpRpcError("session/new failed transiently", -32000, undefined, "session/new");
		};
		const openFailRes = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "open fail" }] },
				{ sessionId: "ho-openfail", cwd: "/repo" },
			)
			.result();
		expect(openFailRes.stopReason).toBe("error");
		assertProbeReleased();

		// Subsequent turn succeeds and transitions profile back to healthy!
		client.onSessionNew = undefined;
		mode = "ok";
		const okRes = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "recover now" }] },
				{ sessionId: "ho-recover", cwd: "/repo" },
			)
			.result();
		expect(okRes.stopReason).toBe("stop");
		expect(harness.accountRouter.getCooldowns("default").find(c => c.scope === "counter:gemini")?.state).toBe(
			"healthy",
		);
		await harness.engine.shutdown();
	});

	test("#9 does not poison #mcpBridges on start() failure, cleans up ephemeral bridges, and enforces LRU cap of 32 named bridges", async () => {
		let createdSeq = 0;
		let failFirstStart = true;
		const bridgeLog: Array<{ id: number; started: boolean; stopped: boolean }> = [];

		const harness = createHarness({
			mcpBridgeFactory: () => {
				const entry = { id: ++createdSeq, started: false, stopped: false };
				bridgeLog.push(entry);
				return {
					start: async () => {
						if (failFirstStart) {
							failFirstStart = false;
							throw new Error("EADDRINUSE simulated failure");
						}
						entry.started = true;
					},
					stop: async () => {
						entry.stopped = true;
					},
					setTools: () => {},
					getAcpServerSpec: () => {
						if (!entry.started) {
							throw new Error("Poisoned unstarted bridge accessed!");
						}
						return {
							type: "http",
							name: "omp-additive-tools",
							url: `http://127.0.0.1:${10_000 + entry.id}/mcp`,
						};
					},
					resolveToolResult: () => true,
					cancelAllPending: () => {},
				};
			},
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "ok",
				});
				return { stopReason: "end_turn" };
			},
		});

		const ctxWithTool: OmpContext = {
			messages: [{ role: "user", content: "run tool" }],
			tools: [{ name: "custom_ext", description: "additive tool" }],
		};

		// 1. First attempt fails bridge.start() -> NOT cached/poisoned!
		const failed = await harness.engine
			.streamSimple(TEST_MODEL, ctxWithTool, { sessionId: "retry-bridge-sess", cwd: "/repo" })
			.result();
		expect(failed.stopReason).toBe("error");
		expect(bridgeLog[0]?.started).toBe(false);
		expect(bridgeLog[0]?.stopped).toBe(true);

		// Second attempt for SAME sessionId creates a clean new bridge and succeeds!
		const recovered = await harness.engine
			.streamSimple(TEST_MODEL, ctxWithTool, { sessionId: "retry-bridge-sess", cwd: "/repo" })
			.result();
		expect(recovered.stopReason).toBe("stop");
		expect(bridgeLog[1]?.started).toBe(true);
		expect(bridgeLog[1]?.stopped).toBe(false);

		// 2. Ephemeral turn (!options.sessionId) stops and removes its bridge immediately on completion!
		const ephRes = await harness.engine
			.streamSimple(TEST_MODEL, ctxWithTool, { cwd: "/repo" })
			.result();
		expect(ephRes.stopReason).toBe("stop");
		expect(bridgeLog[2]?.started).toBe(true);
		expect(bridgeLog[2]?.stopped).toBe(true);

		// 3. LRU cap of 32 named bridges: create 32 more named sessions (total 33 with "retry-bridge-sess").
		// Touch "retry-bridge-sess" before creating the 33rd so "named-1" (oldest untouched) is evicted instead!
		for (let i = 1; i <= 31; i += 1) {
			const res = await harness.engine
				.streamSimple(TEST_MODEL, ctxWithTool, { sessionId: `named-${i}`, cwd: "/repo" })
				.result();
			expect(res.stopReason).toBe("stop");
		}
		// At 32 named bridges total ("retry-bridge-sess" + named-1..named-31): none evicted yet.
		expect(bridgeLog[1]?.stopped).toBe(false);
		const named1Bridge = bridgeLog[3];
		expect(named1Bridge?.stopped).toBe(false);

		// Touch "retry-bridge-sess" to promote it to MRU before adding named-32.
		await harness.engine
			.streamSimple(TEST_MODEL, ctxWithTool, { sessionId: "retry-bridge-sess", cwd: "/repo" })
			.result();

		// Adding named-32 exceeds cap of 32 -> evicts & stops "named-1", keeps "retry-bridge-sess" alive!
		await harness.engine
			.streamSimple(TEST_MODEL, ctxWithTool, { sessionId: "named-32", cwd: "/repo" })
			.result();
		expect(bridgeLog[1]?.stopped).toBe(false);
		expect(named1Bridge?.stopped).toBe(true);

		await harness.engine.shutdown();
	});

	test("#10 shutdown() bounds hung sessionCancel to 200ms and calls hostPool.shutdownAll(1_200)", async () => {
		const harness = createHarness({
			onPrompt: async () => new Promise<AcpPromptResult>(() => {}),
		});
		const client = harness.hostPool.getOrCreateClient("default");
		client.onSessionCancel = async () => new Promise<void>(() => {});

		const stream = harness.engine.streamSimple(
			TEST_MODEL,
			{ messages: [{ role: "user", content: "long hung turn" }] },
			{ sessionId: "shutdown-bound-sess", cwd: "/repo" },
		);
		await Bun.sleep(15);

		const startMs = Date.now();
		await harness.engine.shutdown();
		const elapsedMs = Date.now() - startMs;

		const msg = await stream.result();
		expect(msg.stopReason).toBe("aborted");
		expect(elapsedMs).toBeLessThan(900);
		expect(harness.hostPool.shutdownAllCalls).toEqual([1_200]);
	});

	test("#11 #openOrResumeAcpSession immediately propagates fatal 403/401/429/aborted errors without falling back to session/load or session/new", async () => {
		const createSeededRoot = (): string => {
			const dir = makeTempDir();
			const seed = createHarness({ rootDir: dir });
			seed.sessionStore.set({
				ompSessionId: "fatal-resume-sess",
				agyConversationId: "persisted-agy-42",
				profileId: "default",
				profileHash: "ignored",
				cwd: "/repo",
				modelId: "gemini-4-neon",
				modelSlug: "gemini-4-neon-high",
				updatedAtMs: 1_765_000_000_000,
			});
			seed.sessionStore.flushSync();
			return dir;
		};

		// Case A: session/resume throws 403 TOS_VIOLATION -> NEVER falls back to session/load or session/new!
		const hTos = createHarness({
			rootDir: createSeededRoot(),
			profilesConfig: makeOverflowProfilesConfig(),
		});
		const cTos = hTos.hostPool.getOrCreateClient("default");
		cTos.onSessionResume = async () => {
			throw new AcpRpcError("TOS_VIOLATION: suspended", 403, { status: 403 }, "session/resume");
		};
		const tosRes = await hTos.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "hi" }] },
				{ sessionId: "fatal-resume-sess", cwd: "/repo" },
			)
			.result();
		expect(tosRes.stopReason).toBe("error");
		expect(tosRes.errorStatus).toBe(403);
		expect(cTos.resumeCalls.length).toBe(1);
		expect(cTos.loadCalls.length).toBe(0);
		expect(cTos.newCalls.length).toBe(0);
		await hTos.engine.shutdown();

		// Case B: session/resume throws 429 RESOURCE_EXHAUSTED -> propagates to overflow without session/load or session/new on default!
		const hQuota = createHarness({
			rootDir: createSeededRoot(),
			profilesConfig: makeOverflowProfilesConfig(),
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: `served-by-${ctx.profileId}`,
				});
				return { stopReason: "end_turn" };
			},
		});
		const cQuota = hQuota.hostPool.getOrCreateClient("default");
		cQuota.onSessionResume = async () => {
			throw new AcpRpcError("RESOURCE_EXHAUSTED: quota reached", 429, { status: 429 }, "session/resume");
		};
		const quotaRes = await hQuota.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "hi" }] },
				{ sessionId: "fatal-resume-sess", cwd: "/repo" },
			)
			.result();
		expect(quotaRes.stopReason).toBe("stop");
		expect(quotaRes.content).toEqual([{ type: "text", text: "served-by-work" }]);
		expect(cQuota.resumeCalls.length).toBe(1);
		expect(cQuota.loadCalls.length).toBe(0);
		expect(cQuota.newCalls.length).toBe(0);
		await hQuota.engine.shutdown();

		// Case C: session/resume fails with -32601 -> tries session/load -> session/load throws 403 -> NEVER calls session/new!
		const hLoadTos = createHarness({ rootDir: createSeededRoot() });
		const cLoadTos = hLoadTos.hostPool.getOrCreateClient("default");
		cLoadTos.onSessionResume = async () => {
			throw new AcpRpcError("Method not found", -32601, undefined, "session/resume");
		};
		cLoadTos.onSessionLoad = async () => {
			throw new AcpRpcError("TOS_VIOLATION: account restricted", 403, { status: 403 }, "session/load");
		};
		const loadTosRes = await hLoadTos.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "hi" }] },
				{ sessionId: "fatal-resume-sess", cwd: "/repo" },
			)
			.result();
		expect(loadTosRes.stopReason).toBe("error");
		expect(loadTosRes.errorStatus).toBe(403);
		expect(cLoadTos.resumeCalls.length).toBe(1);
		expect(cLoadTos.loadCalls.length).toBe(1);
		expect(cLoadTos.newCalls.length).toBe(0);
		await hLoadTos.engine.shutdown();

		// Case D: session/resume throws 401 UNAUTHENTICATED -> triggers 1x re-auth retry instead of falling back to session/load!
		let authResumeAttempt = 0;
		const hAuth = createHarness({
			rootDir: createSeededRoot(),
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "reauthed-resumed",
				});
				return { stopReason: "end_turn" };
			},
		});
		const cAuth = hAuth.hostPool.getOrCreateClient("default");
		cAuth.onSessionResume = async params => {
			authResumeAttempt += 1;
			if (authResumeAttempt === 1) {
				throw new AcpRpcError("UNAUTHENTICATED", 401, { status: 401 }, "session/resume");
			}
			return { sessionId: params.sessionId };
		};
		const authRes = await hAuth.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "hi" }] },
				{ sessionId: "fatal-resume-sess", cwd: "/repo" },
			)
			.result();
		expect(authRes.stopReason).toBe("stop");
		expect(authRes.content).toEqual([{ type: "text", text: "reauthed-resumed" }]);
		expect(cAuth.authenticateCalls).toEqual(["oauth-personal"]);
		expect(cAuth.resumeCalls.length).toBe(2);
		expect(cAuth.loadCalls.length).toBe(0);
		expect(cAuth.newCalls.length).toBe(0);
		await hAuth.engine.shutdown();

		// Case E: session/resume throws AbortError -> immediately aborts without session/load or session/new!
		const hAbort = createHarness({ rootDir: createSeededRoot() });
		const cAbort = hAbort.hostPool.getOrCreateClient("default");
		cAbort.onSessionResume = async () => {
			const err = new Error("Request aborted");
			err.name = "AbortError";
			throw err;
		};
		const abortRes = await hAbort.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "hi" }] },
				{ sessionId: "fatal-resume-sess", cwd: "/repo" },
			)
			.result();
		expect(abortRes.stopReason).toBe("aborted");
		expect(cAbort.resumeCalls.length).toBe(1);
		expect(cAbort.loadCalls.length).toBe(0);
		expect(cAbort.newCalls.length).toBe(0);
		await hAbort.engine.shutdown();
	});

	test("#12 rejects overlapping active turn on same sessionKey cleanly without clobbering active turn", async () => {
		const gate = Promise.withResolvers<void>();
		const harness = createHarness({
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "first-part-",
				});
				await gate.promise;
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "second-part",
				});
				return { stopReason: "end_turn" };
			},
		});

		const turn1 = harness.engine.streamSimple(
			TEST_MODEL,
			{ messages: [{ role: "user", content: "turn 1" }] },
			{ sessionId: "same-session", cwd: "/repo" },
		);

		// Wait until turn 1 is actively running in sessionPrompt.
		await Bun.sleep(10);

		const turn2 = harness.engine.streamSimple(
			TEST_MODEL,
			{ messages: [{ role: "user", content: "overlapping turn 2" }] },
			{ sessionId: "same-session", cwd: "/repo" },
		);

		const res2 = await turn2.result();
		expect(res2.stopReason).toBe("error");
		expect(res2.errorStatus).toBe(409);
		expect(res2.errorMessage).toContain("already active");

		// Turn 1 was NOT clobbered and still completes cleanly!
		gate.resolve();
		const res1 = await turn1.result();
		expect(res1.stopReason).toBe("stop");
		expect(res1.content).toEqual([{ type: "text", text: "first-part-second-part" }]);
		expect(harness.hostPool.activeLeases).toBe(0);

		// After turn 1 settles, a subsequent turn on the same sessionKey runs normally!
		const turn3 = harness.engine.streamSimple(
			TEST_MODEL,
			{ messages: [{ role: "user", content: "turn 3" }] },
			{ sessionId: "same-session", cwd: "/repo" },
		);
		const res3 = await turn3.result();
		expect(res3.stopReason).toBe("stop");
		await harness.engine.shutdown();
	});

	test("#21 AntigravityEngineOptions allows omitting optional profileStore", async () => {
		const rootDir = makeTempDir();
		const profileStore = new ProfileStore({ rootDir });
		profileStore.load();
		const accountRouter = new AccountRouter({ profileStore, providerId: "antigravity-native" });
		const hostPool = new FakeHostPool(async ctx => {
			ctx.emitUpdate({
				kind: "agent_message_chunk",
				sessionId: ctx.params.sessionId,
				text: "no-profile-store-ok",
			});
			return { stopReason: "end_turn" };
		});
		const modelCatalog = new AgyModelCatalog();
		const sessionStore = new SessionStore({ rootDir });

		const engine = new AntigravityEngine({
			providerId: "antigravity-native",
			apiId: "antigravity-native-acp",
			binaryPath: "agy",
			accountRouter,
			hostPool,
			modelCatalog,
			sessionStore,
		});

		const msg = await engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "ping" }] },
				{ sessionId: "optional-ps-sess", cwd: "/repo" },
			)
			.result();
		expect(msg.stopReason).toBe("stop");
		expect(msg.content).toEqual([{ type: "text", text: "no-profile-store-ok" }]);
		await engine.shutdown();
	});

	test("suppresses silence warnings during in-flight native tools, relaxes 3x during background subagents, and reports cumulative elapsed silence", async () => {
		const notices: Array<{ level: string; message: string; elapsedMs?: number }> = [];
		let nowMs = 1_765_000_000_000;
		const harness = createHarness({
			clock: { now: () => nowMs },
			silenceWarningMs: 30,
			inactivityTimeoutMin: 0,
			onNotice: (level, message, meta) => {
				notices.push({
					level,
					message,
					elapsedMs: typeof meta?.elapsedMs === "number" ? meta.elapsedMs : undefined,
				});
			},
			onPrompt: async ctx => {
				// 1. In-flight native tool (`run_command`, status: "in_progress") MUST suppress false quiet warnings.
				ctx.emitUpdate({
					kind: "tool_call",
					sessionId: ctx.params.sessionId,
					toolCallId: "native-cmd-1",
					title: "run_command",
					toolKind: "bash",
					status: "in_progress",
				});
				nowMs += 600_000;
				await Bun.sleep(75);
				expect(notices.length).toBe(0);

				// Finish native command, then launch background subagent (`invoke_subagent`).
				ctx.emitUpdate({
					kind: "tool_call_update",
					sessionId: ctx.params.sessionId,
					toolCallId: "native-cmd-1",
					status: "completed",
					output: "ok",
				});
				ctx.emitUpdate({
					kind: "tool_call",
					sessionId: ctx.params.sessionId,
					toolCallId: "sub-1",
					title: "invoke_subagent",
					status: "completed",
				});

				// 2. Background subagent silence: ticks 1 & 2 deferred; tick 3 emits contextual `info` notice with cumulative elapsedMs!
				nowMs += 600_000;
				await Bun.sleep(38);
				nowMs += 600_000;
				await Bun.sleep(38);
				nowMs += 600_000;
				await Bun.sleep(45);

				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "Subagent work finished.",
				});
				return { stopReason: "end_turn" };
			},
		});

		const msg = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "Run long subagent task" }] },
				{ sessionId: "bg-silence-sess", cwd: "/repo" },
			)
			.result();

		expect(msg.stopReason).toBe("stop");
		expect(notices.length).toBeGreaterThanOrEqual(1);
		expect(notices[0]?.level).toBe("info");
		expect(notices[0]?.message).toContain("background subagent/task");
		expect(notices[0]?.elapsedMs).toBeGreaterThanOrEqual(1_800_000);
		await harness.engine.shutdown();
	});

	test("reports strictly increasing cumulative elapsed silence across repeated quiet ticks", async () => {
		const elapsedList: number[] = [];
		const messages: string[] = [];
		let nowMs = 1_765_000_000_000;
		const harness = createHarness({
			clock: { now: () => nowMs },
			silenceWarningMs: 25,
			inactivityTimeoutMin: 0,
			onNotice: (level, message, meta) => {
				if (level === "warning") {
					messages.push(message);
					if (typeof meta?.elapsedMs === "number") elapsedList.push(meta.elapsedMs);
				}
			},
			onPrompt: async ctx => {
				nowMs += 600_000;
				await Bun.sleep(35);
				nowMs += 600_000;
				await Bun.sleep(35);
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "Done.",
				});
				return { stopReason: "end_turn" };
			},
		});

		await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "Wait quietly" }] },
				{ sessionId: "cum-silence-sess", cwd: "/repo" },
			)
			.result();

		expect(elapsedList.length).toBeGreaterThanOrEqual(2);
		expect(elapsedList[0]).toBeGreaterThanOrEqual(600_000);
		expect(elapsedList[1]!).toBeGreaterThan(elapsedList[0]!);
		expect(messages[0]).toContain("10m");
		expect(messages[1]).toContain("20m");
		await harness.engine.shutdown();
	});

	test("does not persist ephemeral or :side: sessions to sessions.json while preserving in-memory :side:conversation continuity", async () => {
		let promptCount = 0;
		const harness = createHarness({
			onPrompt: async ctx => {
				promptCount += 1;
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: `reply-${promptCount}`,
				});
				return { stopReason: "end_turn" };
			},
		});

		// 1. Ephemeral turn (no sessionId) -> succeeds, NOT persisted to sessions.json
		const ephRes = await harness.engine
			.streamSimple(TEST_MODEL, { messages: [{ role: "user", content: "one-shot" }] }, { cwd: "/repo" })
			.result();
		expect(ephRes.stopReason).toBe("stop");
		expect(harness.sessionStore.list()).toHaveLength(0);
		expect(fs.existsSync(harness.sessionStore.filePath)).toBe(false);

		// 2. OMP side-query (`:side:<snowflake>`) -> succeeds, NOT persisted to sessions.json
		const sideRes = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "side query" }] },
				{ sessionId: "01a233f6-6253-737f-8382-4e04af98728b:side:15e5795434b2ec45", cwd: "/repo" },
			)
			.result();
		expect(sideRes.stopReason).toBe("stop");
		expect(harness.sessionStore.list()).toHaveLength(0);
		expect(fs.existsSync(harness.sessionStore.filePath)).toBe(false);

		// 3. Multi-turn `:side:conversation:<key>` reuses live ACP session in-memory, STILL not persisted to disk
		const sideConvId = "01a233f6-6253-737f-8382-4e04af98728b:side:conversation:btw-1";
		const sideConv1 = await harness.engine
			.streamSimple(TEST_MODEL, { messages: [{ role: "user", content: "btw 1" }] }, { sessionId: sideConvId, cwd: "/repo" })
			.result();
		const sideConv2 = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{
					messages: [
						{ role: "user", content: "btw 1" },
						sideConv1,
						{ role: "user", content: "btw 2" },
					],
				},
				{ sessionId: sideConvId, cwd: "/repo" },
			)
			.result();
		expect(sideConv1.stopReason).toBe("stop");
		expect(sideConv2.stopReason).toBe("stop");
		expect(sideConv1.providerPayload?.conversationId).toBe(sideConv2.providerPayload?.conversationId);
		expect(harness.sessionStore.list()).toHaveLength(0);

		// 4. Normal named main session IS persisted synchronously
		const mainId = "01a233f6-6253-737f-8382-4e04af98728b";
		const mainRes = await harness.engine
			.streamSimple(TEST_MODEL, { messages: [{ role: "user", content: "main turn" }] }, { sessionId: mainId, cwd: "/repo" })
			.result();
		expect(mainRes.stopReason).toBe("stop");
		expect(harness.sessionStore.list().map(r => r.ompSessionId)).toEqual([mainId]);

		// Router state persistence also omits :side: sticky pins
		harness.accountRouter.saveState();
		const routerJson = JSON.parse(fs.readFileSync(harness.accountRouter.statePath, "utf8")) as {
			sessionPins: Array<{ sessionId: string }>;
		};
		expect(routerJson.sessionPins.map(p => p.sessionId)).toEqual([mainId]);

		await harness.engine.shutdown();
	});

	test("P0.1 mode normalization (auto_edit/yolo -> accept-edits/auto) + runtime session accessors & bounded closeSession()", async () => {
		const harness = createHarness({
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "available_commands_update",
					sessionId: ctx.params.sessionId,
					commands: [
						{ name: "plan", description: "Enter planning mode" },
						{ name: "grill-me", description: "Interactive plan interview", input: { hint: "topic" } },
					],
				});
				ctx.emitUpdate({
					kind: "current_mode_update",
					sessionId: ctx.params.sessionId,
					currentModeId: "plan",
				});
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "Ready.",
				});
				return { stopReason: "end_turn" };
			},
		});

		// Legacy `yolo` normalizes to canonical `"auto"`, then live `current_mode_update` switches to `"plan"`.
		const res = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{
					messages: [{ role: "user", content: "Inspect status" }],
					tools: [{ name: "custom_status_ext", description: "additive tool" }],
				},
				{ sessionId: "mode-api-sess", cwd: "/repo", sessionMode: "yolo" },
			)
			.result();

		expect(res.stopReason).toBe("stop");
		expect(harness.hostPool.appliedConfigs[0]?.desired.mode).toBe("auto");
		expect(harness.engine.getActiveConversationId("mode-api-sess")).toBe("default-agy-1");
		expect(harness.engine.getActiveMode("mode-api-sess")).toBe("plan");
		expect(harness.engine.getAvailableCommands("mode-api-sess").map(c => c.name)).toEqual(["plan", "grill-me"]);
		expect(harness.engine.getAvailableCommands().map(c => c.name)).toEqual(["plan", "grill-me"]);

		// closeSession bounds a hung sessionClose RPC, removes live session, and clears runtime accessors.
		const client = harness.hostPool.getOrCreateClient("default");
		client.onSessionClose = async () => new Promise<void>(() => {});
		const startMs = Date.now();
		await harness.engine.closeSession("mode-api-sess", 40);
		const elapsedMs = Date.now() - startMs;

		expect(elapsedMs).toBeLessThan(300);
		expect(client.closeCalls).toEqual(["default-agy-1"]);
		expect(harness.engine.getActiveConversationId("mode-api-sess")).toBeUndefined();
		expect(harness.engine.getActiveMode("mode-api-sess")).toBeUndefined();
		expect(harness.engine.getAvailableCommands("mode-api-sess")).toEqual([]);
		await harness.engine.shutdown();
	});

	test("P0.2/P0.3 calls sessionClose on ephemeral turns, finished subagents, invalidated cache entries, and bounded shutdown()", async () => {
		const harness = createHarness({
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "ok",
				});
				return { stopReason: "end_turn" };
			},
		});
		const client = harness.hostPool.getOrCreateClient("default");

		// 1. Ephemeral turn closes ACP session immediately upon settling.
		await harness.engine
			.streamSimple(TEST_MODEL, { messages: [{ role: "user", content: "ephemeral" }] }, { cwd: "/repo" })
			.result();
		expect(client.closeCalls).toEqual(["default-agy-1"]);

		// 2. Subagent turn (taskDepth > 0) evicts from #liveSessions and closes ACP session on completion.
		await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "subagent job" }] },
				{ sessionId: "sub-cleanup-1", cwd: "/repo", taskDepth: 1 },
			)
			.result();
		expect(harness.engine.getActiveConversationId("sub-cleanup-1")).toBeUndefined();
		expect(client.closeCalls).toEqual(["default-agy-1", "default-agy-2"]);

		// 3. Persistent named session stays warm while idle, then shutdown() calls sessionClose within 200ms budget even if hung!
		await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "named warm" }] },
				{ sessionId: "warm-shutdown-sess", cwd: "/repo" },
			)
			.result();
		expect(harness.engine.getActiveConversationId("warm-shutdown-sess")).toBe("default-agy-3");
		expect(client.closeCalls).toEqual(["default-agy-1", "default-agy-2"]);

		client.onSessionClose = async () => new Promise<void>(() => {});
		const startMs = Date.now();
		await harness.engine.shutdown();
		const elapsedMs = Date.now() - startMs;

		expect(client.closeCalls).toEqual(["default-agy-1", "default-agy-2", "default-agy-3"]);
		expect(elapsedMs).toBeLessThan(900);
	});

	test("P0.3 #liveSessions normalizes cwd with path.resolve and invalidates+closes when mcpServers or extraDirectories change", async () => {
		let bridgeSeq = 0;
		const harness = createHarness({
			mcpBridgeFactory: () => {
				const port = 14_000 + ++bridgeSeq;
				return {
					start: async () => {},
					stop: async () => {},
					setTools: () => {},
					getAcpServerSpec: () => ({
						type: "http",
						name: "omp-additive-tools",
						url: `http://127.0.0.1:${port}/mcp`,
					}),
					resolveToolResult: () => true,
					cancelAllPending: () => {},
				};
			},
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: `mcp=${ctx.mcpServers.length}`,
				});
				return { stopReason: "end_turn" };
			},
		});
		const client = harness.hostPool.getOrCreateClient("default");

		// Turn 1: opens session with cwd "/repo/app/" (normalizes to "/repo/app"), no MCP servers.
		await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "turn 1" }] },
				{ sessionId: "cache-sess", cwd: "/repo/app/" },
			)
			.result();
		expect(client.newCalls.length).toBe(1);
		expect(client.newCalls[0]?.cwd).toBe("/repo/app");

		// Turn 2: equivalent path "/repo/./app" hits warm cache (zero reopen, zero sessionClose!).
		await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "turn 2" }] },
				{ sessionId: "cache-sess", cwd: "/repo/./app" },
			)
			.result();
		expect(client.newCalls.length).toBe(1);
		expect(client.resumeCalls.length).toBe(0);
		expect(client.closeCalls.length).toBe(0);

		// Turn 3: adding an additive MCP tool changes mcpServers presence -> closes old live handle and reopens with MCP!
		const turn3Res = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{
					messages: [{ role: "user", content: "turn 3" }],
					tools: [{ name: "custom_cache_tool", description: "additive" }],
				},
				{ sessionId: "cache-sess", cwd: "/repo/app" },
			)
			.result();
		expect(turn3Res.content).toEqual([{ type: "text", text: "mcp=1" }]);
		expect(client.closeCalls).toEqual(["default-agy-1"]);
		expect(client.resumeCalls.length).toBe(1);
		expect(client.resumeCalls[0]?.mcpServers?.length).toBe(1);

		// Turn 4: adding extraDirectories invalidates warm cache -> closes old live handle and reopens with additionalDirectories!
		await harness.engine
			.streamSimple(
				TEST_MODEL,
				{
					messages: [{ role: "user", content: "turn 4" }],
					tools: [{ name: "custom_cache_tool", description: "additive" }],
				},
				{ sessionId: "cache-sess", cwd: "/repo/app", extraDirectories: ["/repo/shared"] },
			)
			.result();
		expect(client.closeCalls).toEqual(["default-agy-1", "default-agy-1"]);
		expect(client.resumeCalls.length).toBe(2);
		expect(client.resumeCalls[1]?.additionalDirectories).toEqual(["/repo/shared"]);

		await harness.engine.shutdown();
	});

	test("P0.3 cumulative tool_call_update accumulates output & diff chunks and falls back to rawOutput when output is absent", async () => {
		const harness = createHarness({
			onPrompt: async ctx => {
				// Tool 1: incremental output chunks + snapshot dedup + rawOutput ignored because output is present
				ctx.emitUpdate({
					kind: "tool_call",
					sessionId: ctx.params.sessionId,
					toolCallId: "t-out",
					title: "run_command",
					toolKind: "execute",
					status: "in_progress",
				});
				ctx.emitUpdate({
					kind: "tool_call_update",
					sessionId: ctx.params.sessionId,
					toolCallId: "t-out",
					status: "in_progress",
					output: "line 1",
				});
				ctx.emitUpdate({
					kind: "tool_call_update",
					sessionId: ctx.params.sessionId,
					toolCallId: "t-out",
					status: "completed",
					output: "line 2",
					rawOutput: { ignoredBecauseOutputPresent: true },
				});

				// Tool 2: incremental diff chunks across updates
				ctx.emitUpdate({
					kind: "tool_call",
					sessionId: ctx.params.sessionId,
					toolCallId: "t-diff",
					title: "edit_file",
					toolKind: "edit",
					status: "in_progress",
				});
				ctx.emitUpdate({
					kind: "tool_call_update",
					sessionId: ctx.params.sessionId,
					toolCallId: "t-diff",
					status: "in_progress",
					diff: "--- a/a.ts\n+++ b/a.ts\n+const a = 1;",
				});
				ctx.emitUpdate({
					kind: "tool_call_update",
					sessionId: ctx.params.sessionId,
					toolCallId: "t-diff",
					status: "completed",
					diff: "--- a/b.ts\n+++ b/b.ts\n+const b = 2;",
				});

				// Tool 3: no output/diff, only rawOutput -> captured cleanly!
				ctx.emitUpdate({
					kind: "tool_call",
					sessionId: ctx.params.sessionId,
					toolCallId: "t-raw",
					title: "inspect_status",
					toolKind: "other",
					status: "in_progress",
				});
				ctx.emitUpdate({
					kind: "tool_call_update",
					sessionId: ctx.params.sessionId,
					toolCallId: "t-raw",
					status: "completed",
					rawOutput: { exitCode: 0, ok: true },
				});

				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "All tools complete.",
				});
				return { stopReason: "end_turn" };
			},
		});

		const msg = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "run tools" }] },
				{ sessionId: "cum-tool-sess", cwd: "/repo" },
			)
			.result();

		const thinkingText = msg.content
			.filter(b => b.type === "thinking")
			.map(b => (b.type === "thinking" ? b.thinking : ""))
			.join("\n");

		expect(thinkingText).toContain("• run_command");
		expect(thinkingText).toContain("line 1\nline 2");
		expect(thinkingText).not.toContain("ignoredBecauseOutputPresent");
		expect(thinkingText).toContain("+const a = 1;");
		expect(thinkingText).toContain("+const b = 2;");
		expect(thinkingText).toContain('{"exitCode":0,"ok":true}');
		await harness.engine.shutdown();
	});

	test("P0.3 forwards $/cancel_request AbortSignal to onPermissionRequest and onElicitationRequest", async () => {
		const permCancel = new AbortController();
		const elicitCancel = new AbortController();
		let receivedPermSignal: AbortSignal | undefined;
		let receivedElicitSignal: AbortSignal | undefined;

		const harness = createHarness({
			onPermissionRequest: async (_req, _ctx, opts) => {
				receivedPermSignal = opts?.signal;
				permCancel.abort();
				return { outcome: { outcome: "cancelled" } };
			},
			onElicitationRequest: async (_req, _ctx, opts) => {
				receivedElicitSignal = opts?.signal;
				elicitCancel.abort();
				return { action: "cancel" };
			},
			onPrompt: async ctx => {
				await ctx.requestPermission(
					{
						sessionId: ctx.params.sessionId,
						toolCall: { toolCallId: "p-sig-1", title: "bash" },
						options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
					},
					{ signal: permCancel.signal },
				);
				await ctx.requestElicitation(
					{
						sessionId: ctx.params.sessionId,
						message: "Enter token",
						mode: "form",
					},
					{ signal: elicitCancel.signal },
				);
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "handled",
				});
				return { stopReason: "end_turn" };
			},
		});

		const res = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "test cancel signals" }] },
				{ sessionId: "cancel-sig-sess", cwd: "/repo" },
			)
			.result();

		expect(res.stopReason).toBe("stop");
		expect(receivedPermSignal).toBe(permCancel.signal);
		expect(receivedPermSignal?.aborted).toBe(true);
		expect(receivedElicitSignal).toBe(elicitCancel.signal);
		expect(receivedElicitSignal?.aborted).toBe(true);
		await harness.engine.shutdown();
	});

	test("P0.6 forwards ImageContent from OMP ToolResultMessage into MCP tool response and handles MCP notifications/cancelled", async () => {
		let mcpResultContent: Array<{ type: string; text?: string; data?: string; mimeType?: string }> = [];
		let cancelledToolError = false;

		const harness = createHarness({
			onPrompt: async ctx => {
				const httpSpec = ctx.mcpServers.find((s): s is AcpMcpServerHttp => s.type === "http");
				if (!httpSpec) throw new Error("Missing HTTP MCP spec");
				const authHeader = httpSpec.headers?.find(h => h.name === "Authorization")?.value ?? "";

				// 1. Call additive tool that returns text + ImageContent
				const callResp = await fetch(httpSpec.url, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: authHeader,
						"MCP-Protocol-Version": "2026-07-28",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 10,
						method: "tools/call",
						params: { name: "screenshot_tool", arguments: {} },
					}),
				});
				const callJson = (await callResp.json()) as {
					result: { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };
				};
				mcpResultContent = callJson.result.content;

				// 2. Start a second call and immediately send JSON-RPC notifications/cancelled!
				const cancelledCallPromise = fetch(httpSpec.url, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: authHeader,
						"MCP-Protocol-Version": "2026-07-28",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 11,
						method: "tools/call",
						params: { name: "screenshot_tool", arguments: { slow: true } },
					}),
				});
				await Bun.sleep(10);
				await fetch(httpSpec.url, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: authHeader,
						"MCP-Protocol-Version": "2026-07-28",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						method: "notifications/cancelled",
						params: { requestId: 11, reason: "user cancelled tool" },
					}),
				});
				const cancelResp = await cancelledCallPromise;
				const cancelJson = (await cancelResp.json()) as { result: { isError?: boolean } };
				cancelledToolError = Boolean(cancelJson.result.isError);

				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "image+cancel ok",
				});
				return { stopReason: "end_turn" };
			},
		});

		const baseCtx: OmpContext = {
			messages: [{ role: "user", content: "capture screenshot" }],
			tools: [{ name: "screenshot_tool", description: "Returns screenshot image" }],
		};

		const step1 = await harness.engine
			.streamSimple(TEST_MODEL, baseCtx, { sessionId: "mcp-img-sess", cwd: "/repo" })
			.result();
		expect(step1.stopReason).toBe("toolUse");
		const tc1 = step1.content.find(b => b.type === "toolCall");
		if (!tc1 || tc1.type !== "toolCall") throw new Error("Expected first toolCall");

		const step2 = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{
					...baseCtx,
					messages: [
						...baseCtx.messages,
						step1,
						{
							role: "toolResult",
							toolCallId: tc1.id,
							toolName: "screenshot_tool",
							content: [
								{ type: "text", text: "Captured viewport" },
								{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
							],
						},
					],
				},
				{ sessionId: "mcp-img-sess", cwd: "/repo" },
			)
			.result();

		// Step 2 parked on call #2 before notifications/cancelled arrived; re-enter with toolResult to drain cleanly.
		expect(step2.stopReason).toBe("toolUse");
		const tc2 = step2.content.find(b => b.type === "toolCall");
		if (!tc2 || tc2.type !== "toolCall") throw new Error("Expected second toolCall");

		await Bun.sleep(25);
		const step3 = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{
					...baseCtx,
					messages: [
						...baseCtx.messages,
						step1,
						step2,
						{
							role: "toolResult",
							toolCallId: tc2.id,
							toolName: "screenshot_tool",
							content: [{ type: "text", text: "late result" }],
						},
					],
				},
				{ sessionId: "mcp-img-sess", cwd: "/repo" },
			)
			.result();

		expect(step3.stopReason).toBe("stop");
		expect(step3.content).toEqual([{ type: "text", text: "image+cancel ok" }]);
		expect(mcpResultContent).toEqual([
			{ type: "text", text: "Captured viewport" },
			{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
		]);
		expect(cancelledToolError).toBe(true);
		await harness.engine.shutdown();
	});

	test("P0.4 honors disableReasoning & minimizeEffort clamping, syncs warm configOptions, and applies metered rate cards only for metered billing", async () => {
		const meteredConfig: ProfilesConfigFile = {
			version: 1,
			defaultProfileId: "api-metered",
			profiles: [
				{
					id: "api-metered",
					label: "Gemini API Key",
					kind: "gemini-api-key",
					authMethod: "gemini-api-key",
					billingClass: "metered",
					storage: "isolated",
					apiKeyEnvVar: "GEMINI_API_KEY",
					priority: 0,
					maxInFlight: 4,
					enabled: true,
				},
			],
			rules: [],
		};

		const harness = createHarness({
			profilesConfig: meteredConfig,
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "clamped ok",
				});
				return {
					stopReason: "end_turn",
					usage: {
						inputTokens: 1_000_000,
						outputTokens: 500_000,
						cachedReadTokens: 0,
						totalTokens: 1_500_000,
					},
				};
			},
		});

		const client = harness.hostPool.getOrCreateClient("api-metered");
		client.onSessionNew = async () => ({
			sessionId: "metered-agy-1",
			configOptions: [
				{
					id: "model",
					category: "model",
					currentValue: "gemini-4-neon",
					options: [
						{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
						{ value: "gemini-api://gemini-2.5-flash", name: "Custom Flash" },
					],
				},
				{
					id: "thought_level",
					category: "thought_level",
					currentValue: "high",
					options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
				},
			],
		});

		// 1. disableReasoning clamps xhigh -> low AND warm configOptions sync adds custom model + metered cost > 0!
		const r1 = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "Generate title" }] },
				{ sessionId: "clamp-1", cwd: "/repo", reasoning: "xhigh", disableReasoning: true },
			)
			.result();

		expect(r1.stopReason).toBe("stop");
		expect(r1.providerPayload?.effort).toBe("low");
		expect(harness.hostPool.appliedConfigs[0]?.desired.effort).toBe("low");
		// Gemini 4 Neon metered rate card: $2/1M input + $12/1M output => $2 + $6 = $8.00!
		expect(r1.usage.cost.input).toBeCloseTo(2.0, 5);
		expect(r1.usage.cost.output).toBeCloseTo(6.0, 5);
		expect(r1.usage.cost.total).toBeCloseTo(8.0, 5);
		// Warm configOptions synced into AgyModelCatalog without spawning `agy models`!
		expect(harness.modelCatalog.getModel("gemini-api://gemini-2.5-flash")?.id).toBe(
			"gemini-api://gemini-2.5-flash",
		);

		// 2. minimizeEffort clamps high -> minimal for models supporting "minimal" (even with requiresEffort: false).
		const minimalModel: OmpModel = {
			...TEST_MODEL,
			id: "gemini-4-minimal-test",
			thinking: {
				mode: "effort",
				efforts: ["minimal", "low", "medium", "high"],
				defaultLevel: "high",
				requiresEffort: false,
			},
		};
		const r2 = await harness.engine
			.streamSimple(
				minimalModel,
				{ messages: [{ role: "user", content: "Minimize effort turn" }] },
				{ sessionId: "clamp-2", cwd: "/repo", reasoning: "high", minimizeEffort: true },
			)
			.result();
		expect(r2.stopReason).toBe("stop");
		expect(r2.providerPayload?.effort).toBe("minimal");
		expect(harness.hostPool.appliedConfigs[1]?.desired.effort).toBe("minimal");
		await harness.engine.shutdown();
	});

	test("P1.5/P1.7/P2.6 emits onSessionTitle, onPlanUpdate, onWorkingStatus (cleared on settle/park/abort), onAvailableCommands (replayed), wires providerSessionState, and auto-extracts resource_link", async () => {
		const titles: Array<{ sessionId: string; agySessionId: string; title: string }> = [];
		const plans: Array<{
			sessionId: string;
			agySessionId: string;
			entries: Array<{ content: string; status: string; priority?: string }>;
		}> = [];
		const working: Array<{ sessionId: string; text: string | undefined }> = [];
		const commandsEvents: Array<{ sessionId: string; agySessionId: string; commands: AcpAvailableCommand[] }> = [];

		const workspaceDir = makeTempDir();
		const targetFile = path.join(workspaceDir, "README.md");
		fs.writeFileSync(targetFile, "# Project\nHello world\n", "utf8");

		const harness = createHarness({
			onSessionTitle: info => titles.push(info),
			onPlanUpdate: info => plans.push(info),
			onWorkingStatus: info => working.push(info),
			onAvailableCommands: info => commandsEvents.push(info),
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "session_info_update",
					sessionId: ctx.params.sessionId,
					title: "Refactor auth flow",
				});
				ctx.emitUpdate({
					kind: "plan",
					sessionId: ctx.params.sessionId,
					entries: [
						{ content: "Read README", status: "completed" },
						{ content: "Apply patch", status: "in_progress" },
					],
				});
				ctx.emitUpdate({
					kind: "agent_thought_chunk",
					sessionId: ctx.params.sessionId,
					text: "Inspecting...",
				});
				ctx.emitUpdate({
					kind: "tool_call",
					sessionId: ctx.params.sessionId,
					toolCallId: "work-1",
					title: "read_file",
					toolKind: "read",
					status: "in_progress",
				});
				ctx.emitUpdate({
					kind: "tool_call_update",
					sessionId: ctx.params.sessionId,
					toolCallId: "work-1",
					status: "completed",
					output: "done",
				});
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "All done.",
				});
				return { stopReason: "end_turn" };
			},
		});

		// Pre-populate hostPool buffered commands (as emitted right after session/new before bindSession).
		harness.hostPool.bufferedCommands.set("default-agy-1", [
			{ name: "compact", description: "Compact conversation" },
		]);

		const providerSessionState = new Map<string, unknown>();
		const promptText = "Please inspect @README.md and https://example.com/guide";
		const res = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: promptText }] },
				{ sessionId: "telemetry-sess", cwd: workspaceDir, providerSessionState },
			)
			.result();

		expect(res.stopReason).toBe("stop");
		expect(titles).toEqual([
			{ sessionId: "telemetry-sess", agySessionId: "default-agy-1", title: "Refactor auth flow" },
		]);
		expect(plans).toEqual([
			{
				sessionId: "telemetry-sess",
				agySessionId: "default-agy-1",
				entries: [
					{ content: "Read README", status: "completed" },
					{ content: "Apply patch", status: "in_progress" },
				],
			},
		]);
		expect(commandsEvents).toEqual([
			{
				sessionId: "telemetry-sess",
				agySessionId: "default-agy-1",
				commands: [{ name: "compact", description: "Compact conversation" }],
			},
		]);
		expect(working.some(w => w.text?.includes("Thinking"))).toBe(true);
		expect(working.some(w => w.text?.includes("read_file"))).toBe(true);
		expect(working[working.length - 1]).toEqual({ sessionId: "telemetry-sess", text: undefined });

		// P1.7: autoExtractResourceLinks attached resource_link blocks while preserving user text 100% verbatim!
		const client = harness.hostPool.getOrCreateClient("default");
		const sentBlocks = client.promptCalls[0]?.prompt ?? [];
		expect(sentBlocks.some(b => b.type === "resource_link" && b.uri.includes("README.md"))).toBe(true);
		expect(sentBlocks.some(b => b.type === "resource_link" && b.uri === "https://example.com/guide")).toBe(true);
		expect(sentBlocks.some(b => b.type === "text" && b.text === promptText)).toBe(true);

		// P2.6: providerSessionState registered a lightweight close handle that closes the live ACP session!
		expect(providerSessionState.size).toBe(1);
		const handle = Array.from(providerSessionState.values())[0] as { close: () => Promise<void> | void };
		expect(typeof handle.close).toBe("function");
		await handle.close();
		expect(client.closeCalls).toEqual(["default-agy-1"]);
		expect(harness.engine.getActiveConversationId("telemetry-sess")).toBeUndefined();
		expect(providerSessionState.size).toBe(0);

		await harness.engine.shutdown();
	});

	test("P1.1 mid-turn live steering handoff: ignores id1 empty-usage end_turn, keeps streaming through multi-steer, settles on idN combined usage, supports reject() fallback and mid-steer abort", async () => {
		function createMockLiveSteering(): {
			source: OmpLiveSteering;
			accepted: UserMessage[][];
			rejected: UserMessage[][];
			push: (messages: UserMessage[]) => void;
		} {
			const queue: UserMessage[][] = [];
			const accepted: UserMessage[][] = [];
			const rejected: UserMessage[][] = [];
			let waiter: PromiseWithResolvers<void> | undefined;

			const push = (messages: UserMessage[]): void => {
				queue.push(messages);
				if (waiter) {
					const w = waiter;
					waiter = undefined;
					w.resolve();
				}
			};

			const source: OmpLiveSteering = {
				wait: async (signal: AbortSignal): Promise<void> => {
					if (queue.length > 0 || signal.aborted) return;
					const nextWaiter = Promise.withResolvers<void>();
					waiter = nextWaiter;
					const onAbort = (): void => {
						if (waiter === nextWaiter) waiter = undefined;
						nextWaiter.resolve();
					};
					signal.addEventListener("abort", onAbort, { once: true });
					try {
						await nextWaiter.promise;
					} finally {
						signal.removeEventListener("abort", onAbort);
					}
				},
				claim: async (signal: AbortSignal): Promise<OmpLiveSteeringClaim | undefined> => {
					if (signal.aborted || queue.length === 0) return undefined;
					const batch = queue.shift()!;
					let settled = false;
					return {
						messages: batch,
						accept: () => {
							if (settled) return;
							settled = true;
							accepted.push(batch);
						},
						reject: () => {
							if (settled) return;
							settled = true;
							rejected.push(batch);
						},
					};
				},
			};

			return { source, accepted, rejected, push };
		}

		// Case A: Multi-steer ownership handoff (id1 -> id2 -> id3), mirroring live agy 1.5.22 contract!
		let callSeq = 0;
		const id1Gate = Promise.withResolvers<AcpPromptResult>();
		const id2Gate = Promise.withResolvers<AcpPromptResult>();
		const id3Gate = Promise.withResolvers<AcpPromptResult>();
		const steerA = createMockLiveSteering();

		const hMulti = createHarness({
			onPrompt: async ctx => {
				const seq = ++callSeq;
				if (seq === 1) {
					ctx.emitUpdate({
						kind: "agent_message_chunk",
						sessionId: ctx.params.sessionId,
						text: "Part1-",
					});
					return id1Gate.promise;
				}
				if (seq === 2) {
					// Simulate agy 1.5.22: id1 resolves immediately (~10ms) with empty-usage end_turn!
					setTimeout(() => id1Gate.resolve({ stopReason: "end_turn" }), 5);
					ctx.emitUpdate({
						kind: "agent_message_chunk",
						sessionId: ctx.params.sessionId,
						text: "Steer1-",
					});
					return id2Gate.promise;
				}
				// Steer #2 hands off id2 -> id3!
				setTimeout(() => id2Gate.resolve({ stopReason: "end_turn" }), 5);
				await Bun.sleep(15);
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "Steer2Done",
				});
				return id3Gate.promise;
			},
		});

		const streamA = hMulti.engine.streamSimple(
			TEST_MODEL,
			{
				systemPrompt: "HARNESS_SECRET_MUST_NEVER_BE_SENT",
				messages: [{ role: "user", content: "Original prompt" }],
			},
			{ sessionId: "steer-multi", cwd: "/repo", liveSteering: steerA.source },
		);

		await Bun.sleep(15);
		steerA.push([{ role: "user", content: "STOP and steer #1" }]);
		await Bun.sleep(25);
		expect(hMulti.hostPool.activeLeases).toBe(1); // Lease STILL held after id1 handoff!

		steerA.push([{ role: "user", content: "Now steer #2 verbatim" }]);
		await Bun.sleep(30);
		expect(hMulti.hostPool.activeLeases).toBe(1); // Lease STILL held after id2 handoff!

		id3Gate.resolve({
			stopReason: "end_turn",
			usage: {
				inputTokens: 32_755,
				outputTokens: 4_505,
				cachedReadTokens: 27_414,
				thoughtTokens: 2_333,
				totalTokens: 64_674,
			},
		});

		const resA = await streamA.result();
		expect(resA.stopReason).toBe("stop");
		expect(resA.content).toEqual([{ type: "text", text: "Part1-Steer1-Steer2Done" }]);
		expect(resA.usage.input).toBe(32_755);
		expect(resA.usage.output).toBe(4_505);
		expect(resA.usage.cacheRead).toBe(27_414);
		expect(resA.usage.reasoningTokens).toBe(2_333);
		expect(resA.usage.totalTokens).toBe(64_674);
		expect(steerA.accepted.length).toBe(2);
		expect(steerA.rejected.length).toBe(0);
		expect(hMulti.hostPool.activeLeases).toBe(0);

		// Verify verbatim steering text and zero systemPrompt leakage in all dispatched prompts.
		const multiClient = hMulti.hostPool.getOrCreateClient("default");
		expect(multiClient.promptCalls.length).toBe(3);
		expect(JSON.stringify(multiClient.promptCalls)).not.toContain("HARNESS_SECRET_MUST_NEVER_BE_SENT");
		expect(multiClient.promptCalls[1]?.prompt).toEqual([{ type: "text", text: "STOP and steer #1" }]);
		expect(multiClient.promptCalls[2]?.prompt).toEqual([{ type: "text", text: "Now steer #2 verbatim" }]);
		await hMulti.engine.shutdown();

		// Case B: Dispatch failure triggers claimed.reject() fallback and restores ownership to id1!
		let rejectSeq = 0;
		const id1FallbackGate = Promise.withResolvers<AcpPromptResult>();
		const steerB = createMockLiveSteering();

		const hReject = createHarness({
			onPrompt: async ctx => {
				const seq = ++rejectSeq;
				if (seq === 1) {
					ctx.emitUpdate({
						kind: "agent_message_chunk",
						sessionId: ctx.params.sessionId,
						text: "Original-",
					});
					return id1FallbackGate.promise;
				}
				throw new AcpRpcError("Concurrent prompt rejected", -32600, undefined, "session/prompt");
			},
		});

		const streamB = hReject.engine.streamSimple(
			TEST_MODEL,
			{ messages: [{ role: "user", content: "Start turn" }] },
			{ sessionId: "steer-reject", cwd: "/repo", liveSteering: steerB.source },
		);
		await Bun.sleep(15);
		steerB.push([{ role: "user", content: "Deferred steer" }]);
		await Bun.sleep(25);

		expect(steerB.accepted.length).toBe(0);
		expect(steerB.rejected.length).toBe(1);

		// Original turn id1 still owns the stream and completes normally!
		id1FallbackGate.resolve({ stopReason: "end_turn" });
		const resB = await streamB.result();
		expect(resB.stopReason).toBe("stop");
		expect(resB.content).toEqual([{ type: "text", text: "Original-" }]);
		expect(hReject.hostPool.activeLeases).toBe(0);
		await hReject.engine.shutdown();

		// Case C: Clean abort mid-steer aborts both id1 and id2 signals and releases lease!
		let abortSeq = 0;
		const seenSignals: Array<AbortSignal | undefined> = [];
		const id1AbortGate = Promise.withResolvers<AcpPromptResult>();
		const steerC = createMockLiveSteering();
		const abortCtrl = new AbortController();

		const hAbort = createHarness({
			onPrompt: async ctx => {
				const seq = ++abortSeq;
				seenSignals.push(ctx.params.signal);
				if (seq === 1) {
					ctx.emitUpdate({
						kind: "agent_message_chunk",
						sessionId: ctx.params.sessionId,
						text: "Working...",
					});
					return id1AbortGate.promise;
				}
				id1AbortGate.resolve({ stopReason: "end_turn" });
				return new Promise<AcpPromptResult>(() => {});
			},
		});

		const streamC = hAbort.engine.streamSimple(
			TEST_MODEL,
			{ messages: [{ role: "user", content: "Long turn" }] },
			{ sessionId: "steer-abort", cwd: "/repo", signal: abortCtrl.signal, liveSteering: steerC.source },
		);
		await Bun.sleep(15);
		steerC.push([{ role: "user", content: "Steer then cancel" }]);
		await Bun.sleep(25);
		expect(steerC.accepted.length).toBe(1);

		abortCtrl.abort();
		const resC = await streamC.result();
		expect(resC.stopReason).toBe("aborted");
		expect(seenSignals.length).toBe(2);
		expect(seenSignals[0]?.aborted).toBe(true);
		expect(seenSignals[1]?.aborted).toBe(true);
		expect(hAbort.hostPool.activeLeases).toBe(0);
		await hAbort.engine.shutdown();
	});

	test("P0.3/P1.5/P2.6 clears onWorkingStatus on park & abort, resets hasBackgroundDelegation after text resumes, and scopes providerSessionState.releaseSession", async () => {
		const workingEvents: Array<{ sessionId: string; text: string | undefined }> = [];
		const notices: Array<{ level: string; message: string }> = [];
		let capturedOnToolCall: McpBridgeOptions["onToolCall"] | undefined;
		let nowMs = 1_765_000_000_000;
		let mode: "park" | "abort" | "bg-reset" | "plain" = "park";

		const harness = createHarness({
			clock: { now: () => nowMs },
			silenceWarningMs: 25,
			onWorkingStatus: info => workingEvents.push(info),
			onNotice: (level, message) => notices.push({ level, message }),
			mcpBridgeFactory: opts => {
				capturedOnToolCall = opts.onToolCall;
				return {
					start: async () => {},
					stop: async () => {},
					setTools: () => {},
					getAcpServerSpec: () => ({
						type: "http",
						name: "omp-additive-tools",
						url: "http://127.0.0.1:18999/mcp",
					}),
					resolveToolResult: () => true,
					cancelAllPending: () => {},
				};
			},
			onPrompt: async ctx => {
				if (mode === "park") {
					ctx.emitUpdate({
						kind: "agent_thought_chunk",
						sessionId: ctx.params.sessionId,
						text: "Calling additive tool...",
					});
					capturedOnToolCall?.({
						callId: "park-ws-1",
						toolName: "custom_ws_tool",
						args: {},
						resolve: () => {},
					});
					return new Promise<AcpPromptResult>(() => {});
				}
				if (mode === "abort") {
					ctx.emitUpdate({
						kind: "tool_call",
						sessionId: ctx.params.sessionId,
						toolCallId: "abort-ws-1",
						title: "run_command",
						status: "in_progress",
					});
					return new Promise<AcpPromptResult>(() => {});
				}
				if (mode === "bg-reset") {
					ctx.emitUpdate({
						kind: "tool_call",
						sessionId: ctx.params.sessionId,
						toolCallId: "bg-sub-1",
						title: "invoke_subagent",
						status: "completed",
					});
					// Real assistant output resumes -> clears hasBackgroundDelegation!
					ctx.emitUpdate({
						kind: "agent_message_chunk",
						sessionId: ctx.params.sessionId,
						text: "Subagent done; continuing...",
					});
					// Single quiet interval after text resumed must now emit normal warning (not deferred 3x as background!).
					nowMs += 600_000;
					await Bun.sleep(40);
					return { stopReason: "end_turn" };
				}
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.params.sessionId,
					text: "ok",
				});
				return { stopReason: "end_turn" };
			},
		});

		// 1. Park clears onWorkingStatus to undefined!
		const parked = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{
					messages: [{ role: "user", content: "Run additive" }],
					tools: [{ name: "custom_ws_tool", description: "additive" }],
				},
				{ sessionId: "ws-park-sess", cwd: "/repo" },
			)
			.result();
		expect(parked.stopReason).toBe("toolUse");
		expect(workingEvents.filter(e => e.sessionId === "ws-park-sess").at(-1)).toEqual({
			sessionId: "ws-park-sess",
			text: undefined,
		});
		await harness.engine.closeSession("ws-park-sess");

		// 2. Abort clears onWorkingStatus to undefined!
		mode = "abort";
		const abortCtrl = new AbortController();
		const abortStream = harness.engine.streamSimple(
			TEST_MODEL,
			{ messages: [{ role: "user", content: "Abort me" }] },
			{ sessionId: "ws-abort-sess", cwd: "/repo", signal: abortCtrl.signal },
		);
		await Bun.sleep(10);
		abortCtrl.abort();
		const abortedRes = await abortStream.result();
		expect(abortedRes.stopReason).toBe("aborted");
		expect(workingEvents.filter(e => e.sessionId === "ws-abort-sess").at(-1)).toEqual({
			sessionId: "ws-abort-sess",
			text: undefined,
		});

		// 3. hasBackgroundDelegation resets after agent_message_chunk resumes!
		mode = "bg-reset";
		const bgRes = await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "bg reset check" }] },
				{ sessionId: "bg-reset-sess", cwd: "/repo" },
			)
			.result();
		expect(bgRes.stopReason).toBe("stop");
		expect(notices.some(n => n.level === "warning" && n.message.includes("quiet"))).toBe(true);

		// 4. providerSessionState.releaseSession(sideId) closes ONLY the side session, keeping main warm!
		mode = "plain";
		const sharedState = new Map<string, unknown>();
		await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "main" }] },
				{ sessionId: "main-keep", cwd: "/repo", providerSessionState: sharedState },
			)
			.result();
		const sideId = "main-keep:side:abc123";
		await harness.engine
			.streamSimple(
				TEST_MODEL,
				{ messages: [{ role: "user", content: "side" }] },
				{ sessionId: sideId, cwd: "/repo", providerSessionState: sharedState },
			)
			.result();

		expect(sharedState.size).toBe(2);
		for (const entry of Array.from(sharedState.values())) {
			(entry as { releaseSession?: (id: string) => void }).releaseSession?.(sideId);
		}
		await Bun.sleep(10);
		expect(harness.engine.getActiveConversationId(sideId)).toBeUndefined();
		expect(harness.engine.getActiveConversationId("main-keep")).toBeDefined();
		expect(sharedState.size).toBe(1);

		await harness.engine.shutdown();
	});
});
