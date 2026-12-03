import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AcpClient } from "../src/core/acp-client.ts";
import { AntigravityCapabilitiesService, BRIDGE_DELEGATION_TOOLS } from "../src/core/capabilities.ts";
import {
	AGY_DISABLE_AUTO_UPDATE_ENV_KEY,
	AGY_DISABLE_AUTO_UPDATE_ENV_VALUE,
	BRIDGE_CLIENT_INFO,
	FORBIDDEN_AGY_FLAGS,
	NATIVE_AGY_CORE_TOOLS,
	SystemMessageStreamSanitizer,
	assertCompliantAgyArgs,
	assertHonestClientInfo,
	classifyAgyError,
	detectDeceptiveEndTurnNotice,
	isModelScopedQuotaText,
	redactSecrets,
	sanitizeMcpSchema,
} from "../src/core/compliance.ts";
import { buildCompliantTurnPrompt } from "../src/core/context-sync.ts";
import { filterAdditiveOmpTools } from "../src/core/mcp-bridge.ts";
import { ProfileStore } from "../src/core/profiles.ts";
import type {
	AccountProfile,
	AcpPermissionRequest,
	AcpPermissionResponse,
	AgyCommandRunner,
	OmpContext,
	OmpToolSchema,
} from "../src/core/types.ts";

function collectSourceFiles(dir: string): string[] {
	const results: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...collectSourceFiles(fullPath));
		} else if (entry.isFile() && /\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name)) {
			results.push(fullPath);
		}
	}
	return results;
}

describe("Google Antigravity ToS §6 Compliance Guardrails", () => {
	test("rejects every forbidden agy CLI flag immediately (bare and =value forms)", () => {
		const mustBlock = [
			"--agent",
			"--override_user_agent_name",
			"--cloud_code_endpoint",
			"--use_stubby_auth",
			"--is_google3_workspace",
			"--is_google_internal",
		];

		for (const flag of mustBlock) {
			expect(FORBIDDEN_AGY_FLAGS.has(flag)).toBe(true);
			expect(() => assertCompliantAgyArgs(["acp", flag, "custom"])).toThrow(/Compliance violation/);
			expect(() => assertCompliantAgyArgs(["acp", `${flag}=custom`])).toThrow(/Compliance violation/);
		}

		// Official documented ACP flags are allowed.
		expect(() =>
			assertCompliantAgyArgs([
				"acp",
				"--process-per-session",
				"--gemini-dir",
				"/tmp/profile/.gemini",
				"--app-data-dir",
				"/tmp/profile/.gemini/antigravity-cli",
			]),
		).not.toThrow();
	});

	test("rejects spoofed or empty ACP clientInfo and accepts honest identity", () => {
		expect(() => assertHonestClientInfo(BRIDGE_CLIENT_INFO)).not.toThrow();
		expect(BRIDGE_CLIENT_INFO.name).toBe("oh-my-pi-antigravity");

		const spoofed = ["zed", "Zed", "jetbrains", "JetBrains", "vscode", "cursor", "windsurf", "antigravity"];
		for (const name of spoofed) {
			expect(() => assertHonestClientInfo({ name, version: "1.0.0" })).toThrow(/Compliance violation/);
		}

		expect(() => assertHonestClientInfo({ name: "", version: "1.0.0" })).toThrow(/Compliance violation/);
		expect(() => assertHonestClientInfo({ name: "   ", version: "1.0.0" })).toThrow(/Compliance violation/);
		expect(() => assertHonestClientInfo({ name: "oh-my-pi-antigravity", version: "" })).toThrow(
			/Compliance violation/,
		);
	});

	test('sets AGY_CLI_DISABLE_AUTO_UPDATE strictly to "true" (never "1")', () => {
		expect(AGY_DISABLE_AUTO_UPDATE_ENV_KEY).toBe("AGY_CLI_DISABLE_AUTO_UPDATE");
		expect(AGY_DISABLE_AUTO_UPDATE_ENV_VALUE).toBe("true");
		expect(AGY_DISABLE_AUTO_UPDATE_ENV_VALUE).not.toBe("1");

		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-compliance-"));
		try {
			const store = new ProfileStore({ rootDir: tmpDir, platform: "linux", env: { HOME: tmpDir, PATH: "/usr/bin" } });
			const config = store.load();
			const defaultProfile = config.profiles[0]!;
			const defaultBuild = store.buildAgyRuntimeEnv(defaultProfile);
			expect(defaultBuild.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
			expect(defaultBuild.env.AGY_CLI_DISABLE_AUTO_UPDATE).not.toBe("1");

			store.upsertProfile({
				id: "work",
				label: "Work",
				kind: "agy-acp",
				authMethod: "oauth-business",
				billingClass: "subscription",
				storage: "isolated",
				priority: 1,
				reservePct: 15,
				maxInFlight: 4,
				enabled: true,
			});
			const isolatedProfile = store.getProfile("work")!;
			const isolatedBuild = store.buildAgyRuntimeEnv(isolatedProfile);
			expect(isolatedBuild.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
			expect(isolatedBuild.env.AGY_CLI_DISABLE_AUTO_UPDATE).not.toBe("1");
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("never bridges NATIVE_AGY_CORE_TOOLS over MCP while allowing additive OMP extension tools", () => {
		const coreCandidates: OmpToolSchema[] = [
			...Array.from(NATIVE_AGY_CORE_TOOLS).map(name => ({
				name,
				description: `Core tool ${name}`,
				parameters: { type: "object", properties: {} },
			})),
			{ name: "READ", description: "Case variant" },
			{ name: "Bash", description: "Case variant" },
			{ name: "askAntigravity", description: "Case variant" },
			{ name: "custom_deploy_preview", description: "User extension tool" },
			{ name: "plan_review_helper", description: "Additive OMP helper" },
		];

		const filtered = filterAdditiveOmpTools(coreCandidates);
		const names = filtered.map(t => t.name);

		for (const core of [
			"read",
			"read_file",
			"edit",
			"edit_file",
			"write",
			"write_file",
			"bash",
			"shell",
			"run_command",
			"grep",
			"glob",
			"find",
			"ls",
			"list_dir",
			"AskAntigravity",
			"ask_antigravity",
		]) {
			expect(names).not.toContain(core);
		}
		expect(names).not.toContain("READ");
		expect(names).not.toContain("Bash");
		expect(names).not.toContain("askAntigravity");

		expect(names).toEqual(["custom_deploy_preview", "plan_review_helper"]);
	});

	test("never forwards context.systemPrompt and never rewrites/perturbs user text in ACP prompts", () => {
		const harnessPrompt =
			"You are omp's trusted coding assistant. SECRET_HARNESS_SYSTEM_PROMPT_MARKER_9911 Always follow <system-conventions>.";
		const verbatimUserText =
			"Please explain why running inside pi, a coding agent harness matters when asked about extensions (docs/extensions.md).";

		const context: OmpContext = {
			systemPrompt: harnessPrompt,
			messages: [
				{
					role: "user",
					content: verbatimUserText,
				},
			],
		};

		const built = buildCompliantTurnPrompt({
			context,
			providerId: "antigravity-native",
			isResumedSession: false,
		});

		const serialized = JSON.stringify(built.blocks);
		expect(serialized).not.toContain("You are omp's trusted coding assistant.");
		expect(serialized).not.toContain("SECRET_HARNESS_SYSTEM_PROMPT_MARKER_9911");
		expect(serialized).not.toContain("<system-conventions>");

		// User prompt must be preserved verbatim (zero cloaking or string perturbation).
		expect(built.blocks.some(b => b.type === "text" && b.text === verbatimUserText)).toBe(true);
	});

	test("classifies 403 TOS_VIOLATION (direct and deceptive end_turn text) as terminal, non-retryable, non-rotatable", () => {
		const direct = classifyAgyError("Request failed with 403 TOS_VIOLATION: Terms of Service breach", 403);
		expect(direct.kind).toBe("tos_violation");
		expect(direct.status).toBe(403);
		expect(direct.code).toBe("TOS_VIOLATION");
		expect(direct.retryable).toBe(false);
		expect(direct.rotatable).toBe(false);

		const byMessage = classifyAgyError("Your account has been suspended due to policy violation");
		expect(byMessage.kind).toBe("tos_violation");
		expect(byMessage.status).toBe(403);
		expect(byMessage.retryable).toBe(false);
		expect(byMessage.rotatable).toBe(false);

		const deceptiveEndTurn = detectDeceptiveEndTurnNotice(
			"Notice: Antigravity access has been suspended due to TOS_VIOLATION. Visit antigravity.google/appeal.",
		);
		expect(deceptiveEndTurn).toBeDefined();
		expect(deceptiveEndTurn?.kind).toBe("tos_violation");
		expect(deceptiveEndTurn?.status).toBe(403);
		expect(deceptiveEndTurn?.code).toBe("TOS_VIOLATION");
		expect(deceptiveEndTurn?.retryable).toBe(false);
		expect(deceptiveEndTurn?.rotatable).toBe(false);
	});

	test("redacts Bearer, ya29.*, AIza*, 1//*, sk-*, and JSON secret fields", () => {
		const sample = [
			"Authorization: Bearer abcdef1234567890_secret_token",
			"oauth=ya29.a0AfH6SMBxYz1234567890abcdefghijk",
			"key=AIzaSyD1234567890abcdefghijklmnopqrstuvwx",
			"refresh=1//0gAbCdEfGhIjKlMnOpQrStUvWxYz123456",
			"openai=sk-proj_1234567890abcdefghijklmno",
			'{"access_token": "tok_secret_1", "refresh_token": "ref_secret_2", "id_token": "id_3", "client_secret": "cs_4", "api_key": "ak_5", "apiKey": "ak_6", "authorization": "Bearer xyz999"}',
		].join("\n");

		const cleaned = redactSecrets(sample);
		expect(cleaned).not.toContain("abcdef1234567890_secret_token");
		expect(cleaned).not.toContain("ya29.a0AfH6SM");
		expect(cleaned).not.toContain("AIzaSyD123456");
		expect(cleaned).not.toContain("1//0gAbCdEfGh");
		expect(cleaned).not.toContain("sk-proj_123456");
		expect(cleaned).not.toContain("tok_secret_1");
		expect(cleaned).not.toContain("ref_secret_2");
		expect(cleaned).not.toContain("id_3");
		expect(cleaned).not.toContain("cs_4");
		expect(cleaned).not.toContain("ak_5");
		expect(cleaned).not.toContain("ak_6");
		expect(cleaned).toContain("Bearer <redacted>");
		expect(cleaned).toContain("<redacted-oauth-token>");
		expect(cleaned).toContain("<redacted-google-api-key>");
		expect(cleaned).toContain("<redacted-refresh-token>");
		expect(cleaned).toContain("<redacted-api-key>");
	});

	test("sanitizes MCP enum schemas (#2038) and strips chunked <SYSTEM_MESSAGE> blocks", () => {
		const dirtySchema = {
			type: "object",
			properties: {
				mode: { type: "string", enum: ["fast", "", null, "accurate"] },
				emptyOnly: { type: "string", enum: ["", null] },
			},
		};
		const clean = sanitizeMcpSchema(dirtySchema);
		const props = clean.properties as Record<string, Record<string, unknown>>;
		expect(props.mode?.enum).toEqual(["fast", "accurate"]);
		expect(props.emptyOnly?.enum).toBeUndefined();

		const sanitizer = new SystemMessageStreamSanitizer();
		const out =
			sanitizer.push("Hello <SYS") +
			sanitizer.push("TEM_MESSAGE>internal") +
			sanitizer.push(" noise</SYSTEM_MES") +
			sanitizer.push("SAGE> world!") +
			sanitizer.flush();
		expect(out).toBe("Hello  world!");
	});

	test("contains zero references to forbidden scraping/cloaking/legacy-TUI symbols anywhere in src/", () => {
		const srcRoot = path.resolve(import.meta.dir, "..", "src");
		const files = collectSourceFiles(srcRoot);
		expect(files.length).toBeGreaterThan(0);

		const forbiddenNeedles = [
			"antigravity-oauth-token",
			"jetski-standalone-oauth-token",
			"carrierScrubInfo",
			"prompt-cloak",
			"TOOL_PRIORITY_NOTE",
			"oauth2.googleapis.com/token",
			"@earendil-works/pi-tui",
			"@oh-my-pi/pi-tui",
		];

		const violations: string[] = [];
		for (const file of files) {
			const content = fs.readFileSync(file, "utf8");
			for (const needle of forbiddenNeedles) {
				if (content.includes(needle)) {
					violations.push(`${path.relative(srcRoot, file)} contains "${needle}"`);
				}
			}
		}

		expect(violations).toEqual([]);
	});

	test("declares zero external runtime dependencies in package.json", () => {
		const pkgPath = path.resolve(import.meta.dir, "..", "package.json");
		const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
			dependencies?: Record<string, string>;
			optionalDependencies?: Record<string, string>;
			peerDependencies?: Record<string, string>;
		};
		expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
		expect(Object.keys(pkg.optionalDependencies ?? {})).toEqual([]);
		expect(Object.keys(pkg.peerDependencies ?? {})).toEqual([]);
	});

	test("includes antigravity_browser in BRIDGE_DELEGATION_TOOLS and blocks self-recursion unconditionally", () => {
		expect(BRIDGE_DELEGATION_TOOLS.has("antigravity_browser")).toBe(true);
		expect(BRIDGE_DELEGATION_TOOLS.has("antigravity_inspect_media")).toBe(true);
		expect(BRIDGE_DELEGATION_TOOLS.has("antigravity_research")).toBe(true);
		expect(BRIDGE_DELEGATION_TOOLS.has("antigravity_workflow")).toBe(true);

		const filtered = filterAdditiveOmpTools(
			[
				{ name: "antigravity_browser", description: "Delegated browser" },
				{ name: "ANTIGRAVITY_BROWSER", description: "Case variant" },
				{ name: "antigravity_inspect_media", description: "Delegated media" },
				{ name: "custom_safe_tool", description: "Allowed additive tool" },
			],
			{ allowExtraNames: new Set(["antigravity_browser", "ANTIGRAVITY_BROWSER"]) },
		);
		expect(filtered.map(t => t.name)).toEqual(["custom_safe_tool"]);
	});

	test("blocks outbound _meta.antigravity.systemPrompt structurally on ACP requests", async () => {
		const client = new AcpClient({ binaryPath: "agy", cwd: "/tmp", env: {} });
		await expect(
			client.sessionNew({
				cwd: "/tmp",
				_meta: {
					antigravity: {
						systemPrompt: { append: "Injected harness prompt" },
					},
				} as unknown as Record<string, unknown>,
			}),
		).rejects.toThrow(/Compliance violation|systemPrompt/i);

		await expect(
			client.sessionPrompt({
				sessionId: "sess-1",
				prompt: [{ type: "text", text: "hi" }],
				_meta: {
					antigravity: {
						system_prompt: "Injected snake_case prompt",
					},
				} as unknown as Record<string, unknown>,
			}),
		).rejects.toThrow(/Compliance violation|system_prompt|systemPrompt/i);
	});

	test("enforces --dry-run default on conversations compact and clean unless explicitly confirmed", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-conv-compliance-"));
		try {
			const store = new ProfileStore({ rootDir: tmpDir, platform: "linux", env: { HOME: tmpDir } });
			const seenArgs: string[][] = [];
			const runner: AgyCommandRunner = {
				async exec(_bin, args) {
					seenArgs.push([...args]);
					return { exitCode: 0, stdout: "ok", stderr: "" };
				},
			};

			const compactRes = await store.runConversationsCommand("default", "compact", {
				binaryPath: "agy",
				runner,
			});
			expect(compactRes.dryRun).toBe(true);
			expect(seenArgs[0]).toContain("--dry-run");
			expect(seenArgs[0]).not.toContain("--yes");

			const cleanRes = await store.runConversationsCommand("default", "clean", {
				binaryPath: "agy",
				runner,
				olderThan: "30d",
			});
			expect(cleanRes.dryRun).toBe(true);
			expect(seenArgs[1]).toContain("--dry-run");
			expect(seenArgs[1]).not.toContain("--yes");
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("inspectMedia rejects empty-path read-only permission requests (reqPaths.length === 0)", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-media-compliance-"));
		try {
			const sampleAudio = path.join(tmpDir, "clip.mp3");
			fs.writeFileSync(sampleAudio, Buffer.from("ID3dummy"));

			let capturedDecision: AcpPermissionResponse | undefined;
			const fakeProfile: AccountProfile = {
				id: "default",
				label: "Default",
				kind: "agy-acp",
				authMethod: "oauth-personal",
				billingClass: "subscription",
				storage: "default",
				priority: 0,
				enabled: true,
			};

			const capabilities = new AntigravityCapabilitiesService({
				accountRouter: {
					async selectProfile() {
						return {
							ok: true,
							profile: fakeProfile,
							profileHash: "hash-default",
							reason: "default",
							notifyUser: false,
						};
					},
					recordSuccess() {},
					recordError() {},
				},
				hostPool: {
					async acquire(params) {
						let permHandler: ((req: AcpPermissionRequest) => Promise<AcpPermissionResponse>) | undefined =
							params.handlers?.onPermissionRequest ?? params.onPermissionRequest;
						return {
							profileId: fakeProfile.id,
							bindSession(_id, handlers) {
								if (handlers?.onPermissionRequest) permHandler = handlers.onPermissionRequest;
								return () => {};
							},
							release() {},
							client: {
								async sessionNew() {
									return { sessionId: "agy-media-1", configOptions: [] };
								},
								async sessionPrompt() {
									capturedDecision = await permHandler?.({
										sessionId: "agy-media-1",
										toolCall: {
											toolCallId: "tc-empty",
											title: "Read arbitrary path",
											kind: "read",
											rawInput: {},
											locations: [],
										},
										options: [
											{ optionId: "allow", name: "Allow", kind: "allow_once" },
											{ optionId: "reject", name: "Reject", kind: "reject_once" },
										],
									});
									return { stopReason: "end_turn" };
								},
								async sessionCancel() {},
								async sessionClose() {},
							},
						};
					},
					async applySessionConfig() {
						return { configOptions: [] };
					},
				},
			});

			await capabilities.inspectMedia({ paths: [sampleAudio], cwd: tmpDir });
			expect(capturedDecision).toBeDefined();
			expect(capturedDecision?.outcome).not.toEqual({ outcome: "selected", optionId: "allow" });
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("treats 403 TOS_VIOLATION as strictly terminal (no retry, no rotation) in AntigravityCapabilitiesService", async () => {
		const fakeProfile: AccountProfile = {
			id: "default",
			label: "Default",
			kind: "agy-acp",
			authMethod: "oauth-personal",
			billingClass: "subscription",
			storage: "default",
			priority: 0,
			enabled: true,
		};

		let selectCount = 0;
		let promptCount = 0;
		const recordedErrors: Array<{ kind: string; status: number; rotatable: boolean }> = [];
		const notices: Array<{ level: string; message: string }> = [];

		const capabilities = new AntigravityCapabilitiesService({
			accountRouter: {
				async selectProfile() {
					selectCount += 1;
					return {
						ok: true,
						profile: fakeProfile,
						profileHash: "hash-default",
						reason: "default",
						notifyUser: false,
					};
				},
				recordSuccess() {},
				recordError(_profileId, err) {
					recordedErrors.push({ kind: err.kind, status: err.status, rotatable: err.rotatable });
				},
			},
			hostPool: {
				async acquire(params) {
					let updateHandler = params.handlers?.onSessionUpdate ?? params.onSessionUpdate;
					return {
						profileId: fakeProfile.id,
						bindSession(_id, handlers) {
							if (handlers?.onSessionUpdate) updateHandler = handlers.onSessionUpdate;
							return () => {};
						},
						release() {},
						client: {
							async sessionNew() {
								return { sessionId: "agy-tos-1", configOptions: [] };
							},
							async sessionPrompt() {
								promptCount += 1;
								updateHandler?.({
									kind: "agent_message_chunk",
									sessionId: "agy-tos-1",
									text: "Notice: Antigravity access has been suspended due to TOS_VIOLATION.",
								});
								return { stopReason: "end_turn" };
							},
							async sessionCancel() {},
							async sessionClose() {},
						},
					};
				},
				async applySessionConfig() {
					return { configOptions: [] };
				},
			},
			onNotice: (level, message) => {
				notices.push({ level, message });
			},
		});

		await expect(capabilities.runResearch({ query: "test tos terminal", cwd: "/tmp" })).rejects.toThrow(
			/TOS_VIOLATION|suspended/i,
		);
		expect(selectCount).toBe(1);
		expect(promptCount).toBe(1);
		expect(recordedErrors).toEqual([{ kind: "tos_violation", status: 403, rotatable: false }]);
		expect(notices.some(n => n.level === "error")).toBe(true);
	});

	test("classifies per-model daily/rate quota caps as modelScoped while keeping account/family caps family-scoped", () => {
		const now = 1_765_000_000_000;

		const dailyCap = classifyAgyError(
			"You've reached today's per-user quota limit for gemini-4-hydrogen; it resets in 5h 18m.",
			429,
			now,
		);
		expect(dailyCap.kind).toBe("quota_exhausted");
		expect(dailyCap.status).toBe(429);
		expect(dailyCap.rotatable).toBe(true);
		expect(dailyCap.modelScoped).toBe(true);
		expect(dailyCap.resetsAtMs).toBe(now + (5 * 60 + 18) * 60_000);

		const modelLimit = classifyAgyError(
			"You have reached the rate limit for this model. Your limit will reset in 30 minutes.",
			undefined,
			now,
		);
		expect(modelLimit.status).toBe(429);
		expect(modelLimit.modelScoped).toBe(true);

		const deceptiveDailyCap = detectDeceptiveEndTurnNotice(
			"You've reached today's per-user quota limit for gemini-4-neon; it resets in 2 hours.",
			now,
		);
		expect(deceptiveDailyCap?.kind).toBe("quota_exhausted");
		expect(deceptiveDailyCap?.modelScoped).toBe(true);
		expect(deceptiveDailyCap?.resetsAtMs).toBe(now + 2 * 3_600_000);

		// Negative cases: account/family-wide limits, ambiguous free-model limits, and zero-allowance refusals MUST NOT be modelScoped.
		const familyQuota = classifyAgyError("⚠ Individual quota reached. Resets in 2 hours, 38 minutes.", 429, now);
		expect(familyQuota.kind).toBe("quota_exhausted");
		expect(familyQuota.modelScoped).toBeUndefined();

		const overallLimit = classifyAgyError("Reached overall message rate limit. Resets in 13 minutes.", 429, now);
		expect(overallLimit.modelScoped).toBeUndefined();

		expect(isModelScopedQuotaText("Reached free model rate limit. Resets in 3 minutes.")).toBe(false);
		expect(
			isModelScopedQuotaText(
				"Model gemini-4-hydrogen is not supported for per-user quota requests: your account has no daily allowance for it.",
			),
		).toBe(false);
		expect(isModelScopedQuotaText("RESOURCE_EXHAUSTED: Quota exceeded")).toBe(false);
	});
});
