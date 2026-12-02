/**
 * OMP StepWriter: translates ACP streaming updates into strict OMP
 * AssistantMessageEvent sequences, sanitizes streamed text, clips native
 * tool traces/diffs to prevent transcript bloat, tracks native file ops
 * for compaction fidelity, and populates authoritative usage metrics.
 */

import {
	clipDisplayCardText,
	MAX_DISPLAY_CARD_CHARS,
	redactSecrets,
	SystemMessageStreamSanitizer,
} from "./compliance.ts";
import type {
	AcpTurnUsage,
	AntigravityProviderPayload,
	AssistantContentBlock,
	AssistantMessage,
	AssistantMessageEventStream,
	BillingClass,
	ClassifiedError,
	Clock,
	NativeFileOperation,
	OmpModel,
	TextContent,
	ThinkingContent,
	ToolCall,
} from "./types.ts";

export type StepDisplayMode = "inline" | "cards" | "off";

export interface StepWriterOptions {
	stream: AssistantMessageEventStream;
	model: OmpModel;
	stepDisplay?: StepDisplayMode;
	billingClass?: BillingClass;
	clock?: Clock;
}

export interface NativeToolStepInput {
	toolCallId: string;
	title: string;
	toolKind?: string;
	status?: string;
	rawInput?: Record<string, unknown>;
	output?: string;
	diff?: string;
	locations?: Array<{ path: string; line?: number }>;
	isError?: boolean;
}

const FILE_PATH_INPUT_KEYS = [
	"path",
	"file_path",
	"filePath",
	"target_file",
	"targetFile",
	"filename",
	"file",
] as const;

const DEFAULT_CLOCK: Clock = { now: () => Date.now() };

function inferFileOpKind(step: NativeToolStepInput): NativeFileOperation["kind"] {
	const haystack = `${step.toolKind ?? ""} ${step.title}`.toLowerCase();
	if (/\b(delete|remove|unlink|rm)\b/.test(haystack)) return "delete";
	if (step.diff || /\b(edit|patch|replace|modify|multi_edit|update)\b/.test(haystack)) return "edit";
	if (/\b(write|create|save)\b/.test(haystack)) return "write";
	if (/\b(read|view|open|inspect|cat|list|grep|glob|find)\b/.test(haystack)) return "read";
	return "other";
}

function extractFilePaths(step: NativeToolStepInput): string[] {
	const paths: string[] = [];
	const seen = new Set<string>();

	if (step.locations) {
		for (const loc of step.locations) {
			const trimmed = loc.path.trim();
			if (trimmed && !seen.has(trimmed)) {
				seen.add(trimmed);
				paths.push(trimmed);
			}
		}
	}

	if (step.rawInput) {
		for (const key of FILE_PATH_INPUT_KEYS) {
			const value = step.rawInput[key];
			if (typeof value === "string") {
				const trimmed = value.trim();
				if (trimmed && !seen.has(trimmed)) {
					seen.add(trimmed);
					paths.push(trimmed);
				}
			}
		}
	}

	return paths;
}

function isErrorStatus(status?: string): boolean {
	if (!status) return false;
	const normalized = status.trim().toLowerCase();
	return (
		normalized === "failed" ||
		normalized === "error" ||
		normalized === "cancelled" ||
		normalized === "canceled" ||
		normalized === "rejected" ||
		normalized === "denied"
	);
}

function isInProgressStatus(status?: string): boolean {
	if (!status) return false;
	const normalized = status.trim().toLowerCase();
	return (
		normalized === "pending" ||
		normalized === "running" ||
		normalized === "in_progress" ||
		normalized === "started"
	);
}

function mergeNativeFileOps(
	existing: readonly NativeFileOperation[] | undefined,
	tracked: readonly NativeFileOperation[],
): NativeFileOperation[] | undefined {
	const merged: NativeFileOperation[] = [];
	const seen = new Set<string>();
	for (const op of existing ?? []) {
		const key = `${op.kind}\0${op.path}`;
		if (!seen.has(key)) {
			seen.add(key);
			merged.push({ kind: op.kind, path: op.path });
		}
	}
	for (const op of tracked) {
		const key = `${op.kind}\0${op.path}`;
		if (!seen.has(key)) {
			seen.add(key);
			merged.push({ kind: op.kind, path: op.path });
		}
	}
	return merged.length > 0 ? merged : undefined;
}

export class StepWriter {
	readonly #stream: AssistantMessageEventStream;
	readonly #model: OmpModel;
	readonly #stepDisplay: StepDisplayMode;
	readonly #billingClass: BillingClass;
	readonly #sanitizer = new SystemMessageStreamSanitizer();
	readonly #output: AssistantMessage;
	readonly #nativeFileOps: NativeFileOperation[] = [];
	readonly #nativeFileOpKeys = new Set<string>();

	#started = false;
	#finished = false;
	#activeBlock: "thinking" | "text" | null = null;
	#activeIndex = -1;
	#streamedText = "";

	constructor(options: StepWriterOptions) {
		this.#stream = options.stream;
		this.#model = options.model;
		this.#stepDisplay = options.stepDisplay ?? "inline";
		this.#billingClass = options.billingClass ?? "subscription";
		const clock = options.clock ?? DEFAULT_CLOCK;

		this.#output = {
			role: "assistant",
			content: [],
			api: options.model.api,
			provider: options.model.provider,
			model: options.model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: clock.now(),
		};
	}

	get started(): boolean {
		return this.#started;
	}

	get finished(): boolean {
		return this.#finished;
	}

	get streamedText(): string {
		return this.#streamedText;
	}

	get hasVisibleOutput(): boolean {
		return this.#output.content.length > 0;
	}

	get nativeFileOps(): readonly NativeFileOperation[] {
		return this.#nativeFileOps;
	}

	get message(): AssistantMessage {
		return this.#output;
	}

	get stream(): AssistantMessageEventStream {
		return this.#stream;
	}

	ensureStarted(): void {
		if (this.#started || this.#finished) return;
		this.#started = true;
		this.#stream.push({ type: "start", partial: this.#snapshot() });
	}

	thinking(delta: string): void {
		if (!delta || this.#finished) return;
		this.ensureStarted();

		if (this.#activeBlock === "text") {
			this.#flushSanitizerIntoText();
			this.#closeActiveBlock();
		}

		if (this.#activeBlock !== "thinking") {
			const block: ThinkingContent = { type: "thinking", thinking: "" };
			this.#output.content.push(block);
			this.#activeIndex = this.#output.content.length - 1;
			this.#activeBlock = "thinking";
			this.#stream.push({
				type: "thinking_start",
				contentIndex: this.#activeIndex,
				partial: this.#snapshot(),
			});
		}

		const current = this.#output.content[this.#activeIndex];
		if (current && current.type === "thinking") {
			current.thinking += delta;
			this.#stream.push({
				type: "thinking_delta",
				contentIndex: this.#activeIndex,
				delta,
				partial: this.#snapshot(),
			});
		}
	}

	text(delta: string): void {
		if (!delta || this.#finished) return;
		const clean = this.#sanitizer.push(delta);
		if (!clean) return;
		this.#emitSanitizedText(clean);
	}

	nativeToolStep(step: NativeToolStepInput): void {
		if (this.#finished) return;

		this.#recordNativeFileOps(step);

		if (this.#stepDisplay === "off") return;

		const isErr = step.isError === true || isErrorStatus(step.status);
		const isInProgress = !isErr && isInProgressStatus(step.status);
		const symbol = isErr ? "✗" : isInProgress ? "•" : "✓";

		const rawTitle = step.title.trim() || step.toolKind?.trim() || "tool";
		const safeTitle = redactSecrets(rawTitle).replace(/[\r\n]+/g, " ").trim();

		let locSuffix = "";
		const firstLoc = step.locations?.[0];
		if (firstLoc?.path) {
			const safePath = redactSecrets(firstLoc.path.trim());
			if (safePath && !safeTitle.includes(safePath)) {
				locSuffix = firstLoc.line !== undefined ? ` (${safePath}:${firstLoc.line})` : ` (${safePath})`;
			}
		}

		const parts: string[] = [];
		if (this.#stepDisplay === "cards") {
			parts.push(`[${symbol} ${safeTitle}${locSuffix}]`);
			if (step.status && isErr) {
				parts.push(`status: ${redactSecrets(step.status)}`);
			}
		} else {
			parts.push(`${symbol} ${safeTitle}${locSuffix}`);
		}

		if (step.diff && step.diff.trim().length > 0) {
			const cleanDiff = redactSecrets(step.diff.trimEnd());
			parts.push(`\`\`\`diff\n${cleanDiff}\n\`\`\``);
		} else if (step.output && step.output.trim().length > 0) {
			const cleanOutput = redactSecrets(step.output.trimEnd());
			parts.push(cleanOutput);
		}

		const clipped = clipDisplayCardText(parts.join("\n"), MAX_DISPLAY_CARD_CHARS);
		const needsLeadingNewline = this.#needsThinkingSeparator();
		this.thinking(`${needsLeadingNewline ? "\n" : ""}${clipped}\n`);
	}

	toolCall(call: ToolCall): ToolCall;
	toolCall(id: string, name: string, args: Record<string, unknown>): ToolCall;
	toolCall(
		idOrCall: string | ToolCall,
		name?: string,
		args?: Record<string, unknown>,
	): ToolCall {
		const normalized: ToolCall =
			typeof idOrCall === "string"
				? {
						type: "toolCall",
						id: idOrCall,
						name: name ?? "",
						arguments: args ?? {},
					}
				: {
						type: "toolCall",
						id: idOrCall.id,
						name: idOrCall.name,
						arguments: idOrCall.arguments,
					};

		if (this.#finished) return normalized;

		this.ensureStarted();
		if (this.#activeBlock === "text") {
			this.#flushSanitizerIntoText();
		}
		this.#closeActiveBlock();

		this.#output.content.push(normalized);
		const contentIndex = this.#output.content.length - 1;
		const serializedArgs = JSON.stringify(normalized.arguments);

		this.#stream.push({
			type: "toolcall_start",
			contentIndex,
			partial: this.#snapshot(),
		});
		this.#stream.push({
			type: "toolcall_delta",
			contentIndex,
			delta: serializedArgs,
			partial: this.#snapshot(),
		});
		this.#stream.push({
			type: "toolcall_end",
			contentIndex,
			toolCall: normalized,
			partial: this.#snapshot(),
		});

		return normalized;
	}

	usage(contextTokens?: number, turn?: AcpTurnUsage): void {
		const u = this.#output.usage;

		if (contextTokens !== undefined && Number.isFinite(contextTokens) && contextTokens >= 0) {
			u.contextTokens = Math.round(contextTokens);
		}

		if (turn) {
			const input = Math.max(0, Math.round(turn.inputTokens || 0));
			const output = Math.max(0, Math.round(turn.outputTokens || 0));
			const cacheRead = Math.max(0, Math.round(turn.cachedReadTokens ?? 0));
			const cacheWrite = Math.max(0, Math.round(turn.cachedWriteTokens ?? 0));
			const totalTokens =
				turn.totalTokens !== undefined && Number.isFinite(turn.totalTokens) && turn.totalTokens >= 0
					? Math.round(turn.totalTokens)
					: input + output + cacheRead + cacheWrite;

			u.input = input;
			u.output = output;
			u.cacheRead = cacheRead;
			u.cacheWrite = cacheWrite;
			u.totalTokens = totalTokens;

			if (turn.thoughtTokens !== undefined && Number.isFinite(turn.thoughtTokens) && turn.thoughtTokens >= 0) {
				u.reasoningTokens = Math.round(turn.thoughtTokens);
			}
		}

		if (this.#billingClass === "subscription") {
			u.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		} else {
			const costCfg = this.#model.cost;
			const inputCost = (u.input * costCfg.input) / 1_000_000;
			const outputCost = (u.output * costCfg.output) / 1_000_000;
			const cacheReadCost = (u.cacheRead * costCfg.cacheRead) / 1_000_000;
			const cacheWriteCost = (u.cacheWrite * costCfg.cacheWrite) / 1_000_000;
			u.cost = {
				input: inputCost,
				output: outputCost,
				cacheRead: cacheReadCost,
				cacheWrite: cacheWriteCost,
				total: inputCost + outputCost + cacheReadCost + cacheWriteCost,
			};
		}
	}

	finish(reason: "stop" | "length" | "toolUse", payload?: AntigravityProviderPayload): AssistantMessage {
		if (this.#finished) return this.#output;

		this.#flushSanitizerIntoText();
		this.#closeActiveBlock();
		this.ensureStarted();

		if (payload) {
			const nativeFileOps = mergeNativeFileOps(payload.nativeFileOps, this.#nativeFileOps);
			this.#output.providerPayload = nativeFileOps
				? { ...payload, nativeFileOps }
				: { ...payload };
		}

		this.#output.stopReason = reason;
		this.#finished = true;
		this.#stream.push({ type: "done", reason, message: this.#output });
		this.#stream.end(this.#output);
		return this.#output;
	}

	fail(
		error: ClassifiedError,
		aborted = false,
		payload?: AntigravityProviderPayload,
	): AssistantMessage {
		if (this.#finished) return this.#output;

		if (this.#activeBlock === "text") {
			this.#flushSanitizerIntoText();
		} else {
			this.#sanitizer.flush();
		}
		this.#closeActiveBlock();
		this.ensureStarted();

		const isAborted = aborted || error.kind === "aborted";
		this.#output.stopReason = isAborted ? "aborted" : "error";
		this.#output.errorStatus = error.status;
		this.#output.errorId = error.code;
		this.#output.errorMessage = redactSecrets(error.message);

		if (payload) {
			const nativeFileOps = mergeNativeFileOps(payload.nativeFileOps, this.#nativeFileOps);
			this.#output.providerPayload = nativeFileOps
				? { ...payload, nativeFileOps }
				: { ...payload };
		}

		this.#finished = true;
		const reason = isAborted ? "aborted" : "error";
		this.#stream.push({ type: "error", reason, error: this.#output });
		this.#stream.end(this.#output);
		return this.#output;
	}

	#emitSanitizedText(clean: string): void {
		if (!clean || this.#finished) return;
		this.ensureStarted();

		if (this.#activeBlock === "thinking") {
			this.#closeActiveBlock();
		}

		if (this.#activeBlock !== "text") {
			const block: TextContent = { type: "text", text: "" };
			this.#output.content.push(block);
			this.#activeIndex = this.#output.content.length - 1;
			this.#activeBlock = "text";
			this.#stream.push({
				type: "text_start",
				contentIndex: this.#activeIndex,
				partial: this.#snapshot(),
			});
		}

		const current = this.#output.content[this.#activeIndex];
		if (current && current.type === "text") {
			current.text += clean;
			this.#streamedText += clean;
			this.#stream.push({
				type: "text_delta",
				contentIndex: this.#activeIndex,
				delta: clean,
				partial: this.#snapshot(),
			});
		}
	}

	#flushSanitizerIntoText(): void {
		const trailing = this.#sanitizer.flush();
		if (trailing) {
			this.#emitSanitizedText(trailing);
		}
	}

	#closeActiveBlock(): void {
		if (this.#activeBlock === null) return;
		const block = this.#output.content[this.#activeIndex];
		const contentIndex = this.#activeIndex;
		const kind = this.#activeBlock;

		this.#activeBlock = null;
		this.#activeIndex = -1;

		if (!block) return;

		if (kind === "thinking" && block.type === "thinking") {
			this.#stream.push({
				type: "thinking_end",
				contentIndex,
				content: block.thinking,
				partial: this.#snapshot(),
			});
		} else if (kind === "text" && block.type === "text") {
			this.#stream.push({
				type: "text_end",
				contentIndex,
				content: block.text,
				partial: this.#snapshot(),
			});
		}
	}

	#needsThinkingSeparator(): boolean {
		if (this.#activeBlock !== "thinking") return false;
		const current = this.#output.content[this.#activeIndex];
		if (!current || current.type !== "thinking") return false;
		return current.thinking.length > 0 && !current.thinking.endsWith("\n");
	}

	#recordNativeFileOps(step: NativeToolStepInput): void {
		const paths = extractFilePaths(step);
		if (paths.length === 0) return;
		const kind = inferFileOpKind(step);
		for (const filePath of paths) {
			const key = `${kind}\0${filePath}`;
			if (!this.#nativeFileOpKeys.has(key)) {
				this.#nativeFileOpKeys.add(key);
				this.#nativeFileOps.push({ kind, path: filePath });
			}
		}
	}

	#snapshot(): AssistantMessage {
		const content: AssistantContentBlock[] = this.#output.content.map(block => ({ ...block }));
		return {
			...this.#output,
			content,
			usage: {
				...this.#output.usage,
				cost: { ...this.#output.usage.cost },
			},
		};
	}
}
