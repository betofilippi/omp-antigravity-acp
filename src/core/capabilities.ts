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
 *    `antigravity_workflow`, `antigravity_browser`) -> `agy` native multimodal
 *    `read_file` (audio/video/PDF/image), `research` subagent, bundled Python
 *    `run_workflow`, and native `/browser` subagent.
 * 4. Optional structured JSON extraction (`extractStructuredJson`) -> isolated
 *    `agy -p --output-format json --json-schema <file>` with `#1884` per-profile serialization.
 *
 * All capability turns run as ephemeral, non-persisted ACP sessions (`mcpServers: []`,
 * zero `sessions.json` / `router-state.json` pollution) routed through `AccountRouter`
 * and `AcpHostPool` with strict per-capability fail-closed permission gates and
 * bounded `session/close` cleanup.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AcpRpcError, type AcpSessionHandlers } from "./acp-client.ts";
import type { AcpHostAcquireParams, AppliedSessionConfigResult, DesiredSessionConfig } from "./acp-host-pool.ts";
import {
	AGY_DISABLE_AUTO_UPDATE_ENV_KEY,
	AGY_DISABLE_AUTO_UPDATE_ENV_VALUE,
	assertCompliantAgyArgs,
	classifyAgyError,
	detectDeceptiveEndTurnNotice,
	redactSecrets,
	SystemMessageStreamSanitizer,
} from "./compliance.ts";
import { createBunAgyCommandRunner } from "./profiles.ts";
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
	AcpTurnUsage,
	AgyCommandRunner,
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
	RouteDecision,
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
	"antigravity_browser",
]);

const DEFAULT_CAPABILITY_MODEL_SLUG = "gemini-4-hydrogen";
const DEFAULT_RESEARCH_MODEL_SLUG = "gemini-4-carbon";
const DEFAULT_CAPABILITY_TIMEOUT_MS = 3 * 60_000;
const DEFAULT_SEARCH_TIMEOUT_MS = 60_000;
const DEFAULT_STRUCTURED_EXTRACT_TIMEOUT_MS = 60_000;
const MAX_CAPABILITY_TIMEOUT_MS = 30 * 60_000;
const SESSION_CLOSE_TIMEOUT_MS = 500;
const PROGRESS_THROTTLE_MS = 400;
const MAX_MEDIA_FILES = 8;
const MAX_MEDIA_FILE_BYTES = 50 * 1024 * 1024;
const MAX_IMAGE_HEADER_READ_BYTES = 64 * 1024;
const MAX_GENERATED_IMAGE_BYTES = 35 * 1024 * 1024;
const MAX_SEARCH_RESULTS = 20;
const DEFAULT_SEARCH_RESULTS = 8;
const DEFAULT_CLOCK: Clock = { now: () => Date.now() };

const AUDIO_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
	".mp3",
	".wav",
	".ogg",
	".opus",
	".m4a",
	".flac",
	".aac",
]);

const VIDEO_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
	".mp4",
	".mov",
	".mkv",
	".webm",
	".ogv",
	".avi",
]);

const PDF_FILE_EXTENSIONS: ReadonlySet<string> = new Set([".pdf"]);

const IMAGE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

const SUPPORTED_MEDIA_EXTENSIONS: ReadonlySet<string> = new Set([
	...AUDIO_FILE_EXTENSIONS,
	...VIDEO_FILE_EXTENSIONS,
	...PDF_FILE_EXTENSIONS,
	...IMAGE_FILE_EXTENSIONS,
]);

const BROWSER_RECORDING_EXTENSIONS: ReadonlySet<string> = new Set([
	".mp4",
	".png",
	".jpg",
	".jpeg",
	".webp",
	".webm",
]);

const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = Object.freeze({
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".ogg": "audio/ogg",
	".opus": "audio/opus",
	".m4a": "audio/mp4",
	".flac": "audio/flac",
	".aac": "audio/aac",
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".mkv": "video/x-matroska",
	".webm": "video/webm",
	".ogv": "video/ogg",
	".avi": "video/x-msvideo",
	".pdf": "application/pdf",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
});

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
	authenticate?(methodId: string): Promise<void>;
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
	sessionClose?(sessionId: string): Promise<void>;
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
	releaseHalfOpenProbe?(profileId: string, family?: ModelFamily, modelId?: string): void;
}

export interface CapabilitiesProfileStoreLike {
	buildAgyRuntimeEnv?(profile: AccountProfile): {
		args: string[];
		env: Record<string, string | undefined>;
		geminiDir?: string;
		appDataDir?: string;
		profileHome?: string;
	};
}

export interface CapabilitiesModelCatalogLike {
	resolveForTurn(
		id: string,
		effort?: Effort,
	): { baseId: string; modelSlug: string };
}

export interface CapabilityProgressEvent {
	phase: string;
	message: string;
	toolTitle?: string;
}

export interface AntigravityCapabilitiesOptions {
	accountRouter: CapabilitiesAccountRouterLike;
	hostPool: CapabilitiesHostPoolLike;
	profileStore?: CapabilitiesProfileStoreLike;
	modelCatalog?: CapabilitiesModelCatalogLike;
	defaultCwd?: () => string;
	onInteractivePermissionRequest?: (
		req: AcpPermissionRequest,
		ctx: { sessionId: string; profileId: string; signal?: AbortSignal },
	) => Promise<AcpPermissionResponse>;
	onInteractiveElicitationRequest?: (
		req: AcpElicitationRequest,
		ctx: { sessionId: string; profileId: string; signal?: AbortSignal },
	) => Promise<AcpElicitationResponse>;
	onNotice?: (
		level: "info" | "warning" | "error",
		message: string,
		meta?: Record<string, unknown>,
	) => void;
	clock?: Clock;
	logger?: BridgeLogger;
	imageModelSlug?: string;
	searchModelSlug?: string;
	mediaModelSlug?: string;
	researchModelSlug?: string;
	workflowModelSlug?: string;
	browserModelSlug?: string;
}

export interface CapabilityToolRecord {
	toolCallId: string;
	title: string;
	toolKind?: string;
	rawInput?: Record<string, unknown>;
	status?: string;
	output?: string;
	rawOutput?: unknown;
	locations: string[];
}

export type MediaKind = "audio" | "video" | "pdf" | "image";

export interface InspectMediaFileDetail {
	path: string;
	mediaKind: MediaKind;
	sizeBytes: number;
	mimeType?: string;
	dimensions?: string;
}

export interface InspectMediaParams {
	paths: string[];
	prompt?: string;
	effort?: Effort;
	cwd?: string;
	sessionId?: string;
	timeoutSeconds?: number;
	onProgress?: (event: CapabilityProgressEvent) => void;
	signal?: AbortSignal;
}

export interface InspectMediaResult {
	text: string;
	files: string[];
	fileDetails: InspectMediaFileDetail[];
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
	sessionId?: string;
	timeoutSeconds?: number;
	onProgress?: (event: CapabilityProgressEvent) => void;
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
	sessionId?: string;
	timeoutSeconds?: number;
	onProgress?: (event: CapabilityProgressEvent) => void;
	signal?: AbortSignal;
}

export interface RunWorkflowResult {
	text: string;
	model: string;
	profileId: string;
	usage: MessageUsage;
}

export interface RunBrowserParams {
	task: string;
	url?: string;
	effort?: Effort;
	cwd?: string;
	sessionId?: string;
	keepArtifacts?: boolean;
	timeoutSeconds?: number;
	onProgress?: (event: CapabilityProgressEvent) => void;
	signal?: AbortSignal;
}

export interface RunBrowserResult {
	text: string;
	url?: string;
	artifacts: string[];
	artifactsCleaned: number;
	model: string;
	profileId: string;
	usage: MessageUsage;
}

export interface ExtractStructuredJsonParams {
	prompt: string;
	jsonSchema: Record<string, unknown>;
	binaryPath: string;
	runner?: AgyCommandRunner;
	cwd?: string;
	sessionId?: string;
	modelSlug?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
}

export interface ExtractStructuredJsonResult<T = unknown> {
	data: T;
	rawStdout: string;
	profileId: string;
	model?: string;
}

// ============================================================================
// Internal Helpers: Errors, Park-Pausable Deadline & Signal Composition
// ============================================================================

class ClassifiedTurnError extends Error {
	readonly classified: ClassifiedError;

	constructor(classified: ClassifiedError) {
		super(classified.message);
		this.name = "ClassifiedTurnError";
		this.classified = classified;
	}
}

class ParkPausableDeadline {
	readonly #timeoutMs: number;
	readonly #clock: Clock;
	readonly #onTimeout: () => void;

	#pauseDepth = 0;
	#elapsedMs = 0;
	#lastResumedAtMs: number;
	#timer: Timer | undefined;
	#disposed = false;

	constructor(timeoutMs: number, clock: Clock, onTimeout: () => void) {
		this.#timeoutMs = Math.max(0, timeoutMs);
		this.#clock = clock;
		this.#onTimeout = onTimeout;
		this.#lastResumedAtMs = clock.now();
		this.#schedule();
	}

	pause(): void {
		if (this.#disposed) return;
		if (this.#pauseDepth === 0) {
			this.#elapsedMs += Math.max(0, this.#clock.now() - this.#lastResumedAtMs);
			this.#clearTimer();
		}
		this.#pauseDepth += 1;
	}

	resume(): void {
		if (this.#disposed || this.#pauseDepth === 0) return;
		this.#pauseDepth -= 1;
		if (this.#pauseDepth === 0) {
			this.#lastResumedAtMs = this.#clock.now();
			this.#schedule();
		}
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#clearTimer();
	}

	#clearTimer(): void {
		if (this.#timer !== undefined) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
	}

	#schedule(): void {
		this.#clearTimer();
		if (this.#disposed || this.#timeoutMs <= 0 || this.#pauseDepth > 0) return;
		const remainingMs = Math.max(0, this.#timeoutMs - this.#elapsedMs);
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			if (this.#disposed || this.#pauseDepth > 0) return;
			this.#onTimeout();
		}, remainingMs);
		this.#timer.unref?.();
	}
}

function createCombinedAbortSignal(
	a: AbortSignal | undefined,
	b: AbortSignal | undefined,
): { signal: AbortSignal | undefined; cleanup: () => void } {
	if (!a) return { signal: b, cleanup: () => {} };
	if (!b) return { signal: a, cleanup: () => {} };
	const controller = new AbortController();
	const onAbortA = (): void => {
		if (!controller.signal.aborted) controller.abort(a.reason);
	};
	const onAbortB = (): void => {
		if (!controller.signal.aborted) controller.abort(b.reason);
	};
	if (a.aborted) {
		controller.abort(a.reason);
		return { signal: controller.signal, cleanup: () => {} };
	}
	if (b.aborted) {
		controller.abort(b.reason);
		return { signal: controller.signal, cleanup: () => {} };
	}
	a.addEventListener("abort", onAbortA, { once: true });
	b.addEventListener("abort", onAbortB, { once: true });
	return {
		signal: controller.signal,
		cleanup: () => {
			a.removeEventListener("abort", onAbortA);
			b.removeEventListener("abort", onAbortB);
		},
	};
}

function isAbortError(err: unknown): boolean {
	return err instanceof Error && (err.name === "AbortError" || /\baborted\b/i.test(err.message));
}

function extractStatusHint(err: unknown): number | undefined {
	if (err instanceof ClassifiedTurnError) {
		return err.classified.status;
	}
	if (err instanceof AcpRpcError) {
		if (err.code === 401 || err.code === 403 || err.code === 429) {
			return err.code;
		}
		if (err.data && typeof err.data === "object" && !Array.isArray(err.data)) {
			const rec = err.data as Record<string, unknown>;
			for (const key of ["status", "httpStatus", "http_status", "statusCode", "code"]) {
				const value = rec[key];
				if (typeof value === "number" && value >= 400 && value <= 599) {
					return value;
				}
			}
		}
	}
	if (err && typeof err === "object") {
		const rec = err as Record<string, unknown>;
		for (const key of ["status", "errorStatus", "statusCode"]) {
			const value = rec[key];
			if (typeof value === "number" && value >= 400 && value <= 599) {
				return value;
			}
		}
	}
	return undefined;
}

function extractErrorMessage(err: unknown): string {
	if (err instanceof ClassifiedTurnError) {
		return err.classified.message;
	}
	if (err instanceof AcpRpcError) {
		if (err.data && typeof err.data === "object" && !Array.isArray(err.data)) {
			const rec = err.data as Record<string, unknown>;
			const detail =
				typeof rec.message === "string"
					? rec.message
					: typeof rec.details === "string"
						? rec.details
						: typeof rec.error === "string"
							? rec.error
							: undefined;
			if (detail && !err.message.includes(detail)) {
				return `${err.message}: ${detail}`;
			}
		}
		return err.message;
	}
	return err instanceof Error ? err.message : String(err);
}

async function closeSessionBounded(
	client: CapabilitiesAcpClientLike,
	sessionId: string,
	timeoutMs = SESSION_CLOSE_TIMEOUT_MS,
): Promise<void> {
	if (!sessionId || typeof client.sessionClose !== "function") return;
	let timer: Timer | undefined;
	const closePromise = Promise.resolve()
		.then(() => client.sessionClose?.(sessionId))
		.catch(() => {});
	const timeoutPromise = new Promise<void>(resolve => {
		timer = setTimeout(resolve, timeoutMs);
		timer.unref?.();
	});
	try {
		await Promise.race([closePromise, timeoutPromise]);
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
}

function resolveTimeoutMs(timeoutSeconds: number | undefined, defaultMs: number): number {
	if (typeof timeoutSeconds !== "number" || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
		return defaultMs;
	}
	return Math.min(Math.max(1, Math.round(timeoutSeconds * 1_000)), MAX_CAPABILITY_TIMEOUT_MS);
}

function formatTimeoutDuration(ms: number): string {
	return ms >= 1_000 ? `${Math.round(ms / 1_000)}s` : `${ms}ms`;
}

function sanitizeProgressMessage(raw: string, maxChars = 160): string {
	const cleaned = redactSecrets(raw).replace(/\s+/g, " ").trim();
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

// ============================================================================
// Pure Parsing, Format Detection & Validation Helpers
// ============================================================================

export function buildZeroCostUsage(turnUsage?: AcpTurnUsage): MessageUsage {
	const input = turnUsage?.inputTokens ?? 0;
	const output = turnUsage?.outputTokens ?? 0;
	const cacheRead = turnUsage?.cachedReadTokens ?? 0;
	const cacheWrite = turnUsage?.cachedWriteTokens ?? 0;
	const reasoningTokens =
		typeof turnUsage?.thoughtTokens === "number" &&
		Number.isFinite(turnUsage.thoughtTokens) &&
		turnUsage.thoughtTokens >= 0
			? turnUsage.thoughtTokens
			: undefined;
	const totalTokens =
		turnUsage?.totalTokens ?? input + output + cacheRead + cacheWrite + (reasoningTokens ?? 0);
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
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

function readFileHeaderBytes(filePath: string, sizeBytes: number): Uint8Array | undefined {
	const readLen = Math.min(sizeBytes, MAX_IMAGE_HEADER_READ_BYTES);
	if (readLen <= 0) return undefined;
	let fd: number | undefined;
	try {
		fd = fs.openSync(filePath, "r");
		const buf = Buffer.allocUnsafe(readLen);
		const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
		return bytesRead > 0 ? new Uint8Array(buf.buffer, buf.byteOffset, bytesRead) : undefined;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close failure.
			}
		}
	}
}

function classifyMediaKind(ext: string): MediaKind {
	if (AUDIO_FILE_EXTENSIONS.has(ext)) return "audio";
	if (VIDEO_FILE_EXTENSIONS.has(ext)) return "video";
	if (PDF_FILE_EXTENSIONS.has(ext)) return "pdf";
	return "image";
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

function scanDirectoryForRecentFiles(
	dir: string,
	sinceMs: number,
	extensions: ReadonlySet<string>,
	excludePaths: ReadonlySet<string> = new Set(),
	maxDepth = 0,
): string[] {
	if (!dir || !fs.existsSync(dir)) return [];
	const candidates: Array<{ filePath: string; mtimeMs: number }> = [];

	const walk = (currentDir: string, depth: number): void => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(currentDir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const full = path.resolve(currentDir, entry.name);
			if (entry.isDirectory()) {
				if (depth < maxDepth) {
					walk(full, depth + 1);
				}
				continue;
			}
			if (!entry.isFile()) continue;
			const ext = path.extname(entry.name).toLowerCase();
			if (!extensions.has(ext)) continue;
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
	};

	walk(path.resolve(dir), 0);
	candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return candidates.map(c => c.filePath);
}

export function scanDirectoryForRecentImages(
	dir: string,
	sinceMs: number,
	excludePaths: ReadonlySet<string> = new Set(),
): string[] {
	return scanDirectoryForRecentFiles(dir, sinceMs, IMAGE_FILE_EXTENSIONS, excludePaths, 0);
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

function parseStructuredJsonStdout(stdout: string): unknown {
	const trimmed = stdout.trim();
	if (!trimmed) {
		throw new Error("Antigravity structured JSON extraction returned empty output.");
	}

	const tryParse = (raw: string): { ok: true; value: unknown } | { ok: false } => {
		try {
			return { ok: true, value: JSON.parse(raw) as unknown };
		} catch {
			return { ok: false };
		}
	};

	let parsedTop: unknown;
	let foundTop = false;

	const whole = tryParse(trimmed);
	if (whole.ok) {
		parsedTop = whole.value;
		foundTop = true;
	} else {
		// Scan trailing lines in reverse in case CLI/LS logged non-JSON noise lines to stdout.
		const lines = trimmed.split(/\r?\n/).reverse();
		for (const line of lines) {
			const candidate = line.trim();
			if (!candidate.startsWith("{") && !candidate.startsWith("[")) continue;
			const parsed = tryParse(candidate);
			if (parsed.ok) {
				parsedTop = parsed.value;
				foundTop = true;
				break;
			}
		}
	}

	if (!foundTop) {
		const extracted = extractFirstJsonObject(trimmed);
		if (extracted !== undefined) {
			parsedTop = extracted;
			foundTop = true;
		}
	}

	if (!foundTop) {
		throw new Error("Failed to parse valid JSON from Antigravity structured extraction output.");
	}

	// Unwrap standard `agy -p --output-format json` response envelopes when detected.
	if (parsedTop && typeof parsedTop === "object" && !Array.isArray(parsedTop)) {
		const rec = parsedTop as Record<string, unknown>;
		if (rec.structured_output !== undefined) {
			return rec.structured_output;
		}
		if (rec.structuredOutput !== undefined) {
			return rec.structuredOutput;
		}
		const hasEnvelopeMarker =
			"session_id" in rec ||
			"sessionId" in rec ||
			"is_error" in rec ||
			"isError" in rec ||
			"stats" in rec ||
			"usage" in rec ||
			typeof rec.type === "string";
		if (hasEnvelopeMarker) {
			const inner = rec.result ?? rec.response ?? rec.output;
			if (typeof inner === "string") {
				const innerParsed = tryParse(inner.trim());
				if (innerParsed.ok) return innerParsed.value;
				const innerObj = extractFirstJsonObject(inner);
				if (innerObj !== undefined) return innerObj;
			} else if (inner !== undefined) {
				return inner;
			}
		}
	}

	return parsedTop;
}

/**
 * Parse structured or free-form web search results from an ACP turn into OMP's
 * `SearchResponse` fields (`answer`, `sources`, `citations`, `searchQueries`, `searchRequests`).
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
	searchRequests: number;
} {
	const cappedLimit = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Math.trunc(limit) || DEFAULT_SEARCH_RESULTS));
	const sources: OmpSearchSource[] = [];
	const seenUrls = new Set<string>();
	const citations: OmpSearchCitation[] = [];
	const seenCitationUrls = new Set<string>();
	const searchQueries: string[] = [];
	const seenQueries = new Set<string>();
	let searchRequests = 0;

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

	// 1. Authoritative queries & request counts captured directly from ACP `tool_call.rawInput`.
	for (const rec of toolUpdates) {
		const isSearchTool =
			rec.toolKind?.toLowerCase() === "search" ||
			/\bsearch_web\b/i.test(rec.title) ||
			(rec.rawInput !== undefined && typeof rec.rawInput.query === "string");
		if (isSearchTool) {
			searchRequests += 1;
		}
		if (rec.rawInput) {
			if (typeof rec.rawInput.query === "string") {
				addQuery(rec.rawInput.query);
			}
			if (Array.isArray(rec.rawInput.queries)) {
				for (const q of rec.rawInput.queries) {
					if (typeof q === "string") addQuery(q);
				}
			}
		}
	}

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

	return { answer, sources, citations, searchQueries, searchRequests };
}

/**
 * Validate local media file paths (audio, video, PDF, image) for `antigravity_inspect_media`
 * and collect structured metadata (`mediaKind`, `sizeBytes`, image `dimensions`).
 */
export function resolveAndValidateMediaPaths(
	rawPaths: readonly string[],
	cwd: string,
): { resolvedPaths: string[]; extraDirs: string[]; fileDetails: InspectMediaFileDetail[] } {
	if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
		throw new Error("antigravity_inspect_media requires at least one local file path in `paths`.");
	}
	if (rawPaths.length > MAX_MEDIA_FILES) {
		throw new Error(`antigravity_inspect_media accepts at most ${MAX_MEDIA_FILES} files per call.`);
	}

	const normCwd = path.resolve(cwd);
	const cwdPrefix = normCwd.endsWith(path.sep) ? normCwd : `${normCwd}${path.sep}`;
	const resolvedPaths: string[] = [];
	const fileDetails: InspectMediaFileDetail[] = [];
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

			const mediaKind = classifyMediaKind(ext);
			let mimeType = EXTENSION_MIME_MAP[ext];
			let dimensions: string | undefined;
			if (mediaKind === "image") {
				const header = readFileHeaderBytes(real, st.size);
				const detected = header ? detectImageFormatAndSize(header) : undefined;
				if (detected) {
					mimeType = detected.mimeType;
					dimensions = detected.size;
				}
			}
			fileDetails.push({
				path: real,
				mediaKind,
				sizeBytes: st.size,
				...(mimeType ? { mimeType } : {}),
				...(dimensions ? { dimensions } : {}),
			});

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
		fileDetails,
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

function normalizePermissionPath(raw: string): string | undefined {
	let trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (trimmed.startsWith("file://")) {
		try {
			trimmed = decodeURIComponent(new URL(trimmed).pathname);
		} catch {
			trimmed = trimmed.replace(/^file:\/\//, "");
		}
	}
	// Do not treat non-file URIs (e.g. https://) as local filesystem paths.
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
		return undefined;
	}
	return path.resolve(trimmed);
}

const PERMISSION_PATH_KEYS: readonly string[] = [
	"Path",
	"path",
	"AbsolutePath",
	"file_path",
	"filePath",
	"targetPath",
	"TargetFile",
	"file",
	"filename",
	"uri",
];

function extractPermissionPaths(req: AcpPermissionRequest): string[] {
	const paths: string[] = [];
	const seen = new Set<string>();
	const push = (raw: unknown): void => {
		if (typeof raw !== "string") return;
		const normalized = normalizePermissionPath(raw);
		if (normalized && !seen.has(normalized)) {
			seen.add(normalized);
			paths.push(normalized);
		}
	};

	for (const loc of req.toolCall?.locations ?? []) {
		push(loc.path);
	}
	const rawInput = req.toolCall?.rawInput;
	if (rawInput) {
		for (const key of PERMISSION_PATH_KEYS) {
			push(rawInput[key]);
		}
	}
	return paths;
}

const READ_ONLY_PERMISSION_KINDS = new Set([
	"read",
	"read_file",
	"search",
	"fetch",
	"list",
	"glob",
	"grep",
	"view_file",
]);
const UNSAFE_SHELL_RE = /\b(bash|shell|exec|terminal|command|run_command|delete|remove|rm\b|unlink)\b/i;

function isAllowedSubagentDispatch(req: AcpPermissionRequest, expectedTypeName: string): boolean {
	const kind = (req.toolCall?.kind ?? "").toLowerCase();
	if (kind !== "other") return false;
	const title = (req.toolCall?.title ?? "").trim();
	if (UNSAFE_SHELL_RE.test(title)) return false;
	const rawInput = req.toolCall?.rawInput;
	const typeName =
		typeof rawInput?.TypeName === "string"
			? rawInput.TypeName.trim().toLowerCase()
			: typeof rawInput?.typeName === "string"
				? rawInput.typeName.trim().toLowerCase()
				: "";
	if (typeName !== expectedTypeName.toLowerCase()) return false;
	return (
		title === "" ||
		/\binvoke_subagent\b/i.test(title) ||
		title.toLowerCase().includes(expectedTypeName.toLowerCase())
	);
}

function isWorkflowDispatchPermission(req: AcpPermissionRequest): boolean {
	const kind = (req.toolCall?.kind ?? "").toLowerCase();
	if (kind !== "other") return false;
	const title = (req.toolCall?.title ?? "").trim();
	if (UNSAFE_SHELL_RE.test(title)) return false;
	const rawInput = req.toolCall?.rawInput;
	const hasWorkflowFields =
		Boolean(rawInput) &&
		(typeof rawInput?.Script === "string" || typeof rawInput?.ScriptPath === "string");
	return /\brun_workflow\b/i.test(title) || hasWorkflowFields;
}

function resolveBrainDirForProfile(
	profile: AccountProfile,
	profileStore?: CapabilitiesProfileStoreLike,
): string {
	const built = profileStore?.buildAgyRuntimeEnv?.(profile);
	const explicitAppData = built?.appDataDir?.trim();
	if (explicitAppData) {
		return path.join(path.resolve(explicitAppData), "brain");
	}
	const runtimeEnv = built?.env;
	const envAppData = runtimeEnv?.AGY_APP_DATA_DIR?.trim();
	if (envAppData) {
		return path.join(path.resolve(envAppData), "brain");
	}
	const home = runtimeEnv?.HOME?.trim() || os.homedir();
	return path.join(path.resolve(home), ".gemini", "antigravity-cli", "brain");
}

function cleanupFilesInDirs(
	dirs: Iterable<string>,
	sinceMs: number,
	extensions: ReadonlySet<string>,
	explicitPaths: Iterable<string> = [],
	excludePaths: ReadonlySet<string> = new Set(),
	maxDepth = 0,
): number {
	const resolvedDirs = Array.from(dirs).map(d => path.resolve(d));
	if (resolvedDirs.length === 0) return 0;

	const toRemove = new Set<string>();
	for (const filePath of explicitPaths) {
		const norm = path.resolve(filePath);
		if (excludePaths.has(norm)) continue;
		if (resolvedDirs.some(dir => isPathInsideDir(norm, dir))) {
			toRemove.add(norm);
		}
	}
	for (const dir of resolvedDirs) {
		for (const found of scanDirectoryForRecentFiles(dir, sinceMs, extensions, excludePaths, maxDepth)) {
			toRemove.add(found);
		}
	}

	let removed = 0;
	for (const filePath of toRemove) {
		try {
			if (fs.existsSync(filePath)) {
				fs.rmSync(filePath, { force: true });
				removed += 1;
			}
		} catch {
			// Best-effort ephemeral artifact cleanup.
		}
	}
	return removed;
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
	readonly #modelCatalog: CapabilitiesModelCatalogLike | undefined;
	readonly #defaultCwd: () => string;
	readonly #onInteractivePermissionRequest:
		| ((
				req: AcpPermissionRequest,
				ctx: { sessionId: string; profileId: string; signal?: AbortSignal },
		  ) => Promise<AcpPermissionResponse>)
		| undefined;
	readonly #onInteractiveElicitationRequest:
		| ((
				req: AcpElicitationRequest,
				ctx: { sessionId: string; profileId: string; signal?: AbortSignal },
		  ) => Promise<AcpElicitationResponse>)
		| undefined;
	readonly #onNotice:
		| ((level: "info" | "warning" | "error", message: string, meta?: Record<string, unknown>) => void)
		| undefined;
	readonly #clock: Clock;
	readonly #logger: BridgeLogger | undefined;
	readonly #imageModelSlug: string;
	readonly #searchModelSlug: string;
	readonly #mediaModelSlug: string;
	readonly #researchModelSlug: string;
	readonly #workflowModelSlug: string;
	readonly #browserModelSlug: string;

	/** Per-profile `#1884` serialization chains for `extractStructuredJson` subprocess calls. */
	readonly #structuredExtractLocks = new Map<string, Promise<void>>();

	constructor(options: AntigravityCapabilitiesOptions) {
		this.#accountRouter = options.accountRouter;
		this.#hostPool = options.hostPool;
		this.#profileStore = options.profileStore;
		this.#modelCatalog = options.modelCatalog;
		this.#defaultCwd = options.defaultCwd ?? (() => process.cwd());
		this.#onInteractivePermissionRequest = options.onInteractivePermissionRequest;
		this.#onInteractiveElicitationRequest = options.onInteractiveElicitationRequest;
		this.#onNotice = options.onNotice;
		this.#clock = options.clock ?? DEFAULT_CLOCK;
		this.#logger = options.logger;
		this.#imageModelSlug = options.imageModelSlug ?? DEFAULT_CAPABILITY_MODEL_SLUG;
		this.#searchModelSlug = options.searchModelSlug ?? DEFAULT_CAPABILITY_MODEL_SLUG;
		this.#mediaModelSlug = options.mediaModelSlug ?? DEFAULT_CAPABILITY_MODEL_SLUG;
		this.#researchModelSlug = options.researchModelSlug ?? DEFAULT_RESEARCH_MODEL_SLUG;
		this.#workflowModelSlug = options.workflowModelSlug ?? DEFAULT_RESEARCH_MODEL_SLUG;
		this.#browserModelSlug = options.browserModelSlug ?? DEFAULT_CAPABILITY_MODEL_SLUG;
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

		const maxImages =
			typeof request.count === "number" && Number.isFinite(request.count) && request.count >= 1
				? Math.trunc(request.count)
				: undefined;
		const resolvedModel = this.#resolveCapabilityModel(this.#imageModelSlug, "low");
		const startedAtMs = this.#clock.now();
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-img-"));
		try {
			fs.chmodSync(tmpDir, 0o700);
		} catch {
			// Best effort on non-POSIX filesystems.
		}

		const inputPaths: string[] = [];
		const excludePaths = new Set<string>();
		const brainSessionDirs = new Set<string>();
		const loadedPaths = new Set<string>();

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
			if (maxImages && maxImages > 1) {
				promptLines.push(`Number of images: ${maxImages}`);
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
				sessionId: options?.sessionId,
				modelId: resolvedModel.baseId,
				modelSlug: resolvedModel.modelSlug,
				effort: "low",
				mode: "accept-edits",
				promptBlocks: [{ type: "text", text: promptLines.join("\n") }],
				signal: options?.signal,
				timeoutMs: DEFAULT_CAPABILITY_TIMEOUT_MS,
				onSessionCreated: (agySessionId, profile) => {
					brainSessionDirs.add(
						path.join(resolveBrainDirForProfile(profile, this.#profileStore), agySessionId),
					);
				},
				onPermissionRequest: async (req, agySessionId, profile) => {
					const title = req.toolCall?.title ?? "";
					const kind = (req.toolCall?.kind ?? "").toLowerCase();
					if (UNSAFE_SHELL_RE.test(title) || UNSAFE_SHELL_RE.test(kind)) {
						return pickRejectOnce(req);
					}
					if (isAllowedSubagentDispatch(req, "image-generator")) {
						return pickAllowOnce(req);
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

			const brainSessionDir = path.join(
				resolveBrainDirForProfile(turn.profile, this.#profileStore),
				turn.agySessionId,
			);
			brainSessionDirs.add(brainSessionDir);

			const images: OmpGeneratedImage[] = [];
			const loadFromCandidates = (paths: readonly string[]): void => {
				for (const filePath of paths) {
					if (maxImages !== undefined && images.length >= maxImages) break;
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
			};

			const candidatePaths = extractImagePathsFromTurn(turn.text, turn.toolUpdates, excludePaths);
			loadFromCandidates(candidatePaths);

			// Fallback: scan session brain artifact dir & tmpDir whenever no valid image was loaded
			// (even when candidatePaths was non-empty but pointed to unreadable/missing files).
			if (images.length === 0) {
				const fallbackPaths = [
					...scanDirectoryForRecentImages(brainSessionDir, startedAtMs, excludePaths),
					...scanDirectoryForRecentImages(tmpDir, startedAtMs, excludePaths),
				];
				loadFromCandidates(fallbackPaths);
			}

			return {
				images,
				text: turn.text.trim() || undefined,
				usage: buildZeroCostUsage(turn.usage),
				model: model.id,
			};
		} finally {
			// Best-effort cleanup of ephemeral image artifacts inside `<appDataDir>/brain/<agySessionId>`.
			cleanupFilesInDirs(
				brainSessionDirs,
				startedAtMs,
				IMAGE_FILE_EXTENSIONS,
				loadedPaths,
				excludePaths,
				0,
			);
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
		const resolvedModel = this.#resolveCapabilityModel(this.#searchModelSlug, "low");

		const lines: string[] = [
			"Use the `search_web` tool to answer the query below with verifiable up-to-date web sources.",
			`Query: ${query}`,
			`Max sources: ${limit}`,
		];
		if (params.recency) {
			lines.push(`Recency window: past ${params.recency}`);
		}
		const includedSites = (params.parsedQuery?.sites ?? []).map(s => s.trim()).filter(Boolean);
		if (includedSites.length > 0) {
			lines.push(`Restrict results to these domains (site:): ${includedSites.join(", ")}`);
		}
		const excludedSites = (params.parsedQuery?.excludedSites ?? []).map(s => s.trim()).filter(Boolean);
		if (excludedSites.length > 0) {
			lines.push(`Exclude results from these domains (-site:): ${excludedSites.join(", ")}`);
		}
		if (params.parsedQuery?.after?.trim()) {
			lines.push(`Published after: ${params.parsedQuery.after.trim()}`);
		}
		if (params.parsedQuery?.before?.trim()) {
			lines.push(`Published before: ${params.parsedQuery.before.trim()}`);
		}
		if (params.parsedQuery?.language?.trim()) {
			lines.push(`Preferred language: ${params.parsedQuery.language.trim()}`);
		}
		const filetypes = (params.parsedQuery?.filetypes ?? []).map(s => s.trim()).filter(Boolean);
		if (filetypes.length > 0) {
			lines.push(`Preferred file types: ${filetypes.join(", ")}`);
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
			sessionId: params.sessionId,
			modelId: resolvedModel.baseId,
			modelSlug: resolvedModel.modelSlug,
			effort: "low",
			mode: "default",
			promptBlocks: [{ type: "text", text: lines.join("\n") }],
			signal: params.signal,
			timeoutMs: params.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS,
			onPermissionRequest: async req => {
				const kind = (req.toolCall?.kind ?? "").toLowerCase();
				const title = req.toolCall?.title ?? "";
				if (READ_ONLY_PERMISSION_KINDS.has(kind) && !UNSAFE_SHELL_RE.test(title) && !UNSAFE_SHELL_RE.test(kind)) {
					return pickAllowOnce(req);
				}
				return pickRejectOnce(req);
			},
		});

		const parsed = parseWebSearchTurnOutput(turn.text, turn.toolUpdates, limit);
		const usage = turn.usage;
		const hasUsageBlock = Boolean(usage) || parsed.searchRequests > 0;
		return {
			provider: WEB_SEARCH_CATALOG_MODEL_ID,
			...(parsed.answer ? { answer: parsed.answer } : {}),
			sources: parsed.sources,
			...(parsed.citations.length > 0 ? { citations: parsed.citations } : {}),
			...(parsed.searchQueries.length > 0 ? { searchQueries: parsed.searchQueries } : {}),
			...(hasUsageBlock
				? {
						usage: {
							...(usage
								? {
										inputTokens: usage.inputTokens,
										outputTokens: usage.outputTokens,
										totalTokens:
											usage.totalTokens ??
											usage.inputTokens +
												usage.outputTokens +
												(usage.cachedReadTokens ?? 0) +
												(usage.cachedWriteTokens ?? 0) +
												(usage.thoughtTokens ?? 0),
									}
								: {}),
							...(parsed.searchRequests > 0 ? { searchRequests: parsed.searchRequests } : {}),
						},
					}
				: {}),
			model: `antigravity:${resolvedModel.modelSlug}`,
			authMode: "acp",
		};
	}

	// ========================================================================
	// 3. Multimodal Local Media Inspection (Audio / Video / PDF / Image)
	// ========================================================================

	async inspectMedia(params: InspectMediaParams): Promise<InspectMediaResult> {
		const cwd = path.resolve(params.cwd ?? this.#defaultCwd());
		const { resolvedPaths, extraDirs, fileDetails } = resolveAndValidateMediaPaths(params.paths, cwd);
		const allowedSet = new Set(resolvedPaths);
		const effort = params.effort ?? "medium";
		const resolvedModel = this.#resolveCapabilityModel(this.#mediaModelSlug, effort);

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
			sessionId: params.sessionId,
			modelId: resolvedModel.baseId,
			modelSlug: resolvedModel.modelSlug,
			effort,
			mode: "plan",
			promptBlocks: [{ type: "text", text: promptLines.join("\n") }],
			signal: params.signal,
			timeoutMs: resolveTimeoutMs(params.timeoutSeconds, DEFAULT_CAPABILITY_TIMEOUT_MS),
			onProgress: params.onProgress,
			onPermissionRequest: async req => {
				const kind = (req.toolCall?.kind ?? "").toLowerCase();
				const title = req.toolCall?.title ?? "";
				if (UNSAFE_SHELL_RE.test(title) || UNSAFE_SHELL_RE.test(kind)) {
					return pickRejectOnce(req);
				}
				if (READ_ONLY_PERMISSION_KINDS.has(kind)) {
					const reqPaths = extractPermissionPaths(req);
					if (
						reqPaths.length > 0 &&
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
			fileDetails,
			model: resolvedModel.modelSlug,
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
		const effort = params.effort ?? "medium";
		const resolvedModel = this.#resolveCapabilityModel(this.#researchModelSlug, effort);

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
			sessionId: params.sessionId,
			modelId: resolvedModel.baseId,
			modelSlug: resolvedModel.modelSlug,
			effort,
			mode: "plan",
			promptBlocks: [{ type: "text", text: promptLines.join("\n") }],
			signal: params.signal,
			timeoutMs: resolveTimeoutMs(params.timeoutSeconds, DEFAULT_CAPABILITY_TIMEOUT_MS),
			onProgress: params.onProgress,
			onPermissionRequest: async req => {
				const kind = (req.toolCall?.kind ?? "").toLowerCase();
				const title = req.toolCall?.title ?? "";
				if (UNSAFE_SHELL_RE.test(title) || UNSAFE_SHELL_RE.test(kind)) {
					return pickRejectOnce(req);
				}
				if (isAllowedSubagentDispatch(req, "research")) {
					return pickAllowOnce(req);
				}
				if (READ_ONLY_PERMISSION_KINDS.has(kind)) {
					return pickAllowOnce(req);
				}
				return pickRejectOnce(req);
			},
		});

		return {
			text: turn.text.trim(),
			scope,
			model: resolvedModel.modelSlug,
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
		const effort = params.effort ?? "medium";
		const resolvedModel = this.#resolveCapabilityModel(this.#workflowModelSlug, effort);

		const promptLines = [
			"Use the `run_workflow` tool to orchestrate parallel or staged subagents for the goal below, then aggregate and verify the final result.",
			"",
			`Workflow goal: ${goal}`,
		];

		const turn = await this.#runTransientTurn({
			capability: "workflow",
			cwd,
			extraDirectories: params.extraDirectories,
			sessionId: params.sessionId,
			modelId: resolvedModel.baseId,
			modelSlug: resolvedModel.modelSlug,
			effort,
			mode: "default",
			promptBlocks: [{ type: "text", text: promptLines.join("\n") }],
			signal: params.signal,
			timeoutMs: resolveTimeoutMs(params.timeoutSeconds, DEFAULT_CAPABILITY_TIMEOUT_MS),
			onProgress: params.onProgress,
			onPermissionRequest: async (req, agySessionId, profile, opts) => {
				if (isWorkflowDispatchPermission(req)) {
					return pickAllowOnce(req);
				}
				if (this.#onInteractivePermissionRequest) {
					return await this.#onInteractivePermissionRequest(req, {
						sessionId: agySessionId,
						profileId: profile.id,
						signal: opts?.signal,
					});
				}
				const kind = (req.toolCall?.kind ?? "").toLowerCase();
				const title = req.toolCall?.title ?? "";
				if (READ_ONLY_PERMISSION_KINDS.has(kind) && !UNSAFE_SHELL_RE.test(title) && !UNSAFE_SHELL_RE.test(kind)) {
					return pickAllowOnce(req);
				}
				return pickRejectOnce(req);
			},
			onElicitationRequest: async (req, agySessionId, profile, opts) => {
				if (this.#onInteractiveElicitationRequest) {
					return await this.#onInteractiveElicitationRequest(req, {
						sessionId: agySessionId,
						profileId: profile.id,
						signal: opts?.signal,
					});
				}
				return { action: "cancel" };
			},
		});

		return {
			text: turn.text.trim(),
			model: resolvedModel.modelSlug,
			profileId: turn.profile.id,
			usage: buildZeroCostUsage(turn.usage),
		};
	}

	// ========================================================================
	// 6. Native `/browser` Subagent Delegation (`antigravity_browser`)
	// ========================================================================

	async runBrowser(params: RunBrowserParams): Promise<RunBrowserResult> {
		const task = params.task?.trim();
		if (!task) {
			throw new Error("antigravity_browser requires a non-empty `task`.");
		}
		let validatedUrl: string | undefined;
		if (params.url !== undefined && params.url.trim().length > 0) {
			validatedUrl = isSafeHttpUrl(params.url);
			if (!validatedUrl) {
				throw new Error("antigravity_browser `url` must be a valid http:// or https:// URL.");
			}
		}

		const cwd = path.resolve(params.cwd ?? this.#defaultCwd());
		const effort = params.effort ?? "medium";
		const resolvedModel = this.#resolveCapabilityModel(this.#browserModelSlug, effort);
		const startedAtMs = this.#clock.now();
		const brainSessionDirs = new Set<string>();

		const promptLines: string[] = [
			"Use the native `/browser` subagent to complete the external web browsing/verification task below.",
			"",
			"STRICT SAFETY RULE: Never solve, click through, wait out, compute, or bypass CAPTCHAs, 'verify you are human', anti-bot challenges, or proof-of-work gates (such as reCAPTCHA, hCaptcha, or Cloudflare Turnstile). If any page is gated by one, stop immediately and report the block clearly.",
			"",
		];
		if (validatedUrl) {
			promptLines.push(`Starting URL: ${validatedUrl}`);
		}
		promptLines.push(
			`Task: ${task}`,
			"",
			"Return a concise, factual summary of observed page state, findings, and visited URLs.",
		);

		let turn: TransientTurnResult | undefined;
		let artifactsCleaned = 0;

		try {
			turn = await this.#runTransientTurn({
				capability: "browser",
				cwd,
				sessionId: params.sessionId,
				modelId: resolvedModel.baseId,
				modelSlug: resolvedModel.modelSlug,
				effort,
				mode: "default",
				promptBlocks: [{ type: "text", text: promptLines.join("\n") }],
				signal: params.signal,
				timeoutMs: resolveTimeoutMs(params.timeoutSeconds, DEFAULT_CAPABILITY_TIMEOUT_MS),
				onProgress: params.onProgress,
				onSessionCreated: (agySessionId, profile) => {
					brainSessionDirs.add(
						path.join(resolveBrainDirForProfile(profile, this.#profileStore), agySessionId),
					);
				},
				onPermissionRequest: async (req, agySessionId, profile, opts) => {
					// Strictly fail-closed headless; interactive forwarding when UI is available
					// (never auto-approves destructive or arbitrary actions).
					if (this.#onInteractivePermissionRequest) {
						return await this.#onInteractivePermissionRequest(req, {
							sessionId: agySessionId,
							profileId: profile.id,
							signal: opts?.signal,
						});
					}
					return pickRejectOnce(req);
				},
				onElicitationRequest: async (req, agySessionId, profile, opts) => {
					if (this.#onInteractiveElicitationRequest) {
						return await this.#onInteractiveElicitationRequest(req, {
							sessionId: agySessionId,
							profileId: profile.id,
							signal: opts?.signal,
						});
					}
					return { action: "cancel" };
				},
			});

			const brainSessionDir = path.join(
				resolveBrainDirForProfile(turn.profile, this.#profileStore),
				turn.agySessionId,
			);
			brainSessionDirs.add(brainSessionDir);

			let artifacts: string[] = [];
			if (params.keepArtifacts === true) {
				artifacts = scanDirectoryForRecentFiles(
					brainSessionDir,
					startedAtMs,
					BROWSER_RECORDING_EXTENSIONS,
					new Set(),
					2,
				);
			} else {
				artifactsCleaned = cleanupFilesInDirs(
					brainSessionDirs,
					startedAtMs,
					BROWSER_RECORDING_EXTENSIONS,
					[],
					new Set(),
					2,
				);
			}

			return {
				text: turn.text.trim(),
				...(validatedUrl ? { url: validatedUrl } : {}),
				artifacts,
				artifactsCleaned,
				model: resolvedModel.modelSlug,
				profileId: turn.profile.id,
				usage: buildZeroCostUsage(turn.usage),
			};
		} finally {
			// Ensure ephemeral recordings are also cleaned up when a browser turn aborts or errors.
			if (!turn && params.keepArtifacts !== true && brainSessionDirs.size > 0) {
				cleanupFilesInDirs(
					brainSessionDirs,
					startedAtMs,
					BROWSER_RECORDING_EXTENSIONS,
					[],
					new Set(),
					2,
				);
			}
		}
	}

	// ========================================================================
	// 7. Opt-in Structured JSON Extraction (`agy -p --json-schema`)
	// ========================================================================

	async extractStructuredJson<T = unknown>(
		params: ExtractStructuredJsonParams,
	): Promise<ExtractStructuredJsonResult<T>> {
		const prompt = params.prompt?.trim();
		if (!prompt) {
			throw new Error("extractStructuredJson requires a non-empty `prompt`.");
		}
		if (!params.jsonSchema || typeof params.jsonSchema !== "object" || Array.isArray(params.jsonSchema)) {
			throw new Error("extractStructuredJson requires a plain object `jsonSchema`.");
		}
		const binaryPath = params.binaryPath?.trim();
		if (!binaryPath) {
			throw new Error("extractStructuredJson requires a non-empty `binaryPath`.");
		}
		if (params.signal?.aborted) {
			throw new Error("Antigravity extract_structured_json aborted.");
		}

		const cwd = path.resolve(params.cwd ?? this.#defaultCwd());
		const requestedModel = params.modelSlug?.trim();
		const resolvedModel = requestedModel
			? this.#resolveCapabilityModel(requestedModel)
			: this.#resolveCapabilityModel(this.#searchModelSlug);

		const routeOutcome = await this.#accountRouter.selectProfile({
			...(params.sessionId ? { sessionId: params.sessionId } : {}),
			cwd,
			modelId: resolvedModel.baseId,
			modelFamily: "gemini",
		});
		if (!routeOutcome.ok) {
			throw new Error(
				`Antigravity extract_structured_json unavailable: ${redactSecrets(routeOutcome.message)}`,
			);
		}
		if (routeOutcome.notifyUser && routeOutcome.reason === "overflow") {
			this.#notifyOverflow(routeOutcome, "extract_structured_json", params.sessionId);
		}

		const profile = routeOutcome.profile;
		const builtEnv = this.#profileStore?.buildAgyRuntimeEnv?.(profile);
		const runtimeArgs = builtEnv?.args ? [...builtEnv.args] : [];
		const runtimeEnv: Record<string, string | undefined> = builtEnv?.env
			? { ...builtEnv.env }
			: { ...process.env };
		runtimeEnv[AGY_DISABLE_AUTO_UPDATE_ENV_KEY] = AGY_DISABLE_AUTO_UPDATE_ENV_VALUE;

		const runner = params.runner ?? createBunAgyCommandRunner();
		const timeoutMs =
			typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
				? Math.min(Math.trunc(params.timeoutMs), MAX_CAPABILITY_TIMEOUT_MS)
				: DEFAULT_STRUCTURED_EXTRACT_TIMEOUT_MS;

		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-schema-"));
		try {
			fs.chmodSync(tmpDir, 0o700);
		} catch {
			// Best effort on non-POSIX filesystems.
		}
		const schemaFile = path.join(tmpDir, "schema.json");

		try {
			fs.writeFileSync(schemaFile, JSON.stringify(params.jsonSchema, null, 2), { mode: 0o600 });
			try {
				fs.chmodSync(schemaFile, 0o600);
			} catch {
				// Best effort on non-POSIX filesystems.
			}

			const args: string[] = [
				...runtimeArgs,
				"-p",
				prompt,
				"--output-format",
				"json",
				"--json-schema",
				schemaFile,
			];
			if (requestedModel) {
				args.push("--model", resolvedModel.modelSlug);
			}
			assertCompliantAgyArgs(args);

			return await this.#serializeStructuredExtract(profile.id, params.signal, async () => {
				try {
					const res = await runner.exec(binaryPath, args, {
						cwd,
						env: runtimeEnv,
						timeoutMs,
						signal: params.signal,
					});

					if (params.signal?.aborted) {
						this.#accountRouter.releaseHalfOpenProbe?.(profile.id, "gemini", resolvedModel.baseId);
						throw new Error("Antigravity extract_structured_json aborted.");
					}

					const combinedErr = `${res.stderr}\n${res.stdout}`.trim();
					if (res.exitCode !== 0) {
						const classified = classifyAgyError(
							combinedErr || `agy exited with code ${res.exitCode}`,
							undefined,
							this.#clock.now(),
						);
						this.#accountRouter.recordError(profile.id, classified, "gemini", resolvedModel.baseId);
						if (classified.kind === "tos_violation") {
							this.#onNotice?.("error", classified.message, {
								code: classified.code,
								status: classified.status,
								profileId: profile.id,
								capability: "extract_structured_json",
								...(params.sessionId ? { sessionId: params.sessionId } : {}),
							});
						}
						throw new Error(redactSecrets(classified.message));
					}

					const deceptive = detectDeceptiveEndTurnNotice(res.stdout, this.#clock.now());
					if (deceptive) {
						this.#accountRouter.recordError(profile.id, deceptive, "gemini", resolvedModel.baseId);
						if (deceptive.kind === "tos_violation") {
							this.#onNotice?.("error", deceptive.message, {
								code: deceptive.code,
								status: deceptive.status,
								profileId: profile.id,
								capability: "extract_structured_json",
								...(params.sessionId ? { sessionId: params.sessionId } : {}),
							});
						}
						throw new Error(redactSecrets(deceptive.message));
					}

					const data = parseStructuredJsonStdout(res.stdout) as T;
					this.#accountRouter.recordSuccess(profile.id, "gemini", resolvedModel.baseId);
					return {
						data,
						rawStdout: redactSecrets(res.stdout),
						profileId: profile.id,
						...(requestedModel ? { model: resolvedModel.modelSlug } : {}),
					};
				} catch (err) {
					if (params.signal?.aborted || isAbortError(err)) {
						this.#accountRouter.releaseHalfOpenProbe?.(profile.id, "gemini", resolvedModel.baseId);
					}
					throw err instanceof Error ? new Error(redactSecrets(err.message)) : new Error(redactSecrets(String(err)));
				}
			});
		} finally {
			try {
				fs.rmSync(tmpDir, { recursive: true, force: true });
			} catch {
				// Best-effort temp schema cleanup.
			}
		}
	}

	// ========================================================================
	// Private Helpers
	// ========================================================================

	#resolveCapabilityModel(preferredId: string, effort?: Effort): { baseId: string; modelSlug: string } {
		if (this.#modelCatalog) {
			try {
				const resolved = this.#modelCatalog.resolveForTurn(preferredId, effort);
				if (resolved && typeof resolved.modelSlug === "string" && resolved.modelSlug.trim().length > 0) {
					return {
						baseId: resolved.baseId?.trim() || preferredId,
						modelSlug: resolved.modelSlug.trim(),
					};
				}
			} catch {
				// Fall back to configured slug on unexpected catalog errors.
			}
		}
		return { baseId: preferredId, modelSlug: preferredId };
	}

	#notifyOverflow(decision: RouteDecision, capability: string, sessionId?: string): void {
		const from = decision.overflowFrom ? ` from "${decision.overflowFrom}"` : "";
		const reason = decision.overflowReason ? ` (${decision.overflowReason})` : "";
		this.#onNotice?.(
			"warning",
			`Antigravity ${capability} routed${from} to overflow profile "${decision.profile.id}"${reason}.`,
			{
				overflow: true,
				capability,
				profileId: decision.profile.id,
				overflowFrom: decision.overflowFrom,
				overflowReason: decision.overflowReason,
				billingClass: decision.profile.billingClass,
				...(sessionId ? { sessionId } : {}),
			},
		);
	}

	async #serializeStructuredExtract<T>(
		profileId: string,
		signal: AbortSignal | undefined,
		fn: () => Promise<T>,
	): Promise<T> {
		if (signal?.aborted) {
			throw new Error("Antigravity extract_structured_json aborted.");
		}
		const prev = this.#structuredExtractLocks.get(profileId) ?? Promise.resolve();
		let release!: () => void;
		const gate = new Promise<void>(resolve => {
			release = resolve;
		});
		const chain = prev.then(() => gate);
		this.#structuredExtractLocks.set(profileId, chain);
		try {
			if (signal) {
				await new Promise<void>((resolve, reject) => {
					const onAbort = (): void => {
						reject(new Error("Antigravity extract_structured_json aborted."));
					};
					if (signal.aborted) {
						onAbort();
						return;
					}
					signal.addEventListener("abort", onAbort, { once: true });
					void prev.then(() => {
						signal.removeEventListener("abort", onAbort);
						resolve();
					});
				});
			} else {
				await prev;
			}
			if (signal?.aborted) {
				throw new Error("Antigravity extract_structured_json aborted.");
			}
			return await fn();
		} finally {
			release();
			if (this.#structuredExtractLocks.get(profileId) === chain) {
				this.#structuredExtractLocks.delete(profileId);
			}
		}
	}

	// ========================================================================
	// Shared Transient ACP Turn Runner (No Disk Persistence, No MCP Recursion)
	// ========================================================================

	async #runTransientTurn(params: {
		capability: string;
		cwd: string;
		extraDirectories?: string[];
		sessionId?: string;
		modelId: string;
		modelSlug: string;
		effort: Effort;
		mode: AgySessionMode;
		promptBlocks: AcpPromptContentBlock[];
		signal?: AbortSignal;
		timeoutMs: number;
		onProgress?: (event: CapabilityProgressEvent) => void;
		onSessionCreated?: (agySessionId: string, profile: AccountProfile) => void;
		onPermissionRequest: (
			req: AcpPermissionRequest,
			agySessionId: string,
			profile: AccountProfile,
			options?: { signal?: AbortSignal },
		) => Promise<AcpPermissionResponse>;
		onElicitationRequest?: (
			req: AcpElicitationRequest,
			agySessionId: string,
			profile: AccountProfile,
			options?: { signal?: AbortSignal },
		) => Promise<AcpElicitationResponse>;
	}): Promise<TransientTurnResult> {
		if (params.signal?.aborted) {
			throw new Error(`Antigravity ${params.capability} aborted.`);
		}

		const selectRoute = async (): Promise<RouteOutcome> =>
			await this.#accountRouter.selectProfile({
				...(params.sessionId ? { sessionId: params.sessionId } : {}),
				cwd: params.cwd,
				modelId: params.modelId,
				modelFamily: "gemini",
			});

		let currentRoute = await selectRoute();
		if (!currentRoute.ok) {
			throw new Error(`Antigravity ${params.capability} unavailable: ${redactSecrets(currentRoute.message)}`);
		}
		if (currentRoute.notifyUser && currentRoute.reason === "overflow") {
			this.#notifyOverflow(currentRoute, params.capability, params.sessionId);
		}

		const abortController = new AbortController();
		const onParentAbort = (): void => {
			if (!abortController.signal.aborted) {
				abortController.abort(params.signal?.reason ?? new Error(`Antigravity ${params.capability} aborted.`));
			}
		};
		if (params.signal) {
			if (params.signal.aborted) {
				this.#accountRouter.releaseHalfOpenProbe?.(currentRoute.profile.id, "gemini", params.modelId);
				throw new Error(`Antigravity ${params.capability} aborted.`);
			}
			params.signal.addEventListener("abort", onParentAbort, { once: true });
		}

		const deadline =
			params.timeoutMs > 0
				? new ParkPausableDeadline(params.timeoutMs, this.#clock, () => {
						if (!abortController.signal.aborted) {
							abortController.abort(
								new Error(
									`Antigravity ${params.capability} timed out after ${formatTimeoutDuration(params.timeoutMs)}.`,
								),
							);
						}
					})
				: undefined;

		let lastProgressAtMs = Number.NEGATIVE_INFINITY;
		let pendingProgress: CapabilityProgressEvent | undefined;
		let progressTimer: Timer | undefined;
		let turnFinished = false;

		const clearProgressTimer = (): void => {
			if (progressTimer !== undefined) {
				clearTimeout(progressTimer);
				progressTimer = undefined;
			}
		};

		const deliverProgress = (event: CapabilityProgressEvent): void => {
			if (!params.onProgress || turnFinished) return;
			const safeEvent: CapabilityProgressEvent = {
				phase: event.phase,
				message: sanitizeProgressMessage(event.message),
				...(event.toolTitle ? { toolTitle: sanitizeProgressMessage(event.toolTitle, 80) } : {}),
			};
			lastProgressAtMs = this.#clock.now();
			pendingProgress = undefined;
			try {
				params.onProgress(safeEvent);
			} catch {
				// Never allow UI progress callbacks to crash a capability turn.
			}
		};

		const emitProgress = (event: CapabilityProgressEvent, immediate = false): void => {
			if (!params.onProgress || turnFinished) return;
			const now = this.#clock.now();
			const elapsed = now - lastProgressAtMs;
			if (immediate || elapsed >= PROGRESS_THROTTLE_MS) {
				clearProgressTimer();
				deliverProgress(event);
				return;
			}
			pendingProgress = event;
			if (progressTimer === undefined) {
				const waitMs = Math.max(1, PROGRESS_THROTTLE_MS - elapsed);
				progressTimer = setTimeout(() => {
					progressTimer = undefined;
					if (!turnFinished && pendingProgress) {
						deliverProgress(pendingProgress);
					}
				}, waitMs);
				progressTimer.unref?.();
			}
		};

		let authRetried = false;
		let overflowRetried = false;

		try {
			while (true) {
				const profile = currentRoute.profile;
				const ephemeralKey = `ephemeral_${params.capability}_${crypto.randomUUID()}`;
				let lease: CapabilitiesHostLeaseLike | undefined;
				let unbind: (() => void) | undefined;
				let agySessionId = "";
				let toolsStartedCount = 0;
				const startedToolIds = new Set<string>();
				let shouldContinueRetry = false;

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
					params.onSessionCreated?.(agySessionId, profile);

					await this.#hostPool.applySessionConfig(lease.client, sessionInfo, {
						model: params.modelId,
						modelSlug: params.modelSlug,
						effort: params.effort,
						mode: params.mode,
						alwaysReapply: false,
					});

					const sanitizer = new SystemMessageStreamSanitizer();
					let text = "";
					const toolMap = new Map<string, CapabilityToolRecord>();
					let latestUsage: AcpTurnUsage | undefined;

					unbind = lease.bindSession(agySessionId, {
						onSessionUpdate: (update: AcpSessionUpdate) => {
							if (update.kind === "agent_message_chunk") {
								const chunk = sanitizer.push(update.text);
								text += chunk;
								if (chunk.trim().length > 0) {
									emitProgress({
										phase: "streaming",
										message: `Receiving response (${text.length} chars)…`,
									});
								}
							} else if (update.kind === "tool_call") {
								startedToolIds.add(update.toolCallId);
								toolsStartedCount = startedToolIds.size;
								const existing = toolMap.get(update.toolCallId);
								const locations = (update.locations ?? []).map(l => l.path).filter(Boolean);
								const title = update.title || existing?.title || "tool";
								toolMap.set(update.toolCallId, {
									toolCallId: update.toolCallId,
									title,
									toolKind: update.toolKind ?? existing?.toolKind,
									rawInput: update.rawInput ?? existing?.rawInput,
									status: update.status ?? existing?.status,
									output: existing?.output,
									rawOutput: existing?.rawOutput,
									locations: Array.from(new Set([...(existing?.locations ?? []), ...locations])),
								});
								emitProgress({
									phase: "tool_call",
									toolTitle: title,
									message: `Running ${title}…`,
								});
							} else if (update.kind === "tool_call_update") {
								startedToolIds.add(update.toolCallId);
								toolsStartedCount = startedToolIds.size;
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
								emitProgress({
									phase: "tool_call",
									toolTitle: existing.title,
									message: existing.status
										? `${existing.title} (${existing.status})`
										: existing.title,
								});
							} else if (update.kind === "plan") {
								const activeStep =
									update.entries.find(e => e.status === "in_progress") ?? update.entries[0];
								const summary = activeStep?.content
									? `Plan: ${activeStep.content}`
									: `Plan (${update.entries.length} steps)`;
								emitProgress({
									phase: "plan",
									message: summary,
								});
							} else if (update.kind === "usage_update" && update.used !== undefined) {
								latestUsage = {
									inputTokens: update.used,
									outputTokens: latestUsage?.outputTokens ?? 0,
									cachedReadTokens: latestUsage?.cachedReadTokens,
									cachedWriteTokens: latestUsage?.cachedWriteTokens,
									thoughtTokens: latestUsage?.thoughtTokens,
									totalTokens: update.used,
								};
							}
						},
						onPermissionRequest: async (req, opts) => {
							deadline?.pause();
							const combined = createCombinedAbortSignal(opts?.signal, abortController.signal);
							emitProgress(
								{
									phase: "waiting_approval",
									toolTitle: req.toolCall?.title,
									message: `Awaiting permission${req.toolCall?.title ? `: ${req.toolCall.title}` : ""}…`,
								},
								true,
							);
							try {
								return await params.onPermissionRequest(req, agySessionId, profile, {
									signal: combined.signal,
								});
							} finally {
								combined.cleanup();
								deadline?.resume();
							}
						},
						onElicitationRequest: async (req, opts) => {
							deadline?.pause();
							const combined = createCombinedAbortSignal(opts?.signal, abortController.signal);
							emitProgress(
								{
									phase: "waiting_input",
									message: `Awaiting user input: ${req.message}`,
								},
								true,
							);
							try {
								if (params.onElicitationRequest) {
									return await params.onElicitationRequest(req, agySessionId, profile, {
										signal: combined.signal,
									});
								}
								return { action: "cancel" };
							} finally {
								combined.cleanup();
								deadline?.resume();
							}
						},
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
						throw new ClassifiedTurnError(deceptive);
					}

					const finalUsage = promptResult.usage ?? latestUsage;
					this.#accountRouter.recordSuccess(profile.id, "gemini", params.modelId);
					this.#logger?.debug("Antigravity capability turn completed", {
						capability: params.capability,
						profileId: profile.id,
						model: params.modelSlug,
						inputTokens: finalUsage?.inputTokens,
						outputTokens: finalUsage?.outputTokens,
						cachedReadTokens: finalUsage?.cachedReadTokens,
						thoughtTokens: finalUsage?.thoughtTokens,
					});
					return {
						agySessionId,
						profile,
						text,
						toolUpdates: Array.from(toolMap.values()),
						usage: finalUsage,
						stopReason: promptResult.stopReason,
					};
				} catch (err) {
					const aborted = abortController.signal.aborted || params.signal?.aborted === true || isAbortError(err);
					if (aborted) {
						this.#accountRouter.releaseHalfOpenProbe?.(profile.id, "gemini", params.modelId);
						const abortReason = abortController.signal.reason;
						const abortMsg =
							abortReason instanceof Error
								? abortReason.message
								: extractErrorMessage(err);
						this.#logger?.warn("Antigravity capability turn aborted or timed out", {
							capability: params.capability,
							profileId: profile.id,
							error: redactSecrets(abortMsg),
						});
						throw new Error(redactSecrets(abortMsg));
					}

					const msg = extractErrorMessage(err);
					const statusHint = extractStatusHint(err);
					const classified =
						err instanceof ClassifiedTurnError
							? err.classified
							: classifyAgyError(msg, statusHint, this.#clock.now());

					const canFailover = toolsStartedCount === 0 && !abortController.signal.aborted;

					// 1. 403 TOS_VIOLATION is strictly terminal — NEVER retry, NEVER rotate!
					if (classified.kind === "tos_violation") {
						this.#accountRouter.recordError(profile.id, classified, "gemini", params.modelId);
						this.#onNotice?.("error", classified.message, {
							code: classified.code,
							status: classified.status,
							profileId: profile.id,
							capability: params.capability,
							...(params.sessionId ? { sessionId: params.sessionId } : {}),
						});
						this.#logger?.warn("Antigravity capability turn blocked by ToS violation", {
							capability: params.capability,
							profileId: profile.id,
							error: redactSecrets(classified.message),
						});
						throw new Error(redactSecrets(classified.message));
					}

					// 2. Bounded 1x pre-tool 401 re-authentication retry ONLY when toolsStartedCount === 0.
					if (
						classified.kind === "auth_required" &&
						canFailover &&
						!authRetried &&
						lease &&
						typeof lease.client.authenticate === "function"
					) {
						authRetried = true;
						this.#logger?.info("Attempting bounded 1x pre-tool ACP re-authentication for capability", {
							capability: params.capability,
							profileId: profile.id,
						});
						try {
							await lease.client.authenticate(profile.authMethod);
							shouldContinueRetry = true;
						} catch (reauthErr) {
							this.#logger?.warn("Capability ACP re-authentication failed", {
								capability: params.capability,
								profileId: profile.id,
								error: redactSecrets(extractErrorMessage(reauthErr)),
							});
						}
					}

					if (!shouldContinueRetry) {
						this.#accountRouter.recordError(profile.id, classified, "gemini", params.modelId);

						// 3. Bounded 1x pre-tool failover on rotatable 429 ONLY when toolsStartedCount === 0.
						if (classified.rotatable && canFailover && !overflowRetried) {
							overflowRetried = true;
							const nextRoute = await selectRoute();
							if (nextRoute.ok && nextRoute.profile.id !== profile.id) {
								currentRoute = nextRoute;
								if (nextRoute.notifyUser && nextRoute.reason === "overflow") {
									this.#notifyOverflow(nextRoute, params.capability, params.sessionId);
								}
								shouldContinueRetry = true;
							} else if (nextRoute.ok) {
								// Same profile returned: release any acquired half_open probe and fail cleanly.
								this.#accountRouter.releaseHalfOpenProbe?.(
									nextRoute.profile.id,
									"gemini",
									params.modelId,
								);
							}
						}
					}

					if (!shouldContinueRetry) {
						this.#logger?.warn("Antigravity capability turn failed", {
							capability: params.capability,
							profileId: profile.id,
							status: classified.status,
							error: redactSecrets(msg),
						});
						throw new Error(redactSecrets(msg));
					}
				} finally {
					unbind?.();
					if (lease && agySessionId) {
						await closeSessionBounded(lease.client, agySessionId, SESSION_CLOSE_TIMEOUT_MS);
					}
					lease?.release();
				}
			}
		} finally {
			turnFinished = true;
			clearProgressTimer();
			deadline?.dispose();
			if (params.signal) {
				params.signal.removeEventListener("abort", onParentAbort);
			}
		}
	}
}
