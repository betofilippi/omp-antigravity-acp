import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AcpClient, AcpRpcError, parseAcpSessionUpdate } from "../src/core/acp-client.ts";
import {
	AGY_DISABLE_AUTO_UPDATE_ENV_KEY,
	BRIDGE_CLIENT_INFO,
	MAX_OUTBOUND_FRAME_BYTES,
	MAX_STDOUT_FRAME_BYTES,
} from "../src/core/compliance.ts";
import { ProcessRegistry } from "../src/core/process-cleanup.ts";
import type {
	AcpElicitationRequest,
	AcpPermissionRequest,
	AcpSessionUpdate,
} from "../src/core/types.ts";

/**
 * Lightweight real Bun JSON-RPC 2.0 stdio fake ACP server for contract testing
 * (zero mock.module(), exercises real pipes, detached PGIDs, signals, and framing).
 */
const FAKE_ACP_SERVER_SOURCE = `
const decoder = new TextDecoder("utf-8");
const encoder = new TextEncoder();

function writeRaw(str) {
	process.stdout.write(str);
}

function sendJson(obj) {
	writeRaw(JSON.stringify(obj) + "\\n");
}

let sessionSeq = 0;
let serverReqSeq = 100;
let lastInitClientInfo = null;
const activePrompts = new Map();
const pendingServerReqs = new Map();
const sessionConfigLog = new Map();

if (process.argv.includes("--ignore-sigterm")) {
	process.on("SIGTERM", () => {
		// Intentionally ignore SIGTERM to test SIGKILL PGID fallback.
	});
}

if (process.argv.includes("--emit-noise-on-boot")) {
	writeRaw("[1234:5678:WARNING:sandbox_linux.cc(42)] Initializing sandbox\\n");
	writeRaw("\\u001b[33mDevTools listening on ws://127.0.0.1:9999\\u001b[0m\\n");
	writeRaw("{broken json noise line\\n");
}

function sendServerRequest(method, params) {
	const id = "srv-" + (++serverReqSeq);
	const deferred = Promise.withResolvers();
	pendingServerReqs.set(id, deferred);
	sendJson({ jsonrpc: "2.0", id, method, params });
	return { id, promise: deferred.promise };
}

async function handleRequest(msg) {
	const { id, method, params } = msg;

	if (method === "initialize") {
		lastInitClientInfo = params?.clientInfo ?? null;
		if (process.argv.includes("--emit-noise-on-boot")) {
			writeRaw("INFO: Chromium noise right before initialize result\\n");
		}
		const initResult = {
			protocolVersion: 1,
			agentInfo: { name: "fake-agy", version: "1.5.22-test" },
			agentCapabilities: {
				loadSession: true,
				resumeSession: true,
				echoedClientInfo: lastInitClientInfo,
				disableAutoUpdateEnv: process.env.${AGY_DISABLE_AUTO_UPDATE_ENV_KEY} ?? null,
				argv: process.argv.slice(2),
				...(process.argv.includes("--tier-on-session")
					? { _meta: { antigravity: { tier: true, systemPrompt: { append: true } } } }
					: {}),
			},
			authMethods: [
				{ id: "oauth-personal", name: "Personal OAuth" },
				{ id: "gemini-api-key", name: "Gemini API Key" },
			],
		};
		if (process.argv.includes("--tier-object")) {
			initResult._meta = {
				antigravity: {
					tier: {
						id: "g1-ultra-tier",
						name: "Google AI Ultra",
						upgradeUri: "https://one.google.com/ai",
					},
				},
			};
		} else if (process.argv.includes("--tier-string")) {
			initResult._meta = {
				antigravity: {
					tier: "google-ai-pro",
				},
			};
		}
		sendJson({
			jsonrpc: "2.0",
			id,
			result: initResult,
		});
		return;
	}

	if (method === "authenticate") {
		sendJson({ jsonrpc: "2.0", id, result: { ok: true, methodId: params?.methodId } });
		return;
	}

	if (method === "auth/logout") {
		sendJson({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/new") {
		const sessionId = "sess-" + (++sessionSeq);
		sessionConfigLog.set(sessionId, []);
		sendJson({
			jsonrpc: "2.0",
			id,
			result: {
				sessionId,
				configOptions: [
					{
						id: "model",
						category: "model",
						currentValue: "gemini-4-neon-high",
						options: [
							{ value: "gemini-4-neon-low", name: "Low" },
							{ value: "gemini-4-neon-high", name: "High" },
						],
					},
					{
						id: "thought_level",
						category: "thought_level",
						currentValue: "High",
						options: [
							{ value: "Low" },
							{ value: "Medium" },
							{ value: "High" },
							{ value: "Extra" },
						],
					},
				],
				modes: {
					currentModeId: "default",
					availableModes: [
						{ id: "default", name: "Default" },
						{ id: "auto_edit", name: "Auto Edit" },
						{ id: "yolo", name: "YOLO" },
					],
				},
				...(process.argv.includes("--tier-on-session")
					? {
							_meta: {
								antigravity: {
									tier: { id: "g1-ultra-tier", name: "Google AI Ultra", upgradeUri: "" },
								},
							},
						}
					: {}),
			},
		});
		return;
	}

	if (method === "session/load" || method === "session/resume") {
		if (params?.sessionId === "missing-session") {
			sendJson({
				jsonrpc: "2.0",
				id,
				error: { code: -32002, message: "Session not found" },
			});
			return;
		}
		sendJson({
			jsonrpc: "2.0",
			id,
			result: {
				configOptions: [
					{
						id: "model",
						currentValue: "gemini-4-neon-high",
						options: [{ value: "gemini-4-neon-high" }],
					},
				],
				modes: {
					currentModeId: "auto_edit",
					availableModes: [{ id: "default" }, { id: "auto_edit" }, { id: "yolo" }],
				},
			},
		});
		return;
	}

	if (method === "session/set_config_option") {
		const sid = params?.sessionId;
		const log = sessionConfigLog.get(sid) ?? [];
		log.push({ kind: "config", configId: params?.configId, value: params?.value });
		sessionConfigLog.set(sid, log);
		sendJson({
			jsonrpc: "2.0",
			id,
			result: {
				configOptions: [
					{ id: params?.configId ?? "model", currentValue: String(params?.value ?? "") },
				],
			},
		});
		return;
	}

	if (method === "session/set_mode") {
		const sid = params?.sessionId;
		const log = sessionConfigLog.get(sid) ?? [];
		log.push({ kind: "mode", modeId: params?.modeId });
		sessionConfigLog.set(sid, log);
		sendJson({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/list") {
		sendJson({
			jsonrpc: "2.0",
			id,
			result: {
				sessions: [
					{ sessionId: "sess-1", cwd: params?.cwd ?? "/tmp", title: "Demo session" },
				],
				nextCursor: "cursor-2",
			},
		});
		return;
	}

	if (method === "session/close") {
		sendJson({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/prompt") {
		const sid = params?.sessionId;
		const firstText = Array.isArray(params?.prompt)
			? params.prompt.map(b => (b?.type === "text" ? b.text : "")).join("")
			: "";

		if (firstText === "__ALL_UPDATES__") {
			writeRaw("WARN: Mid-stream non-JSON stdout noise\\n");
			// 1. agent_message_chunk (camelCase)
			sendJson({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "Hello world" },
					},
				},
			});
			// 2. agent_thought_chunk (snake_case)
			sendJson({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					session_id: sid,
					update: {
						session_update: "agent_thought_chunk",
						content: { type: "text", text: "Reasoning carefully" },
					},
				},
			});
			// 3. tool_call
			sendJson({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "tool_call",
						toolCallId: "tc-1",
						title: "edit_file",
						kind: "edit",
						status: "in_progress",
						rawInput: { path: "src/app.ts" },
						locations: [{ path: "src/app.ts", line: 10 }],
					},
				},
			});
			// 4. tool_call_update with content text, multi-hunk diff, and rawOutput
			sendJson({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "tool_call_update",
						toolCallId: "tc-1",
						status: "completed",
						rawOutput: { exitCode: 0, hunksApplied: 2 },
						content: [
							{ type: "content", content: { type: "text", text: "Applied 2 hunks" } },
							{ type: "diff", path: "src/other.ts", oldText: "const a = 1;", newText: "const a = 2;" },
							{ type: "diff", path: "src/second.ts", oldText: "const b = 3;", newText: "const b = 4;" },
						],
					},
				},
			});
			// 5. usage_update
			sendJson({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: { sessionUpdate: "usage_update", used: 4200, size: 1048576 },
				},
			});
			// 6. config_option_update (snake_case)
			sendJson({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					session_id: sid,
					update: {
						session_update: "config_option_update",
						config_options: [{ id: "thought_level", current_value: "Extra" }],
					},
				},
			});
			// 7. current_mode_update (snake_case)
			sendJson({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					session_id: sid,
					update: {
						session_update: "current_mode_update",
						current_mode_id: "auto_edit",
					},
				},
			});
			// 8. session_info_update
			sendJson({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "session_info_update",
						title: "Audit ACP wire protocol",
						updatedAt: "2026-12-03T01:00:00Z",
					},
				},
			});
			// 9. available_commands_update
			sendJson({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "available_commands_update",
						availableCommands: [
							{ name: "compact", description: "Compact conversation", input: { hint: "focus topic" } },
							{ name: "plan", description: "Switch to plan mode" },
						],
					},
				},
			});
			// 10. plan
			sendJson({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "plan",
						entries: [{ content: "Run tests", status: "in_progress" }],
					},
				},
			});
			// 11. unknown future event
			sendJson({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: { sessionUpdate: "future_custom_event" },
				},
			});

			sendJson({
				jsonrpc: "2.0",
				id,
				result: {
					stopReason: "end_turn",
					usage: {
						inputTokens: 120,
						outputTokens: 45,
						cachedReadTokens: 80,
						thoughtTokens: 30,
						totalTokens: 165,
					},
				},
			});
			return;
		}

		if (firstText === "__OVERSIZED_STDOUT__") {
			// Emit > 32 MiB on a single stdout line without newline until the end.
			const chunk = "x".repeat(1024 * 1024);
			for (let i = 0; i < 33; i++) {
				writeRaw(chunk);
			}
			writeRaw("\\n");
			return;
		}

		if (firstText === "__PERMISSION_AND_ELICITATION__") {
			const perm = sendServerRequest("session/request_permission", {
				sessionId: sid,
				toolCall: {
					toolCallId: "tc-perm-1",
					title: "Run shell command",
					kind: "execute",
					rawInput: { command: "git status" },
				},
				options: [
					{ optionId: "allow-once", name: "Allow once", kind: "allow_once" },
					{ optionId: "reject-once", name: "Reject", kind: "reject_once" },
				],
			});
			const permRes = await perm.promise;

			const elic = sendServerRequest("elicitation/create", {
				sessionId: sid,
				message: "Select deployment target",
				mode: "form",
				requestedSchema: {
					type: "object",
					properties: { env: { type: "string" } },
				},
			});
			const elicRes = await elic.promise;

			sendJson({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: {
							type: "text",
							text: JSON.stringify({ permRes, elicRes }),
						},
					},
				},
			});
			sendJson({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			return;
		}

		if (firstText === "__CANCEL_INBOUND_PERMISSION__") {
			const perm = sendServerRequest("session/request_permission", {
				sessionId: sid,
				toolCall: { toolCallId: "tc-cancel", title: "Slow approval" },
				options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }],
			});
			setTimeout(() => {
				sendJson({
					jsonrpc: "2.0",
					method: "$/cancel_request",
					params: { requestId: perm.id },
				});
			}, 30);
			const permRes = await perm.promise;
			sendJson({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: JSON.stringify(permRes) },
					},
				},
			});
			sendJson({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			return;
		}

		if (firstText === "__CANCEL_INBOUND_ELICITATION__") {
			const elic = sendServerRequest("elicitation/create", {
				sessionId: sid,
				message: "Slow interactive form",
				mode: "form",
			});
			setTimeout(() => {
				sendJson({
					jsonrpc: "2.0",
					method: "$/cancel_request",
					params: { requestId: elic.id },
				});
			}, 30);
			const elicRes = await elic.promise;
			sendJson({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: JSON.stringify(elicRes) },
					},
				},
			});
			sendJson({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			return;
		}

		if (firstText === "__SLOW_CANCELABLE__") {
			const cancelDeferred = Promise.withResolvers();
			activePrompts.set(sid, cancelDeferred);
			const outcome = await cancelDeferred.promise;
			activePrompts.delete(sid);
			sendJson({ jsonrpc: "2.0", id, result: { stopReason: outcome } });
			return;
		}

		if (firstText === "__REPLY_AND_EXIT__") {
			// Flush a final update + large JSON-RPC result and exit immediately to
			// exercise #watchProcessExit stdout-drain ordering.
			const payload = "final-chunk-" + "Z".repeat(16 * 1024);
			sendJson({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: payload },
					},
				},
			});
			sendJson({
				jsonrpc: "2.0",
				id,
				result: { stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: 3 } },
			});
			process.exit(0);
		}

		if (firstText === "__ERROR_AND_EXIT__") {
			sendJson({
				jsonrpc: "2.0",
				id,
				error: { code: -32042, message: "Final quota notice before exit" },
			});
			process.exit(1);
		}

		// Default echo prompt.
		sendJson({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: sid,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "echo:" + firstText },
				},
			},
		});
		sendJson({
			jsonrpc: "2.0",
			id,
			result: {
				stopReason: "end_turn",
				usage: { input_tokens: 10, output_tokens: 5 },
			},
		});
		return;
	}

	sendJson({
		jsonrpc: "2.0",
		id,
		error: { code: -32601, message: "Unknown method: " + method },
	});
}

function handleLine(line) {
	const trimmed = line.trim();
	if (!trimmed) return;
	let msg;
	try {
		msg = JSON.parse(trimmed);
	} catch {
		return;
	}

	if (msg.method === "session/cancel") {
		const sid = msg.params?.sessionId;
		const deferred = activePrompts.get(sid);
		if (deferred) {
			deferred.resolve("cancelled");
		}
		return;
	}

	// Response to server -> client request
	if (msg.id !== undefined && msg.method === undefined) {
		const deferred = pendingServerReqs.get(String(msg.id));
		if (deferred) {
			pendingServerReqs.delete(String(msg.id));
			deferred.resolve(msg.error ? { error: msg.error } : msg.result);
		}
		return;
	}

	if (msg.method && msg.id !== undefined) {
		void handleRequest(msg);
	}
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
	buffer += chunk;
	let idx = buffer.indexOf("\\n");
	while (idx !== -1) {
		const line = buffer.slice(0, idx);
		buffer = buffer.slice(idx + 1);
		handleLine(line);
		idx = buffer.indexOf("\\n");
	}
});
process.stdin.on("end", () => {
	if (process.argv.includes("--ignore-eof")) {
		// Stay alive until killed to test SIGTERM/SIGKILL close fallback.
		setInterval(() => {}, 10_000);
		return;
	}
	process.exit(0);
});
`;

let tmpDir = "";
let fakeServerPath = "";

beforeAll(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-acp-client-test-"));
	fakeServerPath = path.join(tmpDir, "fake-acp-server.mjs");
	fs.writeFileSync(fakeServerPath, FAKE_ACP_SERVER_SOURCE, "utf8");
});

afterAll(() => {
	if (tmpDir) {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

describe("AcpClient compliance & initialization", () => {
	it("sends honest clientInfo and forces AGY_CLI_DISABLE_AUTO_UPDATE=true", async () => {
		const registry = new ProcessRegistry();
		const client = new AcpClient({
			binaryPath: process.execPath,
			args: [fakeServerPath],
			cwd: tmpDir,
			env: {
				...process.env,
				// Caller passes broken "1"; AcpClient MUST override to strictly "true".
				[AGY_DISABLE_AUTO_UPDATE_ENV_KEY]: "1",
			},
			processRegistry: registry,
		});

		try {
			const init = await client.start();
			expect(client.alive).toBe(true);
			expect(client.pid).toBeGreaterThan(0);
			expect(registry.activeCount).toBe(1);
			expect(init.protocolVersion).toBe(1);
			expect(init.agentInfo?.name).toBe("fake-agy");
			expect(init.agentCapabilities?.echoedClientInfo).toEqual(BRIDGE_CLIENT_INFO);
			expect(init.agentCapabilities?.disableAutoUpdateEnv).toBe("true");
		} finally {
			await client.close();
			registry.uninstallHostSafeHandlers();
		}

		expect(client.alive).toBe(false);
		expect(registry.activeCount).toBe(0);
	});

	it("rejects forbidden ToS flags before spawning any subprocess", async () => {
		const forbiddenLists: string[][] = [
			[fakeServerPath, "--agent", "bridge"],
			[fakeServerPath, "--agent=custom"],
			[fakeServerPath, "--override_user_agent_name=zed"],
			[fakeServerPath, "--cloud_code_endpoint", "https://example.invalid"],
			[fakeServerPath, "--use_stubby_auth"],
			[fakeServerPath, "--is_google3_workspace"],
			[fakeServerPath, "--is_google_internal"],
		];

		for (const args of forbiddenLists) {
			const registry = new ProcessRegistry();
			const client = new AcpClient({
				binaryPath: process.execPath,
				args,
				cwd: tmpDir,
				env: process.env,
				processRegistry: registry,
			});

			await expect(client.start()).rejects.toThrow(/Compliance violation blocked/i);
			expect(client.pid).toBeUndefined();
			expect(registry.activeCount).toBe(0);
		}
	});

	it("rejects spoofed or empty clientInfo before spawning", async () => {
		const badInfos = [
			{ name: "zed", version: "1.0.0" },
			{ name: "JetBrains", version: "1.0.0" },
			{ name: "vscode", version: "1.0.0" },
			{ name: "   ", version: "1.0.0" },
			{ name: "oh-my-pi-antigravity", version: "" },
		];

		for (const clientInfo of badInfos) {
			const client = new AcpClient({
				binaryPath: process.execPath,
				args: [fakeServerPath],
				cwd: tmpDir,
				env: process.env,
				clientInfo,
			});
			await expect(client.start()).rejects.toThrow(/Compliance violation blocked/i);
			expect(client.pid).toBeUndefined();
		}
	});
});

describe("AcpClient framing, noise resilience, and session updates", () => {
	it("ignores non-JSON stdout noise and parses all ACP session/update variants (camelCase + snake_case)", async () => {
		const registry = new ProcessRegistry();
		const updates: AcpSessionUpdate[] = [];
		const client = new AcpClient({
			binaryPath: process.execPath,
			args: [fakeServerPath, "--emit-noise-on-boot"],
			cwd: tmpDir,
			env: process.env,
			processRegistry: registry,
			onSessionUpdate: update => {
				updates.push(update);
			},
		});

		try {
			await client.start();
			await client.authenticate("oauth-personal");
			const session = await client.sessionNew({ cwd: tmpDir, mcpServers: [] });
			expect(session.sessionId).toBe("sess-1");
			expect(session.configOptions?.length).toBe(2);
			expect(session.modes?.currentModeId).toBe("default");

			const promptRes = await client.sessionPrompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "__ALL_UPDATES__" }],
			});
			expect(promptRes.stopReason).toBe("end_turn");
			expect(promptRes.usage?.inputTokens).toBe(120);
			expect(promptRes.usage?.outputTokens).toBe(45);
			expect(promptRes.usage?.cachedReadTokens).toBe(80);
			expect(promptRes.usage?.thoughtTokens).toBe(30);

			expect(updates.map(u => u.kind)).toEqual([
				"agent_message_chunk",
				"agent_thought_chunk",
				"tool_call",
				"tool_call_update",
				"usage_update",
				"config_option_update",
				"current_mode_update",
				"session_info_update",
				"available_commands_update",
				"plan",
				"unknown",
			]);

			const msgChunk = updates[0];
			expect(msgChunk?.kind === "agent_message_chunk" && msgChunk.text).toBe("Hello world");

			const thoughtChunk = updates[1];
			expect(thoughtChunk?.kind === "agent_thought_chunk" && thoughtChunk.text).toBe(
				"Reasoning carefully",
			);

			const toolCall = updates[2];
			expect(toolCall?.kind === "tool_call" && toolCall.toolCallId).toBe("tc-1");
			expect(toolCall?.kind === "tool_call" && toolCall.toolKind).toBe("edit");
			expect(toolCall?.kind === "tool_call" && toolCall.rawInput).toEqual({ path: "src/app.ts" });

			const toolUpdate = updates[3];
			if (toolUpdate?.kind === "tool_call_update") {
				expect(toolUpdate.output).toBe("Applied 2 hunks");
				expect(toolUpdate.rawOutput).toEqual({ exitCode: 0, hunksApplied: 2 });
				expect(toolUpdate.diff).toContain("--- a/src/other.ts");
				expect(toolUpdate.diff).toContain("-const a = 1;");
				expect(toolUpdate.diff).toContain("+const a = 2;");
				expect(toolUpdate.diff).toContain("--- a/src/second.ts");
				expect(toolUpdate.diff).toContain("+const b = 4;");
				expect(toolUpdate.locations?.some(l => l.path === "src/other.ts")).toBe(true);
				expect(toolUpdate.locations?.some(l => l.path === "src/second.ts")).toBe(true);
			} else {
				throw new Error("Expected tool_call_update");
			}

			const usageUpdate = updates[4];
			expect(usageUpdate?.kind === "usage_update" && usageUpdate.used).toBe(4200);
			expect(usageUpdate?.kind === "usage_update" && usageUpdate.size).toBe(1048576);

			const cfgUpdate = updates[5];
			expect(cfgUpdate?.kind === "config_option_update" && cfgUpdate.configOptions[0]?.currentValue).toBe(
				"Extra",
			);

			const modeUpdate = updates[6];
			expect(modeUpdate?.kind === "current_mode_update" && modeUpdate.currentModeId).toBe("auto_edit");

			const infoUpdate = updates[7];
			expect(infoUpdate?.kind === "session_info_update" && infoUpdate.title).toBe("Audit ACP wire protocol");
			expect(infoUpdate?.kind === "session_info_update" && infoUpdate.updatedAt).toBe(
				"2026-12-03T01:00:00Z",
			);

			const cmdsUpdate = updates[8];
			if (cmdsUpdate?.kind === "available_commands_update") {
				expect(cmdsUpdate.commands).toEqual([
					{ name: "compact", description: "Compact conversation", input: { hint: "focus topic" } },
					{ name: "plan", description: "Switch to plan mode" },
				]);
			} else {
				throw new Error("Expected available_commands_update");
			}

			const planUpdate = updates[9];
			expect(planUpdate?.kind === "plan" && planUpdate.entries[0]?.content).toBe("Run tests");

			const unknownUpdate = updates[10];
			expect(unknownUpdate?.kind === "unknown" && unknownUpdate.rawType).toBe("future_custom_event");

			// Exercise remaining session RPCs + structured JSON-RPC error propagation.
			const loaded = await client.sessionLoad({ sessionId: session.sessionId, cwd: tmpDir });
			expect(loaded.sessionId).toBe(session.sessionId);

			const resumed = await client.sessionResume({ sessionId: session.sessionId, cwd: tmpDir });
			expect(resumed.sessionId).toBe(session.sessionId);

			const listed = await client.sessionList({ cwd: tmpDir });
			expect(listed.sessions.length).toBe(1);
			expect(listed.nextCursor).toBe("cursor-2");

			await expect(
				client.sessionResume({ sessionId: "missing-session", cwd: tmpDir }),
			).rejects.toMatchObject({
				name: "AcpRpcError",
				code: -32002,
			});

			await client.sessionClose(session.sessionId);
			await client.logout();
		} finally {
			await client.close();
			registry.uninstallHostSafeHandlers();
		}
	});

	it("enforces MAX_OUTBOUND_FRAME_BYTES (3 MiB) without corrupting live connection", async () => {
		const registry = new ProcessRegistry();
		const client = new AcpClient({
			binaryPath: process.execPath,
			args: [fakeServerPath],
			cwd: tmpDir,
			env: process.env,
			processRegistry: registry,
		});

		try {
			await client.start();
			const session = await client.sessionNew({ cwd: tmpDir });
			const hugeText = "A".repeat(MAX_OUTBOUND_FRAME_BYTES + 1024);

			await expect(
				client.sessionPrompt({
					sessionId: session.sessionId,
					prompt: [{ type: "text", text: hugeText }],
				}),
			).rejects.toThrow(/MAX_OUTBOUND_FRAME_BYTES/);

			// Client must remain healthy for subsequent valid prompts.
			const ok = await client.sessionPrompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "still-alive" }],
			});
			expect(ok.stopReason).toBe("end_turn");
		} finally {
			await client.close();
			registry.uninstallHostSafeHandlers();
		}
	});

	it("enforces MAX_STDOUT_FRAME_BYTES (32 MiB) ceiling and fails cleanly without OOM", async () => {
		const registry = new ProcessRegistry();
		const client = new AcpClient({
			binaryPath: process.execPath,
			args: [fakeServerPath],
			cwd: tmpDir,
			env: process.env,
			processRegistry: registry,
		});

		try {
			await client.start();
			const session = await client.sessionNew({ cwd: tmpDir });

			let caught: unknown;
			try {
				await client.sessionPrompt({
					sessionId: session.sessionId,
					prompt: [{ type: "text", text: "__OVERSIZED_STDOUT__" }],
				});
			} catch (err) {
				caught = err;
			}

			expect(caught).toBeInstanceOf(AcpRpcError);
			expect((caught as Error).message).toContain(String(MAX_STDOUT_FRAME_BYTES));
		} finally {
			await client.close();
			registry.uninstallHostSafeHandlers();
		}
	});
	it("parses read-only _meta.antigravity.tier (object, string, session fallback) and blocks outbound systemPrompt.append", async () => {
		// 1. Object _meta.antigravity.tier on initialize
		const regObj = new ProcessRegistry();
		const clientObj = new AcpClient({
			binaryPath: process.execPath,
			args: [fakeServerPath, "--tier-object", "--sandbox", "--disable-telemetry"],
			cwd: tmpDir,
			env: process.env,
			processRegistry: regObj,
		});
		try {
			const init = await clientObj.start();
			expect(init.tier?.id).toBe("g1-ultra-tier");
			expect(init.tier?.name).toBe("Google AI Ultra");
			expect(init.tier?.upgradeUri).toBe("https://one.google.com/ai");
			expect(init._meta?.antigravity?.tier?.id).toBe("g1-ultra-tier");
			expect(clientObj.tierInfo?.id).toBe("g1-ultra-tier");
			expect(init.agentCapabilities?.argv).toContain("--sandbox");
			expect(init.agentCapabilities?.argv).toContain("--disable-telemetry");

			// Structural ToS §6 guard: outbound _meta.antigravity.systemPrompt MUST be blocked!
			await expect(
				clientObj.sessionNew({
					cwd: tmpDir,
					_meta: { antigravity: { systemPrompt: { append: "injected" } } },
				}),
			).rejects.toThrow(/Compliance violation blocked/i);

			const sess = await clientObj.sessionNew({ cwd: tmpDir });
			await expect(
				clientObj.sessionPrompt({
					sessionId: sess.sessionId,
					prompt: [{ type: "text", text: "hi" }],
					_meta: { antigravity: { systemPrompt: { append: "injected" } } },
				}),
			).rejects.toThrow(/Compliance violation blocked/i);
		} finally {
			await clientObj.close();
			regObj.uninstallHostSafeHandlers();
		}

		// 2. String _meta.antigravity.tier on initialize
		const regStr = new ProcessRegistry();
		const clientStr = new AcpClient({
			binaryPath: process.execPath,
			args: [fakeServerPath, "--tier-string"],
			cwd: tmpDir,
			env: process.env,
			processRegistry: regStr,
		});
		try {
			const init = await clientStr.start();
			expect(init.tier).toEqual({
				id: "google-ai-pro",
				name: "google-ai-pro",
				raw: "google-ai-pro",
			});
		} finally {
			await clientStr.close();
			regStr.uninstallHostSafeHandlers();
		}

		// 3. Boolean capability flag on initialize ignored; real tier parsed from session/new
		const regSess = new ProcessRegistry();
		const clientSess = new AcpClient({
			binaryPath: process.execPath,
			args: [fakeServerPath, "--tier-on-session"],
			cwd: tmpDir,
			env: process.env,
			processRegistry: regSess,
		});
		try {
			const init = await clientSess.start();
			expect(init.tier).toBeUndefined();
			const sess = await clientSess.sessionNew({ cwd: tmpDir });
			expect(sess.tier?.id).toBe("g1-ultra-tier");
			expect(sess.tier?.name).toBe("Google AI Ultra");
			expect(clientSess.tierInfo?.id).toBe("g1-ultra-tier");
		} finally {
			await clientSess.close();
			regSess.uninstallHostSafeHandlers();
		}
	});

	it("parses snake_case available_commands_update, session_info_update, and multi-hunk diff payloads", () => {
		const cmdUpdate = parseAcpSessionUpdate({
			session_id: "s-1",
			update: {
				session_update: "available_commands_update",
				available_commands: [
					{ name: "grill-me", description: "Interactive alignment", input: { hint: "topic" } },
					{ name: "   " },
				],
			},
		});
		expect(cmdUpdate).toEqual({
			kind: "available_commands_update",
			sessionId: "s-1",
			commands: [{ name: "grill-me", description: "Interactive alignment", input: { hint: "topic" } }],
		});

		const infoUpdate = parseAcpSessionUpdate({
			session_id: "s-1",
			update: {
				session_update: "session_info_update",
				title: "Fix protocol parser",
				updated_at: "2026-12-03T01:20:00Z",
			},
		});
		expect(infoUpdate).toEqual({
			kind: "session_info_update",
			sessionId: "s-1",
			title: "Fix protocol parser",
			updatedAt: "2026-12-03T01:20:00Z",
		});

		const hunkUpdate = parseAcpSessionUpdate({
			sessionId: "s-1",
			update: {
				sessionUpdate: "tool_call_update",
				toolCallId: "tc-multi",
				raw_output: { status: "ok" },
				content: [
					{
						type: "diff",
						path: "src/foo.ts",
						hunks: [
							{ oldText: "line1", newText: "line1b" },
							{ oldText: "line9", newText: "line9b" },
						],
					},
				],
			},
		});
		expect(hunkUpdate?.kind).toBe("tool_call_update");
		if (hunkUpdate?.kind === "tool_call_update") {
			expect(hunkUpdate.rawOutput).toEqual({ status: "ok" });
			expect(hunkUpdate.diff).toContain("-line1\n+line1b");
			expect(hunkUpdate.diff).toContain("-line9\n+line9b");
			expect(hunkUpdate.locations).toEqual([{ path: "src/foo.ts" }]);
		}
	});
});

describe("AcpClient server->client requests, cancellation, and kill fallback", () => {
	it("round-trips session/request_permission and elicitation/create via callbacks", async () => {
		const registry = new ProcessRegistry();
		const seenPerms: AcpPermissionRequest[] = [];
		const seenElics: AcpElicitationRequest[] = [];
		const texts: string[] = [];

		const client = new AcpClient({
			binaryPath: process.execPath,
			args: [fakeServerPath],
			cwd: tmpDir,
			env: process.env,
			processRegistry: registry,
			onSessionUpdate: update => {
				if (update.kind === "agent_message_chunk") texts.push(update.text);
			},
			onPermissionRequest: async req => {
				seenPerms.push(req);
				return { outcome: { outcome: "selected", optionId: "allow-once" } };
			},
			onElicitationRequest: async req => {
				seenElics.push(req);
				return { action: "accept", content: { env: "staging" } };
			},
		});

		try {
			await client.start();
			const session = await client.sessionNew({ cwd: tmpDir });
			const res = await client.sessionPrompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "__PERMISSION_AND_ELICITATION__" }],
			});
			expect(res.stopReason).toBe("end_turn");
			expect(seenPerms.length).toBe(1);
			expect(seenPerms[0]?.toolCall?.title).toBe("Run shell command");
			expect(seenElics.length).toBe(1);
			expect(seenElics[0]?.message).toBe("Select deployment target");

			const parsed = JSON.parse(texts.join("")) as {
				permRes: { outcome: { outcome: string; optionId?: string } };
				elicRes: { action: string; content?: { env?: string } };
			};
			expect(parsed.permRes).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
			expect(parsed.elicRes).toEqual({ action: "accept", content: { env: "staging" } });
		} finally {
			await client.close();
			registry.uninstallHostSafeHandlers();
		}
	});

	it("returns clean cancellation and decline when no permission/elicitation handler is attached", async () => {
		const registry = new ProcessRegistry();
		const texts: string[] = [];

		const client = new AcpClient({
			binaryPath: process.execPath,
			args: [fakeServerPath],
			cwd: tmpDir,
			env: process.env,
			processRegistry: registry,
			onSessionUpdate: update => {
				if (update.kind === "agent_message_chunk") texts.push(update.text);
			},
		});

		try {
			await client.start();
			const session = await client.sessionNew({ cwd: tmpDir });
			const res = await client.sessionPrompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "__PERMISSION_AND_ELICITATION__" }],
			});
			expect(res.stopReason).toBe("end_turn");
			const parsed = JSON.parse(texts.join("")) as {
				permRes: { outcome: { outcome: string } };
				elicRes: { action: string };
			};
			expect(parsed.permRes).toEqual({ outcome: { outcome: "cancelled" } });
			expect(parsed.elicRes).toEqual({ action: "decline" });
		} finally {
			await client.close();
			registry.uninstallHostSafeHandlers();
		}
	});

	it("honors $/cancel_request for an in-flight permission prompt", async () => {
		const registry = new ProcessRegistry();
		const texts: string[] = [];
		let signalAborted = false;

		const client = new AcpClient({
			binaryPath: process.execPath,
			args: [fakeServerPath],
			cwd: tmpDir,
			env: process.env,
			processRegistry: registry,
			onSessionUpdate: update => {
				if (update.kind === "agent_message_chunk") texts.push(update.text);
			},
		});

		try {
			await client.start();
			const session = await client.sessionNew({ cwd: tmpDir });
			client.subscribeSession(session.sessionId, {
				onPermissionRequest: async (_req, opts) => {
					const deferred = Promise.withResolvers<{ outcome: { outcome: "cancelled" } }>();
					opts?.signal?.addEventListener(
						"abort",
						() => {
							signalAborted = true;
							deferred.resolve({ outcome: { outcome: "cancelled" } });
						},
						{ once: true },
					);
					return deferred.promise;
				},
			});

			const res = await client.sessionPrompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "__CANCEL_INBOUND_PERMISSION__" }],
			});
			expect(res.stopReason).toBe("end_turn");
			expect(signalAborted).toBe(true);
			const parsed = JSON.parse(texts.join("")) as { error?: { code: number } };
			expect(parsed.error?.code).toBe(-32800);
		} finally {
			await client.close();
			registry.uninstallHostSafeHandlers();
		}
	});

	it("propagates $/cancel_request AbortSignal to client-level onPermissionRequest and onElicitationRequest", async () => {
		const registry = new ProcessRegistry();
		const texts: string[] = [];
		let permSignalAborted = false;
		let elicSignalAborted = false;

		const client = new AcpClient({
			binaryPath: process.execPath,
			args: [fakeServerPath],
			cwd: tmpDir,
			env: process.env,
			processRegistry: registry,
			onSessionUpdate: update => {
				if (update.kind === "agent_message_chunk") texts.push(update.text);
			},
			onPermissionRequest: async (_req, opts) => {
				const deferred = Promise.withResolvers<{ outcome: { outcome: "cancelled" } }>();
				opts?.signal?.addEventListener(
					"abort",
					() => {
						permSignalAborted = true;
						deferred.resolve({ outcome: { outcome: "cancelled" } });
					},
					{ once: true },
				);
				return deferred.promise;
			},
			onElicitationRequest: async (_req, opts) => {
				const deferred = Promise.withResolvers<{ action: "cancel" }>();
				opts?.signal?.addEventListener(
					"abort",
					() => {
						elicSignalAborted = true;
						deferred.resolve({ action: "cancel" });
					},
					{ once: true },
				);
				return deferred.promise;
			},
		});

		try {
			await client.start();
			const session = await client.sessionNew({ cwd: tmpDir });

			const permTurn = await client.sessionPrompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "__CANCEL_INBOUND_PERMISSION__" }],
			});
			expect(permTurn.stopReason).toBe("end_turn");
			expect(permSignalAborted).toBe(true);
			const permParsed = JSON.parse(texts.splice(0).join("")) as { error?: { code: number } };
			expect(permParsed.error?.code).toBe(-32800);

			const elicTurn = await client.sessionPrompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "__CANCEL_INBOUND_ELICITATION__" }],
			});
			expect(elicTurn.stopReason).toBe("end_turn");
			expect(elicSignalAborted).toBe(true);
			const elicParsed = JSON.parse(texts.splice(0).join("")) as { error?: { code: number } };
			expect(elicParsed.error?.code).toBe(-32800);
		} finally {
			await client.close();
			registry.uninstallHostSafeHandlers();
		}
	});

	it("sends session/cancel on AbortSignal and keeps the session reusable", async () => {
		const registry = new ProcessRegistry();
		const texts: string[] = [];
		const client = new AcpClient({
			binaryPath: process.execPath,
			args: [fakeServerPath],
			cwd: tmpDir,
			env: process.env,
			processRegistry: registry,
			onSessionUpdate: update => {
				if (update.kind === "agent_message_chunk") texts.push(update.text);
			},
		});

		try {
			await client.start();
			const session = await client.sessionNew({ cwd: tmpDir });
			const abortController = new AbortController();

			const slowPromise = client.sessionPrompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "__SLOW_CANCELABLE__" }],
				signal: abortController.signal,
			});

			setTimeout(() => abortController.abort(), 40);
			const cancelledRes = await slowPromise;
			expect(cancelledRes.stopReason).toBe("cancelled");
			expect(client.alive).toBe(true);

			// Session stays reusable after graceful cancellation.
			const followUp = await client.sessionPrompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "after-cancel" }],
			});
			expect(followUp.stopReason).toBe("end_turn");
			expect(texts.join("")).toBe("echo:after-cancel");
		} finally {
			await client.close();
			registry.uninstallHostSafeHandlers();
		}
	});

	it("escalates to PGID SIGKILL when a hung subprocess ignores EOF and SIGTERM on close()", async () => {
		const registry = new ProcessRegistry();
		const client = new AcpClient({
			binaryPath: process.execPath,
			args: [fakeServerPath, "--ignore-eof", "--ignore-sigterm"],
			cwd: tmpDir,
			env: process.env,
			processRegistry: registry,
		});

		await client.start();
		expect(registry.activeCount).toBe(1);
		const startMs = Date.now();
		await client.close(250);
		const elapsedMs = Date.now() - startMs;

		expect(client.alive).toBe(false);
		expect(registry.activeCount).toBe(0);
		expect(elapsedMs).toBeLessThan(2_000);
		registry.uninstallHostSafeHandlers();
	});

	it("drains buffered final stdout frames before failing pending RPCs on fast-exiting servers", async () => {
		for (let i = 0; i < 5; i += 1) {
			const registry = new ProcessRegistry();
			const chunks: string[] = [];
			const exitDeferred = Promise.withResolvers<number | null>();
			const client = new AcpClient({
				binaryPath: process.execPath,
				args: [fakeServerPath],
				cwd: tmpDir,
				env: process.env,
				processRegistry: registry,
				onSessionUpdate: update => {
					if (update.kind === "agent_message_chunk") chunks.push(update.text);
				},
				onExit: code => {
					exitDeferred.resolve(code);
				},
			});

			try {
				await client.start();
				const session = await client.sessionNew({ cwd: tmpDir });
				const res = await client.sessionPrompt({
					sessionId: session.sessionId,
					prompt: [{ type: "text", text: "__REPLY_AND_EXIT__" }],
				});
				expect(res.stopReason).toBe("end_turn");
				expect(res.usage?.inputTokens).toBe(7);
				expect(chunks.join("")).toBe(`final-chunk-${"Z".repeat(16 * 1024)}`);
				expect(await exitDeferred.promise).toBe(0);
			} finally {
				await client.close();
				registry.uninstallHostSafeHandlers();
			}
		}

		// Also preserve final JSON-RPC error responses emitted right before a non-zero exit.
		const registry = new ProcessRegistry();
		const exitDeferred = Promise.withResolvers<number | null>();
		const client = new AcpClient({
			binaryPath: process.execPath,
			args: [fakeServerPath],
			cwd: tmpDir,
			env: process.env,
			processRegistry: registry,
			onExit: code => {
				exitDeferred.resolve(code);
			},
		});

		try {
			await client.start();
			const session = await client.sessionNew({ cwd: tmpDir });
			await expect(
				client.sessionPrompt({
					sessionId: session.sessionId,
					prompt: [{ type: "text", text: "__ERROR_AND_EXIT__" }],
				}),
			).rejects.toMatchObject({
				name: "AcpRpcError",
				code: -32042,
				message: "Final quota notice before exit",
			});
			expect(await exitDeferred.promise).toBe(1);
		} finally {
			await client.close();
			registry.uninstallHostSafeHandlers();
		}
	});
});

describe("ProcessRegistry host-safe cleanup handlers", () => {
	it("targets detached -pgid on POSIX and respects foreign host signal ownership at install and delivery time", () => {
		const killed: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];
		const registry = new ProcessRegistry({
			platform: "linux",
			kill: (pid, signal) => {
				killed.push({ pid, signal });
			},
		});

		registry.register(4242, 4242);
		expect(registry.activeCount).toBe(1);
		expect(registry.killProcessGroup(4242, "SIGTERM")).toBe(true);
		expect(killed).toEqual([{ pid: -4242, signal: "SIGTERM" }]);
		expect(registry.activeCount).toBe(1);

		registry.killAll("SIGKILL");
		expect(killed).toEqual([
			{ pid: -4242, signal: "SIGTERM" },
			{ pid: -4242, signal: "SIGKILL" },
		]);
		expect(registry.activeCount).toBe(0);

		// Test host-safe installation: SIGUSR2 is not owned by bun test.
		let hostOwns = true;
		let exitedCode: number | undefined;
		const beforeCount = process.listenerCount("SIGUSR2");
		registry.installHostSafeHandlers({
			signals: ["SIGUSR2"],
			hasHostListener: () => hostOwns,
			exit: code => {
				exitedCode = code;
			},
		});
		// Foreign host already owns signal -> must NOT install our signal hook.
		expect(process.listenerCount("SIGUSR2")).toBe(beforeCount);

		// Now no foreign host owns signal -> installs hook.
		hostOwns = false;
		registry.installHostSafeHandlers({
			signals: ["SIGUSR2"],
			hasHostListener: () => hostOwns,
			exit: code => {
				exitedCode = code;
			},
		});
		expect(process.listenerCount("SIGUSR2")).toBe(beforeCount + 1);

		// Simulate host attaching a listener AFTER installation -> re-check at delivery
		// must still run killAll() but NOT invoke process.exit().
		registry.register(9001, 9001);
		hostOwns = true;
		const listeners = process.listeners("SIGUSR2");
		const installedHandler = listeners[listeners.length - 1] as (() => void) | undefined;
		installedHandler?.();
		expect(registry.activeCount).toBe(0);
		expect(exitedCode).toBeUndefined();

		// When host still does NOT own signal at delivery time -> exits cleanly.
		hostOwns = false;
		installedHandler?.();
		expect(exitedCode).toBe(129);

		registry.uninstallHostSafeHandlers();
		expect(process.listenerCount("SIGUSR2")).toBe(beforeCount);
	});
});
