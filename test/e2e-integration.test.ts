import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AccountRouter } from "../src/core/account-router.ts";
import { AcpHostPool } from "../src/core/acp-host-pool.ts";
import { BRIDGE_CLIENT_INFO } from "../src/core/compliance.ts";
import { AntigravityEngine } from "../src/core/engine.ts";
import { AgyModelCatalog } from "../src/core/models.ts";
import { ProfileStore } from "../src/core/profiles.ts";
import { SessionStore } from "../src/core/session-store.ts";
import type {
	AccountProfile,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	OmpContext,
	OmpModel,
	ToolCall,
} from "../src/core/types.ts";
import { AgyUsageService } from "../src/core/usage.ts";
import {
	PLAN_WIDGET_KEY,
	createAntigravityExtension,
	type AntigravityExtensionInstance,
	type OmpApprovalAnswer,
	type OmpApprovalPrompt,
	type OmpAskDialogQuestion,
	type OmpAskDialogResult,
	type OmpExtensionApi,
	type OmpExtensionContext,
	type OmpFormDialogResult,
	type OmpFormDismissal,
	type OmpProviderRegistrationConfig,
	type OmpRegisteredCommandOptions,
	type OmpWidgetContent,
} from "../src/omp-extension/omp-antigravity-acp.ts";

// ============================================================================
// Realistic Multi-Session Bun Fake-`agy` ACP Binary
// (Exercised over REAL stdio JSON-RPC 2.0 + REAL loopback HTTP MCP + REAL CLI)
// ============================================================================

function buildFakeAgyScript(bunExecutable: string): string {
	return `#!${bunExecutable}
import * as fs from "node:fs";

const argv = process.argv.slice(2);
const subcommand = argv[0] ?? "";
const traceFile = process.env.FAKE_AGY_TRACE_FILE ?? "";
const sessionsFile = process.env.FAKE_AGY_SESSIONS_FILE ?? "";

function logTrace(entry) {
	if (!traceFile) return;
	fs.appendFileSync(traceFile, JSON.stringify({ pid: process.pid, ts: Date.now(), ...entry }) + "\\n", "utf8");
}

function getFlagValue(flag) {
	const idx = argv.indexOf(flag);
	if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
	const pref = flag + "=";
	const found = argv.find(a => a.startsWith(pref));
	return found ? found.slice(pref.length) : undefined;
}

if (subcommand === "models") {
	logTrace({ event: "cli_models", args: argv, autoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE });
	const lines = [
		"gemini-4-neon-low\\tGemini 4 Neon (low)",
		"gemini-4-neon-medium\\tGemini 4 Neon (medium)",
		"gemini-4-neon-high\\tGemini 4 Neon (high)",
		"gemini-4-neon-xhigh\\tGemini 4 Neon (xhigh)",
		"gemini-4-carbon-low\\tGemini 4 Carbon (low)",
		"gemini-4-carbon-medium\\tGemini 4 Carbon (medium)",
		"gemini-4-carbon-high\\tGemini 4 Carbon (high)",
		"gemini-4-hydrogen-low\\tGemini 4 Hydrogen (low)",
		"gemini-4-hydrogen-medium\\tGemini 4 Hydrogen (medium)",
		"gemini-4-hydrogen-high\\tGemini 4 Hydrogen (high)",
		"gemini-4-hydrogen-xhigh\\tGemini 4 Hydrogen (xhigh)",
		"gemini-pro-orchestrator-neon\\tOrchestrator (Neon)",
		"gemini-pro-orchestrator\\tOrchestrator (Carbon)",
		"gemini-pro-orchestrator-argon\\tOrchestrator (Argon)",
		"claude-opus-5-5-low\\tClaude Opus 5.5 (low)",
		"claude-opus-5-5-medium\\tClaude Opus 5.5 (medium)",
		"claude-opus-5-5-high\\tClaude Opus 5.5 (high)",
		"claude-sonnet-5-5-low\\tClaude Sonnet 5.5 (low)",
		"claude-sonnet-5-5-medium\\tClaude Sonnet 5.5 (medium)",
		"claude-sonnet-5-5-high\\tClaude Sonnet 5.5 (high)",
	];
	process.stdout.write(lines.join("\\n") + "\\n");
	process.exit(0);
}

if (subcommand === "usage") {
	logTrace({ event: "cli_usage", args: argv, home: process.env.HOME, autoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE });
	const payload = {
		status: "ok",
		command: {
			data: {
				groups: [
					{
						name: "Gemini",
						buckets: [
							{
								id: "gemini-weekly",
								name: "Weekly Limit Remaining",
								window: "weekly",
								remaining_fraction: 0.72,
								reset_time: "2027-01-10T00:00:00Z",
								description: "Weekly Gemini quota healthy.",
							},
							{
								id: "gemini-5h",
								name: "Five Hour Limit Remaining",
								window: "5h",
								remaining_fraction: 0.85,
								reset_time: "2027-01-05T12:00:00Z",
								description: "5h Gemini quota healthy.",
							},
						],
					},
					{
						name: "Claude/GPT",
						buckets: [
							{
								id: "3p-weekly",
								name: "Weekly Limit Remaining",
								window: "weekly",
								remaining_fraction: 0.95,
								reset_time: "2027-01-10T00:00:00Z",
							},
							{
								id: "3p-5h",
								name: "Five Hour Limit Remaining",
								window: "5h",
								remaining_fraction: 1.0,
								reset_time: "1970-01-01T00:00:00Z",
							},
						],
					},
				],
			},
		},
	};
	process.stdout.write(JSON.stringify(payload) + "\\n");
	process.exit(0);
}

if (subcommand !== "acp") {
	process.stderr.write("Unsupported subcommand: " + subcommand + "\\n");
	process.exit(2);
}

const geminiDir = getFlagValue("--gemini-dir") ?? "";
const appDataDir = getFlagValue("--app-data-dir") ?? "";
const profileMarkerMatch = geminiDir.match(/\\/profiles\\/([^/]+)\\/\\.gemini$/);
const profileMarker = profileMarkerMatch ? profileMarkerMatch[1] : "default";

logTrace({
	event: "acp_boot",
	args: argv,
	geminiDir,
	appDataDir,
	profileMarker,
	autoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
});

function loadPersistedSessions() {
	if (!sessionsFile || !fs.existsSync(sessionsFile)) return {};
	try {
		return JSON.parse(fs.readFileSync(sessionsFile, "utf8"));
	} catch {
		return {};
	}
}

function savePersistedSessions(map) {
	if (!sessionsFile) return;
	fs.writeFileSync(sessionsFile, JSON.stringify(map, null, 2), "utf8");
}

function makeDefaultConfigOptions(modelVal = "gemini-4-neon-high", thoughtVal = "High", modeVal = "default") {
	return [
		{
			id: "model",
			category: "model",
			currentValue: modelVal,
			options: [
				{ value: "gemini-4-neon-low" },
				{ value: "gemini-4-neon-medium" },
				{ value: "gemini-4-neon-high" },
				{ value: "gemini-4-neon-xhigh" },
				{ value: "claude-opus-5-5-low" },
				{ value: "claude-opus-5-5-medium" },
				{ value: "claude-opus-5-5-high" },
			],
		},
		{
			id: "thought_level",
			category: "thought_level",
			currentValue: thoughtVal,
			options: [
				{ value: "Low" },
				{ value: "Medium" },
				{ value: "High" },
				{ value: "Extra" },
			],
		},
		{
			id: "mode",
			category: "mode",
			currentValue: modeVal,
			options: [
				{ value: "default" },
				{ value: "auto_edit" },
				{ value: "yolo" },
				{ value: "plan" },
			],
		},
	];
}

function sendFrame(obj) {
	process.stdout.write(JSON.stringify(obj) + "\\n");
}

function sendUpdate(sessionId, update) {
	sendFrame({
		jsonrpc: "2.0",
		method: "session/update",
		params: { sessionId, update },
	});
}

let nextSrvReqId = 1;
const pendingClientResponses = new Map();

function sendServerRequest(method, params) {
	const id = "srv_" + process.pid + "_" + (nextSrvReqId++);
	const deferred = Promise.withResolvers();
	pendingClientResponses.set(id, deferred);
	sendFrame({ jsonrpc: "2.0", id, method, params });
	return deferred.promise;
}

let nextSessionSeq = 1;
const sessions = new Map();
const cancelWaiters = new Map();
const abortSettledWaiters = new Map();

// Concurrent barrier state for Scenario 4
let inFlightPrompts = 0;
let maxSimultaneousPrompts = 0;
const concurrentWaiters = new Map();
let concurrentBarrier = Promise.withResolvers();

function extractPromptText(blocks) {
	if (!Array.isArray(blocks)) return "";
	return blocks
		.filter(b => b && b.type === "text" && typeof b.text === "string")
		.map(b => b.text)
		.join("\\n");
}

async function handlePrompt(id, params) {
	const sessionId = params.sessionId;
	const session = sessions.get(sessionId);
	const text = extractPromptText(params.prompt);
	const modelOpt = session?.configOptions?.find(c => c.id === "model");
	const thoughtOpt = session?.configOptions?.find(c => c.id === "thought_level");
	const modeOpt = session?.configOptions?.find(c => c.id === "mode");
	const activeModel = modelOpt?.currentValue ?? "gemini-4-neon-high";

	logTrace({
		event: "session_prompt",
		sessionId,
		profileMarker,
		activeModel,
		thoughtLevel: thoughtOpt?.currentValue,
		mode: modeOpt?.currentValue,
		promptText: text,
	});

	inFlightPrompts += 1;
	if (inFlightPrompts > maxSimultaneousPrompts) {
		maxSimultaneousPrompts = inFlightPrompts;
	}

	try {
		// SCENARIO 5: Deceptive end_turn 429 quota notice on profile-a for Gemini models (BEFORE any tool/output)
		if (profileMarker === "profile-a" && activeModel.startsWith("gemini-")) {
			sendUpdate(sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: {
					type: "text",
					text: "⚠ Individual quota reached for Gemini models. Resets in 2 hours, 30 minutes.",
				},
			});
			sendFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			return;
		}

		if (profileMarker === "profile-b" && text.includes("SCENARIO_5_OVERFLOW")) {
			sendUpdate(sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "OVERFLOW_SUCCESS_FROM_PROFILE_B" },
			});
			sendUpdate(sessionId, { sessionUpdate: "usage_update", used: 512, size: 1048576 });
			sendFrame({
				jsonrpc: "2.0",
				id,
				result: { stopReason: "end_turn", usage: { inputTokens: 400, outputTokens: 112, totalTokens: 512 } },
			});
			return;
		}

		if (profileMarker === "profile-a" && activeModel.startsWith("claude-")) {
			sendUpdate(sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "HEALTHY_3P_FROM_PROFILE_A" },
			});
			sendUpdate(sessionId, { sessionUpdate: "usage_update", used: 600, size: 1000000 });
			sendFrame({
				jsonrpc: "2.0",
				id,
				result: { stopReason: "end_turn", usage: { inputTokens: 500, outputTokens: 100, totalTokens: 600 } },
			});
			return;
		}

		// SCENARIO 2: Real loopback HTTP MCP round-trip
		if (text.includes("SCENARIO_2_MCP")) {
			const mcpSpec = session?.mcpServers?.[0];
			if (!mcpSpec || mcpSpec.type !== "http" || !mcpSpec.url) {
				throw new Error("Missing HTTP MCP server spec on session/new");
			}
			const authHeaderObj = Array.isArray(mcpSpec.headers)
				? mcpSpec.headers.find(h => String(h.name).toLowerCase() === "authorization")
				: undefined;
			const authHeader = authHeaderObj?.value ?? "";

			// 1. Verify unauthorized probe fails closed with 401
			const unauthRes = await fetch(mcpSpec.url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
			});

			const mcpCall = async (rpcBody) => {
				const res = await fetch(mcpSpec.url, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: authHeader,
						"MCP-Protocol-Version": "2025-11-25",
					},
					body: JSON.stringify(rpcBody),
				});
				const status = res.status;
				const textBody = await res.text();
				return { status, body: textBody ? JSON.parse(textBody) : null };
			};

			// 2. MCP initialize
			const initRes = await mcpCall({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake-agy", version: "1.5.22" } },
			});

			// 3. MCP notifications/initialized
			await mcpCall({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });

			// 4. MCP tools/list
			const listRes = await mcpCall({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
			const listedTools = listRes.body?.result?.tools ?? [];
			const listedNames = listedTools.map(t => t.name);
			const lookupTool = listedTools.find(t => t.name === "custom_lookup");

			logTrace({
				event: "mcp_handshake",
				sessionId,
				unauthStatus: unauthRes.status,
				initStatus: initRes.status,
				negotiatedVersion: initRes.body?.result?.protocolVersion,
				listedNames,
				priorityEnum: lookupTool?.inputSchema?.properties?.priority?.enum,
			});

			// 5. MCP tools/call (parks live ACP turn until OMP re-enters with role: "toolResult"!)
			const callRes = await mcpCall({
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: {
					name: "custom_lookup",
					arguments: { ticketId: "NXT-42", priority: "p0" },
				},
			});

			const toolText = callRes.body?.result?.content?.[0]?.text ?? "";
			logTrace({
				event: "mcp_tool_call_done",
				sessionId,
				callStatus: callRes.status,
				isError: callRes.body?.result?.isError,
				toolText,
			});

			sendUpdate(sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "MCP_RESULT_RECEIVED: " + toolText },
			});
			sendUpdate(sessionId, { sessionUpdate: "usage_update", used: 900, size: 1048576 });
			sendFrame({
				jsonrpc: "2.0",
				id,
				result: { stopReason: "end_turn", usage: { inputTokens: 700, outputTokens: 200, totalTokens: 900 } },
			});
			return;
		}

		// SCENARIO 3: Server -> Client session/request_permission + elicitation/create
		if (text.includes("SCENARIO_3_UI_ROUNDTRIP")) {
			const permResponse = await sendServerRequest("session/request_permission", {
				sessionId,
				toolCall: {
					toolCallId: "tc-perm-1",
					title: "Run shell build command",
					kind: "bash",
					rawInput: { command: "bun run build" },
					locations: [{ path: "package.json", line: 12 }],
				},
				options: [
					{ optionId: "allow_once_id", name: "Allow once", kind: "allow_once" },
					{ optionId: "allow_always_id", name: "Allow for session", kind: "allow_always" },
					{ optionId: "reject_once_id", name: "Deny", kind: "reject_once" },
				],
			});

			const elicitResponse = await sendServerRequest("elicitation/create", {
				sessionId,
				message: "Select target environment",
				mode: "form",
				requestedSchema: {
					type: "object",
					properties: {
						environment: {
							title: "Environment",
							description: "Choose deployment environment",
							enum: ["staging", "production"],
						},
					},
					required: ["environment"],
				},
			});

			logTrace({
				event: "ui_roundtrip_responses",
				sessionId,
				permResponse,
				elicitResponse,
			});

			sendUpdate(sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: {
					type: "text",
					text:
						"PERM=" +
						(permResponse?.outcome?.optionId ?? permResponse?.outcome?.outcome) +
						" ELICIT=" +
						(elicitResponse?.action ?? "") +
						":" +
						(elicitResponse?.content?.environment ?? ""),
				},
			});
			sendFrame({
				jsonrpc: "2.0",
				id,
				result: { stopReason: "end_turn", usage: { inputTokens: 250, outputTokens: 50, totalTokens: 300 } },
			});
			return;
		}

		// SCENARIO 4: True concurrent 2-subagent multiplexing on the SAME host
		if (text.includes("SCENARIO_4_CONCURRENT_")) {
			const tag = text.includes("CONCURRENT_A") ? "A" : "B";
			concurrentWaiters.set(tag, sessionId);
			if (concurrentWaiters.has("A") && concurrentWaiters.has("B")) {
				concurrentBarrier.resolve(undefined);
			}
			// Wait up to 3s for both prompts to overlap simultaneously on this single PID
			await Promise.race([concurrentBarrier.promise, Bun.sleep(3000)]);

			sendUpdate(sessionId, {
				sessionUpdate: "agent_thought_chunk",
				content: { type: "text", text: "THOUGHT_" + tag + "_1" },
			});
			await Bun.sleep(tag === "A" ? 15 : 5);
			sendUpdate(sessionId, {
				sessionUpdate: "tool_call",
				toolCallId: "tc_" + tag,
				title: "Read file_" + tag + ".ts",
				kind: "read",
				status: "in_progress",
				locations: [{ path: "src/file_" + tag + ".ts", line: 1 }],
			});
			await Bun.sleep(tag === "A" ? 5 : 15);
			sendUpdate(sessionId, {
				sessionUpdate: "tool_call_update",
				toolCallId: "tc_" + tag,
				status: "completed",
				content: [{ type: "text", text: "OUTPUT_" + tag }],
			});
			sendUpdate(sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "CHUNK_" + tag + "_1|" },
			});
			await Bun.sleep(10);
			sendUpdate(sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "CHUNK_" + tag + "_2|PID=" + process.pid + "|MAX=" + maxSimultaneousPrompts },
			});
			sendUpdate(sessionId, {
				sessionUpdate: "usage_update",
				used: tag === "A" ? 1111 : 2222,
				size: 1048576,
			});
			sendFrame({
				jsonrpc: "2.0",
				id,
				result: {
					stopReason: "end_turn",
					usage: {
						inputTokens: tag === "A" ? 1000 : 2000,
						outputTokens: tag === "A" ? 111 : 222,
						totalTokens: tag === "A" ? 1111 : 2222,
					},
				},
			});
			return;
		}

		// SCENARIO 6: Instant AbortSignal -> session/cancel + host stays healthy
		if (text.includes("SCENARIO_6_ABORT")) {
			const cancelDeferred = Promise.withResolvers();
			const settledDeferred = Promise.withResolvers();
			cancelWaiters.set(sessionId, cancelDeferred);
			abortSettledWaiters.set(sessionId, settledDeferred);

			sendUpdate(sessionId, {
				sessionUpdate: "agent_thought_chunk",
				content: { type: "text", text: "STARTING_CANCELLABLE_WORK" },
			});

			const outcome = await Promise.race([
				cancelDeferred.promise.then(() => "cancelled"),
				Bun.sleep(10_000).then(() => "timed_out"),
			]);
			cancelWaiters.delete(sessionId);

			logTrace({ event: "abort_prompt_settled", sessionId, outcome });
			sendFrame({
				jsonrpc: "2.0",
				id,
				result: { stopReason: outcome === "cancelled" ? "cancelled" : "end_turn" },
			});
			settledDeferred.resolve(undefined);
			abortSettledWaiters.delete(sessionId);
			return;
		}

		if (text.includes("SCENARIO_6_RECOVERY")) {
			// Wait for the already-cancelled prior prompt on this session to flush its settled trace/frame
			// (mirrors real agy serializing turn settlement on the same session after session/cancel).
			const priorSettling = abortSettledWaiters.get(sessionId);
			if (priorSettling) {
				await priorSettling.promise;
			}
			sendUpdate(sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "HOST_HEALTHY_AFTER_CANCEL|PID=" + process.pid },
			});
			sendFrame({
				jsonrpc: "2.0",
				id,
				result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 } },
			});
			return;
		}

		// SCENARIO 7: Wave 2B full-stack rich UI (diff permission + grants, declinableFormDialog, session_info_update, plan, available_commands_update)
		if (text.includes("SCENARIO_7_WAVE2B")) {
			sendUpdate(sessionId, {
				sessionUpdate: "available_commands_update",
				availableCommands: [
					{ name: "grill-me", description: "Interactive architecture interview" },
					{ name: "swarm", description: "Multi-agent swarm" },
				],
			});
			sendUpdate(sessionId, {
				sessionUpdate: "session_info_update",
				title: "Wave 2B Integration Session",
			});
			sendUpdate(sessionId, {
				sessionUpdate: "plan",
				entries: [
					{ content: "Inspect diff", status: "completed" },
					{ content: "Collect form input", status: "in_progress" },
				],
			});
			const permResp = await sendServerRequest("session/request_permission", {
				sessionId,
				toolCall: {
					toolCallId: "tc_diff_w2b",
					title: "Patch src/core/demo.ts",
					kind: "edit",
					locations: [{ path: "src/core/demo.ts", line: 4 }],
					content: [
						{
							type: "diff",
							path: "src/core/demo.ts",
							oldText: "export const v = 1;",
							newText: "export const v = 2;",
						},
					],
				},
				options: [
					{ optionId: "allow_once_w2b", name: "Allow once", kind: "allow_once" },
					{ optionId: "allow_always_w2b", name: "Allow always", kind: "allow_always" },
					{ optionId: "reject_w2b", name: "Reject", kind: "reject_once" },
				],
			});
			const elicitResp = await sendServerRequest("elicitation/create", {
				sessionId,
				message: "Select release channels",
				mode: "form",
				requestedSchema: {
					type: "object",
					required: ["channels"],
					properties: {
						channels: {
							type: "array",
							title: "Channels",
							items: { type: "string", enum: ["canary", "stable"] },
							default: ["canary"],
						},
					},
				},
			});
			logTrace({ event: "wave2b_responses", permResp, elicitResp });
			sendUpdate(sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: {
					type: "text",
					text:
						"W2B_OK perm=" +
						(permResp?.outcome?.optionId ?? permResp?.outcome?.outcome ?? "none") +
						" elicit=" +
						(elicitResp?.action ?? "none") +
						":" +
						JSON.stringify(elicitResp?.content?.channels ?? []),
				},
			});
			sendFrame({
				jsonrpc: "2.0",
				id,
				result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } },
			});
			return;
		}

		// SCENARIO 1 (Turn 1 & Turn 2 resumed): full streaming thinking + native tool with diff + text + usage
		sendUpdate(sessionId, {
			sessionUpdate: "agent_thought_chunk",
			content: { type: "text", text: "Planning edit for " + sessionId + "..." },
		});
		sendUpdate(sessionId, {
			sessionUpdate: "tool_call",
			toolCallId: "native_edit_1",
			title: "Edit src/app.ts",
			kind: "edit",
			status: "in_progress",
			locations: [{ path: "src/app.ts", line: 12 }],
		});
		sendUpdate(sessionId, {
			sessionUpdate: "tool_call_update",
			toolCallId: "native_edit_1",
			status: "completed",
			content: [
				{
					type: "diff",
					path: "src/app.ts",
					oldText: "const version = 1;",
					newText: "const version = 2;",
				},
			],
		});
		sendUpdate(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "Completed turn (" + (session?.resumed ? "resumed" : "fresh") + "): " },
		});
		sendUpdate(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: text },
		});
		sendUpdate(sessionId, {
			sessionUpdate: "usage_update",
			used: 4096,
			size: 1048576,
		});
		sendFrame({
			jsonrpc: "2.0",
			id,
			result: {
				stopReason: "end_turn",
				usage: {
					inputTokens: 3200,
					outputTokens: 128,
					cachedReadTokens: 800,
					thoughtTokens: 64,
					totalTokens: 4128,
				},
			},
		});
	} catch (err) {
		sendFrame({
			jsonrpc: "2.0",
			id,
			error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
		});
	} finally {
		inFlightPrompts -= 1;
	}
}

async function handleRequest(msg) {
	const { id, method, params } = msg;

	if (method === "initialize") {
		logTrace({ event: "initialize", clientInfo: params?.clientInfo, protocolVersion: params?.protocolVersion });
		sendFrame({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: 1,
				agentInfo: { name: "Fake Antigravity ACP Server", version: "1.5.22" },
				agentCapabilities: { loadSession: true },
				authMethods: [
					{ id: "oauth-personal", name: "OAuth Personal" },
					{ id: "oauth-business", name: "OAuth Business" },
					{ id: "gemini-api-key", name: "Gemini API Key" },
					{ id: "agent-platform", name: "Agent Platform" },
				],
			},
		});
		return;
	}

	if (method === "authenticate") {
		logTrace({ event: "authenticate", methodId: params?.methodId });
		sendFrame({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/new") {
		const sessionId = "agy_conv_" + process.pid + "_" + (nextSessionSeq++);
		const configOptions = makeDefaultConfigOptions();
		const session = {
			sessionId,
			cwd: params?.cwd ?? "",
			mcpServers: params?.mcpServers ?? [],
			configOptions,
			resumed: false,
		};
		sessions.set(sessionId, session);
		const persisted = loadPersistedSessions();
		persisted[sessionId] = { cwd: session.cwd, configOptions };
		savePersistedSessions(persisted);

		logTrace({
			event: "session_new",
			sessionId,
			cwd: session.cwd,
			mcpServersCount: session.mcpServers.length,
			profileMarker,
		});
		sendFrame({ jsonrpc: "2.0", id, result: { sessionId, configOptions } });
		return;
	}

	if (method === "session/resume") {
		const sessionId = params?.sessionId;
		const persisted = loadPersistedSessions();
		const saved = persisted[sessionId];
		if (!saved) {
			sendFrame({
				jsonrpc: "2.0",
				id,
				error: { code: -32004, message: "Session not found: " + sessionId },
			});
			return;
		}
		const configOptions = saved.configOptions ?? makeDefaultConfigOptions();
		sessions.set(sessionId, {
			sessionId,
			cwd: params?.cwd ?? saved.cwd,
			mcpServers: params?.mcpServers ?? [],
			configOptions,
			resumed: true,
		});
		logTrace({ event: "session_resume", sessionId, cwd: params?.cwd, profileMarker });
		sendFrame({ jsonrpc: "2.0", id, result: { sessionId, configOptions } });
		return;
	}

	if (method === "session/set_config_option") {
		const session = sessions.get(params?.sessionId);
		if (session) {
			const opt = session.configOptions.find(c => c.id === params?.configId);
			if (opt) opt.currentValue = String(params?.value);
			const persisted = loadPersistedSessions();
			if (persisted[session.sessionId]) {
				persisted[session.sessionId].configOptions = session.configOptions;
				savePersistedSessions(persisted);
			}
		}
		logTrace({
			event: "session_set_config_option",
			sessionId: params?.sessionId,
			configId: params?.configId,
			value: params?.value,
			resumed: Boolean(session?.resumed),
		});
		sendFrame({
			jsonrpc: "2.0",
			id,
			result: { configOptions: session?.configOptions ?? [] },
		});
		return;
	}

	if (method === "session/set_mode") {
		logTrace({ event: "session_set_mode", sessionId: params?.sessionId, modeId: params?.modeId });
		sendFrame({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/prompt") {
		await handlePrompt(id, params ?? {});
		return;
	}

	if (method === "session/close") {
		logTrace({ event: "session_close", sessionId: params?.sessionId });
		sessions.delete(params?.sessionId);
		sendFrame({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	sendFrame({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } });
}

const decoder = new TextDecoder("utf-8");
let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
	buffer += decoder.decode(chunk, { stream: true });
	let nlIdx;
	while ((nlIdx = buffer.indexOf("\\n")) !== -1) {
		const line = buffer.slice(0, nlIdx).trim();
		buffer = buffer.slice(nlIdx + 1);
		if (!line) continue;
		const msg = JSON.parse(line);
		// Response to a server -> client request
		if (msg.id !== undefined && msg.method === undefined) {
			const pending = pendingClientResponses.get(msg.id);
			if (pending) {
				pendingClientResponses.delete(msg.id);
				if (msg.error) pending.reject(new Error(msg.error.message ?? "Client error"));
				else pending.resolve(msg.result);
			}
			continue;
		}
		// Notification
		if (msg.method !== undefined && msg.id === undefined) {
			if (msg.method === "session/cancel") {
				const sid = msg.params?.sessionId;
				logTrace({ event: "session_cancel", sessionId: sid });
				const waiter = cancelWaiters.get(sid);
				if (waiter) waiter.resolve(undefined);
			}
			continue;
		}
		// Request (dispatch concurrently so multi-session multiplexing works!)
		if (msg.method !== undefined && msg.id !== undefined) {
			void handleRequest(msg);
		}
	}
}
`;
}

// ============================================================================
// Lightweight OMP Extension Host Harness (Zero Core Stubs — Only OMP Host UI!)
// ============================================================================

interface TraceEntry {
	pid: number;
	ts: number;
	event: string;
	[key: string]: unknown;
}

interface CapturedOmpHost {
	api: OmpExtensionApi;
	providers: Map<string, OmpProviderRegistrationConfig>;
	commands: Map<string, OmpRegisteredCommandOptions>;
	handlers: Map<string, Array<(event: unknown, ctx: OmpExtensionContext) => Promise<unknown> | unknown>>;
	notifications: Array<{ message: string; level?: "info" | "warning" | "error" }>;
	statuses: Array<{ key: string; text: string | undefined }>;
	approveCalls: OmpApprovalPrompt[];
	askDialogCalls: OmpAskDialogQuestion[][];
	formHtmlCalls: string[];
	sessionNames: string[];
	sentUserMessages: string[];
	widgets: Array<{ key: string; content: OmpWidgetContent }>;
	workingMessages: Array<string | undefined>;
	emit(event: string, payload: unknown, ctx: OmpExtensionContext): Promise<void>;
	createUiContext(
		cwd: string,
		sessionId: string,
		overrides?: {
			approveAnswer?: OmpApprovalAnswer;
			askDialogResult?: OmpAskDialogResult;
			declinableFormResult?: OmpFormDialogResult | OmpFormDismissal;
		},
	): OmpExtensionContext;
}

function createOmpHostHarness(): CapturedOmpHost {
	const providers = new Map<string, OmpProviderRegistrationConfig>();
	const commands = new Map<string, OmpRegisteredCommandOptions>();
	const handlers = new Map<string, Array<(event: unknown, ctx: OmpExtensionContext) => Promise<unknown> | unknown>>();
	const notifications: Array<{ message: string; level?: "info" | "warning" | "error" }> = [];
	const statuses: Array<{ key: string; text: string | undefined }> = [];
	const approveCalls: OmpApprovalPrompt[] = [];
	const askDialogCalls: OmpAskDialogQuestion[][] = [];
	const formHtmlCalls: string[] = [];
	const sessionNames: string[] = [];
	const sentUserMessages: string[] = [];
	const widgets: Array<{ key: string; content: OmpWidgetContent }> = [];
	const workingMessages: Array<string | undefined> = [];

	const api: OmpExtensionApi = {
		registerProvider(name, config) {
			providers.set(name, config);
		},
		registerCommand(name, options) {
			commands.set(name, options);
		},
		getCommands() {
			return Array.from(commands.keys()).map(name => ({ name }));
		},
		getSessionName() {
			return sessionNames.at(-1);
		},
		setSessionName(name) {
			sessionNames.push(name);
		},
		async sendUserMessage(content) {
			sentUserMessages.push(content);
		},
		on(event: string, handler: (event: unknown, ctx: OmpExtensionContext) => Promise<unknown> | unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
	};

	const emit = async (event: string, payload: unknown, ctx: OmpExtensionContext): Promise<void> => {
		const list = handlers.get(event) ?? [];
		for (const fn of list) {
			await fn(payload, ctx);
		}
	};

	const createUiContext = (
		cwd: string,
		sessionId: string,
		overrides?: {
			approveAnswer?: OmpApprovalAnswer;
			askDialogResult?: OmpAskDialogResult;
			declinableFormResult?: OmpFormDialogResult | OmpFormDismissal;
		},
	): OmpExtensionContext => ({
		hasUI: true,
		cwd,
		model: { id: "gemini-4-neon", provider: "antigravity-native" },
		sessionManager: {
			getSessionId: () => sessionId,
		},
		ui: {
			async approve(prompt) {
				approveCalls.push(prompt);
				return overrides?.approveAnswer ?? "once";
			},
			async askDialog(questions) {
				askDialogCalls.push(questions);
				return (
					overrides?.askDialogResult ?? {
						kind: "submit",
						results: questions.map(q => ({
							id: q.id,
							question: q.question,
							options: q.options.map(o => o.label),
							multi: Boolean(q.multi),
							selectedOptions: q.options[0] ? [q.options[0].label] : [],
						})),
					}
				);
			},
			...(overrides?.declinableFormResult !== undefined
				? {
						async declinableFormDialog(html: string) {
							formHtmlCalls.push(html);
							return overrides.declinableFormResult!;
						},
					}
				: {}),
			async select(_title, options) {
				const first = options[0];
				return typeof first === "string" ? first : first?.label;
			},
			async confirm() {
				return true;
			},
			async input() {
				return "ok";
			},
			notify(message, level) {
				notifications.push({ message, level });
			},
			setStatus(key, text) {
				statuses.push({ key, text });
			},
			setWidget(key, content) {
				widgets.push({ key, content });
			},
			setWorkingMessage(msg) {
				workingMessages.push(msg);
			},
		},
	});

	return {
		api,
		providers,
		commands,
		handlers,
		notifications,
		statuses,
		approveCalls,
		askDialogCalls,
		formHtmlCalls,
		sessionNames,
		sentUserMessages,
		widgets,
		workingMessages,
		emit,
		createUiContext,
	};
}

function readTrace(traceFile: string): TraceEntry[] {
	if (!fs.existsSync(traceFile)) return [];
	const raw = fs.readFileSync(traceFile, "utf8").trim();
	if (!raw) return [];
	return raw
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as TraceEntry);
}

async function consumeStream(
	stream: AssistantMessageEventStream,
): Promise<{ events: AssistantMessageEvent[]; message: AssistantMessage }> {
	const events: AssistantMessageEvent[] = [];
	for await (const ev of stream) {
		events.push(ev);
	}
	const message = await stream.result();
	return { events, message };
}

function makeModel(id: string, provider = "antigravity-native", api = "antigravity-native-acp"): OmpModel {
	const is3p = id.includes("claude");
	return {
		id,
		name: id,
		provider,
		api,
		reasoning: true,
		thinking: {
			mode: "effort",
			efforts: is3p ? ["low", "medium", "high"] : ["low", "medium", "high", "xhigh"],
			defaultLevel: "high",
			requiresEffort: true,
		},
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: is3p ? 1_000_000 : 1_048_576,
		maxTokens: is3p ? 64_000 : 65_536,
	};
}

function extractText(msg: AssistantMessage): string {
	return msg.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map(b => b.text)
		.join("");
}

function extractThinking(msg: AssistantMessage): string {
	return msg.content
		.filter((b): b is { type: "thinking"; thinking: string } => b.type === "thinking")
		.map(b => b.thinking)
		.join("");
}

/**
 * Construct a 100% REAL full-stack pipeline (`ProfileStore`, `AgyUsageService`,
 * `AccountRouter`, `AcpHostPool` -> real `AcpClient`, `AgyModelCatalog`,
 * `SessionStore`, `AntigravityEngine` -> real `McpBridgeServer`, and
 * `createAntigravityExtension`) wired against our executable fake `agy` binary.
 */
function buildRealFullStack(options: {
	rootDir: string;
	fakeAgyPath: string;
	traceFile: string;
	sessionsFile: string;
	approvalMode?: "default" | "auto_edit" | "yolo";
	extraEnv?: Record<string, string | undefined>;
	profilesSetup?: (store: ProfileStore) => void;
}): {
	ext: AntigravityExtensionInstance;
	host: CapturedOmpHost;
	provider: OmpProviderRegistrationConfig;
} {
	const env: Record<string, string | undefined> = {
		...process.env,
		FAKE_AGY_TRACE_FILE: options.traceFile,
		FAKE_AGY_SESSIONS_FILE: options.sessionsFile,
		OMP_ANTIGRAVITY_NXT_POLICY: "0",
		...options.extraEnv,
	};

	const profileStore = new ProfileStore({
		rootDir: options.rootDir,
		platform: "linux",
		env,
	});
	profileStore.load();
	options.profilesSetup?.(profileStore);

	const usageService = new AgyUsageService({
		binaryPath: options.fakeAgyPath,
		profileStore,
	});

	const accountRouter = new AccountRouter({
		profileStore,
		usageService,
		providerId: "antigravity-native",
		statePath: path.join(options.rootDir, "router-state.json"),
	});
	accountRouter.loadState();

	const hostPool = new AcpHostPool({
		binaryPath: options.fakeAgyPath,
		processPerSession: true,
		clientInfo: BRIDGE_CLIENT_INFO,
		buildProfileEnv: (profile: AccountProfile) => profileStore.buildAgyRuntimeEnv(profile),
	});

	const modelCatalog = new AgyModelCatalog({
		binaryPath: options.fakeAgyPath,
	});

	const sessionStore = new SessionStore({
		rootDir: options.rootDir,
	});

	const host = createOmpHostHarness();

	// Wire through createAntigravityExtension using every REAL core instance (zero stubs!).
	// Leaving `engine` unset lets `createAntigravityExtension` construct and wire the REAL
	// `AntigravityEngine` itself (including real `onPermissionRequest`, `onElicitationRequest`,
	// and `onNotice` -> `ctx.ui.notify` routing!).
	const ext = createAntigravityExtension({
		providerId: "antigravity-native",
		apiId: "antigravity-native-acp",
		binaryPath: options.fakeAgyPath,
		rootDir: options.rootDir,
		env,
		platform: "linux",
		approvalMode: options.approvalMode ?? "default",
		disableAutoNxtPolicy: true,
		profileStore,
		usageService,
		accountRouter,
		hostPool,
		modelCatalog,
		sessionStore,
	});
	if (!(ext.engine instanceof AntigravityEngine)) {
		throw new Error("Expected createAntigravityExtension to instantiate real AntigravityEngine");
	}
	ext.register(host.api);

	const provider = host.providers.get("antigravity-native");
	if (!provider) {
		throw new Error("Expected antigravity-native provider to be registered");
	}

	return { ext, host, provider };
}

// ============================================================================
// Full-Stack End-to-End Integration Suite (6 Scenarios)
// ============================================================================

describe("Full-Stack E2E Integration (Real Core Stack + Multi-Session Fake agy ACP Binary)", () => {
	let suiteTmpDir: string;
	let fakeAgyPath: string;

	beforeAll(() => {
		suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-e2e-suite-"));
		fakeAgyPath = path.join(suiteTmpDir, "fake-agy");
		fs.writeFileSync(fakeAgyPath, buildFakeAgyScript(process.execPath), { mode: 0o755 });
		fs.chmodSync(fakeAgyPath, 0o755);
	});

	afterAll(() => {
		if (suiteTmpDir && fs.existsSync(suiteTmpDir)) {
			fs.rmSync(suiteTmpDir, { recursive: true, force: true });
		}
	});

	test("Scenario 1: full turn streaming + sync sessions.json persistence + reload + session/resume mandatory config re-apply", async () => {
		const rootDir = fs.mkdtempSync(path.join(suiteTmpDir, "s1-"));
		const workDir = path.join(rootDir, "workspace");
		fs.mkdirSync(workDir, { recursive: true });
		const traceFile = path.join(rootDir, "trace.jsonl");
		const sessionsFile = path.join(rootDir, "fake-sessions.json");
		const sessionId = "omp-session-s1";

		const stack1 = buildRealFullStack({ rootDir, fakeAgyPath, traceFile, sessionsFile });
		let persistedConversationId = "";

		try {
			const uiCtx1 = stack1.host.createUiContext(workDir, sessionId);
			await stack1.host.emit("session_start", {}, uiCtx1);

			// Also exercise real AgyModelCatalog.discover() & real AgyUsageService against fake-agy CLI!
			// 8 chat models + 2 universal capability models (@image + @web) = 10 total.
			const discoveredModels = await stack1.provider.fetchDynamicModels?.("agy-managed");
			expect(discoveredModels?.length).toBe(10);
			expect(discoveredModels?.filter(m => !m.kind || m.kind === "chat").length).toBe(8);
			const usageReport = await stack1.provider.usage?.fetchUsage({ provider: "antigravity-native" });
			expect(usageReport?.limits.length).toBe(4);
			expect(usageReport?.limits.find(l => l.id === "antigravity-native:3p-5h")?.window?.resetsAt).toBeUndefined();

			// Turn 1: full streaming turn over real AcpClient -> fake-agy subprocess
			const model = makeModel("gemini-4-neon");
			const context1: OmpContext = {
				systemPrompt: "INTERNAL_OMP_SYSTEM_PROMPT_MUST_NEVER_BE_SENT",
				messages: [{ role: "user", content: "SCENARIO_1_TURN_1" }],
			};

			const stream1 = stack1.provider.streamSimple(model, context1, {
				sessionId,
				cwd: workDir,
				reasoning: "high",
				sessionMode: "auto_edit",
			});

			let sessionsJsonPresentSynchronouslyOnDone = false;
			const events1: AssistantMessageEvent[] = [];
			for await (const ev of stream1) {
				events1.push(ev);
				if (ev.type === "done") {
					// Verify synchronous sessions.json flush BEFORE/ON terminal done!
					sessionsJsonPresentSynchronouslyOnDone = fs.existsSync(stack1.ext.sessionStore.filePath);
				}
			}
			const msg1 = await stream1.result();

			expect(sessionsJsonPresentSynchronouslyOnDone).toBe(true);
			expect(msg1.stopReason).toBe("stop");
			expect(extractText(msg1)).toBe("Completed turn (fresh): SCENARIO_1_TURN_1");
			expect(extractThinking(msg1)).toContain("Planning edit");
			expect(extractThinking(msg1)).toContain("✓ Edit src/app.ts");
			expect(extractThinking(msg1)).toContain("-const version = 1;");
			expect(extractThinking(msg1)).toContain("+const version = 2;");
			expect(msg1.usage.contextTokens).toBe(4096);
			expect(msg1.usage.input).toBe(3200);
			expect(msg1.usage.output).toBe(128);
			expect(msg1.usage.cacheRead).toBe(800);
			expect(msg1.usage.reasoningTokens).toBe(64);
			expect(msg1.usage.totalTokens).toBe(4128);
			expect(msg1.usage.cost.total).toBe(0);
			expect(msg1.providerPayload?.nativeFileOps).toEqual([{ kind: "edit", path: "src/app.ts" }]);

			persistedConversationId = msg1.providerPayload?.conversationId ?? "";
			expect(persistedConversationId).toMatch(/^agy_conv_/);

			// Verify strict 0o600 permissions & persisted content on disk
			const stat = fs.statSync(stack1.ext.sessionStore.filePath);
			expect(stat.mode & 0o777).toBe(0o600);
			const diskJson = JSON.parse(fs.readFileSync(stack1.ext.sessionStore.filePath, "utf8")) as {
				sessions: Record<string, { agyConversationId: string; modelSlug: string; effort?: string; mode?: string }>;
			};
			expect(diskJson.sessions[sessionId]?.agyConversationId).toBe(persistedConversationId);
			expect(diskJson.sessions[sessionId]?.modelSlug).toBe("gemini-4-neon-high");
			expect(diskJson.sessions[sessionId]?.effort).toBe("high");
			expect(diskJson.sessions[sessionId]?.mode).toBe("auto_edit");

			// Verify wire-level initialize honest clientInfo + session/new + session/set_config_option + ToS §6 systemPrompt exclusion
			const trace1 = readTrace(traceFile);
			const initEntry = trace1.find(e => e.event === "initialize");
			expect(initEntry?.clientInfo).toEqual({
				name: BRIDGE_CLIENT_INFO.name,
				version: BRIDGE_CLIENT_INFO.version,
			});
			const bootEntry = trace1.find(e => e.event === "acp_boot");
			expect(bootEntry?.autoUpdate).toBe("true");
			const newConfigs = trace1.filter(e => e.event === "session_set_config_option" && e.resumed === false);
			expect(newConfigs.map(c => [c.configId, c.value])).toEqual([
				["model", "gemini-4-neon-high"],
				["thought_level", "High"],
				["mode", "auto_edit"],
			]);
			const prompt1Entry = trace1.find(e => e.event === "session_prompt");
			expect(String(prompt1Entry?.promptText)).not.toContain("INTERNAL_OMP_SYSTEM_PROMPT_MUST_NEVER_BE_SENT");
		} finally {
			await stack1.ext.shutdown();
		}

		// Reload a BRAND NEW full stack against the same rootDir (simulating `omp -c` process restart!)
		const stack2 = buildRealFullStack({ rootDir, fakeAgyPath, traceFile, sessionsFile });
		try {
			const uiCtx2 = stack2.host.createUiContext(workDir, sessionId);
			await stack2.host.emit("session_start", {}, uiCtx2);

			expect(stack2.ext.sessionStore.get(sessionId)?.agyConversationId).toBe(persistedConversationId);

			const model = makeModel("gemini-4-neon");
			const context2: OmpContext = {
				messages: [
					{ role: "user", content: "SCENARIO_1_TURN_1" },
					{
						role: "assistant",
						content: [{ type: "text", text: "Completed turn (fresh): SCENARIO_1_TURN_1" }],
						api: "antigravity-native-acp",
						provider: "antigravity-native",
						model: "gemini-4-neon",
						usage: {
							input: 3200,
							output: 128,
							cacheRead: 800,
							cacheWrite: 0,
							totalTokens: 4128,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					},
					{ role: "user", content: "SCENARIO_1_TURN_2_RESUMED" },
				],
			};

			const stream2 = stack2.provider.streamSimple(model, context2, {
				sessionId,
				cwd: workDir,
				reasoning: "high",
				sessionMode: "auto_edit",
			});
			const { message: msg2 } = await consumeStream(stream2);

			expect(msg2.stopReason).toBe("stop");
			expect(extractText(msg2)).toBe("Completed turn (resumed): SCENARIO_1_TURN_2_RESUMED");
			expect(msg2.providerPayload?.conversationId).toBe(persistedConversationId);

			// Prove session/resume was used (NOT a second session/new) AND config was MANDATORILY re-applied!
			const traceAll = readTrace(traceFile);
			expect(traceAll.filter(e => e.event === "session_new").length).toBe(1);
			const resumeEntry = traceAll.find(e => e.event === "session_resume");
			expect(resumeEntry?.sessionId).toBe(persistedConversationId);

			const resumedConfigs = traceAll.filter(e => e.event === "session_set_config_option" && e.resumed === true);
			expect(resumedConfigs.map(c => [c.configId, c.value])).toEqual([
				["model", "gemini-4-neon-high"],
				["thought_level", "High"],
				["mode", "auto_edit"],
			]);
		} finally {
			await stack2.ext.shutdown();
		}
	});

	test("Scenario 2: real loopback HTTP MCP round-trip (core tools excluded, additive tool parked -> toolResult -> stop)", async () => {
		const rootDir = fs.mkdtempSync(path.join(suiteTmpDir, "s2-"));
		const workDir = path.join(rootDir, "workspace");
		fs.mkdirSync(workDir, { recursive: true });
		const traceFile = path.join(rootDir, "trace.jsonl");
		const sessionsFile = path.join(rootDir, "fake-sessions.json");
		const sessionId = "omp-session-s2";

		const stack = buildRealFullStack({ rootDir, fakeAgyPath, traceFile, sessionsFile });
		try {
			const uiCtx = stack.host.createUiContext(workDir, sessionId);
			await stack.host.emit("session_start", {}, uiCtx);

			const model = makeModel("gemini-4-neon");
			const tools = [
				{ name: "read", description: "Native core read" },
				{ name: "edit", description: "Native core edit" },
				{ name: "bash", description: "Native core bash" },
				{ name: "grep", description: "Native core grep" },
				{
					name: "custom_lookup",
					description: "Lookup support ticket status",
					parameters: {
						type: "object",
						properties: {
							ticketId: { type: "string" },
							priority: { type: "string", enum: ["p0", "p1", "", null] },
						},
						required: ["ticketId"],
					},
				},
			];

			// Step 1: initial prompt triggers fake-agy HTTP POST /mcp -> parks live ACP turn with stopReason: "toolUse"
			const step1Context: OmpContext = {
				messages: [{ role: "user", content: "SCENARIO_2_MCP check ticket NXT-42" }],
				tools,
			};
			const stream1 = stack.provider.streamSimple(model, step1Context, {
				sessionId,
				cwd: workDir,
				reasoning: "medium",
			});
			const { events: step1Events, message: step1Msg } = await consumeStream(stream1);

			expect(step1Msg.stopReason).toBe("toolUse");
			const doneEv1 = step1Events.find(e => e.type === "done");
			expect(doneEv1?.type === "done" ? doneEv1.reason : undefined).toBe("toolUse");

			const toolCallBlock = step1Msg.content.find((b): b is ToolCall => b.type === "toolCall");
			expect(toolCallBlock).toBeDefined();
			expect(toolCallBlock?.name).toBe("custom_lookup");
			expect(toolCallBlock?.arguments).toEqual({ ticketId: "NXT-42", priority: "p0" });

			// Verify real loopback HTTP MCP handshake, 401 fail-closed auth, ToS §6(b) core tool exclusion, and #2038 enum sanitization!
			const traceMid = readTrace(traceFile);
			const mcpHandshake = traceMid.find(e => e.event === "mcp_handshake");
			expect(mcpHandshake).toBeDefined();
			expect(mcpHandshake?.unauthStatus).toBe(401);
			expect(mcpHandshake?.initStatus).toBe(200);
			expect(mcpHandshake?.negotiatedVersion).toBe("2025-11-25");
			const listedNames = mcpHandshake?.listedNames as string[];
			expect(listedNames).toContain("custom_lookup");
			expect(listedNames).toContain("bridge_poll_result");
			expect(listedNames).not.toContain("read");
			expect(listedNames).not.toContain("edit");
			expect(listedNames).not.toContain("bash");
			expect(listedNames).not.toContain("grep");
			expect(mcpHandshake?.priorityEnum).toEqual(["p0", "p1"]);

			// Step 2: OMP executes custom_lookup and re-enters streamSimple with role: "toolResult"
			const step2Context: OmpContext = {
				messages: [
					...step1Context.messages,
					step1Msg,
					{
						role: "toolResult",
						toolCallId: toolCallBlock!.id,
						toolName: "custom_lookup",
						content: [{ type: "text", text: "Ticket NXT-42 status=RESOLVED" }],
					},
				],
				tools,
			};
			const stream2 = stack.provider.streamSimple(model, step2Context, {
				sessionId,
				cwd: workDir,
				reasoning: "medium",
			});
			const { message: step2Msg } = await consumeStream(stream2);

			expect(step2Msg.stopReason).toBe("stop");
			expect(extractText(step2Msg)).toBe("MCP_RESULT_RECEIVED: Ticket NXT-42 status=RESOLVED");

			const traceEnd = readTrace(traceFile);
			const mcpCallDone = traceEnd.find(e => e.event === "mcp_tool_call_done");
			expect(mcpCallDone?.callStatus).toBe(200);
			expect(mcpCallDone?.isError).toBe(false);
			expect(mcpCallDone?.toolText).toBe("Ticket NXT-42 status=RESOLVED");
			expect(stack.ext.hostPool.stats().totalInFlight).toBe(0);
		} finally {
			await stack.ext.shutdown();
		}
	});

	test("Scenario 3: real ACP server->client session/request_permission & elicitation/create routed through omp-antigravity-acp.ts to OMP UI", async () => {
		const rootDir = fs.mkdtempSync(path.join(suiteTmpDir, "s3-"));
		const workDir = path.join(rootDir, "workspace");
		fs.mkdirSync(workDir, { recursive: true });
		const traceFile = path.join(rootDir, "trace.jsonl");
		const sessionsFile = path.join(rootDir, "fake-sessions.json");
		const sessionId = "omp-session-s3";

		const stack = buildRealFullStack({
			rootDir,
			fakeAgyPath,
			traceFile,
			sessionsFile,
			approvalMode: "default",
		});
		try {
			const uiCtx = stack.host.createUiContext(workDir, sessionId, {
				approveAnswer: "once",
				askDialogResult: {
					kind: "submit",
					results: [
						{
							id: "environment",
							question: "Choose deployment environment",
							options: ["staging", "production"],
							multi: false,
							selectedOptions: ["staging"],
						},
					],
				},
			});
			await stack.host.emit("session_start", {}, uiCtx);

			const model = makeModel("gemini-4-neon");
			const stream = stack.provider.streamSimple(
				model,
				{ messages: [{ role: "user", content: "SCENARIO_3_UI_ROUNDTRIP" }] },
				{ sessionId, cwd: workDir, approvalMode: "default" },
			);
			const { message } = await consumeStream(stream);

			expect(message.stopReason).toBe("stop");
			expect(extractText(message)).toBe("PERM=allow_once_id ELICIT=accept:staging");

			// Verify OMP ctx.ui.approve & ctx.ui.askDialog were invoked with sanitized structured inputs
			expect(stack.host.approveCalls.length).toBe(1);
			expect(stack.host.approveCalls[0]?.compact).toContain("Run shell build command");
			expect(stack.host.approveCalls[0]?.full).toContain("package.json:12");
			expect(stack.host.approveCalls[0]?.session).toBe("Allow for session");

			expect(stack.host.askDialogCalls.length).toBe(1);
			expect(stack.host.askDialogCalls[0]?.[0]?.id).toBe("environment");
			expect(stack.host.askDialogCalls[0]?.[0]?.options.map(o => o.label)).toEqual(["staging", "production"]);

			// Verify fake-agy received exact ACP JSON-RPC responses over stdio
			const trace = readTrace(traceFile);
			const uiResp = trace.find(e => e.event === "ui_roundtrip_responses");
			expect(uiResp?.permResponse).toEqual({
				outcome: { outcome: "selected", optionId: "allow_once_id" },
			});
			expect(uiResp?.elicitResponse).toEqual({
				action: "accept",
				content: { environment: "staging" },
			});
		} finally {
			await stack.ext.shutdown();
		}
	});

	test("Scenario 4: true concurrent 2-subagent execution on ONE AcpHostPool host with zero cross-talk (#1884)", async () => {
		const rootDir = fs.mkdtempSync(path.join(suiteTmpDir, "s4-"));
		const workDir = path.join(rootDir, "workspace");
		fs.mkdirSync(workDir, { recursive: true });
		const traceFile = path.join(rootDir, "trace.jsonl");
		const sessionsFile = path.join(rootDir, "fake-sessions.json");

		const stack = buildRealFullStack({ rootDir, fakeAgyPath, traceFile, sessionsFile });
		try {
			const uiCtx = stack.host.createUiContext(workDir, "parent-session");
			await stack.host.emit("session_start", {}, uiCtx);

			const model = makeModel("gemini-4-neon");
			const streamA = stack.provider.streamSimple(
				model,
				{ messages: [{ role: "user", content: "SCENARIO_4_CONCURRENT_A" }] },
				{ sessionId: "subagent-A", cwd: workDir, taskDepth: 1 },
			);
			const streamB = stack.provider.streamSimple(
				model,
				{ messages: [{ role: "user", content: "SCENARIO_4_CONCURRENT_B" }] },
				{ sessionId: "subagent-B", cwd: workDir, taskDepth: 1 },
			);

			const [resA, resB] = await Promise.all([consumeStream(streamA), consumeStream(streamB)]);

			expect(resA.message.stopReason).toBe("stop");
			expect(resB.message.stopReason).toBe("stop");

			const textA = extractText(resA.message);
			const textB = extractText(resB.message);
			const thoughtA = extractThinking(resA.message);
			const thoughtB = extractThinking(resB.message);

			// Strict session isolation: zero cross-talk between A and B!
			expect(textA).toContain("CHUNK_A_1|CHUNK_A_2");
			expect(textA).not.toContain("CHUNK_B");
			expect(thoughtA).toContain("THOUGHT_A_1");
			expect(thoughtA).toContain("OUTPUT_A");
			expect(thoughtA).not.toContain("THOUGHT_B");
			expect(thoughtA).not.toContain("OUTPUT_B");
			expect(resA.message.usage.contextTokens).toBe(1111);

			expect(textB).toContain("CHUNK_B_1|CHUNK_B_2");
			expect(textB).not.toContain("CHUNK_A");
			expect(thoughtB).toContain("THOUGHT_B_1");
			expect(thoughtB).toContain("OUTPUT_B");
			expect(thoughtB).not.toContain("THOUGHT_A");
			expect(thoughtB).not.toContain("OUTPUT_A");
			expect(resB.message.usage.contextTokens).toBe(2222);

			// Prove BOTH subagents ran simultaneously on the EXACT SAME single ACP host process (#1884)!
			const pidMatchA = textA.match(/PID=(\d+)/);
			const pidMatchB = textB.match(/PID=(\d+)/);
			expect(pidMatchA?.[1]).toBeDefined();
			expect(pidMatchA?.[1]).toBe(pidMatchB?.[1]);
			expect(textA).toContain("MAX=2");
			expect(textB).toContain("MAX=2");

			const poolStats = stack.ext.hostPool.stats();
			expect(poolStats.totalHosts).toBe(1);
			expect(poolStats.aliveHosts).toBe(1);
			expect(poolStats.totalInFlight).toBe(0);
			expect(readTrace(traceFile).filter(e => e.event === "acp_boot").length).toBe(1);
		} finally {
			await stack.ext.shutdown();
		}
	});

	test("Scenario 5: multi-profile deceptive 429 cooldown on counter:gemini + explicit opt-in overflow + healthy counter:3p", async () => {
		const rootDir = fs.mkdtempSync(path.join(suiteTmpDir, "s5-"));
		const workDir = path.join(rootDir, "workspace");
		fs.mkdirSync(workDir, { recursive: true });
		const traceFile = path.join(rootDir, "trace.jsonl");
		const sessionsFile = path.join(rootDir, "fake-sessions.json");

		const stack = buildRealFullStack({
			rootDir,
			fakeAgyPath,
			traceFile,
			sessionsFile,
			profilesSetup: store => {
				store.ensureIsolatedDirs("profile-a");
				store.ensureIsolatedDirs("profile-b");
				const cfg = store.load();
				cfg.defaultProfileId = "profile-a";
				cfg.profiles = [
					{
						id: "profile-a",
						label: "Primary Subscription",
						kind: "agy-acp",
						authMethod: "oauth-personal",
						billingClass: "subscription",
						storage: "isolated",
						priority: 0,
						reservePct: 15,
						maxInFlight: 4,
						enabled: true,
					},
					{
						id: "profile-b",
						label: "Overflow Subscription",
						kind: "agy-acp",
						authMethod: "oauth-business",
						billingClass: "subscription",
						storage: "isolated",
						priority: 1,
						reservePct: 15,
						maxInFlight: 4,
						enabled: true,
					},
				];
				cfg.rules = [
					{
						id: "workspace-with-overflow",
						match: { projectRoot: workDir },
						profileId: "profile-a",
						overflow: ["profile-b"],
						allowPaidOverflow: false,
						notifyOnOverflow: true,
					},
				];
				store.save(cfg);
			},
		});

		try {
			const uiCtx = stack.host.createUiContext(workDir, "omp-session-s5-gemini");
			await stack.host.emit("session_start", {}, uiCtx);

			// Turn 1: Gemini model hits deceptive end_turn quota notice on profile-a -> cools counter:gemini -> overflows cleanly to profile-b!
			const geminiStream = stack.provider.streamSimple(
				makeModel("gemini-4-neon"),
				{ messages: [{ role: "user", content: "SCENARIO_5_OVERFLOW" }] },
				{ sessionId: "omp-session-s5-gemini", cwd: workDir, reasoning: "high" },
			);
			const { message: geminiMsg } = await consumeStream(geminiStream);

			expect(geminiMsg.stopReason).toBe("stop");
			expect(extractText(geminiMsg)).toBe("OVERFLOW_SUCCESS_FROM_PROFILE_B");
			expect(geminiMsg.providerPayload?.profileId).toBe("profile-b");
			expect(geminiMsg.providerPayload?.overflowFrom).toBe("profile-a");

			// Visible user notice emitted on overflow
			const overflowNotice = stack.host.notifications.find(
				n => n.level === "warning" && n.message.includes("profile-a") && n.message.includes("profile-b"),
			);
			expect(overflowNotice).toBeDefined();

			// Verify counter:gemini cooled down on profile-a while counter:3p remains completely healthy!
			const cooldownsA = stack.ext.accountRouter.getCooldowns("profile-a");
			const geminiCooldown = cooldownsA.find(c => c.scope === "counter:gemini");
			const thirdPartyCooldown = cooldownsA.find(c => c.scope === "counter:3p");
			expect(geminiCooldown?.state).toBe("cooldown_timed");
			expect((geminiCooldown?.untilMs ?? 0) > Date.now()).toBe(true);
			expect(thirdPartyCooldown).toBeUndefined();

			// Turn 2: 3P model (Claude) on a fresh session still routes directly to profile-a with ZERO overflow!
			const claudeStream = stack.provider.streamSimple(
				makeModel("claude-opus-5-5"),
				{ messages: [{ role: "user", content: "SCENARIO_5_3P_CHECK" }] },
				{ sessionId: "omp-session-s5-3p", cwd: workDir, reasoning: "high" },
			);
			const { message: claudeMsg } = await consumeStream(claudeStream);

			expect(claudeMsg.stopReason).toBe("stop");
			expect(extractText(claudeMsg)).toBe("HEALTHY_3P_FROM_PROFILE_A");
			expect(claudeMsg.providerPayload?.profileId).toBe("profile-a");
			expect(claudeMsg.providerPayload?.overflowFrom).toBeUndefined();

			// Both isolated hosts started with distinct --gemini-dir and 0 leaked slots
			const stats = stack.ext.hostPool.stats();
			expect(stats.totalHosts).toBe(2);
			expect(stats.totalInFlight).toBe(0);
		} finally {
			await stack.ext.shutdown();
		}
	});

	test("Scenario 6: instant AbortSignal -> ACP session/cancel emits reason=aborted and leaves ACP host healthy", async () => {
		const rootDir = fs.mkdtempSync(path.join(suiteTmpDir, "s6-"));
		const workDir = path.join(rootDir, "workspace");
		fs.mkdirSync(workDir, { recursive: true });
		const traceFile = path.join(rootDir, "trace.jsonl");
		const sessionsFile = path.join(rootDir, "fake-sessions.json");
		const sessionId = "omp-session-s6";

		const stack = buildRealFullStack({ rootDir, fakeAgyPath, traceFile, sessionsFile });
		try {
			const uiCtx = stack.host.createUiContext(workDir, sessionId);
			await stack.host.emit("session_start", {}, uiCtx);

			const model = makeModel("gemini-4-neon");
			const abortController = new AbortController();

			const stream1 = stack.provider.streamSimple(
				model,
				{ messages: [{ role: "user", content: "SCENARIO_6_ABORT" }] },
				{ sessionId, cwd: workDir, signal: abortController.signal },
			);

			let abortedAtMs = 0;
			const events1: AssistantMessageEvent[] = [];
			for await (const ev of stream1) {
				events1.push(ev);
				if (ev.type === "thinking_delta" && !abortController.signal.aborted) {
					abortedAtMs = Date.now();
					abortController.abort();
				}
			}
			const finishElapsedMs = Date.now() - abortedAtMs;
			const msg1 = await stream1.result();

			expect(abortedAtMs).toBeGreaterThan(0);
			expect(finishElapsedMs).toBeLessThan(1_000);
			const terminalErr = events1.find(e => e.type === "error");
			expect(terminalErr?.type === "error" ? terminalErr.reason : undefined).toBe("aborted");
			expect(msg1.stopReason).toBe("aborted");

			// Capture alive host PID before Turn 2
			const statsAfterAbort = stack.ext.hostPool.stats();
			expect(statsAfterAbort.aliveHosts).toBe(1);
			expect(statsAfterAbort.totalInFlight).toBe(0);
			const hostPid = statsAfterAbort.profiles[0]?.pid;
			expect(hostPid).toBeDefined();

			// Turn 2 on the SAME session reuses the exact same healthy ACP host PID!
			const stream2 = stack.provider.streamSimple(
				model,
				{ messages: [{ role: "user", content: "SCENARIO_6_RECOVERY" }] },
				{ sessionId, cwd: workDir },
			);
			const { message: msg2 } = await consumeStream(stream2);

			expect(msg2.stopReason).toBe("stop");
			expect(extractText(msg2)).toBe(`HOST_HEALTHY_AFTER_CANCEL|PID=${hostPid}`);

			// Confirm fake-agy genuinely received ACP session/cancel over stdio
			const trace = readTrace(traceFile);
			expect(trace.some(e => e.event === "session_cancel")).toBe(true);
			expect(trace.some(e => e.event === "abort_prompt_settled" && e.outcome === "cancelled")).toBe(true);
			expect(stack.ext.hostPool.stats().aliveHosts).toBe(1);
			expect(stack.ext.hostPool.stats().profiles[0]?.pid).toBe(hostPid);
			expect(stack.ext.hostPool.stats().totalInFlight).toBe(0);
		} finally {
			await stack.ext.shutdown();
		}
	});

	test("Scenario 7: Wave 2B full-stack diff approval+grants, declinableFormDialog, session_info_update, plan widget, /antigravity cmd, and session_clear -> session/close", async () => {
		const rootDir = fs.mkdtempSync(path.join(suiteTmpDir, "s7-"));
		const workDir = path.join(rootDir, "workspace");
		fs.mkdirSync(workDir, { recursive: true });
		const traceFile = path.join(rootDir, "trace.jsonl");
		const sessionsFile = path.join(rootDir, "fake-sessions.json");
		const sessionId = "omp-session-s7";

		const stack = buildRealFullStack({ rootDir, fakeAgyPath, traceFile, sessionsFile });
		try {
			const uiCtx = stack.host.createUiContext(workDir, sessionId, {
				approveAnswer: { grant: "target", always: true },
				declinableFormResult: { data: { channels: ["canary", "stable"] } },
			});
			await stack.host.emit("session_start", {}, uiCtx);

			const stream = stack.provider.streamSimple(
				makeModel("gemini-4-neon"),
				{ messages: [{ role: "user", content: "SCENARIO_7_WAVE2B" }] },
				{ sessionId, cwd: workDir, approvalMode: "default" },
			);
			const { message } = await consumeStream(stream);

			expect(message.stopReason).toBe("stop");
			expect(extractText(message)).toBe('W2B_OK perm=allow_always_w2b elicit=accept:["canary","stable"]');

			// Verify multi-hunk diff + grants reached ctx.ui.approve
			expect(stack.host.approveCalls).toHaveLength(1);
			expect(stack.host.approveCalls[0]?.full).toContain("--- a/src/core/demo.ts");
			expect(stack.host.approveCalls[0]?.grants?.map(g => g.scope)).toEqual(["target", "folder"]);

			// Verify declinableFormDialog received escaped HTML checkbox form
			expect(stack.host.formHtmlCalls).toHaveLength(1);
			expect(stack.host.formHtmlCalls[0]).toContain('type="checkbox"');

			// Verify session_info_update -> setSessionName, plan -> setWidget, workingStatus cleared
			expect(stack.host.sessionNames).toEqual(["Wave 2B Integration Session"]);
			expect(stack.host.widgets.some(w => w.key === PLAN_WIDGET_KEY && typeof w.content === "function")).toBe(true);
			expect(stack.host.workingMessages.at(-1)).toBeUndefined();

			// Verify /antigravity cmd dispatches announced command via pi.sendUserMessage
			const cmd = stack.host.commands.get("antigravity")!;
			await cmd.handler("cmd grill-me check architecture", uiCtx);
			expect(stack.host.sentUserMessages).toEqual(["/grill-me check architecture"]);

			// Verify session_clear closes live ACP session over real stdio (`session/close`) and clears plan widget
			await stack.host.emit("session_clear", {}, uiCtx);
			const trace = readTrace(traceFile);
			expect(trace.some(e => e.event === "session_close")).toBe(true);
			expect(stack.host.widgets.at(-1)).toEqual({ key: PLAN_WIDGET_KEY, content: undefined });
		} finally {
			await stack.ext.shutdown();
		}
	});
});
