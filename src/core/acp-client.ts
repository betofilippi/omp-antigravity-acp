/**
 * Zero-dependency JSON-RPC 2.0 ACP v1 stdio client for unmodified `agy acp`.
 *
 * Enforces Google Antigravity ToS §6 structural invariants prior to spawn:
 * - Rejects forbidden flags (`--agent`, `--override_user_agent_name`, etc.).
 * - Requires honest `clientInfo` on ACP `initialize`.
 * - Forces `AGY_CLI_DISABLE_AUTO_UPDATE=true` in spawned environments.
 * - Guards inbound stdout lines at 32 MiB (`MAX_STDOUT_FRAME_BYTES`) and
 *   outbound JSON-RPC frames at 3 MiB (`MAX_OUTBOUND_FRAME_BYTES`).
 * - Resilient to non-JSON stdout noise (Chromium/Electron logs, ANSI lines).
 */

import {
	AGY_DISABLE_AUTO_UPDATE_ENV_KEY,
	AGY_DISABLE_AUTO_UPDATE_ENV_VALUE,
	BRIDGE_CLIENT_INFO,
	MAX_OUTBOUND_FRAME_BYTES,
	MAX_STDOUT_FRAME_BYTES,
	assertCompliantAgyArgs,
	assertHonestClientInfo,
	redactSecrets,
} from "./compliance.ts";
import { ProcessRegistry, defaultProcessRegistry } from "./process-cleanup.ts";
import type {
	AcpAuthMethod,
	AcpAuthMethodId,
	AcpAvailableCommand,
	AcpClientInfo,
	AcpConfigOption,
	AcpConfigOptionValue,
	AcpElicitationRequest,
	AcpElicitationResponse,
	AcpInitializeResult,
	AcpMcpServerSpec,
	AcpPermissionOption,
	AcpPermissionRequest,
	AcpPermissionResponse,
	AcpPromptContentBlock,
	AcpPromptResult,
	AcpSessionInfo,
	AcpSessionUpdate,
	AcpTurnUsage,
	AgyClientMeta,
	AgyTierInfo,
	BridgeLogger,
} from "./types.ts";

export const ACP_PROTOCOL_VERSION = 1;

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_CANCEL_GRACE_MS = 5_000;
const DEFAULT_CLOSE_FORCE_KILL_MS = 3_000;
const DEFAULT_STDOUT_DRAIN_ON_EXIT_MS = 250;

export interface AcpSessionHandlers {
	onSessionUpdate?: (update: AcpSessionUpdate) => void;
	onPermissionRequest?: (
		req: AcpPermissionRequest,
		options?: { signal?: AbortSignal },
	) => Promise<AcpPermissionResponse>;
	onElicitationRequest?: (
		req: AcpElicitationRequest,
		options?: { signal?: AbortSignal },
	) => Promise<AcpElicitationResponse>;
}

export interface AcpClientOptions {
	binaryPath: string;
	args?: string[];
	cwd: string;
	env: Record<string, string | undefined>;
	clientInfo?: AcpClientInfo;
	logger?: BridgeLogger;
	processRegistry?: ProcessRegistry;
	onSessionUpdate?: (update: AcpSessionUpdate) => void;
	onPermissionRequest?: (
		req: AcpPermissionRequest,
		options?: { signal?: AbortSignal },
	) => Promise<AcpPermissionResponse>;
	onElicitationRequest?: (
		req: AcpElicitationRequest,
		options?: { signal?: AbortSignal },
	) => Promise<AcpElicitationResponse>;
	onExit?: (code: number | null) => void;
	requestTimeoutMs?: number;
	/** Optional grace period after sending `session/cancel` before rejecting a hung prompt. */
	cancelGraceMs?: number;
}

export interface AcpSessionNewParams {
	cwd: string;
	mcpServers?: AcpMcpServerSpec[];
	additionalDirectories?: string[];
	_meta?: Record<string, unknown>;
}

export interface AcpSessionLoadParams {
	sessionId: string;
	cwd: string;
	mcpServers?: AcpMcpServerSpec[];
	additionalDirectories?: string[];
	_meta?: Record<string, unknown>;
}

export interface AcpSessionResumeParams {
	sessionId: string;
	cwd: string;
	mcpServers?: AcpMcpServerSpec[];
	additionalDirectories?: string[];
	_meta?: Record<string, unknown>;
}

export interface AcpSessionSetConfigOptionParams {
	sessionId: string;
	configId: string;
	value: string | boolean;
}

export interface AcpSessionSetModeParams {
	sessionId: string;
	modeId: string;
}

export interface AcpSessionPromptParams {
	sessionId: string;
	prompt: AcpPromptContentBlock[];
	signal?: AbortSignal;
	_meta?: Record<string, unknown>;
}

export interface AcpSessionListParams {
	cwd?: string;
	cursor?: string;
	additionalDirectories?: string[];
}

export interface AcpSessionListEntry {
	sessionId: string;
	cwd?: string;
	title?: string;
	updatedAt?: string;
}

export interface AcpSessionListResult {
	sessions: AcpSessionListEntry[];
	nextCursor?: string;
}

/** Structured JSON-RPC 2.0 / ACP transport error. */
export class AcpRpcError extends Error {
	readonly code: number;
	readonly data?: unknown;
	readonly method?: string;

	constructor(message: string, code: number, data?: unknown, method?: string) {
		super(message);
		this.name = "AcpRpcError";
		this.code = code;
		this.data = data;
		this.method = method;
	}
}

interface PendingRpc {
	method: string;
	resolve: (value: unknown) => void;
	reject: (reason: Error) => void;
	timer?: Timer;
}

function createAbortError(message: string): Error {
	const err = new Error(message);
	err.name = "AbortError";
	return err;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function concatUint8Arrays(chunks: readonly Uint8Array[], tail: Uint8Array): Uint8Array {
	let total = tail.byteLength;
	for (const chunk of chunks) total += chunk.byteLength;
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	if (tail.byteLength > 0) {
		merged.set(tail, offset);
	}
	return merged;
}

function normalizeLocations(raw: unknown): Array<{ path: string; line?: number }> | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: Array<{ path: string; line?: number }> = [];
	for (const item of raw) {
		if (!isRecord(item)) continue;
		const path = asString(item.path) ?? asString(item.uri);
		if (!path) continue;
		const line = asFiniteNumber(item.line);
		out.push(line !== undefined ? { path, line } : { path });
	}
	return out.length > 0 ? out : undefined;
}

function normalizeConfigOptions(raw: unknown): AcpConfigOption[] {
	if (!Array.isArray(raw)) return [];
	const out: AcpConfigOption[] = [];
	for (const item of raw) {
		if (!isRecord(item)) continue;
		const id = asString(item.id) ?? asString(item.configId) ?? asString(item.config_id);
		if (!id) continue;
		const rawCurrent = item.currentValue ?? item.current_value;
		const currentValue =
			typeof rawCurrent === "string"
				? rawCurrent
				: typeof rawCurrent === "boolean"
					? String(rawCurrent)
					: undefined;
		const rawOptions = item.options ?? item.values;
		let options: AcpConfigOptionValue[] | undefined;
		if (Array.isArray(rawOptions)) {
			const parsedOptions: AcpConfigOptionValue[] = [];
			for (const opt of rawOptions) {
				if (typeof opt === "string") {
					parsedOptions.push({ value: opt });
					continue;
				}
				if (!isRecord(opt)) continue;
				const val = asString(opt.value) ?? asString(opt.id);
				if (val === undefined) continue;
				const entry: AcpConfigOptionValue = { value: val };
				const name = asString(opt.name);
				if (name !== undefined) entry.name = name;
				const description = asString(opt.description);
				if (description !== undefined) entry.description = description;
				parsedOptions.push(entry);
			}
			if (parsedOptions.length > 0) options = parsedOptions;
		}
		const normalized: AcpConfigOption = { id };
		const name = asString(item.name);
		if (name !== undefined) normalized.name = name;
		const type = asString(item.type);
		if (type !== undefined) normalized.type = type;
		const category = asString(item.category);
		if (category !== undefined) normalized.category = category;
		if (currentValue !== undefined) normalized.currentValue = currentValue;
		if (options !== undefined) normalized.options = options;
		out.push(normalized);
	}
	return out;
}

function normalizeModes(raw: unknown): AcpSessionInfo["modes"] {
	if (!isRecord(raw)) return undefined;
	const currentModeId = asString(raw.currentModeId) ?? asString(raw.current_mode_id);
	const rawAvailable = raw.availableModes ?? raw.available_modes;
	let availableModes: Array<{ id: string; name?: string; description?: string }> | undefined;
	if (Array.isArray(rawAvailable)) {
		const parsed: Array<{ id: string; name?: string; description?: string }> = [];
		for (const item of rawAvailable) {
			if (!isRecord(item)) continue;
			const id = asString(item.id) ?? asString(item.modeId) ?? asString(item.mode_id);
			if (!id) continue;
			const entry: { id: string; name?: string; description?: string } = { id };
			const name = asString(item.name);
			if (name !== undefined) entry.name = name;
			const description = asString(item.description);
			if (description !== undefined) entry.description = description;
			parsed.push(entry);
		}
		availableModes = parsed;
	}
	if (currentModeId === undefined && availableModes === undefined) return undefined;
	return { currentModeId, availableModes };
}

function parseAgyTierInfo(rawMeta: unknown): AgyTierInfo | undefined {
	if (!isRecord(rawMeta)) return undefined;
	const agy = isRecord(rawMeta.antigravity) ? rawMeta.antigravity : undefined;
	const rawTier = agy?.tier ?? rawMeta.tier;
	if (typeof rawTier === "string") {
		const trimmed = rawTier.trim();
		if (!trimmed) return undefined;
		return { id: trimmed, name: trimmed, raw: trimmed };
	}
	if (isRecord(rawTier)) {
		const id =
			asString(rawTier.id) ??
			asString(rawTier.tierId) ??
			asString(rawTier.tier_id) ??
			asString(rawTier.slug);
		const name =
			asString(rawTier.name) ??
			asString(rawTier.label) ??
			asString(rawTier.displayName) ??
			asString(rawTier.display_name);
		const upgradeUri = asString(rawTier.upgradeUri) ?? asString(rawTier.upgrade_uri);
		if (id === undefined && name === undefined && upgradeUri === undefined && Object.keys(rawTier).length === 0) {
			return undefined;
		}
		return {
			...(id !== undefined ? { id } : {}),
			...(name !== undefined ? { name } : {}),
			...(upgradeUri !== undefined ? { upgradeUri } : {}),
			raw: { ...rawTier },
		};
	}
	return undefined;
}

function buildReadOnlyClientMeta(tier: AgyTierInfo | undefined): AgyClientMeta | undefined {
	if (!tier) return undefined;
	return { antigravity: { tier } };
}

function assertCompliantOutboundMeta(meta: Record<string, unknown> | undefined): void {
	if (!meta) return;
	const agy = meta.antigravity;
	if (isRecord(agy) && (agy.systemPrompt !== undefined || agy.system_prompt !== undefined)) {
		throw new Error(
			'Compliance violation blocked: outbound "_meta.antigravity.systemPrompt" is disallowed under Google ToS §6 policy.',
		);
	}
}

function normalizeAvailableCommands(raw: unknown): AcpAvailableCommand[] {
	if (!Array.isArray(raw)) return [];
	const out: AcpAvailableCommand[] = [];
	for (const item of raw) {
		if (!isRecord(item)) continue;
		const name = asString(item.name)?.trim();
		if (!name) continue;
		const description = asString(item.description);
		let input: { hint?: string } | undefined;
		if (isRecord(item.input)) {
			const hint = asString(item.input.hint);
			input = hint !== undefined ? { hint } : {};
		}
		out.push({
			name,
			...(description !== undefined ? { description } : {}),
			...(input !== undefined ? { input } : {}),
		});
	}
	return out;
}

function normalizeSessionInfo(raw: unknown, fallbackSessionId?: string): AcpSessionInfo {
	const rec = isRecord(raw) ? raw : {};
	const sessionId = asString(rec.sessionId) ?? asString(rec.session_id) ?? fallbackSessionId ?? "";
	const rawConfig = rec.configOptions ?? rec.config_options;
	const configOptions = rawConfig !== undefined ? normalizeConfigOptions(rawConfig) : undefined;
	const modes = normalizeModes(rec.modes);
	const tier = parseAgyTierInfo(rec._meta);
	const meta = buildReadOnlyClientMeta(tier);
	return {
		sessionId,
		...(configOptions !== undefined ? { configOptions } : {}),
		...(modes !== undefined ? { modes } : {}),
		...(tier !== undefined ? { tier } : {}),
		...(meta !== undefined ? { _meta: meta } : {}),
	};
}

function normalizeInitializeResult(raw: unknown): AcpInitializeResult {
	const rec = isRecord(raw) ? raw : {};
	const protocolVersion =
		asFiniteNumber(rec.protocolVersion) ?? asFiniteNumber(rec.protocol_version) ?? ACP_PROTOCOL_VERSION;
	const rawAgentInfo = rec.agentInfo ?? rec.agent_info;
	let agentInfo: AcpInitializeResult["agentInfo"];
	if (isRecord(rawAgentInfo)) {
		const name = asString(rawAgentInfo.name);
		if (name) {
			const version = asString(rawAgentInfo.version);
			agentInfo = version !== undefined ? { name, version } : { name };
		}
	}
	const rawCapabilities = rec.agentCapabilities ?? rec.agent_capabilities;
	const agentCapabilities = isRecord(rawCapabilities) ? rawCapabilities : undefined;
	const rawAuth = rec.authMethods ?? rec.auth_methods;
	let authMethods: AcpAuthMethod[] | undefined;
	if (Array.isArray(rawAuth)) {
		const parsed: AcpAuthMethod[] = [];
		for (const item of rawAuth) {
			if (!isRecord(item)) continue;
			const id = asString(item.id);
			if (!id) continue;
			const name = asString(item.name) ?? id;
			const description = asString(item.description);
			parsed.push(description !== undefined ? { id, name, description } : { id, name });
		}
		authMethods = parsed;
	}
	const tier = parseAgyTierInfo(rec._meta) ?? parseAgyTierInfo(agentCapabilities?._meta);
	const meta = buildReadOnlyClientMeta(tier);
	return {
		protocolVersion,
		...(agentInfo ? { agentInfo } : {}),
		...(agentCapabilities ? { agentCapabilities } : {}),
		...(authMethods ? { authMethods } : {}),
		...(tier !== undefined ? { tier } : {}),
		...(meta !== undefined ? { _meta: meta } : {}),
	};
}

function normalizeTurnUsage(raw: unknown): AcpTurnUsage | undefined {
	if (!isRecord(raw)) return undefined;
	const inputTokens = asFiniteNumber(raw.inputTokens) ?? asFiniteNumber(raw.input_tokens) ?? 0;
	const outputTokens = asFiniteNumber(raw.outputTokens) ?? asFiniteNumber(raw.output_tokens) ?? 0;
	const cachedReadTokens =
		asFiniteNumber(raw.cachedReadTokens) ??
		asFiniteNumber(raw.cached_read_tokens) ??
		asFiniteNumber(raw.cacheReadTokens) ??
		asFiniteNumber(raw.cache_read_tokens);
	const cachedWriteTokens =
		asFiniteNumber(raw.cachedWriteTokens) ??
		asFiniteNumber(raw.cached_write_tokens) ??
		asFiniteNumber(raw.cacheWriteTokens) ??
		asFiniteNumber(raw.cache_write_tokens);
	const thoughtTokens =
		asFiniteNumber(raw.thoughtTokens) ??
		asFiniteNumber(raw.thought_tokens) ??
		asFiniteNumber(raw.thinkingTokens) ??
		asFiniteNumber(raw.thinking_tokens);
	const totalTokens = asFiniteNumber(raw.totalTokens) ?? asFiniteNumber(raw.total_tokens);
	return {
		inputTokens,
		outputTokens,
		...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
		...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
		...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
		...(totalTokens !== undefined ? { totalTokens } : {}),
	};
}

function extractTextFromContent(rawContent: unknown): string {
	if (typeof rawContent === "string") return rawContent;
	if (isRecord(rawContent)) {
		const directText = asString(rawContent.text);
		if (directText !== undefined) return directText;
		if (isRecord(rawContent.content)) {
			const nested = asString(rawContent.content.text);
			if (nested !== undefined) return nested;
		}
		return "";
	}
	if (Array.isArray(rawContent)) {
		const parts: string[] = [];
		for (const item of rawContent) {
			const text = extractTextFromContent(item);
			if (text) parts.push(text);
		}
		return parts.join("");
	}
	return "";
}

function formatDiffBlock(path: string, oldText: string | undefined, newText: string): string {
	const lines: string[] = [`--- a/${path}`, `+++ b/${path}`];
	if (oldText !== undefined && oldText.length > 0) {
		for (const line of oldText.split("\n")) {
			lines.push(`-${line}`);
		}
	}
	if (newText.length > 0) {
		for (const line of newText.split("\n")) {
			lines.push(`+${line}`);
		}
	}
	return lines.join("\n");
}

/**
 * Defensively parse an ACP `session/update` notification payload into the
 * canonical `AcpSessionUpdate` union (accepts both camelCase and snake_case).
 */
export function parseAcpSessionUpdate(params: unknown): AcpSessionUpdate | null {
	if (!isRecord(params)) return null;
	const sessionId = asString(params.sessionId) ?? asString(params.session_id) ?? "";
	const updateObj = isRecord(params.update) ? params.update : params;
	const rawType =
		asString(updateObj.sessionUpdate) ??
		asString(updateObj.session_update) ??
		asString(updateObj.type) ??
		asString(updateObj.kind) ??
		"";
	if (!rawType) return null;

	switch (rawType) {
		case "agent_message_chunk": {
			const text =
				extractTextFromContent(updateObj.content) ||
				asString(updateObj.text) ||
				asString(updateObj.delta) ||
				"";
			return { kind: "agent_message_chunk", sessionId, text };
		}
		case "agent_thought_chunk": {
			const text =
				extractTextFromContent(updateObj.content) ||
				asString(updateObj.text) ||
				asString(updateObj.delta) ||
				"";
			return { kind: "agent_thought_chunk", sessionId, text };
		}
		case "tool_call": {
			const toolCallId =
				asString(updateObj.toolCallId) ?? asString(updateObj.tool_call_id) ?? asString(updateObj.id) ?? "";
			const title = asString(updateObj.title) ?? asString(updateObj.name) ?? "tool";
			const toolKind =
				asString(updateObj.kind) ?? asString(updateObj.toolKind) ?? asString(updateObj.tool_kind);
			const status = asString(updateObj.status);
			const rawInputCandidate = updateObj.rawInput ?? updateObj.raw_input ?? updateObj.input;
			const rawInput = isRecord(rawInputCandidate) ? rawInputCandidate : undefined;
			const locations = normalizeLocations(updateObj.locations);
			return {
				kind: "tool_call",
				sessionId,
				toolCallId,
				title,
				...(toolKind !== undefined ? { toolKind } : {}),
				...(status !== undefined ? { status } : {}),
				...(rawInput !== undefined ? { rawInput } : {}),
				...(locations !== undefined ? { locations } : {}),
			};
		}
		case "tool_call_update": {
			const toolCallId =
				asString(updateObj.toolCallId) ?? asString(updateObj.tool_call_id) ?? asString(updateObj.id) ?? "";
			const title = asString(updateObj.title) ?? asString(updateObj.name);
			const status = asString(updateObj.status);
			const rawOutput = updateObj.rawOutput ?? updateObj.raw_output;
			const locations = normalizeLocations(updateObj.locations) ?? [];
			const seenPaths = new Set(locations.map(loc => loc.path));

			let output = asString(updateObj.output);
			let diff = asString(updateObj.diff);

			if (Array.isArray(updateObj.content)) {
				const outputParts: string[] = [];
				const diffParts: string[] = [];
				for (const item of updateObj.content) {
					if (!isRecord(item)) continue;
					const itemType = asString(item.type);
					if (itemType === "diff") {
						const rawPath = asString(item.path);
						const diffPath = rawPath && rawPath.trim().length > 0 ? rawPath : "file";
						const oldText = asString(item.oldText) ?? asString(item.old_text);
						const newText = asString(item.newText) ?? asString(item.new_text);
						const inlineDiff = asString(item.diff);
						if (Array.isArray(item.hunks) && item.hunks.length > 0) {
							for (const hunk of item.hunks) {
								if (!isRecord(hunk)) continue;
								const hunkOld = asString(hunk.oldText) ?? asString(hunk.old_text);
								const hunkNew = asString(hunk.newText) ?? asString(hunk.new_text) ?? "";
								diffParts.push(formatDiffBlock(diffPath, hunkOld, hunkNew));
							}
						} else if (inlineDiff !== undefined && oldText === undefined && newText === undefined) {
							diffParts.push(inlineDiff);
						} else {
							diffParts.push(formatDiffBlock(diffPath, oldText, newText ?? ""));
						}
						if (rawPath && rawPath.trim().length > 0 && !seenPaths.has(rawPath)) {
							seenPaths.add(rawPath);
							locations.push({ path: rawPath });
						}
					} else if (itemType === "content") {
						const text = extractTextFromContent(item.content);
						if (text) outputParts.push(text);
					} else if (itemType === "text") {
						const text = asString(item.text);
						if (text) outputParts.push(text);
					}
				}
				if (outputParts.length > 0) {
					const joinedOutput = outputParts.join("\n");
					output = output === undefined ? joinedOutput : `${output}\n${joinedOutput}`;
				}
				if (diffParts.length > 0) {
					const joinedDiff = diffParts.join("\n\n");
					diff = diff === undefined ? joinedDiff : `${diff}\n\n${joinedDiff}`;
				}
			}

			return {
				kind: "tool_call_update",
				sessionId,
				toolCallId,
				...(title !== undefined ? { title } : {}),
				...(status !== undefined ? { status } : {}),
				...(output !== undefined ? { output } : {}),
				...(diff !== undefined ? { diff } : {}),
				...(rawOutput !== undefined ? { rawOutput } : {}),
				...(locations.length > 0 ? { locations } : {}),
			};
		}
		case "usage_update": {
			const used =
				asFiniteNumber(updateObj.used) ??
				asFiniteNumber(updateObj.usedTokens) ??
				asFiniteNumber(updateObj.used_tokens) ??
				asFiniteNumber(updateObj.contextUsed) ??
				asFiniteNumber(updateObj.context_used) ??
				0;
			const size =
				asFiniteNumber(updateObj.size) ??
				asFiniteNumber(updateObj.maxTokens) ??
				asFiniteNumber(updateObj.max_tokens) ??
				asFiniteNumber(updateObj.contextSize) ??
				asFiniteNumber(updateObj.context_size);
			return {
				kind: "usage_update",
				sessionId,
				used,
				...(size !== undefined ? { size } : {}),
			};
		}
		case "config_option_update": {
			const configOptions = normalizeConfigOptions(
				updateObj.configOptions ?? updateObj.config_options,
			);
			return { kind: "config_option_update", sessionId, configOptions };
		}
		case "current_mode_update": {
			const currentModeId =
				asString(updateObj.currentModeId) ??
				asString(updateObj.current_mode_id) ??
				asString(updateObj.modeId) ??
				asString(updateObj.mode_id) ??
				"";
			return { kind: "current_mode_update", sessionId, currentModeId };
		}
		case "session_info_update": {
			const title = asString(updateObj.title);
			const updatedAt = asString(updateObj.updatedAt) ?? asString(updateObj.updated_at);
			return {
				kind: "session_info_update",
				sessionId,
				...(title !== undefined ? { title } : {}),
				...(updatedAt !== undefined ? { updatedAt } : {}),
			};
		}
		case "available_commands_update": {
			const commands = normalizeAvailableCommands(
				updateObj.availableCommands ?? updateObj.available_commands ?? updateObj.commands,
			);
			return { kind: "available_commands_update", sessionId, commands };
		}
		case "plan": {
			const rawEntries = updateObj.entries;
			const entries: Array<{ content: string; status?: string }> = [];
			if (Array.isArray(rawEntries)) {
				for (const item of rawEntries) {
					if (!isRecord(item)) continue;
					const content = asString(item.content) ?? asString(item.title) ?? asString(item.text);
					if (content === undefined) continue;
					const status = asString(item.status);
					entries.push(status !== undefined ? { content, status } : { content });
				}
			}
			return { kind: "plan", sessionId, entries };
		}
		default:
			return { kind: "unknown", sessionId, rawType };
	}
}

function parsePermissionRequest(params: unknown): AcpPermissionRequest {
	const rec = isRecord(params) ? params : {};
	const sessionId = asString(rec.sessionId) ?? asString(rec.session_id) ?? "";
	const rawToolCall = rec.toolCall ?? rec.tool_call;
	let toolCall: AcpPermissionRequest["toolCall"];
	if (isRecord(rawToolCall)) {
		const toolCallId =
			asString(rawToolCall.toolCallId) ?? asString(rawToolCall.tool_call_id) ?? asString(rawToolCall.id);
		const title = asString(rawToolCall.title) ?? asString(rawToolCall.name);
		const kind = asString(rawToolCall.kind) ?? asString(rawToolCall.toolKind) ?? asString(rawToolCall.tool_kind);
		const rawInputCandidate = rawToolCall.rawInput ?? rawToolCall.raw_input ?? rawToolCall.input;
		const rawInput = isRecord(rawInputCandidate) ? rawInputCandidate : undefined;
		const locations = normalizeLocations(rawToolCall.locations);
		const content = Array.isArray(rawToolCall.content) ? rawToolCall.content : undefined;
		toolCall = {
			...(toolCallId !== undefined ? { toolCallId } : {}),
			...(title !== undefined ? { title } : {}),
			...(kind !== undefined ? { kind } : {}),
			...(rawInput !== undefined ? { rawInput } : {}),
			...(locations !== undefined ? { locations } : {}),
			...(content !== undefined ? { content } : {}),
		};
	}

	const options: AcpPermissionOption[] = [];
	if (Array.isArray(rec.options)) {
		for (const opt of rec.options) {
			if (!isRecord(opt)) continue;
			const optionId = asString(opt.optionId) ?? asString(opt.option_id) ?? asString(opt.id);
			if (!optionId) continue;
			const name = asString(opt.name) ?? optionId;
			const kind = asString(opt.kind) ?? "allow_once";
			options.push({ optionId, name, kind });
		}
	}

	return {
		sessionId,
		...(toolCall ? { toolCall } : {}),
		options,
	};
}

function parseElicitationRequest(params: unknown): AcpElicitationRequest {
	const rec = isRecord(params) ? params : {};
	const sessionId = asString(rec.sessionId) ?? asString(rec.session_id);
	const message = asString(rec.message) ?? "";
	const rawMode = asString(rec.mode);
	const mode = rawMode === "form" || rawMode === "url" ? rawMode : undefined;
	const rawSchema = rec.requestedSchema ?? rec.requested_schema;
	const requestedSchema = isRecord(rawSchema) ? rawSchema : undefined;
	const url = asString(rec.url);
	return {
		...(sessionId !== undefined ? { sessionId } : {}),
		message,
		...(mode !== undefined ? { mode } : {}),
		...(requestedSchema !== undefined ? { requestedSchema } : {}),
		...(url !== undefined ? { url } : {}),
	};
}

/**
 * JSON-RPC 2.0 ACP v1 stdio client managing one detached `agy acp` subprocess.
 */
export class AcpClient {
	#options: AcpClientOptions;
	#processRegistry: ProcessRegistry;
	#logger?: BridgeLogger;
	#requestTimeoutMs: number;
	#cancelGraceMs: number;

	#proc?: Bun.Subprocess<"pipe", "pipe", "pipe">;
	#pid?: number;
	#alive = false;
	#closing = false;
	#closePromise?: Promise<void>;
	#stdoutReadPromise?: Promise<void>;
	#exitNotified = false;
	#initializeResult?: AcpInitializeResult;
	#tierInfo?: AgyTierInfo;

	#nextId = 1;
	#pending = new Map<number, PendingRpc>();
	#inboundControllers = new Map<string, AbortController>();
	#sessionHandlers = new Map<string, AcpSessionHandlers>();
	#writeTail: Promise<void> = Promise.resolve();

	constructor(options: AcpClientOptions) {
		this.#options = options;
		this.#processRegistry = options.processRegistry ?? defaultProcessRegistry;
		this.#logger = options.logger;
		this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		this.#cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
	}

	get alive(): boolean {
		return this.#alive && !this.#closing;
	}

	get pid(): number | undefined {
		return this.#pid;
	}

	get initializeResult(): AcpInitializeResult | undefined {
		return this.#initializeResult;
	}

	get tierInfo(): AgyTierInfo | undefined {
		return this.#tierInfo;
	}

	/**
	 * Register per-session callbacks keyed by `agySessionId` (enables safe
	 * concurrent multiplexing of multiple OMP sessions on one long-lived host).
	 */
	subscribeSession(agySessionId: string, handlers: AcpSessionHandlers): () => void {
		this.#sessionHandlers.set(agySessionId, handlers);
		return () => {
			if (this.#sessionHandlers.get(agySessionId) === handlers) {
				this.#sessionHandlers.delete(agySessionId);
			}
		};
	}

	/**
	 * Validate compliance invariants, spawn detached `agy acp`, and perform ACP
	 * `initialize` handshake with honest `clientInfo`.
	 */
	async start(): Promise<AcpInitializeResult> {
		if (this.#alive && this.#initializeResult) {
			return this.#initializeResult;
		}
		if (this.#closing) {
			throw new Error("Cannot start an AcpClient that has been closed.");
		}

		const spawnArgs = this.#options.args ? [...this.#options.args] : ["acp"];
		const clientInfo: AcpClientInfo = this.#options.clientInfo ?? BRIDGE_CLIENT_INFO;

		// Structural Google ToS §6 checks BEFORE spawning any subprocess.
		assertCompliantAgyArgs(spawnArgs);
		assertHonestClientInfo(clientInfo);

		const spawnEnv: Record<string, string> = {};
		for (const [key, value] of Object.entries(this.#options.env)) {
			if (value !== undefined) {
				spawnEnv[key] = value;
			}
		}
		// Empirically required on agy 1.5.22: ONLY "true" prevents self-update binary mutation.
		spawnEnv[AGY_DISABLE_AUTO_UPDATE_ENV_KEY] = AGY_DISABLE_AUTO_UPDATE_ENV_VALUE;

		this.#processRegistry.installHostSafeHandlers();

		const proc = Bun.spawn([this.#options.binaryPath, ...spawnArgs], {
			cwd: this.#options.cwd,
			env: spawnEnv,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			detached: true,
		});

		this.#proc = proc;
		this.#pid = proc.pid;
		this.#alive = true;
		this.#exitNotified = false;
		this.#processRegistry.register(proc.pid, proc.pid);

		this.#stdoutReadPromise = this.#readStdoutLoop(proc);
		void this.#readStderrLoop(proc);
		void this.#watchProcessExit(proc);

		try {
			const rawInit = await this.#sendRequest(
				"initialize",
				{
					protocolVersion: ACP_PROTOCOL_VERSION,
					clientCapabilities: {
						elicitation: { form: {}, url: {} },
					},
					clientInfo: {
						name: clientInfo.name,
						version: clientInfo.version,
					},
				},
				{ timeoutMs: this.#requestTimeoutMs },
			);
			const initResult = normalizeInitializeResult(rawInit);
			this.#initializeResult = initResult;
			if (initResult.tier) {
				this.#tierInfo = initResult.tier;
			}
			return initResult;
		} catch (err) {
			await this.close(1_000);
			throw err;
		}
	}

	async authenticate(methodId: AcpAuthMethodId | string): Promise<void> {
		await this.#sendRequest("authenticate", { methodId }, { timeoutMs: this.#requestTimeoutMs });
	}

	async logout(): Promise<void> {
		await this.#sendRequest("auth/logout", {}, { timeoutMs: this.#requestTimeoutMs });
	}

	async sessionNew(params: AcpSessionNewParams): Promise<AcpSessionInfo> {
		assertCompliantOutboundMeta(params._meta);
		const payload: Record<string, unknown> = {
			cwd: params.cwd,
			mcpServers: params.mcpServers ?? [],
		};
		if (params.additionalDirectories && params.additionalDirectories.length > 0) {
			payload.additionalDirectories = params.additionalDirectories;
		}
		if (params._meta) {
			payload._meta = params._meta;
		}
		const res = await this.#sendRequest("session/new", payload, { timeoutMs: this.#requestTimeoutMs });
		const info = normalizeSessionInfo(res);
		if (info.tier) {
			this.#tierInfo = info.tier;
		}
		return info;
	}

	async sessionLoad(params: AcpSessionLoadParams): Promise<AcpSessionInfo> {
		assertCompliantOutboundMeta(params._meta);
		const payload: Record<string, unknown> = {
			sessionId: params.sessionId,
			cwd: params.cwd,
			mcpServers: params.mcpServers ?? [],
		};
		if (params.additionalDirectories && params.additionalDirectories.length > 0) {
			payload.additionalDirectories = params.additionalDirectories;
		}
		if (params._meta) {
			payload._meta = params._meta;
		}
		const res = await this.#sendRequest("session/load", payload, { timeoutMs: this.#requestTimeoutMs });
		const info = normalizeSessionInfo(res, params.sessionId);
		if (info.tier) {
			this.#tierInfo = info.tier;
		}
		return info;
	}

	async sessionResume(params: AcpSessionResumeParams): Promise<AcpSessionInfo> {
		assertCompliantOutboundMeta(params._meta);
		const payload: Record<string, unknown> = {
			sessionId: params.sessionId,
			cwd: params.cwd,
			mcpServers: params.mcpServers ?? [],
		};
		if (params.additionalDirectories && params.additionalDirectories.length > 0) {
			payload.additionalDirectories = params.additionalDirectories;
		}
		if (params._meta) {
			payload._meta = params._meta;
		}
		const res = await this.#sendRequest("session/resume", payload, { timeoutMs: this.#requestTimeoutMs });
		const info = normalizeSessionInfo(res, params.sessionId);
		if (info.tier) {
			this.#tierInfo = info.tier;
		}
		return info;
	}

	async sessionSetConfigOption(params: AcpSessionSetConfigOptionParams): Promise<AcpConfigOption[]> {
		const res = await this.#sendRequest(
			"session/set_config_option",
			{
				sessionId: params.sessionId,
				configId: params.configId,
				value: params.value,
			},
			{ timeoutMs: this.#requestTimeoutMs },
		);
		if (isRecord(res)) {
			return normalizeConfigOptions(res.configOptions ?? res.config_options);
		}
		return [];
	}

	async sessionSetMode(params: AcpSessionSetModeParams): Promise<void> {
		await this.#sendRequest(
			"session/set_mode",
			{
				sessionId: params.sessionId,
				modeId: params.modeId,
			},
			{ timeoutMs: this.#requestTimeoutMs },
		);
	}

	async sessionPrompt(params: AcpSessionPromptParams): Promise<AcpPromptResult> {
		if (params.signal?.aborted) {
			throw createAbortError("ACP session/prompt aborted before dispatch.");
		}

		assertCompliantOutboundMeta(params._meta);
		const payload: Record<string, unknown> = {
			sessionId: params.sessionId,
			prompt: params.prompt,
		};
		if (params._meta) {
			payload._meta = params._meta;
		}

		let cancelGraceTimer: Timer | undefined;
		let rpcId: number | undefined;

		const onAbort = (): void => {
			void this.sessionCancel(params.sessionId);
			if (cancelGraceTimer || rpcId === undefined) return;
			const targetId = rpcId;
			cancelGraceTimer = setTimeout(() => {
				const pending = this.#pending.get(targetId);
				if (!pending) return;
				this.#pending.delete(targetId);
				if (pending.timer) clearTimeout(pending.timer);
				pending.reject(createAbortError("ACP session/prompt cancelled and timed out awaiting server reply."));
			}, this.#cancelGraceMs);
			cancelGraceTimer.unref?.();
		};

		params.signal?.addEventListener("abort", onAbort, { once: true });

		try {
			// session/prompt has NO short RPC timeout because long agentic turns /
			// background commands may stay silent for extended periods (inactivityTimeoutMin: 0).
			const raw = await this.#sendRequest("session/prompt", payload, {
				onAssignedId: id => {
					rpcId = id;
					if (params.signal?.aborted) {
						onAbort();
					}
				},
			});
			const rec = isRecord(raw) ? raw : {};
			const stopReason = asString(rec.stopReason) ?? asString(rec.stop_reason) ?? "end_turn";
			const usage = normalizeTurnUsage(rec.usage);
			return usage ? { stopReason, usage } : { stopReason };
		} finally {
			params.signal?.removeEventListener("abort", onAbort);
			if (cancelGraceTimer) clearTimeout(cancelGraceTimer);
		}
	}

	async sessionCancel(sessionId: string): Promise<void> {
		if (!this.#alive || this.#closing) return;
		try {
			await this.#sendNotification("session/cancel", { sessionId });
		} catch (err) {
			this.#logger?.debug("Failed to deliver session/cancel notification", {
				sessionId,
				error: err instanceof Error ? redactSecrets(err.message) : String(err),
			});
		}
	}

	async sessionClose(sessionId: string): Promise<void> {
		await this.#sendRequest("session/close", { sessionId }, { timeoutMs: this.#requestTimeoutMs });
	}

	async sessionList(params: AcpSessionListParams = {}): Promise<AcpSessionListResult> {
		const res = await this.#sendRequest("session/list", params, { timeoutMs: this.#requestTimeoutMs });
		const rec = isRecord(res) ? res : {};
		const sessions: AcpSessionListEntry[] = [];
		if (Array.isArray(rec.sessions)) {
			for (const item of rec.sessions) {
				if (!isRecord(item)) continue;
				const sessionId = asString(item.sessionId) ?? asString(item.session_id);
				if (!sessionId) continue;
				const entry: AcpSessionListEntry = { sessionId };
				const cwd = asString(item.cwd);
				if (cwd !== undefined) entry.cwd = cwd;
				const title = asString(item.title);
				if (title !== undefined) entry.title = title;
				const updatedAt = asString(item.updatedAt) ?? asString(item.updated_at);
				if (updatedAt !== undefined) entry.updatedAt = updatedAt;
				sessions.push(entry);
			}
		}
		const nextCursor = asString(rec.nextCursor) ?? asString(rec.next_cursor);
		return nextCursor !== undefined ? { sessions, nextCursor } : { sessions };
	}

	/**
	 * Gracefully shut down the ACP subprocess (stdin EOF -> SIGTERM -> SIGKILL
	 * process group fallback after `forceKillMs`).
	 */
	async close(forceKillMs = DEFAULT_CLOSE_FORCE_KILL_MS): Promise<void> {
		if (this.#closePromise) {
			return this.#closePromise;
		}
		this.#closing = true;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#closePromise = promise;

		const proc = this.#proc;
		const pid = this.#pid;

		this.#failAllPending(new Error("ACP client closed."));
		this.#abortAllInbound();
		this.#sessionHandlers.clear();

		if (!proc || !this.#alive) {
			if (pid !== undefined) {
				this.#processRegistry.unregister(pid);
			}
			this.#alive = false;
			resolve();
			return promise;
		}

		try {
			proc.stdin.end();
		} catch {
			// Stdin may already be closed.
		}

		const clampedMs = Math.max(50, forceKillMs);
		const eofGraceMs = Math.min(250, Math.floor(clampedMs / 4));

		const exitedAfterEof = await this.#waitForExit(proc, eofGraceMs);
		if (!exitedAfterEof && pid !== undefined) {
			this.#processRegistry.killProcessGroup(pid, "SIGTERM");
			const remainingMs = Math.max(50, clampedMs - eofGraceMs);
			const exitedAfterTerm = await this.#waitForExit(proc, remainingMs);
			if (!exitedAfterTerm) {
				this.#processRegistry.killProcessGroup(pid, "SIGKILL");
				await this.#waitForExit(proc, 1_000);
			}
		}

		if (pid !== undefined) {
			this.#processRegistry.unregister(pid);
		}
		this.#alive = false;
		resolve();
		return promise;
	}

	async #waitForExit(proc: Bun.Subprocess<"pipe", "pipe", "pipe">, timeoutMs: number): Promise<boolean> {
		const { promise, resolve } = Promise.withResolvers<boolean>();
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			resolve(false);
		}, timeoutMs);
		timer.unref?.();

		proc.exited.then(
			() => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(true);
			},
			() => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(true);
			},
		);
		return promise;
	}

	async #watchProcessExit(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
		let exitCode: number | null = null;
		try {
			exitCode = await proc.exited;
		} catch {
			exitCode = null;
		}

		this.#alive = false;
		this.#processRegistry.unregister(proc.pid);

		// Allow #readStdoutLoop to finish draining any final buffered JSON-RPC frames
		// before settling remaining pending requests on fast-exiting servers (bounded
		// so inherited grandchild FDs cannot hang exit handling).
		const stdoutReadPromise = this.#stdoutReadPromise;
		if (!this.#closing && stdoutReadPromise) {
			await this.#awaitBounded(stdoutReadPromise, DEFAULT_STDOUT_DRAIN_ON_EXIT_MS);
		}
		if (this.#stdoutReadPromise === stdoutReadPromise) {
			this.#stdoutReadPromise = undefined;
		}

		this.#abortAllInbound();
		this.#failAllPending(
			new Error(
				this.#closing
					? "ACP client closed."
					: `ACP subprocess exited unexpectedly (code=${String(exitCode)}).`,
			),
		);

		if (!this.#exitNotified) {
			this.#exitNotified = true;
			try {
				this.#options.onExit?.(exitCode);
			} catch (err) {
				this.#logger?.warn("Error in AcpClient onExit callback", {
					error: err instanceof Error ? redactSecrets(err.message) : String(err),
				});
			}
		}
	}

	async #awaitBounded(target: Promise<void>, timeoutMs: number): Promise<void> {
		let timer: Timer | undefined;
		const timeout = new Promise<void>(resolve => {
			timer = setTimeout(resolve, timeoutMs);
			timer.unref?.();
		});
		try {
			await Promise.race([target.catch(() => {}), timeout]);
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		}
	}

	async #readStdoutLoop(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
		const reader = proc.stdout.getReader();
		const decoder = new TextDecoder("utf-8");
		const lineChunks: Uint8Array[] = [];
		let lineBytes = 0;

		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value || value.byteLength === 0) continue;

				let offset = 0;
				while (offset < value.byteLength) {
					const nlIdx = value.indexOf(0x0a, offset);
					if (nlIdx === -1) {
						const rem = value.byteLength - offset;
						if (lineBytes + rem > MAX_STDOUT_FRAME_BYTES) {
							this.#handleOversizedStdoutFrame(lineBytes + rem);
							return;
						}
						lineChunks.push(offset === 0 ? value : value.subarray(offset));
						lineBytes += rem;
						break;
					}

					const segLen = nlIdx - offset;
					if (lineBytes + segLen > MAX_STDOUT_FRAME_BYTES) {
						this.#handleOversizedStdoutFrame(lineBytes + segLen);
						return;
					}

					const tailSlice = value.subarray(offset, nlIdx);
					const fullLineBytes =
						lineChunks.length === 0 ? tailSlice : concatUint8Arrays(lineChunks, tailSlice);
					lineChunks.length = 0;
					lineBytes = 0;
					offset = nlIdx + 1;

					const decoded = decoder.decode(fullLineBytes);
					const line = decoded.endsWith("\r") ? decoded.slice(0, -1) : decoded;
					this.#handleStdoutLine(line);
				}
			}

			if (lineBytes > 0) {
				const fullLineBytes =
					lineChunks.length === 1 && lineChunks[0]
						? lineChunks[0]
						: concatUint8Arrays(lineChunks, new Uint8Array(0));
				lineChunks.length = 0;
				lineBytes = 0;
				const decoded = decoder.decode(fullLineBytes);
				const line = decoded.endsWith("\r") ? decoded.slice(0, -1) : decoded;
				this.#handleStdoutLine(line);
			}
		} catch (err) {
			if (!this.#closing) {
				this.#logger?.warn("ACP stdout reader terminated with error", {
					error: err instanceof Error ? redactSecrets(err.message) : String(err),
				});
			}
		} finally {
			try {
				reader.releaseLock();
			} catch {
				// Ignore lock release failures on closed streams.
			}
		}
	}

	#handleOversizedStdoutFrame(observedBytes: number): void {
		const error = new AcpRpcError(
			`ACP stdout frame exceeded ${MAX_STDOUT_FRAME_BYTES} byte limit (observed >= ${observedBytes} bytes).`,
			-32099,
		);
		this.#logger?.error(error.message);
		this.#failAllPending(error);
		void this.close(500);
	}

	async #readStderrLoop(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
		const reader = proc.stderr.getReader();
		const decoder = new TextDecoder("utf-8");
		let carry = "";

		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value || value.byteLength === 0) continue;

				carry += decoder.decode(value, { stream: true });
				if (carry.length > 64_000) {
					carry = carry.slice(carry.length - 64_000);
				}

				let nlIdx = carry.indexOf("\n");
				while (nlIdx !== -1) {
					const line = carry.slice(0, nlIdx).trim();
					carry = carry.slice(nlIdx + 1);
					if (line) {
						this.#logger?.debug("agy acp stderr", { line: redactSecrets(line) });
					}
					nlIdx = carry.indexOf("\n");
				}
			}
			const tail = carry.trim();
			if (tail) {
				this.#logger?.debug("agy acp stderr", { line: redactSecrets(tail) });
			}
		} catch {
			// Ignore stderr stream close errors.
		} finally {
			try {
				reader.releaseLock();
			} catch {
				// Ignore lock release failures.
			}
		}
	}

	#handleStdoutLine(rawLine: string): void {
		const trimmed = rawLine.trim();
		if (!trimmed) return;

		// Ignore non-JSON stdout noise (e.g. Chromium/Electron log lines, ANSI output).
		if (!trimmed.startsWith("{")) {
			this.#logger?.debug("Ignoring non-JSON ACP stdout noise", {
				line: redactSecrets(trimmed.slice(0, 500)),
			});
			return;
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			this.#logger?.debug("Ignoring malformed JSON line on ACP stdout", {
				line: redactSecrets(trimmed.slice(0, 500)),
			});
			return;
		}

		if (!isRecord(parsed)) return;

		const method = asString(parsed.method);
		const hasId = parsed.id !== undefined && parsed.id !== null;

		// 1. Response to an outbound client -> server JSON-RPC request.
		if (hasId && method === undefined) {
			const numericId = typeof parsed.id === "number" ? parsed.id : Number(parsed.id);
			const pending = this.#pending.get(numericId);
			if (!pending) return;
			this.#pending.delete(numericId);
			if (pending.timer) clearTimeout(pending.timer);

			if (isRecord(parsed.error)) {
				const errCode = asFiniteNumber(parsed.error.code) ?? -32000;
				const errMsg = redactSecrets(asString(parsed.error.message) ?? "ACP JSON-RPC error");
				pending.reject(new AcpRpcError(errMsg, errCode, parsed.error.data, pending.method));
			} else {
				pending.resolve(parsed.result);
			}
			return;
		}

		// 2. Server -> client notification.
		if (method !== undefined && !hasId) {
			this.#handleNotification(method, parsed.params);
			return;
		}

		// 3. Server -> client request (dispatched async so stdout reading never stalls).
		if (method !== undefined && hasId) {
			const rawId = parsed.id as string | number;
			void this.#handleServerRequest(rawId, method, parsed.params);
		}
	}

	#handleNotification(method: string, params: unknown): void {
		if (method === "session/update") {
			const update = parseAcpSessionUpdate(params);
			if (!update) return;

			const sessionSub = update.sessionId ? this.#sessionHandlers.get(update.sessionId) : undefined;
			if (sessionSub?.onSessionUpdate) {
				try {
					sessionSub.onSessionUpdate(update);
				} catch (err) {
					this.#logger?.warn("Error in session-scoped onSessionUpdate handler", {
						sessionId: update.sessionId,
						error: err instanceof Error ? redactSecrets(err.message) : String(err),
					});
				}
			}

			if (this.#options.onSessionUpdate) {
				try {
					this.#options.onSessionUpdate(update);
				} catch (err) {
					this.#logger?.warn("Error in AcpClient onSessionUpdate handler", {
						sessionId: update.sessionId,
						error: err instanceof Error ? redactSecrets(err.message) : String(err),
					});
				}
			}
			return;
		}

		if (method === "$/cancel_request" && isRecord(params)) {
			const targetId = params.requestId ?? params.request_id ?? params.id;
			if (targetId !== undefined && targetId !== null) {
				const ctrl = this.#inboundControllers.get(String(targetId));
				ctrl?.abort();
			}
			return;
		}

		this.#logger?.debug("Unhandled ACP notification", { method });
	}

	async #handleServerRequest(id: string | number, method: string, params: unknown): Promise<void> {
		const idKey = String(id);
		const controller = new AbortController();
		this.#inboundControllers.set(idKey, controller);

		try {
			if (method === "session/request_permission") {
				const req = parsePermissionRequest(params);
				const sessionSub = req.sessionId ? this.#sessionHandlers.get(req.sessionId) : undefined;
				let response: AcpPermissionResponse;
				if (sessionSub?.onPermissionRequest) {
					response = await sessionSub.onPermissionRequest(req, { signal: controller.signal });
				} else if (this.#options.onPermissionRequest) {
					response = await this.#options.onPermissionRequest(req, { signal: controller.signal });
				} else {
					response = { outcome: { outcome: "cancelled" } };
				}

				if (controller.signal.aborted) {
					await this.#sendErrorResponse(id, -32800, "Request cancelled");
				} else {
					await this.#sendResultResponse(id, response);
				}
				return;
			}

			if (method === "elicitation/create") {
				const req = parseElicitationRequest(params);
				const sessionSub = req.sessionId ? this.#sessionHandlers.get(req.sessionId) : undefined;
				let response: AcpElicitationResponse;
				if (sessionSub?.onElicitationRequest) {
					response = await sessionSub.onElicitationRequest(req, { signal: controller.signal });
				} else if (this.#options.onElicitationRequest) {
					response = await this.#options.onElicitationRequest(req, { signal: controller.signal });
				} else {
					response = { action: "decline" };
				}

				if (controller.signal.aborted) {
					await this.#sendErrorResponse(id, -32800, "Request cancelled");
				} else {
					await this.#sendResultResponse(id, response);
				}
				return;
			}

			await this.#sendErrorResponse(id, -32601, `Method not found: ${method}`);
		} catch (err) {
			this.#logger?.warn("Error handling ACP server request", {
				method,
				error: err instanceof Error ? redactSecrets(err.message) : String(err),
			});
			if (controller.signal.aborted) {
				await this.#sendErrorResponse(id, -32800, "Request cancelled").catch(() => {});
			} else if (method === "session/request_permission") {
				await this.#sendResultResponse(id, { outcome: { outcome: "cancelled" } }).catch(() => {});
			} else if (method === "elicitation/create") {
				await this.#sendResultResponse(id, { action: "decline" }).catch(() => {});
			} else {
				await this.#sendErrorResponse(id, -32603, "Internal client error").catch(() => {});
			}
		} finally {
			this.#inboundControllers.delete(idKey);
		}
	}

	async #sendRequest(
		method: string,
		params: unknown,
		options?: { timeoutMs?: number; onAssignedId?: (id: number) => void },
	): Promise<unknown> {
		if (!this.#alive || this.#closing || !this.#proc) {
			throw new Error(`Cannot send ACP request "${method}": client is not running.`);
		}

		const id = this.#nextId++;
		const frame = {
			jsonrpc: "2.0" as const,
			id,
			method,
			params,
		};

		// Check 3 MiB outbound frame ceiling BEFORE registering pending RPC or writing!
		const serialized = this.#encodeOutboundFrame(frame, method);

		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		const entry: PendingRpc = { method, resolve, reject };

		if (options?.timeoutMs !== undefined && options.timeoutMs > 0) {
			entry.timer = setTimeout(() => {
				if (!this.#pending.has(id)) return;
				this.#pending.delete(id);
				reject(new AcpRpcError(`ACP request "${method}" timed out after ${options.timeoutMs}ms.`, -32001, undefined, method));
			}, options.timeoutMs);
			entry.timer.unref?.();
		}

		this.#pending.set(id, entry);
		options?.onAssignedId?.(id);

		try {
			await this.#writeFrameSerialized(serialized);
		} catch (err) {
			if (this.#pending.has(id)) {
				this.#pending.delete(id);
				if (entry.timer) clearTimeout(entry.timer);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		}

		return promise;
	}

	async #sendNotification(method: string, params: unknown): Promise<void> {
		if (!this.#alive || this.#closing || !this.#proc) return;
		const serialized = this.#encodeOutboundFrame(
			{
				jsonrpc: "2.0" as const,
				method,
				params,
			},
			method,
		);
		await this.#writeFrameSerialized(serialized);
	}

	async #sendResultResponse(id: string | number, result: unknown): Promise<void> {
		if (!this.#alive || this.#closing || !this.#proc) return;
		const serialized = this.#encodeOutboundFrame(
			{
				jsonrpc: "2.0" as const,
				id,
				result,
			},
			"response",
		);
		await this.#writeFrameSerialized(serialized);
	}

	async #sendErrorResponse(id: string | number, code: number, message: string): Promise<void> {
		if (!this.#alive || this.#closing || !this.#proc) return;
		const serialized = this.#encodeOutboundFrame(
			{
				jsonrpc: "2.0" as const,
				id,
				error: { code, message },
			},
			"error_response",
		);
		await this.#writeFrameSerialized(serialized);
	}

	#encodeOutboundFrame(payload: Record<string, unknown>, label: string): string {
		const serialized = `${JSON.stringify(payload)}\n`;
		const byteLength = Buffer.byteLength(serialized, "utf8");
		if (byteLength > MAX_OUTBOUND_FRAME_BYTES) {
			throw new AcpRpcError(
				`ACP outbound "${label}" frame (${byteLength} bytes) exceeds ${MAX_OUTBOUND_FRAME_BYTES} byte limit (MAX_OUTBOUND_FRAME_BYTES).`,
				-32098,
				{ byteLength, maxBytes: MAX_OUTBOUND_FRAME_BYTES },
				label,
			);
		}
		return serialized;
	}

	#writeFrameSerialized(serialized: string): Promise<void> {
		const proc = this.#proc;
		if (!proc || !this.#alive || this.#closing) {
			return Promise.reject(new Error("ACP transport stdin is not writable."));
		}

		const next = this.#writeTail.then(async () => {
			if (!this.#alive || this.#closing) {
				throw new Error("ACP transport closed while writing frame.");
			}
			await proc.stdin.write(serialized);
			await proc.stdin.flush();
		});
		this.#writeTail = next.catch(() => {});
		return next;
	}

	#failAllPending(error: Error): void {
		const entries = [...this.#pending.values()];
		this.#pending.clear();
		for (const pending of entries) {
			if (pending.timer) clearTimeout(pending.timer);
			pending.reject(error);
		}
	}

	#abortAllInbound(): void {
		for (const ctrl of this.#inboundControllers.values()) {
			ctrl.abort();
		}
		this.#inboundControllers.clear();
	}
}
