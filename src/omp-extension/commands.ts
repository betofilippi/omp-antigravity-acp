/**
 * `/agy` (and non-colliding `/antigravity` alias) slash command suite for OMP.
 *
 * Every line sent to OMP's UI is sanitized (tabs expanded, control characters
 * stripped, secrets redacted via `redactSecrets`). Zero external dependencies.
 */

import { classifyModelFamily, redactSecrets } from "../core/compliance.ts";
import type {
	AccountProfile,
	AcpAuthMethodId,
	AgyCommandRunner,
	CooldownEntry,
	ModelFamily,
	ProfileKind,
	ProfilesConfigFile,
	ProfileStorageMode,
	QuotaBucket,
	QuotaSnapshot,
	RouteRequest,
	RoutingRule,
} from "../core/types.ts";
import type {
	OmpAgentIdentity,
	OmpCommandContext,
	OmpExtensionApi,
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
	bindWorkspace(projectRoot: string, profileId: string): RoutingRule | void;
	inspectEffectiveRule(request: RouteRequest): CommandEffectiveRuleInfo | RoutingRule | undefined;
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
}

export interface AgyCommandDeps {
	providerId: string;
	binaryPath: string;
	runner?: AgyCommandRunner;
	profileStore: CommandProfileStoreLike;
	accountRouter: CommandAccountRouterLike;
	usageService: CommandUsageServiceLike;
	hostPool: CommandHostPoolLike;
	getStepDisplay: () => StepDisplayMode;
	setStepDisplay: (mode: StepDisplayMode) => void;
	getSilenceWarningMs?: () => number;
	setSilenceWarningMs?: (ms: number) => void;
	getSessionId?: (ctx: OmpCommandContext) => string;
	onStatusChanged?: (ctx: OmpCommandContext) => void;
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
]);

const VALID_PROFILE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

const SUBCOMMANDS: ReadonlyArray<{ name: string; description: string }> = [
	{ name: "accounts", description: "List registered Antigravity profiles and cooldown status" },
	{ name: "login", description: "Register profile and run official `agy acp --login`" },
	{ name: "logout", description: "Remove an isolated Antigravity profile" },
	{ name: "use", description: "Pin current session to a specific profile" },
	{ name: "unpin", description: "Clear explicit profile pin for current session" },
	{ name: "status", description: "Show active profile, host pool, and cooldown state" },
	{ name: "quota", description: "Fetch on-demand Gemini & 3P quota buckets (`--refresh`)" },
	{ name: "routing", description: "Inspect routing rules or `--bind-workspace <profileId>`" },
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
		// Strip ANSI CSI escape sequences (ESC [ ... final-byte) cleanly.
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

	if (sub === "use" || sub === "logout" || sub === "login" || sub === "quota") {
		const matches = profileIds
			.filter(id => id.toLowerCase().startsWith(argNeedle))
			.map(id => ({ value: `${sub} ${id}`, label: id }));
		return matches.length > 0 ? matches : null;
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
		if ("--bind-workspace".startsWith(argNeedle)) {
			return [{ value: "routing --bind-workspace ", label: "--bind-workspace <profileId>" }];
		}
	}

	return null;
}

/**
 * Register Antigravity slash commands on OMP.
 *
 * - When `providerId === "antigravity"` (primary/replaced mode), registers `/agy`
 *   plus `/antigravity` as a non-colliding alias.
 * - When `providerId !== "antigravity"` (side-by-side mode, e.g. `antigravity-native`),
 *   registers `/antigravity` as primary and skips `/agy` unless explicitly opted in
 *   via `OMP_ANTIGRAVITY_REGISTER_AGY_ALIAS=1`, avoiding any conflict with a legacy
 *   `/agy` bridge loaded alongside this extension.
 */
export function registerAgyCommands(
	pi: OmpExtensionApi,
	deps: AgyCommandDeps,
): { registeredNames: string[] } {
	const description = "Manage Antigravity ACP profiles, routing, quota, and step display";
	const handler = async (args: string, ctx: OmpCommandContext): Promise<void> => {
		const result = await executeAgyCommand(args, ctx, deps);
		ctx.ui.notify(sanitizeDisplayText(result.text), result.level);
	};
	const getArgumentCompletions = (prefix: string) => {
		const ids = deps.profileStore.listProfiles().map(p => p.id);
		return getAgyCommandCompletions(prefix, ids);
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
		// Runtime action methods (including `pi.getCommands()`) throw
		// `ExtensionRuntimeNotInitializedError` during extension loading in OMP 19.4.1+.
		// Fall through and let the try/catch around `registerCommand` handle collisions.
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
			result = handleStatus(ctx, deps);
			break;
		case "quota":
			result = await handleQuota(rest, ctx, deps);
			break;
		case "routing":
			result = handleRouting(rest, ctx, deps);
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

function resolveSessionId(ctx: OmpCommandContext, deps: AgyCommandDeps): string {
	if (deps.getSessionId) return deps.getSessionId(ctx);
	const fromManager = ctx.sessionManager?.getSessionId?.();
	return fromManager && fromManager.trim().length > 0 ? fromManager : "interactive-default";
}

function resolveCurrentModelContext(ctx: OmpCommandContext): { modelId: string; modelFamily: ModelFamily } {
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
	ctx: OmpCommandContext,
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
	let allowUnsafeMacOs = false;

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
					text: "Invalid --method. Expected one of: oauth-personal, oauth-business, gemini-api-key, agent-platform.",
				};
			}
			methodFlag = val as AcpAuthMethodId;
		} else if (arg.startsWith("--method=")) {
			const val = arg.slice("--method=".length);
			if (!VALID_AUTH_METHODS.has(val as AcpAuthMethodId)) {
				return {
					ok: false,
					level: "error",
					text: "Invalid --method. Expected one of: oauth-personal, oauth-business, gemini-api-key, agent-platform.",
				};
			}
			methodFlag = val as AcpAuthMethodId;
		} else if (arg === "--label") {
			labelFlag = args[++i];
		} else if (arg === "--env") {
			apiKeyEnvVarFlag = args[++i];
		} else if (!arg.startsWith("-") && !profileId) {
			profileId = arg;
		} else {
			return {
				ok: false,
				level: "error",
				text: `Unexpected argument "${arg}". Usage: /agy login <id> [--isolated|--default] [--method oauth-personal|oauth-business|gemini-api-key|agent-platform]`,
			};
		}
	}

	if (!profileId || !VALID_PROFILE_ID_RE.test(profileId)) {
		return {
			ok: false,
			level: "error",
			text: "Usage: /agy login <id> [--isolated|--default] [--method oauth-personal|oauth-business|gemini-api-key|agent-platform]",
		};
	}

	const existing = deps.profileStore.getProfile(profileId);
	const authMethod: AcpAuthMethodId = methodFlag ?? existing?.authMethod ?? "oauth-personal";
	const storage: ProfileStorageMode =
		storageFlag ?? existing?.storage ?? (profileId === "default" ? "default" : "isolated");

	let kind: ProfileKind = "agy-acp";
	let billingClass: "subscription" | "metered" = "subscription";
	if (authMethod === "gemini-api-key") {
		kind = "gemini-api-key";
		billingClass = "metered";
	} else if (authMethod === "agent-platform") {
		kind = "agent-platform";
		billingClass = "metered";
	}

	const existingList = deps.profileStore.listProfiles();
	const nextPriority = existing?.priority ?? existingList.length;

	const profile: AccountProfile = {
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

	for (const arg of args) {
		if (arg === "--force") {
			force = true;
		} else if (!arg.startsWith("-") && !profileId) {
			profileId = arg;
		} else {
			return {
				ok: false,
				level: "error",
				text: `Unexpected argument "${arg}". Usage: /agy logout <id> [--force]`,
			};
		}
	}

	if (!profileId) {
		return { ok: false, level: "error", text: "Usage: /agy logout <id> [--force]" };
	}

	const existing = deps.profileStore.getProfile(profileId);
	if (!existing) {
		return { ok: false, level: "error", text: `Profile "${profileId}" not found.` };
	}

	if (existing.storage === "default" && !force) {
		return {
			ok: false,
			level: "warning",
			text: `Profile "${profileId}" uses default ~/.gemini storage. Pass --force to unregister it (your ~/.gemini credentials remain untouched; run \`agy acp\` auth/logout directly to sign out globally).`,
		};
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
		text: deleteIsolatedDir
			? `Removed isolated Antigravity profile "${profileId}" and deleted its isolated profile directory.`
			: `Unregistered default Antigravity profile "${profileId}" (~/.gemini credentials left untouched).`,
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

function handleStatus(ctx: OmpCommandContext, deps: AgyCommandDeps): AgyCommandResult {
	const nowMs = deps.nowMs?.() ?? Date.now();
	const active = resolveEffectiveProfileId(ctx, deps);
	const profile = deps.profileStore.getProfile(active.profileId);
	const poolStats = deps.hostPool.stats() as CommandHostPoolStats;
	const cooldowns = deps.accountRouter.getCooldowns();
	const activeCooldowns = cooldowns.filter(c => c.state !== "healthy");

	const agentHints = resolveAgentRoutingHints(ctx.agent);
	const lines: string[] = [
		`Provider: ${deps.providerId}`,
		`Active profile: ${active.profileId} (${profile ? `${profile.kind}, ${profile.billingClass}, ${profile.storage}` : "unknown"})`,
		`Selection reason: ${active.source}`,
		`Step display: ${deps.getStepDisplay()}`,
	];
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

	return {
		ok: true,
		level: "info",
		text: lines.join("\n"),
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

	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--bind-workspace") {
			bindProfileId = args[++i];
			if (!bindProfileId) {
				return {
					ok: false,
					level: "error",
					text: "Missing <profileId>. Usage: /agy routing [--bind-workspace <profileId>]",
				};
			}
		} else if (arg.startsWith("--bind-workspace=")) {
			bindProfileId = arg.slice("--bind-workspace=".length);
		} else {
			return {
				ok: false,
				level: "error",
				text: `Unexpected argument "${arg}". Usage: /agy routing [--bind-workspace <profileId>]`,
			};
		}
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
		deps.accountRouter.bindWorkspace(ctx.cwd, bindProfileId);
		deps.accountRouter.saveState?.();
		deps.onStatusChanged?.(ctx);
		return {
			ok: true,
			level: "info",
			text: `Bound workspace "${sanitizeSingleLine(ctx.cwd, 120)}" to profile "${bindProfileId}".`,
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
		"  /agy accounts                                List profiles, storage, and cooldowns",
		"  /agy login <id> [--isolated|--default] [--method oauth-personal|oauth-business|gemini-api-key|agent-platform]",
		"  /agy logout <id> [--force]                   Remove isolated profile directory",
		"  /agy use <id>                                Pin current session to profile",
		"  /agy unpin                                   Clear explicit session pin",
		"  /agy status                                  Active profile, host pool, and cooldowns",
		"  /agy quota [--refresh] [profileId]           On-demand Gemini & 3P quota buckets",
		"  /agy routing [--bind-workspace <profileId>]  Inspect rules or bind current cwd",
		"  /agy steps <inline|cards|off>                Toggle native ACP step traces",
		"  /agy silence <minutes|off>                   Configure quiet-turn warning interval",
		"  /agy help                                    Show this help message",
		"",
		"Universal OMP capabilities (available to all models):",
		"  @image  antigravity-image-generator          Native OMP `generate_image` via agy `image-generator`",
		"  @web    google                               Native OMP `web_search` via agy `search_web`",
		"  tools   antigravity_inspect_media            Read-only local audio/video/PDF/image analysis",
		"          antigravity_research                 Read-only codebase/web research subagent",
		"          antigravity_workflow                 Parallel/staged Python `run_workflow` orchestration",
	].join("\n");
}
