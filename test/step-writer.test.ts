import { describe, expect, test } from "bun:test";
import { MAX_DISPLAY_CARD_CHARS } from "../src/core/compliance.ts";
import {
	createLocalAssistantMessageEventStream,
	LocalAssistantMessageEventStream,
} from "../src/core/event-stream.ts";
import { StepWriter } from "../src/core/step-writer.ts";
import type {
	AssistantMessageEvent,
	ClassifiedError,
	OmpModel,
} from "../src/core/types.ts";

const TEST_MODEL: OmpModel = {
	id: "gemini-4-neon",
	name: "Gemini 4 Neon",
	provider: "antigravity-native",
	api: "antigravity-native-acp",
	reasoning: true,
	thinking: {
		mode: "effort",
		efforts: ["low", "medium", "high", "xhigh"],
		defaultLevel: "high",
		requiresEffort: true,
	},
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_048_576,
	maxTokens: 65_536,
};

async function collectEvents(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
	const out: AssistantMessageEvent[] = [];
	for await (const event of stream) {
		out.push(event);
	}
	return out;
}

describe("LocalAssistantMessageEventStream", () => {
	test("delivers queued and async events in FIFO order and resolves result()", async () => {
		const stream = createLocalAssistantMessageEventStream();
		expect(stream).toBeInstanceOf(LocalAssistantMessageEventStream);
		expect(stream.done).toBe(false);

		const writer = new StepWriter({
			stream,
			model: TEST_MODEL,
			clock: { now: () => 1_700_000_000_000 },
		});

		writer.thinking("step 1");
		const consumerPromise = collectEvents(stream);

		await Promise.resolve();
		writer.text("hello ");
		writer.text("world");
		const finalMsg = writer.finish("stop");

		const events = await consumerPromise;
		const resolved = await stream.result();

		expect(stream.done).toBe(true);
		expect(resolved).toBe(finalMsg);
		expect(events.map(e => e.type)).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_end",
			"text_start",
			"text_delta",
			"text_delta",
			"text_end",
			"done",
		]);
	});

	test("handles high-volume O(1) queue compaction and ignores pushes after done", async () => {
		const stream = createLocalAssistantMessageEventStream();
		const writer = new StepWriter({ stream, model: TEST_MODEL });

		for (let i = 0; i < 200; i++) {
			writer.text("x");
		}
		const doneMsg = writer.finish("stop");
		stream.push({ type: "text_delta", contentIndex: 0, delta: "ignored", partial: doneMsg });

		const events = await collectEvents(stream);
		const deltas = events.filter(e => e.type === "text_delta");
		expect(deltas.length).toBe(200);
		expect(doneMsg.content).toEqual([{ type: "text", text: "x".repeat(200) }]);
	});
});

describe("StepWriter", () => {
	test("emits strict OMP block lifecycle across thinking -> text -> toolCall -> finish", async () => {
		const stream = createLocalAssistantMessageEventStream();
		const writer = new StepWriter({ stream, model: TEST_MODEL });

		writer.thinking("analyzing ");
		writer.thinking("problem");
		writer.text("Here is ");
		writer.text("the answer.");
		writer.toolCall("call_1", "custom_lookup", { query: "status" });
		const message = writer.finish("toolUse");

		const events = await collectEvents(stream);
		expect(events.map(e => e.type)).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_delta",
			"thinking_end",
			"text_start",
			"text_delta",
			"text_delta",
			"text_end",
			"toolcall_start",
			"toolcall_delta",
			"toolcall_end",
			"done",
		]);

		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toEqual([
			{ type: "thinking", thinking: "analyzing problem" },
			{ type: "text", text: "Here is the answer." },
			{ type: "toolCall", id: "call_1", name: "custom_lookup", arguments: { query: "status" } },
		]);
	});

	test("sanitizes <SYSTEM_MESSAGE> tags across chunk boundaries and flushes harmless partial tails on finish", async () => {
		const stream = createLocalAssistantMessageEventStream();
		const writer = new StepWriter({ stream, model: TEST_MODEL });

		writer.text("Visible <SYS");
		writer.text("TEM_MESSAGE>internal reminder");
		writer.text(" hidden</SYSTEM_");
		writer.text("MESSAGE> tail <SYS");
		const message = writer.finish("stop");

		expect(writer.streamedText).toBe("Visible  tail <SYS");
		expect(message.content).toEqual([{ type: "text", text: "Visible  tail <SYS" }]);
	});

	test("nativeToolStep tracks nativeFileOps, formats inline traces, clips >12k diffs, and respects stepDisplay=off", async () => {
		const inlineStream = createLocalAssistantMessageEventStream();
		const inlineWriter = new StepWriter({
			stream: inlineStream,
			model: TEST_MODEL,
			stepDisplay: "inline",
		});

		const hugeDiff = `--- a/src/app.ts\n+++ b/src/app.ts\n+${"a".repeat(20_000)}`;
		inlineWriter.nativeToolStep({
			toolCallId: "t1",
			title: "edit_file",
			toolKind: "edit",
			status: "completed",
			diff: hugeDiff,
			locations: [{ path: "src/app.ts", line: 42 }],
		});
		inlineWriter.nativeToolStep({
			toolCallId: "t2",
			title: "read_file",
			toolKind: "read",
			status: "failed",
			output: "Permission denied with token Bearer secret_token_1234567890",
			rawInput: { file_path: "src/secret.ts" },
			isError: true,
		});

		const msg = inlineWriter.finish("stop", {
			profileId: "default",
			profileHash: "abc123",
			billingClass: "subscription",
			modelSlug: "gemini-4-neon-high",
		});

		expect(msg.providerPayload?.nativeFileOps).toEqual([
			{ kind: "edit", path: "src/app.ts" },
			{ kind: "read", path: "src/secret.ts" },
		]);
		const thinkingBlock = msg.content.find(b => b.type === "thinking");
		expect(thinkingBlock?.type).toBe("thinking");
		if (thinkingBlock && thinkingBlock.type === "thinking") {
			expect(thinkingBlock.thinking).toContain("✓ edit_file (src/app.ts:42)");
			expect(thinkingBlock.thinking).toContain("clipped for transcript");
			expect(thinkingBlock.thinking).toContain("✗ read_file");
			expect(thinkingBlock.thinking).toContain("Bearer <redacted>");
			expect(thinkingBlock.thinking).not.toContain("secret_token_1234567890");
			// First step card alone must stay within MAX_DISPLAY_CARD_CHARS (+ newline)
			expect(thinkingBlock.thinking.length).toBeLessThan(MAX_DISPLAY_CARD_CHARS + 500);
		}

		// stepDisplay: "off" still tracks nativeFileOps without emitting thinking blocks
		const offStream = createLocalAssistantMessageEventStream();
		const offWriter = new StepWriter({
			stream: offStream,
			model: TEST_MODEL,
			stepDisplay: "off",
		});
		offWriter.nativeToolStep({
			toolCallId: "t3",
			title: "write_file",
			toolKind: "write",
			status: "completed",
			locations: [{ path: "src/new.ts" }],
		});
		offWriter.text("Done.");
		const offMsg = offWriter.finish("stop", {
			profileId: "default",
			profileHash: "abc123",
			billingClass: "subscription",
			modelSlug: "gemini-4-neon-high",
		});
		expect(offMsg.content).toEqual([{ type: "text", text: "Done." }]);
		expect(offMsg.providerPayload?.nativeFileOps).toEqual([{ kind: "write", path: "src/new.ts" }]);
	});

	test("populates authoritative contextTokens and replaces usage without inflated cumulative sums", () => {
		const stream = createLocalAssistantMessageEventStream();
		const writer = new StepWriter({
			stream,
			model: TEST_MODEL,
			billingClass: "subscription",
		});

		writer.usage(12_345);
		writer.usage(24_680, {
			inputTokens: 10_000,
			outputTokens: 1_500,
			cachedReadTokens: 8_000,
			cachedWriteTokens: 500,
			thoughtTokens: 700,
		});
		// Second update must overwrite rather than sum
		writer.usage(25_000, {
			inputTokens: 10_200,
			outputTokens: 1_600,
			cachedReadTokens: 8_000,
			cachedWriteTokens: 500,
			thoughtTokens: 750,
			totalTokens: 20_300,
		});

		const msg = writer.finish("stop");
		expect(msg.usage).toEqual({
			input: 10_200,
			output: 1_600,
			cacheRead: 8_000,
			cacheWrite: 500,
			totalTokens: 20_300,
			contextTokens: 25_000,
			reasoningTokens: 750,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
	});

	test("fail() attaches errorStatus and redacted errorMessage, omits string errorId, and honors aborted stopReason", async () => {
		const stream = createLocalAssistantMessageEventStream();
		const writer = new StepWriter({ stream, model: TEST_MODEL });
		writer.text("partial");

		const err: ClassifiedError = {
			kind: "tos_violation",
			status: 403,
			code: "TOS_VIOLATION",
			message: "Access suspended; Bearer abcdefghijkl123456",
			retryable: false,
			rotatable: false,
		};
		const failedMsg = writer.fail(err);
		const events = await collectEvents(stream);

		expect(failedMsg.stopReason).toBe("error");
		expect(failedMsg.errorStatus).toBe(403);
		expect(failedMsg.errorId).toBeUndefined();
		expect("errorId" in failedMsg).toBe(false);
		expect(failedMsg.errorMessage).toBe("Access suspended; Bearer <redacted>");
		expect(events.map(e => e.type)).toEqual(["start", "text_start", "text_delta", "text_end", "error"]);

		const abortStream = createLocalAssistantMessageEventStream();
		const abortWriter = new StepWriter({ stream: abortStream, model: TEST_MODEL });
		const abortedMsg = abortWriter.fail(
			{
				kind: "aborted",
				status: 499,
				code: "ABORTED",
				message: "Cancelled by user",
				retryable: false,
				rotatable: false,
			},
			true,
		);
		expect(abortedMsg.stopReason).toBe("aborted");
		expect(abortedMsg.errorId).toBeUndefined();
		expect("errorId" in abortedMsg).toBe(false);
		const abortEvents = await collectEvents(abortStream);
		const lastEv = abortEvents[abortEvents.length - 1];
		expect(lastEv?.type).toBe("error");
		if (lastEv?.type === "error") {
			expect(lastEv.reason).toBe("aborted");
		}
	});
});
