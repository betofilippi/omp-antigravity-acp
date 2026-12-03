/**
 * Antigravity model catalog, live `agy models` parser, effort-ladder resolver,
 * and ACP `session/set_config_option` / `session/set_mode` mapper.
 */

import {
	AGY_DISABLE_AUTO_UPDATE_ENV_KEY,
	AGY_DISABLE_AUTO_UPDATE_ENV_VALUE,
	assertCompliantAgyArgs,
	classifyModelFamily,
} from "./compliance.ts";
import type {
	AcpConfigOption,
	AcpSessionInfo,
	AgyCommandRunner,
	AgySessionMode,
	BillingClass,
	BridgeLogger,
	Clock,
	Effort,
	ModelCostConfig,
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
	minSpacingMs?: number;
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
const CUSTOM_MODEL_URI_RE = /^[a-z0-9][a-z0-9._-]*:\/\/[^\s]+$/i;
const VALID_SLUG_RE = /^(?:[a-z0-9][a-z0-9._-]*:\/\/[^\s]+|[a-z0-9][a-z0-9._-]*)$/i;

const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
export const DEFAULT_MIN_DISCOVER_SPACING_MS = 30_000;
const DEFAULT_DISCOVER_TIMEOUT_MS = 10_000;

/**
 * Realistic USD / 1M-token rate cards used ONLY when a caller explicitly passes
 * `billingClass === "metered"` (e.g. `gemini-api-key` or `agent-platform`).
 * Subscription models (`agy-acp`) ALWAYS stay `ZERO_COST` (`0`).
 */
const METERED_RATE_CARDS: Readonly<Record<string, Readonly<ModelCostConfig>>> = Object.freeze({
	"gemini-4-neon": Object.freeze({ input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 0 }),
	"gemini-4-carbon": Object.freeze({ input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 0 }),
	"gemini-4-hydrogen": Object.freeze({ input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 }),
	"gemini-pro-orchestrator-neon": Object.freeze({ input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 0 }),
	"gemini-pro-orchestrator": Object.freeze({ input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 0 }),
	"gemini-pro-orchestrator-argon": Object.freeze({ input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 0 }),
	"claude-opus-5-5": Object.freeze({ input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 }),
	"claude-sonnet-5-5": Object.freeze({ input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 }),
});

const METERED_FALLBACK_GEMINI_PRO: Readonly<ModelCostConfig> = Object.freeze({
	input: 1.25,
	output: 10.0,
	cacheRead: 0.3125,
	cacheWrite: 0,
});
const METERED_FALLBACK_GEMINI_FLASH: Readonly<ModelCostConfig> = Object.freeze({
	input: 0.3,
	output: 2.5,
	cacheRead: 0.03,
	cacheWrite: 0,
});
const METERED_FALLBACK_GEMINI_FLASH_LITE: Readonly<ModelCostConfig> = Object.freeze({
	input: 0.1,
	output: 0.4,
	cacheRead: 0.01,
	cacheWrite: 0,
});
const METERED_FALLBACK_CLAUDE_OPUS: Readonly<ModelCostConfig> = Object.freeze({
	input: 15.0,
	output: 75.0,
	cacheRead: 1.5,
	cacheWrite: 18.75,
});
const METERED_FALLBACK_CLAUDE_SONNET: Readonly<ModelCostConfig> = Object.freeze({
	input: 3.0,
	output: 15.0,
	cacheRead: 0.3,
	cacheWrite: 3.75,
});
const METERED_FALLBACK_CLAUDE_HAIKU: Readonly<ModelCostConfig> = Object.freeze({
	input: 0.8,
	output: 4.0,
	cacheRead: 0.08,
	cacheWrite: 1.0,
});

/**
 * Lookup optional USD / 1M-token metered rate-card for a model.
 * Strictly returns `ZERO_COST` (`0`) unless `billingClass === "metered"`.
 */
export function getMeteredRateCard(
	baseId: string,
	billingClass: BillingClass = "subscription",
): ModelCostConfig {
	if (billingClass !== "metered") {
		return { ...ZERO_COST };
	}

	let normalized = baseId.trim();
	const colonEffortIdx = normalized.lastIndexOf(":");
	if (colonEffortIdx > 0 && isEffort(normalized.slice(colonEffortIdx + 1).toLowerCase())) {
		normalized = normalized.slice(0, colonEffortIdx);
	}
	const schemeIdx = normalized.indexOf("://");
	if (schemeIdx >= 0) {
		normalized = normalized.slice(schemeIdx + 3);
	}
	const lastSlash = normalized.lastIndexOf("/");
	if (lastSlash >= 0) {
		normalized = normalized.slice(lastSlash + 1);
	}
	if (normalized.endsWith("-teste")) {
		normalized = normalized.slice(0, -"-teste".length);
	}
	const lower = normalized.toLowerCase();
	const suffixMatch = EFFORT_SUFFIX_RE.exec(lower);
	const key = suffixMatch?.[1] && isEffort(suffixMatch[2]?.toLowerCase() ?? "") ? suffixMatch[1] : lower;

	const direct = METERED_RATE_CARDS[key];
	if (direct) return { ...direct };

	if (key.includes("claude") && key.includes("opus")) return { ...METERED_FALLBACK_CLAUDE_OPUS };
	if (key.includes("claude") && key.includes("haiku")) return { ...METERED_FALLBACK_CLAUDE_HAIKU };
	if (key.includes("claude")) return { ...METERED_FALLBACK_CLAUDE_SONNET };
	if (key.includes("flash-lite") || key.includes("flash_lite")) return { ...METERED_FALLBACK_GEMINI_FLASH_LITE };
	if (key.includes("flash")) return { ...METERED_FALLBACK_GEMINI_FLASH };
	if (classifyModelFamily(key) === "3p") return { ...METERED_FALLBACK_CLAUDE_SONNET };
	return { ...METERED_FALLBACK_GEMINI_PRO };
}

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
	const spaced = /^([a-z0-9][a-z0-9._-]*(?::\/\/[^\s]+)?)\s{2,}(.+)$/i.exec(cleaned);
	if (spaced?.[1] && spaced[2]) {
		return { slug: spaced[1].trim(), displayName: spaced[2].trim() };
	}

	return undefined;
}

interface RawModelEntryInput {
	slug: string;
	displayName: string;
	efforts?: readonly Effort[];
	reasoning?: boolean;
	contextWindow?: number;
	maxTokens?: number;
}

interface ModelGroupAccumulator {
	baseId: string;
	displayName: string;
	bareSlug?: string;
	efforts: Map<Effort, string>;
	explicitReasoning?: boolean;
	contextWindow?: number;
	maxTokens?: number;
}

function parseThoughtLevelToken(raw: string): Effort | undefined {
	const norm = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
	if (norm === "minimal" || norm === "min") return "minimal";
	if (norm === "low") return "low";
	if (norm === "medium" || norm === "med") return "medium";
	if (norm === "high") return "high";
	if (norm === "xhigh" || norm === "extra" || norm === "extra_high" || norm === "x_high") return "xhigh";
	if (norm === "max") return "max";
	return undefined;
}

function parseJsonTolerant(rawStdout: string): unknown {
	const cleaned = stripAnsiEscapes(rawStdout).trim();
	if (!cleaned) return null;

	try {
		return JSON.parse(cleaned) as unknown;
	} catch {
		// Tolerate surrounding non-JSON log/spinner lines.
	}

	const firstBrace = cleaned.indexOf("{");
	const lastBrace = cleaned.lastIndexOf("}");
	if (firstBrace >= 0 && lastBrace > firstBrace) {
		try {
			return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as unknown;
		} catch {
			// Fall through to array check.
		}
	}

	const firstBracket = cleaned.indexOf("[");
	const lastBracket = cleaned.lastIndexOf("]");
	if (firstBracket >= 0 && lastBracket > firstBracket) {
		try {
			return JSON.parse(cleaned.slice(firstBracket, lastBracket + 1)) as unknown;
		} catch {
			return null;
		}
	}

	return null;
}

function extractModelsArrayFromJson(parsed: unknown): unknown[] | null {
	if (Array.isArray(parsed)) return parsed;
	if (!parsed || typeof parsed !== "object") return null;
	const root = parsed as Record<string, unknown>;

	const command = root.command;
	if (command && typeof command === "object" && !Array.isArray(command)) {
		const data = (command as Record<string, unknown>).data;
		if (data && typeof data === "object" && !Array.isArray(data)) {
			const models = (data as Record<string, unknown>).models;
			if (Array.isArray(models)) return models;
		}
	}

	const topData = root.data;
	if (topData && typeof topData === "object" && !Array.isArray(topData)) {
		const models = (topData as Record<string, unknown>).models;
		if (Array.isArray(models)) return models;
	}

	if (Array.isArray(root.models)) {
		return root.models;
	}

	return null;
}

function buildParsedModelsFromEntries(entries: readonly RawModelEntryInput[]): ParsedAgyModels {
	const groups = new Map<string, ModelGroupAccumulator>();
	const order: string[] = [];

	for (const entry of entries) {
		const slug = entry.slug.trim();
		const displayName = entry.displayName.trim() || slug;
		if (!slug || !VALID_SLUG_RE.test(slug)) continue;

		const isCustomUri = CUSTOM_MODEL_URI_RE.test(slug);
		const suffixMatch = !isCustomUri ? EFFORT_SUFFIX_RE.exec(slug) : null;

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
			if (entry.contextWindow !== undefined) group.contextWindow = entry.contextWindow;
			if (entry.maxTokens !== undefined) group.maxTokens = entry.maxTokens;
		} else {
			let group = groups.get(slug);
			if (!group) {
				group = { baseId: slug, displayName, bareSlug: slug, efforts: new Map() };
				groups.set(slug, group);
				order.push(slug);
			} else {
				group.bareSlug = slug;
			}
			if (entry.efforts && entry.efforts.length > 0) {
				for (const effort of entry.efforts) {
					if (!group.efforts.has(effort)) {
						group.efforts.set(effort, slug);
					}
				}
			}
			if (entry.reasoning !== undefined) group.explicitReasoning = entry.reasoning;
			if (entry.contextWindow !== undefined) group.contextWindow = entry.contextWindow;
			if (entry.maxTokens !== undefined) group.maxTokens = entry.maxTokens;
		}
	}

	const models: ProviderModelConfig[] = [];
	const slugMap = new Map<string, Map<Effort | "default", string>>();

	for (const baseId of order) {
		const group = groups.get(baseId);
		if (!group) continue;

		const staticRef = STATIC_BY_ID.get(baseId);
		const defaultLimits = defaultLimitsForModel(baseId);
		const contextWindow = group.contextWindow ?? defaultLimits.contextWindow;
		const maxTokens = group.maxTokens ?? defaultLimits.maxTokens;
		const slugs = new Map<Effort | "default", string>();

		if (group.efforts.size > 0 && group.explicitReasoning !== false) {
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
				contextWindow,
				maxTokens,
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
				contextWindow,
				maxTokens,
			});
		}

		slugMap.set(baseId, slugs);
	}

	return { models, slugMap };
}

/**
 * Parse JSON stdout from `agy --output-format json models` (`command.data.models[{id, label}]`).
 * Returns `null` if stdout is not valid models JSON so callers can fall back cleanly to text parsing.
 */
export function parseAgyModelsJson(rawStdout: string): ParsedAgyModels | null {
	const parsed = parseJsonTolerant(rawStdout);
	const rawModels = extractModelsArrayFromJson(parsed);
	if (!rawModels) return null;

	const entries: RawModelEntryInput[] = [];
	for (const item of rawModels) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const obj = item as Record<string, unknown>;
		const rawId =
			typeof obj.id === "string"
				? obj.id
				: typeof obj.slug === "string"
					? obj.slug
					: typeof obj.modelId === "string"
						? obj.modelId
						: typeof obj.model === "string"
							? obj.model
							: "";
		const slug = rawId.trim();
		if (!slug || !VALID_SLUG_RE.test(slug)) continue;

		const rawLabel =
			typeof obj.label === "string"
				? obj.label
				: typeof obj.name === "string"
					? obj.name
					: typeof obj.displayName === "string"
						? obj.displayName
						: slug;

		let efforts: Effort[] | undefined;
		if (Array.isArray(obj.efforts)) {
			const parsedEfforts: Effort[] = [];
			for (const rawEffort of obj.efforts) {
				if (typeof rawEffort !== "string") continue;
				const mapped = parseThoughtLevelToken(rawEffort);
				if (mapped && !parsedEfforts.includes(mapped)) {
					parsedEfforts.push(mapped);
				}
			}
			if (parsedEfforts.length > 0) {
				efforts = parsedEfforts;
			}
		}

		const rawCtx =
			typeof obj.contextWindow === "number"
				? obj.contextWindow
				: typeof obj.context_window === "number"
					? obj.context_window
					: undefined;
		const rawMax =
			typeof obj.maxTokens === "number"
				? obj.maxTokens
				: typeof obj.max_tokens === "number"
					? obj.max_tokens
					: undefined;

		entries.push({
			slug,
			displayName: rawLabel.trim() || slug,
			efforts,
			reasoning: typeof obj.reasoning === "boolean" ? obj.reasoning : undefined,
			contextWindow: rawCtx !== undefined && Number.isFinite(rawCtx) && rawCtx > 0 ? rawCtx : undefined,
			maxTokens: rawMax !== undefined && Number.isFinite(rawMax) && rawMax > 0 ? rawMax : undefined,
		});
	}

	const result = buildParsedModelsFromEntries(entries);
	return result.models.length > 0 ? result : null;
}

/**
 * Parse `agy --output-format json models` JSON or legacy text (`<slug>\t<Display Name>`
 * or column-padded lines) into logical base models with ordered `efforts[]` and an exact
 * effort -> slug map.
 */
export function parseAgyModelsOutput(stdout: string): ParsedAgyModels {
	const jsonParsed = parseAgyModelsJson(stdout);
	if (jsonParsed) {
		return jsonParsed;
	}

	const entries: RawModelEntryInput[] = [];
	// Handle carriage-return spinner frames by splitting on both \n and \r.
	const lines = stdout.split(/\r?\n|\r/);
	for (const line of lines) {
		const parsed = parseModelLine(line);
		if (!parsed) continue;
		entries.push(parsed);
	}

	return buildParsedModelsFromEntries(entries);
}

function isUnsupportedModelsFlagResult(result: SubprocessResult): boolean {
	if (result.exitCode === 2) return true;
	const combined = `${result.stderr}\n${result.stdout}`;
	return /(?:flag provided but not defined|unknown flag|unrecognized (?:option|flag|argument)|unsupported subcommand|invalid (?:flag|option)|usage:)/i.test(
		combined,
	);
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

function getModeMatchCandidates(mode: AgySessionMode): readonly string[] {
	if (mode === "auto_edit") return ["auto_edit", "accept-edits"];
	if (mode === "accept-edits") return ["accept-edits", "auto_edit"];
	if (mode === "yolo") return ["yolo", "auto"];
	if (mode === "auto") return ["auto", "yolo"];
	return [mode];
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
	readonly #minSpacingMs: number;

	#models: ProviderModelConfig[];
	#slugMap: Map<string, Map<Effort | "default", string>>;
	#reverseSlugMap = new Map<string, { baseId: string; effort?: Effort }>();
	#lastDiscoveredAtMs?: number;
	#lastAttemptAtMs?: number;
	#inFlight?: Promise<void>;

	constructor(options: AgyModelCatalogOptions = {}) {
		this.#binaryPath = options.binaryPath ?? "agy";
		this.#runner = options.runner ?? defaultBunRunner;
		this.#logger = options.logger;
		this.#clock = options.clock ?? { now: () => Date.now() };
		this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
		this.#minSpacingMs =
			typeof options.minSpacingMs === "number" && Number.isFinite(options.minSpacingMs) && options.minSpacingMs >= 0
				? options.minSpacingMs
				: DEFAULT_MIN_DISCOVER_SPACING_MS;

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

		if (
			this.#lastAttemptAtMs !== undefined &&
			this.#minSpacingMs > 0 &&
			now - this.#lastAttemptAtMs < this.#minSpacingMs
		) {
			return this.getModels();
		}

		if (options.signal?.aborted) {
			return this.getModels();
		}

		this.#lastAttemptAtMs = now;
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
		const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVER_TIMEOUT_MS;

		try {
			// `--output-format json` MUST precede `models` on agy >= 1.5.22.
			const jsonArgs = ["--output-format", "json", "models"];
			assertCompliantAgyArgs(jsonArgs);
			let result = await this.#runner.exec(binaryPath, jsonArgs, {
				cwd: options.cwd,
				env,
				timeoutMs,
				signal: options.signal,
			});

			let parsed: ParsedAgyModels | undefined;
			if (result.exitCode === 0) {
				parsed = parseAgyModelsOutput(result.stdout);
			}

			// Fallback cleanly to legacy plain-text `agy models` if older CLI rejects
			// `--output-format json` before `models` or returned empty/non-parseable output.
			const shouldFallbackToPlain =
				!options.signal?.aborted &&
				((result.exitCode !== 0 && isUnsupportedModelsFlagResult(result)) ||
					(result.exitCode === 0 && (!parsed || parsed.models.length === 0)));

			if (shouldFallbackToPlain) {
				const plainArgs = ["models"];
				assertCompliantAgyArgs(plainArgs);
				result = await this.#runner.exec(binaryPath, plainArgs, {
					cwd: options.cwd,
					env,
					timeoutMs,
					signal: options.signal,
				});
				if (result.exitCode === 0) {
					parsed = parseAgyModelsOutput(result.stdout);
				}
			}

			if (result.exitCode === 0 && parsed && parsed.models.length > 0) {
				this.#models = parsed.models;
				this.#slugMap = parsed.slugMap;
				this.#rebuildReverseSlugMap();
				this.#lastDiscoveredAtMs = this.#clock.now();
				this.#logger?.debug("Discovered live agy models", { count: parsed.models.length });
			} else if (result.exitCode !== 0) {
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

	/**
	 * Sync the catalog from live ACP `configOptions` (`model` / `thought_level`)
	 * reported by a warm ACP host (`session/new`, `session/resume`, `config_option_update`)
	 * without spawning an extra `agy models` Language Server process (`#1884` safe).
	 */
	syncFromAcpConfigOptions(configOptions: readonly AcpConfigOption[] | undefined): boolean {
		if (!configOptions || configOptions.length === 0) {
			return false;
		}

		const modelOpt = findConfigOption(configOptions, ["model"], ["model"]);
		const thoughtOpt = findConfigOption(
			configOptions,
			["thought_level", "thoughtLevel", "effort", "reasoning_effort"],
			["thought_level", "reasoning"],
		);

		const parsedThoughtEfforts: Effort[] = [];
		if (thoughtOpt?.options) {
			for (const opt of thoughtOpt.options) {
				const mapped = parseThoughtLevelToken(opt.value) ?? (opt.name ? parseThoughtLevelToken(opt.name) : undefined);
				if (mapped && !parsedThoughtEfforts.includes(mapped)) {
					parsedThoughtEfforts.push(mapped);
				}
			}
		}
		const orderedThoughtEfforts = EFFORT_ORDER.filter(level => parsedThoughtEfforts.includes(level));
		const currentThoughtDefault = thoughtOpt?.currentValue
			? parseThoughtLevelToken(thoughtOpt.currentValue)
			: undefined;

		const existingById = new Map<string, ProviderModelConfig>(this.#models.map(m => [m.id, m]));
		const currentModelNormalized = modelOpt?.currentValue
			? this.#normalizeModelInput(modelOpt.currentValue).baseId
			: undefined;

		// Case 1: Full model list present on `model` configOption.
		if (modelOpt?.options && modelOpt.options.length > 0) {
			const rawEntries: RawModelEntryInput[] = [];
			for (const opt of modelOpt.options) {
				const slug = opt.value.trim();
				if (!slug || !VALID_SLUG_RE.test(slug)) continue;
				rawEntries.push({
					slug,
					displayName: opt.name?.trim() || slug,
				});
			}
			if (rawEntries.length === 0) {
				return false;
			}

			const grouped = buildParsedModelsFromEntries(rawEntries);
			if (grouped.models.length === 0) {
				return false;
			}

			const syncedModels: ProviderModelConfig[] = [];
			const syncedSlugMap = new Map<string, Map<Effort | "default", string>>();

			for (const model of grouped.models) {
				const groupedSlugs = grouped.slugMap.get(model.id) ?? new Map<Effort | "default", string>();
				const hasGroupedEffortSlugs = Boolean(model.thinking && model.thinking.efforts.length > 0);
				const prev = existingById.get(model.id) ?? STATIC_BY_ID.get(model.id);
				const prevSlugs = this.#slugMap.get(model.id);

				if (hasGroupedEffortSlugs) {
					syncedModels.push(model);
					syncedSlugMap.set(model.id, groupedSlugs);
					continue;
				}

				// Bare model ID (e.g. `gemini-4-neon`, `gemini-pro-orchestrator-neon`, `gemini-api://...`).
				const isCurrentModel =
					currentModelNormalized !== undefined &&
					(model.id === currentModelNormalized || model.id === modelOpt.currentValue);

				if (isCurrentModel) {
					if (orderedThoughtEfforts.length > 0) {
						const defaultLevel: Effort =
							(currentThoughtDefault && orderedThoughtEfforts.includes(currentThoughtDefault)
								? currentThoughtDefault
								: undefined) ??
							(prev?.thinking?.defaultLevel && orderedThoughtEfforts.includes(prev.thinking.defaultLevel)
								? prev.thinking.defaultLevel
								: undefined) ??
							(orderedThoughtEfforts.includes("medium") ? "medium" : undefined) ??
							(orderedThoughtEfforts.includes("high") ? "high" : undefined) ??
							orderedThoughtEfforts[0] ??
							"medium";

						const isCustomUri = CUSTOM_MODEL_URI_RE.test(model.id);
						const requiresEffort = !isCustomUri && prev?.thinking?.requiresEffort === true;
						const nextSlugs = new Map<Effort | "default", string>();
						nextSlugs.set("default", model.id);
						for (const level of orderedThoughtEfforts) {
							const preservedSlug = !isCustomUri ? prevSlugs?.get(level) : undefined;
							nextSlugs.set(level, preservedSlug ?? model.id);
						}

						syncedModels.push({
							...model,
							name: prev?.name ?? model.name,
							reasoning: true,
							thinking: {
								mode: "effort",
								efforts: orderedThoughtEfforts,
								defaultLevel,
								requiresEffort,
							},
							contextWindow: prev?.contextWindow ?? model.contextWindow,
							maxTokens: prev?.maxTokens ?? model.maxTokens,
						});
						syncedSlugMap.set(model.id, nextSlugs);
					} else {
						// Active model reports NO `thought_level` option (Orchestrators / non-reasoning customModels).
						const nextSlugs = new Map<Effort | "default", string>([["default", model.id]]);
						syncedModels.push({
							...model,
							name: prev?.name ?? model.name,
							reasoning: false,
							thinking: undefined,
							contextWindow: prev?.contextWindow ?? model.contextWindow,
							maxTokens: prev?.maxTokens ?? model.maxTokens,
						});
						syncedSlugMap.set(model.id, nextSlugs);
					}
					continue;
				}

				// Non-active bare model: preserve known reasoning/thinking metadata without applying
				// another model's `thought_level` onto it.
				if (prev) {
					const clonedPrev = cloneModelConfig(prev);
					clonedPrev.name = model.name || clonedPrev.name;
					syncedModels.push(clonedPrev);
					if (prevSlugs) {
						syncedSlugMap.set(model.id, new Map(prevSlugs));
					} else {
						const fallbackSlugs = buildSlugMapFromModels([clonedPrev]).get(model.id);
						syncedSlugMap.set(model.id, fallbackSlugs ?? groupedSlugs);
					}
				} else {
					syncedModels.push(model);
					syncedSlugMap.set(model.id, groupedSlugs);
				}
			}

			this.#models = syncedModels;
			this.#slugMap = syncedSlugMap;
			this.#rebuildReverseSlugMap();
			this.#lastDiscoveredAtMs = this.#clock.now();
			this.#logger?.debug("Synced agy model catalog from live ACP configOptions", {
				count: syncedModels.length,
			});
			return true;
		}

		// Case 2: Incremental update referencing only `model.currentValue` and `thought_level`.
		if (currentModelNormalized) {
			const idx = this.#models.findIndex(m => m.id === currentModelNormalized);
			if (idx >= 0) {
				const existing = this.#models[idx]!;
				const updated = cloneModelConfig(existing);
				const isCustomUri = CUSTOM_MODEL_URI_RE.test(updated.id);
				const existingSlugs = this.#slugMap.get(updated.id) ?? new Map<Effort | "default", string>();

				if (orderedThoughtEfforts.length > 0) {
					const defaultLevel: Effort =
						(currentThoughtDefault && orderedThoughtEfforts.includes(currentThoughtDefault)
							? currentThoughtDefault
							: undefined) ??
						(updated.thinking?.defaultLevel && orderedThoughtEfforts.includes(updated.thinking.defaultLevel)
							? updated.thinking.defaultLevel
							: undefined) ??
						orderedThoughtEfforts[0] ??
						"medium";
					updated.reasoning = true;
					updated.thinking = {
						mode: "effort",
						efforts: orderedThoughtEfforts,
						defaultLevel,
						requiresEffort: !isCustomUri && updated.thinking?.requiresEffort === true,
					};
					for (const level of orderedThoughtEfforts) {
						if (!existingSlugs.has(level)) {
							existingSlugs.set(level, isCustomUri ? updated.id : `${updated.id}-${level}`);
						}
					}
				} else if (thoughtOpt === undefined || (thoughtOpt.options && thoughtOpt.options.length === 0)) {
					updated.reasoning = false;
					updated.thinking = undefined;
					existingSlugs.clear();
					existingSlugs.set("default", updated.id);
				}

				this.#models[idx] = updated;
				this.#slugMap.set(updated.id, existingSlugs);
				this.#rebuildReverseSlugMap();
				this.#lastDiscoveredAtMs = this.#clock.now();
				return true;
			}
		}

		return false;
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
		const modelSlug =
			slugEntry?.get(resolvedEffort) ??
			(CUSTOM_MODEL_URI_RE.test(model.id) ? model.id : `${model.id}-${resolvedEffort}`);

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

		// 2. Thought-level / effort config value (only for reasoning models with effort;
		// omitted cleanly for Orchestrators and customModels when thought_level is absent or empty)
		let resolvedThoughtLevel: string | undefined;
		if (spec.effort !== undefined && spec.model.reasoning !== false) {
			if (thoughtOpt) {
				const hasSelectableOptions = !thoughtOpt.options || thoughtOpt.options.length > 0;
				if (hasSelectableOptions) {
					const candidates = THOUGHT_LEVEL_CANDIDATES[spec.effort];
					resolvedThoughtLevel =
						matchOptionValue(thoughtOpt, candidates) ?? CANONICAL_THOUGHT_LEVEL[spec.effort];
					configUpdates.push({ configId: thoughtOpt.id, value: resolvedThoughtLevel });
				}
			} else if (!configOptions || configOptions.length === 0) {
				resolvedThoughtLevel = CANONICAL_THOUGHT_LEVEL[spec.effort];
				configUpdates.push({ configId: "thought_level", value: resolvedThoughtLevel });
			}
		}

		// 3. Session mode (via configOption and/or session.modes)
		let resolvedMode: string | undefined;
		let modeUpdate: string | undefined;

		if (mode !== undefined) {
			const modeCandidates = getModeMatchCandidates(mode);
			if (modeOpt) {
				const matchedMode = matchOptionValue(modeOpt, modeCandidates) ?? mode;
				resolvedMode = matchedMode;
				configUpdates.push({ configId: modeOpt.id, value: matchedMode });
			}

			const availableModes = session.modes?.availableModes;
			if (availableModes && availableModes.length > 0) {
				let matchedAvailable: { id: string } | undefined;
				for (const candidate of modeCandidates) {
					const found = availableModes.find(
						entry => entry.id.toLowerCase() === candidate.toLowerCase(),
					);
					if (found) {
						matchedAvailable = found;
						break;
					}
				}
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

		// Strip optional provider prefix (e.g. `antigravity-native/gemini-4-neon` or
		// `antigravity-native/gemini-api://gemini-2.5-pro`) without corrupting custom model URIs.
		if (!this.#slugMap.has(candidate) && !this.#reverseSlugMap.has(candidate)) {
			const schemeIdx = candidate.indexOf("://");
			if (schemeIdx >= 0) {
				const slashBeforeScheme = candidate.lastIndexOf("/", schemeIdx);
				if (slashBeforeScheme >= 0) {
					candidate = candidate.slice(slashBeforeScheme + 1);
				}
			} else {
				const slashIdx = candidate.lastIndexOf("/");
				if (slashIdx >= 0) {
					candidate = candidate.slice(slashIdx + 1);
				}
			}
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
