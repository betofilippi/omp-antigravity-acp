/**
 * Compliant ACP turn-prompt builder with cross-provider / compaction delta sync.
 *
 * Strictly enforces Google ToS §6:
 * - NEVER reads, inspects, rewrites, or forwards `context.systemPrompt`.
 * - NEVER alters, scrubs, or perturbs user strings.
 * - NEVER injects outer-harness identity overrides or tool-steering notes.
 * - Keeps pure-Antigravity resumed sessions byte-stable for prompt cache hits.
 * - Enforces the 3 MiB outbound ACP frame ceiling, trimming oldest delta history first.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	MAX_AGY_USER_REQUEST_TEXT_BYTES,
	MAX_EMBEDDED_CONTEXT_BYTES,
	MAX_OUTBOUND_FRAME_BYTES,
	clipDisplayCardText,
	fnv1aHex,
	redactSecrets,
} from "./compliance.ts";
import type {
	AcpPromptContentBlock,
	AssistantMessage,
	ContextMessage,
	DeltaLedgerEntry,
	NativeFileOperation,
	OmpContext,
	ToolResultMessage,
	UserMessage,
} from "./types.ts";

export const DEVELOPER_REMINDER_NOTICE =
	"[antigravity-acp] Developer follow-up noted; awaiting next user prompt.";

export const OVERSIZED_IMAGE_OMITTED_NOTICE =
	"[image omitted: base64 payload exceeded 3 MiB ACP frame limit]";

const DELTA_URI_PREFIX = "omp://session/context-delta/";
const MAX_OLD_TOOL_RESULT_CHARS = 4_000;
const MAX_NATIVE_FILE_OPS_IN_DELTA = 50;
const DEFAULT_MAX_RESOURCE_LINKS = 16;
const MAX_RESOURCE_LINK_NAME_CHARS = 120;
/** Conservative overhead agy adds when rendering an embeddedContext resource ("Content of <uri>:\n...\n"). */
const RESOURCE_RENDER_OVERHEAD_BYTES = 128;
/** Conservative overhead agy adds when rendering a resource_link reference line. */
const RESOURCE_LINK_RENDER_OVERHEAD_BYTES = 32;

const EXTENSION_MIME_TYPES: Readonly<Record<string, string>> = {
	".ts": "text/typescript",
	".tsx": "text/tsx",
	".mts": "text/typescript",
	".cts": "text/typescript",
	".js": "text/javascript",
	".jsx": "text/jsx",
	".mjs": "text/javascript",
	".cjs": "text/javascript",
	".json": "application/json",
	".jsonl": "application/x-ndjson",
	".md": "text/markdown",
	".markdown": "text/markdown",
	".txt": "text/plain",
	".log": "text/plain",
	".csv": "text/csv",
	".tsv": "text/tab-separated-values",
	".yaml": "application/yaml",
	".yml": "application/yaml",
	".toml": "application/toml",
	".xml": "application/xml",
	".html": "text/html",
	".htm": "text/html",
	".css": "text/css",
	".scss": "text/x-scss",
	".sql": "application/sql",
	".sh": "text/x-shellscript",
	".bash": "text/x-shellscript",
	".py": "text/x-python",
	".rs": "text/x-rust",
	".go": "text/x-go",
	".java": "text/x-java-source",
	".c": "text/x-c",
	".h": "text/x-c",
	".cpp": "text/x-c++",
	".hpp": "text/x-c++",
	".pdf": "application/pdf",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".svg": "image/svg+xml",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".ogg": "audio/ogg",
	".opus": "audio/opus",
	".m4a": "audio/mp4",
	".flac": "audio/flac",
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".webm": "video/webm",
};

const COMPACTION_MARKER_RE =
	/(?:<summary>[\s\S]*<\/summary>|<compaction(?:_summary)?>|compacted into the following summary|conversation history before this point was compacted|previous conversation summary:)/i;

export interface AcpResourceLinkBlock {
	type: "resource_link";
	uri: string;
	name?: string;
	mimeType?: string;
}

export interface ResourceLinkInput {
	/** Web URL (`http://`/`https://`), `file://` URI, or local path (optionally with `#L10` / `#L10-L20` or `:10` / `:10-20`). */
	uriOrPath: string;
	name?: string;
	mimeType?: string;
	/** Optional 1-based start line for local files (encoded as `#L<start>` or `#L<start>-L<end>`). */
	startLine?: number;
	/** Optional 1-based inclusive end line for local files. */
	endLine?: number;
}

export interface BuildResourceLinkBlocksOptions {
	/** Optional base directory for resolving relative local file paths. */
	cwd?: string;
	/** Maximum number of `resource_link` blocks to return (default 16). */
	maxLinks?: number;
	/** Optional maximum serialized JSON byte budget for the returned blocks. */
	maxBytes?: number;
	/** When true, only emit local file links that exist as regular files on disk. */
	onlyExistingFiles?: boolean;
	/** Minimum local file size in bytes when `onlyExistingFiles` is true (default 0; preserves 0-byte files). */
	minFileBytes?: number;
}

export interface ExtractResourceLinksOptions {
	/** Optional base directory for resolving relative `@path` file references. */
	cwd?: string;
	/** When true (default), only extract local file references that exist as regular files on disk. */
	onlyExistingFiles?: boolean;
	/** Minimum local file size in bytes when `onlyExistingFiles` is true (default 0). */
	minFileBytes?: number;
	/** Maximum number of extracted link inputs to return (default 16). */
	maxLinks?: number;
}

export interface BuiltTurnPrompt {
	blocks: AcpPromptContentBlock[];
	isDeveloperReminderOnly: boolean;
	reminderNotice?: string;
	syncedTurnHash?: string;
	syncedDeltaLedger?: DeltaLedgerEntry[];
	compactionHash?: string;
	byteLength: number;
	truncated: boolean;
}

export interface BuildCompliantTurnPromptParams {
	context: OmpContext;
	providerId: string;
	isResumedSession: boolean;
	lastSyncedTurnHash?: string;
	/** Per-entry delta ledger from the last synced turn so in-place OMP tool-result pruning stays deduplicated. */
	lastSyncedDeltaLedger?: readonly DeltaLedgerEntry[];
	lastCompactionHash?: string;
	maxFrameBytes?: number;
	/** Max combined UTF-8 text bytes (embedded context + user text) before trimming context resources. */
	maxUserRequestTextBytes?: number;
	/** Max UTF-8 bytes allocated specifically to embedded context resources (compaction + delta). */
	maxEmbeddedContextBytes?: number;
	/** Optional explicit `resource_link` references (local files, line ranges, web URLs) attached without inlining file text. */
	resourceLinks?: readonly (string | ResourceLinkInput)[];
	/** Optional workspace root used to resolve relative paths in `resourceLinks` or auto-extracted links. */
	cwd?: string;
	/**
	 * When true, extract `resource_link` blocks for web URLs and existing local files
	 * referenced in the latest user turn while keeping user text 100% verbatim.
	 */
	autoExtractResourceLinks?: boolean;
	/** Minimum local file size in bytes for auto-extracted local file `resource_link` blocks (default 0). */
	minAutoLinkFileBytes?: number;
	/** Maximum number of `resource_link` blocks attached per turn (default 16). */
	maxResourceLinks?: number;
}

function measureBlocksBytes(blocks: readonly AcpPromptContentBlock[]): number {
	return Buffer.byteLength(JSON.stringify(blocks), "utf8");
}

function measureUserTextBytes(blocks: readonly AcpPromptContentBlock[]): number {
	let total = 0;
	for (const block of blocks) {
		if (block.type === "text") {
			total += Buffer.byteLength(block.text, "utf8") + 4;
		}
	}
	return total;
}

function measureEmbeddedResourceBytes(
	compText: string | undefined,
	deltaText: string | undefined,
): number {
	let total = 0;
	if (compText) total += Buffer.byteLength(compText, "utf8") + RESOURCE_RENDER_OVERHEAD_BYTES;
	if (deltaText) total += Buffer.byteLength(deltaText, "utf8") + RESOURCE_RENDER_OVERHEAD_BYTES;
	return total;
}

function measureResourceLinkRenderBytes(links: readonly AcpResourceLinkBlock[]): number {
	let total = 0;
	for (const link of links) {
		total +=
			Buffer.byteLength(link.uri, "utf8") +
			(link.name ? Buffer.byteLength(link.name, "utf8") : 0) +
			RESOURCE_LINK_RENDER_OVERHEAD_BYTES;
	}
	return total;
}

function stripTrailingProsePunctuation(raw: string): string {
	let cleaned = raw.trim();
	// Trim wrapping angle brackets or quotes/backticks if present.
	while (cleaned.length > 0 && /^['"`<]/.test(cleaned)) {
		cleaned = cleaned.slice(1);
	}
	while (cleaned.length > 0) {
		const last = cleaned[cleaned.length - 1];
		if (!last) break;
		if (last === "." || last === "," || last === ";" || last === ":" || last === "!" || last === "?" || last === "'" || last === '"' || last === "`" || last === ">") {
			cleaned = cleaned.slice(0, -1);
			continue;
		}
		if (last === ")" || last === "]" || last === "}") {
			const openChar = last === ")" ? "(" : last === "]" ? "[" : "{";
			let openCount = 0;
			let closeCount = 0;
			for (let i = 0; i < cleaned.length; i++) {
				const ch = cleaned[i];
				if (ch === openChar) openCount += 1;
				else if (ch === last) closeCount += 1;
			}
			if (closeCount > openCount) {
				cleaned = cleaned.slice(0, -1);
				continue;
			}
		}
		break;
	}
	return cleaned;
}

function parsePositiveLineNumber(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	const n = Math.trunc(value);
	return n >= 1 ? n : undefined;
}

function parseLineRangeFragment(fragment: string): { startLine?: number; endLine?: number } {
	const trimmed = fragment.replace(/^#/, "").trim();
	if (!trimmed) return {};
	const match = /^L(\d+)(?:-L?(\d+))?$/i.exec(trimmed);
	if (!match?.[1]) return {};
	const startLine = parsePositiveLineNumber(Number(match[1]));
	if (!startLine) return {};
	const parsedEnd = match[2] ? parsePositiveLineNumber(Number(match[2])) : undefined;
	const endLine = parsedEnd !== undefined && parsedEnd >= startLine ? parsedEnd : undefined;
	return { startLine, endLine };
}

function splitPathAndLineRange(rawPath: string): {
	basePath: string;
	startLine?: number;
	endLine?: number;
} {
	const hashMatch = /^(.*?)#(L\d+(?:-L?\d+)?)$/i.exec(rawPath);
	if (hashMatch?.[1] && hashMatch[2]) {
		const parsed = parseLineRangeFragment(hashMatch[2]);
		return {
			basePath: hashMatch[1],
			startLine: parsed.startLine,
			endLine: parsed.endLine,
		};
	}

	const colonMatch = /^(.*?):(\d+)(?:-(\d+))?$/.exec(rawPath);
	if (colonMatch?.[1] && colonMatch[2]) {
		const startLine = parsePositiveLineNumber(Number(colonMatch[2]));
		if (startLine !== undefined) {
			const parsedEnd = colonMatch[3] ? parsePositiveLineNumber(Number(colonMatch[3])) : undefined;
			const endLine = parsedEnd !== undefined && parsedEnd >= startLine ? parsedEnd : undefined;
			return {
				basePath: colonMatch[1],
				startLine,
				endLine,
			};
		}
	}

	return { basePath: rawPath };
}

function inferMimeTypeForPath(filePath: string): string | undefined {
	const ext = path.extname(filePath).toLowerCase();
	if (!ext) return undefined;
	return EXTENSION_MIME_TYPES[ext];
}

function clipResourceLinkName(name: string): string {
	const trimmed = name.trim();
	if (trimmed.length <= MAX_RESOURCE_LINK_NAME_CHARS) return trimmed;
	return `${trimmed.slice(0, MAX_RESOURCE_LINK_NAME_CHARS - 1)}…`;
}

function normalizeResourceLinkInput(
	raw: string | ResourceLinkInput,
	options?: BuildResourceLinkBlocksOptions,
): AcpResourceLinkBlock | undefined {
	const input: ResourceLinkInput = typeof raw === "string" ? { uriOrPath: raw } : raw;
	const cleaned = stripTrailingProsePunctuation(input.uriOrPath);
	if (!cleaned) return undefined;

	// 1. Web URLs (`http://` / `https://`)
	if (/^https?:\/\//i.test(cleaned)) {
		let parsed: URL;
		try {
			parsed = new URL(cleaned);
		} catch {
			return undefined;
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		// Never embed URL credentials inside outbound resource_link blocks.
		if (parsed.username || parsed.password) return undefined;

		const defaultName =
			parsed.pathname && parsed.pathname !== "/"
				? `${parsed.hostname}${parsed.pathname}`
				: parsed.hostname;
		const name = clipResourceLinkName(input.name?.trim() || defaultName);
		const mimeType = input.mimeType?.trim();
		const block: AcpResourceLinkBlock = {
			type: "resource_link",
			uri: parsed.href,
		};
		if (name) block.name = name;
		if (mimeType) block.mimeType = mimeType;
		return block;
	}

	// 2. Reject non-file URI schemes (e.g., `xd://`, `ftp://`, `javascript:`, `data:`, `mailto:`),
	//    while allowing bare filenames with `:line` / `:start-end` suffixes like `README.md:10-20`.
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cleaned) && !/^file:\/\//i.test(cleaned)) {
		return undefined;
	}
	const colonSchemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]{1,}):(.*)$/.exec(cleaned);
	if (
		colonSchemeMatch?.[1] &&
		!/^file$/i.test(colonSchemeMatch[1]) &&
		!/^\d+(?:-\d+)?$/.test(colonSchemeMatch[2] ?? "")
	) {
		return undefined;
	}

	// 3. Local file paths and `file://` URIs (with optional line ranges).
	let rawLocalPath: string;
	let parsedStart: number | undefined;
	let parsedEnd: number | undefined;

	if (/^file:\/\//i.test(cleaned)) {
		let parsed: URL;
		try {
			parsed = new URL(cleaned);
		} catch {
			return undefined;
		}
		if (parsed.protocol !== "file:") return undefined;
		const range = parseLineRangeFragment(parsed.hash);
		parsedStart = range.startLine;
		parsedEnd = range.endLine;
		parsed.hash = "";
		parsed.search = "";
		try {
			rawLocalPath = fileURLToPath(parsed);
		} catch {
			return undefined;
		}
	} else {
		const withoutAt = cleaned.startsWith("@") ? cleaned.slice(1) : cleaned;
		const split = splitPathAndLineRange(withoutAt);
		rawLocalPath = split.basePath;
		parsedStart = split.startLine;
		parsedEnd = split.endLine;
	}

	if (!rawLocalPath) return undefined;

	let resolvedPath: string;
	if (path.isAbsolute(rawLocalPath)) {
		resolvedPath = path.resolve(rawLocalPath);
	} else if (options?.cwd) {
		resolvedPath = path.resolve(options.cwd, rawLocalPath);
	} else {
		return undefined;
	}

	if (options?.onlyExistingFiles) {
		const minBytes = Math.max(0, options.minFileBytes ?? 0);
		try {
			const stat = fs.statSync(resolvedPath);
			if (!stat.isFile()) return undefined;
			if (stat.size < minBytes) return undefined;
		} catch {
			return undefined;
		}
	}

	const explicitStart = parsePositiveLineNumber(input.startLine);
	const explicitEnd = parsePositiveLineNumber(input.endLine);
	const startLine = explicitStart ?? parsedStart;
	const candidateEnd = explicitEnd ?? (explicitStart === undefined ? parsedEnd : undefined);
	const endLine =
		startLine !== undefined && candidateEnd !== undefined && candidateEnd > startLine
			? candidateEnd
			: undefined;

	const baseUri = pathToFileURL(resolvedPath).href;
	const fragment =
		startLine !== undefined
			? endLine !== undefined
				? `#L${startLine}-L${endLine}`
				: `#L${startLine}`
			: "";
	const uri = `${baseUri}${fragment}`;

	const rangeLabel =
		startLine !== undefined
			? endLine !== undefined
				? `:${startLine}-${endLine}`
				: `:${startLine}`
			: "";
	const defaultName = `${path.basename(resolvedPath) || resolvedPath}${rangeLabel}`;
	const name = clipResourceLinkName(input.name?.trim() || defaultName);
	const mimeType = input.mimeType?.trim() || inferMimeTypeForPath(resolvedPath);

	const block: AcpResourceLinkBlock = {
		type: "resource_link",
		uri,
	};
	if (name) block.name = name;
	if (mimeType) block.mimeType = mimeType;
	return block;
}

/**
 * Build compliant ACP `resource_link` prompt blocks for local files (with optional
 * `#L<start>-L<end>` line ranges) and web URLs (`http://`/`https://`).
 *
 * Deduplicates by normalized URI and respects `maxLinks` / `maxBytes` budgets without
 * ever inlining file bytes or altering user prompt text.
 */
export function buildResourceLinkBlocks(
	inputs: readonly (string | ResourceLinkInput)[],
	options?: BuildResourceLinkBlocksOptions,
): AcpResourceLinkBlock[] {
	const maxLinks = Math.max(0, Math.trunc(options?.maxLinks ?? DEFAULT_MAX_RESOURCE_LINKS));
	if (maxLinks === 0 || inputs.length === 0) return [];

	const maxBytes =
		options?.maxBytes !== undefined && Number.isFinite(options.maxBytes)
			? Math.max(0, Math.trunc(options.maxBytes))
			: undefined;

	const blocks: AcpResourceLinkBlock[] = [];
	const seenUris = new Set<string>();

	for (const input of inputs) {
		if (blocks.length >= maxLinks) break;
		const normalized = normalizeResourceLinkInput(input, options);
		if (!normalized || seenUris.has(normalized.uri)) continue;

		if (maxBytes !== undefined) {
			const candidateBytes = measureBlocksBytes([...blocks, normalized]);
			if (candidateBytes > maxBytes) continue;
		}

		seenUris.add(normalized.uri);
		blocks.push(normalized);
	}

	return blocks;
}

/**
 * Extract web URLs and existing local file path references (including `@path` and
 * `file://` URIs with optional line ranges) from user text without modifying the text.
 */
export function extractResourceLinkInputsFromText(
	text: string,
	options?: ExtractResourceLinksOptions,
): ResourceLinkInput[] {
	if (!text) return [];
	const maxLinks = Math.max(0, Math.trunc(options?.maxLinks ?? DEFAULT_MAX_RESOURCE_LINKS));
	if (maxLinks === 0) return [];

	const onlyExistingFiles = options?.onlyExistingFiles ?? true;
	const minFileBytes = Math.max(0, options?.minFileBytes ?? 0);
	const candidates: ResourceLinkInput[] = [];

	// 1. Web URLs (`http://` / `https://`)
	const httpUrlRe = /https?:\/\/[^\s"'`<>]+/gi;
	const withoutHttpUrls = text.replace(httpUrlRe, match => {
		const cleaned = stripTrailingProsePunctuation(match);
		if (cleaned) candidates.push({ uriOrPath: cleaned });
		return " ";
	});

	// 2. Explicit `file:///` URIs (with optional `#L10-L20` fragment)
	const fileUriRe = /file:\/\/\/[^\s"'`<>]+/gi;
	const withoutFileUris = withoutHttpUrls.replace(fileUriRe, match => {
		const cleaned = stripTrailingProsePunctuation(match);
		if (cleaned) candidates.push({ uriOrPath: cleaned });
		return " ";
	});

	// 3. `@path` mentions (workspace-relative when `cwd` is set, or absolute)
	const atPathRe = /(?:^|[\s"'`([{,;])@([^\s"'`<>)\]},;]+)/g;
	const withoutAtPaths = withoutFileUris.replace(atPathRe, (full, rawRef: string) => {
		const cleaned = stripTrailingProsePunctuation(rawRef);
		if (cleaned && (cleaned.includes("/") || cleaned.includes("."))) {
			candidates.push({ uriOrPath: cleaned });
			return full.slice(0, full.length - rawRef.length - 1) + " ";
		}
		return full;
	});

	// 4. Bare absolute POSIX paths (validated against disk when `onlyExistingFiles` is true)
	const absPathRe = /(?:^|[\s"'`([{:;,=])(\/(?:[^\s"'`<>)\]\n])+)/g;
	for (const match of withoutAtPaths.matchAll(absPathRe)) {
		const rawPath = match[1];
		if (!rawPath || rawPath === "/") continue;
		const cleaned = stripTrailingProsePunctuation(rawPath);
		if (cleaned && cleaned.length > 1) {
			candidates.push({ uriOrPath: cleaned });
		}
	}

	const normalizedBlocks = buildResourceLinkBlocks(candidates, {
		cwd: options?.cwd,
		onlyExistingFiles,
		minFileBytes,
		maxLinks,
	});

	return normalizedBlocks.map(block => {
		const out: ResourceLinkInput = { uriOrPath: block.uri };
		if (block.name) out.name = block.name;
		if (block.mimeType) out.mimeType = block.mimeType;
		return out;
	});
}

function extractUserBlocks(message: UserMessage): AcpPromptContentBlock[] {
	if (typeof message.content === "string") {
		return message.content.length > 0 ? [{ type: "text", text: message.content }] : [];
	}

	const blocks: AcpPromptContentBlock[] = [];
	for (const part of message.content) {
		if (part.type === "text") {
			if (part.text.length > 0) {
				blocks.push({ type: "text", text: part.text });
			}
		} else if (part.type === "image") {
			blocks.push({
				type: "image",
				data: part.data,
				mimeType: part.mimeType,
			});
		}
	}
	return blocks;
}

function extractUserPlainText(message: UserMessage): string {
	if (typeof message.content === "string") return message.content;
	const parts: string[] = [];
	for (const part of message.content) {
		if (part.type === "text") {
			if (part.text) parts.push(part.text);
		} else if (part.type === "image") {
			parts.push(`[image: ${part.mimeType}]`);
		}
	}
	return parts.join("\n");
}

function isCompactionSummaryMessage(message: ContextMessage): message is UserMessage {
	if (message.role !== "user") return false;
	const text = extractUserPlainText(message);
	return COMPACTION_MARKER_RE.test(text);
}

function formatNativeFileOpsSummary(ops: readonly NativeFileOperation[] | undefined): string | undefined {
	if (!ops || ops.length === 0) return undefined;

	const buckets: Record<"write" | "edit" | "delete", string[]> = {
		write: [],
		edit: [],
		delete: [],
	};
	const seen = new Set<string>();
	let included = 0;
	let omitted = 0;

	for (const op of ops) {
		if (op.kind !== "write" && op.kind !== "edit" && op.kind !== "delete") continue;
		const cleanPath = redactSecrets(op.path.trim());
		if (!cleanPath) continue;
		const key = `${op.kind}\0${cleanPath}`;
		if (seen.has(key)) continue;
		seen.add(key);

		if (included < MAX_NATIVE_FILE_OPS_IN_DELTA) {
			buckets[op.kind].push(cleanPath);
			included += 1;
		} else {
			omitted += 1;
		}
	}

	const segments: string[] = [];
	if (buckets.write.length > 0) segments.push(`created/written: ${buckets.write.join(", ")}`);
	if (buckets.edit.length > 0) segments.push(`edited: ${buckets.edit.join(", ")}`);
	if (buckets.delete.length > 0) segments.push(`deleted: ${buckets.delete.join(", ")}`);
	if (segments.length === 0) return undefined;

	const overflowSuffix = omitted > 0 ? `; +${omitted} more` : "";
	return `[native file ops: ${segments.join("; ")}${overflowSuffix}]`;
}

function formatAssistantForDelta(message: AssistantMessage): string {
	const textParts: string[] = [];
	const toolNames: string[] = [];

	for (const block of message.content) {
		if (block.type === "text" && block.text.trim()) {
			textParts.push(block.text);
		} else if (block.type === "toolCall") {
			toolNames.push(block.name);
		}
	}

	const bodyLines: string[] = [];
	if (textParts.length > 0) {
		bodyLines.push(textParts.join("\n"));
	}
	if (toolNames.length > 0) {
		bodyLines.push(`[tools invoked: ${toolNames.join(", ")}]`);
	}
	const nativeFileOpsSummary = formatNativeFileOpsSummary(message.providerPayload?.nativeFileOps);
	if (nativeFileOpsSummary) {
		bodyLines.push(nativeFileOpsSummary);
	}
	if (bodyLines.length === 0) return "";

	return `### Assistant (${message.provider}/${message.model})\n${bodyLines.join("\n")}`;
}

function formatToolResultForDelta(message: ToolResultMessage): string {
	const parts: string[] = [];
	for (const block of message.content) {
		if (block.type === "text" && block.text) {
			parts.push(block.text);
		} else if (block.type === "image") {
			parts.push(`[image: ${block.mimeType}]`);
		}
	}
	const raw = parts.join("\n").trim();
	if (!raw) return "";
	const clipped = clipDisplayCardText(raw, MAX_OLD_TOOL_RESULT_CHARS);
	const statusSuffix = message.isError ? ", error" : "";
	return `### Tool Result (${message.toolName}${statusSuffix})\n${clipped}`;
}

function formatMessageForDelta(message: ContextMessage): string | undefined {
	switch (message.role) {
		case "user": {
			const text = extractUserPlainText(message);
			return text.trim() ? `### User\n${text}` : undefined;
		}
		case "assistant": {
			const formatted = formatAssistantForDelta(message);
			return formatted || undefined;
		}
		case "toolResult": {
			const formatted = formatToolResultForDelta(message);
			return formatted || undefined;
		}
		case "developer":
			return undefined;
	}
}

function buildResourceBlock(text: string): AcpPromptContentBlock {
	const digest = fnv1aHex(text);
	return {
		type: "resource",
		resource: {
			uri: `${DELTA_URI_PREFIX}${digest}`,
			mimeType: "text/markdown",
			text,
		},
	};
}

function truncateUtf8ToBytes(text: string, maxBytes: number, keepTail: boolean): string {
	if (maxBytes <= 0) return "";
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;

	const marker = keepTail ? "[earlier context trimmed]\n" : "\n[content trimmed to fit ACP frame limit]";
	const markerBytes = Buffer.byteLength(marker, "utf8");
	const budget = Math.max(0, maxBytes - markerBytes);
	if (budget <= 0) return "";

	// Binary search character boundary so multi-byte UTF-8 sequences are never split.
	if (keepTail) {
		let lo = 0;
		let hi = text.length;
		while (lo < hi) {
			const mid = Math.floor((lo + hi) / 2);
			const slice = text.slice(mid);
			if (Buffer.byteLength(slice, "utf8") <= budget) {
				hi = mid;
			} else {
				lo = mid + 1;
			}
		}
		return `${marker}${text.slice(lo)}`;
	}

	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		const slice = text.slice(0, mid);
		if (Buffer.byteLength(slice, "utf8") <= budget) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	return `${text.slice(0, lo)}${marker}`;
}

function deltaLedgerMatchesWithPruning(
	previous: readonly DeltaLedgerEntry[] | undefined,
	current: readonly DeltaLedgerEntry[],
	sourceMessages: readonly ContextMessage[],
): boolean {
	if (!previous || previous.length !== current.length || current.length !== sourceMessages.length) {
		return false;
	}
	for (let i = 0; i < current.length; i++) {
		const prev = previous[i];
		const curr = current[i];
		const msg = sourceMessages[i];
		if (!prev || !curr || !msg) return false;
		if (
			msg.role === "toolResult" &&
			msg.prunedAt !== undefined &&
			prev.toolCallId !== undefined &&
			msg.toolCallId === prev.toolCallId
		) {
			continue;
		}
		if (prev.digest !== curr.digest) {
			return false;
		}
	}
	return true;
}

function composeDeltaText(header: string, entries: readonly string[], omittedCount: number): string {
	const omissionNote =
		omittedCount > 0 ? `[${omittedCount} earlier turn(s) omitted to fit ACP frame limit]\n\n` : "";
	return `${header}\n\n${omissionNote}${entries.join("\n\n")}`;
}

/**
 * Build a compliant ACP `session/prompt` payload from OMP's message context.
 *
 * Notice `params.context.systemPrompt` is intentionally never accessed.
 */
export function buildCompliantTurnPrompt(params: BuildCompliantTurnPromptParams): BuiltTurnPrompt {
	const messages = params.context.messages;
	const maxFrameBytes = Math.max(1024, params.maxFrameBytes ?? MAX_OUTBOUND_FRAME_BYTES);
	const maxUserRequestTextBytes = Math.max(
		1024,
		Math.min(maxFrameBytes, params.maxUserRequestTextBytes ?? MAX_AGY_USER_REQUEST_TEXT_BYTES),
	);
	const maxEmbeddedContextBytes = Math.max(
		512,
		Math.min(maxUserRequestTextBytes, params.maxEmbeddedContextBytes ?? MAX_EMBEDDED_CONTEXT_BYTES),
	);

	if (messages.length === 0) {
		return {
			blocks: [],
			isDeveloperReminderOnly: false,
			syncedTurnHash: params.lastSyncedTurnHash,
			syncedDeltaLedger: params.lastSyncedDeltaLedger ? [...params.lastSyncedDeltaLedger] : undefined,
			compactionHash: params.lastCompactionHash,
			byteLength: 0,
			truncated: false,
		};
	}

	let lastAssistantIdx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "assistant") {
			lastAssistantIdx = i;
			break;
		}
	}

	// Find the latest genuine user message after the last assistant turn.
	let latestUserIdx = -1;
	for (let i = messages.length - 1; i > lastAssistantIdx; i--) {
		if (messages[i]?.role === "user") {
			latestUserIdx = i;
			break;
		}
	}

	// Check for OMP developer follow-up reminder with no new user turn since last assistant message.
	if (latestUserIdx === -1) {
		const trailing = messages[messages.length - 1];
		const hasTrailingDeveloper =
			trailing?.role === "developer" ||
			messages.slice(lastAssistantIdx + 1).some(msg => msg.role === "developer");

		if (hasTrailingDeveloper) {
			return {
				blocks: [],
				isDeveloperReminderOnly: true,
				reminderNotice: DEVELOPER_REMINDER_NOTICE,
				syncedTurnHash: params.lastSyncedTurnHash,
				syncedDeltaLedger: params.lastSyncedDeltaLedger ? [...params.lastSyncedDeltaLedger] : undefined,
				compactionHash: params.lastCompactionHash,
				byteLength: 0,
				truncated: false,
			};
		}

		return {
			blocks: [],
			isDeveloperReminderOnly: false,
			syncedTurnHash: params.lastSyncedTurnHash,
			syncedDeltaLedger: params.lastSyncedDeltaLedger ? [...params.lastSyncedDeltaLedger] : undefined,
			compactionHash: params.lastCompactionHash,
			byteLength: 0,
			truncated: false,
		};
	}

	const latestUserMessage = messages[latestUserIdx] as UserMessage;
	const userBlocks = extractUserBlocks(latestUserMessage);
	const priorMessages = messages.slice(0, latestUserIdx);

	// 1. Detect latest compaction summary in prior history (deduplicated with FNV-1a).
	let compactionIdx = -1;
	let compactionText: string | undefined;
	for (let i = priorMessages.length - 1; i >= 0; i--) {
		const msg = priorMessages[i];
		if (msg && isCompactionSummaryMessage(msg)) {
			compactionIdx = i;
			compactionText = `# Compacted Session Summary\n\n${extractUserPlainText(msg)}`;
			break;
		}
	}

	let nextCompactionHash = params.lastCompactionHash;
	let emitCompactionText: string | undefined;
	if (compactionText !== undefined) {
		const compHash = fnv1aHex(compactionText);
		nextCompactionHash = compHash;
		if (compHash !== params.lastCompactionHash) {
			emitCompactionText = compactionText;
		}
	}

	// 2. Determine unseen prior turns for delta sync (or full recovery on fresh session).
	let deltaHeader = "# Conversation Context Delta\nPrior turns handled by other providers in this session:";
	let deltaSourceMessages: ContextMessage[] = [];

	if (priorMessages.length > 0) {
		if (params.isResumedSession) {
			// Find the last assistant message served by this provider.
			let lastOwnAssistantIdx = -1;
			for (let i = priorMessages.length - 1; i >= 0; i--) {
				const msg = priorMessages[i];
				if (msg?.role === "assistant" && msg.provider === params.providerId) {
					lastOwnAssistantIdx = i;
					break;
				}
			}

			const afterLastOwn = priorMessages
				.slice(lastOwnAssistantIdx + 1)
				.filter((_, offset) => lastOwnAssistantIdx + 1 + offset !== compactionIdx);

			const hasCrossProviderActivity = afterLastOwn.some(
				msg => (msg.role === "assistant" && msg.provider !== params.providerId) || msg.role === "toolResult",
			);

			if (hasCrossProviderActivity) {
				deltaSourceMessages = afterLastOwn;
			}
		} else {
			deltaHeader = "# Session Context Recovery\nPrior conversation history for this session:";
			deltaSourceMessages = priorMessages.filter((_, idx) => idx !== compactionIdx);
		}
	}

	const deltaEntries: string[] = [];
	const deltaEntrySources: ContextMessage[] = [];
	const currentDeltaLedger: DeltaLedgerEntry[] = [];
	for (const msg of deltaSourceMessages) {
		const formatted = formatMessageForDelta(msg);
		if (formatted) {
			deltaEntries.push(formatted);
			deltaEntrySources.push(msg);
			currentDeltaLedger.push(
				msg.role === "toolResult"
					? { digest: fnv1aHex(formatted), toolCallId: msg.toolCallId }
					: { digest: fnv1aHex(formatted) },
			);
		}
	}

	let nextSyncedTurnHash = params.lastSyncedTurnHash;
	let nextSyncedDeltaLedger: DeltaLedgerEntry[] | undefined = params.lastSyncedDeltaLedger
		? [...params.lastSyncedDeltaLedger]
		: undefined;
	let activeDeltaEntries: string[] = [];
	if (deltaEntries.length > 0) {
		const fullDeltaText = composeDeltaText(deltaHeader, deltaEntries, 0);
		const fullHash = fnv1aHex(fullDeltaText);
		const exactMatch = fullHash === params.lastSyncedTurnHash;
		const prunedMatch =
			!exactMatch &&
			deltaLedgerMatchesWithPruning(params.lastSyncedDeltaLedger, currentDeltaLedger, deltaEntrySources);

		if (exactMatch) {
			nextSyncedTurnHash = fullHash;
			nextSyncedDeltaLedger = currentDeltaLedger;
		} else if (prunedMatch) {
			// OMP pruned stale/uneventful tool-result content in-place; preserve the previously
			// synced hash & ledger so subsequent turns remain deduplicated without re-sending elided deltas.
			nextSyncedTurnHash = params.lastSyncedTurnHash;
			nextSyncedDeltaLedger = params.lastSyncedDeltaLedger ? [...params.lastSyncedDeltaLedger] : currentDeltaLedger;
		} else {
			nextSyncedTurnHash = fullHash;
			nextSyncedDeltaLedger = currentDeltaLedger;
			activeDeltaEntries = [...deltaEntries];
		}
	}

	// 3. Collect optional compliant `resource_link` references (explicit and/or auto-extracted
	//    from verbatim user text without altering a single character of user text).
	const resourceLinkCandidates: Array<string | ResourceLinkInput> = [];
	if (params.resourceLinks && params.resourceLinks.length > 0) {
		resourceLinkCandidates.push(...params.resourceLinks);
	}
	if (params.autoExtractResourceLinks) {
		const latestUserText = extractUserPlainText(latestUserMessage);
		if (latestUserText) {
			resourceLinkCandidates.push(
				...extractResourceLinkInputsFromText(latestUserText, {
					cwd: params.cwd,
					onlyExistingFiles: true,
					minFileBytes: params.minAutoLinkFileBytes ?? 0,
					maxLinks: params.maxResourceLinks,
				}),
			);
		}
	}
	const currentResourceLinks: AcpResourceLinkBlock[] =
		resourceLinkCandidates.length > 0
			? buildResourceLinkBlocks(resourceLinkCandidates, {
					cwd: params.cwd,
					maxLinks: params.maxResourceLinks,
				})
			: [];

	// 4. Assemble blocks and enforce BOTH the 3 MiB JSON-RPC frame ceiling AND
	//    agy acp's ~191.4 KiB rendered `<USER_REQUEST>` text ceiling (trimming
	//    oldest delta history first so the latest user turn + images are NEVER cut off).
	let truncated = false;
	let omittedDeltaCount = 0;

	const assemble = (
		compText: string | undefined,
		deltaText: string | undefined,
		links: readonly AcpResourceLinkBlock[],
		latestBlocks: readonly AcpPromptContentBlock[],
	): AcpPromptContentBlock[] => {
		const out: AcpPromptContentBlock[] = [];
		if (compText) out.push(buildResourceBlock(compText));
		if (deltaText) out.push(buildResourceBlock(deltaText));
		if (links.length > 0) out.push(...links);
		out.push(...latestBlocks);
		return out;
	};

	let currentDeltaText =
		activeDeltaEntries.length > 0 ? composeDeltaText(deltaHeader, activeDeltaEntries, 0) : undefined;
	let currentCompactionText = emitCompactionText;
	const currentUserBlocks = [...userBlocks];
	const userTextBytes = measureUserTextBytes(currentUserBlocks);

	const contextExceedsLimits = (
		frameBytes: number,
		compText: string | undefined,
		deltaText: string | undefined,
	): boolean => {
		if (frameBytes > maxFrameBytes) return true;
		const embeddedBytes = measureEmbeddedResourceBytes(compText, deltaText);
		if (embeddedBytes === 0) return false;
		if (embeddedBytes > maxEmbeddedContextBytes) return true;
		const linkRenderBytes = measureResourceLinkRenderBytes(currentResourceLinks);
		if (embeddedBytes + linkRenderBytes + userTextBytes > maxUserRequestTextBytes) return true;
		return false;
	};

	let blocks = assemble(currentCompactionText, currentDeltaText, currentResourceLinks, currentUserBlocks);
	let byteLength = measureBlocksBytes(blocks);

	// Step A: Drop oldest delta entries in O(N) by selecting the longest recent suffix
	// that fits within the tightest byte budget, then refine at most a few entries if JSON
	// escaping pushes frame bytes slightly over maxFrameBytes (avoids O(N²) BigInt FNV-1a).
	if (contextExceedsLimits(byteLength, currentCompactionText, currentDeltaText) && activeDeltaEntries.length > 1) {
		const withoutDelta = assemble(currentCompactionText, undefined, currentResourceLinks, currentUserBlocks);
		const baseBytes = measureBlocksBytes(withoutDelta);
		const frameOverhead = measureBlocksBytes([buildResourceBlock("")]) + 64;
		const compBytes = measureEmbeddedResourceBytes(currentCompactionText, undefined);
		const linkRenderBytes = measureResourceLinkRenderBytes(currentResourceLinks);
		const maxDeltaTextBytes = Math.min(
			maxFrameBytes - baseBytes - frameOverhead,
			maxEmbeddedContextBytes - compBytes - RESOURCE_RENDER_OVERHEAD_BYTES,
			maxUserRequestTextBytes - userTextBytes - linkRenderBytes - compBytes - RESOURCE_RENDER_OVERHEAD_BYTES,
		);
		const headerAndNoteBytes =
			Buffer.byteLength(deltaHeader, "utf8") +
			Buffer.byteLength(`[${activeDeltaEntries.length} earlier turn(s) omitted to fit ACP frame limit]\n\n`, "utf8") +
			4;
		const entryBudget = Math.max(0, maxDeltaTextBytes - headerAndNoteBytes);

		let keptBytes = 0;
		let keepStart = activeDeltaEntries.length - 1;
		const lastEntry = activeDeltaEntries[keepStart] ?? "";
		keptBytes = Buffer.byteLength(lastEntry, "utf8");
		while (keepStart > 0) {
			const candidate = activeDeltaEntries[keepStart - 1] ?? "";
			const candidateBytes = Buffer.byteLength(candidate, "utf8") + 2;
			if (keptBytes + candidateBytes > entryBudget) break;
			keptBytes += candidateBytes;
			keepStart -= 1;
		}

		if (keepStart > 0) {
			omittedDeltaCount += keepStart;
			activeDeltaEntries = activeDeltaEntries.slice(keepStart);
			truncated = true;
			currentDeltaText = composeDeltaText(deltaHeader, activeDeltaEntries, omittedDeltaCount);
			blocks = assemble(currentCompactionText, currentDeltaText, currentResourceLinks, currentUserBlocks);
			byteLength = measureBlocksBytes(blocks);
		}

		// Fine trim if JSON string escaping added extra bytes above maxFrameBytes.
		while (contextExceedsLimits(byteLength, currentCompactionText, currentDeltaText) && activeDeltaEntries.length > 1) {
			activeDeltaEntries.shift();
			omittedDeltaCount += 1;
			truncated = true;
			currentDeltaText = composeDeltaText(deltaHeader, activeDeltaEntries, omittedDeltaCount);
			blocks = assemble(currentCompactionText, currentDeltaText, currentResourceLinks, currentUserBlocks);
			byteLength = measureBlocksBytes(blocks);
		}
	}

	// Step B: If a single remaining delta entry still overflows either cap, trim its head (keep tail) or drop it.
	if (contextExceedsLimits(byteLength, currentCompactionText, currentDeltaText) && currentDeltaText !== undefined) {
		truncated = true;
		const withoutDelta = assemble(currentCompactionText, undefined, currentResourceLinks, currentUserBlocks);
		const baseBytes = measureBlocksBytes(withoutDelta);
		const overhead = measureBlocksBytes([buildResourceBlock("")]) + 64;
		const compBytes = measureEmbeddedResourceBytes(currentCompactionText, undefined);
		const linkRenderBytes = measureResourceLinkRenderBytes(currentResourceLinks);
		const availableFrame = maxFrameBytes - baseBytes - overhead;
		const availableEmbedded = maxEmbeddedContextBytes - compBytes - RESOURCE_RENDER_OVERHEAD_BYTES;
		const availableUserReq =
			maxUserRequestTextBytes - userTextBytes - linkRenderBytes - compBytes - RESOURCE_RENDER_OVERHEAD_BYTES;
		const availableForDelta = Math.min(availableFrame, availableEmbedded, availableUserReq);

		if (availableForDelta > 128) {
			currentDeltaText = truncateUtf8ToBytes(currentDeltaText, availableForDelta, true);
			blocks = assemble(currentCompactionText, currentDeltaText, currentResourceLinks, currentUserBlocks);
			byteLength = measureBlocksBytes(blocks);
			// JSON escaping can add bytes; shrink once more or drop if still over.
			if (byteLength > maxFrameBytes) {
				const excess = byteLength - maxFrameBytes;
				const tightened = availableForDelta - excess - 64;
				currentDeltaText = tightened > 64 ? truncateUtf8ToBytes(currentDeltaText, tightened, true) : undefined;
				blocks = assemble(currentCompactionText, currentDeltaText, currentResourceLinks, currentUserBlocks);
				byteLength = measureBlocksBytes(blocks);
			}
		} else {
			currentDeltaText = undefined;
			blocks = withoutDelta;
			byteLength = baseBytes;
		}
	}

	// Step C: If still over either cap and compaction summary is present, trim or drop compaction summary.
	if (contextExceedsLimits(byteLength, currentCompactionText, currentDeltaText) && currentCompactionText !== undefined) {
		truncated = true;
		const withoutComp = assemble(undefined, currentDeltaText, currentResourceLinks, currentUserBlocks);
		const baseBytes = measureBlocksBytes(withoutComp);
		const overhead = measureBlocksBytes([buildResourceBlock("")]) + 64;
		const deltaBytes = measureEmbeddedResourceBytes(undefined, currentDeltaText);
		const linkRenderBytes = measureResourceLinkRenderBytes(currentResourceLinks);
		const availableFrame = maxFrameBytes - baseBytes - overhead;
		const availableEmbedded = maxEmbeddedContextBytes - deltaBytes - RESOURCE_RENDER_OVERHEAD_BYTES;
		const availableUserReq =
			maxUserRequestTextBytes - userTextBytes - linkRenderBytes - deltaBytes - RESOURCE_RENDER_OVERHEAD_BYTES;
		const availableForComp = Math.min(availableFrame, availableEmbedded, availableUserReq);

		if (availableForComp > 128) {
			currentCompactionText = truncateUtf8ToBytes(currentCompactionText, availableForComp, false);
			blocks = assemble(currentCompactionText, currentDeltaText, currentResourceLinks, currentUserBlocks);
			byteLength = measureBlocksBytes(blocks);
			if (byteLength > maxFrameBytes) {
				const excess = byteLength - maxFrameBytes;
				const tightened = availableForComp - excess - 64;
				currentCompactionText =
					tightened > 64 ? truncateUtf8ToBytes(currentCompactionText, tightened, false) : undefined;
				blocks = assemble(currentCompactionText, currentDeltaText, currentResourceLinks, currentUserBlocks);
				byteLength = measureBlocksBytes(blocks);
			}
		} else {
			currentCompactionText = undefined;
			blocks = withoutComp;
			byteLength = baseBytes;
		}
	}

	// Step C2: If optional `resource_link` blocks still push combined `<USER_REQUEST>` text
	// or the 3 MiB frame cap over budget, drop trailing resource links BEFORE touching user text/images.
	while (
		currentResourceLinks.length > 0 &&
		(byteLength > maxFrameBytes ||
			measureEmbeddedResourceBytes(currentCompactionText, currentDeltaText) +
				measureResourceLinkRenderBytes(currentResourceLinks) +
				userTextBytes >
				maxUserRequestTextBytes)
	) {
		currentResourceLinks.pop();
		truncated = true;
		blocks = assemble(currentCompactionText, currentDeltaText, currentResourceLinks, currentUserBlocks);
		byteLength = measureBlocksBytes(blocks);
	}

	const omitLargestImageBlock = (): boolean => {
		let largestImageIdx = -1;
		let largestImageBytes = -1;
		for (let i = 0; i < currentUserBlocks.length; i++) {
			const block = currentUserBlocks[i];
			if (!block || block.type !== "image") continue;
			const blockBytes = measureBlocksBytes([block]);
			if (blockBytes > largestImageBytes) {
				largestImageBytes = blockBytes;
				largestImageIdx = i;
			}
		}
		if (largestImageIdx === -1) return false;

		currentUserBlocks.splice(largestImageIdx, 1);
		if (!omittedImageNoticeAdded) {
			currentUserBlocks.push({ type: "text", text: OVERSIZED_IMAGE_OMITTED_NOTICE });
			omittedImageNoticeAdded = true;
		}
		truncated = true;
		blocks = assemble(currentCompactionText, currentDeltaText, currentResourceLinks, currentUserBlocks);
		byteLength = measureBlocksBytes(blocks);
		return true;
	};

	let omittedImageNoticeAdded = false;

	// Step D: If image payload(s) prevent fitting with reasonable room for user text,
	// omit oversized image block(s) (largest first) and append an explicit omission notice
	// BEFORE trimming user text so short prompts are never wiped out by a huge image.
	if (byteLength > maxFrameBytes) {
		const nonTextBlocks = currentUserBlocks.filter(block => block.type !== "text");
		const nonTextBytes = measureBlocksBytes(
			assemble(currentCompactionText, currentDeltaText, currentResourceLinks, nonTextBlocks),
		);
		if (nonTextBlocks.some(block => block.type === "image") && nonTextBytes > maxFrameBytes - 256) {
			while (byteLength > maxFrameBytes) {
				if (!omitLargestImageBlock()) break;
			}
		}
	}

	// Step E: Trim oversized user text block(s) if the frame still exceeds maxFrameBytes.
	if (byteLength > maxFrameBytes) {
		for (let i = currentUserBlocks.length - 1; i >= 0 && byteLength > maxFrameBytes; i--) {
			const block = currentUserBlocks[i];
			if (!block || block.type !== "text") continue;
			if (omittedImageNoticeAdded && block.text === OVERSIZED_IMAGE_OMITTED_NOTICE) continue;
			let currentBlock = block;
			while (byteLength > maxFrameBytes && currentBlock.text.length > 0) {
				const excess = byteLength - maxFrameBytes;
				const currentTextBytes = Buffer.byteLength(currentBlock.text, "utf8");
				const targetBytes = Math.max(0, currentTextBytes - excess - 64);
				const nextText =
					targetBytes > 0 ? truncateUtf8ToBytes(currentBlock.text, targetBytes, false) : "";
				currentBlock = {
					type: "text",
					text: nextText.length < currentBlock.text.length ? nextText : "",
				};
				currentUserBlocks[i] = currentBlock;
				truncated = true;
				blocks = assemble(currentCompactionText, currentDeltaText, currentResourceLinks, currentUserBlocks);
				byteLength = measureBlocksBytes(blocks);
			}
		}
	}

	// Step F: Final safety pass — if image block(s) still push the frame over maxFrameBytes
	// even after trimming delta history and text, omit oversized image block(s) so ACP
	// never fails with raw -32098.
	while (byteLength > maxFrameBytes) {
		if (!omitLargestImageBlock()) break;
	}

	return {
		blocks,
		isDeveloperReminderOnly: false,
		syncedTurnHash: nextSyncedTurnHash,
		syncedDeltaLedger: nextSyncedDeltaLedger,
		compactionHash: nextCompactionHash,
		byteLength,
		truncated,
	};
}
