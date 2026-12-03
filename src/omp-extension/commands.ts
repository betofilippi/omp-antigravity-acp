/**
 * `/agy` (and non-colliding `/antigravity` alias) slash command suite for OMP.
 *
 * Every line sent to OMP's UI is sanitized (tabs expanded, control characters
 * stripped, secrets redacted via `redactSecrets`). Zero external dependencies
 * and zero legacy Pi/TUI imports.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildCapabilityModels, getImageCapabilityModelId } from "../core/capabilities.ts";
import {
	assertCompliantAgyArgs,
	classifyModelFamily,
	hashProfilePin,
	redactSecrets,
} from "../core/compliance.ts";
import type { BindWorkspaceOptions } from "../core/account-router.ts";
import type {
	ConversationsCommandResult,
	ConversationsSubcommand,
	PruneArtifactsResult,
	RemoteControlStatusResult,
	RunConversationsCommandOptions,
	RunRemoteControlStatusOptions,
} from "../core/profiles.ts";
import type { CreditsSnapshot } from "../core/usage.ts";
import {
	normalizeAgyModeId,
	type AccountProfile,
	type AcpAuthMethodId,
	type AcpAvailableCommand,
	type AgyApprovalMode,
	type AgyCanonicalSessionMode,
	type AgyCommandRunner,
	type AgyTierInfo,
	type BillingClass,
	type CooldownEntry,
	type Effort,
	type ModelFamily,
	type OmpExtensionRows,
	type OmpImageGenerationOptions,
	type OmpImageGenerationRequest,
	type OmpImageGenerationResult,
	type OmpModel,
	type ProfileKind,
	type ProfilesConfigFile,
	type ProfileStorageMode,
	type ProviderModelConfig,
	type QuotaBucket,
	type QuotaSnapshot,
	type RouteRequest,
	type RoutingRule,
	type SessionBindingRecord,
} from "../core/types.ts";
import {
	formatLogEntryLine,
	type OmpAgentIdentity,
	type OmpCommandContext,
	type OmpExtensionApi,
	type OmpExtensionContext,
	type OmpUiHost,
	type OmpUiTheme,
	type RedactedLogEntry,
} from "./omp-antigravity-acp.ts";

export type StepDisplayMode = "inline" | "cards" | "off";

export interface CommandMacOsSafetyCheck {
	safe: boolean;
	warning?: string;
	recommendation?: string;
}

export interface CommandLoginResult {
	ok: boolean;
	message?: string;
	stderr?: string;
	stdout?: string;
	authUrl?: string;
	exitCode?: number;
}

export interface CommandProfileStoreLike {
	load(): ProfilesConfigFile;
	save(config: ProfilesConfigFile): void;
	getProfile(id: string): AccountProfile | undefined;
	listProfiles(): AccountProfile[];
	upsertProfile(profile: AccountProfile): AccountProfile | void;
	removeProfile(id: string, options?: { force?: boolean; deleteIsolatedDir?: boolean }): boolean | void;
	checkMacOsKeychainSafety(profile: AccountProfile): CommandMacOsSafetyCheck;
	buildAgyRuntimeEnv?(profile: AccountProfile): { args: string[]; env: Record<string, string | undefined> };
	buildModelDiscoveryEnv?(profile: AccountProfile): { args: string[]; env: Record<string, string | undefined> };
	buildUsageProbeEnv?(profile: AccountProfile): { args: string[]; env: Record<string, string | undefined> };
	pruneIsolatedArtifacts?(profileId: string, maxLogAgeMs?: number): PruneArtifactsResult;
	runConversationsCommand?(
		profileId: string,
		subcommand: ConversationsSubcommand,
		options: RunConversationsCommandOptions,
	): Promise<ConversationsCommandResult>;
	runRemoteControlStatus?(
		profileId: string,
		options: RunRemoteControlStatusOptions,
	): Promise<RemoteControlStatusResult>;
	runOfficialLogin(
		profileId: string,
		options: {
			binaryPath: string;
			runner?: AgyCommandRunner;
			timeoutMs?: number;
			signal?: AbortSignal;
			allowUnsafeMacOsIsolated?: boolean;
			onOutput?: (chunk: string) => void;
			promptForCode?: (prompt: { authUrl?: string; promptText: string }) => Promise<string | undefined>;
		},
	): Promise<CommandLoginResult>;
}

export interface CommandSessionPinLike {
	profileId: string;
	explicit?: boolean;
}

export interface CommandEffectiveRuleInfo {
	rule?: RoutingRule;
	matchedRule?: RoutingRule;
	profileId?: string;
	primaryProfileId?: string;
	explicitPinProfileId?: string;
	stickyProfileId?: string;
	source?: string;
	reason?: string;
}

export interface CommandAccountRouterLike {
	pinSession(sessionId: string, profileId: string): CommandSessionPinLike | void;
	unpinSession(sessionId: string): boolean | void;
	getSessionPin(sessionId: string): CommandSessionPinLike | string | undefined;
	getCooldowns(profileId?: string): CooldownEntry[];
	bindWorkspace(projectRoot: string, profileId: string, options?: BindWorkspaceOptions): RoutingRule | void;
	inspectEffectiveRule(request: RouteRequest): CommandEffectiveRuleInfo | RoutingRule | undefined;
	restoreStickyBinding?(sessionId: string, profileHash: string): unknown;
	clearAuthCooldown?(profileId: string): boolean | void;
	healFromQuota?(snapshot: QuotaSnapshot): unknown;
	saveState?(): void;
}

export interface CommandUsageServiceLike {
	fetchProfileQuota(
		profile: AccountProfile,
		options?: { force?: boolean; signal?: AbortSignal },
	): Promise<QuotaSnapshot | null>;
	getCached(profileId: string): QuotaSnapshot | undefined;
	fetchProfileCredits?(
		profile: AccountProfile,
		options?: { force?: boolean; signal?: AbortSignal },
	): Promise<CreditsSnapshot | null>;
	getCachedCredits?(profileId: string): CreditsSnapshot | undefined;
}

export interface CommandHostPoolStats {
	totalHosts?: number;
	aliveHosts?: number;
	activeHosts?: number;
	totalInFlight?: number;
	totalQueued?: number;
	queuedRequests?: number;
	profiles?: Array<{
		profileId: string;
		alive: boolean;
		inFlight: number;
		queued?: number;
		activeSessions?: number;
		sessions?: number;
	}>;
}

export interface CommandHostPoolLike {
	stats(): CommandHostPoolStats | Record<string, unknown>;
	evictProfile?(profileId: string, forceKillMs?: number): Promise<void> | void;
	getTierInfo?(profileId: string): AgyTierInfo | undefined;
}

export interface CommandModelCatalogLike {
	getModels(): ProviderModelConfig[];
	discover(options?: {
		binaryPath?: string;
		env?: Record<string, string | undefined>;
		force?: boolean;
	}): Promise<ProviderModelConfig[]>;
	resolveForTurn?(id: string, effort?: Effort): { baseId: string; modelSlug: string };
}

export interface CommandSessionStoreLike {
	list(): SessionBindingRecord[];
	get(ompSessionId: string): SessionBindingRecord | undefined;
	set(record: SessionBindingRecord): void;
	delete?(ompSessionId: string): boolean;
	flushSync(): void;
}

export interface CommandCapabilitiesLike {
	generateImage(
		model: OmpModel,
		request: OmpImageGenerationRequest,
		options?: OmpImageGenerationOptions,
	): Promise<OmpImageGenerationResult>;
	inspectMedia(params: {
		paths: string[];
		prompt?: string;
		effort?: Effort;
		cwd?: string;
		sessionId?: string;
	}): Promise<{
		text: string;
		files: string[];
		fileDetails?: Array<{ path: string; mediaKind: string; sizeBytes: number; dimensions?: string }>;
		profileId: string;
	}>;
	runResearch(params: {
		query: string;
		scope?: "both" | "codebase" | "web";
		effort?: Effort;
		cwd?: string;
		sessionId?: string;
	}): Promise<{ text: string; scope: string; profileId: string }>;
}

export interface AgyCommandDeps {
	providerId: string;
	binaryPath: string;
	rootDir?: string;
	runner?: AgyCommandRunner;
	profileStore: CommandProfileStoreLike;
	accountRouter: CommandAccountRouterLike;
	usageService: CommandUsageServiceLike;
	hostPool: CommandHostPoolLike;
	modelCatalog?: CommandModelCatalogLike;
	sessionStore?: CommandSessionStoreLike;
	capabilities?: CommandCapabilitiesLike;
	testModelTag?: boolean;
	getStepDisplay: () => StepDisplayMode;
	setStepDisplay: (mode: StepDisplayMode) => void;
	getSilenceWarningMs?: () => number;
	setSilenceWarningMs?: (ms: number) => void;
	getApprovalMode?: () => AgyApprovalMode;
	getSessionMode?: (sessionId?: string) => AgyCanonicalSessionMode | undefined;
	setSessionMode?: (mode: AgyCanonicalSessionMode) => void;
	getActiveConversationId?: (sessionId: string) => string | undefined;
	closeSession?: (sessionId: string) => Promise<void> | void;
	getAvailableCommands?: (sessionId?: string) => AcpAvailableCommand[];
	getRecentLogs?: (limit?: number) => RedactedLogEntry[];
	getMonthlySpendUsd?: (profileId: string, billingClass?: BillingClass) => number;
	revokeProfileAuth?: (profile: AccountProfile, cwd: string) => Promise<{ ok: boolean; detail?: string }>;
	dispatchAcpCommand?: (commandLine: string, ctx: OmpCommandContext) => Promise<void> | void;
	onProfilePinned?: (sessionId: string, profileId: string) => void;
	getSessionId?: (ctx: OmpExtensionContext) => string;
	onStatusChanged?: (ctx: OmpExtensionContext) => void;
	env?: Record<string, string | undefined>;
	nowMs?: () => number;
}

export interface AgyCommandResult {
	ok: boolean;
	text: string;
	level: "info" | "warning" | "error";
}

const VALID_AUTH_METHODS = new Set<AcpAuthMethodId>([
	"oauth-personal",
	"oauth-business",
	"gemini-api-key",
	"agent-platform",
	"terminal-login",
]);

const QUOTA_HEAVY_ACP_COMMANDS = new Set<string>(["swarm", "teamwork", "boost", "goal"]);
const VALID_PROFILE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const SUBCOMMANDS: ReadonlyArray<{ name: string; description: string }> = [
	{ name: "accounts", description: "List registered Antigravity profiles and cooldown status" },
	{ name: "login", description: "Register profile and configure/run official Antigravity auth" },
	{ name: "logout", description: "Remove a profile (`--revoke` for ACP auth/logout)" },
	{ name: "use", description: "Pin current session to a specific profile" },
	{ name: "unpin", description: "Clear explicit profile pin for current session" },
	{ name: "status", description: "Show active profile, mode, host pool, and cooldowns (`--verbose`)" },
	{ name: "quota", description: "Fetch on-demand Gemini & 3P quota buckets (`--refresh`)" },
	{ name: "mode", description: "View or set ACP session mode (`default|accept-edits|auto|plan`)" },
	{ name: "models", description: "List Antigravity chat & capability models (`--refresh`)" },
	{ name: "conversations", description: "Manage conversations (`list|attach|close|compact|clean`)" },
	{ name: "doctor", description: "Read-only diagnostics (`--prune`, `--credits`)" },
	{ name: "profile", description: "Inspect or tune profile knobs (budget, sandbox, telemetry)" },
	{ name: "routing", description: "Inspect rules, `--bind-workspace <id>`, or `--unbind`" },
	{ name: "cmd", description: "Dispatch allowlisted ACP `available_commands_update` command" },
	{ name: "panel", description: "Open interactive Antigravity accounts/quota/mode panel" },
	{ name: "image", description: "Generate an image directly via Antigravity `@image`" },
	{ name: "media", description: "Inspect local audio/video/PDF/image via Antigravity multimodal reader" },
	{ name: "research", description: "Run read-only codebase/web research via Antigravity `research`" },
	{ name: "steps", description: "Set native ACP step display (`inline|cards|off`)" },
	{ name: "silence", description: "Set quiet-turn warning interval in minutes (`<min>|off`)" },
	{ name: "help", description: "Show `/agy` command reference" },
];

const LOGIN_OUTPUT_THROTTLE_MS = 200;
const MAX_LOGIN_OUTPUT_LINE_LEN = 1_024;
const MAX_BUFFERED_LOGIN_LINES = 16;

function stripAsciiControlChars(text: string): string {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code === 0x1b && text.charCodeAt(i + 1) === 0x5b) {
			let j = i + 2;
			while (j < text.length) {
				const c = text.charCodeAt(j);
				if (c >= 0x40 && c <= 0x7e) {
					i = j;
					break;
				}
				j += 1;
			}
			continue;
		}
		if (code === 0x0a || (code >= 0x20 && code !== 0x7f)) {
			out += text[i];
		}
	}
	return out;
}

/**
 * Normalize OMP 19.4.1+ `ExtensionAgentIdentity` (and legacy `{ role, depth }`
 * test contexts) into `AccountRouter` / `NxtPolicyAdapter` routing hints.
 *
 * `/tan` clones report `{ kind: "sub", depth: 0 }` in OMP 19.4.1; they are
 * elevated to `taskDepth = 1` so subagent model & foreground protections apply.
 */
export function resolveAgentRoutingHints(agent?: OmpAgentIdentity): {
	agentRole?: string;
	taskDepth: number;
	parentSessionId?: string;
} {
	const rawRole = agent?.name ?? agent?.role;
	const agentRole = typeof rawRole === "string" && rawRole.trim().length > 0 ? rawRole.trim() : undefined;
	const taskDepth =
		typeof agent?.depth === "number"
			? agent.kind === "sub" && agent.depth === 0
				? 1
				: agent.depth
			: agent?.kind === "sub"
				? 1
				: 0;
	const parentSessionId =
		typeof agent?.parentId === "string" && agent.parentId.trim().length > 0
			? agent.parentId.trim()
			: undefined;

	return {
		...(agentRole !== undefined ? { agentRole } : {}),
		taskDepth,
		...(parentSessionId !== undefined ? { parentSessionId } : {}),
	};
}

/**
 * Sanitize multi-line text for OMP TUI / notification output:
 * - Expands raw tabs to spaces
 * - Strips ASCII control chars (except `\n`) and ANSI CSI escape sequences
 * - Redacts tokens, API keys, and sensitive JSON fields
 */
export function sanitizeDisplayText(text: string): string {
	const redacted = redactSecrets(text);
	const noCr = redacted.replace(/\r\n?/g, "\n");
	const noTabs = noCr.replace(/\t/g, "  ");
	return stripAsciiControlChars(noTabs);
}

function sanitizeLoginOutputChunk(chunk: string): string[] {
	const cleaned = sanitizeDisplayText(chunk);
	const lines: string[] = [];
	for (const rawLine of cleaned.split("\n")) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		lines.push(
			trimmed.length <= MAX_LOGIN_OUTPUT_LINE_LEN
				? trimmed
				: `${trimmed.slice(0, MAX_LOGIN_OUTPUT_LINE_LEN - 1)}…`,
		);
	}
	return lines;
}

/** Sanitize a single-line status/table cell value. */
export function sanitizeSingleLine(text: string, maxLen = 120): string {
	const cleaned = sanitizeDisplayText(text).replace(/\n+/g, " ").replace(/\s+/g, " ").trim();
	if (cleaned.length <= maxLen) return cleaned;
	return `${cleaned.slice(0, Math.max(1, maxLen - 1))}…`;
}

/** Tokenize slash command arguments supporting single and double quotes. */
export function parseCommandArgs(raw: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;

	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i] ?? "";
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escaped = true;
			continue;
		}
		if (quote !== null) {
			if (ch === quote) {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (current.length > 0) {
		tokens.push(current);
	}
	return tokens;
}

/** Autocomplete helper for `/agy` and `/antigravity`. */
export function getAgyCommandCompletions(
	prefix: string,
	profileIds: readonly string[] = [],
	availableCommands: readonly AcpAvailableCommand[] = [],
): Array<{ value: string; label: string; description?: string }> | null {
	const trimmedStart = prefix.trimStart();
	const parts = trimmedStart.length === 0 ? [] : trimmedStart.split(/\s+/);
	const endsWithSpace = /\s$/.test(prefix);

	if (parts.length === 0 || (parts.length === 1 && !endsWithSpace)) {
		const needle = (parts[0] ?? "").toLowerCase();
		const matches = SUBCOMMANDS.filter(item => item.name.startsWith(needle)).map(item => ({
			value: item.name,
			label: item.name,
			description: item.description,
		}));
		return matches.length > 0 ? matches : null;
	}

	const sub = (parts[0] ?? "").toLowerCase();
	const argNeedle = endsWithSpace ? "" : (parts[parts.length - 1] ?? "").toLowerCase();

	if (sub === "use" || sub === "logout" || sub === "login" || sub === "quota" || sub === "profile") {
		if (parts.length === 1 || (parts.length === 2 && !endsWithSpace)) {
			const matches = profileIds
				.filter(id => id.toLowerCase().startsWith(argNeedle))
				.map(id => ({ value: `${sub} ${id}`, label: id }));
			return matches.length > 0 ? matches : null;
		}
		return null;
	}

	if (sub === "mode") {
		const modes: AgyCanonicalSessionMode[] = ["default", "accept-edits", "auto", "plan"];
		const matches = modes
			.filter(m => m.startsWith(argNeedle))
			.map(m => ({ value: `mode ${m}`, label: m }));
		return matches.length > 0 ? matches : null;
	}

	if (sub === "models") {
		if ("--refresh".startsWith(argNeedle)) {
			return [{ value: "models --refresh", label: "--refresh", description: "Force re-discover live models" }];
		}
		return null;
	}

	if (sub === "conversations") {
		const actions = ["list", "attach", "close", "compact", "clean"];
		if (parts.length === 1 || (parts.length === 2 && !endsWithSpace)) {
			const matches = actions
				.filter(a => a.startsWith(argNeedle))
				.map(a => ({ value: `conversations ${a}`, label: a }));
			return matches.length > 0 ? matches : null;
		}
		return null;
	}

	if (sub === "doctor") {
		const flags = [
			{ flag: "--prune", desc: "Prune stale isolated logs and dead lockfiles" },
			{ flag: "--credits", desc: "Fetch live /credits balance on demand" },
		];
		const matches = flags
			.filter(f => f.flag.startsWith(argNeedle))
			.map(f => ({ value: `doctor ${f.flag}`, label: f.flag, description: f.desc }));
		return matches.length > 0 ? matches : null;
	}

	if (sub === "status") {
		if ("--verbose".startsWith(argNeedle)) {
			return [{ value: "status --verbose", label: "--verbose", description: "Include redacted telemetry logs" }];
		}
		return null;
	}

	if (sub === "steps") {
		const modes: StepDisplayMode[] = ["inline", "cards", "off"];
		const matches = modes
			.filter(m => m.startsWith(argNeedle))
			.map(m => ({ value: `steps ${m}`, label: m }));
		return matches.length > 0 ? matches : null;
	}

	if (sub === "silence") {
		const choices = ["off", "10", "20", "30", "60"];
		const matches = choices
			.filter(c => c.startsWith(argNeedle))
			.map(c => ({ value: `silence ${c}`, label: c === "off" ? "off (disable)" : `${c}m` }));
		return matches.length > 0 ? matches : null;
	}

	if (sub === "routing") {
		const prevToken = endsWithSpace ? parts[parts.length - 1] : parts[parts.length - 2];
		if (prevToken === "--bind-workspace") {
			const matches = profileIds
				.filter(id => id.toLowerCase().startsWith(argNeedle))
				.map(id => ({ value: `routing --bind-workspace ${id}`, label: id }));
			return matches.length > 0 ? matches : null;
		}
		if (parts.includes("--bind-workspace")) {
			const extraFlags = [
				{ flag: "--overflow ", label: "--overflow <id1,id2>" },
				{ flag: "--allow-paid-overflow", label: "--allow-paid-overflow" },
			];
			const basePrefix = endsWithSpace ? trimmedStart : parts.slice(0, -1).join(" ");
			const matches = extraFlags
				.filter(f => f.flag.trim().startsWith(argNeedle))
				.map(f => ({ value: `${basePrefix} ${f.flag}`, label: f.label }));
			return matches.length > 0 ? matches : null;
		}
		const routingFlags = [
			{ value: "routing --bind-workspace ", label: "--bind-workspace <profileId>" },
			{ value: "routing --unbind", label: "--unbind" },
		];
		const matches = routingFlags.filter(f => f.label.toLowerCase().startsWith(argNeedle));
		return matches.length > 0 ? matches : null;
	}

	if (sub === "cmd") {
		if (parts.length === 1 || (parts.length === 2 && !endsWithSpace)) {
			const normalizedNeedle = argNeedle.replace(/^\/+/, "");
			const matches = availableCommands
				.map(cmd => ({
					rawName: cmd.name.replace(/^\/+/, ""),
					description: cmd.description,
				}))
				.filter(cmd => cmd.rawName.toLowerCase().startsWith(normalizedNeedle))
				.slice(0, 30)
				.map(cmd => ({
					value: `cmd ${cmd.rawName}`,
					label: `/${cmd.rawName}`,
					...(cmd.description ? { description: sanitizeSingleLine(cmd.description, 80) } : {}),
				}));
			return matches.length > 0 ? matches : null;
		}
		return null;
	}

	return null;
}

/**
 * Register Antigravity slash commands on OMP.
 */
export function registerAgyCommands(
	pi: OmpExtensionApi,
	deps: AgyCommandDeps,
): { registeredNames: string[] } {
	const description = "Manage Antigravity ACP profiles, routing, quota, mode, and capabilities";
	const handler = async (args: string, ctx: OmpCommandContext): Promise<void> => {
		const result = await executeAgyCommand(args, ctx, deps);
		ctx.ui.notify(sanitizeDisplayText(result.text), result.level);
	};
	const getArgumentCompletions = (prefix: string) => {
		const ids = deps.profileStore.listProfiles().map(p => p.id);
		const cmds = deps.getAvailableCommands?.() ?? [];
		return getAgyCommandCompletions(prefix, ids, cmds);
	};

	const envMap = deps.env ?? process.env;
	const sideBySideMode = deps.providerId !== "antigravity";
	const wantAgyAlias = !sideBySideMode || envMap.OMP_ANTIGRAVITY_REGISTER_AGY_ALIAS === "1";

	let existingNames = new Set<string>();
	try {
		existingNames = new Set(
			(pi.getCommands?.() ?? []).map(cmd => cmd.name.trim().toLowerCase()),
		);
	} catch {
		// Runtime action methods throw `ExtensionRuntimeNotInitializedError` during load in OMP 19.4.1+.
	}

	const registeredNames: string[] = [];
	const registerSafe = (name: string, cmdDesc: string, allowThrowOnPrimary: boolean): void => {
		if (existingNames.has(name)) return;
		try {
			pi.registerCommand(name, {
				description: cmdDesc,
				getArgumentCompletions,
				handler,
			});
			registeredNames.push(name);
			existingNames.add(name);
		} catch (error) {
			if (allowThrowOnPrimary) {
				throw error;
			}
		}
	};

	if (sideBySideMode) {
		registerSafe("antigravity", description, false);
		if (wantAgyAlias) {
			registerSafe("agy", `${description} (alias for /antigravity)`, false);
		}
	} else {
		registerSafe("agy", description, true);
		registerSafe("antigravity", `${description} (alias for /agy)`, false);
	}

	return { registeredNames };
}

/** Execute a parsed `/agy` command and return structured sanitized output. */
export async function executeAgyCommand(
	rawArgs: string,
	ctx: OmpCommandContext,
	deps: AgyCommandDeps,
): Promise<AgyCommandResult> {
	const tokens = parseCommandArgs(rawArgs.trim());
	const sub = (tokens[0] ?? "help").toLowerCase();
	const rest = tokens.slice(1);

	let result: AgyCommandResult;
	switch (sub) {
		case "accounts":
			result = handleAccounts(ctx, deps);
			break;
		case "login":
			result = await handleLogin(rest, ctx, deps);
			break;
		case "logout":
			result = await handleLogout(rest, ctx, deps);
			break;
		case "use":
			result = handleUse(rest, ctx, deps);
			break;
		case "unpin":
			result = handleUnpin(ctx, deps);
			break;
		case "status":
			result = handleStatus(rest, ctx, deps);
			break;
		case "quota":
			result = await handleQuota(rest, ctx, deps);
			break;
		case "mode":
			result = handleMode(rest, ctx, deps);
			break;
		case "models":
			result = await handleModels(rest, ctx, deps);
			break;
		case "conversations":
			result = await handleConversations(rest, ctx, deps);
			break;
		case "doctor":
			result = await handleDoctor(rest, ctx, deps);
			break;
		case "profile":
			result = await handleProfile(rest, ctx, deps);
			break;
		case "routing":
			result = handleRouting(rest, ctx, deps);
			break;
		case "cmd":
			result = await handleCmd(rest, ctx, deps);
			break;
		case "panel":
			result = await openAntigravityPanel(ctx, deps);
			break;
		case "image":
			result = await handleDirectImage(rest, ctx, deps);
			break;
		case "media":
			result = await handleDirectMedia(rest, ctx, deps);
			break;
		case "research":
			result = await handleDirectResearch(rest, ctx, deps);
			break;
		case "steps":
			result = handleSteps(rest, deps);
			break;
		case "silence":
			result = handleSilence(rest, deps);
			break;
		case "help":
		case "-h":
		case "--help":
			result = { ok: true, level: "info", text: renderHelpText() };
			break;
		default:
			result = {
				ok: false,
				level: "warning",
				text: `Unknown /agy subcommand "${sub}".\n\n${renderHelpText()}`,
			};
			break;
	}

	return {
		...result,
		text: sanitizeDisplayText(result.text),
	};
}

// ============================================================================
// Shared Resolution & Formatting Helpers
// ============================================================================

function resolveSessionId(ctx: OmpExtensionContext, deps: AgyCommandDeps): string {
	if (deps.getSessionId) return deps.getSessionId(ctx);
	const fromManager = ctx.sessionManager?.getSessionId?.();
	return fromManager && fromManager.trim().length > 0 ? fromManager : "interactive-default";
}

function resolveCurrentModelContext(ctx: OmpExtensionContext): { modelId: string; modelFamily: ModelFamily } {
	const modelId = ctx.model?.id ?? "gemini-4-neon";
	return {
		modelId,
		modelFamily: classifyModelFamily(modelId),
	};
}

function readPinnedProfileId(pin: CommandSessionPinLike | string | undefined): string | undefined {
	if (!pin) return undefined;
	if (typeof pin === "string") return pin;
	return pin.explicit === false ? undefined : pin.profileId;
}

function resolveEffectiveProfileId(
	ctx: OmpExtensionContext,
	deps: AgyCommandDeps,
): { profileId: string; source: string; matchedRule?: RoutingRule } {
	const sessionId = resolveSessionId(ctx, deps);
	const pin = readPinnedProfileId(deps.accountRouter.getSessionPin(sessionId));
	if (pin) {
		return { profileId: pin, source: "explicit_pin" };
	}

	const { modelId, modelFamily } = resolveCurrentModelContext(ctx);
	const agentHints = resolveAgentRoutingHints(ctx.agent);
	const inspected = deps.accountRouter.inspectEffectiveRule({
		sessionId,
		cwd: ctx.cwd,
		modelId,
		modelFamily,
		agentRole: agentHints.agentRole,
		taskDepth: agentHints.taskDepth,
	});

	if (inspected) {
		if ("match" in inspected && "profileId" in inspected) {
			return {
				profileId: inspected.profileId,
				source: `rule:${inspected.id}`,
				matchedRule: inspected,
			};
		}
		const info = inspected as CommandEffectiveRuleInfo;
		const resolvedId = info.explicitPinProfileId ?? info.stickyProfileId ?? info.primaryProfileId ?? info.profileId;
		if (resolvedId) {
			const matchedRule = info.matchedRule ?? info.rule;
			const source =
				info.source ?? info.reason ?? (matchedRule ? `rule:${matchedRule.id}` : "default");
			return {
				profileId: resolvedId,
				source,
				matchedRule,
			};
		}
	}

	const config = deps.profileStore.load();
	return { profileId: config.defaultProfileId, source: "default" };
}

function formatTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
	const widths = headers.map((h, idx) => {
		let max = h.length;
		for (const row of rows) {
			const cell = row[idx] ?? "";
			if (cell.length > max) max = cell.length;
		}
		return max;
	});

	const formatRow = (cols: readonly string[]): string =>
		cols.map((col, idx) => col.padEnd(widths[idx] ?? col.length, " ")).join("  ").trimEnd();

	const lines = [
		formatRow(headers),
		widths.map(w => "-".repeat(w)).join("  "),
		...rows.map(row => formatRow(row)),
	];
	return lines.join("\n");
}

function formatDurationShort(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "now";
	const totalSec = Math.ceil(ms / 1_000);
	const days = Math.floor(totalSec / 86_400);
	const hours = Math.floor((totalSec % 86_400) / 3_600);
	const mins = Math.floor((totalSec % 3_600) / 60);
	if (days > 0) return `${days}d ${hours}h`;
	if (hours > 0) return `${hours}h ${mins}m`;
	if (mins > 0) return `${mins}m`;
	return `${totalSec}s`;
}

function formatTierLabel(tier: AgyTierInfo | undefined): string | undefined {
	if (!tier) return undefined;
	if (tier.name && tier.id && tier.name !== tier.id) {
		return sanitizeSingleLine(`${tier.name} (${tier.id})`, 60);
	}
	const label = tier.name ?? tier.id ?? (typeof tier.raw === "string" ? tier.raw : undefined);
	return label ? sanitizeSingleLine(label, 60) : undefined;
}

function formatQuotaBar(fraction: number | undefined, width = 10): string {
	if (typeof fraction !== "number" || !Number.isFinite(fraction)) {
		return `[${"·".repeat(width)}] n/a`;
	}
	const clamped = Math.max(0, Math.min(1, fraction));
	const filled = Math.round(clamped * width);
	const pct = `${Math.round(clamped * 100)}%`.padStart(4, " ");
	return `[${"█".repeat(filled)}${"░".repeat(Math.max(0, width - filled))}]${pct}`;
}

function parseOnOffBoolean(raw: string | undefined): boolean | undefined {
	if (!raw) return undefined;
	const lower = raw.trim().toLowerCase();
	if (lower === "on" || lower === "true" || lower === "1" || lower === "yes") return true;
	if (lower === "off" || lower === "false" || lower === "0" || lower === "no") return false;
	return undefined;
}

function summarizeCooldownsForProfile(
	profile: AccountProfile,
	cooldowns: readonly CooldownEntry[],
	nowMs: number,
): string {
	if (!profile.enabled) return "disabled";
	const active = cooldowns.filter(c => c.profileId === profile.id && c.state !== "healthy");
	if (active.length === 0) return "healthy";

	const parts: string[] = [];
	for (const entry of active) {
		if (entry.state === "auth_required") {
			parts.push("auth_required");
		} else if (entry.state === "half_open") {
			parts.push(`${entry.scope}:half_open`);
		} else if (entry.untilMs !== undefined && entry.untilMs > nowMs) {
			parts.push(`${entry.scope}:cooldown(${formatDurationShort(entry.untilMs - nowMs)})`);
		} else {
			parts.push(`${entry.scope}:${entry.state}`);
		}
	}
	return parts.join(", ");
}

function checkAdcReadiness(
	profile: AccountProfile,
	envMap: Record<string, string | undefined>,
): { ready: boolean; project?: string; location?: string; adcSource?: string; missing: string[] } {
	const project = profile.vertexConfig?.project?.trim() || envMap.GOOGLE_CLOUD_PROJECT?.trim();
	const location = profile.vertexConfig?.location?.trim() || envMap.GOOGLE_CLOUD_LOCATION?.trim();
	const explicitAdc = envMap.GOOGLE_APPLICATION_CREDENTIALS?.trim();
	const agyAdc = envMap.AGY_ADC_AUTH?.trim();
	const defaultAdcPath = path.join(envMap.HOME || os.homedir(), ".config", "gcloud", "application_default_credentials.json");

	let adcSource: string | undefined;
	const missing: string[] = [];

	if (explicitAdc) {
		if (fs.existsSync(explicitAdc)) {
			adcSource = "GOOGLE_APPLICATION_CREDENTIALS";
		} else {
			missing.push(`GOOGLE_APPLICATION_CREDENTIALS file not found (${sanitizeSingleLine(explicitAdc, 80)})`);
		}
	} else if (agyAdc) {
		adcSource = "AGY_ADC_AUTH";
	} else if (fs.existsSync(defaultAdcPath)) {
		adcSource = "gcloud ADC (~/.config/gcloud/application_default_credentials.json)";
	} else {
		missing.push("Application Default Credentials (run `gcloud auth application-default login` or export GOOGLE_APPLICATION_CREDENTIALS)");
	}

	if (!project) {
		missing.push("project (--project <gcp-project> or GOOGLE_CLOUD_PROJECT)");
	}

	return {
		ready: Boolean(adcSource && project),
		project,
		location,
		adcSource,
		missing,
	};
}

// ============================================================================
// Subcommand Handlers
// ============================================================================

function handleAccounts(ctx: OmpCommandContext, deps: AgyCommandDeps): AgyCommandResult {
	const profiles = deps.profileStore.listProfiles();
	if (profiles.length === 0) {
		return {
			ok: true,
			level: "info",
			text: "No Antigravity profiles configured. Run `/agy login <id>` to add one.",
		};
	}

	const nowMs = deps.nowMs?.() ?? Date.now();
	const active = resolveEffectiveProfileId(ctx, deps);
	const cooldowns = deps.accountRouter.getCooldowns();

	const rows = profiles.map(p => [
		p.id === active.profileId ? "*" : " ",
		sanitizeSingleLine(p.id, 32),
		sanitizeSingleLine(p.label, 32),
		p.kind,
		p.billingClass,
		p.storage,
		String(p.priority),
		p.reservePct !== undefined ? `${p.reservePct}%` : "-",
		summarizeCooldownsForProfile(p, cooldowns, nowMs),
	]);

	const table = formatTable(
		["ACT", "ID", "LABEL", "KIND", "BILLING", "STORAGE", "PRIO", "RESERVE", "STATUS"],
		rows,
	);
	return {
		ok: true,
		level: "info",
		text: `Antigravity Profiles (active: ${active.profileId} via ${active.source})\n${table}`,
	};
}

async function handleLogin(
	args: readonly string[],
	ctx: OmpCommandContext,
	deps: AgyCommandDeps,
): Promise<AgyCommandResult> {
	let profileId: string | undefined;
	let storageFlag: ProfileStorageMode | undefined;
	let methodFlag: AcpAuthMethodId | undefined;
	let labelFlag: string | undefined;
	let apiKeyEnvVarFlag: string | undefined;
	let projectFlag: string | undefined;
	let locationFlag: string | undefined;
	let allowUnsafeMacOs = false;

	const validMethodsDesc = "oauth-personal, oauth-business, gemini-api-key, agent-platform, terminal-login";

	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--isolated") {
			storageFlag = "isolated";
		} else if (arg === "--default") {
			storageFlag = "default";
		} else if (arg === "--allow-unsafe-macos") {
			allowUnsafeMacOs = true;
		} else if (arg === "--method") {
			const val = args[++i];
			if (!val || !VALID_AUTH_METHODS.has(val as AcpAuthMethodId)) {
				return {
					ok: false,
					level: "error",
					text: `Invalid --method. Expected one of: ${validMethodsDesc}.`,
				};
			}
			methodFlag = val as AcpAuthMethodId;
		} else if (arg.startsWith("--method=")) {
			const val = arg.slice("--method=".length);
			if (!VALID_AUTH_METHODS.has(val as AcpAuthMethodId)) {
				return {
					ok: false,
					level: "error",
					text: `Invalid --method. Expected one of: ${validMethodsDesc}.`,
				};
			}
			methodFlag = val as AcpAuthMethodId;
		} else if (arg === "--label") {
			labelFlag = args[++i];
		} else if (arg.startsWith("--label=")) {
			labelFlag = arg.slice("--label=".length);
		} else if (arg === "--env" || arg === "--api-key-env") {
			apiKeyEnvVarFlag = args[++i];
		} else if (arg.startsWith("--env=")) {
			apiKeyEnvVarFlag = arg.slice("--env=".length);
		} else if (arg.startsWith("--api-key-env=")) {
			apiKeyEnvVarFlag = arg.slice("--api-key-env=".length);
		} else if (arg === "--project") {
			projectFlag = args[++i];
		} else if (arg.startsWith("--project=")) {
			projectFlag = arg.slice("--project=".length);
		} else if (arg === "--location") {
			locationFlag = args[++i];
		} else if (arg.startsWith("--location=")) {
			locationFlag = arg.slice("--location=".length);
		} else if (!arg.startsWith("-") && !profileId) {
			profileId = arg;
		} else {
			return {
				ok: false,
				level: "error",
				text: `Unexpected argument "${arg}". Usage: /agy login <id> [--isolated|--default] [--method ${validMethodsDesc}] [--project <p>] [--location <l>] [--api-key-env <VAR>]`,
			};
		}
	}

	if (!profileId || !VALID_PROFILE_ID_RE.test(profileId)) {
		return {
			ok: false,
			level: "error",
			text: `Usage: /agy login <id> [--isolated|--default] [--method ${validMethodsDesc}] [--project <p>] [--location <l>] [--api-key-env <VAR>]`,
		};
	}

	const existing = deps.profileStore.getProfile(profileId);
	const authMethod: AcpAuthMethodId = methodFlag ?? existing?.authMethod ?? "oauth-personal";
	const storage: ProfileStorageMode =
		storageFlag ?? existing?.storage ?? (profileId === "default" ? "default" : "isolated");

	let kind: ProfileKind = "agy-acp";
	let billingClass: BillingClass = "subscription";
	if (authMethod === "gemini-api-key") {
		kind = "gemini-api-key";
		billingClass = "metered";
	} else if (authMethod === "agent-platform") {
		kind = "agent-platform";
		billingClass = "metered";
	}

	const existingList = deps.profileStore.listProfiles();
	const nextPriority = existing?.priority ?? existingList.length;

	const mergedProject = projectFlag?.trim() || existing?.vertexConfig?.project;
	const mergedLocation = locationFlag?.trim() || existing?.vertexConfig?.location;
	const vertexConfig =
		kind === "agent-platform" && (mergedProject || mergedLocation)
			? {
					...(mergedProject ? { project: mergedProject } : {}),
					...(mergedLocation ? { location: mergedLocation } : {}),
				}
			: existing?.vertexConfig;

	const profile: AccountProfile = {
		...existing,
		id: profileId,
		label: labelFlag?.trim() || existing?.label || profileId,
		kind,
		authMethod,
		billingClass,
		storage,
		apiKeyEnvVar:
			kind === "gemini-api-key"
				? apiKeyEnvVarFlag?.trim() || existing?.apiKeyEnvVar || "GEMINI_API_KEY"
				: existing?.apiKeyEnvVar,
		...(vertexConfig ? { vertexConfig } : {}),
		priority: nextPriority,
		reservePct: existing?.reservePct ?? (billingClass === "subscription" ? 15 : undefined),
		maxInFlight: existing?.maxInFlight ?? 4,
		enabled: true,
		createdAt: existing?.createdAt ?? new Date(deps.nowMs?.() ?? Date.now()).toISOString(),
	};

	const safety = deps.profileStore.checkMacOsKeychainSafety(profile);
	const notes: string[] = [];
	if (!safety.safe) {
		if (safety.warning) notes.push(`Warning: ${safety.warning}`);
		if (safety.recommendation) notes.push(`Recommendation: ${safety.recommendation}`);
		if (!allowUnsafeMacOs && kind === "agy-acp") {
			notes.push("Pass --allow-unsafe-macos only if you explicitly accept macOS Keychain sharing.");
			return {
				ok: false,
				level: "warning",
				text: notes.join("\n"),
			};
		}
	}

	deps.profileStore.upsertProfile(profile);

	if (kind === "gemini-api-key") {
		const envName = profile.apiKeyEnvVar ?? "GEMINI_API_KEY";
		const envMap = deps.env ?? process.env;
		const present = Boolean(envMap[envName]?.trim());
		notes.push(
			present
				? `Registered metered Gemini API key profile "${profile.id}" (reading env var ${envName}; no key stored on disk).`
				: `Registered metered Gemini API key profile "${profile.id}". Export ${envName} in your shell before using it (keys are never stored on disk).`,
		);
		deps.onStatusChanged?.(ctx);
		return {
			ok: true,
			level: present && safety.safe ? "info" : "warning",
			text: notes.join("\n"),
		};
	}

	if (kind === "agent-platform") {
		const envMap = deps.env ?? process.env;
		const adc = checkAdcReadiness(profile, envMap);
		const vertexDesc = [
			adc.project ? `project=${adc.project}` : undefined,
			adc.location ? `location=${adc.location}` : undefined,
			adc.adcSource ? `adc=${adc.adcSource}` : undefined,
		]
			.filter((part): part is string => Boolean(part))
			.join(", ");
		notes.push(
			`Registered metered Vertex / Agent Platform profile "${profile.id}"${vertexDesc ? ` (${vertexDesc})` : ""} (no credentials stored on disk).`,
		);
		if (!adc.ready && adc.missing.length > 0) {
			notes.push(`Missing ADC setup: ${adc.missing.join("; ")}.`);
		}
		deps.accountRouter.clearAuthCooldown?.(profile.id);
		deps.accountRouter.saveState?.();
		deps.onStatusChanged?.(ctx);
		return {
			ok: true,
			level: adc.ready ? "info" : "warning",
			text: notes.join("\n"),
		};
	}

	const getNow = deps.nowMs ?? (() => Date.now());
	let lastNotifiedMs = Number.NEGATIVE_INFINITY;
	let pendingLines: string[] = [];
	let flushTimer: Timer | undefined;

	const flushPendingOutput = (): void => {
		if (flushTimer !== undefined) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
		if (pendingLines.length === 0) return;
		const message = pendingLines.join("\n");
		pendingLines = [];
		lastNotifiedMs = getNow();
		ctx.ui.notify(message, "info");
	};

	const onOutput = (chunk: string): void => {
		const lines = sanitizeLoginOutputChunk(chunk);
		if (lines.length === 0) return;

		for (const line of lines) {
			if (pendingLines.length < MAX_BUFFERED_LOGIN_LINES) {
				pendingLines.push(line);
			}
		}

		const now = getNow();
		const hasUrgentAuthPrompt = lines.some(line => /https?:\/\/|\bcode\b/i.test(line));
		if (hasUrgentAuthPrompt || now - lastNotifiedMs >= LOGIN_OUTPUT_THROTTLE_MS) {
			flushPendingOutput();
			return;
		}

		if (flushTimer === undefined) {
			const delayMs = Math.max(10, LOGIN_OUTPUT_THROTTLE_MS - (now - lastNotifiedMs));
			flushTimer = setTimeout(() => {
				flushTimer = undefined;
				flushPendingOutput();
			}, delayMs);
			flushTimer.unref?.();
		}
	};

	const promptForCode = async (prompt: { authUrl?: string; promptText: string }): Promise<string | undefined> => {
		flushPendingOutput();
		if (prompt.authUrl) {
			ctx.ui.notify(
				`Open this Google OAuth link in your browser for profile "${profile.id}":\n${prompt.authUrl}`,
				"info",
			);
		}
		if (!ctx.ui.input) {
			ctx.ui.notify(
				`Interactive code input is unavailable in headless mode. Run \`agy acp --login\` interactively in a terminal for profile "${profile.id}".`,
				"warning",
			);
			return undefined;
		}
		return await ctx.ui.input(
			`Google login (${profile.id}) — paste the authorization code or callback URL`,
			"4/0A... or https://antigravity.google/oauth-callback?code=...",
		);
	};

	let loginRes: CommandLoginResult;
	try {
		loginRes = await deps.profileStore.runOfficialLogin(profile.id, {
			binaryPath: deps.binaryPath,
			runner: deps.runner,
			allowUnsafeMacOsIsolated: allowUnsafeMacOs,
			onOutput,
			promptForCode,
		});
	} finally {
		if (flushTimer !== undefined) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
		flushPendingOutput();
	}
	deps.onStatusChanged?.(ctx);

	if (!loginRes.ok) {
		const detail = loginRes.message ?? loginRes.stderr?.trim();
		notes.push(
			`Official \`agy acp --login\` failed for profile "${profile.id}"${detail ? `: ${detail}` : ""}.`,
		);
		return {
			ok: false,
			level: "error",
			text: notes.join("\n"),
		};
	}

	deps.accountRouter.clearAuthCooldown?.(profile.id);
	deps.accountRouter.saveState?.();
	notes.push(
		`Authenticated Antigravity profile "${profile.id}" (${storage}, ${authMethod}) via official \`agy acp --login\`.`,
	);

	if (profile.billingClass === "subscription") {
		try {
			const snap = await deps.usageService.fetchProfileQuota(profile, { force: true });
			if (snap) {
				deps.accountRouter.healFromQuota?.(snap);
				const g5 = snap.buckets["gemini-5h"];
				const gw = snap.buckets["gemini-weekly"];
				const summaryParts: string[] = [];
				if (g5) summaryParts.push(`Gemini 5h: ${Math.round(g5.remainingFraction * 100)}%`);
				if (gw) summaryParts.push(`Weekly: ${Math.round(gw.remainingFraction * 100)}%`);
				if (summaryParts.length > 0) {
					notes.push(`Verified live quota (${summaryParts.join(", ")}).`);
				}
			}
		} catch {
			// Quota check is informational; login already succeeded.
		}
	}

	return {
		ok: true,
		level: safety.safe ? "info" : "warning",
		text: notes.join("\n"),
	};
}

async function handleLogout(
	args: readonly string[],
	ctx: OmpCommandContext,
	deps: AgyCommandDeps,
): Promise<AgyCommandResult> {
	let profileId: string | undefined;
	let force = false;
	let revoke = false;

	for (const arg of args) {
		if (arg === "--force") {
			force = true;
		} else if (arg === "--revoke") {
			revoke = true;
		} else if (!arg.startsWith("-") && !profileId) {
			profileId = arg;
		} else {
			return {
				ok: false,
				level: "error",
				text: `Unexpected argument "${arg}". Usage: /agy logout <id> [--revoke] [--force]`,
			};
		}
	}

	if (!profileId) {
		return { ok: false, level: "error", text: "Usage: /agy logout <id> [--revoke] [--force]" };
	}

	const existing = deps.profileStore.getProfile(profileId);
	if (!existing) {
		return { ok: false, level: "error", text: `Profile "${profileId}" not found.` };
	}

	if (existing.storage === "default" && !force) {
		return {
			ok: false,
			level: "warning",
			text: `Profile "${profileId}" uses default ~/.gemini storage. Pass --force to unregister it (add --revoke to also invoke ACP auth/logout).`,
		};
	}

	let revokeNote = "";
	if (revoke && deps.revokeProfileAuth) {
		const revokeRes = await deps.revokeProfileAuth(existing, ctx.cwd);
		revokeNote = revokeRes.ok
			? " Revoked credentials via ACP `auth/logout`."
			: ` Best-effort ACP \`auth/logout\` skipped/failed (${revokeRes.detail ?? "unavailable"}).`;
	}

	await deps.hostPool.evictProfile?.(profileId, 1_000);

	const deleteIsolatedDir = existing.storage === "isolated";
	const removed = deps.profileStore.removeProfile(profileId, {
		force,
		deleteIsolatedDir,
	});
	if (removed === false) {
		return { ok: false, level: "error", text: `Profile "${profileId}" not found.` };
	}

	const sessionId = resolveSessionId(ctx, deps);
	if (readPinnedProfileId(deps.accountRouter.getSessionPin(sessionId)) === profileId) {
		deps.accountRouter.unpinSession(sessionId);
	}
	deps.accountRouter.saveState?.();
	deps.onStatusChanged?.(ctx);

	return {
		ok: true,
		level: "info",
		text:
			(deleteIsolatedDir
				? `Removed isolated Antigravity profile "${profileId}" and deleted its isolated profile directory.`
				: `Unregistered default Antigravity profile "${profileId}" (~/.gemini credentials left untouched).`) +
			revokeNote,
	};
}

function handleUse(
	args: readonly string[],
	ctx: OmpCommandContext,
	deps: AgyCommandDeps,
): AgyCommandResult {
	const profileId = args[0];
	if (!profileId) {
		return { ok: false, level: "error", text: "Usage: /agy use <id>" };
	}

	const profile = deps.profileStore.getProfile(profileId);
	if (!profile) {
		return {
			ok: false,
			level: "error",
			text: `Profile "${profileId}" does not exist. Run \`/agy accounts\` to see available profiles.`,
		};
	}
	if (!profile.enabled) {
		return {
			ok: false,
			level: "error",
			text: `Profile "${profileId}" is disabled and cannot be pinned.`,
		};
	}

	const sessionId = resolveSessionId(ctx, deps);
	deps.accountRouter.pinSession(sessionId, profileId);
	deps.accountRouter.saveState?.();
	deps.onProfilePinned?.(sessionId, profileId);
	deps.onStatusChanged?.(ctx);

	return {
		ok: true,
		level: "info",
		text: `Pinned session to profile "${profileId}" (${profile.billingClass}, ${profile.storage}). Explicit pins fail closed if unavailable; run \`/agy unpin\` to restore automatic routing.`,
	};
}

function handleUnpin(ctx: OmpCommandContext, deps: AgyCommandDeps): AgyCommandResult {
	const sessionId = resolveSessionId(ctx, deps);
	const existing = readPinnedProfileId(deps.accountRouter.getSessionPin(sessionId));
	deps.accountRouter.unpinSession(sessionId);
	deps.accountRouter.saveState?.();
	deps.onStatusChanged?.(ctx);

	return {
		ok: true,
		level: "info",
		text: existing
			? `Cleared explicit profile pin "${existing}". Automatic workspace/affinity routing is now active.`
			: "No explicit profile pin was set for this session.",
	};
}

function handleStatus(
	args: readonly string[],
	ctx: OmpCommandContext,
	deps: AgyCommandDeps,
): AgyCommandResult {
	let verbose = false;
	for (const arg of args) {
		if (arg === "--verbose" || arg === "-v") {
			verbose = true;
		} else {
			return {
				ok: false,
				level: "error",
				text: `Unexpected argument "${arg}". Usage: /agy status [--verbose]`,
			};
		}
	}

	const nowMs = deps.nowMs?.() ?? Date.now();
	const sessionId = resolveSessionId(ctx, deps);
	const active = resolveEffectiveProfileId(ctx, deps);
	const profile = deps.profileStore.getProfile(active.profileId);
	const poolStats = deps.hostPool.stats() as CommandHostPoolStats;
	const cooldowns = deps.accountRouter.getCooldowns();
	const activeCooldowns = cooldowns.filter(c => c.state !== "healthy");
	const silenceMs = deps.getSilenceWarningMs?.() ?? deps.profileStore.load().silenceWarningMs ?? 600_000;
	const silenceFormatted = silenceMs <= 0 ? "off" : `${Math.max(1, Math.round(silenceMs / 60_000))}m`;
	const approvalMode = deps.getApprovalMode?.() ?? "default";
	const sessionMode = deps.getSessionMode?.(sessionId) ?? normalizeAgyModeId(approvalMode) ?? "default";
	const activeConversationId =
		deps.getActiveConversationId?.(sessionId) ??
		deps.sessionStore?.get(sessionId)?.agyConversationId;
	const tierLabel = formatTierLabel(deps.hostPool.getTierInfo?.(active.profileId));

	const agentHints = resolveAgentRoutingHints(ctx.agent);
	const lines: string[] = [
		`Provider: ${deps.providerId}`,
		`Active profile: ${active.profileId} (${profile ? `${profile.kind}, ${profile.billingClass}, ${profile.storage}` : "unknown"})`,
		`Selection reason: ${active.source}`,
		`Approval mode: ${approvalMode}`,
		`Session mode: ${sessionMode}`,
		`Active conversation: ${activeConversationId ?? "none"}`,
		`Step display: ${deps.getStepDisplay()}`,
		`Silence warning: ${silenceFormatted}`,
	];
	if (tierLabel) {
		lines.push(`Plan tier: ${tierLabel}`);
	}
	if (profile?.billingClass === "metered" && deps.getMonthlySpendUsd) {
		const spent = deps.getMonthlySpendUsd(profile.id, profile.billingClass);
		const budgetStr =
			profile.monthlyBudgetUsd !== undefined ? ` / $${profile.monthlyBudgetUsd.toFixed(2)}` : "";
		lines.push(`Monthly metered spend: $${spent.toFixed(4)}${budgetStr}`);
	}
	if (ctx.agent) {
		const roleLabel = agentHints.agentRole ?? (agentHints.taskDepth > 0 ? "sub" : "main");
		lines.push(`Agent: ${sanitizeSingleLine(roleLabel, 48)} (depth=${agentHints.taskDepth})`);
	}

	if (
		typeof poolStats.aliveHosts === "number" ||
		typeof poolStats.activeHosts === "number" ||
		Array.isArray(poolStats.profiles)
	) {
		const hostCount = poolStats.aliveHosts ?? poolStats.activeHosts ?? poolStats.profiles?.length ?? 0;
		const inFlight = poolStats.totalInFlight ?? 0;
		const queued = poolStats.totalQueued ?? poolStats.queuedRequests ?? 0;
		lines.push(`Warm ACP hosts: ${hostCount} (in-flight: ${inFlight}, queued: ${queued})`);
		if (Array.isArray(poolStats.profiles) && poolStats.profiles.length > 0) {
			for (const entry of poolStats.profiles) {
				const sessionCount = entry.activeSessions ?? entry.sessions;
				lines.push(
					`  - ${sanitizeSingleLine(entry.profileId, 32)}: ${entry.alive ? "alive" : "stopped"}, in-flight=${entry.inFlight}${sessionCount !== undefined ? `, sessions=${sessionCount}` : ""}`,
				);
			}
		}
	}

	if (activeCooldowns.length === 0) {
		lines.push("Cooldowns: none");
	} else {
		lines.push("Cooldowns:");
		for (const c of activeCooldowns) {
			const eta =
				c.untilMs !== undefined && c.untilMs > nowMs
					? ` (resets in ${formatDurationShort(c.untilMs - nowMs)})`
					: "";
			lines.push(`  - ${c.profileId} [${c.scope}]: ${c.state}${eta}`);
		}
	}

	if (verbose) {
		const recentLogs = deps.getRecentLogs?.(20) ?? [];
		lines.push("");
		if (recentLogs.length === 0) {
			lines.push("Recent telemetry logs: none");
		} else {
			lines.push(`Recent telemetry logs (${recentLogs.length}):`);
			for (const entry of recentLogs) {
				lines.push(`  ${formatLogEntryLine(entry)}`);
			}
		}
	}

	return {
		ok: true,
		level: "info",
		text: lines.join("\n"),
	};
}

function handleMode(
	args: readonly string[],
	ctx: OmpCommandContext,
	deps: AgyCommandDeps,
): AgyCommandResult {
	const sessionId = resolveSessionId(ctx, deps);
	const raw = args[0]?.trim();
	if (!raw) {
		const current = deps.getSessionMode?.(sessionId) ?? "default";
		return {
			ok: true,
			level: "info",
			text: `Current Antigravity ACP session mode: ${current}. Usage: /agy mode <default|accept-edits|auto|plan>`,
		};
	}

	const canonical = normalizeAgyModeId(raw);
	if (!canonical) {
		return {
			ok: false,
			level: "error",
			text: `Invalid mode "${raw}". Expected one of: default, accept-edits, auto, plan.`,
		};
	}

	deps.setSessionMode?.(canonical);
	deps.onStatusChanged?.(ctx);

	const extra =
		canonical === "auto"
			? " (sandboxed auto mode — falls back gracefully to accept-edits/default if disabled on Enterprise accounts)"
			: canonical === "plan"
				? " (read-only planning mode)"
				: "";

	return {
		ok: true,
		level: "info",
		text: `Set Antigravity ACP session mode to "${canonical}"${extra}.`,
	};
}

async function handleModels(
	args: readonly string[],
	ctx: OmpCommandContext,
	deps: AgyCommandDeps,
): Promise<AgyCommandResult> {
	let refresh = false;
	for (const arg of args) {
		if (arg === "--refresh" || arg === "-r") {
			refresh = true;
		} else {
			return {
				ok: false,
				level: "error",
				text: `Unexpected argument "${arg}". Usage: /agy models [--refresh]`,
			};
		}
	}

	if (!deps.modelCatalog) {
		return {
			ok: false,
			level: "warning",
			text: "Model catalog is not wired into this command context.",
		};
	}

	let chatModels: ProviderModelConfig[];
	if (refresh) {
		const active = resolveEffectiveProfileId(ctx, deps);
		const profile = deps.profileStore.getProfile(active.profileId) ?? deps.profileStore.listProfiles()[0];
		let probeEnv: Record<string, string | undefined> = deps.env ?? process.env;
		if (profile) {
			try {
				if (deps.profileStore.buildModelDiscoveryEnv) {
					probeEnv = deps.profileStore.buildModelDiscoveryEnv(profile).env;
				} else if (deps.profileStore.buildUsageProbeEnv) {
					probeEnv = deps.profileStore.buildUsageProbeEnv(profile).env;
				}
			} catch {
				probeEnv = deps.profileStore.buildUsageProbeEnv?.(profile).env ?? probeEnv;
			}
		}
		chatModels = await deps.modelCatalog.discover({
			binaryPath: deps.binaryPath,
			env: probeEnv,
			force: true,
		});
	} else {
		chatModels = deps.modelCatalog.getModels();
	}

	const capModels = buildCapabilityModels(deps.testModelTag === true);
	const rows: string[][] = [];

	for (const model of chatModels) {
		const efforts = model.thinking?.efforts?.length ? model.thinking.efforts.join(",") : "none";
		const ctxK = `${Math.round(model.contextWindow / 1000)}k`;
		rows.push([
			sanitizeSingleLine(model.id, 36),
			model.kind ?? "chat",
			sanitizeSingleLine(model.name, 36),
			efforts,
			ctxK,
		]);
	}
	for (const cap of capModels) {
		const roleTag = cap.kind === "image" ? "@image" : cap.kind === "search" ? "@web" : (cap.kind ?? "cap");
		rows.push([
			sanitizeSingleLine(cap.id, 36),
			roleTag,
			sanitizeSingleLine(cap.name, 36),
			"n/a",
			`${Math.round(cap.contextWindow / 1000)}k`,
		]);
	}

	const table = formatTable(["MODEL ID", "KIND", "NAME", "EFFORTS", "CONTEXT"], rows);
	return {
		ok: true,
		level: "info",
		text: `Antigravity Models (${chatModels.length} chat + ${capModels.length} capability${refresh ? " · refreshed" : ""})\n${table}`,
	};
}

async function handleConversations(
	args: readonly string[],
	ctx: OmpCommandContext,
	deps: AgyCommandDeps,
): Promise<AgyCommandResult> {
	const action = (args[0] ?? "list").toLowerCase();
	const rest = args.slice(1);
	const sessionId = resolveSessionId(ctx, deps);
	const activeProfile = resolveEffectiveProfileId(ctx, deps);

	if (action === "close") {
		if (rest.length > 0) {
			return { ok: false, level: "error", text: "Usage: /agy conversations close" };
		}
		const activeConv = deps.getActiveConversationId?.(sessionId);
		await deps.closeSession?.(sessionId);
		return {
			ok: true,
			level: "info",
			text: activeConv
				? `Closed active Antigravity ACP session (${activeConv}) for OMP session "${sessionId}".`
				: `Closed any live Antigravity ACP session for OMP session "${sessionId}".`,
		};
	}

	if (action === "attach") {
		let targetConvId: string | undefined;
		let profileOverride: string | undefined;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i] ?? "";
			if (arg === "--profile") {
				profileOverride = rest[++i];
			} else if (arg.startsWith("--profile=")) {
				profileOverride = arg.slice("--profile=".length);
			} else if (!arg.startsWith("-") && !targetConvId) {
				targetConvId = arg;
			} else {
				return {
					ok: false,
					level: "error",
					text: `Unexpected argument "${arg}". Usage: /agy conversations attach <conversationId> [--profile <id>]`,
				};
			}
		}

		if (!targetConvId || !SAFE_CONVERSATION_ID_RE.test(targetConvId)) {
			return {
				ok: false,
				level: "error",
				text: "Usage: /agy conversations attach <conversationId> [--profile <id>]",
			};
		}
		if (!deps.sessionStore) {
			return { ok: false, level: "error", text: "SessionStore is unavailable in this context." };
		}

		const targetProfileId = profileOverride ?? activeProfile.profileId;
		const profile = deps.profileStore.getProfile(targetProfileId);
		if (!profile) {
			return { ok: false, level: "error", text: `Profile "${targetProfileId}" not found.` };
		}

		await deps.closeSession?.(sessionId);

		const modelId = ctx.model?.id ?? "gemini-4-neon";
		const resolvedSpec = deps.modelCatalog?.resolveForTurn?.(modelId);
		const profileHash = hashProfilePin(deps.providerId, profile.id);
		deps.sessionStore.set({
			ompSessionId: sessionId,
			agyConversationId: targetConvId,
			profileId: profile.id,
			profileHash,
			cwd: ctx.cwd,
			modelId: resolvedSpec?.baseId ?? modelId,
			modelSlug: resolvedSpec?.modelSlug ?? `${modelId}-high`,
			updatedAtMs: deps.nowMs?.() ?? Date.now(),
		});
		deps.sessionStore.flushSync();
		deps.accountRouter.restoreStickyBinding?.(sessionId, profileHash);
		deps.onStatusChanged?.(ctx);

		return {
			ok: true,
			level: "info",
			text: `Attached OMP session "${sessionId}" to Antigravity conversation "${targetConvId}" (profile: ${profile.id}). The next turn will resume this conversation.`,
		};
	}

	if (action === "list") {
		let limit: number | undefined;
		let sort: "size" | "age" | undefined;
		let profileOverride: string | undefined;

		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i] ?? "";
			if (arg === "--limit") {
				const val = Number(rest[++i]);
				if (!Number.isFinite(val) || val < 0) {
					return { ok: false, level: "error", text: "Invalid --limit value." };
				}
				limit = Math.trunc(val);
			} else if (arg === "--sort") {
				const val = rest[++i];
				if (val !== "size" && val !== "age") {
					return { ok: false, level: "error", text: "Invalid --sort value. Expected size or age." };
				}
				sort = val;
			} else if (arg === "--profile") {
				profileOverride = rest[++i];
			} else {
				return {
					ok: false,
					level: "error",
					text: `Unexpected argument "${arg}". Usage: /agy conversations list [--limit <n>] [--sort size|age] [--profile <id>]`,
				};
			}
		}

		const targetProfileId = profileOverride ?? activeProfile.profileId;
		const lines: string[] = [];

		if (deps.profileStore.runConversationsCommand) {
			try {
				const res = await deps.profileStore.runConversationsCommand(targetProfileId, "list", {
					binaryPath: deps.binaryPath,
					runner: deps.runner,
					limit,
					sort,
				});
				lines.push(`Antigravity CLI conversations (profile: ${targetProfileId}):`);
				const out = res.stdout.trim();
				if (out) {
					lines.push(out);
				} else if (!res.ok) {
					lines.push(`  (command exited ${res.exitCode}: ${res.stderr.trim() || "no output"})`);
				} else {
					lines.push("  (no conversations reported)");
				}
			} catch (error) {
				lines.push(
					`Antigravity CLI conversations unavailable: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}

		const bindings = deps.sessionStore?.list() ?? [];
		lines.push("");
		if (bindings.length === 0) {
			lines.push("OMP session bindings: none");
		} else {
			const rows = bindings.slice(0, 15).map(b => [
				b.ompSessionId === sessionId ? "*" : " ",
				sanitizeSingleLine(b.ompSessionId, 28),
				sanitizeSingleLine(b.agyConversationId, 32),
				sanitizeSingleLine(b.profileId, 20),
				sanitizeSingleLine(b.modelId, 24),
			]);
			lines.push("OMP session bindings:");
			lines.push(formatTable(["ACT", "OMP SESSION", "AGY CONVERSATION", "PROFILE", "MODEL"], rows));
		}

		return {
			ok: true,
			level: "info",
			text: lines.join("\n"),
		};
	}

	if (action === "compact" || action === "clean") {
		if (!deps.profileStore.runConversationsCommand) {
			return { ok: false, level: "error", text: "Conversations CLI runner is unavailable in this context." };
		}

		let yesFlag = false;
		let applyFlag = false;
		let explicitDryRun = false;
		let undo = false;
		let deleteBackups = false;
		let olderThan: string | undefined;
		let keepRecent: number | undefined;
		let minSize: string | undefined;
		let profileOverride: string | undefined;
		const ids: string[] = [];

		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i] ?? "";
			if (arg === "--yes" || arg === "-y") {
				yesFlag = true;
			} else if (arg === "--apply") {
				applyFlag = true;
			} else if (arg === "--dry-run") {
				explicitDryRun = true;
			} else if (arg === "--undo" && action === "compact") {
				undo = true;
			} else if (arg === "--delete-backups" && action === "compact") {
				deleteBackups = true;
			} else if (arg === "--older-than" && action === "clean") {
				olderThan = rest[++i];
			} else if (arg.startsWith("--older-than=") && action === "clean") {
				olderThan = arg.slice("--older-than=".length);
			} else if (arg === "--keep-recent" && action === "clean") {
				const parsed = Number(rest[++i]);
				if (!Number.isFinite(parsed) || parsed < 0) {
					return { ok: false, level: "error", text: "Invalid --keep-recent value." };
				}
				keepRecent = Math.trunc(parsed);
			} else if (arg.startsWith("--keep-recent=") && action === "clean") {
				const parsed = Number(arg.slice("--keep-recent=".length));
				if (!Number.isFinite(parsed) || parsed < 0) {
					return { ok: false, level: "error", text: "Invalid --keep-recent value." };
				}
				keepRecent = Math.trunc(parsed);
			} else if (arg === "--min-size" && action === "clean") {
				minSize = rest[++i];
			} else if (arg.startsWith("--min-size=") && action === "clean") {
				minSize = arg.slice("--min-size=".length);
			} else if (arg === "--profile") {
				profileOverride = rest[++i];
			} else if (!arg.startsWith("-")) {
				ids.push(arg);
			} else {
				return {
					ok: false,
					level: "error",
					text: `Unexpected argument "${arg}" for /agy conversations ${action}.`,
				};
			}
		}

		// Protect active ACP conversation from mutation.
		const activeConvId = deps.getActiveConversationId?.(sessionId);
		if (activeConvId && ids.includes(activeConvId)) {
			return {
				ok: false,
				level: "error",
				text: `Cannot ${action} active Antigravity conversation "${activeConvId}". Close it first with \`/agy conversations close\`.`,
			};
		}

		const targetProfileId = profileOverride ?? activeProfile.profileId;
		let confirm = false;
		if (!explicitDryRun) {
			if (yesFlag) {
				confirm = true;
			} else if (applyFlag) {
				if (!ctx.hasUI || typeof ctx.ui.confirm !== "function") {
					return {
						ok: false,
						level: "warning",
						text: `Cannot apply \`conversations ${action}\` without interactive confirmation. Pass --yes explicitly or omit --apply for a safe --dry-run preview.`,
					};
				}
				const approved = await ctx.ui.confirm(
					`Antigravity Conversations (${action})`,
					`Execute \`agy conversations ${action}\` on profile "${targetProfileId}"? This modifies local Antigravity conversation storage.`,
				);
				if (!approved) {
					return {
						ok: false,
						level: "warning",
						text: `Cancelled \`/agy conversations ${action}\` (no changes made).`,
					};
				}
				confirm = true;
			}
		}

		try {
			const res = await deps.profileStore.runConversationsCommand(targetProfileId, action, {
				binaryPath: deps.binaryPath,
				runner: deps.runner,
				confirm,
				...(undo ? { undo: true } : {}),
				...(deleteBackups ? { deleteBackups: true } : {}),
				...(olderThan ? { olderThan } : {}),
				...(keepRecent !== undefined ? { keepRecent } : {}),
				...(minSize ? { minSize } : {}),
				...(ids.length > 0 ? { ids } : {}),
			});
			const modeBanner = res.dryRun
				? `[dry-run preview · profile=${targetProfileId}] (no files modified; pass --yes or --apply to execute)`
				: `[applied · profile=${targetProfileId}]`;
			const body = res.stdout.trim() || res.stderr.trim() || "(no output)";
			return {
				ok: res.ok,
				level: res.ok ? "info" : "error",
				text: `${modeBanner}\n${body}`,
			};
		} catch (error) {
			return {
				ok: false,
				level: "error",
				text: `Conversations ${action} failed: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	return {
		ok: false,
		level: "error",
		text: `Unknown conversations action "${action}". Usage: /agy conversations [list|attach <id>|close|compact [--yes]|clean [--older-than <d>] [--keep-recent <n>] [--yes]]`,
	};
}

async function handleDoctor(
	args: readonly string[],
	ctx: OmpCommandContext,
	deps: AgyCommandDeps,
): Promise<AgyCommandResult> {
	let prune = false;
	let fetchCredits = false;

	for (const arg of args) {
		if (arg === "--prune") {
			prune = true;
		} else if (arg === "--credits") {
			fetchCredits = true;
		} else {
			return {
				ok: false,
				level: "error",
				text: `Unexpected argument "${arg}". Usage: /agy doctor [--prune] [--credits]`,
			};
		}
	}

	const envMap = deps.env ?? process.env;
	const active = resolveEffectiveProfileId(ctx, deps);
	const activeProfile = deps.profileStore.getProfile(active.profileId) ?? deps.profileStore.listProfiles()[0];
	const lines: string[] = ["Antigravity ACP Doctor (read-only diagnostics):"];
	let hasWarnings = false;

	// 1. Binary & version check
	if (deps.runner) {
		try {
			const verArgs = ["--version"];
			assertCompliantAgyArgs(verArgs);
			const verRes = await deps.runner.exec(deps.binaryPath, verArgs, {
				env: envMap,
				timeoutMs: 5_000,
			});
			const verLine = sanitizeSingleLine(verRes.stdout.trim() || verRes.stderr.trim(), 80);
			if (verRes.exitCode === 0) {
				lines.push(`  Binary: ${deps.binaryPath} (${verLine || "ok"})`);
			} else {
				hasWarnings = true;
				lines.push(`  Binary: ${deps.binaryPath} [WARN exit=${verRes.exitCode}: ${verLine || "failed"}]`);
			}
		} catch (error) {
			hasWarnings = true;
			lines.push(
				`  Binary: ${deps.binaryPath} [ERROR: ${sanitizeSingleLine(error instanceof Error ? error.message : String(error), 80)}]`,
			);
		}
	} else {
		lines.push(`  Binary: ${deps.binaryPath} (runner unavailable)`);
	}

	// 2. Auth readiness per profile (zero secrets)
	const profiles = deps.profileStore.listProfiles();
	const cooldowns = deps.accountRouter.getCooldowns();
	lines.push(`  Profiles (${profiles.length}):`);
	for (const p of profiles) {
		const authCool = cooldowns.find(c => c.profileId === p.id && c.state === "auth_required");
		let readiness = p.enabled ? "ready" : "disabled";
		if (authCool) {
			readiness = "auth_required";
			hasWarnings = true;
		} else if (p.kind === "gemini-api-key") {
			const envVar = p.apiKeyEnvVar || "GEMINI_API_KEY";
			const present = Boolean(envMap[envVar]?.trim());
			readiness = present ? `env:${envVar} set` : `MISSING env:${envVar}`;
			if (!present) hasWarnings = true;
		} else if (p.kind === "agent-platform") {
			const adc = checkAdcReadiness(p, envMap);
			readiness = adc.ready ? `ADC ok (${adc.project})` : `ADC incomplete (${adc.missing[0] ?? "check setup"})`;
			if (!adc.ready) hasWarnings = true;
		}
		lines.push(`    - ${p.id} (${p.kind}, ${p.storage}, ${p.billingClass}): ${readiness}`);
	}

	// 3. File permissions (`0600`) check on state files
	if (deps.rootDir) {
		const filesToCheck = ["profiles.json", "sessions.json", "router-state.json", "metered-spend.json"];
		const permNotes: string[] = [];
		for (const fileName of filesToCheck) {
			const fullPath = path.join(deps.rootDir, fileName);
			if (!fs.existsSync(fullPath)) continue;
			try {
				const st = fs.statSync(fullPath);
				const modeOctal = (st.mode & 0o777).toString(8).padStart(4, "0");
				if ((st.mode & 0o077) !== 0) {
					hasWarnings = true;
					permNotes.push(`${fileName}=${modeOctal} [WARN expected 0600]`);
				} else {
					permNotes.push(`${fileName}=${modeOctal} (ok)`);
				}
			} catch {
				permNotes.push(`${fileName}=unreadable`);
			}
		}
		lines.push(`  File perms (0600): ${permNotes.length > 0 ? permNotes.join(", ") : "no state files yet"}`);
	}

	// 4. Host pool stats & _meta.tier
	const poolStats = deps.hostPool.stats() as CommandHostPoolStats;
	const aliveHosts = poolStats.aliveHosts ?? poolStats.activeHosts ?? 0;
	const inFlight = poolStats.totalInFlight ?? 0;
	const queued = poolStats.totalQueued ?? poolStats.queuedRequests ?? 0;
	lines.push(`  Host pool: alive=${aliveHosts}, in-flight=${inFlight}, queued=${queued}`);

	const tier = activeProfile ? formatTierLabel(deps.hostPool.getTierInfo?.(activeProfile.id)) : undefined;
	lines.push(`  Plan tier (_meta.tier): ${tier ?? "unknown (not yet connected)"}`);

	// 5. Credits (cached, or live on-demand ONLY when `--credits` is passed)
	if (activeProfile) {
		let credits = deps.usageService.getCachedCredits?.(activeProfile.id);
		if (fetchCredits && deps.usageService.fetchProfileCredits) {
			credits = (await deps.usageService.fetchProfileCredits(activeProfile)) ?? credits;
		}
		if (credits) {
			const totalPart = credits.totalCredits !== undefined ? ` / ${credits.totalCredits}` : "";
			lines.push(`  Credits (${activeProfile.id}): ${credits.remainingCredits}${totalPart} remaining`);
		} else {
			lines.push(
				`  Credits (${activeProfile.id}): ${fetchCredits ? "unavailable" : "not cached (pass --credits to query on-demand)"}`,
			);
		}
	}

	// 6. Read-only `agy mcp list` orphan advisory (NEVER mutates mcp_config.json!)
	if (deps.runner && activeProfile) {
		try {
			const mcpArgs = ["mcp", "list"];
			assertCompliantAgyArgs(mcpArgs);
			const probeEnv = deps.profileStore.buildUsageProbeEnv?.(activeProfile).env ?? envMap;
			const mcpRes = await deps.runner.exec(deps.binaryPath, mcpArgs, {
				env: probeEnv,
				timeoutMs: 8_000,
			});
			const combinedMcp = `${mcpRes.stdout}\n${mcpRes.stderr}`;
			const orphanMatches = combinedMcp.match(/\bpi-bridge-[A-Za-z0-9_-]+/g);
			if (orphanMatches && orphanMatches.length > 0) {
				hasWarnings = true;
				const unique = Array.from(new Set(orphanMatches)).slice(0, 5);
				lines.push(
					`  MCP advisory: found potential orphan entry (${unique.join(", ")}) in \`agy mcp list\`. Review manually if stale (bridge never modifies mcp_config.json).`,
				);
			} else if (mcpRes.exitCode === 0) {
				lines.push("  MCP check: ok (no orphan pi-bridge-* entries detected)");
			} else {
				lines.push(`  MCP check: unavailable (exit=${mcpRes.exitCode})`);
			}
		} catch {
			lines.push("  MCP check: unavailable");
		}
	}

	// 7. Read-only `agy remote-control status` (P2.8)
	if (activeProfile && deps.profileStore.runRemoteControlStatus) {
		try {
			const rc = await deps.profileStore.runRemoteControlStatus(activeProfile.id, {
				binaryPath: deps.binaryPath,
				runner: deps.runner,
				timeoutMs: 5_000,
			});
			lines.push(`  Remote control: ${rc.status}`);
		} catch {
			lines.push("  Remote control: unknown");
		}
	}

	// 8. Optional `--prune` of stale isolated logs/locks
	if (prune && deps.profileStore.pruneIsolatedArtifacts) {
		let totalLogs = 0;
		let totalLocks = 0;
		for (const p of profiles) {
			if (p.storage !== "isolated") continue;
			const pruned = deps.profileStore.pruneIsolatedArtifacts(p.id);
			totalLogs += pruned.removedLogs;
			totalLocks += pruned.removedLocks;
		}
		lines.push(`  Pruned isolated artifacts: ${totalLogs} stale log(s), ${totalLocks} dead lockfile(s)`);
	}

	// 9. Recent redacted ring-buffer logs
	const recentLogs = deps.getRecentLogs?.(10) ?? [];
	if (recentLogs.length === 0) {
		lines.push("  Recent logs: none");
	} else {
		lines.push(`  Recent logs (${recentLogs.length}):`);
		for (const entry of recentLogs) {
			lines.push(`    ${formatLogEntryLine(entry)}`);
		}
	}

	return {
		ok: true,
		level: hasWarnings ? "warning" : "info",
		text: lines.join("\n"),
	};
}

async function handleProfile(
	args: readonly string[],
	ctx: OmpCommandContext,
	deps: AgyCommandDeps,
): Promise<AgyCommandResult> {
	const profileId = args[0];
	if (!profileId || profileId.startsWith("-")) {
		return {
			ok: false,
			level: "error",
			text: "Usage: /agy profile <id> [--enable|--disable] [--priority <n>] [--reserve <pct>] [--budget <usd|off>] [--sandbox on|off] [--telemetry on|off]",
		};
	}

	const existing = deps.profileStore.getProfile(profileId);
	if (!existing) {
		return { ok: false, level: "error", text: `Profile "${profileId}" not found.` };
	}

	const rest = args.slice(1);
	if (rest.length === 0) {
		const knobs = existing.processKnobs;
		const lines = [
			`Profile "${existing.id}" (${existing.label}):`,
			`  kind=${existing.kind}, authMethod=${existing.authMethod}, billing=${existing.billingClass}, storage=${existing.storage}`,
			`  enabled=${String(existing.enabled)}, priority=${existing.priority}, reservePct=${existing.reservePct ?? "-"}, maxInFlight=${existing.maxInFlight ?? 4}`,
			`  monthlyBudgetUsd=${existing.monthlyBudgetUsd !== undefined ? `$${existing.monthlyBudgetUsd}` : "unset"}`,
			`  sandbox=${knobs?.sandbox === true ? "on" : "off"}, telemetry=${knobs?.disableTelemetry === true ? "off" : "on"}`,
		];
		if (existing.apiKeyEnvVar) {
			lines.push(`  apiKeyEnvVar=${existing.apiKeyEnvVar}`);
		}
		if (existing.vertexConfig?.project || existing.vertexConfig?.location) {
			lines.push(
				`  vertexConfig: project=${existing.vertexConfig.project ?? "-"}, location=${existing.vertexConfig.location ?? "-"}`,
			);
		}
		return { ok: true, level: "info", text: lines.join("\n") };
	}

	const updated: AccountProfile = {
		...existing,
		...(existing.processKnobs ? { processKnobs: { ...existing.processKnobs } } : {}),
	};
	const changes: string[] = [];
	let needsHostEvict = false;

	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i] ?? "";
		if (arg === "--enable") {
			updated.enabled = true;
			changes.push("enabled=true");
		} else if (arg === "--disable") {
			updated.enabled = false;
			needsHostEvict = true;
			changes.push("enabled=false");
		} else if (arg === "--priority") {
			const val = Number(rest[++i]);
			if (!Number.isFinite(val) || val < 0) {
				return { ok: false, level: "error", text: "Invalid --priority value. Expected non-negative integer." };
			}
			updated.priority = Math.trunc(val);
			changes.push(`priority=${updated.priority}`);
		} else if (arg === "--reserve") {
			const raw = rest[++i];
			if (raw === "off" || raw === "none") {
				delete updated.reservePct;
				changes.push("reservePct=unset");
			} else {
				const val = Number(raw);
				if (!Number.isFinite(val) || val < 0 || val > 100) {
					return { ok: false, level: "error", text: "Invalid --reserve value. Expected 0..100 or off." };
				}
				updated.reservePct = val;
				changes.push(`reservePct=${val}%`);
			}
		} else if (arg === "--budget") {
			const raw = rest[++i];
			if (raw === "off" || raw === "none" || raw === "unset") {
				delete updated.monthlyBudgetUsd;
				changes.push("monthlyBudgetUsd=unset");
			} else {
				const val = Number(raw);
				if (!Number.isFinite(val) || val < 0) {
					return { ok: false, level: "error", text: "Invalid --budget value. Expected USD >= 0 or off." };
				}
				updated.monthlyBudgetUsd = val;
				changes.push(`monthlyBudgetUsd=$${val}`);
			}
		} else if (arg === "--sandbox") {
			const parsed = parseOnOffBoolean(rest[++i]);
			if (parsed === undefined) {
				return { ok: false, level: "error", text: "Invalid --sandbox value. Expected on or off." };
			}
			updated.processKnobs = { ...updated.processKnobs, sandbox: parsed };
			delete (updated as AccountProfile & { sandbox?: boolean }).sandbox;
			needsHostEvict = true;
			changes.push(`sandbox=${parsed ? "on" : "off"}`);
		} else if (arg === "--telemetry") {
			const parsed = parseOnOffBoolean(rest[++i]);
			if (parsed === undefined) {
				return { ok: false, level: "error", text: "Invalid --telemetry value. Expected on or off." };
			}
			updated.processKnobs = { ...updated.processKnobs, disableTelemetry: !parsed };
			delete (updated as AccountProfile & { disableTelemetry?: boolean }).disableTelemetry;
			needsHostEvict = true;
			changes.push(`telemetry=${parsed ? "on" : "off"}`);
		} else {
			return {
				ok: false,
				level: "error",
				text: `Unexpected argument "${arg}". Usage: /agy profile <id> [--enable|--disable] [--priority <n>] [--reserve <pct>] [--budget <usd|off>] [--sandbox on|off] [--telemetry on|off]`,
			};
		}
	}

	deps.profileStore.upsertProfile(updated);
	if (needsHostEvict) {
		await deps.hostPool.evictProfile?.(updated.id, 1_000);
	}
	deps.onStatusChanged?.(ctx);

	return {
		ok: true,
		level: "info",
		text: `Updated profile "${updated.id}": ${changes.join(", ")}.${needsHostEvict ? " Recycled warm host so new process flags take effect." : ""}`,
	};
}

async function handleQuota(
	args: readonly string[],
	ctx: OmpCommandContext,
	deps: AgyCommandDeps,
): Promise<AgyCommandResult> {
	let forceRefresh = false;
	let requestedProfileId: string | undefined;

	for (const arg of args) {
		if (arg === "--refresh" || arg === "-r") {
			forceRefresh = true;
		} else if (!arg.startsWith("-") && !requestedProfileId) {
			requestedProfileId = arg;
		} else {
			return {
				ok: false,
				level: "error",
				text: `Unexpected argument "${arg}". Usage: /agy quota [--refresh] [profileId]`,
			};
		}
	}

	const targetId = requestedProfileId ?? resolveEffectiveProfileId(ctx, deps).profileId;
	const profile = deps.profileStore.getProfile(targetId);
	if (!profile) {
		return { ok: false, level: "error", text: `Profile "${targetId}" not found.` };
	}

	if (profile.billingClass === "metered") {
		return {
			ok: true,
			level: "info",
			text: `Profile "${profile.id}" is metered (${profile.kind}); subscription 5h/weekly quota buckets do not apply.`,
		};
	}

	const snapshot = await deps.usageService.fetchProfileQuota(profile, { force: forceRefresh });
	if (!snapshot) {
		return {
			ok: false,
			level: "warning",
			text: `Unable to read quota for profile "${profile.id}" via \`agy usage --json\`. Check that the profile is signed in.`,
		};
	}

	deps.accountRouter.healFromQuota?.(snapshot);
	deps.accountRouter.saveState?.();
	deps.onStatusChanged?.(ctx);

	const nowMs = deps.nowMs?.() ?? Date.now();
	const order: ReadonlyArray<"gemini-5h" | "gemini-weekly" | "3p-5h" | "3p-weekly"> = [
		"gemini-5h",
		"gemini-weekly",
		"3p-5h",
		"3p-weekly",
	];
	const rows: string[][] = [];
	for (const id of order) {
		const bucket: QuotaBucket | undefined = snapshot.buckets[id];
		if (!bucket) continue;
		const pct = `${Math.round(Math.max(0, Math.min(1, bucket.remainingFraction)) * 100)}%`;
		const reset =
			bucket.resetsAtMs !== undefined && bucket.resetsAtMs > nowMs
				? `in ${formatDurationShort(bucket.resetsAtMs - nowMs)}`
				: "n/a";
		rows.push([id, bucket.group, bucket.window, pct, reset]);
	}

	if (rows.length === 0) {
		return {
			ok: true,
			level: "info",
			text: `Quota snapshot for "${profile.id}" returned no buckets.`,
		};
	}

	const table = formatTable(["BUCKET", "GROUP", "WINDOW", "REMAINING", "RESETS"], rows);
	return {
		ok: true,
		level: "info",
		text: `Antigravity Quota (${profile.id}${forceRefresh ? " · refreshed" : ""})\n${table}`,
	};
}

function handleRouting(
	args: readonly string[],
	ctx: OmpCommandContext,
	deps: AgyCommandDeps,
): AgyCommandResult {
	let bindProfileId: string | undefined;
	let unbind = false;
	let overflowIds: string[] | undefined;
	let allowPaidOverflow = false;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--bind-workspace") {
			bindProfileId = args[++i];
			if (!bindProfileId) {
				return {
					ok: false,
					level: "error",
					text: "Missing <profileId>. Usage: /agy routing --bind-workspace <profileId> [--overflow <id1,id2>] [--allow-paid-overflow]",
				};
			}
		} else if (arg.startsWith("--bind-workspace=")) {
			bindProfileId = arg.slice("--bind-workspace=".length);
		} else if (arg === "--overflow") {
			const raw = args[++i];
			if (!raw) {
				return { ok: false, level: "error", text: "Missing comma-separated profile IDs after --overflow." };
			}
			overflowIds = raw.split(",").map(s => s.trim()).filter(Boolean);
		} else if (arg.startsWith("--overflow=")) {
			overflowIds = arg.slice("--overflow=".length).split(",").map(s => s.trim()).filter(Boolean);
		} else if (arg === "--allow-paid-overflow") {
			allowPaidOverflow = true;
		} else if (arg === "--unbind") {
			unbind = true;
		} else {
			return {
				ok: false,
				level: "error",
				text: `Unexpected argument "${arg}". Usage: /agy routing [--bind-workspace <profileId> [--overflow <id1,id2>] [--allow-paid-overflow]] [--unbind]`,
			};
		}
	}

	if (unbind && bindProfileId) {
		return {
			ok: false,
			level: "error",
			text: "Cannot combine --unbind with --bind-workspace.",
		};
	}

	if (unbind) {
		const normalizedRoot = path.resolve(ctx.cwd);
		const config = deps.profileStore.load();
		const beforeCount = config.rules.length;
		config.rules = config.rules.filter(
			rule =>
				!(
					rule.match.projectRoot !== undefined &&
					path.resolve(rule.match.projectRoot) === normalizedRoot &&
					rule.match.workspaceGlob === undefined &&
					rule.match.agentRole === undefined &&
					rule.match.taskDepth === undefined &&
					rule.match.modelFamily === undefined
				),
		);
		if (config.rules.length === beforeCount) {
			return {
				ok: true,
				level: "info",
				text: `No workspace binding rule existed for "${sanitizeSingleLine(ctx.cwd, 120)}".`,
			};
		}
		deps.profileStore.save(config);
		deps.accountRouter.saveState?.();
		deps.onStatusChanged?.(ctx);
		return {
			ok: true,
			level: "info",
			text: `Removed workspace binding for "${sanitizeSingleLine(ctx.cwd, 120)}".`,
		};
	}

	if (bindProfileId) {
		const profile = deps.profileStore.getProfile(bindProfileId);
		if (!profile) {
			return {
				ok: false,
				level: "error",
				text: `Cannot bind workspace: profile "${bindProfileId}" not found.`,
			};
		}
		if (overflowIds) {
			const deduped: string[] = [];
			for (const id of overflowIds) {
				if (id === bindProfileId) continue;
				if (!deps.profileStore.getProfile(id)) {
					return {
						ok: false,
						level: "error",
						text: `Cannot set overflow: profile "${id}" not found.`,
					};
				}
				if (!deduped.includes(id)) {
					deduped.push(id);
				}
			}
			overflowIds = deduped;
		}
		const bindOptions: BindWorkspaceOptions | undefined =
			(overflowIds && overflowIds.length > 0) || allowPaidOverflow
				? {
						...(overflowIds && overflowIds.length > 0 ? { overflow: overflowIds } : {}),
						...(allowPaidOverflow ? { allowPaidOverflow: true } : {}),
					}
				: undefined;
		if (bindOptions) {
			deps.accountRouter.bindWorkspace(ctx.cwd, bindProfileId, bindOptions);
		} else {
			deps.accountRouter.bindWorkspace(ctx.cwd, bindProfileId);
		}
		deps.accountRouter.saveState?.();
		deps.onStatusChanged?.(ctx);
		const overflowSummary =
			overflowIds && overflowIds.length > 0
				? ` with overflow [${overflowIds.join(", ")}]${allowPaidOverflow ? " (paid overflow enabled)" : ""}`
				: "";
		return {
			ok: true,
			level: "info",
			text: `Bound workspace "${sanitizeSingleLine(ctx.cwd, 120)}" to profile "${bindProfileId}"${overflowSummary}.`,
		};
	}

	const active = resolveEffectiveProfileId(ctx, deps);
	const config = deps.profileStore.load();
	const agentHints = resolveAgentRoutingHints(ctx.agent);
	const lines: string[] = [
		`Workspace: ${sanitizeSingleLine(ctx.cwd, 120)}`,
		`Effective profile: ${active.profileId} (${active.source})`,
		`Default profile: ${config.defaultProfileId}`,
	];
	if (ctx.agent) {
		const roleLabel = agentHints.agentRole ?? (agentHints.taskDepth > 0 ? "sub" : "main");
		lines.push(`Agent: ${sanitizeSingleLine(roleLabel, 48)} (depth=${agentHints.taskDepth})`);
	}

	if (config.rules.length === 0) {
		lines.push("Rules: none (use `/agy routing --bind-workspace <profileId>` to add a workspace rule)");
	} else {
		lines.push("Configured rules:");
		for (const rule of config.rules) {
			const matchParts: string[] = [];
			if (rule.match.projectRoot) matchParts.push(`projectRoot=${rule.match.projectRoot}`);
			if (rule.match.workspaceGlob) matchParts.push(`glob=${rule.match.workspaceGlob}`);
			if (rule.match.agentRole) matchParts.push(`role=${rule.match.agentRole}`);
			if (rule.match.taskDepth !== undefined) matchParts.push(`depth=${String(rule.match.taskDepth)}`);
			if (rule.match.modelFamily) matchParts.push(`family=${rule.match.modelFamily}`);
			const overflow =
				rule.overflow && rule.overflow.length > 0
					? ` overflow=[${rule.overflow.join(",")}]${rule.allowPaidOverflow ? " (paid-ok)" : ""}`
					: "";
			lines.push(
				`  - ${rule.id}: {${matchParts.join(", ") || "*"}} -> ${rule.profileId}${overflow}`,
			);
		}
	}

	return {
		ok: true,
		level: "info",
		text: lines.join("\n"),
	};
}

async function handleCmd(
	args: readonly string[],
	ctx: OmpCommandContext,
	deps: AgyCommandDeps,
): Promise<AgyCommandResult> {
	const sessionId = resolveSessionId(ctx, deps);
	const announced = deps.getAvailableCommands?.(sessionId) ?? [];

	if (args.length === 0) {
		if (announced.length === 0) {
			return {
				ok: true,
				level: "info",
				text: "No ACP slash commands have been announced yet (`available_commands_update`). Start an Antigravity turn first, then run `/agy cmd <name> [args]`.",
			};
		}
		const rows = announced.slice(0, 30).map(cmd => [
			`/${cmd.name.replace(/^\/+/, "")}`,
			sanitizeSingleLine(cmd.description ?? "", 72),
		]);
		const moreNote = announced.length > 30 ? `\n… +${announced.length - 30} more` : "";
		return {
			ok: true,
			level: "info",
			text: `Announced Antigravity ACP commands (${announced.length}):\n${formatTable(["COMMAND", "DESCRIPTION"], rows)}${moreNote}`,
		};
	}

	let rawName = args[0] ?? "";
	const forwardArgs: string[] = [];
	let explicitConfirm = false;

	for (let i = 1; i < args.length; i++) {
		const token = args[i] ?? "";
		if (token === "--confirm" || token === "--yes") {
			explicitConfirm = true;
		} else {
			forwardArgs.push(token);
		}
	}

	rawName = rawName.trim().replace(/^\/+/, "");
	if (!rawName) {
		return { ok: false, level: "error", text: "Usage: /agy cmd <name> [args]" };
	}

	const matched = announced.find(
		cmd => cmd.name.replace(/^\/+/, "").toLowerCase() === rawName.toLowerCase(),
	);
	if (!matched) {
		return {
			ok: false,
			level: "error",
			text: `Command "/${rawName}" is not in the active ACP session's announced \`available_commands_update\` allowlist.`,
		};
	}

	const canonicalName = matched.name.replace(/^\/+/, "");
	const lowerName = canonicalName.toLowerCase();

	if (QUOTA_HEAVY_ACP_COMMANDS.has(lowerName) && !explicitConfirm) {
		if (!ctx.hasUI || typeof ctx.ui.confirm !== "function") {
			return {
				ok: false,
				level: "warning",
				text: `Command "/${canonicalName}" is quota-heavy and requires interactive confirmation (or explicit --confirm).`,
			};
		}
		const approved = await ctx.ui.confirm(
			`Quota-Heavy Antigravity Command (/${canonicalName})`,
			`Dispatch \`/${canonicalName}\` to Antigravity ACP? Multi-agent / boost commands can consume significant quota.`,
		);
		if (!approved) {
			return {
				ok: false,
				level: "warning",
				text: `Cancelled dispatch of quota-heavy command "/${canonicalName}".`,
			};
		}
	}

	const commandLine = forwardArgs.length > 0 ? `/${canonicalName} ${forwardArgs.join(" ")}` : `/${canonicalName}`;
	if (!deps.dispatchAcpCommand) {
		return {
			ok: false,
			level: "warning",
			text: `Cannot dispatch "${commandLine}": OMP command dispatch hook is unavailable.`,
		};
	}

	try {
		await deps.dispatchAcpCommand(commandLine, ctx);
		return {
			ok: true,
			level: "info",
			text: `Dispatched Antigravity ACP command: ${commandLine}`,
		};
	} catch (error) {
		return {
			ok: false,
			level: "error",
			text: `Failed to dispatch "${commandLine}": ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

function buildPanelTextSummary(ctx: OmpExtensionContext, deps: AgyCommandDeps): string {
	const sessionId = resolveSessionId(ctx, deps);
	const active = resolveEffectiveProfileId(ctx, deps);
	const mode = deps.getSessionMode?.(sessionId) ?? "default";
	const profiles = deps.profileStore.listProfiles();
	const cooldowns = deps.accountRouter.getCooldowns();
	const nowMs = deps.nowMs?.() ?? Date.now();
	const bindings = deps.sessionStore?.list() ?? [];

	const lines: string[] = [
		`Antigravity ACP Panel (provider: ${deps.providerId} · mode: ${mode})`,
		"",
		"Accounts & Quota:",
	];
	for (const p of profiles) {
		const marker = p.id === active.profileId ? "*" : " ";
		const snap = deps.usageService.getCached(p.id);
		const gBar = formatQuotaBar(snap?.buckets["gemini-5h"]?.remainingFraction, 8);
		const tpBar = formatQuotaBar(snap?.buckets["3p-5h"]?.remainingFraction, 8);
		const status = summarizeCooldownsForProfile(p, cooldowns, nowMs);
		lines.push(
			`  ${marker} ${p.id.padEnd(14, " ")} [${p.billingClass}] G:${gBar} 3P:${tpBar} (${status})`,
		);
	}
	lines.push("");
	lines.push(`Recent Conversations (${bindings.length}):`);
	if (bindings.length === 0) {
		lines.push("  (none recorded)");
	} else {
		for (const b of bindings.slice(0, 5)) {
			lines.push(`  - ${b.agyConversationId} (${b.profileId}, ${b.modelId})`);
		}
	}
	return lines.join("\n");
}

/**
 * Interactive zero-dep `OmpExtensionRows` panel via `ctx.ui.custom` showing
 * accounts, quota bars, active mode, and recent conversations, with clean
 * plain-text fallback in headless mode.
 */
export async function openAntigravityPanel(
	ctx: OmpExtensionContext,
	deps: AgyCommandDeps,
): Promise<AgyCommandResult> {
	if (!ctx.hasUI || typeof ctx.ui.custom !== "function") {
		return {
			ok: true,
			level: "info",
			text: buildPanelTextSummary(ctx, deps),
		};
	}

	const sessionId = resolveSessionId(ctx, deps);
	const cycleModes: readonly AgyCanonicalSessionMode[] = ["default", "accept-edits", "plan"];

	const summary = await ctx.ui.custom<string>(
		(ui: OmpUiHost, theme: OmpUiTheme, _keybindings: unknown, done: (result: string) => void): OmpExtensionRows => {
			let selectedIndex = 0;
			let feedback = "";

			const styleBold = (text: string): string =>
				typeof theme?.bold === "function" ? theme.bold(text) : text;
			const styleFg = (color: string, text: string): string =>
				typeof theme?.fg === "function" ? theme.fg(color, text) : text;
			const styleInverse = (text: string): string =>
				typeof theme?.inverse === "function" ? theme.inverse(text) : text;

			const clampRow = (text: string, width: number): string => {
				const max = Math.max(12, Number.isFinite(width) ? Math.floor(width) : 80);
				return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
			};

			return {
				render(width: number): readonly string[] {
					const profiles = deps.profileStore.listProfiles();
					if (selectedIndex >= profiles.length) {
						selectedIndex = Math.max(0, profiles.length - 1);
					}
					const active = resolveEffectiveProfileId(ctx, deps);
					const mode = deps.getSessionMode?.(sessionId) ?? "default";
					const cooldowns = deps.accountRouter.getCooldowns();
					const nowMs = deps.nowMs?.() ?? Date.now();
					const bindings = deps.sessionStore?.list() ?? [];

					const rows: string[] = [
						styleBold(
							styleFg(
								"accent",
								clampRow(`Antigravity ACP Panel · ${deps.providerId} · mode=${mode}`, width),
							),
						),
						styleFg("dim", clampRow("─".repeat(Math.min(76, Math.max(20, width))), width)),
						styleBold(clampRow("Accounts & Quota:", width)),
					];

					if (profiles.length === 0) {
						rows.push(styleFg("muted", "  (no profiles configured)"));
					} else {
						for (let idx = 0; idx < profiles.length; idx++) {
							const p = profiles[idx]!;
							const isSelected = idx === selectedIndex;
							const activeMark = p.id === active.profileId ? "*" : " ";
							const snap = deps.usageService.getCached(p.id);
							const gBar = formatQuotaBar(snap?.buckets["gemini-5h"]?.remainingFraction, 8);
							const tpBar = formatQuotaBar(snap?.buckets["3p-5h"]?.remainingFraction, 8);
							const status = summarizeCooldownsForProfile(p, cooldowns, nowMs);
							const rawLine = clampRow(
								`${isSelected ? ">" : " "} ${activeMark} ${p.id.padEnd(14, " ")} G:${gBar} 3P:${tpBar} ${status}`,
								width,
							);
							rows.push(isSelected ? styleInverse(rawLine) : rawLine);
						}
					}

					rows.push("");
					rows.push(styleBold(clampRow(`Recent Conversations (${bindings.length}):`, width)));
					if (bindings.length === 0) {
						rows.push(styleFg("muted", "  (none recorded)"));
					} else {
						for (const b of bindings.slice(0, 4)) {
							rows.push(
								styleFg(
									"muted",
									clampRow(`  • ${b.agyConversationId} [${b.profileId}] ${b.modelId}`, width),
								),
							);
						}
					}

					if (feedback) {
						rows.push("");
						rows.push(styleFg("success", clampRow(feedback, width)));
					}

					rows.push("");
					rows.push(
						styleFg(
							"dim",
							clampRow("↑/↓ select · Enter pin · u unpin · m cycle mode · q/Esc close", width),
						),
					);
					return rows;
				},
				handleInput(data: string): void {
					const profiles = deps.profileStore.listProfiles();
					if (data === "q" || data === "\x1b" || data === "\x03") {
						done(feedback || buildPanelTextSummary(ctx, deps));
						return;
					}
					if (data === "\x1b[A" || data === "k") {
						if (profiles.length > 0) {
							selectedIndex = (selectedIndex - 1 + profiles.length) % profiles.length;
							ui.requestRender();
						}
						return;
					}
					if (data === "\x1b[B" || data === "j") {
						if (profiles.length > 0) {
							selectedIndex = (selectedIndex + 1) % profiles.length;
							ui.requestRender();
						}
						return;
					}
					if (data === "\r" || data === "\n") {
						const chosen = profiles[selectedIndex];
						if (chosen && chosen.enabled) {
							deps.accountRouter.pinSession(sessionId, chosen.id);
							deps.accountRouter.saveState?.();
							deps.onProfilePinned?.(sessionId, chosen.id);
							deps.onStatusChanged?.(ctx);
							feedback = `Pinned session to profile "${chosen.id}".`;
						} else if (chosen) {
							feedback = `Profile "${chosen.id}" is disabled.`;
						}
						ui.requestRender();
						return;
					}
					if (data === "u") {
						deps.accountRouter.unpinSession(sessionId);
						deps.accountRouter.saveState?.();
						deps.onStatusChanged?.(ctx);
						feedback = "Cleared explicit profile pin.";
						ui.requestRender();
						return;
					}
					if (data === "m") {
						const current = deps.getSessionMode?.(sessionId) ?? "default";
						const curIdx = cycleModes.indexOf(current);
						const next = cycleModes[(curIdx + 1) % cycleModes.length] ?? "default";
						deps.setSessionMode?.(next);
						deps.onStatusChanged?.(ctx);
						feedback = `Session mode set to "${next}".`;
						ui.requestRender();
					}
				},
			};
		},
		{ overlay: true },
	);

	return {
		ok: true,
		level: "info",
		text: summary || buildPanelTextSummary(ctx, deps),
	};
}

async function handleDirectImage(
	args: readonly string[],
	ctx: OmpCommandContext,
	deps: AgyCommandDeps,
): Promise<AgyCommandResult> {
	const prompt = args.join(" ").trim();
	if (!prompt) {
		return { ok: false, level: "error", text: "Usage: /agy image <prompt>" };
	}
	if (!deps.capabilities) {
		return { ok: false, level: "error", text: "Capabilities service is unavailable." };
	}

	const sessionId = resolveSessionId(ctx, deps);
	const imageModel: OmpModel = {
		id: getImageCapabilityModelId(deps.testModelTag === true),
		name: "Antigravity Image Generator",
		provider: deps.providerId,
		api: "google-generative-ai",
		kind: "image",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	};

	try {
		const res = await deps.capabilities.generateImage(imageModel, { prompt }, { sessionId });
		const imageLines = res.images.map(
			(img, idx) =>
				`  #${idx + 1}: ${img.mimeType}${img.size ? ` (${img.size})` : ""} · ${Math.round((img.data.length * 3) / 4 / 1024)} KB`,
		);
		const lines = [
			`Generated ${res.images.length} image(s) via Antigravity (${res.model ?? imageModel.id}):`,
			...imageLines,
		];
		if (res.text && res.text.trim()) {
			lines.push("", res.text.trim());
		}
		return { ok: true, level: "info", text: lines.join("\n") };
	} catch (error) {
		return {
			ok: false,
			level: "error",
			text: `Image generation failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

async function handleDirectMedia(
	args: readonly string[],
	ctx: OmpCommandContext,
	deps: AgyCommandDeps,
): Promise<AgyCommandResult> {
	const filePath = args[0]?.trim();
	if (!filePath) {
		return { ok: false, level: "error", text: "Usage: /agy media <path> [prompt]" };
	}
	if (!deps.capabilities) {
		return { ok: false, level: "error", text: "Capabilities service is unavailable." };
	}

	const prompt = args.slice(1).join(" ").trim() || undefined;
	const sessionId = resolveSessionId(ctx, deps);

	try {
		const res = await deps.capabilities.inspectMedia({
			paths: [filePath],
			prompt,
			cwd: ctx.cwd,
			sessionId,
		});
		const meta = res.fileDetails?.[0]
			? ` (${res.fileDetails[0].mediaKind}, ${Math.max(1, Math.round(res.fileDetails[0].sizeBytes / 1024))} KB${res.fileDetails[0].dimensions ? `, ${res.fileDetails[0].dimensions}` : ""})`
			: "";
		return {
			ok: true,
			level: "info",
			text: `Antigravity Media [${path.basename(filePath)}${meta} · ${res.profileId}]:\n${res.text || "(no summary returned)"}`,
		};
	} catch (error) {
		return {
			ok: false,
			level: "error",
			text: `Media inspection failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

async function handleDirectResearch(
	args: readonly string[],
	ctx: OmpCommandContext,
	deps: AgyCommandDeps,
): Promise<AgyCommandResult> {
	let scope: "both" | "codebase" | "web" = "both";
	let effort: Effort = "medium";
	const queryParts: string[] = [];

	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--scope") {
			const val = args[++i];
			if (val === "both" || val === "codebase" || val === "web") {
				scope = val;
			} else {
				return { ok: false, level: "error", text: "Invalid --scope. Expected both, codebase, or web." };
			}
		} else if (arg === "--effort") {
			const val = args[++i];
			if (val === "low" || val === "medium" || val === "high" || val === "xhigh") {
				effort = val;
			} else {
				return { ok: false, level: "error", text: "Invalid --effort. Expected low, medium, high, or xhigh." };
			}
		} else {
			queryParts.push(arg);
		}
	}

	const query = queryParts.join(" ").trim();
	if (!query) {
		return {
			ok: false,
			level: "error",
			text: "Usage: /agy research [--scope both|codebase|web] [--effort low|medium|high|xhigh] <query>",
		};
	}
	if (!deps.capabilities) {
		return { ok: false, level: "error", text: "Capabilities service is unavailable." };
	}

	const sessionId = resolveSessionId(ctx, deps);
	try {
		const res = await deps.capabilities.runResearch({
			query,
			scope,
			effort,
			cwd: ctx.cwd,
			sessionId,
		});
		return {
			ok: true,
			level: "info",
			text: `Antigravity Research [${res.scope} · ${res.profileId}]:\n${res.text || "(no research summary returned)"}`,
		};
	} catch (error) {
		return {
			ok: false,
			level: "error",
			text: `Research failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

function handleSteps(args: readonly string[], deps: AgyCommandDeps): AgyCommandResult {
	const requested = args[0]?.toLowerCase();
	if (!requested) {
		return {
			ok: true,
			level: "info",
			text: `Current ACP step display mode: ${deps.getStepDisplay()}. Usage: /agy steps <inline|cards|off>`,
		};
	}

	if (requested !== "inline" && requested !== "cards" && requested !== "off") {
		return {
			ok: false,
			level: "error",
			text: `Invalid step display mode "${requested}". Expected one of: inline, cards, off.`,
		};
	}

	const config = deps.profileStore.load();
	config.stepDisplay = requested;
	deps.profileStore.save(config);
	deps.setStepDisplay(requested);

	return {
		ok: true,
		level: "info",
		text: `Set native ACP step display mode to "${requested}".`,
	};
}

function handleSilence(args: readonly string[], deps: AgyCommandDeps): AgyCommandResult {
	const raw = args[0]?.trim().toLowerCase();
	const currentMs = deps.getSilenceWarningMs?.() ?? deps.profileStore.load().silenceWarningMs ?? 600_000;

	if (!raw) {
		const formatted = currentMs <= 0 ? "off" : `${Math.max(1, Math.round(currentMs / 60_000))}m`;
		return {
			ok: true,
			level: "info",
			text: `Current quiet-turn warning interval: ${formatted}. Usage: /agy silence <minutes|off>`,
		};
	}

	let nextMs: number;
	if (raw === "off" || raw === "0" || raw === "0m" || raw === "disable" || raw === "none") {
		nextMs = 0;
	} else {
		const match = /^(\d+(?:\.\d+)?)m?$/.exec(raw);
		const minutes = match?.[1] ? Number(match[1]) : Number.NaN;
		if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1_440) {
			return {
				ok: false,
				level: "error",
				text: `Invalid silence interval "${raw}". Expected "off" or minutes between 1 and 1440 (e.g. 10, 30, off).`,
			};
		}
		nextMs = Math.round(minutes * 60_000);
	}

	const config = deps.profileStore.load();
	config.silenceWarningMs = nextMs;
	deps.profileStore.save(config);
	deps.setSilenceWarningMs?.(nextMs);

	return {
		ok: true,
		level: "info",
		text:
			nextMs <= 0
				? "Disabled quiet-turn silence warnings (silenceWarningMs=0)."
				: `Set quiet-turn silence warning interval to ${Math.round(nextMs / 60_000)}m (applies to new turns).`,
	};
}

function renderHelpText(): string {
	return [
		"Antigravity ACP commands (/agy, /antigravity):",
		"  /agy accounts                                            List profiles, storage, and cooldowns",
		"  /agy login <id> [--method oauth-personal|oauth-business|gemini-api-key|agent-platform|terminal-login]",
		"                  [--project <p>] [--location <l>] [--api-key-env <VAR>] [--isolated|--default]",
		"  /agy logout <id> [--revoke] [--force]                    Revoke/remove profile",
		"  /agy use <id> | /agy unpin                               Pin or clear explicit session profile",
		"  /agy status [--verbose]                                  Active profile, mode, hosts, logs",
		"  /agy quota [--refresh] [profileId]                       On-demand Gemini & 3P quota buckets",
		"  /agy mode [default|accept-edits|auto|plan]               View or set ACP session mode",
		"  /agy models [--refresh]                                  List chat + @image/@web models",
		"  /agy conversations [list|attach <id>|close|compact|clean] Manage conversations (--dry-run default)",
		"  /agy doctor [--prune] [--credits]                        Read-only health check & artifact prune",
		"  /agy profile <id> [--enable|--disable] [--priority <n>] [--reserve <pct>] [--budget <usd>] [--sandbox on|off] [--telemetry on|off]",
		"  /agy routing [--bind-workspace <id> [--overflow <a,b>] [--allow-paid-overflow]] [--unbind]",
		"  /agy cmd <name> [args]                                   Dispatch allowlisted ACP command",
		"  /agy panel                                               Interactive accounts/quota/mode overlay (Alt+G)",
		"  /agy image <prompt> | media <path> [prompt] | research <query>",
		"  /agy steps <inline|cards|off> | silence <min|off>        Display & quiet-turn settings",
		"  /agy help                                                Show this help message",
		"",
		"Universal OMP capabilities (available to all models):",
		"  @image  antigravity-image-generator          Native OMP `generate_image` via agy `image-generator`",
		"  @web    google                               Native OMP `web_search` via agy `search_web`",
		"  tools   antigravity_inspect_media            Read-only local audio/video/PDF/image analysis",
		"          antigravity_research                 Read-only codebase/web research subagent",
		"          antigravity_workflow                 Parallel/staged Python `run_workflow` orchestration",
		"          antigravity_browser                  External web browsing/verification (`/browser`)",
	].join("\n");
}
