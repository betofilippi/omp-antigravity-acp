/**
 * Zero-dependency loopback Streamable HTTP JSON-RPC 2.0 MCP server for
 * additive OMP tools (user extensions, custom tools, explicit opt-in helpers).
 *
 * Strictly enforces Google ToS §6(b): `agy`'s built-in coding tools ALWAYS stay
 * primary — `NATIVE_AGY_CORE_TOOLS` are unconditionally excluded from MCP exposure.
 */

import * as crypto from "node:crypto";
import { BRIDGE_DELEGATION_TOOLS } from "./capabilities.ts";
import {
	AGY_MCP_HARD_TIMEOUT_MS,
	BRIDGE_CLIENT_INFO,
	MAX_OUTBOUND_FRAME_BYTES,
	MCP_EARLY_ACK_DEFAULT_MS,
	MCP_EARLY_ACK_DELEGATION_MS,
	MCP_MAX_POLL_CYCLES,
	MCP_POLL_LONG_WAIT_MS,
	NATIVE_AGY_CORE_TOOLS,
	constantTimeEqual,
	generateBearerToken,
	redactSecrets,
	sanitizeMcpSchema,
} from "./compliance.ts";
import type { AcpMcpServerHttp, BridgeLogger, Clock, OmpToolSchema } from "./types.ts";

export const POLL_TOOL_NAME = "bridge_poll_result";

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2026-07-28"] as const;
export const DEFAULT_MCP_PROTOCOL_VERSION = "2025-11-25";

const ACCEPTED_PROTOCOL_VERSIONS: ReadonlySet<string> = new Set([
	"2025-03-26",
	"2025-06-18",
	"2025-11-25",
	"2026-07-28",
]);

const LOWER_NATIVE_CORE_TOOLS: ReadonlySet<string> = new Set(
	Array.from(NATIVE_AGY_CORE_TOOLS, name => name.toLowerCase()),
);

const LOWER_BRIDGE_DELEGATION_TOOLS: ReadonlySet<string> = new Set([
	...Array.from(BRIDGE_DELEGATION_TOOLS, name => name.toLowerCase()),
	"antigravity_browser",
]);

/**
 * Secondary harness-workflow tools that overlap `agy`'s native plan/todo flows
 * unless explicitly opted into via `allowExtraNames`.
 */
const OPT_IN_HARNESS_TOOLS: ReadonlySet<string> = new Set([
	"enter_plan_mode",
	"exit_plan_mode",
	"todo_write",
]);

const DELEGATION_TOOL_RE = /^(?:task|subagent|delegate|swarm|run_workflow|invoke_subagent)$|subagent|delegate/i;

const COMPLETED_POLL_TTL_MS = 10 * 60_000;
const DEFAULT_CLOCK: Clock = { now: () => Date.now() };
const DEFAULT_CANCELLED_REASON = "MCP tool call cancelled by client.";

export interface McpToolImage {
	data: string;
	mimeType: string;
}

export interface McpToolResult {
	text: string;
	images?: McpToolImage[];
	isError?: boolean;
}

export interface ParkedToolCall {
	callId: string;
	toolName: string;
	args: Record<string, unknown>;
	resolve(result: McpToolResult): void;
	/**
	 * Optional hook for hosts that queue parallel tool calls before dispatching
	 * them to OMP: call `deferEarlyAck()` synchronously inside `onToolCall` to
	 * defer the `earlyAckMs` countdown until `startEarlyAckTimer()` is invoked.
	 */
	deferEarlyAck?(): void;
	startEarlyAckTimer?(): void;
}

export interface McpBridgeOptions {
	serverName?: string;
	earlyAckMs?: number;
	delegationEarlyAckMs?: number;
	pollLongWaitMs?: number;
	maxPollCycles?: number;
	maxBodyBytes?: number;
	completedPollTtlMs?: number;
	clock?: Clock;
	onToolCall: (call: ParkedToolCall) => void;
	onToolCallCancelled?: (callId: string, reason?: string) => void;
	logger?: BridgeLogger;
}

interface SanitizedMcpTool {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

interface PendingCallRecord {
	callId: string;
	toolName: string;
	settled: boolean;
	result?: McpToolResult;
	pollCount: number;
	handedOffToPoll: boolean;
	completedAtMs?: number;
	requestKeys: Set<string>;
	deferred: PromiseWithResolvers<McpToolResult>;
}

type McpContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

interface JsonRpcRequest {
	jsonrpc?: unknown;
	id?: string | number | null;
	method?: unknown;
	params?: unknown;
}

function isCoreNativeTool(name: string): boolean {
	return NATIVE_AGY_CORE_TOOLS.has(name) || LOWER_NATIVE_CORE_TOOLS.has(name.toLowerCase());
}

function isBridgeDelegationTool(name: string): boolean {
	return BRIDGE_DELEGATION_TOOLS.has(name) || LOWER_BRIDGE_DELEGATION_TOOLS.has(name.toLowerCase());
}

function normalizeResultImages(images?: readonly McpToolImage[]): McpToolImage[] | undefined {
	if (!images || images.length === 0) return undefined;
	const out: McpToolImage[] = [];
	for (const img of images) {
		if (!img || typeof img.data !== "string" || img.data.length === 0) continue;
		const mimeType = typeof img.mimeType === "string" ? img.mimeType.trim() : "";
		if (!mimeType) continue;
		out.push({ data: img.data, mimeType });
	}
	return out.length > 0 ? out : undefined;
}

function formatMcpToolResultContent(result: McpToolResult): McpContentBlock[] {
	const content: McpContentBlock[] = [];
	const images = normalizeResultImages(result.images);
	if (result.text.length > 0 || !images) {
		content.push({ type: "text", text: result.text });
	}
	if (images) {
		for (const img of images) {
			content.push({
				type: "image",
				data: img.data,
				mimeType: img.mimeType,
			});
		}
	}
	return content;
}

function toRequestIdKey(requestId: unknown): string | undefined {
	if (typeof requestId === "number" && Number.isFinite(requestId)) {
		return `n:${requestId}`;
	}
	if (typeof requestId === "string" && requestId.length > 0) {
		return `s:${requestId}`;
	}
	return undefined;
}

/**
 * Filter an OMP tool list down to compliant additive tools only.
 *
 * `NATIVE_AGY_CORE_TOOLS`, `BRIDGE_DELEGATION_TOOLS` (including `antigravity_browser`),
 * and `POLL_TOOL_NAME` are unconditionally excluded so `agy`'s native coding tools
 * remain primary and never recurse regardless of `allowExtraNames`.
 */
export function filterAdditiveOmpTools(
	tools: readonly OmpToolSchema[],
	options?: { allowExtraNames?: ReadonlySet<string> },
): OmpToolSchema[] {
	const allowExtraLower = new Set<string>();
	if (options?.allowExtraNames) {
		for (const name of options.allowExtraNames) {
			allowExtraLower.add(name.trim().toLowerCase());
		}
	}

	const seen = new Set<string>();
	const filtered: OmpToolSchema[] = [];

	for (const tool of tools) {
		const trimmed = tool.name.trim();
		if (!trimmed) continue;
		const lower = trimmed.toLowerCase();

		if (trimmed === POLL_TOOL_NAME || lower === POLL_TOOL_NAME) continue;
		if (isCoreNativeTool(trimmed)) continue;
		if (isBridgeDelegationTool(trimmed)) continue;
		if (OPT_IN_HARNESS_TOOLS.has(lower) && !allowExtraLower.has(lower)) continue;
		if (seen.has(trimmed)) continue;

		seen.add(trimmed);
		filtered.push({
			name: trimmed,
			description: tool.description,
			parameters: tool.parameters,
		});
	}

	return filtered;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function buildPollToolDescriptor(): SanitizedMcpTool {
	return {
		name: POLL_TOOL_NAME,
		description:
			"Poll the completion result of a long-running host tool call that returned an early-ack call_id handle.",
		inputSchema: {
			type: "object",
			properties: {
				call_id: {
					type: "string",
					description: "The call_id handle returned by the early-ack response.",
				},
			},
			required: ["call_id"],
		},
	};
}

function waitWithTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
	const deferred = Promise.withResolvers<{ timedOut: false; value: T } | { timedOut: true }>();
	const timer = setTimeout(() => {
		deferred.resolve({ timedOut: true });
	}, Math.max(1, timeoutMs));
	timer.unref?.();

	promise.then(
		value => {
			clearTimeout(timer);
			deferred.resolve({ timedOut: false, value });
		},
		() => {
			clearTimeout(timer);
			deferred.resolve({ timedOut: true });
		},
	);

	return deferred.promise;
}

export class McpBridgeServer {
	readonly #serverName: string;
	readonly #earlyAckMs: number;
	readonly #delegationEarlyAckMs: number;
	readonly #pollLongWaitMs: number;
	readonly #maxPollCycles: number;
	readonly #maxBodyBytes: number;
	readonly #completedPollTtlMs: number;
	readonly #clock: Clock;
	readonly #onToolCall: (call: ParkedToolCall) => void;
	readonly #onToolCallCancelled?: (callId: string, reason?: string) => void;
	readonly #logger?: BridgeLogger;
	readonly #token: string;
	readonly #sessionId: string;

	#server: Bun.Server<undefined> | null = null;
	#url = "";
	#negotiatedProtocolVersion: string = DEFAULT_MCP_PROTOCOL_VERSION;
	#tools = new Map<string, SanitizedMcpTool>();
	#calls = new Map<string, PendingCallRecord>();
	#requestIdToCallId = new Map<string, string>();

	constructor(options: McpBridgeOptions) {
		this.#serverName = options.serverName ?? "omp-additive-tools";
		this.#earlyAckMs = options.earlyAckMs ?? MCP_EARLY_ACK_DEFAULT_MS;
		this.#delegationEarlyAckMs = options.delegationEarlyAckMs ?? MCP_EARLY_ACK_DELEGATION_MS;
		this.#pollLongWaitMs = options.pollLongWaitMs ?? MCP_POLL_LONG_WAIT_MS;
		this.#maxPollCycles = Math.max(1, options.maxPollCycles ?? MCP_MAX_POLL_CYCLES);
		this.#maxBodyBytes = Math.max(256, options.maxBodyBytes ?? MAX_OUTBOUND_FRAME_BYTES);
		this.#completedPollTtlMs = Math.max(1, options.completedPollTtlMs ?? COMPLETED_POLL_TTL_MS);
		this.#clock = options.clock ?? DEFAULT_CLOCK;
		this.#onToolCall = options.onToolCall;
		this.#onToolCallCancelled = options.onToolCallCancelled;
		this.#logger = options.logger;
		this.#token = generateBearerToken();
		this.#sessionId = crypto.randomUUID();
	}

	get pendingCount(): number {
		let count = 0;
		for (const record of this.#calls.values()) {
			if (!record.settled) count++;
		}
		return count;
	}

	get url(): string {
		return this.#url;
	}

	get token(): string {
		return this.#token;
	}

	async start(): Promise<void> {
		if (this.#server) return;

		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			// Bun defaults idleTimeout to 10s; raise to 255s so early-ack (20s/120s)
			// and bridge_poll_result long-polls (110s) stay open cleanly.
			idleTimeout: 255,
			fetch: req => this.#handleRequest(req),
		});

		this.#server = server;
		this.#url = `http://127.0.0.1:${server.port}/mcp`;
		this.#logger?.debug("MCP bridge server started", {
			serverName: this.#serverName,
			url: this.#url,
		});
	}

	async stop(): Promise<void> {
		this.cancelAllPending("MCP bridge server stopped.");
		this.#calls.clear();
		this.#requestIdToCallId.clear();

		const server = this.#server;
		this.#server = null;
		this.#url = "";
		if (server) {
			server.stop(true);
			this.#logger?.debug("MCP bridge server stopped", { serverName: this.#serverName });
		}
	}

	setTools(tools: readonly OmpToolSchema[]): void {
		const next = new Map<string, SanitizedMcpTool>();
		for (const tool of tools) {
			const trimmed = tool.name.trim();
			if (!trimmed) continue;
			if (trimmed === POLL_TOOL_NAME || trimmed.toLowerCase() === POLL_TOOL_NAME) continue;
			// Structural ToS §6(b) & anti-recursion barrier: never expose native agy coding builtins
			// or bridge delegation tools (`antigravity_browser`, `antigravity_inspect_media`, etc.).
			if (isCoreNativeTool(trimmed)) continue;
			if (isBridgeDelegationTool(trimmed)) continue;
			if (next.has(trimmed)) continue;

			next.set(trimmed, {
				name: trimmed,
				description: tool.description ?? "",
				inputSchema: sanitizeMcpSchema(tool.parameters),
			});
		}
		this.#tools = next;
	}

	getAcpServerSpec(): AcpMcpServerHttp {
		if (!this.#server || !this.#url) {
			throw new Error("McpBridgeServer must be started before calling getAcpServerSpec().");
		}
		return {
			type: "http",
			name: this.#serverName,
			url: this.#url,
			headers: [{ name: "Authorization", value: `Bearer ${this.#token}` }],
		};
	}

	resolveToolResult(callId: string, result: McpToolResult): boolean {
		const record = this.#calls.get(callId);
		if (!record || record.settled) return false;

		const images = normalizeResultImages(result.images);
		record.settled = true;
		record.result = {
			text: result.text,
			...(images ? { images } : {}),
			isError: Boolean(result.isError),
		};
		record.completedAtMs = this.#clock.now();
		record.deferred.resolve(record.result);

		if (!record.handedOffToPoll) {
			this.#deleteCallRecord(callId);
		}
		this.#pruneStaleCompletedCalls();
		return true;
	}

	cancelToolCall(callId: string, reason = DEFAULT_CANCELLED_REASON): boolean {
		const record = this.#calls.get(callId);
		if (!record || record.settled) return false;

		const safeReason = redactSecrets(reason.trim() || DEFAULT_CANCELLED_REASON);
		record.settled = true;
		record.result = { text: safeReason, isError: true };
		record.completedAtMs = this.#clock.now();
		this.#deleteCallRecord(callId);
		record.deferred.resolve(record.result);

		if (this.#onToolCallCancelled) {
			try {
				this.#onToolCallCancelled(callId, safeReason);
			} catch (error) {
				this.#logger?.warn("onToolCallCancelled callback threw", {
					callId,
					error: error instanceof Error ? redactSecrets(error.message) : String(error),
				});
			}
		}

		return true;
	}

	cancelAllPending(reason: string): void {
		const safeReason = redactSecrets(reason);
		for (const [callId, record] of this.#calls.entries()) {
			if (!record.settled) {
				record.settled = true;
				record.result = { text: safeReason, isError: true };
				record.completedAtMs = this.#clock.now();
				record.deferred.resolve(record.result);
			}
			this.#deleteCallRecord(callId);
		}
		this.#requestIdToCallId.clear();
	}

	#bindRequestToCall(requestId: string | number | null | undefined, record: PendingCallRecord): void {
		const key = toRequestIdKey(requestId);
		if (!key) return;
		this.#requestIdToCallId.set(key, record.callId);
		record.requestKeys.add(key);
	}

	#deleteCallRecord(callId: string): void {
		const record = this.#calls.get(callId);
		if (!record) return;
		for (const key of record.requestKeys) {
			if (this.#requestIdToCallId.get(key) === callId) {
				this.#requestIdToCallId.delete(key);
			}
		}
		record.requestKeys.clear();
		this.#calls.delete(callId);
	}

	#resolveCancelledCallId(params: Record<string, unknown>): string | undefined {
		const rawRequestId = params.requestId ?? params.request_id;
		const exactKey = toRequestIdKey(rawRequestId);
		if (exactKey) {
			const matched = this.#requestIdToCallId.get(exactKey);
			if (matched) return matched;
		}
		if (typeof rawRequestId === "string" && /^-?\d+$/.test(rawRequestId)) {
			const numericMatch = this.#requestIdToCallId.get(`n:${Number(rawRequestId)}`);
			if (numericMatch) return numericMatch;
		} else if (typeof rawRequestId === "number" && Number.isFinite(rawRequestId)) {
			const stringMatch = this.#requestIdToCallId.get(`s:${String(rawRequestId)}`);
			if (stringMatch) return stringMatch;
		}
		if (typeof rawRequestId === "string" && this.#calls.has(rawRequestId)) {
			return rawRequestId;
		}
		const explicitCallId =
			typeof params.callId === "string"
				? params.callId.trim()
				: typeof params.call_id === "string"
					? params.call_id.trim()
					: "";
		if (explicitCallId && this.#calls.has(explicitCallId)) {
			return explicitCallId;
		}
		return undefined;
	}

	#handleCancelledNotification(params: Record<string, unknown>): void {
		const callId = this.#resolveCancelledCallId(params);
		if (!callId) return;
		const rawReason =
			typeof params.reason === "string" && params.reason.trim().length > 0
				? params.reason.trim()
				: DEFAULT_CANCELLED_REASON;
		this.cancelToolCall(callId, rawReason);
	}

	#pruneStaleCompletedCalls(): void {
		const now = this.#clock.now();
		for (const [callId, record] of this.#calls.entries()) {
			if (
				record.settled &&
				record.completedAtMs !== undefined &&
				now - record.completedAtMs > this.#completedPollTtlMs
			) {
				this.#deleteCallRecord(callId);
			}
		}
	}

	async #readBoundedBodyText(req: Request): Promise<{ ok: true; text: string } | { ok: false }> {
		const contentLengthHeader = req.headers.get("content-length");
		if (contentLengthHeader !== null) {
			const declaredLength = Number(contentLengthHeader);
			if (Number.isFinite(declaredLength) && declaredLength > this.#maxBodyBytes) {
				return { ok: false };
			}
		}

		const body = req.body;
		if (!body) {
			const buf = await req.arrayBuffer();
			if (buf.byteLength > this.#maxBodyBytes) {
				return { ok: false };
			}
			return { ok: true, text: new TextDecoder().decode(buf) };
		}

		const reader = body.getReader();
		const chunks: Uint8Array[] = [];
		let totalBytes = 0;

		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value || value.byteLength === 0) continue;
				totalBytes += value.byteLength;
				if (totalBytes > this.#maxBodyBytes) {
					await reader.cancel().catch(() => {});
					return { ok: false };
				}
				chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}

		if (chunks.length === 0) {
			return { ok: true, text: "" };
		}
		if (chunks.length === 1 && chunks[0]) {
			return { ok: true, text: new TextDecoder().decode(chunks[0]) };
		}

		const merged = new Uint8Array(totalBytes);
		let offset = 0;
		for (const chunk of chunks) {
			merged.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return { ok: true, text: new TextDecoder().decode(merged) };
	}

	#isAuthorized(req: Request): boolean {
		const header = req.headers.get("authorization");
		if (!header) return false;
		const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
		if (!match?.[1]) return false;
		return constantTimeEqual(match[1], this.#token);
	}

	#resolveProtocolVersionHeader(req: Request, requestedInParams?: string): string {
		const candidate = requestedInParams ?? req.headers.get("mcp-protocol-version")?.trim();
		if (candidate && ACCEPTED_PROTOCOL_VERSIONS.has(candidate)) {
			this.#negotiatedProtocolVersion = candidate;
			return candidate;
		}
		return this.#negotiatedProtocolVersion;
	}

	#jsonResponse(body: unknown, status: number, protocolVersion: string): Response {
		return new Response(JSON.stringify(body), {
			status,
			headers: {
				"Content-Type": "application/json",
				"MCP-Protocol-Version": protocolVersion,
				"Mcp-Session-Id": this.#sessionId,
				"Cache-Control": "no-store",
			},
		});
	}

	async #handleRequest(req: Request): Promise<Response> {
		const parsedUrl = new URL(req.url);
		const pathname = parsedUrl.pathname;

		// OAuth protected-resource probe: return 404 cleanly so agy proceeds with Bearer auth.
		if (
			req.method === "GET" &&
			(pathname === "/.well-known/oauth-protected-resource" ||
				pathname.startsWith("/.well-known/oauth-protected-resource/"))
		) {
			return new Response(null, { status: 404 });
		}

		if (!this.#isAuthorized(req)) {
			return new Response(JSON.stringify({ error: "Unauthorized" }), {
				status: 401,
				headers: {
					"Content-Type": "application/json",
					"WWW-Authenticate": 'Bearer realm="omp-mcp-bridge"',
				},
			});
		}

		if (pathname !== "/mcp") {
			return new Response(JSON.stringify({ error: "Not Found" }), {
				status: 404,
				headers: { "Content-Type": "application/json" },
			});
		}

		const headerVersion = this.#resolveProtocolVersionHeader(req);

		if (req.method === "DELETE") {
			return new Response(null, {
				status: 204,
				headers: {
					"MCP-Protocol-Version": headerVersion,
					"Mcp-Session-Id": this.#sessionId,
				},
			});
		}

		if (req.method === "GET") {
			return new Response(null, {
				status: 405,
				headers: {
					Allow: "POST, DELETE",
					"MCP-Protocol-Version": headerVersion,
				},
			});
		}

		if (req.method !== "POST") {
			return new Response(null, {
				status: 405,
				headers: { Allow: "POST, DELETE" },
			});
		}

		const bodyRead = await this.#readBoundedBodyText(req);
		if (!bodyRead.ok) {
			return this.#jsonResponse(
				{
					jsonrpc: "2.0",
					id: null,
					error: {
						code: -32098,
						message: `Payload Too Large: request body exceeds ${this.#maxBodyBytes} byte limit.`,
					},
				},
				413,
				headerVersion,
			);
		}

		let payload: unknown;
		try {
			payload = JSON.parse(bodyRead.text) as unknown;
		} catch {
			return this.#jsonResponse(
				{
					jsonrpc: "2.0",
					id: null,
					error: { code: -32700, message: "Parse error: invalid JSON body." },
				},
				400,
				headerVersion,
			);
		}

		if (!isRecord(payload)) {
			return this.#jsonResponse(
				{
					jsonrpc: "2.0",
					id: null,
					error: { code: -32600, message: "Invalid Request: expected JSON-RPC object." },
				},
				400,
				headerVersion,
			);
		}

		return this.#handleJsonRpc(req, payload as JsonRpcRequest, headerVersion);
	}

	async #handleJsonRpc(req: Request, rpc: JsonRpcRequest, headerVersion: string): Promise<Response> {
		const id = rpc.id;
		const method = typeof rpc.method === "string" ? rpc.method : "";
		const params = isRecord(rpc.params) ? rpc.params : {};

		if (!method) {
			return this.#jsonResponse(
				{
					jsonrpc: "2.0",
					id: id ?? null,
					error: { code: -32600, message: "Invalid Request: missing method." },
				},
				400,
				headerVersion,
			);
		}

		switch (method) {
			case "initialize": {
				const requestedVersion =
					typeof params.protocolVersion === "string" ? params.protocolVersion.trim() : undefined;
				const negotiated = this.#resolveProtocolVersionHeader(req, requestedVersion);
				return this.#jsonResponse(
					{
						jsonrpc: "2.0",
						id: id ?? null,
						result: {
							protocolVersion: negotiated,
							capabilities: {
								tools: { listChanged: false },
							},
							serverInfo: {
								name: this.#serverName,
								version: BRIDGE_CLIENT_INFO.version,
							},
						},
					},
					200,
					negotiated,
				);
			}

			case "notifications/initialized": {
				if (id === undefined) {
					return new Response(null, {
						status: 202,
						headers: {
							"MCP-Protocol-Version": headerVersion,
							"Mcp-Session-Id": this.#sessionId,
						},
					});
				}
				return this.#jsonResponse({ jsonrpc: "2.0", id, result: {} }, 200, headerVersion);
			}

			case "notifications/cancelled": {
				this.#handleCancelledNotification(params);
				if (id === undefined) {
					return new Response(null, {
						status: 202,
						headers: {
							"MCP-Protocol-Version": headerVersion,
							"Mcp-Session-Id": this.#sessionId,
						},
					});
				}
				return this.#jsonResponse({ jsonrpc: "2.0", id, result: {} }, 200, headerVersion);
			}

			case "ping": {
				return this.#jsonResponse({ jsonrpc: "2.0", id: id ?? null, result: {} }, 200, headerVersion);
			}

			case "tools/list": {
				const exposed: SanitizedMcpTool[] = Array.from(this.#tools.values());
				if (exposed.length > 0) {
					exposed.push(buildPollToolDescriptor());
				}
				return this.#jsonResponse(
					{
						jsonrpc: "2.0",
						id: id ?? null,
						result: { tools: exposed },
					},
					200,
					headerVersion,
				);
			}

			case "tools/call": {
				const toolName = typeof params.name === "string" ? params.name.trim() : "";
				const rawArgs = isRecord(params.arguments) ? params.arguments : {};
				if (!toolName) {
					return this.#jsonResponse(
						{
							jsonrpc: "2.0",
							id: id ?? null,
							error: { code: -32602, message: "Invalid params: missing tool name." },
						},
						200,
						headerVersion,
					);
				}

				const result =
					toolName === POLL_TOOL_NAME
						? await this.#handlePollCall(rawArgs, id)
						: await this.#handleAdditiveToolCall(toolName, rawArgs, id);

				return this.#jsonResponse(
					{
						jsonrpc: "2.0",
						id: id ?? null,
						result: {
							content: formatMcpToolResultContent(result),
							isError: Boolean(result.isError),
						},
					},
					200,
					headerVersion,
				);
			}

			default: {
				if (id === undefined) {
					return new Response(null, {
						status: 202,
						headers: {
							"MCP-Protocol-Version": headerVersion,
							"Mcp-Session-Id": this.#sessionId,
						},
					});
				}
				return this.#jsonResponse(
					{
						jsonrpc: "2.0",
						id,
						error: { code: -32601, message: `Method not found: ${method}` },
					},
					200,
					headerVersion,
				);
			}
		}
	}

	async #handleAdditiveToolCall(
		toolName: string,
		args: Record<string, unknown>,
		requestId?: string | number | null,
	): Promise<McpToolResult> {
		this.#pruneStaleCompletedCalls();

		if (!this.#tools.has(toolName)) {
			return {
				text: `Unknown or disallowed MCP tool: "${toolName}".`,
				isError: true,
			};
		}

		const callId = `mcp_${crypto.randomUUID()}`;
		const record: PendingCallRecord = {
			callId,
			toolName,
			settled: false,
			pollCount: 0,
			handedOffToPoll: false,
			requestKeys: new Set<string>(),
			deferred: Promise.withResolvers<McpToolResult>(),
		};
		this.#calls.set(callId, record);
		this.#bindRequestToCall(requestId, record);

		let earlyAckDeferred = false;
		let earlyAckStarted = false;
		const earlyAckStartGate = Promise.withResolvers<void>();

		const parkedCall: ParkedToolCall = {
			callId,
			toolName,
			args,
			resolve: result => {
				this.resolveToolResult(callId, result);
			},
			deferEarlyAck: () => {
				if (!earlyAckStarted) {
					earlyAckDeferred = true;
				}
			},
			startEarlyAckTimer: () => {
				if (earlyAckStarted) return;
				earlyAckStarted = true;
				earlyAckDeferred = false;
				earlyAckStartGate.resolve();
			},
		};

		try {
			this.#onToolCall(parkedCall);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.resolveToolResult(callId, {
				text: `Host tool dispatch failed: ${redactSecrets(message)}`,
				isError: true,
			});
		}

		if (record.settled && record.result) {
			this.#deleteCallRecord(callId);
			return record.result;
		}

		const ackMs = DELEGATION_TOOL_RE.test(toolName) ? this.#delegationEarlyAckMs : this.#earlyAckMs;
		let waitMs = ackMs;

		if (earlyAckDeferred && !earlyAckStarted) {
			const queuedAtMs = this.#clock.now();
			const hardCeilingMs = Math.max(ackMs, AGY_MCP_HARD_TIMEOUT_MS - 10_000);
			const maxQueueWaitMs = Math.max(1, hardCeilingMs - ackMs);

			const queueRace = waitWithTimeout(
				Promise.race([
					record.deferred.promise.then(value => ({ kind: "resolved" as const, value })),
					earlyAckStartGate.promise.then(() => ({ kind: "dispatched" as const })),
				]),
				maxQueueWaitMs,
			);
			const queueOutcome = await queueRace;

			if (queueOutcome.timedOut) {
				record.handedOffToPoll = true;
				if (record.settled && record.result) {
					this.#deleteCallRecord(callId);
					return record.result;
				}
				return this.#buildEarlyAckResponse(callId, toolName);
			}

			if (queueOutcome.value.kind === "resolved") {
				this.#deleteCallRecord(callId);
				return queueOutcome.value.value;
			}

			if (record.settled && record.result) {
				this.#deleteCallRecord(callId);
				return record.result;
			}

			const elapsedMs = Math.max(0, this.#clock.now() - queuedAtMs);
			waitMs = Math.min(ackMs, Math.max(1, hardCeilingMs - elapsedMs));
		}

		const outcome = await waitWithTimeout(record.deferred.promise, waitMs);

		if (!outcome.timedOut) {
			this.#deleteCallRecord(callId);
			return outcome.value;
		}

		// Tool is still running at early-ack threshold: hand off to bridge_poll_result.
		record.handedOffToPoll = true;
		if (record.settled && record.result) {
			// Completed right at the timer boundary; return immediately.
			this.#deleteCallRecord(callId);
			return record.result;
		}

		return this.#buildEarlyAckResponse(callId, toolName);
	}

	#buildEarlyAckResponse(callId: string, toolName: string): McpToolResult {
		return {
			text: JSON.stringify({
				status: "running",
				call_id: callId,
				tool_name: toolName,
				poll_tool: POLL_TOOL_NAME,
				message: `Tool "${toolName}" is still running in the host harness. Call ${POLL_TOOL_NAME} with {"call_id": "${callId}"} to wait for its result.`,
			}),
			isError: false,
		};
	}

	async #handlePollCall(
		args: Record<string, unknown>,
		requestId?: string | number | null,
	): Promise<McpToolResult> {
		this.#pruneStaleCompletedCalls();

		const rawId = typeof args.call_id === "string" ? args.call_id : typeof args.callId === "string" ? args.callId : "";
		const callId = rawId.trim();
		if (!callId) {
			return {
				text: `Missing required parameter "call_id" for ${POLL_TOOL_NAME}.`,
				isError: true,
			};
		}

		const record = this.#calls.get(callId);
		if (!record) {
			return {
				text: `Unknown or expired call_id "${callId}".`,
				isError: true,
			};
		}

		if (record.settled && record.result) {
			this.#deleteCallRecord(callId);
			return record.result;
		}

		this.#bindRequestToCall(requestId, record);
		record.pollCount += 1;
		const outcome = await waitWithTimeout(record.deferred.promise, this.#pollLongWaitMs);
		if (!outcome.timedOut) {
			this.#deleteCallRecord(callId);
			return outcome.value;
		}

		if (record.settled && record.result) {
			this.#deleteCallRecord(callId);
			return record.result;
		}

		if (record.pollCount >= this.#maxPollCycles) {
			return {
				text: JSON.stringify({
					status: "handoff_turn_end",
					call_id: callId,
					tool_name: record.toolName,
					poll_cycle: record.pollCount,
					max_poll_cycles: this.#maxPollCycles,
					message: `Tool "${record.toolName}" is still running after ${record.pollCount} poll cycles. End this turn cleanly and let the host harness resume once the operation finishes.`,
				}),
				isError: false,
			};
		}

		return {
			text: JSON.stringify({
				status: "running",
				call_id: callId,
				tool_name: record.toolName,
				poll_cycle: record.pollCount,
				max_poll_cycles: this.#maxPollCycles,
				poll_tool: POLL_TOOL_NAME,
				message: `Tool "${record.toolName}" is still running (poll ${record.pollCount}/${this.#maxPollCycles}). Call ${POLL_TOOL_NAME} with {"call_id": "${callId}"} to continue waiting.`,
			}),
			isError: false,
		};
	}
}
