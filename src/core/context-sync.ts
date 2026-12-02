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

import {
	MAX_AGY_USER_REQUEST_TEXT_BYTES,
	MAX_EMBEDDED_CONTEXT_BYTES,
	MAX_OUTBOUND_FRAME_BYTES,
	clipDisplayCardText,
	fnv1aHex,
} from "./compliance.ts";
import type {
	AcpPromptContentBlock,
	AssistantMessage,
	ContextMessage,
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
/** Conservative overhead agy adds when rendering an embeddedContext resource ("Content of <uri>:\n...\n"). */
const RESOURCE_RENDER_OVERHEAD_BYTES = 128;

const COMPACTION_MARKER_RE =
	/(?:<summary>[\s\S]*<\/summary>|<compaction(?:_summary)?>|compacted into the following summary|conversation history before this point was compacted|previous conversation summary:)/i;

export interface BuiltTurnPrompt {
	blocks: AcpPromptContentBlock[];
	isDeveloperReminderOnly: boolean;
	reminderNotice?: string;
	syncedTurnHash?: string;
	compactionHash?: string;
	byteLength: number;
	truncated: boolean;
}

export interface BuildCompliantTurnPromptParams {
	context: OmpContext;
	providerId: string;
	isResumedSession: boolean;
	lastSyncedTurnHash?: string;
	lastCompactionHash?: string;
	maxFrameBytes?: number;
	/** Max combined UTF-8 text bytes (embedded context + user text) before trimming context resources. */
	maxUserRequestTextBytes?: number;
	/** Max UTF-8 bytes allocated specifically to embedded context resources (compaction + delta). */
	maxEmbeddedContextBytes?: number;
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
				compactionHash: params.lastCompactionHash,
				byteLength: 0,
				truncated: false,
			};
		}

		return {
			blocks: [],
			isDeveloperReminderOnly: false,
			syncedTurnHash: params.lastSyncedTurnHash,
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
	for (const msg of deltaSourceMessages) {
		const formatted = formatMessageForDelta(msg);
		if (formatted) {
			deltaEntries.push(formatted);
		}
	}

	let nextSyncedTurnHash = params.lastSyncedTurnHash;
	let activeDeltaEntries: string[] = [];
	if (deltaEntries.length > 0) {
		const fullDeltaText = composeDeltaText(deltaHeader, deltaEntries, 0);
		const fullHash = fnv1aHex(fullDeltaText);
		nextSyncedTurnHash = fullHash;
		if (fullHash !== params.lastSyncedTurnHash) {
			activeDeltaEntries = [...deltaEntries];
		}
	}

	// 3. Assemble blocks and enforce BOTH the 3 MiB JSON-RPC frame ceiling AND
	//    agy acp's ~191.4 KiB rendered `<USER_REQUEST>` text ceiling (trimming
	//    oldest delta history first so the latest user turn + images are NEVER cut off).
	let truncated = false;
	let omittedDeltaCount = 0;

	const assemble = (
		compText: string | undefined,
		deltaText: string | undefined,
		latestBlocks: readonly AcpPromptContentBlock[],
	): AcpPromptContentBlock[] => {
		const out: AcpPromptContentBlock[] = [];
		if (compText) out.push(buildResourceBlock(compText));
		if (deltaText) out.push(buildResourceBlock(deltaText));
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
		if (embeddedBytes + userTextBytes > maxUserRequestTextBytes) return true;
		return false;
	};

	let blocks = assemble(currentCompactionText, currentDeltaText, currentUserBlocks);
	let byteLength = measureBlocksBytes(blocks);

	// Step A: Drop oldest delta entries in O(N) by selecting the longest recent suffix
	// that fits within the tightest byte budget, then refine at most a few entries if JSON
	// escaping pushes frame bytes slightly over maxFrameBytes (avoids O(N²) BigInt FNV-1a).
	if (contextExceedsLimits(byteLength, currentCompactionText, currentDeltaText) && activeDeltaEntries.length > 1) {
		const withoutDelta = assemble(currentCompactionText, undefined, currentUserBlocks);
		const baseBytes = measureBlocksBytes(withoutDelta);
		const frameOverhead = measureBlocksBytes([buildResourceBlock("")]) + 64;
		const compBytes = measureEmbeddedResourceBytes(currentCompactionText, undefined);
		const maxDeltaTextBytes = Math.min(
			maxFrameBytes - baseBytes - frameOverhead,
			maxEmbeddedContextBytes - compBytes - RESOURCE_RENDER_OVERHEAD_BYTES,
			maxUserRequestTextBytes - userTextBytes - compBytes - RESOURCE_RENDER_OVERHEAD_BYTES,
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
			blocks = assemble(currentCompactionText, currentDeltaText, currentUserBlocks);
			byteLength = measureBlocksBytes(blocks);
		}

		// Fine trim if JSON string escaping added extra bytes above maxFrameBytes.
		while (contextExceedsLimits(byteLength, currentCompactionText, currentDeltaText) && activeDeltaEntries.length > 1) {
			activeDeltaEntries.shift();
			omittedDeltaCount += 1;
			truncated = true;
			currentDeltaText = composeDeltaText(deltaHeader, activeDeltaEntries, omittedDeltaCount);
			blocks = assemble(currentCompactionText, currentDeltaText, currentUserBlocks);
			byteLength = measureBlocksBytes(blocks);
		}
	}

	// Step B: If a single remaining delta entry still overflows either cap, trim its head (keep tail) or drop it.
	if (contextExceedsLimits(byteLength, currentCompactionText, currentDeltaText) && currentDeltaText !== undefined) {
		truncated = true;
		const withoutDelta = assemble(currentCompactionText, undefined, currentUserBlocks);
		const baseBytes = measureBlocksBytes(withoutDelta);
		const overhead = measureBlocksBytes([buildResourceBlock("")]) + 64;
		const compBytes = measureEmbeddedResourceBytes(currentCompactionText, undefined);
		const availableFrame = maxFrameBytes - baseBytes - overhead;
		const availableEmbedded = maxEmbeddedContextBytes - compBytes - RESOURCE_RENDER_OVERHEAD_BYTES;
		const availableUserReq = maxUserRequestTextBytes - userTextBytes - compBytes - RESOURCE_RENDER_OVERHEAD_BYTES;
		const availableForDelta = Math.min(availableFrame, availableEmbedded, availableUserReq);

		if (availableForDelta > 128) {
			currentDeltaText = truncateUtf8ToBytes(currentDeltaText, availableForDelta, true);
			blocks = assemble(currentCompactionText, currentDeltaText, currentUserBlocks);
			byteLength = measureBlocksBytes(blocks);
			// JSON escaping can add bytes; shrink once more or drop if still over.
			if (byteLength > maxFrameBytes) {
				const excess = byteLength - maxFrameBytes;
				const tightened = availableForDelta - excess - 64;
				currentDeltaText = tightened > 64 ? truncateUtf8ToBytes(currentDeltaText, tightened, true) : undefined;
				blocks = assemble(currentCompactionText, currentDeltaText, currentUserBlocks);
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
		const withoutComp = assemble(undefined, currentDeltaText, currentUserBlocks);
		const baseBytes = measureBlocksBytes(withoutComp);
		const overhead = measureBlocksBytes([buildResourceBlock("")]) + 64;
		const deltaBytes = measureEmbeddedResourceBytes(undefined, currentDeltaText);
		const availableFrame = maxFrameBytes - baseBytes - overhead;
		const availableEmbedded = maxEmbeddedContextBytes - deltaBytes - RESOURCE_RENDER_OVERHEAD_BYTES;
		const availableUserReq = maxUserRequestTextBytes - userTextBytes - deltaBytes - RESOURCE_RENDER_OVERHEAD_BYTES;
		const availableForComp = Math.min(availableFrame, availableEmbedded, availableUserReq);

		if (availableForComp > 128) {
			currentCompactionText = truncateUtf8ToBytes(currentCompactionText, availableForComp, false);
			blocks = assemble(currentCompactionText, currentDeltaText, currentUserBlocks);
			byteLength = measureBlocksBytes(blocks);
			if (byteLength > maxFrameBytes) {
				const excess = byteLength - maxFrameBytes;
				const tightened = availableForComp - excess - 64;
				currentCompactionText =
					tightened > 64 ? truncateUtf8ToBytes(currentCompactionText, tightened, false) : undefined;
				blocks = assemble(currentCompactionText, currentDeltaText, currentUserBlocks);
				byteLength = measureBlocksBytes(blocks);
			}
		} else {
			currentCompactionText = undefined;
			blocks = withoutComp;
			byteLength = baseBytes;
		}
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
		blocks = assemble(currentCompactionText, currentDeltaText, currentUserBlocks);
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
			assemble(currentCompactionText, currentDeltaText, nonTextBlocks),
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
				blocks = assemble(currentCompactionText, currentDeltaText, currentUserBlocks);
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
		compactionHash: nextCompactionHash,
		byteLength,
		truncated,
	};
}
