import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AcpSessionHandlers } from "../src/core/acp-client.ts";
import {
	AntigravityCapabilitiesService,
	BRIDGE_DELEGATION_TOOLS,
	buildCapabilityModels,
	detectImageFormatAndSize,
	extractImagePathsFromTurn,
	getImageCapabilityModelId,
	parseWebSearchTurnOutput,
	resolveAndValidateMediaPaths,
	scanDirectoryForRecentImages,
	WEB_SEARCH_CATALOG_MODEL_ID,
	type CapabilitiesAccountRouterLike,
	type CapabilitiesHostPoolLike,
} from "../src/core/capabilities.ts";
import { filterAdditiveOmpTools } from "../src/core/mcp-bridge.ts";
import type {
	AccountProfile,
	AcpPermissionRequest,
	AcpPermissionResponse,
	AcpPromptContentBlock,
	AcpPromptResult,
	AcpSessionInfo,
	AcpSessionUpdate,
	ClassifiedError,
	ModelFamily,
	OmpModel,
} from "../src/core/types.ts";
import {
	createAntigravityExtension,
	type OmpExtensionApi,
	type OmpProviderRegistrationConfig,
} from "../src/omp-extension/omp-antigravity-acp.ts";
import type { OmpRegisteredToolDefinition } from "../src/omp-extension/tools.ts";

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
	// PNG signature
	buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
	// IHDR chunk length (13) + type "IHDR"
	buf.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
	// Width (BE)
	buf[16] = (width >>> 24) & 0xff;
	buf[17] = (width >>> 16) & 0xff;
	buf[18] = (width >>> 8) & 0xff;
	buf[19] = width & 0xff;
	// Height (BE)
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

interface FakeTurnCtx {
	sessionId: string;
	cwd: string;
	additionalDirectories?: string[];
	mcpServers?: unknown[];
	prompt: AcpPromptContentBlock[];
	emitUpdate: (update: AcpSessionUpdate) => void;
	requestPermission: (req: AcpPermissionRequest) => Promise<AcpPermissionResponse>;
}

function createFakeService(options: {
	onPrompt: (ctx: FakeTurnCtx) => Promise<AcpPromptResult>;
	brainRootDir?: string;
}) {
	const successes: Array<{ profileId: string; family: ModelFamily; modelId?: string }> = [];
	const errors: Array<{ profileId: string; error: ClassifiedError; family: ModelFamily; modelId?: string }> = [];
	const canceledSessions: string[] = [];
	let sessionCounter = 0;

	const accountRouter: CapabilitiesAccountRouterLike = {
		selectProfile: async () => ({
			ok: true,
			decision: {
				profile: TEST_PROFILE,
				profileHash: "hash-default",
				reason: "default",
				notifyUser: false,
			},
			profile: TEST_PROFILE,
			profileHash: "hash-default",
			reason: "default",
			notifyUser: false,
		}),
		recordSuccess: (profileId, family, modelId) => {
			successes.push({ profileId, family, modelId });
		},
		recordError: (profileId, error, family, modelId) => {
			errors.push({ profileId, error, family, modelId });
		},
	};

	const hostPool: CapabilitiesHostPoolLike = {
		acquire: async () => {
			const handlersMap = new Map<string, AcpSessionHandlers>();
			const sessionMeta = new Map<
				string,
				{ cwd: string; additionalDirectories?: string[]; mcpServers?: unknown[] }
			>();
			return {
				profileId: TEST_PROFILE.id,
				bindSession: (agySessionId, handlers) => {
					if (handlers) handlersMap.set(agySessionId, handlers);
					return () => {
						handlersMap.delete(agySessionId);
					};
				},
				release: () => {},
				client: {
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
						return await options.onPrompt({
							sessionId: params.sessionId,
							cwd: meta.cwd,
							additionalDirectories: meta.additionalDirectories,
							mcpServers: meta.mcpServers,
							prompt: params.prompt,
							emitUpdate: u => handlers?.onSessionUpdate?.(u),
							requestPermission: async req =>
								(await handlers?.onPermissionRequest?.(req)) ?? { outcome: { outcome: "cancelled" } },
						});
					},
					sessionCancel: async sessionId => {
						canceledSessions.push(sessionId);
					},
				},
			};
		},
		applySessionConfig: async () => ({ configOptions: [] }),
	};

	const service = new AntigravityCapabilitiesService({
		accountRouter,
		hostPool,
		profileStore: options.brainRootDir
			? {
					buildAgyRuntimeEnv: () => ({
						args: [],
						env: { AGY_APP_DATA_DIR: options.brainRootDir },
					}),
				}
			: undefined,
	});

	return { service, successes, errors, canceledSessions };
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
		// Search model id MUST stay "google" so OMP getSearchProvider(model.id) resolves!
		expect(tagged[1]?.id).toBe("google");
		expect(tagged[1]?.name).toContain("🧪");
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

	test("parseWebSearchTurnOutput parses structured JSON and falls back cleanly to markdown/URLs", () => {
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

		const parsed = parseWebSearchTurnOutput(jsonReply, [], 5);
		expect(parsed.answer).toBe("Bun is an all-in-one JavaScript runtime.");
		expect(parsed.sources.map(s => s.url)).toEqual(["https://bun.sh/", "https://bun.sh/docs"]);
		expect(parsed.citations).toHaveLength(1);
		expect(parsed.searchQueries).toEqual(["bun javascript runtime"]);

		const fallback = parseWebSearchTurnOutput(
			"See [Docs](https://example.org/docs) and https://example.org/blog.",
			[],
			1,
		);
		expect(fallback.sources).toHaveLength(1);
		expect(fallback.sources[0]?.url).toBe("https://example.org/docs");
		expect(fallback.sources[0]?.title).toBe("Docs");
	});

	test("resolveAndValidateMediaPaths validates audio/video/PDF/image files and tracks extraDirs outside cwd", () => {
		const cwd = makeTempDir("omp-media-cwd-");
		const externalDir = makeTempDir("omp-media-ext-");
		const audioPath = path.join(cwd, "clip.ogg");
		const videoPath = path.join(externalDir, "demo.mp4");
		const badPath = path.join(cwd, "script.sh");
		fs.writeFileSync(audioPath, "OggS-fake-audio");
		fs.writeFileSync(videoPath, "ftyp-fake-video");
		fs.writeFileSync(badPath, "#!/bin/sh\necho hi");

		const ok = resolveAndValidateMediaPaths(["clip.ogg", videoPath], cwd);
		expect(ok.resolvedPaths).toEqual([fs.realpathSync(audioPath), fs.realpathSync(videoPath)]);
		expect(ok.extraDirs).toEqual([fs.realpathSync(externalDir)]);

		expect(() => resolveAndValidateMediaPaths(["script.sh"], cwd)).toThrow(/Unsupported media extension/);
		expect(() => resolveAndValidateMediaPaths(["missing.mp3"], cwd)).toThrow(/Media file not found/);
		expect(() => resolveAndValidateMediaPaths([], cwd)).toThrow(/at least one/);
	});

	test("generateImage runs transient ACP session, enforces safe permissions, supports editing inputImages, and cleans temp dir", async () => {
		const appDataDir = makeTempDir("omp-agy-appdata-");
		const brainSessionDir = path.join(appDataDir, "brain", "agy-cap-sess-1");
		fs.mkdirSync(brainSessionDir, { recursive: true });
		const outImagePath = path.join(brainSessionDir, "generated_icon.png");

		let observedTempDir = "";
		let observedInputExistsDuringTurn = false;
		let shellDenied = false;
		let brainWriteAllowed = false;
		let observedMcpCount = -1;

		const { service, successes } = createFakeService({
			brainRootDir: appDataDir,
			onPrompt: async ctx => {
				observedTempDir = ctx.cwd;
				observedMcpCount = ctx.mcpServers?.length ?? -1;
				observedInputExistsDuringTurn = fs.existsSync(path.join(ctx.cwd, "input-1.png"));

				// Verify shell execution is denied fail-closed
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

				// Verify write inside session brain artifact dir is allowed
				const brainResp = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: {
						title: "write_file",
						kind: "write",
						locations: [{ path: outImagePath }],
					},
					options: [
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "deny", name: "Deny", kind: "reject_once" },
					],
				});
				brainWriteAllowed =
					brainResp.outcome.outcome === "selected" && brainResp.outcome.optionId === "allow";

				fs.writeFileSync(outImagePath, makeMinimalPng(128, 256));
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.sessionId,
					text: `Generated image at file://${outImagePath}`,
				});
				return {
					stopReason: "end_turn",
					usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
				};
			},
		});

		const imgModel: OmpModel = {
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

		const result = await service.generateImage(imgModel, {
			prompt: "Minimalist green leaf icon",
			aspectRatio: "1:1",
			inputImages: [
				{
					data: Buffer.from(makeMinimalPng(16, 16)).toString("base64"),
					mimeType: "image/png",
				},
			],
		});

		expect(observedMcpCount).toBe(0);
		expect(observedInputExistsDuringTurn).toBe(true);
		expect(shellDenied).toBe(true);
		expect(brainWriteAllowed).toBe(true);
		// Temp directory must be cleaned up after completion!
		expect(fs.existsSync(observedTempDir)).toBe(false);
		expect(result.images).toHaveLength(1);
		expect(result.images[0]?.mimeType).toBe("image/png");
		expect(result.images[0]?.size).toBe("128x256");
		expect(result.usage.cost.total).toBe(0);
		expect(successes).toHaveLength(1);

		// Also verify fallback directory scan works when text omits the path
		const recent = scanDirectoryForRecentImages(brainSessionDir, Date.now() - 5_000);
		expect(recent).toContain(path.resolve(outImagePath));
	});

	test("webSearch returns structured SearchResponse and rejects deceptive 429 notices with router cooldown", async () => {
		const { service } = createFakeService({
			onPrompt: async ctx => {
				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.sessionId,
					text: '```json\n{"answer":"TypeScript 5.8 released.","sources":[{"title":"TS Blog","url":"https://devblogs.microsoft.com/typescript/","snippet":"Release notes"}]}\n```',
				});
				return { stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 } };
			},
		});

		const res = await service.webSearch({ query: "TypeScript latest release", limit: 5 });
		expect(res.provider).toBe("google");
		expect(res.answer).toBe("TypeScript 5.8 released.");
		expect(res.sources).toHaveLength(1);
		expect(res.sources[0]?.url).toBe("https://devblogs.microsoft.com/typescript/");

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

	test("inspectMedia enforces read-only gate restricted to target files and runResearch/runWorkflow succeed", async () => {
		const cwd = makeTempDir("omp-media-test-");
		const audioFile = path.join(cwd, "voice.opus");
		const secretFile = path.join(cwd, "other.txt");
		fs.writeFileSync(audioFile, "OggS-opus-sample");
		fs.writeFileSync(secretFile, "secret");

		let allowedTarget = false;
		let deniedOtherFile = false;
		let deniedWrite = false;

		const { service } = createFakeService({
			onPrompt: async ctx => {
				const r1 = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: { title: "read_file", kind: "read", locations: [{ path: audioFile }] },
					options: [
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "deny", name: "Deny", kind: "reject_once" },
					],
				});
				allowedTarget = r1.outcome.outcome === "selected" && r1.outcome.optionId === "allow";

				const r2 = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: { title: "read_file", kind: "read", locations: [{ path: secretFile }] },
					options: [
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "deny", name: "Deny", kind: "reject_once" },
					],
				});
				deniedOtherFile = r2.outcome.outcome === "selected" && r2.outcome.optionId === "deny";

				const r3 = await ctx.requestPermission({
					sessionId: ctx.sessionId,
					toolCall: { title: "write_file", kind: "write", locations: [{ path: audioFile }] },
					options: [
						{ optionId: "allow", name: "Allow", kind: "allow_once" },
						{ optionId: "deny", name: "Deny", kind: "reject_once" },
					],
				});
				deniedWrite = r3.outcome.outcome === "selected" && r3.outcome.optionId === "deny";

				ctx.emitUpdate({
					kind: "agent_message_chunk",
					sessionId: ctx.sessionId,
					text: "Transcript: Hello from Antigravity media inspection.",
				});
				return { stopReason: "end_turn" };
			},
		});

		const mediaRes = await service.inspectMedia({ paths: ["voice.opus"], cwd });
		expect(allowedTarget).toBe(true);
		expect(deniedOtherFile).toBe(true);
		expect(deniedWrite).toBe(true);
		expect(mediaRes.text).toContain("Hello from Antigravity media inspection");

		const researchRes = await service.runResearch({ query: "Find ACP entry points", scope: "codebase", cwd });
		expect(researchRes.scope).toBe("codebase");
		expect(researchRes.text.length).toBeGreaterThan(0);

		const wfRes = await service.runWorkflow({ goal: "Analyze 3 modules in parallel", cwd });
		expect(wfRes.text.length).toBeGreaterThan(0);
	});

	test("extension registers @image/@web hooks, capability models, discoverable tools, and filterAdditiveOmpTools blocks self-recursion", async () => {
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
		expect(toolNames).toEqual(["antigravity_inspect_media", "antigravity_research", "antigravity_workflow"]);
		for (const tool of registeredTools) {
			expect(tool.loadMode).toBe("discoverable");
		}

		// Anti-recursion guard: filterAdditiveOmpTools NEVER exposes bridge delegation tools back to agy!
		const filtered = filterAdditiveOmpTools(
			[
				...registeredTools.map(t => ({ name: t.name, description: t.description, parameters: t.parameters })),
				{ name: "ANTIGRAVITY_INSPECT_MEDIA", description: "case variant" },
				{ name: "custom_user_tool", description: "allowed additive tool" },
			],
			{ allowExtraNames: BRIDGE_DELEGATION_TOOLS },
		);
		expect(filtered.map(t => t.name)).toEqual(["custom_user_tool"]);

		await ext.shutdown();
	});
});
