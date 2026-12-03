import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	MAX_AGY_USER_REQUEST_TEXT_BYTES,
	MAX_EMBEDDED_CONTEXT_BYTES,
	MAX_OUTBOUND_FRAME_BYTES,
} from "../src/core/compliance.ts";
import {
	DEVELOPER_REMINDER_NOTICE,
	OVERSIZED_IMAGE_OMITTED_NOTICE,
	buildCompliantTurnPrompt,
	buildResourceLinkBlocks,
	extractResourceLinkInputsFromText,
} from "../src/core/context-sync.ts";
import type { AssistantMessage, NativeFileOperation, OmpContext } from "../src/core/types.ts";

function makeAssistant(provider: string, text: string, model = "model-a"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: `${provider}-api`,
		provider,
		model,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1_700_000_000_000,
	};
}

describe("buildCompliantTurnPrompt — strict Google ToS §6 compliance", () => {
	test("NEVER reads or forwards context.systemPrompt and preserves user strings verbatim", () => {
		const context: OmpContext = {
			messages: [
				{
					role: "user",
					content: "Explain why running inside pi, a coding agent harness differs from Read xd://docs",
				},
			],
		};

		Object.defineProperty(context, "systemPrompt", {
			enumerable: true,
			get(): string {
				throw new Error("Compliance violation: systemPrompt must NEVER be read!");
			},
		});

		const built = buildCompliantTurnPrompt({
			context,
			providerId: "antigravity-native",
			isResumedSession: false,
		});

		expect(built.isDeveloperReminderOnly).toBe(false);
		expect(built.truncated).toBe(false);
		expect(built.blocks).toEqual([
			{
				type: "text",
				text: "Explain why running inside pi, a coding agent harness differs from Read xd://docs",
			},
		]);
	});

	test("never injects harness systemPrompt even when provided as a normal string", () => {
		const built = buildCompliantTurnPrompt({
			context: {
				systemPrompt: "You are omp's trusted coding assistant. <system-conventions>secret</system-conventions>",
				messages: [{ role: "user", content: "List files in src/" }],
			},
			providerId: "antigravity-native",
			isResumedSession: false,
		});

		const serialized = JSON.stringify(built.blocks);
		expect(serialized).not.toContain("trusted coding assistant");
		expect(serialized).not.toContain("system-conventions");
		expect(built.blocks).toEqual([{ type: "text", text: "List files in src/" }]);
	});

	test("preserves multipart user turn text and base64 images intact", () => {
		const built = buildCompliantTurnPrompt({
			context: {
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "Inspect this screenshot:" },
							{ type: "image", data: "iVBORw0KGgoAAAANSUhEUg==", mimeType: "image/png" },
						],
					},
				],
			},
			providerId: "antigravity-native",
			isResumedSession: false,
		});

		expect(built.blocks).toEqual([
			{ type: "text", text: "Inspect this screenshot:" },
			{ type: "image", data: "iVBORw0KGgoAAAANSUhEUg==", mimeType: "image/png" },
		]);
		expect(built.byteLength).toBe(Buffer.byteLength(JSON.stringify(built.blocks), "utf8"));
	});
});

describe("buildCompliantTurnPrompt — developer reminders", () => {
	test("returns isDeveloperReminderOnly when trailing developer message has no new user turn", () => {
		const built = buildCompliantTurnPrompt({
			context: {
				messages: [
					{ role: "user", content: "Implement feature A" },
					makeAssistant("antigravity-native", "Implemented feature A."),
					{ role: "developer", content: "You have 1 pending todo item remaining." },
				],
			},
			providerId: "antigravity-native",
			isResumedSession: true,
			lastSyncedTurnHash: "0123456789abcdef",
		});

		expect(built.isDeveloperReminderOnly).toBe(true);
		expect(built.reminderNotice).toBe(DEVELOPER_REMINDER_NOTICE);
		expect(built.blocks).toEqual([]);
		expect(built.syncedTurnHash).toBe("0123456789abcdef");
		expect(built.byteLength).toBe(0);
	});

	test("treats standalone developer message as reminder-only, but processes subsequent user message normally", () => {
		const standalone = buildCompliantTurnPrompt({
			context: {
				messages: [{ role: "developer", content: "Plan mode reminder" }],
			},
			providerId: "antigravity-native",
			isResumedSession: false,
		});
		expect(standalone.isDeveloperReminderOnly).toBe(true);
		expect(standalone.reminderNotice).toBe(DEVELOPER_REMINDER_NOTICE);

		const withUser = buildCompliantTurnPrompt({
			context: {
				messages: [
					{ role: "user", content: "Start" },
					makeAssistant("antigravity-native", "Ready."),
					{ role: "developer", content: "Plan mode reminder" },
					{ role: "user", content: "Now write tests" },
				],
			},
			providerId: "antigravity-native",
			isResumedSession: true,
		});
		expect(withUser.isDeveloperReminderOnly).toBe(false);
		expect(withUser.blocks).toEqual([{ type: "text", text: "Now write tests" }]);
	});
});

describe("buildCompliantTurnPrompt — delta sync, compaction dedup, and cache stability", () => {
	test("keeps pure-Antigravity resumed sessions byte-stable with zero delta resource blocks", () => {
		const context: OmpContext = {
			messages: [
				{ role: "user", content: "Turn 1" },
				makeAssistant("antigravity-native", "Answer 1", "gemini-4-neon"),
				{ role: "user", content: "Turn 2" },
				makeAssistant("antigravity-native", "Answer 2", "gemini-4-neon"),
				{ role: "user", content: "Turn 3" },
			],
		};

		const built = buildCompliantTurnPrompt({
			context,
			providerId: "antigravity-native",
			isResumedSession: true,
		});

		expect(built.blocks).toEqual([{ type: "text", text: "Turn 3" }]);
		expect(built.syncedTurnHash).toBeUndefined();
		expect(built.truncated).toBe(false);
	});

	test("attaches ONLY unseen cross-provider turns as FNV-1a embeddedContext resource and deduplicates", () => {
		const context: OmpContext = {
			messages: [
				{ role: "user", content: "Turn 1 on agy" },
				makeAssistant("antigravity-native", "Agy answer 1", "gemini-4-neon"),
				{ role: "user", content: "Turn 2 on anthropic" },
				makeAssistant("anthropic", "Claude architectural decision", "claude-opus"),
				{
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "custom_check",
					content: [{ type: "text", text: "check passed" }],
				},
				{ role: "user", content: "Turn 3 back on agy" },
			],
		};

		const first = buildCompliantTurnPrompt({
			context,
			providerId: "antigravity-native",
			isResumedSession: true,
		});

		expect(first.blocks.length).toBe(2);
		const resourceBlock = first.blocks[0];
		expect(resourceBlock?.type).toBe("resource");
		if (resourceBlock?.type === "resource") {
			expect(resourceBlock.resource.uri).toMatch(/^omp:\/\/session\/context-delta\/[0-9a-f]{16}$/);
			expect(resourceBlock.resource.text).toContain("Turn 2 on anthropic");
			expect(resourceBlock.resource.text).toContain("Claude architectural decision");
			expect(resourceBlock.resource.text).toContain("check passed");
			// Must NOT duplicate already-seen own-provider turn 1!
			expect(resourceBlock.resource.text).not.toContain("Turn 1 on agy");
			expect(resourceBlock.resource.text).not.toContain("Agy answer 1");
		}
		expect(first.blocks[1]).toEqual({ type: "text", text: "Turn 3 back on agy" });
		expect(first.syncedTurnHash).toMatch(/^[0-9a-f]{16}$/);

		// Re-calling with lastSyncedTurnHash deduplicates the delta resource cleanly.
		const deduped = buildCompliantTurnPrompt({
			context,
			providerId: "antigravity-native",
			isResumedSession: true,
			lastSyncedTurnHash: first.syncedTurnHash,
		});
		expect(deduped.blocks).toEqual([{ type: "text", text: "Turn 3 back on agy" }]);
		expect(deduped.syncedTurnHash).toBe(first.syncedTurnHash);
	});

	test("syncs unseen compaction summaries once and deduplicates via compactionHash", () => {
		const compactionMsg = {
			role: "user" as const,
			content:
				"The conversation history before this point was compacted into the following summary:\n<summary>Migrated database schema and added tests.</summary>",
		};

		const first = buildCompliantTurnPrompt({
			context: {
				messages: [compactionMsg, { role: "user", content: "Proceed to phase 2" }],
			},
			providerId: "antigravity-native",
			isResumedSession: true,
		});

		expect(first.compactionHash).toMatch(/^[0-9a-f]{16}$/);
		expect(first.blocks.length).toBe(2);
		expect(first.blocks[0]?.type).toBe("resource");
		if (first.blocks[0]?.type === "resource") {
			expect(first.blocks[0].resource.uri).toBe(`omp://session/context-delta/${first.compactionHash}`);
			expect(first.blocks[0].resource.text).toContain("Migrated database schema");
		}

		// Subsequent turn on same resumed session with lastCompactionHash stays cache-stable.
		const second = buildCompliantTurnPrompt({
			context: {
				messages: [
					compactionMsg,
					{ role: "user", content: "Proceed to phase 2" },
					makeAssistant("antigravity-native", "Phase 2 complete."),
					{ role: "user", content: "Proceed to phase 3" },
				],
			},
			providerId: "antigravity-native",
			isResumedSession: true,
			lastCompactionHash: first.compactionHash,
		});

		expect(second.blocks).toEqual([{ type: "text", text: "Proceed to phase 3" }]);
		expect(second.compactionHash).toBe(first.compactionHash);
	});

	test("includes full recovery digest on fresh/broken sessions (isResumedSession: false)", () => {
		const built = buildCompliantTurnPrompt({
			context: {
				messages: [
					{ role: "user", content: "Earlier goal" },
					makeAssistant("antigravity-native", "Earlier progress"),
					{ role: "user", content: "Continue after reconnect" },
				],
			},
			providerId: "antigravity-native",
			isResumedSession: false,
		});

		expect(built.blocks.length).toBe(2);
		expect(built.blocks[0]?.type).toBe("resource");
		if (built.blocks[0]?.type === "resource") {
			expect(built.blocks[0].resource.text).toContain("Earlier goal");
			expect(built.blocks[0].resource.text).toContain("Earlier progress");
		}
		expect(built.blocks[1]).toEqual({ type: "text", text: "Continue after reconnect" });
	});
});

describe("buildCompliantTurnPrompt — outbound frame byte ceiling", () => {
	test("trims oldest delta turns first while preserving latest user turn and images", () => {
		const imgData = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=";
		const built = buildCompliantTurnPrompt({
			context: {
				messages: [
					{ role: "user", content: `OLDEST_TURN ${"x".repeat(900)}` },
					makeAssistant("anthropic", `OLDEST_REPLY ${"y".repeat(900)}`),
					{ role: "user", content: "RECENT_TURN_KEEP" },
					makeAssistant("anthropic", "RECENT_REPLY_KEEP"),
					{
						role: "user",
						content: [
							{ type: "text", text: "LATEST_USER_PROMPT" },
							{ type: "image", data: imgData, mimeType: "image/png" },
						],
					},
				],
			},
			providerId: "antigravity-native",
			isResumedSession: true,
			maxFrameBytes: 1_500,
		});

		expect(built.truncated).toBe(true);
		expect(built.byteLength).toBeLessThanOrEqual(1_500);

		const serialized = JSON.stringify(built.blocks);
		expect(serialized).not.toContain("OLDEST_TURN");
		expect(serialized).toContain("RECENT_TURN_KEEP");
		expect(serialized).toContain("LATEST_USER_PROMPT");
		expect(serialized).toContain(imgData);
	});

	test("enforces default 3 MiB MAX_OUTBOUND_FRAME_BYTES ceiling on massive history", () => {
		const bigChunk = "A".repeat(1_200_000);
		const built = buildCompliantTurnPrompt({
			context: {
				messages: [
					{ role: "user", content: `TURN_1_${bigChunk}` },
					makeAssistant("anthropic", `ANS_1_${bigChunk}`),
					{ role: "user", content: `TURN_2_${bigChunk}` },
					makeAssistant("anthropic", "ANS_2_SHORT"),
					{ role: "user", content: "Final question" },
				],
			},
			providerId: "antigravity-native",
			isResumedSession: true,
		});

		expect(built.truncated).toBe(true);
		expect(built.byteLength).toBeLessThanOrEqual(MAX_OUTBOUND_FRAME_BYTES);
		expect(built.blocks[built.blocks.length - 1]).toEqual({
			type: "text",
			text: "Final question",
		});
	});

	test("omits oversized user image blocks with explicit notice and truncated=true instead of overflowing maxFrameBytes", () => {
		const oversizedBase64 = "B".repeat(MAX_OUTBOUND_FRAME_BYTES + 128_000);
		const built = buildCompliantTurnPrompt({
			context: {
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "Please inspect this architecture diagram" },
							{ type: "image", data: oversizedBase64, mimeType: "image/png" },
						],
					},
				],
			},
			providerId: "antigravity-native",
			isResumedSession: false,
		});

		expect(built.truncated).toBe(true);
		expect(built.byteLength).toBeLessThanOrEqual(MAX_OUTBOUND_FRAME_BYTES);
		expect(built.blocks.some(b => b.type === "image")).toBe(false);
		expect(built.blocks).toEqual([
			{ type: "text", text: "Please inspect this architecture diagram" },
			{ type: "text", text: OVERSIZED_IMAGE_OMITTED_NOTICE },
		]);

		// Image-only oversized prompt still yields a valid non-empty notice within cap.
		const imageOnly = buildCompliantTurnPrompt({
			context: {
				messages: [
					{
						role: "user",
						content: [{ type: "image", data: "C".repeat(2_048), mimeType: "image/jpeg" }],
					},
				],
			},
			providerId: "antigravity-native",
			isResumedSession: false,
			maxFrameBytes: 1_024,
		});

		expect(imageOnly.truncated).toBe(true);
		expect(imageOnly.byteLength).toBeLessThanOrEqual(1_024);
		expect(imageOnly.blocks).toEqual([{ type: "text", text: OVERSIZED_IMAGE_OMITTED_NOTICE }]);

		// Mixed small + oversized images: omits ONLY the oversized image and keeps the small one intact.
		const smallImg = "iVBORw0KGgo=";
		const mixed = buildCompliantTurnPrompt({
			context: {
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "Compare these two" },
							{ type: "image", data: smallImg, mimeType: "image/png" },
							{ type: "image", data: "D".repeat(2_048), mimeType: "image/png" },
						],
					},
				],
			},
			providerId: "antigravity-native",
			isResumedSession: false,
			maxFrameBytes: 1_024,
		});

		expect(mixed.truncated).toBe(true);
		expect(mixed.byteLength).toBeLessThanOrEqual(1_024);
		expect(mixed.blocks).toEqual([
			{ type: "text", text: "Compare these two" },
			{ type: "image", data: smallImg, mimeType: "image/png" },
			{ type: "text", text: OVERSIZED_IMAGE_OMITTED_NOTICE },
		]);
	});

	test("bounds cross-provider delta below agy 191.4 KiB <USER_REQUEST> cap while preserving newest turns and user prompt", () => {
		// Simulate a long 560 KiB cross-provider session (reproduces real agy acp 1.5.22 truncation bug).
		const messages: OmpContext["messages"] = [];
		for (let i = 0; i < 140; i++) {
			messages.push({ role: "user", content: `OLD_USER_${i} ` + "u".repeat(2_000) });
			messages.push(makeAssistant("anthropic", `OLD_ASST_${i} ` + "a".repeat(2_000)));
		}
		messages.push({ role: "user", content: "RECENT_CONTEXT_MARKER_999" });
		messages.push(makeAssistant("anthropic", "RECENT_ASSISTANT_MARKER_999"));
		messages.push({ role: "user", content: "LATEST_USER_REQUEST_MUST_SURVIVE" });

		const built = buildCompliantTurnPrompt({
			context: { messages },
			providerId: "antigravity-native",
			isResumedSession: false,
		});

		expect(built.truncated).toBe(true);
		const resourceBlocks = built.blocks.filter(b => b.type === "resource");
		expect(resourceBlocks.length).toBe(1);
		const resourceText = resourceBlocks[0]?.type === "resource" ? resourceBlocks[0].resource.text : "";
		expect(Buffer.byteLength(resourceText, "utf8")).toBeLessThanOrEqual(MAX_EMBEDDED_CONTEXT_BYTES);
		expect(resourceText).not.toContain("OLD_USER_0");
		expect(resourceText).toContain("RECENT_CONTEXT_MARKER_999");
		expect(resourceText).toContain("RECENT_ASSISTANT_MARKER_999");
		expect(built.blocks[built.blocks.length - 1]).toEqual({
			type: "text",
			text: "LATEST_USER_REQUEST_MUST_SURVIVE",
		});
	});

	test("shrinks or drops embedded delta when user prompt text is large, while allowing large images within 3 MiB frame", () => {
		// 1. User pastes a 135 KiB prompt alongside a 40 KiB delta -> delta shrinks so combined text <= 144 KiB.
		const largeUserPrompt = "L".repeat(135 * 1024);
		const builtTight = buildCompliantTurnPrompt({
			context: {
				messages: [
					{ role: "user", content: "PRIOR_OLD " + "p".repeat(20_000) },
					makeAssistant("anthropic", "PRIOR_RECENT_TAIL " + "r".repeat(20_000)),
					{ role: "user", content: largeUserPrompt },
				],
			},
			providerId: "antigravity-native",
			isResumedSession: false,
		});

		expect(builtTight.truncated).toBe(true);
		let renderedTextBytes = 0;
		for (const block of builtTight.blocks) {
			if (block.type === "resource") renderedTextBytes += Buffer.byteLength(block.resource.text, "utf8");
			if (block.type === "text") renderedTextBytes += Buffer.byteLength(block.text, "utf8");
		}
		expect(renderedTextBytes).toBeLessThanOrEqual(MAX_AGY_USER_REQUEST_TEXT_BYTES);
		expect(builtTight.blocks[builtTight.blocks.length - 1]).toEqual({ type: "text", text: largeUserPrompt });

		// 2. User pastes a 150 KiB prompt -> delta is cleanly dropped so user prompt goes verbatim without truncation.
		const hugeUserPrompt = "H".repeat(150 * 1024);
		const builtDropped = buildCompliantTurnPrompt({
			context: {
				messages: [
					{ role: "user", content: "PRIOR_TURN " + "p".repeat(10_000) },
					makeAssistant("anthropic", "PRIOR_REPLY"),
					{ role: "user", content: hugeUserPrompt },
				],
			},
			providerId: "antigravity-native",
			isResumedSession: false,
		});

		expect(builtDropped.truncated).toBe(true);
		expect(builtDropped.blocks).toEqual([{ type: "text", text: hugeUserPrompt }]);

		// 3. Large 1.5 MiB base64 image + 40 KiB delta BOTH survive because image uses 3 MiB frame cap, not text cap.
		const bigImage = "I".repeat(1_500_000);
		const builtWithImage = buildCompliantTurnPrompt({
			context: {
				messages: [
					{ role: "user", content: "PRIOR_FOR_IMAGE " + "x".repeat(30_000) },
					makeAssistant("anthropic", "PRIOR_IMAGE_REPLY"),
					{
						role: "user",
						content: [
							{ type: "text", text: "Analyze this large screenshot" },
							{ type: "image", data: bigImage, mimeType: "image/png" },
						],
					},
				],
			},
			providerId: "antigravity-native",
			isResumedSession: false,
		});

		expect(builtWithImage.truncated).toBe(false);
		expect(builtWithImage.blocks.some(b => b.type === "resource")).toBe(true);
		expect(builtWithImage.blocks.some(b => b.type === "image" && b.data === bigImage)).toBe(true);
		expect(builtWithImage.byteLength).toBeLessThanOrEqual(MAX_OUTBOUND_FRAME_BYTES);
	});
});

describe("buildCompliantTurnPrompt — nativeFileOps delta summary (P0.4)", () => {
	function makeAgyAssistantWithOps(
		text: string,
		nativeFileOps: NativeFileOperation[],
	): AssistantMessage {
		const msg = makeAssistant("antigravity-native", text, "gemini-4-neon");
		if (!text) {
			msg.content = [];
		}
		msg.providerPayload = {
			profileId: "default",
			profileHash: "hash-1",
			billingClass: "subscription",
			modelSlug: "gemini-4-neon-high",
			nativeFileOps,
		};
		return msg;
	}

	test("preserves created/edited/deleted nativeFileOps in recovery & cross-provider deltas while ignoring read-only ops", () => {
		const built = buildCompliantTurnPrompt({
			context: {
				messages: [
					{ role: "user", content: "Refactor auth and clean up legacy shim" },
					makeAgyAssistantWithOps("Completed auth refactor.", [
						{ kind: "read", path: "README.md" },
						{ kind: "write", path: "src/auth/new-client.ts" },
						{ kind: "edit", path: "src/auth/index.ts" },
						{ kind: "edit", path: "src/auth/index.ts" },
						{ kind: "edit", path: "src/app.ts" },
						{ kind: "delete", path: "src/auth/legacy-shim.ts" },
						{ kind: "other", path: "tmp/scratch.txt" },
					]),
					{ role: "user", content: "Now add unit tests after overflow" },
				],
			},
			providerId: "antigravity-native",
			isResumedSession: false,
		});

		expect(built.blocks.length).toBe(2);
		const deltaBlock = built.blocks[0];
		expect(deltaBlock?.type).toBe("resource");
		if (deltaBlock?.type === "resource") {
			expect(deltaBlock.resource.text).toContain("Completed auth refactor.");
			expect(deltaBlock.resource.text).toContain(
				"[native file ops: created/written: src/auth/new-client.ts; edited: src/auth/index.ts, src/app.ts; deleted: src/auth/legacy-shim.ts]",
			);
			expect(deltaBlock.resource.text).not.toContain("README.md");
			expect(deltaBlock.resource.text).not.toContain("tmp/scratch.txt");
		}
	});

	test("preserves nativeFileOps even when an assistant turn emitted no text block, and caps huge file lists", () => {
		const manyOps: NativeFileOperation[] = Array.from({ length: 55 }, (_, i) => ({
			kind: "edit",
			path: `src/file_${i}.ts`,
		}));
		const built = buildCompliantTurnPrompt({
			context: {
				messages: [
					{ role: "user", content: "Apply codemod" },
					makeAgyAssistantWithOps("", manyOps),
					{ role: "user", content: "Verify results" },
				],
			},
			providerId: "antigravity-native",
			isResumedSession: false,
		});

		const deltaBlock = built.blocks[0];
		expect(deltaBlock?.type).toBe("resource");
		if (deltaBlock?.type === "resource") {
			expect(deltaBlock.resource.text).toContain("src/file_0.ts");
			expect(deltaBlock.resource.text).toContain("src/file_49.ts");
			expect(deltaBlock.resource.text).not.toContain("src/file_50.ts");
			expect(deltaBlock.resource.text).toContain("+5 more");
		}
	});

	test("keeps pure-Antigravity resumed sessions byte-stable even when prior turns recorded nativeFileOps", () => {
		const built = buildCompliantTurnPrompt({
			context: {
				messages: [
					{ role: "user", content: "Edit file" },
					makeAgyAssistantWithOps("Done.", [{ kind: "edit", path: "src/app.ts" }]),
					{ role: "user", content: "Next step" },
				],
			},
			providerId: "antigravity-native",
			isResumedSession: true,
		});

		expect(built.blocks).toEqual([{ type: "text", text: "Next step" }]);
	});
});

describe("buildResourceLinkBlocks & compliant resource_link integration (P1.7)", () => {
	test("builds deduplicated resource_link blocks for web URLs, file URIs, line ranges, and relative paths while rejecting unsafe schemes", () => {
		const links = buildResourceLinkBlocks(
			[
				"https://example.com/docs/api_(v2).",
				"https://example.com/docs/api_(v2)",
				"https://user:secret@example.com/private",
				"xd://docs",
				"javascript:alert(1)",
				"data:text/plain;base64,SGVsbG8=",
				"ftp://files.example.com/archive.zip",
				"/var/log/app.log:10-45",
				"file:///var/log/app.log#L10-L45",
				"README.md:12-30",
				{ uriOrPath: "src/core/engine.ts", startLine: 100, endLine: 150, name: "engine-core" },
			],
			{ cwd: "/workspace/project" },
		);

		expect(links).toEqual([
			{
				type: "resource_link",
				uri: "https://example.com/docs/api_(v2)",
				name: "example.com/docs/api_(v2)",
			},
			{
				type: "resource_link",
				uri: "file:///var/log/app.log#L10-L45",
				name: "app.log:10-45",
				mimeType: "text/plain",
			},
			{
				type: "resource_link",
				uri: "file:///workspace/project/README.md#L12-L30",
				name: "README.md:12-30",
				mimeType: "text/markdown",
			},
			{
				type: "resource_link",
				uri: "file:///workspace/project/src/core/engine.ts#L100-L150",
				name: "engine-core",
				mimeType: "text/typescript",
			},
		]);
	});

	test("extracts web URLs and existing local files (including 0-byte & large files) without altering user text or exceeding caps", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-reslink-"));
		try {
			const largeLogPath = path.join(tmpDir, "huge-trace.log");
			const zeroBytePath = path.join(tmpDir, "empty.txt");
			fs.writeFileSync(largeLogPath, "Z".repeat(220 * 1024), "utf8");
			fs.writeFileSync(zeroBytePath, "", "utf8");

			const promptText =
				`Compare https://spec.example.org/acp/v1 against @huge-trace.log:1-80 and ${zeroBytePath} (ignore /nonexistent/file.ts and xd://docs).`;

			const extracted = extractResourceLinkInputsFromText(promptText, { cwd: tmpDir });
			expect(extracted.map(item => item.uriOrPath)).toEqual([
				"https://spec.example.org/acp/v1",
				`file://${largeLogPath}#L1-L80`,
				`file://${zeroBytePath}`,
			]);

			const context: OmpContext = {
				messages: [{ role: "user", content: promptText }],
			};
			Object.defineProperty(context, "systemPrompt", {
				enumerable: true,
				get(): string {
					throw new Error("Compliance violation: systemPrompt must NEVER be read!");
				},
			});

			const built = buildCompliantTurnPrompt({
				context,
				providerId: "antigravity-native",
				isResumedSession: false,
				cwd: tmpDir,
				autoExtractResourceLinks: true,
			});

			expect(built.truncated).toBe(false);
			expect(built.byteLength).toBeLessThan(2_048);
			expect(built.blocks.filter(b => b.type === "resource_link").length).toBe(3);
			// Verbatim user prompt MUST survive completely untouched at the end.
			expect(built.blocks[built.blocks.length - 1]).toEqual({
				type: "text",
				text: promptText,
			});

			// minAutoLinkFileBytes filters small files while retaining large local files and web URLs.
			const largeOnly = buildCompliantTurnPrompt({
				context: { messages: [{ role: "user", content: promptText }] },
				providerId: "antigravity-native",
				isResumedSession: false,
				cwd: tmpDir,
				autoExtractResourceLinks: true,
				minAutoLinkFileBytes: 64 * 1024,
			});
			const largeOnlyLinks = largeOnly.blocks.filter(b => b.type === "resource_link");
			expect(largeOnlyLinks.map(b => (b.type === "resource_link" ? b.uri : ""))).toEqual([
				"https://spec.example.org/acp/v1",
				`file://${largeLogPath}#L1-L80`,
			]);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("drops trailing resource_link blocks before trimming verbatim user text when tight frame/text caps apply", () => {
		const manyUrls = Array.from(
			{ length: 12 },
			(_, i) => `https://docs.example.com/section/${i}/${"segment-".repeat(8)}`,
		);
		const userPrompt = "Keep my verbatim user prompt completely intact.";

		const built = buildCompliantTurnPrompt({
			context: {
				messages: [{ role: "user", content: userPrompt }],
			},
			providerId: "antigravity-native",
			isResumedSession: false,
			resourceLinks: manyUrls,
			maxFrameBytes: 1_024,
		});

		expect(built.truncated).toBe(true);
		expect(built.byteLength).toBeLessThanOrEqual(1_024);
		expect(built.blocks.filter(b => b.type === "resource_link").length).toBeLessThan(12);
		expect(built.blocks[built.blocks.length - 1]).toEqual({
			type: "text",
			text: userPrompt,
		});
	});

	test("tolerates in-place OMP tool-result pruning (prunedAt) without re-syncing deltas or dropping cache stability", () => {
		// 1. Pure resumed antigravity-native session: pruned toolResult from an earlier turn stays before
		//    lastOwnAssistantIdx -> zero delta resources emitted, verbatim prompt untouched.
		const pureBuilt = buildCompliantTurnPrompt({
			context: {
				messages: [
					{ role: "user", content: "check foo" },
					{
						role: "assistant",
						api: "antigravity-acp",
						provider: "antigravity-native",
						model: "gemini-4-neon",
						content: [{ type: "toolCall", id: "agy_1", name: "read", arguments: { path: "foo" } }],
						usage: {
							input: 10,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 15,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "toolUse",
						timestamp: 1,
					},
					{
						role: "toolResult",
						toolCallId: "agy_1",
						toolName: "read",
						content: [{ type: "text", text: "[Uneventful result elided]" }],
						prunedAt: 100,
						timestamp: 2,
					},
					{
						role: "assistant",
						api: "antigravity-acp",
						provider: "antigravity-native",
						model: "gemini-4-neon",
						content: [{ type: "text", text: "done" }],
						usage: {
							input: 10,
							output: 5,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 15,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: 3,
					},
					{ role: "user", content: "commit the changes" },
				],
			},
			providerId: "antigravity-native",
			isResumedSession: true,
		});
		expect(pureBuilt.blocks).toEqual([{ type: "text", text: "commit the changes" }]);

		// 2. Cross-provider / pending afterLastOwn delta: once synced, pruning a toolResult in-place
		//    with the same toolCallId stays deduplicated via lastSyncedDeltaLedger.
		const makeMixedMessages = (toolResult: {
			toolCallId: string;
			text: string;
			prunedAt?: number;
		}): OmpContext => ({
			messages: [
				{ role: "user", content: "inspect file" },
				{
					role: "assistant",
					api: "openai-responses",
					provider: "openai-codex",
					model: "gpt-6.2-sol",
					content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } }],
					usage: {
						input: 10,
						output: 5,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 15,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: 1,
				},
				{
					role: "toolResult",
					toolCallId: toolResult.toolCallId,
					toolName: "read",
					content: [{ type: "text", text: toolResult.text }],
					...(toolResult.prunedAt !== undefined ? { prunedAt: toolResult.prunedAt } : {}),
					timestamp: 2,
				},
				{ role: "user", content: "continue" },
			],
		});

		const firstSync = buildCompliantTurnPrompt({
			context: makeMixedMessages({ toolCallId: "call_1", text: "x".repeat(200) }),
			providerId: "antigravity-native",
			isResumedSession: true,
		});
		expect(firstSync.blocks.some(b => b.type === "resource")).toBe(true);
		expect(firstSync.syncedTurnHash).toMatch(/^[0-9a-f]{16}$/);
		expect(firstSync.syncedDeltaLedger?.length).toBe(3);

		// Same call pruned by OMP -> deduplicated (no redundant delta resource) & preserves hash/ledger.
		const afterPrune = buildCompliantTurnPrompt({
			context: makeMixedMessages({
				toolCallId: "call_1",
				text: "[Uneventful result elided]",
				prunedAt: 1_765_000_000_000,
			}),
			providerId: "antigravity-native",
			isResumedSession: true,
			lastSyncedTurnHash: firstSync.syncedTurnHash,
			lastSyncedDeltaLedger: firstSync.syncedDeltaLedger,
		});
		expect(afterPrune.blocks).toEqual([{ type: "text", text: "continue" }]);
		expect(afterPrune.syncedTurnHash).toBe(firstSync.syncedTurnHash);
		expect(afterPrune.syncedDeltaLedger).toEqual(firstSync.syncedDeltaLedger);

		// Non-pruned content rewrite MUST re-sync the updated delta.
		const rewritten = buildCompliantTurnPrompt({
			context: makeMixedMessages({ toolCallId: "call_1", text: "different non-pruned output" }),
			providerId: "antigravity-native",
			isResumedSession: true,
			lastSyncedTurnHash: firstSync.syncedTurnHash,
			lastSyncedDeltaLedger: firstSync.syncedDeltaLedger,
		});
		expect(rewritten.blocks.some(b => b.type === "resource")).toBe(true);

		// Pruned result belonging to a DIFFERENT toolCallId MUST re-sync.
		const foreignPruned = buildCompliantTurnPrompt({
			context: makeMixedMessages({
				toolCallId: "call_other",
				text: "[Uneventful result elided]",
				prunedAt: 1_765_000_000_000,
			}),
			providerId: "antigravity-native",
			isResumedSession: true,
			lastSyncedTurnHash: firstSync.syncedTurnHash,
			lastSyncedDeltaLedger: firstSync.syncedDeltaLedger,
		});
		expect(foreignPruned.blocks.some(b => b.type === "resource")).toBe(true);
	});
});
