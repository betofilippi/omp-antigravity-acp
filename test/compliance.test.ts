import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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
	redactSecrets,
	sanitizeMcpSchema,
} from "../src/core/compliance.ts";
import { buildCompliantTurnPrompt } from "../src/core/context-sync.ts";
import { filterAdditiveOmpTools } from "../src/core/mcp-bridge.ts";
import { ProfileStore } from "../src/core/profiles.ts";
import type { OmpContext, OmpToolSchema } from "../src/core/types.ts";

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
});
