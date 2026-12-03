/**
 * Universal Antigravity ACP capability bridge for all OMP models & sessions.
 *
 * Exposes `agy`'s native capabilities across every provider/model in OMP
 * (Codex, Claude, Kimi, local models, etc.) without modifying the `omp` binary
 * and in strict compliance with Google Antigravity ToS §6:
 *
 * 1. Native OMP `@image` / `generate_image` provider hook -> `agy` `image-generator` subagent.
 * 2. Native OMP `@web` / `web_search` provider hook -> `agy` `search_web` tool.
 * 3. Discoverable OMP tools (`antigravity_inspect_media`, `antigravity_research`,
 *    `antigravity_workflow`) -> `agy` native multimodal `read_file` (audio/video/PDF/image),
 *    `research` subagent, and bundled Python `run_workflow`.
 *
 * All capability turns run as ephemeral, non-persisted ACP sessions (`mcpServers: []`,
 * zero `sessions.json` / `router-state.json` pollution) routed through `AccountRouter`
 * and `AcpHostPool` with strict per-capability fail-closed permission gates.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AcpSessionHandlers } from "./acp-client.ts";
import type { AcpHostAcquireParams, AppliedSessionConfigResult, DesiredSessionConfig } from "./acp-host-pool.ts";
import {
	classifyAgyError,
	detectDeceptiveEndTurnNotice,
	redactSecrets,
	SystemMessageStreamSanitizer,
} from "./compliance.ts";
import type {
	AccountProfile,
	AcpPermissionRequest,
	AcpPermissionResponse,
	AcpPromptContentBlock,
	AcpPromptResult,
	AcpSessionInfo,
	AcpSessionUpdate,
	AcpTurnUsage,
	AgySessionMode,
	BridgeLogger,
	ClassifiedError,
	Clock,
	Effort,
	MessageUsage,
	ModelFamily,
	OmpGeneratedImage,
	OmpImageGenerationOptions,
	OmpImageGenerationRequest,
	OmpImageGenerationResult,
	OmpModel,
	OmpSearchCitation,
	OmpSearchParams,
	OmpSearchResponse,
	OmpSearchSource,
	ProviderModelConfig,
	RouteOutcome,
	RouteRequest,
} from "./types.ts";

// ============================================================================
// Constants & Catalog Capability Models
// ============================================================================

export const IMAGE_GENERATOR_BASE_MODEL_ID = "antigravity-image-generator";
export const WEB_SEARCH_CATALOG_MODEL_ID = "google";

/**
 * Custom OMP tools registered by this extension that delegate to `agy acp`.
 * Excluded from `agy`'s additive MCP bridge (`filterAdditiveOmpTools`) so
 * `antigravity-native` sessions never recurse back through OMP into `agy`.
 */
export const BRIDGE_DELEGATION_TOOLS: ReadonlySet<string> = new Set([
	"antigravity_inspect_media",
	"antigravity_research",
	"antigravity_workflow",
]);

const DEFAULT_CAPABILITY_MODEL_SLUG = "gemini-4-hydrogen";
const DEFAULT_RESEARCH_MODEL_SLUG = "gemini-4-carbon";
const DEFAULT_CAPABILITY_TIMEOUT_MS = 3 * 60_000;
const DEFAULT_SEARCH_TIMEOUT_MS = 60_000;
const MAX_MEDIA_FILES = 8;
const MAX_MEDIA_FILE_BYTES = 50 * 1024 * 1024;
const MAX_GENERATED_IMAGE_BYTES = 35 * 1024 * 1024;
const MAX_SEARCH_RESULTS = 20;
const DEFAULT_SEARCH_RESULTS = 8;
const DEFAULT_CLOCK: Clock = { now: () => Date.now() };

const SUPPORTED_MEDIA_EXTENSIONS: ReadonlySet<string> = new Set([
	// Audio
	".mp3",
	".wav",
	".ogg",
	".opus",
	".m4a",
	".flac",
	".aac",
	// Video
	".mp4",
	".mov",
	".mkv",
	".webm",
	".ogv",
	".avi",
	// Document
	".pdf",
	// Image
	".png",
	".jpg",
	".jpeg",
	".webp",
	".gif",
]);

const IMAGE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

const ZERO_COST = Object.freeze({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
});

export function getImageCapabilityModelId(testModelTag = false): string {
	return testModelTag ? `${IMAGE_GENERATOR_BASE_MODEL_ID}-teste` : IMAGE_GENERATOR_BASE_MODEL_ID;
}

/**
 * Build non-chat capability model rows for `pi.registerProvider`:
 * - `kind: "image"` on `api: "google-generative-ai"` -> powers OMP `@image` / `generate_image`
 *   via `ProviderConfig.generateImage` hook (never hits HTTP directly).
 * - `kind: "search"` on `api: "web-search"` with `id: "google"` -> powers OMP `@web` / `web_search`
 *   via `ProviderConfig.webSearch` hook (never clutters chat model picker).
 */
export function buildCapabilityModels(testModelTag = false): ProviderModelConfig[] {
	const imageId = getImageCapabilityModelId(testModelTag);
	const imageName = testModelTag
		? "🧪 Antigravity Image Generator [teste]"
		: "Antigravity Image Generator";
	const searchName = testModelTag
		? "🧪 Antigravity Web Search [teste]"
		: "Antigravity Web Search";

	return [
		{
			id: imageId,
			name: imageName,
			api: "google-generative-ai",
			kind: "image",
			reasoning: false,
			input: ["text", "image"],
			cost: { ...ZERO_COST },
			contextWindow: 1_048_576,
			maxTokens: 65_536,
		},
		{
			id: WEB_SEARCH_CATALOG_MODEL_ID,
			name: searchName,
			api: "web-search",
			kind: "search",
			reasoning: false,
			input: ["text"],
			cost: { ...ZERO_COST },
			contextWindow: 1_048_576,
			maxTokens: 65_536,
		},
	];
}

// ============================================================================
// Structural Dependency Interfaces
// ============================================================================

export interface CapabilitiesAcpClientLike {
	sessionNew(params: {
		cwd: string;
		mcpServers?: Array<{ type: "http"; name: string; url: string }>;
		additionalDirectories?: string[];
	}): Promise<AcpSessionInfo>;
	sessionPrompt(params: {
		sessionId: string;
		prompt: AcpPromptContentBlock[];
		signal?: AbortSignal;
	}): Promise<AcpPromptResult>;
	sessionCancel(sessionId: string): Promise<void>;
}

export interface CapabilitiesHostLeaseLike {
	client: CapabilitiesAcpClientLike;
	profileId: string;
	bindSession(agySessionId: string, handlers?: AcpSessionHandlers): () => void;
	release(): void;
}

export interface CapabilitiesHostPoolLike {
	acquire(params: AcpHostAcquireParams): Promise<CapabilitiesHostLeaseLike>;
	applySessionConfig(
		client: CapabilitiesAcpClientLike,
		session: AcpSessionInfo,
		desired: DesiredSessionConfig,
	): Promise<AppliedSessionConfigResult>;
}

export interface CapabilitiesAccountRouterLike {
	selectProfile(request: RouteRequest): Promise<RouteOutcome>;
	recordSuccess(profileId: string, family: ModelFamily, modelId?: string): void;
	recordError(profileId: string, error: ClassifiedError, family: ModelFamily, modelId?: string): void;
}

export interface CapabilitiesProfileStoreLike {
	buildAgyRuntimeEnv?(profile: AccountProfile): {
		args: string[];
		env: Record<string, string | undefined>;
	};
}

export interface AntigravityCapabilitiesOptions {
	accountRouter: CapabilitiesAccountRouterLike;
	hostPool: CapabilitiesHostPoolLike;
	profileStore?: CapabilitiesProfileStoreLike;
	defaultCwd?: () => string;
	onInteractivePermissionRequest?: (
		req: AcpPermissionRequest,
		ctx: { sessionId: string; profileId: string },
	) => Promise<AcpPermissionResponse>;
	clock?: Clock;
	logger?: BridgeLogger;
	imageModelSlug?: string;
	searchModelSlug?: string;
	mediaModelSlug?: string;
	researchModelSlug?: string;
	workflowModelSlug?: string;
}

export interface CapabilityToolRecord {
	toolCallId: string;
	title: string;
	status?: string;
	output?: string;
	rawOutput?: unknown;
	locations: string[];
}

export interface InspectMediaParams {
	paths: string[];
	prompt?: string;
	effort?: Effort;
	cwd?: string;
	signal?: AbortSignal;
}

export interface InspectMediaResult {
	text: string;
	files: string[];
	model: string;
	profileId: string;
	usage: MessageUsage;
}

export interface RunResearchParams {
	query: string;
	scope?: "both" | "codebase" | "web";
	effort?: Effort;
	cwd?: string;
	extraDirectories?: string[];
	signal?: AbortSignal;
}

export interface RunResearchResult {
	text: string;
	scope: "both" | "codebase" | "web";
	model: string;
	profileId: string;
	usage: MessageUsage;
}

export interface RunWorkflowParams {
	goal: string;
	effort?: Effort;
	cwd?: string;
	extraDirectories?: string[];
	signal?: AbortSignal;
}

export interface RunWorkflowResult {
	text: string;
	model: string;
	profileId: string;
	usage: MessageUsage;
}

// ============================================================================
// Pure Parsing, Format Detection & Validation Helpers
// ============================================================================

export function buildZeroCostUsage(turnUsage?: AcpTurnUsage): MessageUsage {
	const input = turnUsage?.inputTokens ?? 0;
	const output = turnUsage?.outputTokens ?? 0;
	const cacheRead = turnUsage?.cachedReadTokens ?? 0;
	const cacheWrite = turnUsage?.cachedWriteTokens ?? 0;
	const totalTokens = turnUsage?.totalTokens ?? input + output + cacheRead + cacheWrite;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
	};
}

function readUint16BE(buf: Uint8Array, offset: number): number {
	return ((buf[offset] ?? 0) << 8) | (buf[offset + 1] ?? 0);
}

function readUint16LE(buf: Uint8Array, offset: number): number {
	return (buf[offset] ?? 0) | ((buf[offset + 1] ?? 0) << 8);
}

function readUint32BE(buf: Uint8Array, offset: number): number {
	return (
		(((buf[offset] ?? 0) << 24) >>> 0) +
		((buf[offset + 1] ?? 0) << 16) +
		((buf[offset + 2] ?? 0) << 8) +
		(buf[offset + 3] ?? 0)
	);
}

function parseJpegDimensions(bytes: Uint8Array): string | undefined {
	let offset = 2;
	while (offset + 4 < bytes.length) {
		if (bytes[offset] !== 0xff) break;
		while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
		if (offset >= bytes.length) break;
		const marker = bytes[offset] ?? 0;
		offset += 1;
		// Standalone markers without length
		if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
			continue;
		}
		if (offset + 2 > bytes.length) break;
		const segLen = readUint16BE(bytes, offset);
		if (segLen < 2 || offset + segLen > bytes.length) break;
		// SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
		const isSof =
			(marker >= 0xc0 && marker <= 0xc3) ||
			(marker >= 0xc5 && marker <= 0xc7) ||
			(marker >= 0xc9 && marker <= 0xcb) ||
			(marker >= 0xcd && marker <= 0xcf);
		if (isSof && offset + 7 <= bytes.length) {
			const height = readUint16BE(bytes, offset + 3);
			const width = readUint16BE(bytes, offset + 5);
			if (width > 0 && height > 0) return `${width}x${height}`;
		}
		offset += segLen;
	}
	return undefined;
}

function parseWebpDimensions(bytes: Uint8Array): string | undefined {
	if (bytes.length < 30) return undefined;
	const chunk = String.fromCharCode(bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0);
	if (chunk === "VP8X" && bytes.length >= 30) {
		const w = 1 + ((bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16));
		const h = 1 + ((bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16));
		if (w > 0 && h > 0) return `${w}x${h}`;
	} else if (chunk === "VP8 " && bytes.length >= 30) {
		const w = readUint16LE(bytes, 26) & 0x3fff;
		const h = readUint16LE(bytes, 28) & 0x3fff;
		if (w > 0 && h > 0) return `${w}x${h}`;
	} else if (chunk === "VP8L" && bytes.length >= 25) {
		const bits =
			(bytes[21] ?? 0) |
			((bytes[22] ?? 0) << 8) |
			((bytes[23] ?? 0) << 16) |
			((bytes[24] ?? 0) << 24);
		const w = (bits & 0x3fff) + 1;
		const h = ((bits >>> 14) & 0x3fff) + 1;
		if (w > 0 && h > 0) return `${w}x${h}`;
	}
	return undefined;
}

/**
 * Detect image MIME type and dimensions purely from file header magic bytes.
 */
export function detectImageFormatAndSize(bytes: Uint8Array): { mimeType: string; size?: string } | undefined {
	if (bytes.length < 12) return undefined;

	// PNG: 89 50 4E 47 0D 0A 1A 0A
	if (
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		let size: string | undefined;
		if (bytes.length >= 24) {
			const w = readUint32BE(bytes, 16);
			const h = readUint32BE(bytes, 20);
			if (w > 0 && h > 0) size = `${w}x${h}`;
		}
		return { mimeType: "image/png", ...(size ? { size } : {}) };
	}

	// JPEG: FF D8 FF
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		const size = parseJpegDimensions(bytes);
		return { mimeType: "image/jpeg", ...(size ? { size } : {}) };
	}

	// WebP: RIFF....WEBP
	if (
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		const size = parseWebpDimensions(bytes);
		return { mimeType: "image/webp", ...(size ? { size } : {}) };
	}

	// GIF: GIF87a / GIF89a
	if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
		const w = readUint16LE(bytes, 6);
		const h = readUint16LE(bytes, 8);
		const size = w > 0 && h > 0 ? `${w}x${h}` : undefined;
		return { mimeType: "image/gif", ...(size ? { size } : {}) };
	}

	return undefined;
}

function extensionForMime(mimeType: string): string {
	const lower = mimeType.toLowerCase();
	if (lower.includes("jpeg") || lower.includes("jpg")) return ".jpg";
	if (lower.includes("webp")) return ".webp";
	if (lower.includes("gif")) return ".gif";
	return ".png";
}

function normalizeCandidateImagePath(raw: string): string | undefined {
	let cleaned = raw.trim().replace(/^['"`(<[]+/, "").replace(/['"`)\]>.,;:!?]+$/, "");
	if (!cleaned) return undefined;
	if (cleaned.startsWith("file://")) {
		try {
			cleaned = decodeURIComponent(new URL(cleaned).pathname);
		} catch {
			cleaned = cleaned.replace(/^file:\/\//, "");
		}
	}
	if (!path.isAbsolute(cleaned)) return undefined;
	const ext = path.extname(cleaned).toLowerCase();
	if (!IMAGE_FILE_EXTENSIONS.has(ext)) return undefined;
	return path.resolve(cleaned);
}

function extractImagePathsFromText(text: string): string[] {
	const found: string[] = [];
	const seen = new Set<string>();

	const add = (candidate: string): void => {
		const norm = normalizeCandidateImagePath(candidate);
		if (norm && !seen.has(norm)) {
			seen.add(norm);
			found.push(norm);
		}
	};

	// 1. file:/// URIs (strip matched URIs before scanning bare POSIX paths to avoid raw %20 duplicates)
	const fileUriRe = /file:\/\/\/[^\s"'`<>)\]]+\.(?:png|jpe?g|webp|gif)/gi;
	const withoutFileUris = text.replace(fileUriRe, match => {
		add(match);
		return " ";
	});

	// 2. Absolute POSIX paths (also matches inside backticks/brackets/quotes)
	const absPathRe = /(?:^|[\s"'`([{:;,=])(\/(?:[^\s"'`<>)\]\n])+?\.(?:png|jpe?g|webp|gif))/gi;
	for (const match of withoutFileUris.matchAll(absPathRe)) {
		if (match[1]) add(match[1]);
	}

	return found;
}

/**
 * Extract unique candidate image paths from assistant text and ACP tool updates.
 */
export function extractImagePathsFromTurn(
	text: string,
	toolUpdates: readonly CapabilityToolRecord[],
	excludePaths: ReadonlySet<string> = new Set(),
): string[] {
	const results: string[] = [];
	const seen = new Set<string>();

	const pushIfAllowed = (candidate: string | undefined): void => {
		if (!candidate) return;
		const norm = normalizeCandidateImagePath(candidate);
		if (!norm || excludePaths.has(norm) || seen.has(norm)) return;
		seen.add(norm);
		results.push(norm);
	};

	// Assistant text first (typically lists the final chosen artifact path(s))
	for (const p of extractImagePathsFromText(text)) {
		pushIfAllowed(p);
	}

	// Tool call locations and serialized outputs next
	for (const rec of toolUpdates) {
		for (const loc of rec.locations) {
			pushIfAllowed(loc);
		}
		if (rec.output) {
			for (const p of extractImagePathsFromText(rec.output)) {
				pushIfAllowed(p);
			}
		}
		if (rec.rawOutput !== undefined) {
			const serialized = typeof rec.rawOutput === "string" ? rec.rawOutput : safeJsonStringify(rec.rawOutput);
			if (serialized) {
				for (const p of extractImagePathsFromText(serialized)) {
					pushIfAllowed(p);
				}
			}
		}
	}

	return results;
}

export function scanDirectoryForRecentImages(
	dir: string,
	sinceMs: number,
	excludePaths: ReadonlySet<string> = new Set(),
): string[] {
	if (!dir || !fs.existsSync(dir)) return [];
	const candidates: Array<{ filePath: string; mtimeMs: number }> = [];
	try {
		const entries = fs.readdirSync(dir, { withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			const ext = path.extname(entry.name).toLowerCase();
			if (!IMAGE_FILE_EXTENSIONS.has(ext)) continue;
			const full = path.resolve(dir, entry.name);
			if (excludePaths.has(full)) continue;
			try {
				const st = fs.statSync(full);
				if (st.size > 0 && st.mtimeMs >= sinceMs - 2_000) {
					candidates.push({ filePath: full, mtimeMs: st.mtimeMs });
				}
			} catch {
				// Ignore transient/vanished files.
			}
		}
	} catch {
		return [];
	}
	candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return candidates.map(c => c.filePath);
}

function safeJsonStringify(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return "";
	}
}

function isSafeHttpUrl(raw: string): string | undefined {
	const trimmed = raw.trim().replace(/[).,;:!?\]>]+$/, "");
	if (!trimmed) return undefined;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		return parsed.href;
	} catch {
		return undefined;
	}
}

function extractFirstJsonObject(text: string): Record<string, unknown> | undefined {
	// 1. Prefer fenced ```json ... ``` blocks
	const fenceRe = /```(?:json)?\s*\n?([\s\S]*?)```/gi;
	for (const match of text.matchAll(fenceRe)) {
		const body = match[1]?.trim();
		if (!body) continue;
		try {
			const parsed = JSON.parse(body) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
			// Keep scanning.
		}
	}

	// 2. Bare JSON object
	const firstBrace = text.indexOf("{");
	const lastBrace = text.lastIndexOf("}");
	if (firstBrace >= 0 && lastBrace > firstBrace) {
		const slice = text.slice(firstBrace, lastBrace + 1);
		try {
			const parsed = JSON.parse(slice) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
			// Fall back to markdown/URL extraction.
		}
	}

	return undefined;
}

/**
 * Parse structured or free-form web search results from an ACP turn into OMP's
 * `SearchResponse` fields (`answer`, `sources`, `citations`, `searchQueries`).
 */
export function parseWebSearchTurnOutput(
	text: string,
	toolUpdates: readonly CapabilityToolRecord[],
	limit: number = DEFAULT_SEARCH_RESULTS,
): {
	answer: string;
	sources: OmpSearchSource[];
	citations: OmpSearchCitation[];
	searchQueries: string[];
} {
	const cappedLimit = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Math.trunc(limit) || DEFAULT_SEARCH_RESULTS));
	const sources: OmpSearchSource[] = [];
	const seenUrls = new Set<string>();
	const citations: OmpSearchCitation[] = [];
	const seenCitationUrls = new Set<string>();
	const searchQueries: string[] = [];
	const seenQueries = new Set<string>();

	const addSource = (rawUrl: string, title?: string, snippet?: string, publishedDate?: string): void => {
		if (sources.length >= cappedLimit) return;
		const url = isSafeHttpUrl(rawUrl);
		if (!url || seenUrls.has(url)) return;
		seenUrls.add(url);
		let resolvedTitle = (title ?? "").trim();
		if (!resolvedTitle) {
			try {
				resolvedTitle = new URL(url).hostname;
			} catch {
				resolvedTitle = url;
			}
		}
		const source: OmpSearchSource = { title: resolvedTitle, url };
		if (snippet && snippet.trim()) source.snippet = snippet.trim();
		if (publishedDate && publishedDate.trim()) source.publishedDate = publishedDate.trim();
		sources.push(source);
	};

	const addCitation = (rawUrl: string, title?: string, citedText?: string): void => {
		const url = isSafeHttpUrl(rawUrl);
		if (!url || seenCitationUrls.has(url)) return;
		seenCitationUrls.add(url);
		const citation: OmpSearchCitation = {
			url,
			title: (title ?? "").trim() || url,
		};
		if (citedText && citedText.trim()) citation.citedText = citedText.trim();
		citations.push(citation);
	};

	const addQuery = (q: string): void => {
		const clean = q.trim();
		if (!clean || seenQueries.has(clean)) return;
		seenQueries.add(clean);
		searchQueries.push(clean);
	};

	let answer = text.trim();
	const jsonObj = extractFirstJsonObject(text);
	if (jsonObj) {
		if (typeof jsonObj.answer === "string" && jsonObj.answer.trim()) {
			answer = jsonObj.answer.trim();
		}
		if (Array.isArray(jsonObj.sources)) {
			for (const entry of jsonObj.sources) {
				if (!entry || typeof entry !== "object") continue;
				const rec = entry as Record<string, unknown>;
				if (typeof rec.url === "string") {
					addSource(
						rec.url,
						typeof rec.title === "string" ? rec.title : undefined,
						typeof rec.snippet === "string" ? rec.snippet : undefined,
						typeof rec.publishedDate === "string" ? rec.publishedDate : undefined,
					);
				}
			}
		}
		if (Array.isArray(jsonObj.citations)) {
			for (const entry of jsonObj.citations) {
				if (!entry || typeof entry !== "object") continue;
				const rec = entry as Record<string, unknown>;
				if (typeof rec.url === "string") {
					addCitation(
						rec.url,
						typeof rec.title === "string" ? rec.title : undefined,
						typeof rec.citedText === "string" ? rec.citedText : undefined,
					);
				}
			}
		}
		if (Array.isArray(jsonObj.searchQueries)) {
			for (const q of jsonObj.searchQueries) {
				if (typeof q === "string") addQuery(q);
			}
		}
	}

	// Fallback / supplementary extraction from markdown links `[Title](https://...)`
	const collectLinksFromText = (chunk: string): void => {
		const mdLinkRe = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)/g;
		for (const match of chunk.matchAll(mdLinkRe)) {
			if (match[2]) addSource(match[2], match[1]);
		}
		const bareUrlRe = /https?:\/\/[^\s"'`<>)\]]+/g;
		for (const match of chunk.matchAll(bareUrlRe)) {
			if (match[0]) addSource(match[0]);
		}
	};

	collectLinksFromText(text);
	for (const rec of toolUpdates) {
		if (rec.output) collectLinksFromText(rec.output);
		if (rec.rawOutput !== undefined) {
			const serialized = typeof rec.rawOutput === "string" ? rec.rawOutput : safeJsonStringify(rec.rawOutput);
			if (serialized) collectLinksFromText(serialized);
		}
	}

	return { answer, sources, citations, searchQueries };
}

/**
 * Validate local media file paths (audio, video, PDF, image) for `antigravity_inspect_media`.
 */
export function resolveAndValidateMediaPaths(
	rawPaths: readonly string[],
	cwd: string,
): { resolvedPaths: string[]; extraDirs: string[] } {
	if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
		throw new Error("antigravity_inspect_media requires at least one local file path in `paths`.");
	}
	if (rawPaths.length > MAX_MEDIA_FILES) {
		throw new Error(`antigravity_inspect_media accepts at most ${MAX_MEDIA_FILES} files per call.`);
	}

	const normCwd = path.resolve(cwd);
	const cwdPrefix = normCwd.endsWith(path.sep) ? normCwd : `${normCwd}${path.sep}`;
	const resolvedPaths: string[] = [];
	const seen = new Set<string>();
	const extraDirs = new Set<string>();

	for (const raw of rawPaths) {
		const trimmed = typeof raw === "string" ? raw.trim() : "";
		if (!trimmed) continue;
		const resolved = path.resolve(normCwd, trimmed);
		if (!fs.existsSync(resolved)) {
			throw new Error(`Media file not found: ${trimmed}`);
		}
		const st = fs.statSync(resolved);
		if (!st.isFile()) {
			throw new Error(`Path is not a regular file: ${trimmed}`);
		}
		if (st.size === 0) {
			throw new Error(`Media file is empty: ${trimmed}`);
		}
		if (st.size > MAX_MEDIA_FILE_BYTES) {
			throw new Error(
				`Media file exceeds ${Math.round(MAX_MEDIA_FILE_BYTES / (1024 * 1024))} MiB limit: ${trimmed}`,
			);
		}
		const ext = path.extname(resolved).toLowerCase();
		if (!SUPPORTED_MEDIA_EXTENSIONS.has(ext)) {
			throw new Error(
				`Unsupported media extension "${ext || "(none)"}" for ${trimmed}. Supported: audio, video, PDF, image.`,
			);
		}
		const real = fs.realpathSync(resolved);
		if (!seen.has(real)) {
			seen.add(real);
			resolvedPaths.push(real);
			if (real !== normCwd && !real.startsWith(cwdPrefix)) {
				extraDirs.add(path.dirname(real));
			}
		}
	}

	if (resolvedPaths.length === 0) {
		throw new Error("antigravity_inspect_media received no valid file paths.");
	}

	return {
		resolvedPaths,
		extraDirs: Array.from(extraDirs),
	};
}

function isPathInsideDir(targetPath: string, dirPath: string): boolean {
	const normTarget = path.resolve(targetPath);
	const normDir = path.resolve(dirPath);
	const prefix = normDir.endsWith(path.sep) ? normDir : `${normDir}${path.sep}`;
	return normTarget === normDir || normTarget.startsWith(prefix);
}

function pickAllowOnce(req: AcpPermissionRequest): AcpPermissionResponse {
	const allow =
		req.options.find(opt => opt.kind === "allow_once") ??
		req.options.find(opt => opt.kind === "allow_always") ??
		req.options[0];
	return allow
		? { outcome: { outcome: "selected", optionId: allow.optionId } }
		: { outcome: { outcome: "cancelled" } };
}

function pickRejectOnce(req: AcpPermissionRequest): AcpPermissionResponse {
	const reject = req.options.find(opt => opt.kind === "reject_once");
	return reject
		? { outcome: { outcome: "selected", optionId: reject.optionId } }
		: { outcome: { outcome: "cancelled" } };
}

function extractPermissionPaths(req: AcpPermissionRequest): string[] {
	const paths: string[] = [];
	for (const loc of req.toolCall?.locations ?? []) {
		if (loc.path) paths.push(path.resolve(loc.path));
	}
	const rawInput = req.toolCall?.rawInput;
	if (rawInput) {
		for (const key of ["Path", "path", "file_path", "filePath", "targetPath", "TargetFile"]) {
			const val = rawInput[key];
			if (typeof val === "string" && val.trim()) {
				paths.push(path.resolve(val.trim()));
			}
		}
	}
	return paths;
}

const READ_ONLY_PERMISSION_KINDS = new Set(["read", "read_file", "search", "fetch", "list", "glob", "grep", "view_file"]);
const UNSAFE_SHELL_RE = /\b(bash|shell|exec|terminal|command|run_command|delete|remove|rm\b|unlink)\b/i;

function resolveBrainDirForProfile(
	profile: AccountProfile,
	profileStore?: CapabilitiesProfileStoreLike,
): string {
	const runtimeEnv = profileStore?.buildAgyRuntimeEnv?.(profile)?.env;
	const appData = runtimeEnv?.AGY_APP_DATA_DIR?.trim();
	if (appData) {
		return path.join(path.resolve(appData), "brain");
	}
	const home = runtimeEnv?.HOME?.trim() || os.homedir();
	return path.join(path.resolve(home), ".gemini", "antigravity-cli", "brain");
}

// ============================================================================
// AntigravityCapabilitiesService
// ============================================================================

interface TransientTurnResult {
	agySessionId: string;
	profile: AccountProfile;
	text: string;
	toolUpdates: CapabilityToolRecord[];
	usage?: AcpTurnUsage;
	stopReason: string;
}

export class AntigravityCapabilitiesService {
	readonly #accountRouter: CapabilitiesAccountRouterLike;
	readonly #hostPool: CapabilitiesHostPoolLike;
	readonly #profileStore: CapabilitiesProfileStoreLike | undefined;
	readonly #defaultCwd: () => string;
	readonly #onInteractivePermissionRequest:
		| ((
				req: AcpPermissionRequest,
				ctx: { sessionId: string; profileId: string },
		  ) => Promise<AcpPermissionResponse>)
		| undefined;
	readonly #clock: Clock;
	readonly #logger: BridgeLogger | undefined;
	readonly #imageModelSlug: string;
	readonly #searchModelSlug: string;
	readonly #mediaModelSlug: string;
	readonly #researchModelSlug: string;
	readonly #workflowModelSlug: string;

	constructor(options: AntigravityCapabilitiesOptions) {
		this.#accountRouter = options.accountRouter;
		this.#hostPool = options.hostPool;
		this.#profileStore = options.profileStore;
		this.#defaultCwd = options.defaultCwd ?? (() => process.cwd());
		this.#onInteractivePermissionRequest = options.onInteractivePermissionRequest;
		this.#clock = options.clock ?? DEFAULT_CLOCK;
		this.#logger = options.logger;
		this.#imageModelSlug = options.imageModelSlug ?? DEFAULT_CAPABILITY_MODEL_SLUG;
		this.#searchModelSlug = options.searchModelSlug ?? DEFAULT_CAPABILITY_MODEL_SLUG;
		this.#mediaModelSlug = options.mediaModelSlug ?? DEFAULT_CAPABILITY_MODEL_SLUG;
		this.#researchModelSlug = options.researchModelSlug ?? DEFAULT_RESEARCH_MODEL_SLUG;
		this.#workflowModelSlug = options.workflowModelSlug ?? DEFAULT_RESEARCH_MODEL_SLUG;
	}

	// ========================================================================
	// 1. Native OMP `@image` / `generate_image` Provider Hook
	// ========================================================================

	async generateImage(
		model: OmpModel,
		request: OmpImageGenerationRequest,
		options?: OmpImageGenerationOptions,
	): Promise<OmpImageGenerationResult> {
		const promptText = request.prompt?.trim();
		if (!promptText) {
			throw new Error("Image generation prompt cannot be empty.");
		}

		const startedAtMs = this.#clock.now();
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-img-"));
		try {
			fs.chmodSync(tmpDir, 0o700);
		} catch {
			// Best effort on non-POSIX filesystems.
		}

		const inputPaths: string[] = [];
		const excludePaths = new Set<string>();

		try {
			if (request.inputImages && request.inputImages.length > 0) {
				for (const [idx, img] of request.inputImages.entries()) {
					const ext = extensionForMime(img.mimeType);
					const filePath = path.join(tmpDir, `input-${idx + 1}${ext}`);
					const rawBytes = Buffer.from(img.data, "base64");
					fs.writeFileSync(filePath, rawBytes, { mode: 0o600 });
					const resolved = path.resolve(filePath);
					inputPaths.push(resolved);
					excludePaths.add(resolved);
				}
			}

			const promptLines: string[] = [
				inputPaths.length > 0
					? "Use the `image-generator` subagent to edit/generate the requested image(s) using the reference input image file(s) listed below."
					: "Use the `image-generator` subagent to generate the requested image.",
				"",
				`Prompt: ${promptText}`,
			];
			if (request.aspectRatio) {
				promptLines.push(`Aspect ratio: ${request.aspectRatio}`);
			}
			if (request.imageSize) {
				promptLines.push(`Target dimensions: ${request.imageSize}`);
			}
			if (request.count && request.count > 1) {
				promptLines.push(`Number of images: ${request.count}`);
			}
			if (inputPaths.length > 0) {
				promptLines.push("Reference input image files:");
				for (const p of inputPaths) {
					promptLines.push(`- ${p}`);
				}
			}
			promptLines.push(
				"",
				"Wait for the `image-generator` subagent to finish and reply with the exact absolute file path(s) of the generated image(s).",
			);

			const turn = await this.#runTransientTurn({
				capability: "generate_image",
				cwd: tmpDir,
				modelSlug: this.#imageModelSlug,
				effort: "low",
				mode: "auto_edit",
				promptBlocks: [{ type: "text", text: promptLines.join("\n") }],
				signal: options?.signal,
				timeoutMs: DEFAULT_CAPABILITY_TIMEOUT_MS,
				onPermissionRequest: async (req, agySessionId, profile) => {
					const title = req.toolCall?.title ?? "";
					const kind = (req.toolCall?.kind ?? "").toLowerCase();
					if (UNSAFE_SHELL_RE.test(title) || UNSAFE_SHELL_RE.test(kind)) {
						return pickRejectOnce(req);
					}
					if (READ_ONLY_PERMISSION_KINDS.has(kind)) {
						return pickAllowOnce(req);
					}
					const brainSessionDir = path.join(resolveBrainDirForProfile(profile, this.#profileStore), agySessionId);
					const reqPaths = extractPermissionPaths(req);
					if (
						reqPaths.length > 0 &&
						reqPaths.every(p => isPathInsideDir(p, tmpDir) || isPathInsideDir(p, brainSessionDir))
					) {
						return pickAllowOnce(req);
					}
					return pickRejectOnce(req);
				},
			});

			let candidatePaths = extractImagePathsFromTurn(turn.text, turn.toolUpdates, excludePaths);
			// Fallback: check session brain artifact dir & tmpDir for freshly generated images
			if (candidatePaths.length === 0) {
				const brainSessionDir = path.join(
					resolveBrainDirForProfile(turn.profile, this.#profileStore),
					turn.agySessionId,
				);
				candidatePaths = [
					...scanDirectoryForRecentImages(brainSessionDir, startedAtMs, excludePaths),
					...scanDirectoryForRecentImages(tmpDir, startedAtMs, excludePaths),
				];
			}

			const images: OmpGeneratedImage[] = [];
			const loadedPaths = new Set<string>();
			for (const filePath of candidatePaths) {
				if (loadedPaths.has(filePath)) continue;
				if (!fs.existsSync(filePath)) continue;
				try {
					const st = fs.statSync(filePath);
					if (!st.isFile() || st.size === 0 || st.size > MAX_GENERATED_IMAGE_BYTES) continue;
					const bytes = fs.readFileSync(filePath);
					const detected = detectImageFormatAndSize(bytes);
					if (!detected) continue;
					loadedPaths.add(filePath);
					images.push({
						data: bytes.toString("base64"),
						mimeType: detected.mimeType,
						...(detected.size ? { size: detected.size } : {}),
					});
				} catch {
					// Skip unreadable candidate path and try remaining candidates.
				}
			}

			return {
				images,
				text: turn.text.trim() || undefined,
				usage: buildZeroCostUsage(turn.usage),
				model: model.id,
			};
		} finally {
			try {
				fs.rmSync(tmpDir, { recursive: true, force: true });
			} catch {
				// Best-effort temp cleanup.
			}
		}
	}

	// ========================================================================
	// 2. Native OMP `@web` / `web_search` Provider Hook
	// ========================================================================

	async webSearch(params: OmpSearchParams): Promise<OmpSearchResponse> {
		const query = params.query?.trim();
		if (!query) {
			throw new Error("Web search query cannot be empty.");
		}
		const limit = Math.max(
			1,
			Math.min(MAX_SEARCH_RESULTS, Math.trunc(params.numSearchResults ?? params.limit ?? DEFAULT_SEARCH_RESULTS)),
		);

		const lines: string[] = [
			"Use the `search_web` tool to answer the query below with verifiable up-to-date web sources.",
			`Query: ${query}`,
			`Max sources: ${limit}`,
		];
		if (params.recency) {
			lines.push(`Recency window: past ${params.recency}`);
		}
		lines.push(
			"",
			"Respond ONLY with a JSON code block matching this exact shape:",
			"```json",
			'{"answer":"concise factual summary","sources":[{"title":"...","url":"https://...","snippet":"...","publishedDate":"optional"}],"citations":[{"title":"...","url":"https://...","citedText":"optional"}],"searchQueries":["..."]}',
			"```",
		);

		const turn = await this.#runTransientTurn({
			capability: "web_search",
			cwd: this.#defaultCwd(),
			modelSlug: this.#searchModelSlug,
			effort: "low",
			mode: "plan",
			promptBlocks: [{ type: "text", text: lines.join("\n") }],
			signal: params.signal,
			timeoutMs: params.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS,
			onPermissionRequest: async req => {
				const kind = (req.toolCall?.kind ?? "").toLowerCase();
				const title = req.toolCall?.title ?? "";
				if (READ_ONLY_PERMISSION_KINDS.has(kind) && !UNSAFE_SHELL_RE.test(title)) {
					return pickAllowOnce(req);
				}
				return pickRejectOnce(req);
			},
		});

		const parsed = parseWebSearchTurnOutput(turn.text, turn.toolUpdates, limit);
		const usage = turn.usage;
		return {
			provider: WEB_SEARCH_CATALOG_MODEL_ID,
			...(parsed.answer ? { answer: parsed.answer } : {}),
			sources: parsed.sources,
			...(parsed.citations.length > 0 ? { citations: parsed.citations } : {}),
			...(parsed.searchQueries.length > 0 ? { searchQueries: parsed.searchQueries } : {}),
			...(usage
				? {
						usage: {
							inputTokens: usage.inputTokens,
							outputTokens: usage.outputTokens,
							totalTokens: usage.totalTokens ?? usage.inputTokens + usage.outputTokens,
						},
					}
				: {}),
			model: `antigravity:${this.#searchModelSlug}`,
			authMode: "acp",
		};
	}

	// ========================================================================
	// 3. Multimodal Local Media Inspection (Audio / Video / PDF / Image)
	// ========================================================================

	async inspectMedia(params: InspectMediaParams): Promise<InspectMediaResult> {
		const cwd = path.resolve(params.cwd ?? this.#defaultCwd());
		const { resolvedPaths, extraDirs } = resolveAndValidateMediaPaths(params.paths, cwd);
		const allowedSet = new Set(resolvedPaths);

		const userQuestion =
			params.prompt?.trim() ||
			"Inspect the attached local media file(s) thoroughly. For audio/video provide an accurate transcript and description of key visuals/events; for PDF/images extract key text, layout, and relevant details.";

		const promptLines = [
			"Use `read_file` to inspect each local media file listed below (read-only) and answer the user's request accurately.",
			"",
			"Files:",
			...resolvedPaths.map(p => `- ${p}`),
			"",
			`Request: ${userQuestion}`,
		];

		const turn = await this.#runTransientTurn({
			capability: "inspect_media",
			cwd,
			extraDirectories: extraDirs,
			modelSlug: this.#mediaModelSlug,
			effort: params.effort ?? "medium",
			mode: "plan",
			promptBlocks: [{ type: "text", text: promptLines.join("\n") }],
			signal: params.signal,
			timeoutMs: DEFAULT_CAPABILITY_TIMEOUT_MS,
			onPermissionRequest: async req => {
				const kind = (req.toolCall?.kind ?? "").toLowerCase();
				const title = req.toolCall?.title ?? "";
				if (UNSAFE_SHELL_RE.test(title) || UNSAFE_SHELL_RE.test(kind)) {
					return pickRejectOnce(req);
				}
				if (READ_ONLY_PERMISSION_KINDS.has(kind)) {
					const reqPaths = extractPermissionPaths(req);
					if (
						reqPaths.every(p => {
							try {
								return allowedSet.has(fs.realpathSync(p));
							} catch {
								return allowedSet.has(path.resolve(p));
							}
						})
					) {
						return pickAllowOnce(req);
					}
				}
				return pickRejectOnce(req);
			},
		});

		return {
			text: turn.text.trim(),
			files: resolvedPaths,
			model: this.#mediaModelSlug,
			profileId: turn.profile.id,
			usage: buildZeroCostUsage(turn.usage),
		};
	}

	// ========================================================================
	// 4. Read-Only Research Subagent Delegation (`research`)
	// ========================================================================

	async runResearch(params: RunResearchParams): Promise<RunResearchResult> {
		const query = params.query?.trim();
		if (!query) {
			throw new Error("antigravity_research requires a non-empty `query`.");
		}
		const scope = params.scope ?? "both";
		const cwd = path.resolve(params.cwd ?? this.#defaultCwd());

		const scopeGuidance =
			scope === "web"
				? "Focus on web sources using `search_web` (do not modify local files)."
				: scope === "codebase"
					? "Focus on the local workspace codebase using read-only inspection and the `research` subagent (do not modify files)."
					: "Use the read-only `research` subagent (and `search_web` when helpful) to investigate thoroughly without modifying any files.";

		const promptLines = [
			scopeGuidance,
			"",
			`Research brief: ${query}`,
			"",
			"Return a concise, evidence-backed summary with file paths/line numbers and/or URLs.",
		];

		const turn = await this.#runTransientTurn({
			capability: "research",
			cwd,
			extraDirectories: params.extraDirectories,
			modelSlug: this.#researchModelSlug,
			effort: params.effort ?? "medium",
			mode: "plan",
			promptBlocks: [{ type: "text", text: promptLines.join("\n") }],
			signal: params.signal,
			timeoutMs: DEFAULT_CAPABILITY_TIMEOUT_MS,
			onPermissionRequest: async req => {
				const kind = (req.toolCall?.kind ?? "").toLowerCase();
				const title = req.toolCall?.title ?? "";
				if (READ_ONLY_PERMISSION_KINDS.has(kind) && !UNSAFE_SHELL_RE.test(title)) {
					return pickAllowOnce(req);
				}
				return pickRejectOnce(req);
			},
		});

		return {
			text: turn.text.trim(),
			scope,
			model: this.#researchModelSlug,
			profileId: turn.profile.id,
			usage: buildZeroCostUsage(turn.usage),
		};
	}

	// ========================================================================
	// 5. Bundled Python Multi-Agent Workflow Delegation (`run_workflow`)
	// ========================================================================

	async runWorkflow(params: RunWorkflowParams): Promise<RunWorkflowResult> {
		const goal = params.goal?.trim();
		if (!goal) {
			throw new Error("antigravity_workflow requires a non-empty `goal`.");
		}
		const cwd = path.resolve(params.cwd ?? this.#defaultCwd());

		const promptLines = [
			"Use the `run_workflow` tool to orchestrate parallel or staged subagents for the goal below, then aggregate and verify the final result.",
			"",
			`Workflow goal: ${goal}`,
		];

		const turn = await this.#runTransientTurn({
			capability: "workflow",
			cwd,
			extraDirectories: params.extraDirectories,
			modelSlug: this.#workflowModelSlug,
			effort: params.effort ?? "medium",
			mode: "default",
			promptBlocks: [{ type: "text", text: promptLines.join("\n") }],
			signal: params.signal,
			timeoutMs: DEFAULT_CAPABILITY_TIMEOUT_MS,
			onPermissionRequest: async (req, agySessionId, profile) => {
				if (this.#onInteractivePermissionRequest) {
					return await this.#onInteractivePermissionRequest(req, {
						sessionId: agySessionId,
						profileId: profile.id,
					});
				}
				const kind = (req.toolCall?.kind ?? "").toLowerCase();
				const title = req.toolCall?.title ?? "";
				if (READ_ONLY_PERMISSION_KINDS.has(kind) && !UNSAFE_SHELL_RE.test(title)) {
					return pickAllowOnce(req);
				}
				return pickRejectOnce(req);
			},
		});

		return {
			text: turn.text.trim(),
			model: this.#workflowModelSlug,
			profileId: turn.profile.id,
			usage: buildZeroCostUsage(turn.usage),
		};
	}

	// ========================================================================
	// Shared Transient ACP Turn Runner (No Disk Persistence, No MCP Recursion)
	// ========================================================================

	async #runTransientTurn(params: {
		capability: string;
		cwd: string;
		extraDirectories?: string[];
		modelSlug: string;
		effort: Effort;
		mode: AgySessionMode;
		promptBlocks: AcpPromptContentBlock[];
		signal?: AbortSignal;
		timeoutMs: number;
		onPermissionRequest: (
			req: AcpPermissionRequest,
			agySessionId: string,
			profile: AccountProfile,
		) => Promise<AcpPermissionResponse>;
	}): Promise<TransientTurnResult> {
		const routeOutcome = await this.#accountRouter.selectProfile({
			cwd: params.cwd,
			modelId: params.modelSlug,
			modelFamily: "gemini",
		});
		if (!routeOutcome.ok) {
			throw new Error(`Antigravity ${params.capability} unavailable: ${redactSecrets(routeOutcome.message)}`);
		}

		const profile = routeOutcome.profile;
		const ephemeralKey = `ephemeral_${params.capability}_${crypto.randomUUID()}`;
		const abortController = new AbortController();

		const onParentAbort = (): void => {
			if (!abortController.signal.aborted) {
				abortController.abort(params.signal?.reason ?? new Error("Aborted"));
			}
		};
		if (params.signal) {
			if (params.signal.aborted) {
				throw new Error(`Antigravity ${params.capability} aborted.`);
			}
			params.signal.addEventListener("abort", onParentAbort, { once: true });
		}

		let timeoutHandle: Timer | undefined;
		if (params.timeoutMs > 0) {
			timeoutHandle = setTimeout(() => {
				if (!abortController.signal.aborted) {
					abortController.abort(new Error(`Antigravity ${params.capability} timed out after ${Math.round(params.timeoutMs / 1000)}s.`));
				}
			}, params.timeoutMs);
			timeoutHandle.unref?.();
		}

		let lease: CapabilitiesHostLeaseLike | undefined;
		let unbind: (() => void) | undefined;
		let agySessionId = "";
		let errorRecorded = false;

		try {
			lease = await this.#hostPool.acquire({
				profile,
				cwd: params.cwd,
				ompSessionId: ephemeralKey,
				useHttpMcp: false,
				signal: abortController.signal,
			});

			const sessionInfo = await lease.client.sessionNew({
				cwd: params.cwd,
				mcpServers: [],
				...(params.extraDirectories && params.extraDirectories.length > 0
					? { additionalDirectories: params.extraDirectories }
					: {}),
			});
			agySessionId = sessionInfo.sessionId;

			await this.#hostPool.applySessionConfig(lease.client, sessionInfo, {
				model: params.modelSlug,
				modelSlug: params.modelSlug,
				effort: params.effort,
				mode: params.mode,
				alwaysReapply: true,
			});

			const sanitizer = new SystemMessageStreamSanitizer();
			let text = "";
			const toolMap = new Map<string, CapabilityToolRecord>();
			let latestUsage: AcpTurnUsage | undefined;

			unbind = lease.bindSession(agySessionId, {
				onSessionUpdate: (update: AcpSessionUpdate) => {
					if (update.kind === "agent_message_chunk") {
						text += sanitizer.push(update.text);
					} else if (update.kind === "tool_call") {
						const existing = toolMap.get(update.toolCallId);
						const locations = (update.locations ?? []).map(l => l.path).filter(Boolean);
						toolMap.set(update.toolCallId, {
							toolCallId: update.toolCallId,
							title: update.title || existing?.title || "tool",
							status: update.status ?? existing?.status,
							output: existing?.output,
							rawOutput: existing?.rawOutput,
							locations: Array.from(new Set([...(existing?.locations ?? []), ...locations])),
						});
					} else if (update.kind === "tool_call_update") {
						const existing = toolMap.get(update.toolCallId) ?? {
							toolCallId: update.toolCallId,
							title: update.title ?? "tool",
							locations: [],
						};
						if (update.title) existing.title = update.title;
						if (update.status) existing.status = update.status;
						if (update.output) {
							existing.output = existing.output ? `${existing.output}\n${update.output}` : update.output;
						}
						if (update.rawOutput !== undefined) existing.rawOutput = update.rawOutput;
						for (const loc of update.locations ?? []) {
							if (loc.path && !existing.locations.includes(loc.path)) {
								existing.locations.push(loc.path);
							}
						}
						toolMap.set(update.toolCallId, existing);
					} else if (update.kind === "usage_update" && update.used !== undefined) {
						latestUsage = {
							inputTokens: update.used,
							outputTokens: latestUsage?.outputTokens ?? 0,
							totalTokens: update.used,
						};
					}
				},
				onPermissionRequest: async req => await params.onPermissionRequest(req, agySessionId, profile),
				onElicitationRequest: async () => ({ action: "cancel" }),
			});

			const onCancelAbort = (): void => {
				if (lease && agySessionId) {
					void lease.client.sessionCancel(agySessionId).catch(() => {});
				}
			};
			abortController.signal.addEventListener("abort", onCancelAbort, { once: true });

			let promptResult: AcpPromptResult;
			try {
				promptResult = await lease.client.sessionPrompt({
					sessionId: agySessionId,
					prompt: params.promptBlocks,
					signal: abortController.signal,
				});
			} finally {
				abortController.signal.removeEventListener("abort", onCancelAbort);
			}

			text += sanitizer.flush();

			const deceptive = detectDeceptiveEndTurnNotice(text, this.#clock.now());
			if (deceptive) {
				errorRecorded = true;
				this.#accountRouter.recordError(profile.id, deceptive, "gemini", params.modelSlug);
				throw new Error(redactSecrets(deceptive.message));
			}

			this.#accountRouter.recordSuccess(profile.id, "gemini", params.modelSlug);
			return {
				agySessionId,
				profile,
				text,
				toolUpdates: Array.from(toolMap.values()),
				usage: promptResult.usage ?? latestUsage,
				stopReason: promptResult.stopReason,
			};
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			const classified = classifyAgyError(msg, undefined, this.#clock.now());
			if (!errorRecorded && !abortController.signal.aborted) {
				errorRecorded = true;
				this.#accountRouter.recordError(profile.id, classified, "gemini", params.modelSlug);
			}
			this.#logger?.warn("Antigravity capability turn failed", {
				capability: params.capability,
				profileId: profile.id,
				error: redactSecrets(msg),
			});
			throw new Error(redactSecrets(msg));
		} finally {
			if (timeoutHandle !== undefined) {
				clearTimeout(timeoutHandle);
			}
			if (params.signal) {
				params.signal.removeEventListener("abort", onParentAbort);
			}
			unbind?.();
			lease?.release();
		}
	}
}
