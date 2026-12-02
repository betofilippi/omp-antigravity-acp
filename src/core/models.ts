/**
 * Antigravity model catalog, live `agy models` parser, effort-ladder resolver,
 * and ACP `session/set_config_option` / `session/set_mode` mapper.
 */

import {
	AGY_DISABLE_AUTO_UPDATE_ENV_KEY,
	AGY_DISABLE_AUTO_UPDATE_ENV_VALUE,
	classifyModelFamily,
} from "./compliance.ts";
import type {
	AcpConfigOption,
	AcpSessionInfo,
	AgyCommandRunner,
	AgySessionMode,
	BridgeLogger,
	Clock,
	Effort,
	ModelFamily,
	ProviderModelConfig,
	SubprocessResult,
} from "./types.ts";

export interface ResolvedAgyModelSpec {
	baseId: string;
	displayName: string;
	modelSlug: string;
	effort?: Effort;
	family: ModelFamily;
	model: ProviderModelConfig;
}

export interface AcpConfigUpdate {
	configId: string;
	value: string;
}

export interface AcpConfigResolution {
	model?: string;
	thoughtLevel?: string;
	mode?: string;
	configUpdates: AcpConfigUpdate[];
	modeUpdate?: string;
}

export interface ParsedAgyModels {
	models: ProviderModelConfig[];
	slugMap: Map<string, Map<Effort | "default", string>>;
}

export interface AgyModelCatalogOptions {
	binaryPath?: string;
	runner?: AgyCommandRunner;
	logger?: BridgeLogger;
	clock?: Clock;
	cacheTtlMs?: number;
	fallbackModels?: readonly ProviderModelConfig[];
}

export interface DiscoverModelsOptions {
	binaryPath?: string;
	env?: Record<string, string | undefined>;
	cwd?: string;
	signal?: AbortSignal;
	force?: boolean;
	timeoutMs?: number;
}

const ZERO_COST = Object.freeze({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
});

const TEXT_AND_IMAGE: ("text" | "image")[] = ["text", "image"];

export const STATIC_FALLBACK_MODELS: readonly ProviderModelConfig[] = [
	{
		id: "gemini-4-neon",
		name: "Gemini 4 Neon",
		reasoning: true,
		thinking: {
			mode: "effort",
			efforts: ["low", "medium", "high", "xhigh"],
			defaultLevel: "high",
			requiresEffort: true,
		},
		input: [...TEXT_AND_IMAGE],
		cost: { ...ZERO_COST },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	},
	{
		id: "gemini-4-carbon",
		name: "Gemini 4 Carbon",
		reasoning: true,
		thinking: {
			mode: "effort",
			efforts: ["low", "medium", "high"],
			defaultLevel: "medium",
			requiresEffort: true,
		},
		input: [...TEXT_AND_IMAGE],
		cost: { ...ZERO_COST },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	},
	{
		id: "gemini-4-hydrogen",
		name: "Gemini 4 Hydrogen",
		reasoning: true,
		thinking: {
			mode: "effort",
			efforts: ["low", "medium", "high", "xhigh"],
			defaultLevel: "medium",
			requiresEffort: true,
		},
		input: [...TEXT_AND_IMAGE],
		cost: { ...ZERO_COST },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	},
	{
		id: "gemini-pro-orchestrator-neon",
		name: "Orchestrator (Neon)",
		reasoning: false,
		input: [...TEXT_AND_IMAGE],
		cost: { ...ZERO_COST },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	},
	{
		id: "gemini-pro-orchestrator",
		name: "Orchestrator (Carbon)",
		reasoning: false,
		input: [...TEXT_AND_IMAGE],
		cost: { ...ZERO_COST },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	},
	{
		id: "gemini-pro-orchestrator-argon",
		name: "Orchestrator (Argon)",
		reasoning: false,
		input: [...TEXT_AND_IMAGE],
		cost: { ...ZERO_COST },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	},
	{
		id: "claude-opus-5-5",
		name: "Claude Opus 5.5",
		reasoning: true,
		thinking: {
			mode: "effort",
			efforts: ["low", "medium", "high"],
			defaultLevel: "high",
			requiresEffort: true,
		},
		input: [...TEXT_AND_IMAGE],
		cost: { ...ZERO_COST },
		contextWindow: 1_000_000,
		maxTokens: 64_000,
	},
	{
		id: "claude-sonnet-5-5",
		name: "Claude Sonnet 5.5",
		reasoning: true,
		thinking: {
			mode: "effort",
			efforts: ["low", "medium", "high"],
			defaultLevel: "medium",
			requiresEffort: true,
		},
		input: [...TEXT_AND_IMAGE],
		cost: { ...ZERO_COST },
		contextWindow: 1_000_000,
		maxTokens: 64_000,
	},
];

const STATIC_BY_ID: ReadonlyMap<string, ProviderModelConfig> = new Map(
	STATIC_FALLBACK_MODELS.map(model => [model.id, model]),
);

const EFFORT_ORDER: readonly Effort[] = ["minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_INDEX: ReadonlyMap<Effort, number> = new Map(EFFORT_ORDER.map((level, idx) => [level, idx]));

const EFFORT_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i;
const DISPLAY_EFFORT_TAG_RE = /\s*\((?:minimal|low|medium|high|xhigh|max)\)\s*$/i;
const VALID_SLUG_RE = /^[a-z0-9][a-z0-9._-]*$/i;

const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_DISCOVER_TIMEOUT_MS = 10_000;

const THOUGHT_LEVEL_CANDIDATES: Readonly<Record<Effort, readonly string[]>> = {
	minimal: ["minimal", "Minimal", "min", "low", "Low"],
	low: ["low", "Low"],
	medium: ["medium", "Medium", "med", "Med"],
	high: ["high", "High"],
	xhigh: ["xhigh", "XHigh", "extra", "Extra", "extra_high", "Extra High", "high", "High"],
	max: ["max", "Max", "xhigh", "XHigh", "extra", "Extra", "high", "High"],
};

const CANONICAL_THOUGHT_LEVEL: Readonly<Record<Effort, string>> = {
	minimal: "Low",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra",
	max: "Max",
};

function isEffort(value: string): value is Effort {
	return EFFORT_INDEX.has(value as Effort);
}

function cloneModelConfig(model: ProviderModelConfig): ProviderModelConfig {
	return {
		id: model.id,
		name: model.name,
		api: model.api,
		reasoning: model.reasoning,
		thinking: model.thinking
			? {
					mode: model.thinking.mode,
					efforts: [...model.thinking.efforts],
					defaultLevel: model.thinking.defaultLevel,
					requiresEffort: model.thinking.requiresEffort,
				}
			: undefined,
		input: [...model.input],
		cost: { ...model.cost },
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
	};
}

function defaultLimitsForModel(baseId: string): { contextWindow: number; maxTokens: number } {
	const known = STATIC_BY_ID.get(baseId);
	if (known) {
		return { contextWindow: known.contextWindow, maxTokens: known.maxTokens };
	}
	if (classifyModelFamily(baseId) === "3p") {
		return { contextWindow: 1_000_000, maxTokens: 64_000 };
	}
	return { contextWindow: 1_048_576, maxTokens: 65_536 };
}

function stripAnsiEscapes(input: string): string {
	let out = "";
	let i = 0;
	while (i < input.length) {
		if (input.charCodeAt(i) === 0x1b && input.charCodeAt(i + 1) === 0x5b) {
			let j = i + 2;
			while (j < input.length) {
				const code = input.charCodeAt(j);
				if ((code >= 0x30 && code <= 0x39) || code === 0x3b || code === 0x3f) {
					j += 1;
					continue;
				}
				break;
			}
			if (j < input.length) {
				const finalCode = input.charCodeAt(j);
				if ((finalCode >= 0x41 && finalCode <= 0x5a) || (finalCode >= 0x61 && finalCode <= 0x7a)) {
					i = j + 1;
					continue;
				}
			}
		}
		out += input[i] ?? "";
		i += 1;
	}
	return out;
}

function parseModelLine(rawLine: string): { slug: string; displayName: string } | undefined {
	const cleaned = stripAnsiEscapes(rawLine).trim();
	if (!cleaned) return undefined;

	// Primary format (non-TTY piped stdout): `<slug>\t<Display Name>`
	const tabIdx = cleaned.indexOf("\t");
	if (tabIdx > 0) {
		const slug = cleaned.slice(0, tabIdx).trim();
		const displayName = cleaned.slice(tabIdx + 1).trim();
		if (VALID_SLUG_RE.test(slug) && displayName.length > 0) {
			return { slug, displayName };
		}
		return undefined;
	}

	// Secondary format (TTY padded columns): `<slug>  <Display Name>`
	const spaced = /^([a-z0-9][a-z0-9._-]*)\s{2,}(.+)$/i.exec(cleaned);
	if (spaced?.[1] && spaced[2]) {
		return { slug: spaced[1].trim(), displayName: spaced[2].trim() };
	}

	return undefined;
}

interface ModelGroupAccumulator {
	baseId: string;
	displayName: string;
	bareSlug?: string;
	efforts: Map<Effort, string>;
}

/**
 * Parse `agy models` stdout (`<slug>\t<Display Name>` or column-padded lines)
 * into logical base models with ordered `efforts[]` and an exact effort -> slug map.
 */
export function parseAgyModelsOutput(stdout: string): ParsedAgyModels {
	const groups = new Map<string, ModelGroupAccumulator>();
	const order: string[] = [];

	// Handle carriage-return spinner frames by splitting on both \n and \r.
	const lines = stdout.split(/\r?\n|\r/);

	for (const line of lines) {
		const parsed = parseModelLine(line);
		if (!parsed) continue;

		const { slug, displayName } = parsed;
		const suffixMatch = EFFORT_SUFFIX_RE.exec(slug);

		if (suffixMatch?.[1] && suffixMatch[2]) {
			const baseId = suffixMatch[1];
			const effort = suffixMatch[2].toLowerCase();
			if (!isEffort(effort)) continue;

			const cleanDisplay = displayName.replace(DISPLAY_EFFORT_TAG_RE, "").trim() || displayName;
			let group = groups.get(baseId);
			if (!group) {
				group = { baseId, displayName: cleanDisplay, efforts: new Map() };
				groups.set(baseId, group);
				order.push(baseId);
			}
			group.efforts.set(effort, slug);
		} else {
			let group = groups.get(slug);
			if (!group) {
				group = { baseId: slug, displayName, bareSlug: slug, efforts: new Map() };
				groups.set(slug, group);
				order.push(slug);
			} else {
				group.bareSlug = slug;
			}
		}
	}

	const models: ProviderModelConfig[] = [];
	const slugMap = new Map<string, Map<Effort | "default", string>>();

	for (const baseId of order) {
		const group = groups.get(baseId);
		if (!group) continue;

		const staticRef = STATIC_BY_ID.get(baseId);
		const limits = defaultLimitsForModel(baseId);
		const slugs = new Map<Effort | "default", string>();

		if (group.efforts.size > 0) {
			const orderedEfforts = EFFORT_ORDER.filter(level => group.efforts.has(level));
			for (const level of orderedEfforts) {
				const matchedSlug = group.efforts.get(level);
				if (matchedSlug) {
					slugs.set(level, matchedSlug);
				}
			}

			const staticDefault = staticRef?.thinking?.defaultLevel;
			const defaultLevel: Effort =
				(staticDefault && group.efforts.has(staticDefault) ? staticDefault : undefined) ??
				(group.efforts.has("medium") ? "medium" : undefined) ??
				(group.efforts.has("high") ? "high" : undefined) ??
				orderedEfforts[0] ??
				"medium";

			const requiresEffort = group.bareSlug === undefined;
			const defaultSlug = group.bareSlug ?? slugs.get(defaultLevel) ?? `${baseId}-${defaultLevel}`;
			slugs.set("default", defaultSlug);

			models.push({
				id: baseId,
				name: staticRef?.name ?? group.displayName,
				reasoning: true,
				thinking: {
					mode: "effort",
					efforts: orderedEfforts,
					defaultLevel,
					requiresEffort,
				},
				input: [...TEXT_AND_IMAGE],
				cost: { ...ZERO_COST },
				contextWindow: limits.contextWindow,
				maxTokens: limits.maxTokens,
			});
		} else {
			const slug = group.bareSlug ?? baseId;
			slugs.set("default", slug);
			models.push({
				id: baseId,
				name: staticRef?.name ?? group.displayName,
				reasoning: false,
				input: [...TEXT_AND_IMAGE],
				cost: { ...ZERO_COST },
				contextWindow: limits.contextWindow,
				maxTokens: limits.maxTokens,
			});
		}

		slugMap.set(baseId, slugs);
	}

	return { models, slugMap };
}

function buildSlugMapFromModels(
	models: readonly ProviderModelConfig[],
): Map<string, Map<Effort | "default", string>> {
	const map = new Map<string, Map<Effort | "default", string>>();
	for (const model of models) {
		const entries = new Map<Effort | "default", string>();
		if (model.thinking && model.thinking.efforts.length > 0) {
			for (const level of model.thinking.efforts) {
				entries.set(level, `${model.id}-${level}`);
			}
			const defaultLevel = model.thinking.defaultLevel ?? model.thinking.efforts[0];
			if (model.thinking.requiresEffort && defaultLevel) {
				entries.set("default", `${model.id}-${defaultLevel}`);
			} else {
				entries.set("default", model.id);
			}
		} else {
			entries.set("default", model.id);
		}
		map.set(model.id, entries);
	}
	return map;
}

function closestSupportedEffort(requested: Effort, supported: readonly Effort[]): Effort {
	if (supported.includes(requested)) return requested;
	const targetIdx = EFFORT_INDEX.get(requested) ?? 2;
	let best = supported[0] ?? requested;
	let bestDist = Number.POSITIVE_INFINITY;

	for (const candidate of supported) {
		const candIdx = EFFORT_INDEX.get(candidate) ?? 2;
		const dist = Math.abs(candIdx - targetIdx);
		// On exact distance tie, prefer the higher-reasoning candidate.
		if (dist < bestDist || (dist === bestDist && candIdx > (EFFORT_INDEX.get(best) ?? 0))) {
			best = candidate;
			bestDist = dist;
		}
	}
	return best;
}

function findConfigOption(
	options: readonly AcpConfigOption[] | undefined,
	ids: readonly string[],
	categories: readonly string[],
): AcpConfigOption | undefined {
	if (!options || options.length === 0) return undefined;
	const idSet = new Set(ids.map(v => v.toLowerCase()));
	const catSet = new Set(categories.map(v => v.toLowerCase()));

	for (const opt of options) {
		if (idSet.has(opt.id.toLowerCase())) return opt;
	}
	for (const opt of options) {
		if (opt.category && catSet.has(opt.category.toLowerCase())) return opt;
	}
	return undefined;
}

function matchOptionValue(
	option: AcpConfigOption,
	candidates: readonly string[],
): string | undefined {
	const available = option.options;
	if (!available || available.length === 0) return undefined;

	// Exact value match first.
	for (const candidate of candidates) {
		for (const item of available) {
			if (item.value === candidate) return item.value;
		}
	}

	// Case-insensitive value or display name match.
	for (const candidate of candidates) {
		const lower = candidate.toLowerCase();
		for (const item of available) {
			if (item.value.toLowerCase() === lower || item.name?.toLowerCase() === lower) {
				return item.value;
			}
		}
	}

	return undefined;
}

const defaultBunRunner: AgyCommandRunner = {
	async exec(binaryPath, args, options): Promise<SubprocessResult> {
		const env: Record<string, string> = {};
		for (const [k, v] of Object.entries(options.env)) {
			if (v !== undefined) env[k] = v;
		}

		const proc = Bun.spawn([binaryPath, ...args], {
			cwd: options.cwd,
			env,
			stdout: "pipe",
			stderr: "pipe",
		});

		const abortHandler = (): void => {
			try {
				proc.kill();
			} catch {
				// Process already exited.
			}
		};

		if (options.signal) {
			if (options.signal.aborted) {
				abortHandler();
			} else {
				options.signal.addEventListener("abort", abortHandler, { once: true });
			}
		}

		const timer =
			options.timeoutMs && options.timeoutMs > 0
				? setTimeout(abortHandler, options.timeoutMs)
				: undefined;

		try {
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			return { exitCode, stdout, stderr };
		} finally {
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener("abort", abortHandler);
		}
	},
};

export class AgyModelCatalog {
	readonly #binaryPath: string;
	readonly #runner: AgyCommandRunner;
	readonly #logger?: BridgeLogger;
	readonly #clock: Clock;
	readonly #cacheTtlMs: number;

	#models: ProviderModelConfig[];
	#slugMap: Map<string, Map<Effort | "default", string>>;
	#reverseSlugMap = new Map<string, { baseId: string; effort?: Effort }>();
	#lastDiscoveredAtMs?: number;
	#inFlight?: Promise<void>;

	constructor(options: AgyModelCatalogOptions = {}) {
		this.#binaryPath = options.binaryPath ?? "agy";
		this.#runner = options.runner ?? defaultBunRunner;
		this.#logger = options.logger;
		this.#clock = options.clock ?? { now: () => Date.now() };
		this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;

		const seed = options.fallbackModels ?? STATIC_FALLBACK_MODELS;
		this.#models = seed.map(cloneModelConfig);
		this.#slugMap = buildSlugMapFromModels(this.#models);
		this.#rebuildReverseSlugMap();
	}

	async discover(options: DiscoverModelsOptions = {}): Promise<ProviderModelConfig[]> {
		const now = this.#clock.now();
		if (
			!options.force &&
			this.#lastDiscoveredAtMs !== undefined &&
			now - this.#lastDiscoveredAtMs < this.#cacheTtlMs
		) {
			return this.getModels();
		}

		if (this.#inFlight) {
			await this.#inFlight;
			return this.getModels();
		}

		const run = this.#executeDiscover(options);
		this.#inFlight = run;
		try {
			await run;
		} finally {
			if (this.#inFlight === run) {
				this.#inFlight = undefined;
			}
		}

		return this.getModels();
	}

	async #executeDiscover(options: DiscoverModelsOptions): Promise<void> {
		const binaryPath = options.binaryPath ?? this.#binaryPath;
		const env: Record<string, string | undefined> = {
			...(options.env ?? process.env),
			[AGY_DISABLE_AUTO_UPDATE_ENV_KEY]: AGY_DISABLE_AUTO_UPDATE_ENV_VALUE,
		};

		try {
			const result = await this.#runner.exec(binaryPath, ["models"], {
				cwd: options.cwd,
				env,
				timeoutMs: options.timeoutMs ?? DEFAULT_DISCOVER_TIMEOUT_MS,
				signal: options.signal,
			});

			if (result.exitCode === 0) {
				const parsed = parseAgyModelsOutput(result.stdout);
				if (parsed.models.length > 0) {
					this.#models = parsed.models;
					this.#slugMap = parsed.slugMap;
					this.#rebuildReverseSlugMap();
					this.#lastDiscoveredAtMs = this.#clock.now();
					this.#logger?.debug("Discovered live agy models", { count: parsed.models.length });
				}
			} else {
				this.#logger?.warn("agy models exited non-zero; keeping fallback catalog", {
					exitCode: result.exitCode,
				});
			}
		} catch (error) {
			this.#logger?.warn("Failed to run agy models; keeping fallback catalog", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	getModels(): ProviderModelConfig[] {
		return this.#models.map(cloneModelConfig);
	}

	getModel(modelId: string): ProviderModelConfig | undefined {
		const { baseId } = this.#normalizeModelInput(modelId);
		const found = this.#models.find(model => model.id === baseId);
		return found ? cloneModelConfig(found) : undefined;
	}

	resolveForTurn(
		modelId: string,
		effort?: Effort,
		options?: { disableReasoning?: boolean; forceReasoningOff?: boolean },
	): ResolvedAgyModelSpec {
		const { baseId, inlineEffort } = this.#normalizeModelInput(modelId);
		const matchedModel = this.#models.find(model => model.id === baseId);
		const model = matchedModel
			? cloneModelConfig(matchedModel)
			: this.#createSyntheticModel(baseId, inlineEffort ?? effort);

		const family = classifyModelFamily(model.id);
		const slugEntry = this.#slugMap.get(model.id);

		const thinking = model.thinking;
		if (!thinking || thinking.efforts.length === 0 || model.reasoning === false) {
			return {
				baseId: model.id,
				displayName: model.name,
				modelSlug: slugEntry?.get("default") ?? model.id,
				effort: undefined,
				family,
				model,
			};
		}

		const disableReasoning = Boolean(options?.disableReasoning || options?.forceReasoningOff);
		if (disableReasoning) {
			if (thinking.requiresEffort) {
				// Honor requiresEffort: clamp to lowest supported effort instead of disabling.
				const lowestEffort = thinking.efforts[0] ?? "low";
				const slug = slugEntry?.get(lowestEffort) ?? `${model.id}-${lowestEffort}`;
				return {
					baseId: model.id,
					displayName: model.name,
					modelSlug: slug,
					effort: lowestEffort,
					family,
					model,
				};
			}

			return {
				baseId: model.id,
				displayName: model.name,
				modelSlug: slugEntry?.get("default") ?? model.id,
				effort: undefined,
				family,
				model,
			};
		}

		const desiredEffort = effort ?? inlineEffort ?? thinking.defaultLevel ?? thinking.efforts[0] ?? "medium";
		const resolvedEffort = closestSupportedEffort(desiredEffort, thinking.efforts);
		const modelSlug = slugEntry?.get(resolvedEffort) ?? `${model.id}-${resolvedEffort}`;

		return {
			baseId: model.id,
			displayName: model.name,
			modelSlug,
			effort: resolvedEffort,
			family,
			model,
		};
	}

	resolveAcpConfigValues(
		session: AcpSessionInfo,
		spec: ResolvedAgyModelSpec,
		mode?: AgySessionMode,
	): AcpConfigResolution {
		const configUpdates: AcpConfigUpdate[] = [];
		const configOptions = session.configOptions;

		const modelOpt = findConfigOption(configOptions, ["model"], ["model"]);
		const thoughtOpt = findConfigOption(
			configOptions,
			["thought_level", "thoughtLevel", "effort", "reasoning_effort"],
			["thought_level", "reasoning"],
		);
		const modeOpt = findConfigOption(configOptions, ["mode"], ["mode"]);

		// 1. Model config value
		let resolvedModelValue: string;
		if (modelOpt) {
			const matched = matchOptionValue(modelOpt, [
				spec.modelSlug,
				spec.baseId,
				spec.displayName,
				spec.effort ? `${spec.displayName} (${spec.effort})` : spec.displayName,
			]);
			if (matched) {
				resolvedModelValue = matched;
			} else {
				const usesBaseIds =
					Boolean(thoughtOpt) &&
					(modelOpt.options?.some(opt => !EFFORT_SUFFIX_RE.test(opt.value)) ?? false);
				resolvedModelValue = usesBaseIds ? spec.baseId : spec.modelSlug;
			}
			configUpdates.push({ configId: modelOpt.id, value: resolvedModelValue });
		} else {
			resolvedModelValue = spec.modelSlug;
			configUpdates.push({ configId: "model", value: resolvedModelValue });
		}

		// 2. Thought-level / effort config value (only for reasoning models with effort)
		let resolvedThoughtLevel: string | undefined;
		if (spec.effort !== undefined) {
			if (thoughtOpt) {
				const candidates = THOUGHT_LEVEL_CANDIDATES[spec.effort];
				resolvedThoughtLevel =
					matchOptionValue(thoughtOpt, candidates) ?? CANONICAL_THOUGHT_LEVEL[spec.effort];
				configUpdates.push({ configId: thoughtOpt.id, value: resolvedThoughtLevel });
			} else if (!configOptions || configOptions.length === 0) {
				resolvedThoughtLevel = CANONICAL_THOUGHT_LEVEL[spec.effort];
				configUpdates.push({ configId: "thought_level", value: resolvedThoughtLevel });
			}
		}

		// 3. Session mode (via configOption and/or session.modes)
		let resolvedMode: string | undefined;
		let modeUpdate: string | undefined;

		if (mode !== undefined) {
			if (modeOpt) {
				const matchedMode = matchOptionValue(modeOpt, [mode]) ?? mode;
				resolvedMode = matchedMode;
				configUpdates.push({ configId: modeOpt.id, value: matchedMode });
			}

			const availableModes = session.modes?.availableModes;
			if (availableModes && availableModes.length > 0) {
				const matchedAvailable = availableModes.find(
					entry => entry.id.toLowerCase() === mode.toLowerCase(),
				);
				if (matchedAvailable) {
					modeUpdate = matchedAvailable.id;
					resolvedMode ??= matchedAvailable.id;
				}
			} else if (!modeOpt) {
				modeUpdate = mode;
				resolvedMode = mode;
			}
		}

		return {
			model: resolvedModelValue,
			thoughtLevel: resolvedThoughtLevel,
			mode: resolvedMode,
			configUpdates,
			modeUpdate,
		};
	}

	#rebuildReverseSlugMap(): void {
		this.#reverseSlugMap.clear();
		for (const [baseId, entries] of this.#slugMap.entries()) {
			for (const [key, slug] of entries.entries()) {
				if (key === "default") {
					if (!this.#reverseSlugMap.has(slug)) {
						this.#reverseSlugMap.set(slug, { baseId });
					}
				} else {
					this.#reverseSlugMap.set(slug, { baseId, effort: key });
				}
			}
		}
	}

	#normalizeModelInput(rawId: string): { baseId: string; inlineEffort?: Effort } {
		let candidate = rawId.trim();
		let inlineEffort: Effort | undefined;

		// Strip optional inline `:effort` suffix (e.g. `gemini-4-neon:xhigh`).
		const colonIdx = candidate.lastIndexOf(":");
		if (colonIdx > 0) {
			const maybeEffort = candidate.slice(colonIdx + 1).toLowerCase();
			if (isEffort(maybeEffort)) {
				inlineEffort = maybeEffort;
				candidate = candidate.slice(0, colonIdx);
			}
		}

		// Strip optional provider prefix (e.g. `antigravity-native/gemini-4-neon`).
		const slashIdx = candidate.lastIndexOf("/");
		if (slashIdx >= 0 && !this.#slugMap.has(candidate) && !this.#reverseSlugMap.has(candidate)) {
			candidate = candidate.slice(slashIdx + 1);
		}

		// Strip side-by-side test-mode suffix (e.g. `gemini-4-neon-teste` -> `gemini-4-neon`).
		if (candidate.endsWith("-teste")) {
			const stripped = candidate.slice(0, -"-teste".length);
			if (this.#slugMap.has(stripped) || this.#reverseSlugMap.has(stripped)) {
				candidate = stripped;
			}
		}

		// Map full effort slug (e.g. `gemini-4-neon-xhigh`) back to base ID + effort.
		const reverse = this.#reverseSlugMap.get(candidate);
		if (reverse) {
			return {
				baseId: reverse.baseId,
				inlineEffort: inlineEffort ?? reverse.effort,
			};
		}

		// Fallback suffix parsing for unknown future effort-suffixed slugs.
		const suffixMatch = EFFORT_SUFFIX_RE.exec(candidate);
		if (suffixMatch?.[1] && suffixMatch[2]) {
			const maybeEffort = suffixMatch[2].toLowerCase();
			if (isEffort(maybeEffort) && this.#slugMap.has(suffixMatch[1])) {
				return {
					baseId: suffixMatch[1],
					inlineEffort: inlineEffort ?? maybeEffort,
				};
			}
		}

		return { baseId: candidate, inlineEffort };
	}

	#createSyntheticModel(baseId: string, effort?: Effort): ProviderModelConfig {
		const limits = defaultLimitsForModel(baseId);
		return {
			id: baseId,
			name: baseId,
			reasoning: effort !== undefined,
			thinking:
				effort !== undefined
					? {
							mode: "effort",
							efforts: [effort],
							defaultLevel: effort,
							requiresEffort: false,
						}
					: undefined,
			input: [...TEXT_AND_IMAGE],
			cost: { ...ZERO_COST },
			contextWindow: limits.contextWindow,
			maxTokens: limits.maxTokens,
		};
	}
}
