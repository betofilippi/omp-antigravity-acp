import { describe, expect, test } from "bun:test";
import {
	AGY_DISABLE_AUTO_UPDATE_ENV_KEY,
	AGY_DISABLE_AUTO_UPDATE_ENV_VALUE,
} from "../src/core/compliance.ts";
import {
	AgyModelCatalog,
	STATIC_FALLBACK_MODELS,
	getMeteredRateCard,
	parseAgyModelsJson,
	parseAgyModelsOutput,
} from "../src/core/models.ts";
import type { AcpConfigOption, AcpSessionInfo, AgyCommandRunner } from "../src/core/types.ts";

const LIVE_AGY_MODELS_TSV = [
	"gemini-4-neon-high\tGemini 4 Neon (High)",
	"gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
	"gemini-4-neon-medium\tGemini 4 Neon (Medium)",
	"gemini-4-neon-low\tGemini 4 Neon (Low)",
	"gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
	"gemini-4-carbon-high\tGemini 4 Carbon (High)",
	"gemini-4-carbon-low\tGemini 4 Carbon (Low)",
	"gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
	"gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)",
	"gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)",
	"gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
	"gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
	"gemini-pro-orchestrator\tOrchestrator (Carbon)",
	"gemini-pro-orchestrator-argon\tOrchestrator (Argon)",
	"claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
	"claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
	"claude-opus-5-5-high\tClaude Opus 5.5 (High)",
	"claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
	"claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
	"claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
].join("\n");

describe("STATIC_FALLBACK_MODELS", () => {
	test("matches live agy 1.5.22 catalog with exact effort ladders, windows, and zero subscription cost", () => {
		const byId = new Map(STATIC_FALLBACK_MODELS.map(m => [m.id, m]));
		expect(byId.size).toBe(8);

		const neon = byId.get("gemini-4-neon");
		expect(neon?.thinking).toEqual({
			mode: "effort",
			efforts: ["low", "medium", "high", "xhigh"],
			defaultLevel: "high",
			requiresEffort: true,
		});
		expect(neon?.contextWindow).toBe(1_048_576);
		expect(neon?.maxTokens).toBe(65_536);

		const carbon = byId.get("gemini-4-carbon");
		expect(carbon?.thinking).toEqual({
			mode: "effort",
			efforts: ["low", "medium", "high"],
			defaultLevel: "medium",
			requiresEffort: true,
		});

		const hydrogen = byId.get("gemini-4-hydrogen");
		expect(hydrogen?.thinking).toEqual({
			mode: "effort",
			efforts: ["low", "medium", "high", "xhigh"],
			defaultLevel: "medium",
			requiresEffort: true,
		});

		for (const orchId of [
			"gemini-pro-orchestrator-neon",
			"gemini-pro-orchestrator",
			"gemini-pro-orchestrator-argon",
		]) {
			const orch = byId.get(orchId);
			expect(orch?.reasoning).toBe(false);
			expect(orch?.thinking).toBeUndefined();
			expect(orch?.contextWindow).toBe(1_048_576);
			expect(orch?.maxTokens).toBe(65_536);
		}

		const opus = byId.get("claude-opus-5-5");
		expect(opus?.thinking).toEqual({
			mode: "effort",
			efforts: ["low", "medium", "high"],
			defaultLevel: "high",
			requiresEffort: true,
		});
		expect(opus?.contextWindow).toBe(1_000_000);
		expect(opus?.maxTokens).toBe(64_000);

		const sonnet = byId.get("claude-sonnet-5-5");
		expect(sonnet?.thinking).toEqual({
			mode: "effort",
			efforts: ["low", "medium", "high"],
			defaultLevel: "medium",
			requiresEffort: true,
		});

		for (const model of STATIC_FALLBACK_MODELS) {
			expect(model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
			expect(model.input).toEqual(["text", "image"]);
		}
	});
});

describe("parseAgyModelsOutput", () => {
	test("parses TSV output into grouped base models with ordered effort ladders and exact slugMap", () => {
		const { models, slugMap } = parseAgyModelsOutput(LIVE_AGY_MODELS_TSV);
		expect(models.map(m => m.id)).toEqual([
			"gemini-4-neon",
			"gemini-4-carbon",
			"gemini-4-hydrogen",
			"gemini-pro-orchestrator-neon",
			"gemini-pro-orchestrator",
			"gemini-pro-orchestrator-argon",
			"claude-opus-5-5",
			"claude-sonnet-5-5",
		]);

		const neon = models.find(m => m.id === "gemini-4-neon");
		expect(neon?.thinking?.efforts).toEqual(["low", "medium", "high", "xhigh"]);
		expect(neon?.thinking?.defaultLevel).toBe("high");
		expect(slugMap.get("gemini-4-neon")?.get("xhigh")).toBe("gemini-4-neon-xhigh");
		expect(slugMap.get("gemini-4-neon")?.get("default")).toBe("gemini-4-neon-high");

		const hydrogen = models.find(m => m.id === "gemini-4-hydrogen");
		expect(hydrogen?.thinking?.defaultLevel).toBe("medium");
		expect(slugMap.get("gemini-4-hydrogen")?.get("default")).toBe("gemini-4-hydrogen-medium");

		const orch = models.find(m => m.id === "gemini-pro-orchestrator-neon");
		expect(orch?.reasoning).toBe(false);
		expect(orch?.thinking).toBeUndefined();
		expect(slugMap.get("gemini-pro-orchestrator-neon")?.get("default")).toBe("gemini-pro-orchestrator-neon");
	});

	test("handles ANSI spinner noise, space-padded columns, and auto-discovers future models", () => {
		const noisyOutput = [
			"\r⠋ Fetching available models...\r\x1b[32mgemini-5-nova-max              Gemini 5 Nova (Max)\x1b[0m",
			"gemini-5-nova-low              Gemini 5 Nova (Low)",
			"gemini-5-nova-high             Gemini 5 Nova (High)",
			"claude-opus-6                  Claude Opus 6",
			"claude-opus-6-high             Claude Opus 6 (High)",
			"claude-opus-6-xhigh            Claude Opus 6 (XHigh)",
		].join("\n");

		const { models, slugMap } = parseAgyModelsOutput(noisyOutput);
		expect(models.map(m => m.id)).toEqual(["gemini-5-nova", "claude-opus-6"]);

		const nova = models[0];
		expect(nova?.name).toBe("Gemini 5 Nova");
		expect(nova?.thinking?.efforts).toEqual(["low", "high", "max"]);
		expect(nova?.thinking?.requiresEffort).toBe(true);
		expect(nova?.contextWindow).toBe(1_048_576);
		expect(slugMap.get("gemini-5-nova")?.get("max")).toBe("gemini-5-nova-max");

		const opus6 = models[1];
		expect(opus6?.thinking?.efforts).toEqual(["high", "xhigh"]);
		expect(opus6?.thinking?.requiresEffort).toBe(false);
		expect(opus6?.contextWindow).toBe(1_000_000);
		expect(opus6?.maxTokens).toBe(64_000);
		expect(slugMap.get("claude-opus-6")?.get("default")).toBe("claude-opus-6");
	});

	test("parseAgyModelsJson parses agy --output-format json models payload including Orchestrators and customModels", () => {
		const jsonPayload = JSON.stringify({
			status: "SUCCESS",
			command: {
				name: "models",
				data: {
					models: [
						{ id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
						{ id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
						{ id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
						{ id: "gemini-api://gemini-2.5-pro", label: "Custom Gemini 2.5 Pro" },
					],
				},
			},
		});

		const parsed = parseAgyModelsJson(`[noise] booting ls\n${jsonPayload}\n`);
		expect(parsed).not.toBeNull();
		expect(parsed?.models.map(m => m.id)).toEqual([
			"gemini-4-neon",
			"gemini-pro-orchestrator-neon",
			"gemini-api://gemini-2.5-pro",
		]);
		expect(parsed?.models[0]?.thinking?.efforts).toEqual(["low", "xhigh"]);
		expect(parsed?.models[1]?.reasoning).toBe(false);
		expect(parsed?.models[2]?.id).toBe("gemini-api://gemini-2.5-pro");
		expect(parsed?.models[2]?.reasoning).toBe(false);

		// Invalid / plain text returns null from parseAgyModelsJson, while parseAgyModelsOutput falls back cleanly.
		expect(parseAgyModelsJson(LIVE_AGY_MODELS_TSV)).toBeNull();
		expect(parseAgyModelsOutput(jsonPayload).models).toHaveLength(3);
	});
});

describe("AgyModelCatalog", () => {
	test("discovers via agy --output-format json models (flag BEFORE models), enforces TTL/minSpacing, and falls back on errors", async () => {
		let calls = 0;
		let capturedEnv: Record<string, string | undefined> = {};
		const capturedArgs: string[][] = [];
		let nowMs = 10_000;

		const runner: AgyCommandRunner = {
			async exec(_binary, args, options) {
				calls += 1;
				capturedEnv = options.env;
				capturedArgs.push([...args]);
				if (calls === 1) {
					return {
						exitCode: 0,
						stdout: JSON.stringify({
							command: {
								name: "models",
								data: {
									models: [
										{ id: "gemini-5-future-low", label: "Gemini 5 Future (Low)" },
										{ id: "gemini-5-future-xhigh", label: "Gemini 5 Future (XHigh)" },
									],
								},
							},
						}),
						stderr: "",
					};
				}
				return { exitCode: 1, stdout: "", stderr: "network error" };
			},
		};

		const catalog = new AgyModelCatalog({
			runner,
			clock: { now: () => nowMs },
			cacheTtlMs: 60_000,
			minSpacingMs: 30_000,
		});

		// Pre-seeded with static fallback before discover().
		expect(catalog.getModels().length).toBe(8);

		const discovered = await catalog.discover();
		expect(calls).toBe(1);
		expect(capturedArgs[0]).toEqual(["--output-format", "json", "models"]);
		expect(capturedEnv[AGY_DISABLE_AUTO_UPDATE_ENV_KEY]).toBe(AGY_DISABLE_AUTO_UPDATE_ENV_VALUE);
		expect(discovered.map(m => m.id)).toEqual(["gemini-5-future"]);

		// Cached within TTL.
		nowMs += 10_000;
		await catalog.discover();
		expect(calls).toBe(1);

		// Forced refresh within minSpacingMs (10s < 30s) is throttled (#1884 protection).
		await catalog.discover({ force: true });
		expect(calls).toBe(1);

		// Failing forced refresh after minSpacingMs retains last good catalog without throwing.
		nowMs += 25_000;
		const afterFail = await catalog.discover({ force: true });
		expect(calls).toBe(2);
		expect(afterFail.map(m => m.id)).toEqual(["gemini-5-future"]);
	});

	test("discover() falls back cleanly to plain-text `agy models` when older CLI rejects --output-format before models", async () => {
		const seenArgs: string[][] = [];
		const runner: AgyCommandRunner = {
			async exec(_binary, args) {
				seenArgs.push([...args]);
				if (args[0] === "--output-format") {
					return {
						exitCode: 2,
						stdout: "",
						stderr: "flag provided but not defined: -output-format",
					};
				}
				return {
					exitCode: 0,
					stdout: "gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\n",
					stderr: "",
				};
			},
		};

		const catalog = new AgyModelCatalog({ runner });
		const discovered = await catalog.discover();
		expect(seenArgs).toEqual([
			["--output-format", "json", "models"],
			["models"],
		]);
		expect(discovered.map(m => m.id)).toEqual(["gemini-4-neon", "gemini-pro-orchestrator"]);
	});

	test("discover() preserves scrubbed options.env without spreading host process.env underneath", async () => {
		const prevGeminiKey = process.env.GEMINI_API_KEY;
		const prevGoogleKey = process.env.GOOGLE_API_KEY;
		process.env.GEMINI_API_KEY = "host-secret-gemini-key";
		process.env.GOOGLE_API_KEY = "host-secret-google-key";

		try {
			let capturedEnv: Record<string, string | undefined> = {};
			const runner: AgyCommandRunner = {
				async exec(_binary, _args, options) {
					capturedEnv = options.env;
					return {
						exitCode: 0,
						stdout: "gemini-4-neon-high\tGemini 4 Neon (High)\n",
						stderr: "",
					};
				},
			};

			const catalog = new AgyModelCatalog({ runner, minSpacingMs: 0 });
			await catalog.discover({
				env: {
					PATH: "/usr/bin",
					HOME: "/tmp/isolated-profile",
				},
			});

			expect(capturedEnv.GEMINI_API_KEY).toBeUndefined();
			expect(capturedEnv.GOOGLE_API_KEY).toBeUndefined();
			expect(capturedEnv.HOME).toBe("/tmp/isolated-profile");
			expect(capturedEnv[AGY_DISABLE_AUTO_UPDATE_ENV_KEY]).toBe(AGY_DISABLE_AUTO_UPDATE_ENV_VALUE);
		} finally {
			if (prevGeminiKey === undefined) {
				delete process.env.GEMINI_API_KEY;
			} else {
				process.env.GEMINI_API_KEY = prevGeminiKey;
			}
			if (prevGoogleKey === undefined) {
				delete process.env.GOOGLE_API_KEY;
			} else {
				process.env.GOOGLE_API_KEY = prevGoogleKey;
			}
		}
	});

	test("discover() coalesces concurrent calls onto a single in-flight agy models subprocess", async () => {
		let execCount = 0;
		const gate = Promise.withResolvers<void>();

		const runner: AgyCommandRunner = {
			async exec() {
				execCount += 1;
				await gate.promise;
				return {
					exitCode: 0,
					stdout: "gemini-5-coalesced-high\tGemini 5 Coalesced (High)\n",
					stderr: "",
				};
			},
		};

		const catalog = new AgyModelCatalog({ runner, minSpacingMs: 0 });

		const p1 = catalog.discover();
		const p2 = catalog.discover();
		const p3 = catalog.discover();
		const p4 = catalog.discover({ force: true });

		await Promise.resolve();
		expect(execCount).toBe(1);

		gate.resolve();
		const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);
		expect(execCount).toBe(1);
		expect(r1.map(m => m.id)).toEqual(["gemini-5-coalesced"]);
		expect(r2.map(m => m.id)).toEqual(["gemini-5-coalesced"]);
		expect(r3.map(m => m.id)).toEqual(["gemini-5-coalesced"]);
		expect(r4.map(m => m.id)).toEqual(["gemini-5-coalesced"]);
		// Callers receive independent cloned arrays.
		expect(r1).not.toBe(r2);

		// Once settled, a subsequent forced refresh invokes a new subprocess cleanly.
		await catalog.discover({ force: true });
		expect(execCount).toBe(2);
	});

	test("resolves efforts, clamps requiresEffort when reasoning disabled, and handles prefixes/slugs", () => {
		const catalog = new AgyModelCatalog();

		// Default effort on gemini-4-neon is high.
		const neonDefault = catalog.resolveForTurn("gemini-4-neon");
		expect(neonDefault.modelSlug).toBe("gemini-4-neon-high");
		expect(neonDefault.effort).toBe("high");
		expect(neonDefault.family).toBe("gemini");

		// Clamps unsupported xhigh/max on 3-level claude-opus-5-5 to high.
		const opusClamped = catalog.resolveForTurn("antigravity-native/claude-opus-5-5:xhigh");
		expect(opusClamped.baseId).toBe("claude-opus-5-5");
		expect(opusClamped.effort).toBe("high");
		expect(opusClamped.modelSlug).toBe("claude-opus-5-5-high");
		expect(opusClamped.family).toBe("3p");

		// Clamps minimal to low on models starting at low.
		const carbonMinimal = catalog.resolveForTurn("gemini-4-carbon", "minimal");
		expect(carbonMinimal.effort).toBe("low");
		expect(carbonMinimal.modelSlug).toBe("gemini-4-carbon-low");

		// Honors requiresEffort: true when disableReasoning / forceReasoningOff is set (clamps to lowest effort).
		const neonDisabled = catalog.resolveForTurn("gemini-4-neon", "xhigh", { disableReasoning: true });
		expect(neonDisabled.effort).toBe("low");
		expect(neonDisabled.modelSlug).toBe("gemini-4-neon-low");

		const opusForceOff = catalog.resolveForTurn("claude-opus-5-5", "high", { forceReasoningOff: true });
		expect(opusForceOff.effort).toBe("low");
		expect(opusForceOff.modelSlug).toBe("claude-opus-5-5-low");

		// Non-reasoning orchestrator emits no effort.
		const orch = catalog.resolveForTurn("gemini-pro-orchestrator-neon", "high");
		expect(orch.effort).toBeUndefined();
		expect(orch.modelSlug).toBe("gemini-pro-orchestrator-neon");

		// Raw effort slug maps back cleanly.
		const rawSlug = catalog.resolveForTurn("gemini-4-hydrogen-xhigh");
		expect(rawSlug.baseId).toBe("gemini-4-hydrogen");
		expect(rawSlug.effort).toBe("xhigh");
		expect(rawSlug.modelSlug).toBe("gemini-4-hydrogen-xhigh");
	});

	test("maps ACP session.configOptions and session.modes to exact model, thought_level, and mode updates", () => {
		const catalog = new AgyModelCatalog();
		const neonXHigh = catalog.resolveForTurn("gemini-4-neon", "xhigh");

		const agySession: AcpSessionInfo = {
			sessionId: "sess-1",
			configOptions: [
				{
					id: "model",
					category: "model",
					currentValue: "gemini-4-carbon-medium",
					options: [
						{ value: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
						{ value: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
						{ value: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
						{ value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
					],
				},
				{
					id: "thought_level",
					category: "thought_level",
					currentValue: "Medium",
					options: [
						{ value: "Low" },
						{ value: "Medium" },
						{ value: "High" },
						{ value: "Extra" },
					],
				},
			],
			modes: {
				currentModeId: "default",
				availableModes: [{ id: "default" }, { id: "auto_edit" }, { id: "yolo" }],
			},
		};

		const resolved = catalog.resolveAcpConfigValues(agySession, neonXHigh, "auto_edit");
		expect(resolved.model).toBe("gemini-4-neon-xhigh");
		expect(resolved.thoughtLevel).toBe("Extra");
		expect(resolved.mode).toBe("auto_edit");
		expect(resolved.configUpdates).toEqual([
			{ configId: "model", value: "gemini-4-neon-xhigh" },
			{ configId: "thought_level", value: "Extra" },
		]);
		expect(resolved.modeUpdate).toBe("auto_edit");

		// Base-ID session schema + mode as configOption + non-reasoning model omits thought_level.
		const baseIdSession: AcpSessionInfo = {
			sessionId: "sess-2",
			configOptions: [
				{
					id: "model",
					options: [
						{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
						{ value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
					],
				},
				{
					id: "thought_level",
					options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
				},
				{
					id: "mode",
					options: [{ value: "default" }, { value: "yolo" }],
				},
			],
		};

		const baseResolved = catalog.resolveAcpConfigValues(baseIdSession, neonXHigh, "yolo");
		expect(baseResolved.configUpdates).toEqual([
			{ configId: "model", value: "gemini-4-neon" },
			{ configId: "thought_level", value: "xhigh" },
			{ configId: "mode", value: "yolo" },
		]);

		const orchSpec = catalog.resolveForTurn("gemini-pro-orchestrator-neon");
		const orchResolved = catalog.resolveAcpConfigValues(agySession, orchSpec, "plan");
		expect(orchResolved.configUpdates).toEqual([
			{ configId: "model", value: "gemini-pro-orchestrator-neon" },
		]);
		expect(orchResolved.thoughtLevel).toBeUndefined();
		// "plan" is not in agySession.modes.availableModes so modeUpdate is omitted cleanly.
		expect(orchResolved.modeUpdate).toBeUndefined();
	});

	test("syncFromAcpConfigOptions updates catalog without spawning agy models and handles Orchestrators & customModels", async () => {
		let execCalls = 0;
		let nowMs = 50_000;
		const runner: AgyCommandRunner = {
			async exec() {
				execCalls += 1;
				return { exitCode: 0, stdout: "", stderr: "" };
			},
		};

		const catalog = new AgyModelCatalog({
			runner,
			clock: { now: () => nowMs },
			cacheTtlMs: 60_000,
		});

		const liveConfigOptions: AcpConfigOption[] = [
			{
				id: "model",
				category: "model",
				currentValue: "gemini-4-neon",
				options: [
					{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
					{ value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
					{ value: "gemini-api://gemini-2.5-pro", name: "Custom Gemini 2.5 Pro" },
				],
			},
			{
				id: "thought_level",
				category: "thought_level",
				currentValue: "high",
				options: [
					{ value: "low" },
					{ value: "medium" },
					{ value: "high" },
					{ value: "xhigh" },
				],
			},
		];

		expect(catalog.syncFromAcpConfigOptions(liveConfigOptions)).toBe(true);
		expect(catalog.getModels().map(m => m.id)).toEqual([
			"gemini-4-neon",
			"gemini-pro-orchestrator-neon",
			"gemini-api://gemini-2.5-pro",
		]);

		// Subsequent non-forced discover() within TTL reuses warm ACP catalog with ZERO subprocess spawns!
		nowMs += 10_000;
		await catalog.discover();
		expect(execCalls).toBe(0);

		// Switching active model to Orchestrator (no thought_level option) keeps gemini-4-neon's thinking intact.
		const orchestratorConfigOptions: AcpConfigOption[] = [
			{
				id: "model",
				category: "model",
				currentValue: "gemini-pro-orchestrator-neon",
				options: [
					{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
					{ value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
					{ value: "gemini-api://gemini-2.5-pro", name: "Custom Gemini 2.5 Pro" },
				],
			},
		];
		expect(catalog.syncFromAcpConfigOptions(orchestratorConfigOptions)).toBe(true);
		expect(catalog.getModel("gemini-pro-orchestrator-neon")?.reasoning).toBe(false);
		expect(catalog.getModel("gemini-4-neon")?.thinking?.efforts).toEqual(["low", "medium", "high", "xhigh"]);

		// Custom model `gemini-api://...` resolves cleanly with provider prefix stripped & URI preserved.
		const customSpec = catalog.resolveForTurn("antigravity-native/gemini-api://gemini-2.5-pro", "high");
		expect(customSpec.baseId).toBe("gemini-api://gemini-2.5-pro");
		expect(customSpec.modelSlug).toBe("gemini-api://gemini-2.5-pro");
		expect(customSpec.effort).toBeUndefined();

		// When ACP configOptions has no thought_level option, resolveAcpConfigValues omits thought_level cleanly.
		const customSession: AcpSessionInfo = {
			sessionId: "sess-custom",
			configOptions: orchestratorConfigOptions,
		};
		const customResolved = catalog.resolveAcpConfigValues(customSession, customSpec);
		expect(customResolved.configUpdates).toEqual([
			{ configId: "model", value: "gemini-api://gemini-2.5-pro" },
		]);
		expect(customResolved.thoughtLevel).toBeUndefined();

		// Even if a reasoning spec is paired with a session whose configOptions lacks thought_level, omit thought_level!
		const neonSpec = catalog.resolveForTurn("gemini-4-neon", "xhigh");
		const neonOnNoThoughtSession = catalog.resolveAcpConfigValues(customSession, neonSpec);
		expect(neonOnNoThoughtSession.configUpdates).toEqual([
			{ configId: "model", value: "gemini-4-neon" },
		]);
		expect(neonOnNoThoughtSession.thoughtLevel).toBeUndefined();

		// Custom model with explicit thought_level option in config_option_update supports effort without corrupting URI slug.
		expect(
			catalog.syncFromAcpConfigOptions([
				{ id: "model", currentValue: "gemini-api://gemini-2.5-pro" },
				{
					id: "thought_level",
					currentValue: "xhigh",
					options: [{ value: "low" }, { value: "high" }, { value: "xhigh" }, { value: "max" }],
				},
			]),
		).toBe(true);
		const customReasoningSpec = catalog.resolveForTurn("gemini-api://gemini-2.5-pro:max");
		expect(customReasoningSpec.modelSlug).toBe("gemini-api://gemini-2.5-pro");
		expect(customReasoningSpec.effort).toBe("max");

		// Canonical ACP v1 modes (`accept-edits`, `auto`) match legacy aliases (`auto_edit`, `yolo`) cleanly.
		const canonicalModeSession: AcpSessionInfo = {
			sessionId: "sess-canonical",
			configOptions: [{ id: "model", options: [{ value: "gemini-4-neon" }] }],
			modes: {
				currentModeId: "default",
				availableModes: [{ id: "default" }, { id: "accept-edits" }, { id: "auto" }, { id: "plan" }],
			},
		};
		expect(catalog.resolveAcpConfigValues(canonicalModeSession, neonSpec, "auto_edit").modeUpdate).toBe("accept-edits");
		expect(catalog.resolveAcpConfigValues(canonicalModeSession, neonSpec, "yolo").modeUpdate).toBe("auto");
	});
});

describe("getMeteredRateCard", () => {
	test("returns realistic USD/1M rates ONLY for metered billingClass and ZERO_COST for subscription", () => {
		// Subscription (default or explicit) ALWAYS stays 0.
		expect(getMeteredRateCard("gemini-4-neon")).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(getMeteredRateCard("gemini-4-neon", "subscription")).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
		});
		expect(getMeteredRateCard("claude-opus-5-5", "subscription")).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
		});

		// Metered billingClass returns realistic positive USD/1M token rates.
		const neonMetered = getMeteredRateCard("antigravity-native/gemini-4-neon-xhigh", "metered");
		expect(neonMetered.input).toBeGreaterThan(0);
		expect(neonMetered.output).toBeGreaterThan(neonMetered.input);
		expect(neonMetered.cacheRead).toBeGreaterThan(0);

		const opusMetered = getMeteredRateCard("claude-opus-5-5", "metered");
		expect(opusMetered.input).toBeGreaterThan(neonMetered.input);
		expect(opusMetered.output).toBeGreaterThan(opusMetered.input);

		const customFlash = getMeteredRateCard("gemini-api://gemini-2.5-flash", "metered");
		expect(customFlash.input).toBeGreaterThan(0);
		expect(customFlash.input).toBeLessThan(neonMetered.input);

		// Returned objects are defensive clones.
		neonMetered.input = 999;
		expect(getMeteredRateCard("gemini-4-neon", "metered").input).not.toBe(999);
	});
});
