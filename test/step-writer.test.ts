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

	test("falls back to contextTokens when turnUsage is missing or reports 0 input/total without cumulative inflation", () => {
		// 1. Missing turnUsage (only usage_update contextTokens emitted)
		const missingTurnStream = createLocalAssistantMessageEventStream();
		const missingTurnWriter = new StepWriter({
			stream: missingTurnStream,
			model: TEST_MODEL,
			billingClass: "subscription",
		});
		missingTurnWriter.usage(12_000);
		missingTurnWriter.usage(18_500); // Must replace, NEVER sum to 30_500
		missingTurnWriter.usage(18_500, undefined);
		const missingTurnMsg = missingTurnWriter.finish("stop");
		expect(missingTurnMsg.usage).toEqual({
			input: 18_500,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 18_500,
			contextTokens: 18_500,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});

		// 2. turnUsage reports inputTokens === 0 & totalTokens === 0 while usage_update gave contextTokens
		const zeroInputStream = createLocalAssistantMessageEventStream();
		const zeroInputWriter = new StepWriter({
			stream: zeroInputStream,
			model: TEST_MODEL,
			billingClass: "subscription",
		});
		zeroInputWriter.usage(22_400);
		zeroInputWriter.usage(undefined, {
			inputTokens: 0,
			outputTokens: 600,
			totalTokens: 0,
			thoughtTokens: 150,
		});
		const zeroInputMsg = zeroInputWriter.finish("stop");
		expect(zeroInputMsg.usage).toEqual({
			input: 22_400,
			output: 600,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 23_000,
			contextTokens: 22_400,
			reasoningTokens: 150,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});

		// 3. 100% cache-read hit (inputTokens === 0, cachedReadTokens > 0, totalTokens === 0) does NOT double-count contextTokens
		const cacheHitStream = createLocalAssistantMessageEventStream();
		const cacheHitWriter = new StepWriter({
			stream: cacheHitStream,
			model: TEST_MODEL,
			billingClass: "subscription",
		});
		cacheHitWriter.usage(15_000, {
			inputTokens: 0,
			outputTokens: 300,
			cachedReadTokens: 12_000,
			totalTokens: 0,
		});
		const cacheHitMsg = cacheHitWriter.finish("stop");
		expect(cacheHitMsg.usage).toEqual({
			input: 0,
			output: 300,
			cacheRead: 12_000,
			cacheWrite: 0,
			totalTokens: 12_300,
			contextTokens: 15_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
	});

	test("computes accurate USD cost via meteredRateCard for metered billing while subscription always stays $0.00", () => {
		const rateCard = {
			input: 2.5,
			output: 15.0,
			cacheRead: 0.25,
			cacheWrite: 3.0,
		};

		// Metered profile with zero-cost catalog model + explicit meteredRateCard
		const meteredStream = createLocalAssistantMessageEventStream();
		const meteredWriter = new StepWriter({
			stream: meteredStream,
			model: TEST_MODEL,
			billingClass: "metered",
			meteredRateCard: rateCard,
		});
		meteredWriter.usage(50_000);
		meteredWriter.usage(60_000, {
			inputTokens: 100_000,
			outputTokens: 20_000,
			cachedReadTokens: 400_000,
			cachedWriteTokens: 50_000,
		});
		const meteredMsg = meteredWriter.finish("stop");
		expect(meteredMsg.usage.cost.input).toBeCloseTo(0.25, 8);
		expect(meteredMsg.usage.cost.output).toBeCloseTo(0.3, 8);
		expect(meteredMsg.usage.cost.cacheRead).toBeCloseTo(0.1, 8);
		expect(meteredMsg.usage.cost.cacheWrite).toBeCloseTo(0.15, 8);
		expect(meteredMsg.usage.cost.total).toBeCloseTo(0.8, 8);

		// Subscription profile MUST remain $0.00 even when meteredRateCard & non-zero model.cost are passed
		const subStream = createLocalAssistantMessageEventStream();
		const subWriter = new StepWriter({
			stream: subStream,
			model: { ...TEST_MODEL, cost: rateCard },
			billingClass: "subscription",
			meteredRateCard: rateCard,
		});
		subWriter.usage(60_000, {
			inputTokens: 100_000,
			outputTokens: 20_000,
			cachedReadTokens: 400_000,
			cachedWriteTokens: 50_000,
		});
		const subMsg = subWriter.finish("stop");
		expect(subMsg.usage.cost).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		});
	});

	test("nativeToolProgress and in_progress nativeToolStep emit deduplicated • indicators without duplicating completed cards", () => {
		// 1. Inline mode: nativeToolProgress -> duplicate progress -> completed -> duplicate completed -> late progress
		const inlineStream = createLocalAssistantMessageEventStream();
		const inlineWriter = new StepWriter({
			stream: inlineStream,
			model: TEST_MODEL,
			stepDisplay: "inline",
		});

		inlineWriter.nativeToolProgress({
			toolCallId: "tc-edit-1",
			title: "edit_file",
			toolKind: "edit",
			status: "in_progress",
			locations: [{ path: "src/index.ts", line: 10 }],
		});
		// Second in-progress update for the same toolCallId must be deduplicated
		inlineWriter.nativeToolProgress({
			toolCallId: "tc-edit-1",
			title: "edit_file",
			toolKind: "edit",
			status: "running",
			locations: [{ path: "src/index.ts", line: 10 }],
		});
		// Also via nativeToolStep with status: "in_progress" for a second tool
		inlineWriter.nativeToolStep({
			toolCallId: "tc-cmd-2",
			title: "run_command",
			toolKind: "execute",
			status: "in_progress",
			output: "ignored intermediate output",
		});
		// Terminal completions
		inlineWriter.nativeToolStep({
			toolCallId: "tc-edit-1",
			title: "edit_file",
			toolKind: "edit",
			status: "completed",
			diff: "@@ -1 +1 @@\n-old\n+new",
			locations: [{ path: "src/index.ts", line: 10 }],
		});
		// Duplicate terminal update must NOT duplicate the final card
		inlineWriter.nativeToolStep({
			toolCallId: "tc-edit-1",
			title: "edit_file",
			toolKind: "edit",
			status: "completed",
			diff: "@@ -1 +1 @@\n-old\n+new",
			locations: [{ path: "src/index.ts", line: 10 }],
		});
		// Late progress after completion must be ignored
		inlineWriter.nativeToolProgress({
			toolCallId: "tc-edit-1",
			title: "edit_file",
			toolKind: "edit",
			status: "in_progress",
		});
		inlineWriter.nativeToolStep({
			toolCallId: "tc-cmd-2",
			title: "run_command",
			toolKind: "execute",
			status: "completed",
			output: "all tests passed",
		});

		const inlineMsg = inlineWriter.finish("stop", {
			profileId: "default",
			profileHash: "h1",
			billingClass: "subscription",
			modelSlug: "gemini-4-neon-high",
		});
		const thinkingBlock = inlineMsg.content.find(b => b.type === "thinking");
		expect(thinkingBlock?.type).toBe("thinking");
		if (thinkingBlock && thinkingBlock.type === "thinking") {
			const bulletEditMatches = thinkingBlock.thinking.match(/• edit_file \(src\/index\.ts:10\)/g) ?? [];
			const doneEditMatches = thinkingBlock.thinking.match(/✓ edit_file \(src\/index\.ts:10\)/g) ?? [];
			expect(bulletEditMatches.length).toBe(1);
			expect(doneEditMatches.length).toBe(1);
			expect(thinkingBlock.thinking).toContain("• run_command");
			expect(thinkingBlock.thinking).not.toContain("ignored intermediate output");
			expect(thinkingBlock.thinking).toContain("✓ run_command\nall tests passed");
		}
		expect(inlineMsg.providerPayload?.nativeFileOps).toEqual([{ kind: "edit", path: "src/index.ts" }]);

		// 2. Cards mode formats [• ...] and stepDisplay="off" suppresses all output while still recording nativeFileOps
		const cardsStream = createLocalAssistantMessageEventStream();
		const cardsWriter = new StepWriter({ stream: cardsStream, model: TEST_MODEL, stepDisplay: "cards" });
		cardsWriter.nativeToolProgress({
			toolCallId: "tc-card-1",
			title: "read_file",
			locations: [{ path: "src/a.ts" }],
		});
		const cardsMsg = cardsWriter.finish("stop");
		const cardsThinking = cardsMsg.content.find(b => b.type === "thinking");
		expect(cardsThinking?.type === "thinking" ? cardsThinking.thinking : "").toContain("[• read_file (src/a.ts)]");

		const offStream = createLocalAssistantMessageEventStream();
		const offWriter = new StepWriter({ stream: offStream, model: TEST_MODEL, stepDisplay: "off" });
		offWriter.nativeToolProgress({
			toolCallId: "tc-off-1",
			title: "write_file",
			toolKind: "write",
			locations: [{ path: "src/off.ts" }],
		});
		offWriter.text("Quiet result.");
		const offMsg = offWriter.finish("stop", {
			profileId: "default",
			profileHash: "h1",
			billingClass: "subscription",
			modelSlug: "gemini-4-neon-high",
		});
		expect(offMsg.content).toEqual([{ type: "text", text: "Quiet result." }]);
		expect(offMsg.providerPayload?.nativeFileOps).toEqual([{ kind: "write", path: "src/off.ts" }]);
	});

	test("propagates errorModelScoped on model-scoped quota failures and omits it on account-wide or aborted failures", () => {
		const scopedStream = createLocalAssistantMessageEventStream();
		const scopedWriter = new StepWriter({ stream: scopedStream, model: TEST_MODEL });
		const scopedMsg = scopedWriter.fail({
			kind: "quota_exhausted",
			status: 429,
			code: "RESOURCE_EXHAUSTED",
			message: "You've reached today's per-user quota limit for gemini-4-neon; it resets in 4h.",
			retryable: true,
			rotatable: true,
			modelScoped: true,
		});
		expect(scopedMsg.stopReason).toBe("error");
		expect(scopedMsg.errorStatus).toBe(429);
		expect(scopedMsg.errorModelScoped).toBe(true);

		const abortedStream = createLocalAssistantMessageEventStream();
		const abortedWriter = new StepWriter({ stream: abortedStream, model: TEST_MODEL });
		const abortedMsg = abortedWriter.fail(
			{
				kind: "quota_exhausted",
				status: 429,
				code: "RESOURCE_EXHAUSTED",
				message: "aborted",
				retryable: false,
				rotatable: false,
				modelScoped: true,
			},
			true,
		);
		expect(abortedMsg.stopReason).toBe("aborted");
		expect(abortedMsg.errorModelScoped).toBeUndefined();

		const familyStream = createLocalAssistantMessageEventStream();
		const familyWriter = new StepWriter({ stream: familyStream, model: TEST_MODEL });
		const familyMsg = familyWriter.fail({
			kind: "quota_exhausted",
			status: 429,
			code: "RESOURCE_EXHAUSTED",
			message: "Individual quota reached. Resets in 2 hours.",
			retryable: true,
			rotatable: true,
		});
		expect(familyMsg.errorModelScoped).toBeUndefined();
	});
});
