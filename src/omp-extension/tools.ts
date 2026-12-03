/**
 * Universal OMP discoverable tools delegating to `agy`'s native capabilities:
 * - `antigravity_inspect_media`: inspect local audio, video, PDF, and image files
 * - `antigravity_research`: deep read-only codebase/web research via `agy` `research`
 * - `antigravity_workflow`: parallel/staged multi-agent orchestration via `run_workflow`
 * - `antigravity_browser`: external web browsing/verification via `agy` `/browser` subagent
 *
 * Strictly zero external dependencies (plain JSON Schema parameters, zero-dep
 * `OmpExtensionRows` renderers using only the injected `theme` helper — zero
 * legacy Pi/TUI package imports).
 * Excluded from `agy`'s additive MCP bridge (`BRIDGE_DELEGATION_TOOLS`) to
 * prevent `agy -> omp -> agy` self-recursion when `antigravity-native` is active.
 */

import * as path from "node:path";
import type {
	AntigravityCapabilitiesService,
	CapabilityProgressEvent,
	InspectMediaFileDetail,
} from "../core/capabilities.ts";
import { redactSecrets } from "../core/compliance.ts";
import type { Effort, MessageUsage, OmpExtensionRows, TextContent } from "../core/types.ts";
import type { OmpExtensionApi, OmpExtensionContext } from "./omp-antigravity-acp.ts";

export interface OmpRegisteredToolResult {
	content: TextContent[];
	details?: Record<string, unknown>;
}

export interface OmpToolRenderOptions {
	expanded: boolean;
	isPartial: boolean;
	spinnerFrame?: number;
}

export interface OmpToolRenderTheme {
	fg?(color: string, text: string): string;
	bold?(text: string): string;
	italic?(text: string): string;
	style?(tokens: string | undefined, text: string): string;
}

export interface OmpRegisteredToolDefinition {
	name: string;
	label: string;
	description: string;
	parameters: Record<string, unknown>;
	loadMode?: "discoverable" | "essential";
	approval?: "read" | "write" | "exec";
	approvalCacheTargets?: (args: unknown) => readonly string[] | undefined;
	mcpReadOnlyHint?: boolean;
	strict?: boolean;
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: ((partial: OmpRegisteredToolResult) => void) | undefined,
		ctx: OmpExtensionContext,
	): Promise<OmpRegisteredToolResult>;
	renderCall?: (
		args: Record<string, unknown>,
		options: OmpToolRenderOptions,
		theme?: OmpToolRenderTheme,
	) => OmpExtensionRows | undefined;
	renderResult?: (
		result: OmpRegisteredToolResult,
		options: OmpToolRenderOptions,
		theme?: OmpToolRenderTheme,
		args?: Record<string, unknown>,
	) => OmpExtensionRows | undefined;
}

const SPINNER_FRAMES: readonly string[] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const COLLAPSED_PREVIEW_LINES = 3;
const EXPANDED_MAX_LINES = 24;

// ============================================================================
// Argument Parsing Helpers
// ============================================================================

function parseEffort(raw: unknown, fallback: Effort): Effort {
	if (typeof raw !== "string") return fallback;
	const lower = raw.trim().toLowerCase();
	if (lower === "low" || lower === "medium" || lower === "high" || lower === "xhigh") {
		return lower;
	}
	return fallback;
}

function parseStringArray(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	return raw
		.filter((item): item is string => typeof item === "string")
		.map(s => s.trim())
		.filter(s => s.length > 0);
}

function parseScope(raw: unknown): "both" | "codebase" | "web" {
	if (typeof raw !== "string") return "both";
	const lower = raw.trim().toLowerCase();
	if (lower === "codebase" || lower === "web" || lower === "both") {
		return lower;
	}
	return "both";
}

function parseTimeoutSeconds(raw: unknown): number | undefined {
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
		return undefined;
	}
	return raw;
}

function parseBooleanFlag(raw: unknown): boolean | undefined {
	return typeof raw === "boolean" ? raw : undefined;
}

function createProgressForwarder(
	onUpdate: ((partial: OmpRegisteredToolResult) => void) | undefined,
): ((event: CapabilityProgressEvent) => void) | undefined {
	if (!onUpdate) return undefined;
	return (event: CapabilityProgressEvent): void => {
		const prefix = event.toolTitle ? `[${event.phase}: ${event.toolTitle}]` : `[${event.phase}]`;
		const text = `${prefix} ${event.message}`.trim();
		onUpdate({
			content: [{ type: "text", text }],
			details: {
				phase: event.phase,
				...(event.toolTitle ? { toolTitle: event.toolTitle } : {}),
			},
		});
	};
}

// ============================================================================
// Zero-Dep TUI Row Rendering Helpers (`OmpExtensionRows`)
// ============================================================================

function isThemeLike(value: unknown): value is OmpToolRenderTheme {
	if (!value || typeof value !== "object") return false;
	const rec = value as Record<string, unknown>;
	return typeof rec.fg === "function" || typeof rec.bold === "function";
}

function resolveTheme(
	options: OmpToolRenderOptions | undefined,
	theme: OmpToolRenderTheme | undefined,
): OmpToolRenderTheme | undefined {
	if (theme) return theme;
	if (isThemeLike(options)) return options;
	return undefined;
}

/**
 * Strip ANSI CSI/OSC sequences and ASCII control bytes without control-char regexes.
 */
function sanitizePlainText(input: string, preserveNewlines = false): string {
	const safe = redactSecrets(input);
	let out = "";
	let i = 0;
	while (i < safe.length) {
		const code = safe.charCodeAt(i);
		// Skip ESC sequences (CSI `ESC [ ... final` or OSC `ESC ] ... BEL/ST`)
		if (code === 27) {
			const next = safe.charCodeAt(i + 1);
			if (next === 91) {
				i += 2;
				while (i < safe.length) {
					const ch = safe.charCodeAt(i);
					i += 1;
					if (ch >= 64 && ch <= 126) break;
				}
				continue;
			}
			if (next === 93) {
				i += 2;
				while (i < safe.length) {
					const ch = safe.charCodeAt(i);
					i += 1;
					if (ch === 7) break;
					if (ch === 27 && safe.charCodeAt(i) === 92) {
						i += 1;
						break;
					}
				}
				continue;
			}
			i += 1;
			continue;
		}
		if (code === 10 || code === 13) {
			if (preserveNewlines) {
				if (code === 13 && safe.charCodeAt(i + 1) === 10) {
					i += 1;
				}
				out += "\n";
			} else {
				out += " ";
			}
			i += 1;
			continue;
		}
		if (code === 9) {
			out += " ";
			i += 1;
			continue;
		}
		if (code < 32 || code === 127) {
			i += 1;
			continue;
		}
		out += safe[i] ?? "";
		i += 1;
	}
	return preserveNewlines ? out : out.replace(/\s+/g, " ").trim();
}

function clampWidth(width: number): number {
	return Math.max(8, Number.isFinite(width) ? Math.floor(width) : 80);
}

function truncatePlain(text: string, maxWidth: number): string {
	const limit = Math.max(1, maxWidth);
	if (text.length <= limit) return text;
	if (limit === 1) return "…";
	return `${text.slice(0, limit - 1)}…`;
}

function styleFg(theme: OmpToolRenderTheme | undefined, color: string, text: string): string {
	if (!text) return "";
	if (typeof theme?.fg === "function") {
		try {
			return theme.fg(color, text);
		} catch {
			return text;
		}
	}
	return text;
}

function styleBold(theme: OmpToolRenderTheme | undefined, text: string): string {
	if (!text) return "";
	if (typeof theme?.bold === "function") {
		try {
			return theme.bold(text);
		} catch {
			return text;
		}
	}
	return text;
}

function formatTwoToneRow(
	width: number,
	theme: OmpToolRenderTheme | undefined,
	head: string,
	headColor: string,
	tail: string,
	tailColor = "muted",
): string {
	const maxWidth = clampWidth(width);
	const cleanHead = sanitizePlainText(head, false);
	const cleanTail = sanitizePlainText(tail, false);
	if (!cleanTail) {
		return styleBold(theme, styleFg(theme, headColor, truncatePlain(cleanHead, maxWidth)));
	}
	if (cleanHead.length >= maxWidth) {
		return styleBold(theme, styleFg(theme, headColor, truncatePlain(cleanHead, maxWidth)));
	}
	const sep = " ";
	const remaining = maxWidth - cleanHead.length - sep.length;
	if (remaining <= 0) {
		return styleBold(theme, styleFg(theme, headColor, truncatePlain(cleanHead, maxWidth)));
	}
	const styledHead = styleBold(theme, styleFg(theme, headColor, cleanHead));
	const styledTail = styleFg(theme, tailColor, truncatePlain(cleanTail, remaining));
	return `${styledHead}${sep}${styledTail}`;
}

function wrapPlainLines(text: string, maxWidth: number, maxLines: number): { lines: string[]; truncated: boolean } {
	const safeWidth = Math.max(4, maxWidth);
	const rawLines = sanitizePlainText(text, true)
		.split("\n")
		.map(l => l.trimEnd());
	const wrapped: string[] = [];
	let truncated = false;

	for (const rawLine of rawLines) {
		if (wrapped.length >= maxLines) {
			truncated = true;
			break;
		}
		if (rawLine.length === 0) {
			if (wrapped.length > 0 && wrapped[wrapped.length - 1] !== "") {
				wrapped.push("");
			}
			continue;
		}
		let cursor = 0;
		while (cursor < rawLine.length) {
			if (wrapped.length >= maxLines) {
				truncated = true;
				break;
			}
			const slice = rawLine.slice(cursor, cursor + safeWidth);
			wrapped.push(slice);
			cursor += safeWidth;
		}
	}

	while (wrapped.length > 0 && wrapped[wrapped.length - 1] === "") {
		wrapped.pop();
	}
	return { lines: wrapped, truncated };
}

function formatByteSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatUsageSummary(usage: unknown): string | undefined {
	if (!usage || typeof usage !== "object") return undefined;
	const u = usage as Partial<MessageUsage>;
	const total = typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens) ? u.totalTokens : 0;
	if (total <= 0) return undefined;
	const parts: string[] = [`${total} tok`];
	if (typeof u.reasoningTokens === "number" && u.reasoningTokens > 0) {
		parts.push(`${u.reasoningTokens} thought`);
	}
	return parts.join(", ");
}

function buildCallRows(
	badge: string,
	summary: string,
	detailLine: string | undefined,
	options: OmpToolRenderOptions | undefined,
	theme: OmpToolRenderTheme | undefined,
): OmpExtensionRows {
	const resolvedTheme = resolveTheme(options, theme);
	const expanded = options?.expanded === true;
	return {
		isTranscriptBlockCompact: () => !expanded,
		render(width: number): readonly string[] {
			const maxWidth = clampWidth(width);
			const rows: string[] = [formatTwoToneRow(maxWidth, resolvedTheme, badge, "toolTitle", summary, "muted")];
			if (expanded && detailLine) {
				const cleanDetail = sanitizePlainText(detailLine, false);
				if (cleanDetail) {
					rows.push(styleFg(resolvedTheme, "dim", `  ${truncatePlain(cleanDetail, Math.max(4, maxWidth - 2))}`));
				}
			}
			return rows;
		},
	};
}

function buildResultRows(
	label: string,
	metaParts: readonly string[],
	result: OmpRegisteredToolResult,
	options: OmpToolRenderOptions | undefined,
	theme: OmpToolRenderTheme | undefined,
): OmpExtensionRows {
	const resolvedTheme = resolveTheme(options, theme);
	const expanded = options?.expanded === true;
	const isPartial = options?.isPartial === true;
	const spinnerIdx = Math.abs(Math.trunc(options?.spinnerFrame ?? 0)) % SPINNER_FRAMES.length;
	const spinner = SPINNER_FRAMES[spinnerIdx] ?? "⠋";
	const rawText = result.content.map(c => c.text).join("\n").trim();

	return {
		isTranscriptBlockCompact: () => !expanded,
		render(width: number): readonly string[] {
			const maxWidth = clampWidth(width);
			if (isPartial) {
				const liveMsg = sanitizePlainText(rawText || "Running…", false);
				return [formatTwoToneRow(maxWidth, resolvedTheme, `${spinner} ${label}`, "accent", liveMsg, "muted")];
			}

			const headerTail = metaParts.filter(Boolean).join(" · ");
			const rows: string[] = [
				formatTwoToneRow(maxWidth, resolvedTheme, `✓ ${label}`, "success", headerTail, "muted"),
			];

			if (rawText) {
				const maxBodyLines = expanded ? EXPANDED_MAX_LINES : COLLAPSED_PREVIEW_LINES;
				const { lines, truncated } = wrapPlainLines(rawText, Math.max(4, maxWidth - 2), maxBodyLines);
				for (const line of lines) {
					rows.push(line ? `  ${styleFg(resolvedTheme, "text", line)}` : "");
				}
				if (truncated) {
					rows.push(styleFg(resolvedTheme, "dim", truncatePlain("  … (expand to view more)", maxWidth)));
				}
			}

			return rows;
		},
	};
}

// ============================================================================
// Tool Definitions & Registration
// ============================================================================

export function buildAgyToolDefinitions(
	capabilities: AntigravityCapabilitiesService,
): OmpRegisteredToolDefinition[] {
	return [
		{
			name: "antigravity_inspect_media",
			label: "Antigravity Media",
			description:
				"Inspect local audio (.mp3, .wav, .ogg, .opus, .m4a, .flac, .aac), video (.mp4, .mov, .mkv, .webm, .ogv, .avi), PDF, or image files using Google Antigravity's native multimodal reader (read-only). Useful for models without native audio/video/vision support.",
			loadMode: "discoverable",
			approval: "read",
			approvalCacheTargets: (args: unknown): readonly string[] | undefined => {
				if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
				const rec = args as Record<string, unknown>;
				const rawPaths = parseStringArray(rec.paths);
				if (rawPaths.length === 0) return undefined;
				const normalized = Array.from(new Set(rawPaths.map(p => path.resolve(p))));
				return normalized.length > 0 ? normalized : undefined;
			},
			mcpReadOnlyHint: true,
			strict: false,
			parameters: {
				type: "object",
				properties: {
					paths: {
						type: "array",
						items: { type: "string" },
						minItems: 1,
						maxItems: 8,
						description: "Local file path(s) to audio, video, PDF, or image files to inspect.",
					},
					prompt: {
						type: "string",
						description:
							"Question or extraction instructions (e.g. transcribe audio, describe video timeline, extract table from PDF).",
					},
					effort: {
						type: "string",
						enum: ["low", "medium", "high", "xhigh"],
						description: "Reasoning effort (default: medium).",
					},
					timeout_seconds: {
						type: "number",
						minimum: 5,
						maximum: 1800,
						description: "Optional turn timeout in seconds (paused during interactive prompts).",
					},
				},
				required: ["paths"],
				additionalProperties: false,
			},
			async execute(_toolCallId, params, signal, onUpdate, ctx) {
				const paths = parseStringArray(params.paths);
				const prompt = typeof params.prompt === "string" ? params.prompt : undefined;
				const effort = parseEffort(params.effort, "medium");
				const timeoutSeconds = parseTimeoutSeconds(params.timeout_seconds);
				const sessionId = ctx?.sessionManager?.getSessionId?.();
				const result = await capabilities.inspectMedia({
					paths,
					prompt,
					effort,
					cwd: ctx?.cwd,
					sessionId,
					timeoutSeconds,
					onProgress: createProgressForwarder(onUpdate),
					signal,
				});
				return {
					content: [{ type: "text", text: result.text || "(no media summary returned)" }],
					details: {
						files: result.files,
						fileDetails: result.fileDetails,
						model: result.model,
						profileId: result.profileId,
						usage: result.usage,
					},
				};
			},
			renderCall(args, options, theme) {
				const rawPaths = parseStringArray(args.paths);
				const fileNames = rawPaths.map(p => path.basename(p));
				const effort = parseEffort(args.effort, "medium");
				const summary =
					fileNames.length > 0
						? `${fileNames.slice(0, 3).join(", ")}${fileNames.length > 3 ? ` (+${fileNames.length - 3})` : ""} [${effort}]`
						: `[${effort}]`;
				const detail = typeof args.prompt === "string" && args.prompt.trim() ? args.prompt.trim() : undefined;
				return buildCallRows("Antigravity Media", summary, detail, options, theme);
			},
			renderResult(result, options, theme) {
				const details = result.details ?? {};
				const fileDetails = Array.isArray(details.fileDetails)
					? (details.fileDetails as InspectMediaFileDetail[])
					: [];
				const meta: string[] = [];
				if (fileDetails.length > 0) {
					const items = fileDetails.slice(0, 2).map(d => {
						const parts = [d.mediaKind, formatByteSize(d.sizeBytes)];
						if (d.dimensions) parts.push(d.dimensions);
						return `${path.basename(d.path)} (${parts.join(" ")})`;
					});
					meta.push(
						`${items.join(", ")}${fileDetails.length > 2 ? ` +${fileDetails.length - 2}` : ""}`,
					);
				} else if (Array.isArray(details.files)) {
					meta.push(`${details.files.length} file${details.files.length === 1 ? "" : "s"}`);
				}
				if (typeof details.profileId === "string") meta.push(details.profileId);
				const usageStr = formatUsageSummary(details.usage);
				if (usageStr) meta.push(usageStr);
				return buildResultRows("Antigravity Media", meta, result, options, theme);
			},
		},
		{
			name: "antigravity_research",
			label: "Antigravity Research",
			description:
				"Delegate read-only codebase and/or web research to Google Antigravity's isolated `research` subagent (never modifies files). Returns a concise evidence-backed summary with paths and URLs.",
			loadMode: "discoverable",
			approval: "read",
			mcpReadOnlyHint: true,
			strict: false,
			parameters: {
				type: "object",
				properties: {
					query: {
						type: "string",
						description: "Research question or investigation brief.",
					},
					scope: {
						type: "string",
						enum: ["both", "codebase", "web"],
						description: "Where to investigate: codebase, web, or both (default: both).",
					},
					effort: {
						type: "string",
						enum: ["low", "medium", "high", "xhigh"],
						description: "Reasoning effort (default: medium).",
					},
					extra_directories: {
						type: "array",
						items: { type: "string" },
						description: "Optional additional directories outside cwd for read-only codebase inspection.",
					},
					timeout_seconds: {
						type: "number",
						minimum: 5,
						maximum: 1800,
						description: "Optional turn timeout in seconds (paused during interactive prompts).",
					},
				},
				required: ["query"],
				additionalProperties: false,
			},
			async execute(_toolCallId, params, signal, onUpdate, ctx) {
				const query = typeof params.query === "string" ? params.query : "";
				const scope = parseScope(params.scope);
				const effort = parseEffort(params.effort, "medium");
				const extraDirectories = parseStringArray(params.extra_directories);
				const timeoutSeconds = parseTimeoutSeconds(params.timeout_seconds);
				const sessionId = ctx?.sessionManager?.getSessionId?.();
				const result = await capabilities.runResearch({
					query,
					scope,
					effort,
					cwd: ctx?.cwd,
					...(extraDirectories.length > 0 ? { extraDirectories } : {}),
					sessionId,
					timeoutSeconds,
					onProgress: createProgressForwarder(onUpdate),
					signal,
				});
				return {
					content: [{ type: "text", text: result.text || "(no research summary returned)" }],
					details: {
						scope: result.scope,
						model: result.model,
						profileId: result.profileId,
						usage: result.usage,
					},
				};
			},
			renderCall(args, options, theme) {
				const scope = parseScope(args.scope);
				const effort = parseEffort(args.effort, "medium");
				const query = typeof args.query === "string" ? args.query.trim() : "";
				const extraDirs = parseStringArray(args.extra_directories);
				const summary = `[${scope}/${effort}] ${query}`.trim();
				const detail = extraDirs.length > 0 ? `extra_directories: ${extraDirs.join(", ")}` : undefined;
				return buildCallRows("Antigravity Research", summary, detail, options, theme);
			},
			renderResult(result, options, theme) {
				const details = result.details ?? {};
				const meta: string[] = [];
				if (typeof details.scope === "string") meta.push(details.scope);
				if (typeof details.profileId === "string") meta.push(details.profileId);
				const usageStr = formatUsageSummary(details.usage);
				if (usageStr) meta.push(usageStr);
				return buildResultRows("Antigravity Research", meta, result, options, theme);
			},
		},
		{
			name: "antigravity_workflow",
			label: "Antigravity Workflow",
			description:
				"Orchestrate parallel or staged multi-agent work using Google Antigravity's bundled Python `run_workflow` tool and return the aggregated result.",
			loadMode: "discoverable",
			approval: "exec",
			strict: false,
			parameters: {
				type: "object",
				properties: {
					goal: {
						type: "string",
						description: "Workflow goal describing the fan-out or staged subagent pipeline to run.",
					},
					effort: {
						type: "string",
						enum: ["low", "medium", "high", "xhigh"],
						description: "Reasoning effort (default: medium).",
					},
					extra_directories: {
						type: "array",
						items: { type: "string" },
						description: "Optional additional directories outside cwd accessible to the workflow.",
					},
					timeout_seconds: {
						type: "number",
						minimum: 5,
						maximum: 1800,
						description: "Optional turn timeout in seconds (paused during interactive prompts).",
					},
				},
				required: ["goal"],
				additionalProperties: false,
			},
			async execute(_toolCallId, params, signal, onUpdate, ctx) {
				const goal = typeof params.goal === "string" ? params.goal : "";
				const effort = parseEffort(params.effort, "medium");
				const extraDirectories = parseStringArray(params.extra_directories);
				const timeoutSeconds = parseTimeoutSeconds(params.timeout_seconds);
				const sessionId = ctx?.sessionManager?.getSessionId?.();
				const result = await capabilities.runWorkflow({
					goal,
					effort,
					cwd: ctx?.cwd,
					...(extraDirectories.length > 0 ? { extraDirectories } : {}),
					sessionId,
					timeoutSeconds,
					onProgress: createProgressForwarder(onUpdate),
					signal,
				});
				return {
					content: [{ type: "text", text: result.text || "(no workflow result returned)" }],
					details: {
						model: result.model,
						profileId: result.profileId,
						usage: result.usage,
					},
				};
			},
			renderCall(args, options, theme) {
				const effort = parseEffort(args.effort, "medium");
				const goal = typeof args.goal === "string" ? args.goal.trim() : "";
				const extraDirs = parseStringArray(args.extra_directories);
				const summary = `[${effort}] ${goal}`.trim();
				const detail = extraDirs.length > 0 ? `extra_directories: ${extraDirs.join(", ")}` : undefined;
				return buildCallRows("Antigravity Workflow", summary, detail, options, theme);
			},
			renderResult(result, options, theme) {
				const details = result.details ?? {};
				const meta: string[] = [];
				if (typeof details.profileId === "string") meta.push(details.profileId);
				if (typeof details.model === "string") meta.push(details.model);
				const usageStr = formatUsageSummary(details.usage);
				if (usageStr) meta.push(usageStr);
				return buildResultRows("Antigravity Workflow", meta, result, options, theme);
			},
		},
		{
			name: "antigravity_browser",
			label: "Antigravity Browser",
			description:
				"Delegate external web browsing and live page verification to Google Antigravity's native `/browser` subagent (strictly fail-closed in headless mode; forwards permission/elicitation prompts interactively; never solves or bypasses CAPTCHAs or anti-bot challenges). Prefer `operar-janela-electron-dev-nxt` (`nxt-janela`) for NXT Electron UI/app/Design System development; use `antigravity_browser` for external web browsing/verification from models without a native browser.",
			loadMode: "discoverable",
			approval: "exec",
			strict: false,
			parameters: {
				type: "object",
				properties: {
					task: {
						type: "string",
						description: "External web browsing, navigation, or verification task to perform.",
					},
					url: {
						type: "string",
						description: "Optional starting http:// or https:// URL.",
					},
					effort: {
						type: "string",
						enum: ["low", "medium", "high", "xhigh"],
						description: "Reasoning effort (default: medium).",
					},
					keep_artifacts: {
						type: "boolean",
						description:
							"Keep ephemeral browser recordings/screenshots inside the session brain directory instead of auto-cleaning them (default: false).",
					},
					timeout_seconds: {
						type: "number",
						minimum: 5,
						maximum: 1800,
						description: "Optional turn timeout in seconds (paused during interactive prompts).",
					},
				},
				required: ["task"],
				additionalProperties: false,
			},
			async execute(_toolCallId, params, signal, onUpdate, ctx) {
				const task = typeof params.task === "string" ? params.task : "";
				const url = typeof params.url === "string" && params.url.trim() ? params.url.trim() : undefined;
				const effort = parseEffort(params.effort, "medium");
				const keepArtifacts = parseBooleanFlag(params.keep_artifacts);
				const timeoutSeconds = parseTimeoutSeconds(params.timeout_seconds);
				const sessionId = ctx?.sessionManager?.getSessionId?.();
				const result = await capabilities.runBrowser({
					task,
					url,
					effort,
					cwd: ctx?.cwd,
					sessionId,
					keepArtifacts,
					timeoutSeconds,
					onProgress: createProgressForwarder(onUpdate),
					signal,
				});
				return {
					content: [{ type: "text", text: result.text || "(no browser result returned)" }],
					details: {
						...(result.url ? { url: result.url } : {}),
						artifacts: result.artifacts,
						artifactsCleaned: result.artifactsCleaned,
						model: result.model,
						profileId: result.profileId,
						usage: result.usage,
					},
				};
			},
			renderCall(args, options, theme) {
				const effort = parseEffort(args.effort, "medium");
				const url = typeof args.url === "string" && args.url.trim() ? args.url.trim() : "";
				const task = typeof args.task === "string" ? args.task.trim() : "";
				const summary = url ? `[${effort}] ${url}` : `[${effort}] ${task}`;
				const detail = url && task ? task : undefined;
				return buildCallRows("Antigravity Browser", summary, detail, options, theme);
			},
			renderResult(result, options, theme) {
				const details = result.details ?? {};
				const meta: string[] = [];
				if (typeof details.url === "string") meta.push(details.url);
				if (typeof details.profileId === "string") meta.push(details.profileId);
				if (typeof details.artifactsCleaned === "number" && details.artifactsCleaned > 0) {
					meta.push(`cleaned ${details.artifactsCleaned} artifact${details.artifactsCleaned === 1 ? "" : "s"}`);
				} else if (Array.isArray(details.artifacts) && details.artifacts.length > 0) {
					meta.push(`${details.artifacts.length} kept`);
				}
				const usageStr = formatUsageSummary(details.usage);
				if (usageStr) meta.push(usageStr);
				return buildResultRows("Antigravity Browser", meta, result, options, theme);
			},
		},
	];
}

export function registerAgyTools(
	pi: OmpExtensionApi,
	capabilities: AntigravityCapabilitiesService,
): void {
	if (typeof pi.registerTool !== "function") {
		return;
	}
	for (const tool of buildAgyToolDefinitions(capabilities)) {
		pi.registerTool(tool);
	}
}
