/**
 * Universal OMP discoverable tools delegating to `agy`'s native capabilities:
 * - `antigravity_inspect_media`: inspect local audio, video, PDF, and image files
 * - `antigravity_research`: deep read-only codebase/web research via `agy` `research`
 * - `antigravity_workflow`: parallel/staged multi-agent orchestration via `run_workflow`
 *
 * Strictly zero external dependencies (plain JSON Schema parameters).
 * Excluded from `agy`'s additive MCP bridge (`BRIDGE_DELEGATION_TOOLS`) to
 * prevent `agy -> omp -> agy` self-recursion when `antigravity-native` is active.
 */

import type { AntigravityCapabilitiesService } from "../core/capabilities.ts";
import type { Effort, TextContent } from "../core/types.ts";
import type { OmpExtensionApi, OmpExtensionContext } from "./omp-antigravity-acp.ts";

export interface OmpRegisteredToolResult {
	content: TextContent[];
	details?: Record<string, unknown>;
}

export interface OmpRegisteredToolDefinition {
	name: string;
	label: string;
	description: string;
	parameters: Record<string, unknown>;
	loadMode?: "discoverable" | "essential";
	approval?: "read" | "write" | "exec";
	mcpReadOnlyHint?: boolean;
	strict?: boolean;
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: ((partial: OmpRegisteredToolResult) => void) | undefined,
		ctx: OmpExtensionContext,
	): Promise<OmpRegisteredToolResult>;
}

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

export function buildAgyToolDefinitions(
	capabilities: AntigravityCapabilitiesService,
): OmpRegisteredToolDefinition[] {
	return [
		{
			name: "antigravity_inspect_media",
			label: "Antigravity Media",
			description:
				"Inspect local audio (.mp3, .wav, .ogg, .opus, .m4a, .flac), video (.mp4, .mov, .mkv, .webm, .ogv), PDF, or image files using Google Antigravity's native multimodal reader (read-only). Useful for models without native audio/video/vision support.",
			loadMode: "discoverable",
			approval: "read",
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
						enum: ["low", "medium", "high"],
						description: "Reasoning effort (default: medium).",
					},
				},
				required: ["paths"],
				additionalProperties: false,
			},
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				const paths = parseStringArray(params.paths);
				const prompt = typeof params.prompt === "string" ? params.prompt : undefined;
				const effort = parseEffort(params.effort, "medium");
				const result = await capabilities.inspectMedia({
					paths,
					prompt,
					effort,
					cwd: ctx?.cwd,
					signal,
				});
				return {
					content: [{ type: "text", text: result.text || "(no media summary returned)" }],
					details: {
						files: result.files,
						model: result.model,
						profileId: result.profileId,
						usage: result.usage,
					},
				};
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
						enum: ["low", "medium", "high"],
						description: "Reasoning effort (default: medium).",
					},
				},
				required: ["query"],
				additionalProperties: false,
			},
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				const query = typeof params.query === "string" ? params.query : "";
				const scope = parseScope(params.scope);
				const effort = parseEffort(params.effort, "medium");
				const result = await capabilities.runResearch({
					query,
					scope,
					effort,
					cwd: ctx?.cwd,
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
						enum: ["low", "medium", "high"],
						description: "Reasoning effort (default: medium).",
					},
				},
				required: ["goal"],
				additionalProperties: false,
			},
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				const goal = typeof params.goal === "string" ? params.goal : "";
				const effort = parseEffort(params.effort, "medium");
				const result = await capabilities.runWorkflow({
					goal,
					effort,
					cwd: ctx?.cwd,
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
