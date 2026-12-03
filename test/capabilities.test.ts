import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AcpRpcError, type AcpSessionHandlers } from "../src/core/acp-client.ts";
import type { DesiredSessionConfig } from "../src/core/acp-host-pool.ts";
import {
	AntigravityCapabilitiesService,
	BRIDGE_DELEGATION_TOOLS,
	buildCapabilityModels,
	buildZeroCostUsage,
	detectImageFormatAndSize,
	extractImagePathsFromTurn,
	getImageCapabilityModelId,
	parseWebSearchTurnOutput,
	resolveAndValidateMediaPaths,
	scanDirectoryForRecentImages,
	WEB_SEARCH_CATALOG_MODEL_ID,
	type CapabilitiesAccountRouterLike,
	type CapabilitiesHostPoolLike,
	type CapabilitiesModelCatalogLike,
	type CapabilitiesProfileStoreLike,
	type CapabilityProgressEvent,
} from "../src/core/capabilities.ts";
import { filterAdditiveOmpTools } from "../src/core/mcp-bridge.ts";
import type {
	AccountProfile,
	AcpElicitationRequest,
	AcpElicitationResponse,
	AcpPermissionRequest,
	AcpPermissionResponse,
	AcpPromptContentBlock,
	AcpPromptResult,
	AcpSessionInfo,
	AcpSessionUpdate,
	AgyCommandRunner,
	ClassifiedError,
	Clock,
	ModelFamily,
	OmpModel,
	RouteOutcome,
	RouteRequest,
} from "../src/core/types.ts";
import {
	createAntigravityExtension,
	type OmpExtensionApi,
	type OmpExtensionContext,
	type OmpProviderRegistrationConfig,
} from "../src/omp-extension/omp-antigravity-acp.ts";
import {
	buildAgyToolDefinitions,
	type OmpRegisteredToolDefinition,
	type OmpRegisteredToolResult,
	type OmpToolRenderTheme,
} from "../src/omp-extension/tools.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "omp-agy-cap-"): string {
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

/** Minimal valid 2x3 PNG binary (IHDR dimensions = 2x3). */
function makeMinimalPng(width = 2, height = 3): Uint8Array {
	const buf = new Uint8Array(32);
	buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
	buf.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
	buf[16] = (width >>> 24) & 0xff;
	buf[17] = (width >>> 16) & 0xff;
	buf[18] = (width >>> 8) & 0xff;
	buf[19] = width & 0xff;
	buf[20] = (height >>> 24) & 0xff;
	buf[21] = (height >>> 16) & 0xff;
	buf[22] = (height >>> 8) & 0xff;
	buf[23] = height & 0xff;
	return buf;
}

/** Minimal valid JPEG header with SOF0 dimensions. */
function makeMinimalJpeg(width = 640, height = 480): Uint8Array {
	return new Uint8Array([
		0xff, 0xd8, // SOI
		0xff, 0xc0, // SOF0
		0x00, 0x0b, // length = 11
		0x08, // precision
		(height >>> 8) & 0xff,
		height & 0xff,
		(width >>> 8) & 0xff,
		width & 0xff,
		0x03, // components
		0x01, 0x11, 0x00,
		0xff, 0xd9, // EOI
	]);
}

const TEST_PROFILE: AccountProfile = {
	id: "default",
	label: "Default",
	kind: "agy-acp",
	billingClass: "subscription",
	storage: "default",
	authMethod: "oauth-personal",
	enabled: true,
	priority: 1,
	maxInFlight: 4,
	reservePct: 10,
};

const OVERFLOW_PROFILE: AccountProfile = {
	id: "work-overflow",
	label: "Work Overflow",
	kind: "agy-acp",
	billingClass: "subscription",
	storage: "isolated",
	authMethod: "oauth-business",
	enabled: true,
	priority: 2,
	maxInFlight: 4,
	reservePct: 10,
};

const IMG_MODEL: OmpModel = {
	id: "antigravity-image-generator",
	name: "Antigravity Image Generator",
	provider: "antigravity-native",
	api: "google-generative-ai",
	kind: "image",
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_048_576,
	maxTokens: 65_536,
};

interface FakeTurnCtx {
	sessionId: string;
	profileId: string;
	cwd: string;
	additionalDirectories?: string[];
	mcpServers?: unknown[];
	prompt: AcpPromptContentBlock[];
	signal?: AbortSignal;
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

function createFakeService(options: {
	onPrompt: (ctx: FakeTurnCtx) => Promise<AcpPromptResult>;
	brainRootDir?: string;
	isolatedAppDataDir?: string;
	profileStore?: CapabilitiesProfileStoreLike;
	selectProfile?: (request: RouteRequest) => Promise<RouteOutcome>;
	onAuthenticate?: (profileId: string, methodId: string) => Promise<void>;
	onSessionClose?: (sessionId: string) => Promise<void>;
	onInteractivePermissionRequest?: (
		req: AcpPermissionRequest,
		ctx: { sessionId: string; profileId: string; signal?: AbortSignal },
	) => Promise<AcpPermissionResponse>;
	onInteractiveElicitationRequest?: (
		req: AcpElicitationRequest,
		ctx: { sessionId: string; profileId: string; signal?: AbortSignal },
	) => Promise<AcpElicitationResponse>;
	modelCatalog?: CapabilitiesModelCatalogLike;
	clock?: Clock;
}) {
	const successes: Array<{ profileId: string; family: ModelFamily; modelId?: string }> = [];
	const errors: Array<{ profileId: string; error: ClassifiedError; family: ModelFamily; modelId?: string }> = [];
	const halfOpenReleases: Array<{ profileId: string; family?: ModelFamily; modelId?: string }> = [];
	const routeRequests: RouteRequest[] = [];
	const appliedConfigs: DesiredSessionConfig[] = [];
	const canceledSessions: string[] = [];
	const closedSessions: string[] = [];
	const authCalls: Array<{ profileId: string; methodId: string }> = [];
	const notices: Array<{ level: "info" | "warning" | "error"; message: string; meta?: Record<string, unknown> }> = [];
	let sessionCounter = 0;

	const accountRouter: CapabilitiesAccountRouterLike = {
		selectProfile: async req => {
			routeRequests.push(req);
			if (options.selectProfile) {
				return await options.selectProfile(req);
			}
			return {
				ok: true,
				profile: TEST_PROFILE,
				profileHash: "hash-default",
				reason: "default",
				notifyUser: false,
			};
		},
		recordSuccess: (profileId, family, modelId) => {
			successes.push({ profileId, family, modelId });
		},
		recordError: (profileId, error, family, modelId) => {
			errors.push({ profileId, error, family, modelId });
		},
		releaseHalfOpenProbe: (profileId, family, modelId) => {
			halfOpenReleases.push({ profileId, family, modelId });
		},
	};

	const hostPool: CapabilitiesHostPoolLike = {
		acquire: async acquireParams => {
			const handlersMap = new Map<string, AcpSessionHandlers>();
			const sessionMeta = new Map<
				string,
				{ cwd: string; additionalDirectories?: string[]; mcpServers?: unknown[] }
			>();
			const activeProfileId = acquireParams.profile.id;
			return {
				profileId: activeProfileId,
				bindSession: (agySessionId, handlers) => {
					if (handlers) handlersMap.set(agySessionId, handlers);
					return () => {
						handlersMap.delete(agySessionId);
					};
				},
				release: () => {},
				client: {
					authenticate: options.onAuthenticate
						? async methodId => {
								authCalls.push({ profileId: activeProfileId, methodId });
								await options.onAuthenticate?.(activeProfileId, methodId);
							}
						: undefined,
					sessionNew: async params => {
						sessionCounter += 1;
						const sessionId = `agy-cap-sess-${sessionCounter}`;
						sessionMeta.set(sessionId, {
							cwd: params.cwd,
							additionalDirectories: params.additionalDirectories,
							mcpServers: params.mcpServers,
						});
						const info: AcpSessionInfo = { sessionId };
						return info;
					},
					sessionPrompt: async params => {
						const handlers = handlersMap.get(params.sessionId);
						const meta = sessionMeta.get(params.sessionId) ?? { cwd: "/tmp" };
						const turnPromise = options.onPrompt({
							sessionId: params.sessionId,
							profileId: activeProfileId,
							cwd: meta.cwd,
							additionalDirectories: meta.additionalDirectories,
							mcpServers: meta.mcpServers,
							prompt: params.prompt,
							signal: params.signal,
							emitUpdate: u => handlers?.onSessionUpdate?.(u),
							requestPermission: async (req, reqOpts) =>
								(await handlers?.onPermissionRequest?.(req, reqOpts)) ?? { outcome: { outcome: "cancelled" } },
							requestElicitation: async (req, reqOpts) =>
								(await handlers?.onElicitationRequest?.(req, reqOpts)) ?? { action: "cancel" },
						});
						if (!params.signal) return await turnPromise;
						return await new Promise<AcpPromptResult>((resolve, reject) => {
							const onAbort = (): void => {
								const reason = params.signal?.reason;
								reject(reason instanceof Error ? reason : new Error("Aborted"));
							};
							if (params.signal?.aborted) {
								onAbort();
								return;
							}
							params.signal?.addEventListener("abort", onAbort, { once: true });
							turnPromise.then(
								val => {
									params.signal?.removeEventListener("abort", onAbort);
									resolve(val);
								},
								err => {
									params.signal?.removeEventListener("abort", onAbort);
									reject(err);
								},
							);
						});
					},
					sessionCancel: async sessionId => {
						canceledSessions.push(sessionId);
					},
					sessionClose: async sessionId => {
						closedSessions.push(sessionId);
						if (options.onSessionClose) {
							await options.onSessionClose(sessionId);
						}
					},
				},
			};
		},
		applySessionConfig: async (_client, _session, desired) => {
			appliedConfigs.push(desired);
			return { configOptions: [] };
		},
	};

	const profileStore: CapabilitiesProfileStoreLike | undefined =
		options.profileStore ??
		(options.isolatedAppDataDir
			? {
					buildAgyRuntimeEnv: () => ({
						args: ["--gemini-dir", path.dirname(options.isolatedAppDataDir!), "--app-data-dir", "antigravity-cli"],
						env: { HOME: "/should/not/be/used" },
						appDataDir: options.isolatedAppDataDir,
					}),
				}
			: options.brainRootDir
				? {
						buildAgyRuntimeEnv: () => ({
							args: [],
							env: { AGY_APP_DATA_DIR: options.brainRootDir },
						}),
					}
				: undefined);

	const service = new AntigravityCapabilitiesService({
		accountRouter,
		hostPool,
		profileStore,
		modelCatalog: options.modelCatalog,
		onInteractivePermissionRequest: options.onInteractivePermissionRequest,
		onInteractiveElicitationRequest: options.onInteractiveElicitationRequest,
		onNotice: (level, message, meta) => {
			notices.push({ level, message, meta });
		},
		clock: options.clock,
	});

	return {
		service,
		successes,
		errors,
		halfOpenReleases,
		routeRequests,
		appliedConfigs,
		canceledSessions,
		closedSessions,
		authCalls,
		notices,
	};
}

function makeFakeExtCtx(cwd: string, sessionId = "omp-sess-1"): OmpExtensionContext {
	return {
		cwd,
		hasUI: true,
		sessionManager: { getSessionId: () => sessionId },
		ui: {
			select: async () => undefined,
			confirm: async () => false,
			input: async () => undefined,
			notify: () => {},
			setStatus: () => {},
		},
	};
}

function stripSimpleAnsi(str: string): string {
	let out = "";
	let i = 0;
	while (i < str.length) {
		if (str.charCodeAt(i) === 27 && str.charCodeAt(i + 1) === 91) {
			i += 2;
			while (i < str.length) {
				const ch = str.charCodeAt(i);
				i += 1;
				if (ch >= 64 && ch <= 126) break;
			}
			continue;
		}
		out += str[i] ?? "";
		i += 1;
	}
	return out;
}

describe("Antigravity universal OMP capabilities", () => {
	test("buildCapabilityModels returns @image (google-generative-ai) and @web (google / web-search) models", () => {
		const normal = buildCapabilityModels(false);
		expect(normal).toHaveLength(2);
		expect(normal[0]).toMatchObject({
			id: "antigravity-image-generator",
			api: "google-generative-ai",
			kind: "image",
		});
		expect(normal[1]).toMatchObject({
			id: WEB_SEARCH_CATALOG_MODEL_ID,
			api: "web-search",
			kind: "search",
		});

		const tagged = buildCapabilityModels(true);
		expect(tagged[0]?.id).toBe(getImageCapabilityModelId(true));
		expect(tagged[0]?.name).toContain("🧪");
		expect(tagged[1]?.id).toBe("google");
		expect(tagged[1]?.name).toContain("🧪");
	});

	test("buildZeroCostUsage preserves thoughtTokens (reasoningTokens) and cachedReadTokens", () => {
		const usage = buildZeroCostUsage({
			inputTokens: 1_000,
			outputTokens: 250,
			cachedReadTokens: 800,
			cachedWriteTokens: 50,
			thoughtTokens: 400,
		});
		expect(usage.input).toBe(1_000);
		expect(usage.output).toBe(250);
		expect(usage.cacheRead).toBe(800);
		expect(usage.cacheWrite).toBe(50);
		expect(usage.reasoningTokens).toBe(400);
		expect(usage.totalTokens).toBe(2_500);
		expect(usage.cost.total).toBe(0);
	});

	test("detectImageFormatAndSize parses PNG and JPEG dimensions and rejects non-images", () => {
		expect(detectImageFormatAndSize(makeMinimalPng(512, 768))).toEqual({
			mimeType: "image/png",
			size: "512x768",
		});
		expect(detectImageFormatAndSize(makeMinimalJpeg(1024, 768))).toEqual({
			mimeType: "image/jpeg",
			size: "1024x768",
		});
		expect(detectImageFormatAndSize(new TextEncoder().encode("not an image file at all"))).toBeUndefined();
	});

	test("extractImagePathsFromTurn extracts file:/// URIs and tool locations while excluding input files", () => {
		const exclude = new Set(["/tmp/work/input-1.png"]);
		const text = [
			"Edited `/tmp/work/input-1.png` and saved output to:",
			"[result](file:///tmp/brain/out%20image_1.jpg)",
		].join("\n");
		const paths = extractImagePathsFromTurn(
			text,
			[
				{
					toolCallId: "tc-1",
					title: "image-generator",
					locations: ["/tmp/brain/second.png"],
				},
			],
			exclude,
		);
		expect(paths).toEqual(["/tmp/brain/out image_1.jpg", "/tmp/brain/second.png"]);
	});

	test("parseWebSearchTurnOutput captures authoritative tool_call.rawInput.query, searchRequests, JSON and fallback links", () => {
		const jsonReply = [
			"```json",
			JSON.stringify({
				answer: "Bun is an all-in-one JavaScript runtime.",
				sources: [
					{ title: "Bun Official", url: "https://bun.sh", snippet: "Fast JS runtime" },
					{ title: "Duplicate", url: "https://bun.sh" },
					{ title: "Unsafe", url: "javascript:alert(1)" },
				],
				citations: [{ title: "Bun Docs", url: "https://bun.sh/docs", citedText: "Install Bun" }],
				searchQueries: ["bun javascript runtime"],
			}),
			"```",
		].join("\n");

		const parsed = parseWebSearchTurnOutput(
			jsonReply,
			[
				{
					toolCallId: "tc-search-1",
					title: '"bun runtime" on Web',
					toolKind: "search",
					rawInput: { query: "bun runtime official" },
					locations: [],
				},
			],
			5,
		);
		expect(parsed.answer).toBe("Bun is an all-in-one JavaScript runtime.");
		expect(parsed.sources.map(s => s.url)).toEqual(["https://bun.sh/", "https://bun.sh/docs"]);
		expect(parsed.citations).toHaveLength(1);
		expect(parsed.searchQueries).toEqual(["bun runtime official", "bun javascript runtime"]);
		expect(parsed.searchRequests).toBe(1);

		const fallback = parseWebSearchTurnOutput(
			"See [Docs](https://example.org/docs) and https://example.org/blog.",
			[],
			1,
		);
		expect(fallback.sources).toHaveLength(1);
		expect(fallback.sources[0]?.url).toBe("https://example.org/docs");
		expect(fallback.sources[0]?.title).toBe("Docs");
		expect(fallback.searchRequests).toBe(0);
	});

	test("resolveAndValidateMediaPaths validates audio/video/PDF/image files and returns rich fileDetails metadata", () => {
		const cwd = makeTempDir("omp-media-cwd-");
		const externalDir = makeTempDir("omp-media-ext-");
		const audioPath = path.join(cwd, "clip.ogg");
		const videoPath = path.join(externalDir, "demo.mp4");
		const pdfPath = path.join(cwd, "spec.pdf");
		const pngPath = path.join(cwd, "diagram.png");
		const badPath = path.join(cwd, "script.sh");
		fs.writeFileSync(audioPath, "OggS-fake-audio");
		fs.writeFileSync(videoPath, "ftyp-fake-video");
		fs.writeFileSync(pdfPath, "%PDF-1.7 fake");
		fs.writeFileSync(pngPath, makeMinimalPng(320, 180));
		fs.writeFileSync(badPath, "#!/bin/sh\necho hi");

		const ok = resolveAndValidateMediaPaths(["clip.ogg", videoPath, "spec.pdf", "diagram.png"], cwd);
		expect(ok.resolvedPaths).toEqual([
			fs.realpathSync(audioPath),
			fs.realpathSync(videoPath),
			fs.realpathSync(pdfPath),
			fs.realpathSync(pngPath),
		]);
		expect(ok.extraDirs).toEqual([fs.realpathSync(externalDir)]);
		expect(ok.fileDetails).toEqual([
			{ path: fs.realpathSync(audioPath), mediaKind: "audio", sizeBytes: 15, mimeType: "audio/ogg" },
			{ path: fs.realpathSync(videoPath), mediaKind: "video", sizeBytes: 15, mimeType: "video/mp4" },
			{ path: fs.realpathSync(pdfPath), mediaKind: "pdf", sizeBytes: 13, mimeType: "application/pdf" },
			{
				path: fs.realpathSync(pngPath),
				mediaKind: "image",
				sizeBytes: 32,
				mimeType: "image/png",
				dimensions: "320x180",
			},
		]);

		expect(() => resolveAndValidateMediaPaths(["script.sh"], cwd)).toThrow(/Unsupported media extension/);
		expect(() => resolveAndValidateMediaPaths(["missing.mp3"], cwd)).toThrow(/Media file not found/);
		expect(() => resolveAndValidateMediaPaths([], cwd)).toThrow(/at least one/);
	});

	test("generateImage uses canonical mode accept-edits, isolated appDataDir, Trap B subagent dispatch, count cap, and cleans ephemeral brain artifacts + closes session", async () => {
		const isolatedRoot = makeTempDir("omp-agy-isolated-");
		const isolatedAppData = path.join(isolatedRoot, ".gemini", "antigravity-cli");
		const brainSessionDir = path.join(isolatedAppData, "brain", "agy-cap-sess-1");
		fs.mkdirSync(brainSessionDir, { recursive: true });
		const outImage1 = path.join(brainSessionDir, "generated_1.png");
		const outImage2 = path.join(brainSessionDir, "generated_2.png");

		let observedTempDir = "";
		let observedInputExistsDuringTurn = false;
		let shellDenied = false;
		let brainWriteAllowed = false;
		let subagentAllowed = false;
		let wrongSubagentDenied = false;
		let observedMcpCount = -1;

		const { service, successes, appliedConfigs, closedSessions, routeRequests } = createFakeService({
			isolatedAppDataDir: isolatedAppData,
			onPrompt: async ctx => {
				observedTempDir = ctx.cwd;
				observedMcpCount = ctx.mcpServers?.length ?? -1;
				observedInputExistsDuringTurn = fs.existsSync(path.join(ctx.cwd, "input-1.png"));

				// Trap B: invoke_subagent with kind="other" & TypeName="image-generator" must be allowed
				const subResp = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: {
						title: "Run invoke_subagent",
						kind: "other",
						rawInput: { TypeName: "image-generator", Prompt: "leaf icon" },
					},
					options: [
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "deny", name: "Deny", kind: "reject_once" },
					],
				});
				subagentAllowed =
					subResp.outcome.outcome === "selected" && subResp.outcome.optionId === "allow";

				// Unrelated subagent type must remain rejected
				const wrongSub = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: {
						title: "Run invoke_subagent",
						kind: "other",
						rawInput: { TypeName: "shell-runner" },
					},
					options: [
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "deny", name: "Deny", kind: "reject_once" },
					],
				});
				wrongSubagentDenied =
					wrongSub.outcome.outcome === "selected" && wrongSub.outcome.optionId === "deny";

				// Shell execution must be denied fail-closed
				const shellResp = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: { title: "run_command rm -rf /", kind: "bash" },
					options: [
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "deny", name: "Deny", kind: "reject_once" },
					],
				});
				shellDenied =
					shellResp.outcome.outcome === "selected" && shellResp.outcome.optionId === "deny";

				// Write inside isolated appDataDir/brain/<sessionId> must be allowed
				const brainResp = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: {
						title: "write_file",
						kind: "write",
						rawInput: { AbsolutePath: outImage1 },
					},
					options: [
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "deny", name: "Deny", kind: "reject_once" },
					],
				});
				brainWriteAllowed =
					brainResp.outcome.outcome === "selected" && brainResp.outcome.optionId === "allow";

				fs.writeFileSync(outImage1, makeMinimalPng(128, 256));
				fs.writeFileSync(outImage2, makeMinimalPng(64, 64));
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.sessionId,
					text: `Generated images:\nfile://${outImage1}\nfile://${outImage2}`,
				});
				return {
					stopReason: "end_turn",
					usage: { inputTokens: 100, outputTokens: 25, thoughtTokens: 40, cachedReadTokens: 30 },
				};
			},
		});

		const result = await service.generateImage(
			IMG_MODEL,
			{
				prompt: "Minimalist green leaf icon",
				aspectRatio: "1:1",
				count: 1,
				inputImages: [
					{
						data: Buffer.from(makeMinimalPng(16, 16)).toString("base64"),
						mimeType: "image/png",
					},
				],
			},
			{ sessionId: "pinned-img-sess" },
		);

		expect(appliedConfigs[0]?.mode).toBe("accept-edits");
		expect(appliedConfigs[0]?.alwaysReapply).toBe(false);
		expect(routeRequests[0]?.sessionId).toBe("pinned-img-sess");
		expect(observedMcpCount).toBe(0);
		expect(observedInputExistsDuringTurn).toBe(true);
		expect(subagentAllowed).toBe(true);
		expect(wrongSubagentDenied).toBe(true);
		expect(shellDenied).toBe(true);
		expect(brainWriteAllowed).toBe(true);
		// Capped to request.count === 1
		expect(result.images).toHaveLength(1);
		expect(result.images[0]?.mimeType).toBe("image/png");
		expect(result.images[0]?.size).toBe("128x256");
		expect(result.usage.reasoningTokens).toBe(40);
		expect(result.usage.cacheRead).toBe(30);
		expect(result.usage.cost.total).toBe(0);
		expect(successes).toHaveLength(1);
		// Session closed in finally + ephemeral brain images and tmpDir cleaned up!
		expect(closedSessions).toEqual(["agy-cap-sess-1"]);
		expect(fs.existsSync(observedTempDir)).toBe(false);
		expect(fs.existsSync(outImage1)).toBe(false);
		expect(fs.existsSync(outImage2)).toBe(false);
	});

	test("generateImage falls back to scanDirectoryForRecentImages when text cites an unreadable/nonexistent path", async () => {
		const isolatedRoot = makeTempDir("omp-agy-fallback-");
		const isolatedAppData = path.join(isolatedRoot, ".gemini", "antigravity-cli");
		const brainSessionDir = path.join(isolatedAppData, "brain", "agy-cap-sess-1");
		fs.mkdirSync(brainSessionDir, { recursive: true });
		const realImage = path.join(brainSessionDir, "actual_generated.png");

		const { service } = createFakeService({
			isolatedAppDataDir: isolatedAppData,
			onPrompt: async ctx => {
				fs.writeFileSync(realImage, makeMinimalPng(256, 256));
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.sessionId,
					text: "Saved to /nonexistent/path/ghost.png",
				});
				return { stopReason: "end_turn" };
			},
		});

		const result = await service.generateImage(IMG_MODEL, { prompt: "Sunset logo" });
		expect(result.images).toHaveLength(1);
		expect(result.images[0]?.size).toBe("256x256");
		expect(fs.existsSync(realImage)).toBe(false);

		// Standalone scanDirectoryForRecentImages helper still works cleanly
		const manualImg = path.join(brainSessionDir, "manual.png");
		fs.writeFileSync(manualImg, makeMinimalPng(8, 8));
		expect(scanDirectoryForRecentImages(brainSessionDir, Date.now() - 5_000)).toContain(path.resolve(manualImg));
	});

	test("webSearch uses mode: default, strict read-only gate, parsedQuery.sites/excludedSites, rawInput.query, and searchRequests", async () => {
		let capturedPrompt = "";
		let searchAllowed = false;
		let writeDenied = false;

		const { service, appliedConfigs, closedSessions, routeRequests } = createFakeService({
			onPrompt: async ctx => {
				capturedPrompt = ctx.prompt.map(b => (b.type === "text" ? b.text : "")).join("\n");

				const rSearch = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: { title: "search_web", kind: "search" },
					options: [
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "deny", name: "Deny", kind: "reject_once" },
					],
				});
				searchAllowed = rSearch.outcome.outcome === "selected" && rSearch.outcome.optionId === "allow";

				const rWrite = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: { title: "write_file", kind: "edit" },
					options: [
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "deny", name: "Deny", kind: "reject_once" },
					],
				});
				writeDenied = rWrite.outcome.outcome === "selected" && rWrite.outcome.optionId === "deny";

				ctx.emitUpdate({
					kind: "tool_call",
					sessionId: ctx.sessionId,
					toolCallId: "tc-web-1",
					title: '"TypeScript 5.8 release" on Web',
					toolKind: "search",
					rawInput: { query: "TypeScript 5.8 release notes site:devblogs.microsoft.com" },
				});
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.sessionId,
					text: '```json\n{"answer":"TypeScript 5.8 released.","sources":[{"title":"TS Blog","url":"https://devblogs.microsoft.com/typescript/","snippet":"Release notes"}]}\n```',
				});
				return { stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 } };
			},
		});

		const res = await service.webSearch({
			query: "TypeScript latest release",
			limit: 5,
			sessionId: "omp-web-pin",
			parsedQuery: {
				sites: ["devblogs.microsoft.com", "typescriptlang.org"],
				excludedSites: ["spam.example"],
				after: "2026-01-01",
			},
		});

		expect(appliedConfigs[0]?.mode).toBe("default");
		expect(appliedConfigs[0]?.alwaysReapply).toBe(false);
		expect(routeRequests[0]?.sessionId).toBe("omp-web-pin");
		expect(searchAllowed).toBe(true);
		expect(writeDenied).toBe(true);
		expect(capturedPrompt).toContain("devblogs.microsoft.com, typescriptlang.org");
		expect(capturedPrompt).toContain("spam.example");
		expect(capturedPrompt).toContain("2026-01-01");
		expect(res.provider).toBe("google");
		expect(res.answer).toBe("TypeScript 5.8 released.");
		expect(res.sources).toHaveLength(1);
		expect(res.searchQueries).toEqual(["TypeScript 5.8 release notes site:devblogs.microsoft.com"]);
		expect(res.usage?.searchRequests).toBe(1);
		expect(closedSessions).toEqual(["agy-cap-sess-1"]);

		// Deceptive 429 notice triggers router cooldown
		const quotaHarness = createFakeService({
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.sessionId,
					text: "⚠ Individual quota reached. Usage resets in 30 minutes.",
				});
				return { stopReason: "end_turn" };
			},
		});

		await expect(quotaHarness.service.webSearch({ query: "test" })).rejects.toThrow(/429|quota|RESOURCE_EXHAUSTED/i);
		expect(quotaHarness.errors).toHaveLength(1);
		expect(quotaHarness.errors[0]?.error.kind).toBe("quota_exhausted");
	});

	test("inspectMedia REJECTS empty-path read-only calls, supports AbsolutePath/uri/file/filename, and returns fileDetails", async () => {
		const cwd = makeTempDir("omp-media-sec-");
		const audioFile = path.join(cwd, "voice.opus");
		const pngFile = path.join(cwd, "chart.png");
		const secretFile = path.join(cwd, "other.txt");
		fs.writeFileSync(audioFile, "OggS-opus-sample");
		fs.writeFileSync(pngFile, makeMinimalPng(400, 300));
		fs.writeFileSync(secretFile, "secret");

		let allowedLocation = false;
		let allowedAbsolutePath = false;
		let allowedFileUri = false;
		let deniedEmptyPathRead = false;
		let deniedOtherFile = false;
		let deniedWrite = false;

		const { service, closedSessions } = createFakeService({
			onPrompt: async ctx => {
				const opts = [
					{ optionId: "allow", name: "Allow", kind: "allow_once" },
					{ optionId: "deny", name: "Deny", kind: "reject_once" },
				];

				const rLoc = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: { title: "read_file", kind: "read", locations: [{ path: audioFile }] },
					options: opts,
				});
				allowedLocation = rLoc.outcome.outcome === "selected" && rLoc.outcome.optionId === "allow";

				const rAbs = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: { title: "read_file", kind: "read", rawInput: { AbsolutePath: pngFile } },
					options: opts,
				});
				allowedAbsolutePath = rAbs.outcome.outcome === "selected" && rAbs.outcome.optionId === "allow";

				const rUri = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: { title: "read_file", kind: "read", rawInput: { uri: `file://${audioFile}` } },
					options: opts,
				});
				allowedFileUri = rUri.outcome.outcome === "selected" && rUri.outcome.optionId === "allow";

				// SECURITY FIX: empty-path read-only tool call (e.g. grep/list with no path) MUST be rejected!
				const rEmpty = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: { title: "grep_search", kind: "search", rawInput: { query: "password" } },
					options: opts,
				});
				deniedEmptyPathRead = rEmpty.outcome.outcome === "selected" && rEmpty.outcome.optionId === "deny";

				const rOther = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: { title: "read_file", kind: "read", rawInput: { filename: secretFile } },
					options: opts,
				});
				deniedOtherFile = rOther.outcome.outcome === "selected" && rOther.outcome.optionId === "deny";

				const rWrite = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: { title: "write_file", kind: "write", locations: [{ path: audioFile }] },
					options: opts,
				});
				deniedWrite = rWrite.outcome.outcome === "selected" && rWrite.outcome.optionId === "deny";

				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.sessionId,
					text: "Transcript: Hello from Antigravity media inspection.",
				});
				return { stopReason: "end_turn" };
			},
		});

		const mediaRes = await service.inspectMedia({ paths: ["voice.opus", "chart.png"], cwd });
		expect(allowedLocation).toBe(true);
		expect(allowedAbsolutePath).toBe(true);
		expect(allowedFileUri).toBe(true);
		expect(deniedEmptyPathRead).toBe(true);
		expect(deniedOtherFile).toBe(true);
		expect(deniedWrite).toBe(true);
		expect(mediaRes.text).toContain("Hello from Antigravity media inspection");
		expect(mediaRes.fileDetails).toHaveLength(2);
		expect(mediaRes.fileDetails[0]?.mediaKind).toBe("audio");
		expect(mediaRes.fileDetails[1]).toMatchObject({
			mediaKind: "image",
			dimensions: "400x300",
			mimeType: "image/png",
		});
		expect(closedSessions).toEqual(["agy-cap-sess-1"]);
	});

	test("runResearch & runWorkflow enforce Trap B subagent/workflow dispatch and forward elicitations interactively (or cancel headless)", async () => {
		const cwd = makeTempDir("omp-res-wf-");
		let researchSubagentAllowed = false;
		let workflowDispatchAllowed = false;
		let elicitationResult: AcpElicitationResponse | undefined;
		let headlessElicitationResult: AcpElicitationResponse | undefined;

		const interactive = createFakeService({
			onInteractiveElicitationRequest: async req => ({
				action: "accept",
				content: { confirmed: true, prompt: req.message },
			}),
			onPrompt: async ctx => {
				const opts = [
					{ optionId: "allow", name: "Allow", kind: "allow_once" },
					{ optionId: "deny", name: "Deny", kind: "reject_once" },
				];
				const promptText = ctx.prompt.map(b => (b.type === "text" ? b.text : "")).join("\n");
				if (promptText.includes("Research brief:")) {
					const r = await ctx.requestPermission({
						sessionId: ctx.sessionId,
						toolCall: {
							title: "Run invoke_subagent",
							kind: "other",
							rawInput: { TypeName: "research", Prompt: "Find ACP entry points" },
						},
						options: opts,
					});
					researchSubagentAllowed = r.outcome.outcome === "selected" && r.outcome.optionId === "allow";
				} else {
					const r = await ctx.requestPermission({
						sessionId: ctx.sessionId,
						toolCall: {
							title: "Run run_workflow",
							kind: "other",
							rawInput: { Script: 'print("ok")', Description: "fanout" },
						},
						options: opts,
					});
					workflowDispatchAllowed = r.outcome.outcome === "selected" && r.outcome.optionId === "allow";
					elicitationResult = await ctx.requestElicitation({
						sessionId: ctx.sessionId,
						message: "Select target environment",
					});
				}
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.sessionId,
					text: "Completed cleanly.",
				});
				return { stopReason: "end_turn" };
			},
		});

		const researchRes = await interactive.service.runResearch({ query: "Find ACP entry points", scope: "codebase", cwd });
		expect(researchRes.scope).toBe("codebase");
		expect(researchSubagentAllowed).toBe(true);

		const wfRes = await interactive.service.runWorkflow({ goal: "Analyze 3 modules in parallel", cwd });
		expect(wfRes.text).toBe("Completed cleanly.");
		expect(workflowDispatchAllowed).toBe(true);
		expect(elicitationResult).toEqual({
			action: "accept",
			content: { confirmed: true, prompt: "Select target environment" },
		});

		// Headless workflow cancels elicitation fail-closed
		const headless = createFakeService({
			onPrompt: async ctx => {
				headlessElicitationResult = await ctx.requestElicitation({
					sessionId: ctx.sessionId,
					message: "Need user input",
				});
				ctx.emitUpdate({ kind: "agent_message_chunk", sessionId: ctx.sessionId, text: "Done." });
				return { stopReason: "end_turn" };
			},
		});
		await headless.service.runWorkflow({ goal: "Headless check", cwd });
		expect(headlessElicitationResult).toEqual({ action: "cancel" });
	});

	test("1x pre-tool 429 failover emits mandatory overflow notice, 401 re-auth retries pre-tool, toolsStarted>0 never retries, 403 TOS_VIOLATION never rotates, and abort releases half_open", async () => {
		// 1. Pre-tool 429 -> 1x overflow failover + visible warning notice + dynamic modelCatalog slug
		let selectCalls = 0;
		const catalog: CapabilitiesModelCatalogLike = {
			resolveForTurn: (id, effort) => ({
				baseId: id,
				modelSlug: effort ? `${id}-${effort}-dynamic` : `${id}-dynamic`,
			}),
		};
		const failover = createFakeService({
			modelCatalog: catalog,
			selectProfile: async () => {
				selectCalls += 1;
				if (selectCalls === 1) {
					return {
						ok: true,
						profile: TEST_PROFILE,
						profileHash: "hash-default",
						reason: "default",
						notifyUser: false,
					};
				}
				return {
					ok: true,
					profile: OVERFLOW_PROFILE,
					profileHash: "hash-overflow",
					reason: "overflow",
					overflowFrom: TEST_PROFILE.id,
					overflowReason: "429 quota_exhausted",
					notifyUser: true,
				};
			},
			onPrompt: async ctx => {
				if (ctx.profileId === TEST_PROFILE.id) {
					throw new AcpRpcError("Quota reached", 429);
				}
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.sessionId,
					text: '```json\n{"answer":"Recovered via overflow.","sources":[]}\n```',
				});
				return { stopReason: "end_turn" };
			},
		});

		const recovered = await failover.service.webSearch({ query: "overflow test" });
		expect(recovered.answer).toBe("Recovered via overflow.");
		expect(recovered.model).toBe("antigravity:gemini-4-hydrogen-low-dynamic");
		expect(failover.errors).toHaveLength(1);
		expect(failover.errors[0]?.profileId).toBe(TEST_PROFILE.id);
		expect(failover.successes).toHaveLength(1);
		expect(failover.successes[0]?.profileId).toBe(OVERFLOW_PROFILE.id);
		expect(failover.notices).toHaveLength(1);
		expect(failover.notices[0]?.level).toBe("warning");
		expect(failover.notices[0]?.meta?.overflow).toBe(true);
		expect(failover.notices[0]?.meta?.overflowFrom).toBe(TEST_PROFILE.id);
		expect(failover.closedSessions).toEqual(["agy-cap-sess-1", "agy-cap-sess-2"]);

		// 2. NEVER retry on 429 once any tool has started (toolsStartedCount > 0)
		let postToolSelects = 0;
		const postTool = createFakeService({
			selectProfile: async () => {
				postToolSelects += 1;
				return {
					ok: true,
					profile: postToolSelects === 1 ? TEST_PROFILE : OVERFLOW_PROFILE,
					profileHash: "hash",
					reason: postToolSelects === 1 ? "default" : "overflow",
					notifyUser: postToolSelects > 1,
				};
			},
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "tool_call",
					sessionId: ctx.sessionId,
					toolCallId: "tc-started",
					title: "search_web",
					toolKind: "search",
				});
				throw new AcpRpcError("Rate limit mid-turn", 429);
			},
		});
		await expect(postTool.service.webSearch({ query: "no mid-turn retry" })).rejects.toThrow(/Rate limit/);
		expect(postToolSelects).toBe(1);

		// 3. 1x pre-tool 401 re-auth retry succeeds
		let authAttempted = false;
		const reauth = createFakeService({
			onAuthenticate: async () => {
				authAttempted = true;
			},
			onPrompt: async ctx => {
				if (!authAttempted) {
					throw new AcpRpcError("UNAUTHENTICATED", 401);
				}
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.sessionId,
					text: '```json\n{"answer":"Re-authenticated OK.","sources":[]}\n```',
				});
				return { stopReason: "end_turn" };
			},
		});
		const reauthRes = await reauth.service.webSearch({ query: "reauth" });
		expect(reauthRes.answer).toBe("Re-authenticated OK.");
		expect(reauth.authCalls).toEqual([{ profileId: TEST_PROFILE.id, methodId: "oauth-personal" }]);

		// 4. 403 TOS_VIOLATION is strictly terminal (NEVER retries, NEVER rotates!)
		let tosSelects = 0;
		const tos = createFakeService({
			selectProfile: async () => {
				tosSelects += 1;
				return {
					ok: true,
					profile: tosSelects === 1 ? TEST_PROFILE : OVERFLOW_PROFILE,
					profileHash: "hash",
					reason: tosSelects === 1 ? "default" : "overflow",
					notifyUser: tosSelects > 1,
				};
			},
			onPrompt: async () => {
				throw new AcpRpcError("Account restricted", 403);
			},
		});
		await expect(tos.service.webSearch({ query: "tos test" })).rejects.toThrow(/Account restricted|Terms of Service/i);
		expect(tosSelects).toBe(1);
		expect(tos.errors).toHaveLength(1);
		expect(tos.errors[0]?.error.kind).toBe("tos_violation");
		expect(tos.errors[0]?.error.rotatable).toBe(false);
		expect(tos.notices.some(n => n.level === "error")).toBe(true);

		// 5. Abort releases half_open probe without recording cooldown error
		const abortController = new AbortController();
		const aborted = createFakeService({
			onPrompt: async ctx => {
				setTimeout(() => abortController.abort(new Error("User cancelled")), 15);
				return await new Promise<AcpPromptResult>((_resolve, reject) => {
					ctx.signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
				});
			},
		});
		await expect(
			aborted.service.webSearch({ query: "abort probe", signal: abortController.signal }),
		).rejects.toThrow(/User cancelled|Aborted/i);
		expect(aborted.errors).toHaveLength(0);
		expect(aborted.halfOpenReleases).toHaveLength(1);
		expect(aborted.halfOpenReleases[0]).toEqual({
			profileId: TEST_PROFILE.id,
			family: "gemini",
			modelId: "gemini-4-hydrogen",
		});
		expect(aborted.closedSessions).toEqual(["agy-cap-sess-1"]);
	});

	test("throttled onProgress / onUpdate events and park-paused timeout during interactive permission wait", async () => {
		const cwd = makeTempDir("omp-progress-");
		let nowMs = 10_000;
		const fakeClock: Clock = { now: () => nowMs };
		const progressEvents: CapabilityProgressEvent[] = [];

		// 1. Throttling (~400ms) across tool_call, tool_call_update, plan, and agent_message_chunk
		const progHarness = createFakeService({
			clock: fakeClock,
			onPrompt: async ctx => {
				ctx.emitUpdate({ kind: "plan", sessionId: ctx.sessionId, entries: [{ content: "Step 1", status: "in_progress" }] });
				// Rapid burst within 100ms -> throttled
				nowMs += 50;
				ctx.emitUpdate({ kind: "tool_call", sessionId: ctx.sessionId, toolCallId: "t1", title: "grep_search" });
				nowMs += 50;
				ctx.emitUpdate({ kind: "tool_call_update", sessionId: ctx.sessionId, toolCallId: "t1", status: "completed" });
				// Advance past 400ms throttle window -> fires immediately
				nowMs += 450;
				ctx.emitUpdate({ kind: "agent_message_chunk", sessionId: ctx.sessionId, text: "Findings ready." });
				return { stopReason: "end_turn" };
			},
		});

		await progHarness.service.runResearch({
			query: "Progress test",
			cwd,
			onProgress: ev => progressEvents.push(ev),
		});
		expect(progressEvents.map(e => e.phase)).toEqual(["plan", "streaming"]);

		// 2. Park-paused timeout: 70ms timeout MUST NOT expire while parked 150ms inside onPermissionRequest!
		const parkedHarness = createFakeService({
			onInteractivePermissionRequest: async req => {
				await new Promise(resolve => setTimeout(resolve, 150));
				const allow = req.options.find(o => o.kind === "allow_once")!;
				return { outcome: { outcome: "selected", optionId: allow.optionId } };
			},
			onPrompt: async ctx => {
				const resp = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: { title: "edit_file", kind: "edit" },
					options: [
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "deny", name: "Deny", kind: "reject_once" },
					],
				});
				expect(resp.outcome.outcome).toBe("selected");
				ctx.emitUpdate({ kind: "agent_message_chunk", sessionId: ctx.sessionId, text: "Survived park pause!" });
				return { stopReason: "end_turn" };
			},
		});

		const survived = await parkedHarness.service.runWorkflow({
			goal: "Interactive wait",
			cwd,
			timeoutSeconds: 0.07,
		});
		expect(survived.text).toBe("Survived park pause!");

		// 3. Unparked stall DOES time out and releases half_open probe!
		const hungHarness = createFakeService({
			onPrompt: async () => await new Promise<AcpPromptResult>(() => {}),
		});
		await expect(
			hungHarness.service.runWorkflow({ goal: "Stalled turn", cwd, timeoutSeconds: 0.05 }),
		).rejects.toThrow(/timed out/i);
		expect(hungHarness.halfOpenReleases).toHaveLength(1);
		expect(hungHarness.closedSessions).toEqual(["agy-cap-sess-1"]);
	});

	test("antigravity_browser is fail-closed headless, forwards interactive prompts, cleans recordings unless keepArtifacts, and blocks CAPTCHA bypass", async () => {
		const isolatedRoot = makeTempDir("omp-agy-browser-");
		const isolatedAppData = path.join(isolatedRoot, ".gemini", "antigravity-cli");
		const brainSessionDir1 = path.join(isolatedAppData, "brain", "agy-cap-sess-1");
		const brainSessionDir2 = path.join(isolatedAppData, "brain", "agy-cap-sess-2");
		fs.mkdirSync(brainSessionDir1, { recursive: true });
		fs.mkdirSync(brainSessionDir2, { recursive: true });
		const recMp4 = path.join(brainSessionDir1, "session_recording.mp4");
		const recPng = path.join(brainSessionDir1, "frame_01.png");
		const keptPng = path.join(brainSessionDir2, "kept_shot.png");

		let observedPrompt = "";
		let headlessPermDenied = false;
		let headlessElicitCancelled = false;

		const headless = createFakeService({
			isolatedAppDataDir: isolatedAppData,
			onPrompt: async ctx => {
				observedPrompt = ctx.prompt.map(b => (b.type === "text" ? b.text : "")).join("\n");
				const pResp = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: { title: "browser_click", kind: "read" },
					options: [
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "deny", name: "Deny", kind: "reject_once" },
					],
				});
				headlessPermDenied = pResp.outcome.outcome === "selected" && pResp.outcome.optionId === "deny";
				const eResp = await ctx.requestElicitation({
					sessionId: ctx.sessionId,
					message: "Confirm login",
				});
				headlessElicitCancelled = eResp.action === "cancel";

				if (ctx.sessionId === "agy-cap-sess-1") {
					fs.writeFileSync(recMp4, "ftyp-mp4-recording");
					fs.writeFileSync(recPng, makeMinimalPng(32, 32));
				} else {
					fs.writeFileSync(keptPng, makeMinimalPng(32, 32));
				}
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.sessionId,
					text: "Verified landing page title.",
				});
				return { stopReason: "end_turn" };
			},
		});

		// Reject unsafe non-http(s) URLs
		await expect(
			headless.service.runBrowser({ task: "Check page", url: "javascript:alert(1)" }),
		).rejects.toThrow(/http:\/\/ or https:\/\//);

		const res1 = await headless.service.runBrowser({
			task: "Verify docs homepage",
			url: "https://example.org/docs",
		});
		expect(headlessPermDenied).toBe(true);
		expect(headlessElicitCancelled).toBe(true);
		expect(observedPrompt).toMatch(/\/browser/);
		expect(observedPrompt).toMatch(/CAPTCHA/i);
		expect(res1.url).toBe("https://example.org/docs");
		expect(res1.artifacts).toEqual([]);
		expect(res1.artifactsCleaned).toBe(2);
		expect(fs.existsSync(recMp4)).toBe(false);
		expect(fs.existsSync(recPng)).toBe(false);
		expect(headless.closedSessions).toEqual(["agy-cap-sess-1"]);

		// keepArtifacts: true preserves recordings
		const res2 = await headless.service.runBrowser({
			task: "Capture screenshot",
			url: "https://example.org",
			keepArtifacts: true,
		});
		expect(res2.artifactsCleaned).toBe(0);
		expect(res2.artifacts).toEqual([path.resolve(keptPng)]);
		expect(fs.existsSync(keptPng)).toBe(true);

		// Interactive browser forwards both permission and elicitation
		let interactivePermForwarded = false;
		let interactiveElicitForwarded = false;
		const interactive = createFakeService({
			onInteractivePermissionRequest: async req => {
				interactivePermForwarded = true;
				return { outcome: { outcome: "selected", optionId: req.options[0]!.optionId } };
			},
			onInteractiveElicitationRequest: async () => {
				interactiveElicitForwarded = true;
				return { action: "accept", content: { ok: true } };
			},
			onPrompt: async ctx => {
				await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: { title: "browser_submit", kind: "other" },
					options: [
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "deny", name: "Deny", kind: "reject_once" },
					],
				});
				await ctx.requestElicitation({ sessionId: ctx.sessionId, message: "2FA?" });
				ctx.emitUpdate({ kind: "agent_message_chunk", sessionId: ctx.sessionId, text: "Interactive OK." });
				return { stopReason: "end_turn" };
			},
		});
		const resInteractive = await interactive.service.runBrowser({ task: "Check interactive flow" });
		expect(interactivePermForwarded).toBe(true);
		expect(interactiveElicitForwarded).toBe(true);
		expect(resInteractive.text).toBe("Interactive OK.");
	});

	test("extractStructuredJson runs isolated agy -p --json-schema with 0600 temp file cleanup and #1884 per-profile serialization", async () => {
		const cwd = makeTempDir("omp-struct-");
		let observedSchemaPath = "";
		let observedSchemaMode = 0;
		let observedArgs: string[] = [];
		let inFlight = 0;
		let maxConcurrent = 0;
		const execOrder: string[] = [];

		const fakeRunner: AgyCommandRunner = {
			exec: async (_binaryPath, args) => {
				inFlight += 1;
				maxConcurrent = Math.max(maxConcurrent, inFlight);
				const promptArg = args[args.indexOf("-p") + 1] ?? "";
				execOrder.push(`start:${promptArg}`);
				const schemaIdx = args.indexOf("--json-schema");
				const schemaPath = schemaIdx >= 0 ? (args[schemaIdx + 1] ?? "") : "";
				if (promptArg === "first") {
					observedArgs = [...args];
					observedSchemaPath = schemaPath;
					observedSchemaMode = fs.statSync(schemaPath).mode & 0o777;
				}
				await new Promise(resolve => setTimeout(resolve, 25));
				execOrder.push(`end:${promptArg}`);
				inFlight -= 1;

				if (promptArg === "first") {
					return {
						exitCode: 0,
						stdout: JSON.stringify({
							session_id: "s-1",
							result: JSON.stringify({ title: "Parsed Title", count: 3 }),
						}),
						stderr: "",
					};
				}
				return {
					exitCode: 0,
					stdout: JSON.stringify({ title: "Second", count: 2 }),
					stderr: "",
				};
			},
		};

		const { service, successes } = createFakeService({
			isolatedAppDataDir: path.join(cwd, ".gemini", "antigravity-cli"),
			onPrompt: async () => ({ stopReason: "end_turn" }),
		});

		const schema = {
			type: "object",
			properties: {
				title: { type: "string" },
				count: { type: "number" },
			},
			required: ["title", "count"],
		};

		const [r1, r2] = await Promise.all([
			service.extractStructuredJson<{ title: string; count: number }>({
				prompt: "first",
				jsonSchema: schema,
				binaryPath: "/usr/local/bin/agy",
				runner: fakeRunner,
				cwd,
			}),
			service.extractStructuredJson<{ title: string; count: number }>({
				prompt: "second",
				jsonSchema: schema,
				binaryPath: "/usr/local/bin/agy",
				runner: fakeRunner,
				cwd,
			}),
		]);

		expect(r1.data).toEqual({ title: "Parsed Title", count: 3 });
		expect(r2.data).toEqual({ title: "Second", count: 2 });
		expect(observedArgs).toContain("--gemini-dir");
		expect(observedArgs).toContain("--app-data-dir");
		expect(observedArgs).toContain("--output-format");
		expect(observedArgs).toContain("json");
		expect(observedArgs).toContain("--json-schema");
		// Schema file created with 0600 and deleted in finally!
		expect(observedSchemaMode).toBe(0o600);
		expect(fs.existsSync(observedSchemaPath)).toBe(false);
		// #1884 per-profile serialization: never concurrent for the same profile!
		expect(maxConcurrent).toBe(1);
		expect(execOrder).toEqual(["start:first", "end:first", "start:second", "end:second"]);
		expect(successes).toHaveLength(2);
	});

	test("tools.ts wires onUpdate, approvalCacheTargets, zero-dep renderCall/renderResult ExtensionRows, xhigh effort, extra_directories, and antigravity_browser", async () => {
		const cwd = makeTempDir("omp-tools-ui-");
		const imgPath = path.join(cwd, "sample.png");
		fs.writeFileSync(imgPath, makeMinimalPng(100, 50));

		const { service } = createFakeService({
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "tool_call",
					sessionId: ctx.sessionId,
					toolCallId: "tc-1",
					title: "read_file",
				});
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.sessionId,
					text: "Line one of output.\nLine two of output.\nLine three of output.\nLine four of output.",
				});
				return {
					stopReason: "end_turn",
					usage: { inputTokens: 120, outputTokens: 30, thoughtTokens: 15, totalTokens: 165 },
				};
			},
		});

		const tools = buildAgyToolDefinitions(service);
		expect(tools.map(t => t.name)).toEqual([
			"antigravity_inspect_media",
			"antigravity_research",
			"antigravity_workflow",
			"antigravity_browser",
		]);

		const mediaTool = tools.find(t => t.name === "antigravity_inspect_media")!;
		const researchTool = tools.find(t => t.name === "antigravity_research")!;
		const workflowTool = tools.find(t => t.name === "antigravity_workflow")!;
		const browserTool = tools.find(t => t.name === "antigravity_browser")!;

		// approvalCacheTargets on inspect_media
		expect(mediaTool.approvalCacheTargets?.({ paths: [imgPath, imgPath] })).toEqual([path.resolve(imgPath)]);
		expect(mediaTool.approvalCacheTargets?.({ paths: [] })).toBeUndefined();
		expect(mediaTool.approvalCacheTargets?.(null)).toBeUndefined();

		// Schema checks: xhigh effort, timeout_seconds, extra_directories, browser description
		for (const t of tools) {
			const props = t.parameters.properties as Record<string, Record<string, unknown>>;
			expect(props.effort?.enum).toEqual(["low", "medium", "high", "xhigh"]);
			expect(props.timeout_seconds?.type).toBe("number");
		}
		expect((researchTool.parameters.properties as Record<string, unknown>).extra_directories).toBeDefined();
		expect((workflowTool.parameters.properties as Record<string, unknown>).extra_directories).toBeDefined();
		expect(browserTool.loadMode).toBe("discoverable");
		expect(browserTool.approval).toBe("exec");
		expect(browserTool.description).toContain("fail-closed in headless mode");
		expect(browserTool.description).toContain("CAPTCHAs");

		// Live onUpdate progress forwarding
		const updates: OmpRegisteredToolResult[] = [];
		const ctx = makeFakeExtCtx(cwd, "omp-ui-sess");
		const execRes = await mediaTool.execute(
			"call-1",
			{ paths: ["sample.png"], effort: "xhigh", timeout_seconds: 30 },
			undefined,
			partial => updates.push(partial),
			ctx,
		);
		expect(updates.length).toBeGreaterThanOrEqual(1);
		expect(updates[0]?.content[0]?.text).toContain("read_file");
		expect(execRes.details?.fileDetails).toBeDefined();

		// Zero-dep ExtensionRows renderCall & renderResult width clamping & theme styling
		const mockTheme: OmpToolRenderTheme = {
			fg: (color, text) => `\x1b[36m[${color}:${text}]\x1b[0m`,
			bold: text => `\x1b[1m${text}\x1b[0m`,
		};

		for (const width of [24, 60, 100]) {
			const callRows = mediaTool.renderCall?.(
				{ paths: [imgPath], prompt: "Describe the chart with full details and numbers", effort: "xhigh" },
				{ expanded: true, isPartial: false },
				undefined,
			);
			expect(callRows).toBeDefined();
			const renderedCall = callRows!.render(width);
			expect(renderedCall.length).toBeGreaterThanOrEqual(1);
			for (const line of renderedCall) {
				expect(stripSimpleAnsi(line).length).toBeLessThanOrEqual(width);
			}

			const partialRows = mediaTool.renderResult?.(
				{ content: [{ type: "text", text: "[tool_call: read_file] Running read_file…" }] },
				{ expanded: false, isPartial: true, spinnerFrame: 2 },
				undefined,
			);
			expect(partialRows!.render(width)[0]).toContain("⠹");
			expect(stripSimpleAnsi(partialRows!.render(width)[0]!).length).toBeLessThanOrEqual(width);

			const collapsedRows = mediaTool.renderResult?.(
				execRes,
				{ expanded: false, isPartial: false },
				undefined,
			);
			const renderedCollapsed = collapsedRows!.render(width);
			expect(renderedCollapsed[0]).toContain("✓ Antigravity Media");
			for (const line of renderedCollapsed) {
				expect(stripSimpleAnsi(line).length).toBeLessThanOrEqual(width);
			}
		}

		// Theme styling is applied when provided (no crash, uses theme.fg / theme.bold)
		const themedRows = browserTool.renderResult?.(
			{
				content: [{ type: "text", text: "Page loaded successfully." }],
				details: { url: "https://example.org", profileId: "default", artifactsCleaned: 1 },
			},
			{ expanded: false, isPartial: false },
			mockTheme,
		);
		const themedOut = themedRows!.render(80);
		expect(themedOut[0]).toContain("[success:");
		expect(themedOut[0]).toContain("[muted:");
	});

	test("extension registers @image/@web hooks, capability models, 4 discoverable tools, and filterAdditiveOmpTools blocks self-recursion including antigravity_browser", async () => {
		const rootDir = makeTempDir("omp-ext-cap-");
		const ext = createAntigravityExtension({
			rootDir,
			testModelTag: true,
			disableAutoNxtPolicy: true,
		});

		let providerConfig: OmpProviderRegistrationConfig | undefined;
		const registeredTools: OmpRegisteredToolDefinition[] = [];

		const fakePi: OmpExtensionApi = {
			registerProvider: (_name, config) => {
				providerConfig = config;
			},
			registerTool: tool => {
				registeredTools.push(tool);
			},
			registerCommand: () => {},
			on: () => {},
		};

		ext.register(fakePi);

		expect(providerConfig).toBeDefined();
		expect(typeof providerConfig?.generateImage).toBe("function");
		expect(typeof providerConfig?.webSearch).toBe("function");
		expect(providerConfig?.models.some(m => m.kind === "image" && m.api === "google-generative-ai")).toBe(true);
		expect(providerConfig?.models.some(m => m.kind === "search" && m.id === "google" && m.api === "web-search")).toBe(
			true,
		);
		expect(providerConfig?.rules?.["image-model"]).toBe("antigravity-image-generator-teste");
		expect(providerConfig?.rules?.["web-search-model"]).toBe("google");

		const toolNames = registeredTools.map(t => t.name).sort();
		expect(toolNames).toEqual([
			"antigravity_browser",
			"antigravity_inspect_media",
			"antigravity_research",
			"antigravity_workflow",
		]);
		for (const tool of registeredTools) {
			expect(tool.loadMode).toBe("discoverable");
		}
		expect(BRIDGE_DELEGATION_TOOLS.has("antigravity_browser")).toBe(true);

		// Anti-recursion guard: filterAdditiveOmpTools NEVER exposes bridge delegation tools back to agy!
		const filtered = filterAdditiveOmpTools(
			[
				...registeredTools.map(t => ({ name: t.name, description: t.description, parameters: t.parameters })),
				{ name: "ANTIGRAVITY_INSPECT_MEDIA", description: "case variant" },
				{ name: "ANTIGRAVITY_BROWSER", description: "case variant" },
				{ name: "custom_user_tool", description: "allowed additive tool" },
			],
			{ allowExtraNames: BRIDGE_DELEGATION_TOOLS },
		);
		expect(filtered.map(t => t.name)).toEqual(["custom_user_tool"]);

		await ext.shutdown();
	});
});
