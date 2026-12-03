import { afterEach, describe, expect, test } from "bun:test";
import { NATIVE_AGY_CORE_TOOLS } from "../src/core/compliance.ts";
import {
	McpBridgeServer,
	POLL_TOOL_NAME,
	filterAdditiveOmpTools,
	type ParkedToolCall,
} from "../src/core/mcp-bridge.ts";
import type { OmpToolSchema } from "../src/core/types.ts";

interface JsonRpcResponseBody {
	jsonrpc: string;
	id: string | number | null;
	result?: Record<string, unknown>;
	error?: { code: number; message: string };
}

const activeServers: McpBridgeServer[] = [];

afterEach(async () => {
	while (activeServers.length > 0) {
		const server = activeServers.pop();
		if (server) {
			await server.stop();
		}
	}
});

async function startServer(
	options: Partial<ConstructorParameters<typeof McpBridgeServer>[0]> = {},
): Promise<{ server: McpBridgeServer; calls: ParkedToolCall[] }> {
	const calls: ParkedToolCall[] = [];
	const server = new McpBridgeServer({
		earlyAckMs: 80,
		delegationEarlyAckMs: 220,
		pollLongWaitMs: 80,
		maxPollCycles: 2,
		...options,
		onToolCall: call => {
			calls.push(call);
			options.onToolCall?.(call);
		},
	});
	activeServers.push(server);
	await server.start();
	return { server, calls };
}

function firstContentText(body: JsonRpcResponseBody): string {
	const content = body.result?.content as Array<{ text?: string }> | undefined;
	return content?.[0]?.text ?? "{}";
}

async function postRpc(
	server: McpBridgeServer,
	body: Record<string, unknown>,
	extraHeaders: Record<string, string> = {},
): Promise<Response> {
	return fetch(server.url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${server.token}`,
			...extraHeaders,
		},
		body: JSON.stringify(body),
	});
}

describe("filterAdditiveOmpTools", () => {
	test("strictly excludes all NATIVE_AGY_CORE_TOOLS regardless of case or allowExtraNames", () => {
		const coreTools: OmpToolSchema[] = [
			...Array.from(NATIVE_AGY_CORE_TOOLS, name => ({ name, description: `core ${name}` })),
			{ name: "READ", description: "uppercase core" },
			{ name: "Bash", description: "mixed case core" },
			{ name: "askantigravity", description: "lowercase delegation ban" },
			{ name: POLL_TOOL_NAME, description: "internal poll tool" },
			{ name: "jira_create_ticket", description: "custom user extension" },
			{ name: "deploy_preview", description: "custom user extension" },
		];

		const filtered = filterAdditiveOmpTools(coreTools, {
			allowExtraNames: new Set(["read", "bash", "edit", "AskAntigravity", "jira_create_ticket"]),
		});

		expect(filtered.map(t => t.name)).toEqual(["jira_create_ticket", "deploy_preview"]);
	});

	test("excludes opt-in plan/todo helpers by default and exposes them only when explicitly opted in", () => {
		const tools: OmpToolSchema[] = [
			{ name: "read", description: "native core" },
			{ name: "enter_plan_mode", description: "plan helper" },
			{ name: "exit_plan_mode", description: "plan helper" },
			{ name: "todo_write", description: "todo helper" },
			{ name: "custom_lookup", description: "user extension" },
			{ name: "custom_lookup", description: "duplicate" },
		];

		const defaultFiltered = filterAdditiveOmpTools(tools);
		expect(defaultFiltered.map(t => t.name)).toEqual(["custom_lookup"]);

		const optedIn = filterAdditiveOmpTools(tools, {
			allowExtraNames: new Set(["exit_plan_mode"]),
		});
		expect(optedIn.map(t => t.name)).toEqual(["exit_plan_mode", "custom_lookup"]);
	});

	test("unconditionally excludes antigravity_browser and BRIDGE_DELEGATION_TOOLS regardless of case or allowExtraNames", () => {
		const tools: OmpToolSchema[] = [
			{ name: "antigravity_browser", description: "browser delegation" },
			{ name: "ANTIGRAVITY_BROWSER", description: "uppercase browser delegation" },
			{ name: "Antigravity_Browser", description: "mixed-case browser delegation" },
			{ name: "antigravity_inspect_media", description: "media delegation" },
			{ name: "Antigravity_Research", description: "research delegation" },
			{ name: "ANTIGRAVITY_WORKFLOW", description: "workflow delegation" },
			{ name: "safe_custom_tool", description: "allowed additive tool" },
		];

		const filtered = filterAdditiveOmpTools(tools, {
			allowExtraNames: new Set([
				"antigravity_browser",
				"ANTIGRAVITY_BROWSER",
				"antigravity_inspect_media",
				"antigravity_research",
				"antigravity_workflow",
			]),
		});

		expect(filtered.map(t => t.name)).toEqual(["safe_custom_tool"]);
	});
});

describe("McpBridgeServer HTTP auth, protocol negotiation, and schema sanitization", () => {
	test("enforces Bearer auth (401 on missing/bad token, 200 on valid) and handles /.well-known 404", async () => {
		const { server } = await startServer();

		const spec = server.getAcpServerSpec();
		expect(spec.type).toBe("http");
		expect(spec.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
		expect(server.token).toMatch(/^[0-9a-f]{64}$/);
		expect(spec.headers).toEqual([{ name: "Authorization", value: `Bearer ${server.token}` }]);

		const baseOrigin = new URL(server.url).origin;
		const wellKnown = await fetch(`${baseOrigin}/.well-known/oauth-protected-resource`);
		expect(wellKnown.status).toBe(404);

		const noAuth = await fetch(server.url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
		});
		expect(noAuth.status).toBe(401);

		const wrongAuth = await fetch(server.url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer 0000000000000000000000000000000000000000000000000000000000000000",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
		});
		expect(wrongAuth.status).toBe(401);

		const valid = await postRpc(server, { jsonrpc: "2.0", id: 3, method: "ping" });
		expect(valid.status).toBe(200);
		const body = (await valid.json()) as JsonRpcResponseBody;
		expect(body.id).toBe(3);
		expect(body.result).toEqual({});
	});

	test("supports both MCP-Protocol-Version 2025-11-25 and 2026-07-28 seamlessly", async () => {
		const { server } = await startServer();

		for (const version of ["2025-11-25", "2026-07-28"] as const) {
			const initRes = await postRpc(
				server,
				{
					jsonrpc: "2.0",
					id: `init-${version}`,
					method: "initialize",
					params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "agy", version: "1.5.22" } },
				},
				{ "MCP-Protocol-Version": version },
			);
			expect(initRes.status).toBe(200);
			expect(initRes.headers.get("mcp-protocol-version")).toBe(version);
			const initBody = (await initRes.json()) as JsonRpcResponseBody;
			expect(initBody.result?.protocolVersion).toBe(version);

			const notifRes = await postRpc(
				server,
				{ jsonrpc: "2.0", method: "notifications/initialized" },
				{ "MCP-Protocol-Version": version },
			);
			expect(notifRes.status).toBe(202);
			expect(notifRes.headers.get("mcp-protocol-version")).toBe(version);

			const listRes = await postRpc(
				server,
				{ jsonrpc: "2.0", id: `list-${version}`, method: "tools/list" },
				{ "MCP-Protocol-Version": version },
			);
			expect(listRes.status).toBe(200);
			expect(listRes.headers.get("mcp-protocol-version")).toBe(version);
		}
	});

	test("sanitizes #2038 enum null/empty values, blocks core tools, and exposes bridge_poll_result only when active", async () => {
		const { server } = await startServer();

		// With zero additive tools, bridge_poll_result is not exposed.
		const emptyList = await postRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/list" });
		const emptyBody = (await emptyList.json()) as JsonRpcResponseBody;
		expect(emptyBody.result?.tools).toEqual([]);

		// Even if core tools or delegation tools are passed directly into setTools, they are structurally blocked.
		server.setTools([
			{ name: "read", description: "blocked core" },
			{ name: "edit", description: "blocked core" },
			{ name: "bash", description: "blocked core" },
			{ name: "AskAntigravity", description: "blocked core" },
			{ name: "antigravity_browser", description: "blocked delegation recursion" },
			{ name: "ANTIGRAVITY_BROWSER", description: "blocked delegation recursion uppercase" },
			{ name: "antigravity_research", description: "blocked delegation recursion" },
			{
				name: "ticket_search",
				description: "Search internal issue tracker",
				parameters: {
					type: "object",
					properties: {
						status: { type: "string", enum: ["open", null, "", "closed"] },
						emptyOnly: { type: "string", enum: [null, ""] },
						nested: {
							type: "object",
							properties: {
								priority: { type: "string", enum: ["p0", "", null, "p1"] },
							},
						},
					},
				},
			},
		]);

		const listRes = await postRpc(server, { jsonrpc: "2.0", id: 2, method: "tools/list" });
		expect(listRes.status).toBe(200);
		const listBody = (await listRes.json()) as JsonRpcResponseBody;
		const tools = listBody.result?.tools as Array<{
			name: string;
			inputSchema: Record<string, unknown>;
		}>;

		expect(tools.map(t => t.name)).toEqual(["ticket_search", POLL_TOOL_NAME]);

		const searchSchema = tools[0]?.inputSchema as {
			properties: {
				status: { enum?: unknown[] };
				emptyOnly: { enum?: unknown[] };
				nested: { properties: { priority: { enum?: unknown[] } } };
			};
		};
		expect(searchSchema.properties.status.enum).toEqual(["open", "closed"]);
		expect("enum" in searchSchema.properties.emptyOnly).toBe(false);
		expect(searchSchema.properties.nested.properties.priority.enum).toEqual(["p0", "p1"]);
	});
});

describe("McpBridgeServer parked calls, early-ack, and bridge_poll_result escalation", () => {
	test("completes fast parked tool call inline and supports error results", async () => {
		const { server } = await startServer({
			earlyAckMs: 500,
			onToolCall: call => {
				setTimeout(() => {
					if (call.args.fail) {
						call.resolve({ text: "boom", isError: true });
					} else {
						call.resolve({ text: `ok:${String(call.args.query ?? "")}` });
					}
				}, 10);
			},
		});

		server.setTools([{ name: "custom_search", description: "Custom search" }]);

		const okRes = await postRpc(server, {
			jsonrpc: "2.0",
			id: 10,
			method: "tools/call",
			params: { name: "custom_search", arguments: { query: "hello" } },
		});
		const okBody = (await okRes.json()) as JsonRpcResponseBody;
		expect(okBody.result).toEqual({
			content: [{ type: "text", text: "ok:hello" }],
			isError: false,
		});
		expect(server.pendingCount).toBe(0);

		const errRes = await postRpc(server, {
			jsonrpc: "2.0",
			id: 11,
			method: "tools/call",
			params: { name: "custom_search", arguments: { fail: true } },
		});
		const errBody = (await errRes.json()) as JsonRpcResponseBody;
		expect(errBody.result).toEqual({
			content: [{ type: "text", text: "boom" }],
			isError: true,
		});
		expect(server.pendingCount).toBe(0);
	});

	test("early-acks slow tool calls and resolves via bridge_poll_result long-poll", async () => {
		const { server, calls } = await startServer({
			earlyAckMs: 40,
			pollLongWaitMs: 300,
			maxPollCycles: 3,
		});
		server.setTools([{ name: "slow_build", description: "Long build tool" }]);

		const callRes = await postRpc(server, {
			jsonrpc: "2.0",
			id: 20,
			method: "tools/call",
			params: { name: "slow_build", arguments: { target: "release" } },
		});
		const callBody = (await callRes.json()) as JsonRpcResponseBody;
		const content = callBody.result?.content as Array<{ type: string; text: string }>;
		expect(callBody.result?.isError).toBe(false);

		const ackPayload = JSON.parse(content[0]?.text ?? "{}") as {
			status: string;
			call_id: string;
			poll_tool: string;
		};
		expect(ackPayload.status).toBe("running");
		expect(ackPayload.poll_tool).toBe(POLL_TOOL_NAME);
		const firstCall = calls[0];
		expect(firstCall).toBeDefined();
		expect(ackPayload.call_id).toBe(firstCall?.callId ?? "");
		expect(server.pendingCount).toBe(1);

		// Resolve midway through bridge_poll_result long-poll.
		setTimeout(() => {
			expect(server.resolveToolResult(ackPayload.call_id, { text: "build succeeded" })).toBe(true);
		}, 30);

		const pollRes = await postRpc(server, {
			jsonrpc: "2.0",
			id: 21,
			method: "tools/call",
			params: { name: POLL_TOOL_NAME, arguments: { call_id: ackPayload.call_id } },
		});
		const pollBody = (await pollRes.json()) as JsonRpcResponseBody;
		expect(pollBody.result).toEqual({
			content: [{ type: "text", text: "build succeeded" }],
			isError: false,
		});
		expect(server.pendingCount).toBe(0);
	});

	test("delivers result buffered between early-ack and bridge_poll_result arrival", async () => {
		const { server } = await startServer({ earlyAckMs: 30, pollLongWaitMs: 200 });
		server.setTools([{ name: "edge_tool", description: "Completes right after early-ack" }]);

		const callRes = await postRpc(server, {
			jsonrpc: "2.0",
			id: 30,
			method: "tools/call",
			params: { name: "edge_tool", arguments: {} },
		});
		const callBody = (await callRes.json()) as JsonRpcResponseBody;
		const { call_id } = JSON.parse(firstContentText(callBody)) as { call_id: string };

		// Resolve BEFORE bridge_poll_result is called.
		expect(server.resolveToolResult(call_id, { text: "already finished" })).toBe(true);
		expect(server.pendingCount).toBe(0);

		const pollRes = await postRpc(server, {
			jsonrpc: "2.0",
			id: 31,
			method: "tools/call",
			params: { name: POLL_TOOL_NAME, arguments: { call_id } },
		});
		const pollBody = (await pollRes.json()) as JsonRpcResponseBody;
		expect(pollBody.result).toEqual({
			content: [{ type: "text", text: "already finished" }],
			isError: false,
		});

		// Re-polling consumed call_id reports expired cleanly.
		const replayRes = await postRpc(server, {
			jsonrpc: "2.0",
			id: 32,
			method: "tools/call",
			params: { name: POLL_TOOL_NAME, arguments: { call_id } },
		});
		const replayBody = (await replayRes.json()) as JsonRpcResponseBody;
		expect(replayBody.result?.isError).toBe(true);
	});

	test("uses delegationEarlyAckMs for subagent tools and hands off after maxPollCycles", async () => {
		const { server } = await startServer({
			earlyAckMs: 25,
			delegationEarlyAckMs: 140,
			pollLongWaitMs: 30,
			maxPollCycles: 2,
			onToolCall: call => {
				if (call.toolName === "subagent") {
					// Finishes after standard earlyAckMs (25ms) but before delegationEarlyAckMs (140ms).
					setTimeout(() => call.resolve({ text: "subagent inline result" }), 65);
				}
			},
		});
		server.setTools([
			{ name: "subagent", description: "Delegate subtask" },
			{ name: "very_slow_job", description: "Never finishes within 2 polls" },
		]);

		const subRes = await postRpc(server, {
			jsonrpc: "2.0",
			id: 40,
			method: "tools/call",
			params: { name: "subagent", arguments: { prompt: "audit" } },
		});
		const subBody = (await subRes.json()) as JsonRpcResponseBody;
		expect(subBody.result).toEqual({
			content: [{ type: "text", text: "subagent inline result" }],
			isError: false,
		});

		const slowRes = await postRpc(server, {
			jsonrpc: "2.0",
			id: 41,
			method: "tools/call",
			params: { name: "very_slow_job", arguments: {} },
		});
		const slowBody = (await slowRes.json()) as JsonRpcResponseBody;
		const { call_id } = JSON.parse(firstContentText(slowBody)) as { call_id: string };

		const poll1 = (await (
			await postRpc(server, {
				jsonrpc: "2.0",
				id: 42,
				method: "tools/call",
				params: { name: POLL_TOOL_NAME, arguments: { call_id } },
			})
		).json()) as JsonRpcResponseBody;
		const poll1Payload = JSON.parse(firstContentText(poll1)) as {
			status: string;
			poll_cycle: number;
		};
		expect(poll1Payload.status).toBe("running");
		expect(poll1Payload.poll_cycle).toBe(1);

		const poll2 = (await (
			await postRpc(server, {
				jsonrpc: "2.0",
				id: 43,
				method: "tools/call",
				params: { name: POLL_TOOL_NAME, arguments: { call_id } },
			})
		).json()) as JsonRpcResponseBody;
		const poll2Payload = JSON.parse(firstContentText(poll2)) as {
			status: string;
			poll_cycle: number;
		};
		expect(poll2Payload.status).toBe("handoff_turn_end");
		expect(poll2Payload.poll_cycle).toBe(2);

		server.cancelAllPending("Turn cancelled");
		expect(server.pendingCount).toBe(0);
	});

	test("defers earlyAckMs countdown while a queued call waits for startEarlyAckTimer()", async () => {
		let capturedCall: ParkedToolCall | undefined;
		const { server } = await startServer({
			earlyAckMs: 45,
			pollLongWaitMs: 120,
			onToolCall: call => {
				capturedCall = call;
				call.deferEarlyAck?.();
			},
		});
		server.setTools([{ name: "queued_tool", description: "Queued additive tool" }]);

		let settledInline = false;
		const reqPromise = postRpc(server, {
			jsonrpc: "2.0",
			id: 50,
			method: "tools/call",
			params: { name: "queued_tool", arguments: { step: 2 } },
		}).then(async res => {
			settledInline = true;
			return (await res.json()) as JsonRpcResponseBody;
		});

		// Wait LONGER than earlyAckMs (80ms > 45ms) while queued: must NOT early-ack yet!
		await Bun.sleep(80);
		expect(capturedCall).toBeDefined();
		expect(settledInline).toBe(false);

		// Dispatch the call and resolve within earlyAckMs (15ms < 45ms): must return inline result!
		capturedCall?.startEarlyAckTimer?.();
		await Bun.sleep(15);
		capturedCall?.resolve({ text: "finished after dispatch" });

		const body = await reqPromise;
		expect(body.result).toEqual({
			content: [{ type: "text", text: "finished after dispatch" }],
			isError: false,
		});
		expect(server.pendingCount).toBe(0);
	});

	test("prunes stale completed calls on both #handlePollCall and #handleAdditiveToolCall", async () => {
		let nowMs = 100_000;
		const { server } = await startServer({
			earlyAckMs: 25,
			pollLongWaitMs: 60,
			completedPollTtlMs: 1_000,
			clock: { now: () => nowMs },
		});
		server.setTools([{ name: "slow_tool", description: "Slow tool" }]);

		// Call 1: early-ack, then resolve so it sits buffered for polling.
		const res1 = await postRpc(server, {
			jsonrpc: "2.0",
			id: 60,
			method: "tools/call",
			params: { name: "slow_tool", arguments: { idx: 1 } },
		});
		const { call_id: callId1 } = JSON.parse(
			firstContentText((await res1.json()) as JsonRpcResponseBody),
		) as { call_id: string };
		expect(server.resolveToolResult(callId1, { text: "stale-1" })).toBe(true);

		// Advance clock past TTL and poll -> #handlePollCall prunes stale entry and returns expired error.
		nowMs += 2_000;
		const pollExpired = (await (
			await postRpc(server, {
				jsonrpc: "2.0",
				id: 61,
				method: "tools/call",
				params: { name: POLL_TOOL_NAME, arguments: { call_id: callId1 } },
			})
		).json()) as JsonRpcResponseBody;
		expect(pollExpired.result?.isError).toBe(true);
		expect(firstContentText(pollExpired)).toContain("Unknown or expired");

		// Call 2: early-ack, resolve, advance past TTL, invoke a new additive tool call ->
		// #handleAdditiveToolCall prunes stale entry even before any poll occurs.
		const res2 = await postRpc(server, {
			jsonrpc: "2.0",
			id: 62,
			method: "tools/call",
			params: { name: "slow_tool", arguments: { idx: 2 } },
		});
		const { call_id: callId2 } = JSON.parse(
			firstContentText((await res2.json()) as JsonRpcResponseBody),
		) as { call_id: string };
		expect(server.resolveToolResult(callId2, { text: "stale-2" })).toBe(true);

		nowMs += 2_000;
		const triggerRes = await postRpc(server, {
			jsonrpc: "2.0",
			id: 63,
			method: "tools/call",
			params: { name: "unknown_tool_prune_trigger", arguments: {} },
		});
		expect(triggerRes.status).toBe(200);

		// Rewind clock slightly to prove callId2 was ALREADY pruned by #handleAdditiveToolCall!
		nowMs -= 1_900;
		const pollAfterPrune = (await (
			await postRpc(server, {
				jsonrpc: "2.0",
				id: 64,
				method: "tools/call",
				params: { name: POLL_TOOL_NAME, arguments: { call_id: callId2 } },
			})
		).json()) as JsonRpcResponseBody;
		expect(pollAfterPrune.result?.isError).toBe(true);
		expect(firstContentText(pollAfterPrune)).toContain("Unknown or expired");
	});

	test("rejects oversized POST bodies with HTTP 413 before JSON.parse", async () => {
		const { server, calls } = await startServer({ maxBodyBytes: 512 });
		server.setTools([{ name: "custom_search", description: "Search" }]);

		// 1. Standard oversized POST body (with Content-Length)
		const bigBody = JSON.stringify({
			jsonrpc: "2.0",
			id: 70,
			method: "tools/call",
			params: { name: "custom_search", arguments: { blob: "X".repeat(1_024) } },
		});
		const res = await fetch(server.url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${server.token}`,
			},
			body: bigBody,
		});
		expect(res.status).toBe(413);
		const body = (await res.json()) as JsonRpcResponseBody;
		expect(body.error?.code).toBe(-32098);
		expect(calls.length).toBe(0);

		// 2. Chunked streaming body exceeding cap without Content-Length header
		const streamBody = new ReadableStream<Uint8Array>({
			start(controller) {
				const enc = new TextEncoder();
				controller.enqueue(enc.encode('{"jsonrpc":"2.0","id":71,"method":"ping","params":"'));
				controller.enqueue(enc.encode("Y".repeat(600)));
				controller.enqueue(enc.encode('"}'));
				controller.close();
			},
		});
		const streamedRes = await fetch(server.url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${server.token}`,
			},
			body: streamBody,
		});
		expect(streamedRes.status).toBe(413);
		expect(calls.length).toBe(0);
	});

	test("forwards ImageContent blocks alongside text for both inline and bridge_poll_result tool calls", async () => {
		const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		const webpBase64 = "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";

		const { server } = await startServer({
			earlyAckMs: 40,
			pollLongWaitMs: 300,
			onToolCall: call => {
				if (call.toolName === "render_chart") {
					call.resolve({
						text: "Rendered chart successfully.",
						images: [{ data: pngBase64, mimeType: "image/png" }],
					});
				} else if (call.toolName === "image_only_tool") {
					call.resolve({
						text: "",
						images: [{ data: webpBase64, mimeType: "image/webp" }],
					});
				}
			},
		});
		server.setTools([
			{ name: "render_chart", description: "Render a chart image" },
			{ name: "image_only_tool", description: "Return only an image" },
			{ name: "slow_screenshot", description: "Take a slow screenshot" },
		]);

		// 1. Inline text + image
		const inlineRes = await postRpc(server, {
			jsonrpc: "2.0",
			id: 80,
			method: "tools/call",
			params: { name: "render_chart", arguments: {} },
		});
		const inlineBody = (await inlineRes.json()) as JsonRpcResponseBody;
		expect(inlineBody.result).toEqual({
			content: [
				{ type: "text", text: "Rendered chart successfully." },
				{ type: "image", data: pngBase64, mimeType: "image/png" },
			],
			isError: false,
		});

		// 2. Inline image-only (empty text omitted when images present)
		const imgOnlyRes = await postRpc(server, {
			jsonrpc: "2.0",
			id: 81,
			method: "tools/call",
			params: { name: "image_only_tool", arguments: {} },
		});
		const imgOnlyBody = (await imgOnlyRes.json()) as JsonRpcResponseBody;
		expect(imgOnlyBody.result).toEqual({
			content: [{ type: "image", data: webpBase64, mimeType: "image/webp" }],
			isError: false,
		});

		// 3. Slow call via early-ack + bridge_poll_result preserves images cleanly
		const slowAckRes = await postRpc(server, {
			jsonrpc: "2.0",
			id: 82,
			method: "tools/call",
			params: { name: "slow_screenshot", arguments: {} },
		});
		const { call_id } = JSON.parse(
			firstContentText((await slowAckRes.json()) as JsonRpcResponseBody),
		) as { call_id: string };

		setTimeout(() => {
			server.resolveToolResult(call_id, {
				text: "Captured viewport",
				images: [
					{ data: pngBase64, mimeType: "image/png" },
					{ data: webpBase64, mimeType: "image/webp" },
				],
			});
		}, 15);

		const pollRes = await postRpc(server, {
			jsonrpc: "2.0",
			id: 83,
			method: "tools/call",
			params: { name: POLL_TOOL_NAME, arguments: { call_id } },
		});
		const pollBody = (await pollRes.json()) as JsonRpcResponseBody;
		expect(pollBody.result).toEqual({
			content: [
				{ type: "text", text: "Captured viewport" },
				{ type: "image", data: pngBase64, mimeType: "image/png" },
				{ type: "image", data: webpBase64, mimeType: "image/webp" },
			],
			isError: false,
		});
	});

	test("handles notifications/cancelled for in-flight, queued, and bridge_poll_result calls without hanging", async () => {
		const cancelledEvents: Array<{ callId: string; reason?: string }> = [];
		const { server, calls } = await startServer({
			earlyAckMs: 2_000,
			pollLongWaitMs: 2_000,
			onToolCall: call => {
				if (call.toolName === "queued_job") {
					call.deferEarlyAck?.();
				}
			},
			onToolCallCancelled: (callId, reason) => {
				cancelledEvents.push({ callId, reason });
			},
		});
		server.setTools([
			{ name: "long_job", description: "In-flight slow tool" },
			{ name: "queued_job", description: "Deferred early-ack tool" },
		]);

		// 1. Cancel an in-flight tools/call via numeric requestId (redacts secrets in reason)
		const inFlightPromise = postRpc(server, {
			jsonrpc: "2.0",
			id: 90,
			method: "tools/call",
			params: { name: "long_job", arguments: {} },
		});
		await Bun.sleep(15);
		expect(calls.length).toBe(1);
		const firstCallId = calls[0]!.callId;
		expect(server.pendingCount).toBe(1);

		const cancelRes1 = await postRpc(server, {
			jsonrpc: "2.0",
			method: "notifications/cancelled",
			params: { requestId: 90, reason: "Aborted with Bearer secret_token_1234567890" },
		});
		expect(cancelRes1.status).toBe(202);

		const inFlightBody = (await (await inFlightPromise).json()) as JsonRpcResponseBody;
		expect(inFlightBody.result).toEqual({
			content: [{ type: "text", text: "Aborted with Bearer <redacted>" }],
			isError: true,
		});
		expect(server.pendingCount).toBe(0);
		expect(cancelledEvents).toEqual([
			{ callId: firstCallId, reason: "Aborted with Bearer <redacted>" },
		]);
		// Late host resolve after cancellation is a clean no-op
		expect(server.resolveToolResult(firstCallId, { text: "late" })).toBe(false);

		// 2. Cancel a queued deferEarlyAck() call via string requestId
		const queuedPromise = postRpc(server, {
			jsonrpc: "2.0",
			id: "req-queued-1",
			method: "tools/call",
			params: { name: "queued_job", arguments: {} },
		});
		await Bun.sleep(15);
		const secondCallId = calls[1]!.callId;
		expect(server.pendingCount).toBe(1);

		const cancelRes2 = await postRpc(server, {
			jsonrpc: "2.0",
			method: "notifications/cancelled",
			params: { requestId: "req-queued-1", reason: "Queue cancelled" },
		});
		expect(cancelRes2.status).toBe(202);

		const queuedBody = (await (await queuedPromise).json()) as JsonRpcResponseBody;
		expect(queuedBody.result).toEqual({
			content: [{ type: "text", text: "Queue cancelled" }],
			isError: true,
		});
		expect(server.pendingCount).toBe(0);
		expect(cancelledEvents[1]).toEqual({ callId: secondCallId, reason: "Queue cancelled" });

		// 3. Unknown requestId notification is a safe no-op returning 202
		const unknownCancel = await postRpc(server, {
			jsonrpc: "2.0",
			method: "notifications/cancelled",
			params: { requestId: "does-not-exist" },
		});
		expect(unknownCancel.status).toBe(202);
		expect(cancelledEvents.length).toBe(2);
	});

	test("handles notifications/cancelled targeting an active bridge_poll_result long-poll", async () => {
		const cancelledIds: string[] = [];
		const { server } = await startServer({
			earlyAckMs: 30,
			pollLongWaitMs: 2_000,
			onToolCallCancelled: callId => {
				cancelledIds.push(callId);
			},
		});
		server.setTools([{ name: "pollable_job", description: "Long-running job" }]);

		const ackRes = await postRpc(server, {
			jsonrpc: "2.0",
			id: 100,
			method: "tools/call",
			params: { name: "pollable_job", arguments: {} },
		});
		const { call_id } = JSON.parse(
			firstContentText((await ackRes.json()) as JsonRpcResponseBody),
		) as { call_id: string };
		expect(server.pendingCount).toBe(1);

		const pollPromise = postRpc(server, {
			jsonrpc: "2.0",
			id: 101,
			method: "tools/call",
			params: { name: POLL_TOOL_NAME, arguments: { call_id } },
		});
		await Bun.sleep(20);

		const cancelPoll = await postRpc(server, {
			jsonrpc: "2.0",
			method: "notifications/cancelled",
			params: { requestId: 101, reason: "User stopped waiting" },
		});
		expect(cancelPoll.status).toBe(202);

		const pollBody = (await (await pollPromise).json()) as JsonRpcResponseBody;
		expect(pollBody.result).toEqual({
			content: [{ type: "text", text: "User stopped waiting" }],
			isError: true,
		});
		expect(server.pendingCount).toBe(0);
		expect(cancelledIds).toEqual([call_id]);
	});
});
