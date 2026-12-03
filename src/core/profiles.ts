/**
 * Dual-mode Antigravity profile registry and process-environment builder.
 *
 * Supports:
 * - Zero-config `default` profile using the user's native `~/.gemini` and OS keyring.
 * - Named `isolated` profiles (e.g. `work`, `personal`, `client-a`) under
 *   `<rootDir>/profiles/<id>/.gemini/{antigravity-cli,config}` with `0700` dirs
 *   and `0600` metadata files, strict `realpath` containment, and zero symlinks.
 * - Metered overflow profiles (`gemini-api-key`, `agent-platform`) whose API keys
 *   are resolved dynamically from parent environment variables and NEVER written to disk.
 *
 * Strictly Google ToS §6 compliant: `agy` exclusively owns all OAuth sign-in and
 * token storage via official `agy acp --login`.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	AGY_DISABLE_AUTO_UPDATE_ENV_KEY,
	AGY_DISABLE_AUTO_UPDATE_ENV_VALUE,
	ISOLATED_PROFILE_SCRUB_ENV_KEYS,
	assertCompliantAgyArgs,
	redactSecrets,
} from "./compliance.ts";
import type {
	AccountProfile,
	AcpAuthMethodId,
	AgyCommandRunner,
	AgyProcessKnobs,
	BillingClass,
	BridgeLogger,
	Clock,
	ProfileKind,
	ProfileStorageMode,
	ProfilesConfigFile,
	RoutingRule,
	SubprocessResult,
} from "./types.ts";

// ============================================================================
// Constants & Validation Helpers
// ============================================================================

const DEFAULT_PROFILE_ID = "default";
const AGY_APP_DATA_DIR_NAME = "antigravity-cli";
const DEFAULT_MAX_LOG_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_LOGIN_TIMEOUT_MS = 300_000;
const DEFAULT_CONVERSATIONS_TIMEOUT_MS = 30_000;
const DEFAULT_REMOTE_CONTROL_TIMEOUT_MS = 10_000;
const MAX_REMOTE_CONTROL_TIMEOUT_MS = 30_000;
const AUTH_URL_RE = /https:\/\/[^\s"'<>]+/i;
const AUTH_CODE_PROMPT_RE = /paste the authorization code|press enter|enter.*authorization code/i;
const SAFE_PROFILE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SAFE_ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_AUTO_COMPACT_RE = /^\d+(?:\.\d+)?(?:[kKmMgG]|%)?$/;
const SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_MIN_SIZE_RE = /^\d+(?:\.\d+)?(?:[BKMGT]B?)?$/i;
const SAFE_DURATION_RE = /^\d+(?:[smhdw])$/i;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const RAW_SECRET_PREFIX_RE = /^(?:ya29\.|AIza[0-9A-Za-z_-]{20,}|1\/\/[0-9A-Za-z_-]{15,}|sk-[A-Za-z0-9_-]{15,}|Bearer\s+)/i;

const VALID_CONVERSATIONS_SUBCOMMANDS: ReadonlySet<string> = new Set<ConversationsSubcommand>([
	"list",
	"compact",
	"clean",
]);

const VALID_PROFILE_KINDS: ReadonlySet<string> = new Set<ProfileKind>([
	"agy-acp",
	"gemini-api-key",
	"agent-platform",
]);

const VALID_AUTH_METHODS: ReadonlySet<string> = new Set<AcpAuthMethodId>([
	"oauth-personal",
	"oauth-business",
	"gemini-api-key",
	"agent-platform",
	"terminal-login",
]);

const VALID_BILLING_CLASSES: ReadonlySet<string> = new Set<BillingClass>(["subscription", "metered"]);
const VALID_STORAGE_MODES: ReadonlySet<string> = new Set<ProfileStorageMode>(["default", "isolated"]);

const SYSTEM_CLOCK: Clock = {
	now: () => Date.now(),
};

// ============================================================================
// Exported Interfaces & Default Runner
// ============================================================================

export type { AgyProcessKnobs } from "./types.ts";

export type AccountProfileWithKnobs = AccountProfile & AgyProcessKnobs;
export type ProfilesConfigWithKnobs = ProfilesConfigFile & AgyProcessKnobs;

export interface BuildAgyRuntimeEnvOptions extends AgyProcessKnobs {
	allowUnsafeMacOsIsolated?: boolean;
}

export type ConversationsSubcommand = "list" | "compact" | "clean";

export interface RunConversationsCommandOptions {
	binaryPath: string;
	runner?: AgyCommandRunner;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Must be explicitly `true` to modify disk on `compact`/`clean`; defaults to `--dry-run`. */
	confirm?: boolean;
	/** `list` option: maximum conversations to show (`0` for all). */
	limit?: number;
	/** `list` option: sort order (`"size"` | `"age"`). */
	sort?: "size" | "age";
	/** `compact` option: restore conversations from pre-compact backups. */
	undo?: boolean;
	/** `compact` option: delete pre-compact backups. */
	deleteBackups?: boolean;
	/** `clean` option: keep N most recently modified conversations. */
	keepRecent?: number;
	/** `clean` option: minimum size threshold (e.g. `"50MB"`, `"1GB"`). */
	minSize?: string;
	/** `clean` option: minimum age threshold (e.g. `"30d"`, `"2w"`, `"24h"`). */
	olderThan?: string;
	/** Optional conversation IDs for `compact` or `clean`. */
	ids?: readonly string[];
}

export interface ConversationsCommandResult {
	ok: boolean;
	subcommand: ConversationsSubcommand;
	dryRun: boolean;
	exitCode: number;
	stdout: string;
	stderr: string;
}

export interface RunRemoteControlStatusOptions {
	binaryPath: string;
	runner?: AgyCommandRunner;
	timeoutMs?: number;
	signal?: AbortSignal;
}

export interface RemoteControlStatusResult {
	ok: boolean;
	active: boolean;
	status: "active" | "inactive" | "unknown";
	exitCode: number;
	stdout: string;
	stderr: string;
}

export interface ProfileEnvBuild {
	args: string[];
	env: Record<string, string | undefined>;
	geminiDir?: string;
	appDataDir?: string;
	profileHome?: string;
}

export interface ProfileStoreOptions {
	rootDir: string;
	platform?: NodeJS.Platform;
	env?: Record<string, string | undefined>;
	clock?: Clock;
	logger?: BridgeLogger;
}

export interface IsolatedProfileDirs {
	profileRoot: string;
	geminiDir: string;
	appDataDir: string;
	configDir: string;
}

export interface MacOsKeychainSafetyReport {
	safe: boolean;
	platform: NodeJS.Platform;
	warning?: string;
	recommendation?: string;
}

export interface RemoveProfileOptions {
	deleteIsolatedDir?: boolean;
	force?: boolean;
}

export interface PruneArtifactsResult {
	removedLogs: number;
	removedLocks: number;
}

export interface OfficialLoginCodePrompt {
	authUrl?: string;
	promptText: string;
}

export interface OfficialLoginOptions {
	binaryPath: string;
	runner?: AgyCommandRunner;
	timeoutMs?: number;
	signal?: AbortSignal;
	allowUnsafeMacOsIsolated?: boolean;
	/** Optional live callback invoked with redacted stdout/stderr chunks during default Bun login. */
	onOutput?: (chunk: string) => void;
	/**
	 * Optional interactive callback invoked when `agy acp --login` prints its OAuth
	 * URL and requests the pasted authorization code / callback URL on stdin.
	 */
	promptForCode?: (prompt: OfficialLoginCodePrompt) => Promise<string | undefined>;
}

export interface OfficialLoginResult {
	ok: boolean;
	exitCode: number;
	stdout: string;
	stderr: string;
	authUrl?: string;
	macOsSafety: MacOsKeychainSafetyReport;
}

interface BunSubprocessExecOptions {
	cwd?: string;
	env: Record<string, string | undefined>;
	timeoutMs?: number;
	signal?: AbortSignal;
	onOutput?: (chunk: string) => void;
	promptForCode?: (prompt: OfficialLoginCodePrompt) => Promise<string | undefined>;
}

async function readStreamWithCallback(
	stream: ReadableStream<Uint8Array>,
	onOutput?: (chunk: string) => void,
): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder("utf-8");
	let collected = "";

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;

			const text = decoder.decode(value, { stream: true });
			if (text) {
				collected += text;
				if (onOutput) {
					try {
						onOutput(text);
					} catch {
						// Never let UI output callbacks disrupt stream draining.
					}
				}
			}
		}

		const tail = decoder.decode();
		if (tail) {
			collected += tail;
			if (onOutput) {
				try {
					onOutput(tail);
				} catch {
					// Ignore callback errors.
				}
			}
		}
		return collected;
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// Ignore stream release errors.
		}
	}
}

async function execBunSubprocess(
	binaryPath: string,
	args: string[],
	options: BunSubprocessExecOptions,
): Promise<SubprocessResult> {
	if (options.signal?.aborted) {
		return {
			exitCode: 130,
			stdout: "",
			stderr: "Command aborted.",
		};
	}

	const cleanEnv: Record<string, string> = {};
	for (const [key, value] of Object.entries(options.env)) {
		if (value !== undefined) {
			cleanEnv[key] = value;
		}
	}

	const interactive = typeof options.promptForCode === "function";
	const proc = Bun.spawn([binaryPath, ...args], {
		cwd: options.cwd,
		env: cleanEnv,
		stdin: interactive ? "pipe" : "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});

	let timedOut = false;
	let aborted = false;
	let timer: Timer | undefined;
	let killTimer: Timer | undefined;
	let stdinClosed = !interactive;
	let promptTriggered = false;
	let combinedOutput = "";
	let detectedAuthUrl: string | undefined;

	const closeStdinSafely = (): void => {
		if (stdinClosed) return;
		stdinClosed = true;
		try {
			const sink = proc.stdin;
			if (sink && typeof sink !== "number") {
				sink.end();
			}
		} catch {
			// Ignore broken pipe / already exited.
		}
	};

	const maybeTriggerCodePrompt = (chunk: string): void => {
		if (!interactive || !options.promptForCode) return;
		combinedOutput += chunk;
		if (!detectedAuthUrl) {
			const urlMatch = combinedOutput.match(AUTH_URL_RE);
			if (urlMatch?.[0]) {
				detectedAuthUrl = urlMatch[0];
			}
		}
		if (promptTriggered) return;
		if (!AUTH_CODE_PROMPT_RE.test(combinedOutput)) return;

		promptTriggered = true;
		const promptFn = options.promptForCode;
		const snapshotPrompt = combinedOutput;
		const snapshotUrl = detectedAuthUrl;
		void Promise.resolve()
			.then(() => promptFn({ authUrl: snapshotUrl, promptText: snapshotPrompt }))
			.then(code => {
				if (aborted || timedOut || stdinClosed) return;
				const trimmed = typeof code === "string" ? code.trim() : "";
				const sink = proc.stdin;
				if (trimmed.length > 0 && sink && typeof sink !== "number") {
					try {
						sink.write(`${trimmed}\n`);
						sink.flush();
					} catch {
						// Process may have exited early.
					}
				}
				closeStdinSafely();
			})
			.catch(() => {
				closeStdinSafely();
			});
	};

	const handleChunk = (chunk: string): void => {
		maybeTriggerCodePrompt(chunk);
		options.onOutput?.(chunk);
	};

	const killProc = (): void => {
		try {
			proc.kill("SIGTERM");
		} catch {
			// Already exited.
		}
		if (killTimer === undefined) {
			killTimer = setTimeout(() => {
				try {
					proc.kill("SIGKILL");
				} catch {
					// Already exited.
				}
			}, 500);
			killTimer.unref?.();
		}
	};

	const onAbort = (): void => {
		aborted = true;
		killProc();
	};

	if (options.signal) {
		if (options.signal.aborted) {
			onAbort();
		} else {
			options.signal.addEventListener("abort", onAbort, { once: true });
		}
	}

	if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
		timer = setTimeout(() => {
			timedOut = true;
			killProc();
		}, options.timeoutMs);
		timer.unref?.();
	}

	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			readStreamWithCallback(proc.stdout, interactive || options.onOutput ? handleChunk : undefined),
			readStreamWithCallback(proc.stderr, interactive || options.onOutput ? handleChunk : undefined),
			proc.exited,
		]);

		if (timedOut) {
			return {
				exitCode: exitCode === 0 ? 124 : exitCode,
				stdout,
				stderr: stderr
					? `${stderr}\nCommand timed out after ${options.timeoutMs}ms.`
					: `Command timed out after ${options.timeoutMs}ms.`,
			};
		}
		if (aborted) {
			return {
				exitCode: exitCode === 0 ? 130 : exitCode,
				stdout,
				stderr: stderr ? `${stderr}\nCommand aborted.` : "Command aborted.",
			};
		}
		return { exitCode, stdout, stderr };
	} finally {
		closeStdinSafely();
		if (timer !== undefined) clearTimeout(timer);
		if (killTimer !== undefined) clearTimeout(killTimer);
		options.signal?.removeEventListener("abort", onAbort);
	}
}

/**
 * Default Bun subprocess runner implementing `AgyCommandRunner`.
 */
export function createBunAgyCommandRunner(): AgyCommandRunner {
	return {
		async exec(binaryPath, args, options): Promise<SubprocessResult> {
			return execBunSubprocess(binaryPath, args, options);
		},
	};
}

/**
 * Validate a profile identifier strictly against path traversal and unsafe characters.
 */
export function validateProfileId(profileId: string): string {
	const trimmed = profileId.trim();
	if (!trimmed || trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
		throw new Error(`Invalid profile id "${profileId}": path separators and traversal segments are forbidden.`);
	}
	if (!SAFE_PROFILE_ID_RE.test(trimmed)) {
		throw new Error(
			`Invalid profile id "${profileId}": must match ${SAFE_PROFILE_ID_RE.source} (alphanumeric, hyphens, underscores).`,
		);
	}
	return trimmed;
}

// ============================================================================
// ProfileStore
// ============================================================================

export class ProfileStore {
	readonly #rootDir: string;
	readonly #configPath: string;
	readonly #profilesDir: string;
	readonly #platform: NodeJS.Platform;
	readonly #env: Record<string, string | undefined>;
	readonly #clock: Clock;
	readonly #logger?: BridgeLogger;
	readonly #conversationsQueues = new Map<string, Promise<unknown>>();

	constructor(options: ProfileStoreOptions) {
		this.#rootDir = path.resolve(options.rootDir);
		this.#configPath = path.join(this.#rootDir, "profiles.json");
		this.#profilesDir = path.join(this.#rootDir, "profiles");
		this.#platform = options.platform ?? process.platform;
		this.#env = options.env ?? process.env;
		this.#clock = options.clock ?? SYSTEM_CLOCK;
		this.#logger = options.logger;
	}

	get rootDir(): string {
		return this.#rootDir;
	}

	get configPath(): string {
		return this.#configPath;
	}

	get profilesDir(): string {
		return this.#profilesDir;
	}

	/**
	 * Load profiles configuration from `<rootDir>/profiles.json`.
	 * Auto-creates a sane default config with 1 `default` profile on first run.
	 */
	load(): ProfilesConfigWithKnobs {
		if (!fs.existsSync(this.#configPath)) {
			const initial = this.#createDefaultConfig();
			this.save(initial);
			return structuredClone(initial);
		}

		try {
			const raw = fs.readFileSync(this.#configPath, "utf8");
			const parsed = JSON.parse(raw) as unknown;
			return this.#normalizeConfig(parsed);
		} catch (err) {
			this.#logger?.warn("Failed to load profiles.json; falling back to default configuration", {
				configPath: this.#configPath,
				error: err instanceof Error ? redactSecrets(err.message) : String(err),
			});
			return structuredClone(this.#createDefaultConfig());
		}
	}

	/**
	 * Atomically persist `ProfilesConfigFile` with `0o700` parent dir and `0o600` file mode.
	 * Strips unknown fields, rejects raw API keys in `apiKeyEnvVar`, and redacts secrets/emails.
	 */
	save(config: ProfilesConfigWithKnobs): void {
		const sanitized = this.#sanitizeConfigForDisk(config);
		const serialized = `${JSON.stringify(sanitized, null, 2)}\n`;

		this.#ensureDirectoryMode(this.#rootDir, 0o700);
		const tmpName = `.profiles.json.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
		const tmpPath = path.join(this.#rootDir, tmpName);

		try {
			fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
			fs.chmodSync(tmpPath, 0o600);
			fs.renameSync(tmpPath, this.#configPath);
		} catch (err) {
			try {
				if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
			} catch {
				// Best-effort cleanup.
			}
			throw err;
		}
	}

	getProfile(id: string): AccountProfileWithKnobs | undefined {
		const config = this.load();
		return config.profiles.find(profile => profile.id === id);
	}

	listProfiles(): AccountProfileWithKnobs[] {
		return this.load().profiles;
	}

	upsertProfile(profile: AccountProfileWithKnobs): AccountProfileWithKnobs {
		const sanitizedProfile = this.#sanitizeProfile(profile);
		const config = this.load();
		const existingIdx = config.profiles.findIndex(item => item.id === sanitizedProfile.id);

		if (existingIdx >= 0) {
			const existing = config.profiles[existingIdx];
			sanitizedProfile.createdAt = existing?.createdAt ?? sanitizedProfile.createdAt;
			config.profiles[existingIdx] = sanitizedProfile;
		} else {
			sanitizedProfile.createdAt = sanitizedProfile.createdAt ?? new Date(this.#clock.now()).toISOString();
			config.profiles.push(sanitizedProfile);
		}

		this.save(config);
		return structuredClone(sanitizedProfile);
	}

	removeProfile(id: string, options?: RemoveProfileOptions): boolean {
		const config = this.load();
		const idx = config.profiles.findIndex(profile => profile.id === id);
		if (idx < 0) return false;

		const target = config.profiles[idx];
		if (!target) return false;

		if ((target.id === DEFAULT_PROFILE_ID || target.storage === "default") && options?.force !== true) {
			throw new Error(
				`Refusing to remove default profile "${target.id}" without { force: true } to protect ~/.gemini.`,
			);
		}

		config.profiles.splice(idx, 1);

		// Clean references in routing rules.
		for (const rule of config.rules) {
			if (rule.overflow) {
				rule.overflow = rule.overflow.filter(overflowId => overflowId !== id);
			}
		}

		if (config.defaultProfileId === id) {
			const replacement = config.profiles.find(profile => profile.enabled) ?? config.profiles[0];
			config.defaultProfileId = replacement?.id ?? DEFAULT_PROFILE_ID;
		}

		this.save(config);

		if (options?.deleteIsolatedDir === true && target.storage === "isolated") {
			this.#removeIsolatedProfileDir(target.id);
		}

		return true;
	}

	/**
	 * Create `<rootDir>/profiles/<sanitizedId>/.gemini/{antigravity-cli,config}` with `0o700`,
	 * rejecting path traversal and symlinks via `lstatSync` and `realpathSync` containment checks.
	 * NEVER creates cross-profile symlinks.
	 */
	ensureIsolatedDirs(profileId: string): IsolatedProfileDirs {
		const sanitizedId = validateProfileId(profileId);
		this.#assertNotSymlink(this.#rootDir);
		this.#ensureDirectoryMode(this.#rootDir, 0o700);
		this.#assertNotSymlink(this.#profilesDir);
		this.#ensureDirectoryMode(this.#profilesDir, 0o700);
		this.#assertContainedRealPath(fs.realpathSync(this.#rootDir), this.#profilesDir);

		const realProfilesBase = fs.realpathSync(this.#profilesDir);
		const profileRoot = path.join(this.#profilesDir, sanitizedId);
		const geminiDir = path.join(profileRoot, ".gemini");
		const appDataDir = path.join(geminiDir, "antigravity-cli");
		const configDir = path.join(geminiDir, "config");

		const targets = [profileRoot, geminiDir, appDataDir, configDir];
		for (const dirPath of targets) {
			this.#assertNotSymlink(dirPath);
			this.#ensureDirectoryMode(dirPath, 0o700);
			this.#assertContainedRealPath(realProfilesBase, dirPath);
		}

		return {
			profileRoot: fs.realpathSync(profileRoot),
			geminiDir: fs.realpathSync(geminiDir),
			appDataDir: fs.realpathSync(appDataDir),
			configDir: fs.realpathSync(configDir),
		};
	}

	/**
	 * Build subprocess CLI arguments and environment for spawning `agy acp`.
	 *
	 * - Always sets `AGY_CLI_DISABLE_AUTO_UPDATE="true"`.
	 * - `storage: "default"`: preserves real `$HOME` and native keyring untouched.
	 * - `storage: "isolated"`: preserves real `$HOME` (for host git/ssh/tools), validates
	 *   isolated directory containment & macOS Keychain safety, passes `--gemini-dir` and
	 *   `--app-data-dir`, scrubs cross-profile env vars, and applies Linux keyring/D-Bus isolation.
	 * - `kind: "gemini-api-key"`: scrubs ambient Google API/ADC credentials and resolves
	 *   `profile.apiKeyEnvVar` dynamically from parent env.
	 */
	buildAgyRuntimeEnv(
		profile: AccountProfileWithKnobs,
		options?: BuildAgyRuntimeEnvOptions,
	): ProfileEnvBuild {
		const env: Record<string, string | undefined> = { ...this.#env };
		const args: string[] = [];
		let geminiDir: string | undefined;
		let appDataDir: string | undefined;
		let profileHome: string | undefined;

		if (profile.storage === "isolated") {
			const sanitizedId = validateProfileId(profile.id);
			const safety = this.checkMacOsKeychainSafety(profile);
			if (!safety.safe && options?.allowUnsafeMacOsIsolated !== true) {
				throw new Error(
					`Unsafe macOS isolated profile "${sanitizedId}": ${safety.warning ?? "macOS Keychain isolation hazard."} ${safety.recommendation ?? ""}`.trim(),
				);
			}

			this.#validateIsolatedDirsContainment(sanitizedId);

			profileHome = path.join(this.#profilesDir, sanitizedId);
			geminiDir = path.join(profileHome, ".gemini");
			appDataDir = path.join(geminiDir, AGY_APP_DATA_DIR_NAME);

			// agy >= 1.5.22 requires --app-data-dir to be a relative subdirectory
			// name resolved inside --gemini-dir ("must not be absolute").
			args.push("--gemini-dir", geminiDir, "--app-data-dir", AGY_APP_DATA_DIR_NAME);

			for (const key of ISOLATED_PROFILE_SCRUB_ENV_KEYS) {
				delete env[key];
			}

			if (this.#platform === "linux") {
				env.SSH_TTY = `omp-profile-${sanitizedId}`;
				env.DBUS_SESSION_BUS_ADDRESS = `unix:path=/nonexistent/omp-${sanitizedId}`;
			}
		}

		this.#applyProfileAuthEnv(profile, env, false);
		this.#applyProcessKnobs(profile, options, args, env, true);

		env[AGY_DISABLE_AUTO_UPDATE_ENV_KEY] = AGY_DISABLE_AUTO_UPDATE_ENV_VALUE;
		assertCompliantAgyArgs(args);

		return {
			args,
			env,
			geminiDir,
			appDataDir,
			profileHome,
		};
	}

	/**
	 * Build subprocess environment for `agy models` discovery.
	 * Unlike `buildUsageProbeEnv`, preserves `gemini-api-key` and `agent-platform`
	 * credentials so `agy --output-format json models` works on metered profiles.
	 */
	buildModelDiscoveryEnv(
		profile: AccountProfileWithKnobs,
		options?: AgyProcessKnobs,
	): ProfileEnvBuild {
		const env: Record<string, string | undefined> = { ...this.#env };
		let geminiDir: string | undefined;
		let appDataDir: string | undefined;
		let profileHome: string | undefined;

		if (profile.storage === "isolated") {
			const sanitizedId = validateProfileId(profile.id);
			this.#validateIsolatedDirsContainment(sanitizedId);
			profileHome = path.join(this.#profilesDir, sanitizedId);
			geminiDir = path.join(profileHome, ".gemini");
			appDataDir = path.join(geminiDir, AGY_APP_DATA_DIR_NAME);

			for (const key of ISOLATED_PROFILE_SCRUB_ENV_KEYS) {
				delete env[key];
			}

			env.HOME = profileHome;
			if (this.#platform === "linux") {
				env.SSH_TTY = `omp-profile-${sanitizedId}`;
				env.DBUS_SESSION_BUS_ADDRESS = `unix:path=/nonexistent/omp-${sanitizedId}`;
			}
		}

		this.#applyProfileAuthEnv(profile, env, true);
		this.#applyProcessKnobs(profile, options, [], env, false);

		env[AGY_DISABLE_AUTO_UPDATE_ENV_KEY] = AGY_DISABLE_AUTO_UPDATE_ENV_VALUE;

		return {
			args: [],
			env,
			geminiDir,
			appDataDir,
			profileHome,
		};
	}

	/**
	 * Build subprocess environment for read-only `agy usage --json`.
	 * Because `agy usage` does not accept `--gemini-dir`/`--app-data-dir`, isolated
	 * profiles set `HOME=<profileRoot>` solely for this read-only probe.
	 */
	buildUsageProbeEnv(profile: AccountProfile): ProfileEnvBuild {
		const env: Record<string, string | undefined> = { ...this.#env };
		let geminiDir: string | undefined;
		let appDataDir: string | undefined;
		let profileHome: string | undefined;

		// Never leak unrelated API keys into subscription quota probes.
		delete env.GEMINI_API_KEY;
		delete env.GOOGLE_API_KEY;

		if (profile.storage === "isolated") {
			const sanitizedId = validateProfileId(profile.id);
			this.#validateIsolatedDirsContainment(sanitizedId);
			profileHome = path.join(this.#profilesDir, sanitizedId);
			geminiDir = path.join(profileHome, ".gemini");
			appDataDir = path.join(geminiDir, "antigravity-cli");

			for (const key of ISOLATED_PROFILE_SCRUB_ENV_KEYS) {
				delete env[key];
			}

			env.HOME = profileHome;
			if (this.#platform === "linux") {
				env.SSH_TTY = `omp-profile-${sanitizedId}`;
				env.DBUS_SESSION_BUS_ADDRESS = `unix:path=/nonexistent/omp-${sanitizedId}`;
			}
		}

		env[AGY_DISABLE_AUTO_UPDATE_ENV_KEY] = AGY_DISABLE_AUTO_UPDATE_ENV_VALUE;

		return {
			args: [],
			env,
			geminiDir,
			appDataDir,
			profileHome,
		};
	}

	/**
	 * Detect macOS Keychain reuse hazard in `agy >= 1.5.16` for isolated OAuth profiles.
	 */
	checkMacOsKeychainSafety(profile: AccountProfile): MacOsKeychainSafetyReport {
		const usesOAuth =
			profile.kind === "agy-acp" &&
			profile.authMethod !== "gemini-api-key" &&
			profile.authMethod !== "agent-platform";

		if (this.#platform === "darwin" && profile.storage === "isolated" && usesOAuth) {
			return {
				safe: false,
				platform: this.#platform,
				warning:
					"macOS Keychain isolation warning: agy >= 1.5.16 reuses an unlocked macOS login Keychain even when SSH_TTY and --gemini-dir/--app-data-dir are set, risking silent cross-profile credential collision.",
				recommendation:
					"On macOS, keep a single `default` agy-acp profile and use official metered `gemini-api-key` or `agent-platform` overflow until Google provides a file-store flag.",
			};
		}

		return {
			safe: true,
			platform: this.#platform,
		};
	}

	/**
	 * Prune stale logs (> maxLogAgeMs, default 7d) and orphaned `presence/*.lock` files
	 * for dead PIDs inside an isolated profile's `antigravity-cli` directory.
	 */
	pruneIsolatedArtifacts(profileId: string, maxLogAgeMs = DEFAULT_MAX_LOG_AGE_MS): PruneArtifactsResult {
		const sanitizedId = validateProfileId(profileId);
		this.#assertNotSymlink(this.#rootDir);
		const profilesDirStat = this.#lstatIfExists(this.#profilesDir);
		if (!profilesDirStat) {
			return { removedLogs: 0, removedLocks: 0 };
		}
		this.#assertNotSymlink(this.#profilesDir);

		const profileRoot = path.join(this.#profilesDir, sanitizedId);
		const profileRootStat = this.#lstatIfExists(profileRoot);
		if (!profileRootStat) {
			return { removedLogs: 0, removedLocks: 0 };
		}
		this.#assertNotSymlink(profileRoot);

		const realProfilesBase = fs.realpathSync(this.#profilesDir);
		this.#assertContainedRealPath(realProfilesBase, profileRoot);

		const geminiDir = path.join(profileRoot, ".gemini");
		const geminiDirStat = this.#lstatIfExists(geminiDir);
		if (!geminiDirStat) {
			return { removedLogs: 0, removedLocks: 0 };
		}
		this.#assertNotSymlink(geminiDir);
		this.#assertContainedRealPath(realProfilesBase, geminiDir);

		const appDataDir = path.join(geminiDir, "antigravity-cli");
		const appDataStat = this.#lstatIfExists(appDataDir);
		if (!appDataStat) {
			return { removedLogs: 0, removedLocks: 0 };
		}
		this.#assertNotSymlink(appDataDir);
		this.#assertContainedRealPath(realProfilesBase, appDataDir);

		const nowMs = this.#clock.now();
		let removedLogs = 0;
		let removedLocks = 0;

		const logDir = path.join(appDataDir, "log");
		const logDirStat = this.#lstatIfExists(logDir);
		if (logDirStat) {
			this.#assertNotSymlink(logDir);
			if (logDirStat.isDirectory()) {
				this.#assertContainedRealPath(realProfilesBase, logDir);
				for (const entry of fs.readdirSync(logDir)) {
					const fullPath = path.join(logDir, entry);
					const stat = fs.lstatSync(fullPath);
					if (!stat.isFile() || stat.isSymbolicLink()) continue;
					if (nowMs - stat.mtimeMs > maxLogAgeMs) {
						fs.unlinkSync(fullPath);
						removedLogs += 1;
					}
				}
			}
		}

		const presenceDir = path.join(appDataDir, "presence");
		const presenceDirStat = this.#lstatIfExists(presenceDir);
		if (presenceDirStat) {
			this.#assertNotSymlink(presenceDir);
			if (presenceDirStat.isDirectory()) {
				this.#assertContainedRealPath(realProfilesBase, presenceDir);
				for (const entry of fs.readdirSync(presenceDir)) {
					if (!entry.endsWith(".lock")) continue;
					const fullPath = path.join(presenceDir, entry);
					const stat = fs.lstatSync(fullPath);
					if (!stat.isFile() || stat.isSymbolicLink()) continue;

					const pid = extractPidFromLockFile(entry, fullPath);
					if (pid !== undefined) {
						if (!isPidAlive(pid)) {
							fs.unlinkSync(fullPath);
							removedLocks += 1;
						}
					} else if (nowMs - stat.mtimeMs > maxLogAgeMs) {
						fs.unlinkSync(fullPath);
						removedLocks += 1;
					}
				}
			}
		}

		return { removedLogs, removedLocks };
	}

	/**
	 * Run the official `agy acp --login` flow for a registered profile.
	 * Never reads or extracts OAuth tokens from disk or keyring.
	 */
	async runOfficialLogin(profileId: string, options: OfficialLoginOptions): Promise<OfficialLoginResult> {
		const profile = this.getProfile(profileId);
		if (!profile) {
			throw new Error(`Unknown Antigravity profile "${profileId}". Register the profile before login.`);
		}

		const macOsSafety = this.checkMacOsKeychainSafety(profile);
		if (!macOsSafety.safe) {
			this.#logger?.warn(macOsSafety.warning ?? "macOS Keychain safety warning", {
				profileId: profile.id,
				platform: macOsSafety.platform,
			});
			if (options.allowUnsafeMacOsIsolated !== true) {
				return {
					ok: false,
					exitCode: 1,
					stdout: "",
					stderr: `${macOsSafety.warning ?? ""} ${macOsSafety.recommendation ?? ""}`.trim(),
					macOsSafety,
				};
			}
		}

		if (profile.storage === "isolated") {
			this.ensureIsolatedDirs(profile.id);
		}

		const envBuild = this.buildAgyRuntimeEnv(profile, {
			allowUnsafeMacOsIsolated: options.allowUnsafeMacOsIsolated,
		});
		const args = ["acp", "--login", ...envBuild.args];
		assertCompliantAgyArgs(args);

		const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
		const safeOnOutput = options.onOutput
			? (chunk: string): void => {
					const redacted = redactSecrets(chunk);
					if (redacted) {
						options.onOutput?.(redacted);
					}
				}
			: undefined;

		const res = options.runner
			? await options.runner.exec(options.binaryPath, args, {
					env: envBuild.env,
					timeoutMs,
					signal: options.signal,
				})
			: await execBunSubprocess(options.binaryPath, args, {
					env: envBuild.env,
					timeoutMs,
					signal: options.signal,
					onOutput: safeOnOutput,
					promptForCode: options.promptForCode,
				});

		const redactedStdout = redactSecrets(res.stdout);
		const redactedStderr = redactSecrets(res.stderr);
		const authUrlMatch = `${redactedStdout}\n${redactedStderr}`.match(AUTH_URL_RE);

		return {
			ok: res.exitCode === 0,
			exitCode: res.exitCode,
			stdout: redactedStdout,
			stderr: redactedStderr,
			authUrl: authUrlMatch?.[0],
			macOsSafety,
		};
	}

	/**
	 * Run official `agy conversations <list|compact|clean>` inside the profile's
	 * isolated environment. Enforces `--dry-run` by default for `compact`/`clean`
	 * unless `{ confirm: true }` is explicitly passed, serializes per profile
	 * (`#1884` safe), and redacts all output.
	 */
	async runConversationsCommand(
		profileId: string,
		subcommand: ConversationsSubcommand,
		options: RunConversationsCommandOptions,
	): Promise<ConversationsCommandResult> {
		if (!VALID_CONVERSATIONS_SUBCOMMANDS.has(subcommand)) {
			throw new Error(`Unsupported conversations subcommand "${String(subcommand)}". Expected list, compact, or clean.`);
		}

		const profile = this.getProfile(profileId);
		if (!profile) {
			throw new Error(`Unknown Antigravity profile "${profileId}".`);
		}

		const probeEnv = this.buildUsageProbeEnv(profile);
		const args: string[] = ["conversations", subcommand];
		let dryRun = false;

		if (subcommand === "list") {
			if (typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit >= 0) {
				args.push("--limit", String(Math.floor(options.limit)));
			}
			if (options.sort === "size" || options.sort === "age") {
				args.push("--sort", options.sort);
			}
		} else if (subcommand === "compact") {
			dryRun = options.confirm !== true;
			args.push(dryRun ? "--dry-run" : "--yes");
			if (options.undo === true) {
				args.push("--undo");
			}
			if (options.deleteBackups === true) {
				args.push("--delete-backups");
			}
			appendValidatedConversationIds(args, options.ids);
		} else {
			dryRun = options.confirm !== true;
			args.push(dryRun ? "--dry-run" : "--yes");
			if (
				typeof options.keepRecent === "number" &&
				Number.isFinite(options.keepRecent) &&
				options.keepRecent >= 0
			) {
				args.push("--keep-recent", String(Math.floor(options.keepRecent)));
			}
			if (typeof options.minSize === "string" && options.minSize.trim().length > 0) {
				const minSize = options.minSize.trim();
				if (!SAFE_MIN_SIZE_RE.test(minSize)) {
					throw new Error(`Invalid minSize "${minSize}": expected size value like "50MB" or "1GB".`);
				}
				args.push("--min-size", minSize);
			}
			if (typeof options.olderThan === "string" && options.olderThan.trim().length > 0) {
				const olderThan = options.olderThan.trim();
				if (!SAFE_DURATION_RE.test(olderThan)) {
					throw new Error(`Invalid olderThan "${olderThan}": expected duration like "30d", "2w", or "24h".`);
				}
				args.push("--older-than", olderThan);
			}
			appendValidatedConversationIds(args, options.ids);
		}

		assertCompliantAgyArgs(args);

		const timeoutMs =
			typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
				? options.timeoutMs
				: DEFAULT_CONVERSATIONS_TIMEOUT_MS;
		const runner = options.runner ?? createBunAgyCommandRunner();

		return await this.#serializeProfileConversations(profile.id, async () => {
			const res = await runner.exec(options.binaryPath, args, {
				env: probeEnv.env,
				timeoutMs,
				signal: options.signal,
			});
			return {
				ok: res.exitCode === 0,
				subcommand,
				dryRun,
				exitCode: res.exitCode,
				stdout: redactSecrets(res.stdout),
				stderr: redactSecrets(res.stderr),
			};
		});
	}

	/**
	 * Read-only `agy remote-control status` check with bounded timeout.
	 * Never starts, stops, or mutates the remote-control daemon.
	 */
	async runRemoteControlStatus(
		profileId: string,
		options: RunRemoteControlStatusOptions,
	): Promise<RemoteControlStatusResult> {
		const profile = this.getProfile(profileId);
		if (!profile) {
			throw new Error(`Unknown Antigravity profile "${profileId}".`);
		}

		const probeEnv = this.buildUsageProbeEnv(profile);
		const args = ["remote-control", "status"];
		assertCompliantAgyArgs(args);

		const timeoutMs =
			typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
				? Math.min(options.timeoutMs, MAX_REMOTE_CONTROL_TIMEOUT_MS)
				: DEFAULT_REMOTE_CONTROL_TIMEOUT_MS;
		const runner = options.runner ?? createBunAgyCommandRunner();

		const res = await runner.exec(options.binaryPath, args, {
			env: probeEnv.env,
			timeoutMs,
			signal: options.signal,
		});

		const stdout = redactSecrets(res.stdout);
		const stderr = redactSecrets(res.stderr);
		const combined = `${stdout}\n${stderr}`;

		let status: RemoteControlStatusResult["status"] = "unknown";
		if (/\b(?:inactive|not running|stopped|disabled)\b/i.test(combined)) {
			status = "inactive";
		} else if (res.exitCode === 0 && /\b(?:active|running|connected|online)\b/i.test(combined)) {
			status = "active";
		}

		return {
			ok: res.exitCode === 0,
			active: status === "active",
			status,
			exitCode: res.exitCode,
			stdout,
			stderr,
		};
	}

	// ========================================================================
	// Private Helpers
	// ========================================================================

	#applyProfileAuthEnv(
		profile: AccountProfile,
		env: Record<string, string | undefined>,
		scrubAmbientKeysForOAuth: boolean,
	): void {
		if (profile.authMethod === "gemini-api-key" || profile.kind === "gemini-api-key") {
			delete env.GEMINI_API_KEY;
			delete env.GOOGLE_API_KEY;
			delete env.GOOGLE_APPLICATION_CREDENTIALS;
			const envVarName = profile.apiKeyEnvVar?.trim() || "GEMINI_API_KEY";
			this.#assertValidApiKeyEnvVar(envVarName);
			const resolvedKey = this.#env[envVarName];
			if (!resolvedKey || resolvedKey.trim().length === 0) {
				throw new Error(
					`Antigravity profile "${profile.id}" uses authMethod "gemini-api-key", but environment variable "${envVarName}" is unset or empty. Export ${envVarName} in your environment before running this profile.`,
				);
			}
			env.GEMINI_API_KEY = resolvedKey;
			return;
		}

		if (profile.authMethod === "agent-platform" || profile.kind === "agent-platform") {
			// Restore Vertex/ADC credentials from base env even on isolated profiles
			// while keeping unrelated API keys, GNOME keyring, and XDG dirs scrubbed.
			if (this.#env.GOOGLE_APPLICATION_CREDENTIALS && this.#env.GOOGLE_APPLICATION_CREDENTIALS.trim().length > 0) {
				env.GOOGLE_APPLICATION_CREDENTIALS = this.#env.GOOGLE_APPLICATION_CREDENTIALS;
			}
			if (this.#env.AGY_ADC_AUTH && this.#env.AGY_ADC_AUTH.trim().length > 0) {
				env.AGY_ADC_AUTH = this.#env.AGY_ADC_AUTH;
			}
			const project = profile.vertexConfig?.project?.trim() || this.#env.GOOGLE_CLOUD_PROJECT?.trim();
			if (project) {
				env.GOOGLE_CLOUD_PROJECT = project;
			}
			const location = profile.vertexConfig?.location?.trim() || this.#env.GOOGLE_CLOUD_LOCATION?.trim();
			if (location) {
				env.GOOGLE_CLOUD_LOCATION = location;
			}
			return;
		}

		if (scrubAmbientKeysForOAuth) {
			delete env.GEMINI_API_KEY;
			delete env.GOOGLE_API_KEY;
		}
	}

	#applyProcessKnobs(
		profile: AccountProfileWithKnobs,
		options: AgyProcessKnobs | undefined,
		args: string[],
		env: Record<string, string | undefined>,
		includeCliFlags: boolean,
	): void {
		const configKnobs = this.#readTopLevelKnobsIfExists();
		const profileNestedKnobs = profile.processKnobs;

		const sandbox =
			options?.sandbox ??
			profile.sandbox ??
			profileNestedKnobs?.sandbox ??
			configKnobs.sandbox ??
			parseTruthyEnvFlag(this.#env.OMP_ANTIGRAVITY_SANDBOX);
		const disableTelemetry =
			options?.disableTelemetry ??
			profile.disableTelemetry ??
			profileNestedKnobs?.disableTelemetry ??
			configKnobs.disableTelemetry ??
			parseTruthyEnvFlag(this.#env.OMP_ANTIGRAVITY_DISABLE_TELEMETRY);
		const autoCompactOverride =
			options?.autoCompactOverride ??
			profile.autoCompactOverride ??
			profileNestedKnobs?.autoCompactOverride ??
			configKnobs.autoCompactOverride;
		const disableEmbeddedRipgrep =
			options?.disableEmbeddedRipgrep ??
			profile.disableEmbeddedRipgrep ??
			profileNestedKnobs?.disableEmbeddedRipgrep ??
			configKnobs.disableEmbeddedRipgrep;
		const hideAccountInfo =
			options?.hideAccountInfo ??
			profile.hideAccountInfo ??
			profileNestedKnobs?.hideAccountInfo ??
			configKnobs.hideAccountInfo;

		if (includeCliFlags) {
			if (sandbox === true) {
				args.push("--sandbox");
			}
			if (disableTelemetry === true) {
				args.push("--disable-telemetry");
			}
		}

		if (typeof autoCompactOverride === "string" && autoCompactOverride.trim().length > 0) {
			const trimmed = autoCompactOverride.trim();
			if (!SAFE_AUTO_COMPACT_RE.test(trimmed)) {
				throw new Error(
					`Invalid autoCompactOverride "${redactSecrets(trimmed)}": expected a token count or percentage such as "700000", "800K", "0.5M", or "80%".`,
				);
			}
			env.AGY_CLI_AUTO_COMPACT_OVERRIDE = trimmed;
		}

		if (disableEmbeddedRipgrep === true) {
			env.ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP = "true";
		} else if (disableEmbeddedRipgrep === false) {
			delete env.ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP;
		}

		if (hideAccountInfo === true) {
			env.AGY_CLI_HIDE_ACCOUNT_INFO = "true";
		} else if (hideAccountInfo === false) {
			delete env.AGY_CLI_HIDE_ACCOUNT_INFO;
		}
	}

	#readTopLevelKnobsIfExists(): AgyProcessKnobs {
		if (!fs.existsSync(this.#configPath)) {
			return {};
		}
		try {
			const parsed = JSON.parse(fs.readFileSync(this.#configPath, "utf8")) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				return {};
			}
			const record = parsed as Record<string, unknown>;
			const nested =
				record.processKnobs && typeof record.processKnobs === "object" && !Array.isArray(record.processKnobs)
					? extractValidatedKnobs(record.processKnobs as Record<string, unknown>, false)
					: {};
			const flat = extractValidatedKnobs(record, false);
			return { ...nested, ...flat };
		} catch {
			return {};
		}
	}

	async #serializeProfileConversations<T>(profileId: string, task: () => Promise<T>): Promise<T> {
		const prev = this.#conversationsQueues.get(profileId) ?? Promise.resolve();
		const next = prev.then(task, task);
		const tracked = next.then(
			() => undefined,
			() => undefined,
		);
		this.#conversationsQueues.set(profileId, tracked);
		try {
			return await next;
		} finally {
			if (this.#conversationsQueues.get(profileId) === tracked) {
				this.#conversationsQueues.delete(profileId);
			}
		}
	}

	#createDefaultConfig(): ProfilesConfigFile {
		return {
			version: 1,
			defaultProfileId: DEFAULT_PROFILE_ID,
			profiles: [
				{
					id: DEFAULT_PROFILE_ID,
					label: "Default (~/.gemini)",
					kind: "agy-acp",
					authMethod: "oauth-personal",
					billingClass: "subscription",
					storage: "default",
					priority: 0,
					reservePct: 15,
					reclaimAbovePct: 25,
					maxInFlight: 4,
					enabled: true,
					createdAt: new Date(this.#clock.now()).toISOString(),
				},
			],
			rules: [],
			interceptCompaction: false,
			silenceWarningMs: 600_000,
			inactivityTimeoutMin: 0,
			stepDisplay: "inline",
		};
	}

	#normalizeConfig(raw: unknown): ProfilesConfigWithKnobs {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			throw new Error(`Invalid profiles configuration at ${this.#configPath}: expected JSON object.`);
		}
		const obj = raw as Record<string, unknown>;
		const rawProfiles = Array.isArray(obj.profiles) ? obj.profiles : [];
		const profiles: AccountProfileWithKnobs[] = rawProfiles.map(entry =>
			this.#sanitizeProfile(entry as AccountProfileWithKnobs, false),
		);
		const rawRules = Array.isArray(obj.rules) ? obj.rules : [];
		const rules: RoutingRule[] = rawRules.map(entry => this.#sanitizeRule(entry as RoutingRule));
		const defaultProfileId =
			typeof obj.defaultProfileId === "string" && obj.defaultProfileId.trim()
				? obj.defaultProfileId.trim()
				: (profiles[0]?.id ?? DEFAULT_PROFILE_ID);

		const stepDisplay =
			obj.stepDisplay === "inline" || obj.stepDisplay === "cards" || obj.stepDisplay === "off"
				? obj.stepDisplay
				: "inline";

		const knobs = extractValidatedKnobs(obj, false);
		const nestedKnobs =
			obj.processKnobs && typeof obj.processKnobs === "object" && !Array.isArray(obj.processKnobs)
				? extractValidatedKnobs(obj.processKnobs as Record<string, unknown>, false)
				: undefined;
		const hasNestedKnobs = nestedKnobs !== undefined && Object.keys(nestedKnobs).length > 0;

		return {
			version: 1,
			defaultProfileId,
			profiles,
			rules,
			interceptCompaction: obj.interceptCompaction === true,
			silenceWarningMs:
				typeof obj.silenceWarningMs === "number" && Number.isFinite(obj.silenceWarningMs)
					? obj.silenceWarningMs
					: 600_000,
			inactivityTimeoutMin:
				typeof obj.inactivityTimeoutMin === "number" && Number.isFinite(obj.inactivityTimeoutMin)
					? obj.inactivityTimeoutMin
					: 0,
			stepDisplay,
			...knobs,
			...(hasNestedKnobs ? { processKnobs: nestedKnobs } : {}),
		};
	}

	#sanitizeConfigForDisk(config: ProfilesConfigWithKnobs): ProfilesConfigWithKnobs {
		const seenIds = new Set<string>();
		const profiles: AccountProfileWithKnobs[] = [];
		for (const profile of config.profiles) {
			const clean = this.#sanitizeProfile(profile as AccountProfileWithKnobs);
			if (seenIds.has(clean.id)) {
				throw new Error(`Duplicate profile id "${clean.id}" in profiles configuration.`);
			}
			seenIds.add(clean.id);
			profiles.push(clean);
		}

		const rules: RoutingRule[] = (config.rules ?? []).map(rule => this.#sanitizeRule(rule));
		const defaultProfileId = config.defaultProfileId ? validateProfileId(config.defaultProfileId) : DEFAULT_PROFILE_ID;
		const knobs = extractValidatedKnobs(config as unknown as Record<string, unknown>, true);
		const nestedKnobs =
			config.processKnobs && typeof config.processKnobs === "object" && !Array.isArray(config.processKnobs)
				? extractValidatedKnobs(config.processKnobs as unknown as Record<string, unknown>, true)
				: undefined;
		const hasNestedKnobs = nestedKnobs !== undefined && Object.keys(nestedKnobs).length > 0;

		return {
			version: 1,
			defaultProfileId,
			profiles,
			rules,
			interceptCompaction: config.interceptCompaction === true,
			silenceWarningMs: config.silenceWarningMs ?? 600_000,
			inactivityTimeoutMin: config.inactivityTimeoutMin ?? 0,
			stepDisplay: config.stepDisplay ?? "inline",
			...knobs,
			...(hasNestedKnobs ? { processKnobs: nestedKnobs } : {}),
		};
	}

	#sanitizeProfile(profile: AccountProfileWithKnobs, strictKnobs = true): AccountProfileWithKnobs {
		if (!profile || typeof profile !== "object") {
			throw new Error("Invalid profile record: expected object.");
		}
		const id = validateProfileId(profile.id);
		if (!VALID_PROFILE_KINDS.has(profile.kind)) {
			throw new Error(`Invalid profile kind "${String(profile.kind)}" for profile "${id}".`);
		}
		if (!VALID_AUTH_METHODS.has(profile.authMethod)) {
			throw new Error(`Invalid authMethod "${String(profile.authMethod)}" for profile "${id}".`);
		}
		if (!VALID_BILLING_CLASSES.has(profile.billingClass)) {
			throw new Error(`Invalid billingClass "${String(profile.billingClass)}" for profile "${id}".`);
		}
		if (!VALID_STORAGE_MODES.has(profile.storage)) {
			throw new Error(`Invalid storage mode "${String(profile.storage)}" for profile "${id}".`);
		}

		let apiKeyEnvVar: string | undefined;
		if (profile.apiKeyEnvVar !== undefined && profile.apiKeyEnvVar !== "") {
			this.#assertValidApiKeyEnvVar(profile.apiKeyEnvVar);
			apiKeyEnvVar = profile.apiKeyEnvVar;
		}

		const label = sanitizeDisplayMetadata(profile.label || id);

		let vertexConfig: { project?: string; location?: string } | undefined;
		if (profile.vertexConfig && typeof profile.vertexConfig === "object") {
			const project =
				typeof profile.vertexConfig.project === "string" && profile.vertexConfig.project.trim()
					? sanitizeDisplayMetadata(profile.vertexConfig.project.trim())
					: undefined;
			const location =
				typeof profile.vertexConfig.location === "string" && profile.vertexConfig.location.trim()
					? sanitizeDisplayMetadata(profile.vertexConfig.location.trim())
					: undefined;
			if (project || location) {
				vertexConfig = {
					...(project ? { project } : {}),
					...(location ? { location } : {}),
				};
			}
		}

		const out: AccountProfileWithKnobs = {
			id,
			label,
			kind: profile.kind,
			authMethod: profile.authMethod,
			billingClass: profile.billingClass,
			storage: profile.storage,
			priority: typeof profile.priority === "number" && Number.isFinite(profile.priority) ? profile.priority : 0,
			enabled: profile.enabled !== false,
		};

		if (apiKeyEnvVar !== undefined) out.apiKeyEnvVar = apiKeyEnvVar;
		if (vertexConfig !== undefined) out.vertexConfig = vertexConfig;
		if (typeof profile.reservePct === "number" && Number.isFinite(profile.reservePct)) {
			out.reservePct = Math.max(0, Math.min(100, profile.reservePct));
		}
		if (typeof profile.reclaimAbovePct === "number" && Number.isFinite(profile.reclaimAbovePct)) {
			out.reclaimAbovePct = Math.max(0, Math.min(100, profile.reclaimAbovePct));
		}
		if (typeof profile.maxInFlight === "number" && Number.isFinite(profile.maxInFlight)) {
			out.maxInFlight = Math.max(1, Math.floor(profile.maxInFlight));
		}
		if (typeof profile.monthlyBudgetUsd === "number" && Number.isFinite(profile.monthlyBudgetUsd)) {
			out.monthlyBudgetUsd = Math.max(0, profile.monthlyBudgetUsd);
		}
		if (typeof profile.createdAt === "string" && profile.createdAt.trim()) {
			out.createdAt = profile.createdAt.trim();
		}

		const profileKnobs = extractValidatedKnobs(profile as unknown as Record<string, unknown>, strictKnobs);
		if (profileKnobs.sandbox !== undefined) out.sandbox = profileKnobs.sandbox;
		if (profileKnobs.disableTelemetry !== undefined) out.disableTelemetry = profileKnobs.disableTelemetry;
		if (profileKnobs.autoCompactOverride !== undefined) out.autoCompactOverride = profileKnobs.autoCompactOverride;
		if (profileKnobs.disableEmbeddedRipgrep !== undefined) {
			out.disableEmbeddedRipgrep = profileKnobs.disableEmbeddedRipgrep;
		}
		if (profileKnobs.hideAccountInfo !== undefined) out.hideAccountInfo = profileKnobs.hideAccountInfo;

		if (profile.processKnobs && typeof profile.processKnobs === "object" && !Array.isArray(profile.processKnobs)) {
			const nested = extractValidatedKnobs(
				profile.processKnobs as unknown as Record<string, unknown>,
				strictKnobs,
			);
			if (Object.keys(nested).length > 0) {
				out.processKnobs = nested;
			}
		}

		return out;
	}

	#sanitizeRule(rule: RoutingRule): RoutingRule {
		if (!rule || typeof rule !== "object" || !rule.id || !rule.profileId) {
			throw new Error("Invalid routing rule: id and profileId are required.");
		}
		const matchSrc = rule.match ?? {};
		const match: RoutingRule["match"] = {};
		if (typeof matchSrc.projectRoot === "string" && matchSrc.projectRoot.trim()) {
			match.projectRoot = matchSrc.projectRoot.trim();
		}
		if (typeof matchSrc.workspaceGlob === "string" && matchSrc.workspaceGlob.trim()) {
			match.workspaceGlob = matchSrc.workspaceGlob.trim();
		}
		if (typeof matchSrc.agentRole === "string" && matchSrc.agentRole.trim()) {
			match.agentRole = matchSrc.agentRole.trim();
		}
		if (
			matchSrc.taskDepth === "foreground" ||
			matchSrc.taskDepth === "subagent" ||
			(typeof matchSrc.taskDepth === "number" && Number.isFinite(matchSrc.taskDepth))
		) {
			match.taskDepth = matchSrc.taskDepth;
		}
		if (matchSrc.modelFamily === "gemini" || matchSrc.modelFamily === "3p") {
			match.modelFamily = matchSrc.modelFamily;
		}

		const out: RoutingRule = {
			id: sanitizeDisplayMetadata(rule.id),
			match,
			profileId: validateProfileId(rule.profileId),
		};
		if (typeof rule.description === "string" && rule.description.trim()) {
			out.description = sanitizeDisplayMetadata(rule.description.trim());
		}
		if (Array.isArray(rule.overflow) && rule.overflow.length > 0) {
			out.overflow = rule.overflow.map(item => validateProfileId(item));
		}
		if (rule.allowPaidOverflow !== undefined) {
			out.allowPaidOverflow = rule.allowPaidOverflow === true;
		}
		if (rule.notifyOnOverflow !== undefined) {
			out.notifyOnOverflow = rule.notifyOnOverflow !== false;
		}
		return out;
	}

	#assertValidApiKeyEnvVar(name: string): void {
		if (RAW_SECRET_PREFIX_RE.test(name) || !SAFE_ENV_VAR_NAME_RE.test(name)) {
			throw new Error(
				"Invalid apiKeyEnvVar: must be an environment variable name (e.g. GEMINI_API_KEY), never a raw secret key.",
			);
		}
	}

	#ensureDirectoryMode(dirPath: string, mode: number): void {
		if (!fs.existsSync(dirPath)) {
			fs.mkdirSync(dirPath, { recursive: true, mode });
		}
		fs.chmodSync(dirPath, mode);
	}

	#lstatIfExists(targetPath: string): fs.Stats | null {
		try {
			return fs.lstatSync(targetPath);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return null;
			throw err;
		}
	}

	#validateIsolatedDirsContainment(sanitizedId: string): void {
		this.#assertNotSymlink(this.#rootDir);
		this.#assertNotSymlink(this.#profilesDir);

		const profileRoot = path.join(this.#profilesDir, sanitizedId);
		const geminiDir = path.join(profileRoot, ".gemini");
		const appDataDir = path.join(geminiDir, "antigravity-cli");
		const configDir = path.join(geminiDir, "config");
		const targets = [profileRoot, geminiDir, appDataDir, configDir];

		for (const target of targets) {
			this.#assertNotSymlink(target);
		}

		const resolvedBase = path.resolve(this.#profilesDir);
		const basePrefix = resolvedBase.endsWith(path.sep) ? resolvedBase : `${resolvedBase}${path.sep}`;
		for (const target of targets) {
			const resolvedTarget = path.resolve(target);
			if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(basePrefix)) {
				throw new Error(
					`Security violation blocked: resolved path "${resolvedTarget}" escapes isolated profiles directory "${resolvedBase}".`,
				);
			}
		}

		if (this.#lstatIfExists(this.#profilesDir)) {
			if (this.#lstatIfExists(this.#rootDir)) {
				this.#assertContainedRealPath(fs.realpathSync(this.#rootDir), this.#profilesDir);
			}
			const realProfilesBase = fs.realpathSync(this.#profilesDir);
			for (const target of targets) {
				if (this.#lstatIfExists(target)) {
					this.#assertContainedRealPath(realProfilesBase, target);
				}
			}
		}
	}

	#assertNotSymlink(targetPath: string): void {
		const stat = this.#lstatIfExists(targetPath);
		if (stat?.isSymbolicLink()) {
			throw new Error(`Security violation blocked: symlink detected at isolated profile path "${targetPath}".`);
		}
	}

	#assertContainedRealPath(realBaseDir: string, targetPath: string): void {
		const realTarget = fs.realpathSync(targetPath);
		const prefix = realBaseDir.endsWith(path.sep) ? realBaseDir : `${realBaseDir}${path.sep}`;
		if (realTarget !== realBaseDir && !realTarget.startsWith(prefix)) {
			throw new Error(
				`Security violation blocked: resolved path "${realTarget}" escapes isolated profiles directory "${realBaseDir}".`,
			);
		}
	}

	#removeIsolatedProfileDir(profileId: string): void {
		const sanitizedId = validateProfileId(profileId);
		this.#assertNotSymlink(this.#rootDir);
		const profilesDirStat = this.#lstatIfExists(this.#profilesDir);
		if (!profilesDirStat) return;
		this.#assertNotSymlink(this.#profilesDir);

		const profileRoot = path.join(this.#profilesDir, sanitizedId);
		const profileRootStat = this.#lstatIfExists(profileRoot);
		if (!profileRootStat) return;
		this.#assertNotSymlink(profileRoot);

		const realProfilesBase = fs.realpathSync(this.#profilesDir);
		this.#assertContainedRealPath(realProfilesBase, profileRoot);

		fs.rmSync(profileRoot, { recursive: true, force: true });
	}
}

// ============================================================================
// Private Utility Functions
// ============================================================================

function sanitizeDisplayMetadata(value: string): string {
	return redactSecrets(value).replace(EMAIL_RE, "<redacted-email>");
}

function parseTruthyEnvFlag(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	const lower = value.trim().toLowerCase();
	if (lower === "1" || lower === "true" || lower === "yes") return true;
	if (lower === "0" || lower === "false" || lower === "no") return false;
	return undefined;
}

function extractValidatedKnobs(raw: Record<string, unknown>, strict: boolean): AgyProcessKnobs {
	const out: AgyProcessKnobs = {};
	if (typeof raw.sandbox === "boolean") out.sandbox = raw.sandbox;
	if (typeof raw.disableTelemetry === "boolean") out.disableTelemetry = raw.disableTelemetry;
	if (typeof raw.disableEmbeddedRipgrep === "boolean") {
		out.disableEmbeddedRipgrep = raw.disableEmbeddedRipgrep;
	}
	if (typeof raw.hideAccountInfo === "boolean") out.hideAccountInfo = raw.hideAccountInfo;
	if (typeof raw.autoCompactOverride === "string" && raw.autoCompactOverride.trim().length > 0) {
		const trimmed = raw.autoCompactOverride.trim();
		if (SAFE_AUTO_COMPACT_RE.test(trimmed)) {
			out.autoCompactOverride = trimmed;
		} else if (strict) {
			throw new Error(
				`Invalid autoCompactOverride "${redactSecrets(trimmed)}": expected a token count or percentage such as "700000", "800K", "0.5M", or "80%".`,
			);
		}
	}
	return out;
}

function appendValidatedConversationIds(args: string[], ids: readonly string[] | undefined): void {
	if (!ids || ids.length === 0) return;
	for (const rawId of ids) {
		const trimmed = rawId.trim();
		if (!SAFE_CONVERSATION_ID_RE.test(trimmed)) {
			throw new Error(
				`Invalid conversation id "${redactSecrets(rawId)}": must be alphanumeric without leading dashes or whitespace.`,
			);
		}
		args.push(trimmed);
	}
}

function extractPidFromLockFile(filename: string, fullPath: string): number | undefined {
	try {
		const content = fs.readFileSync(fullPath, "utf8").trim();
		if (/^\d+$/.test(content)) {
			const parsed = Number(content);
			if (Number.isInteger(parsed) && parsed > 0) return parsed;
		}
		if (content.startsWith("{")) {
			const parsedJson = JSON.parse(content) as Record<string, unknown>;
			if (typeof parsedJson.pid === "number" && Number.isInteger(parsedJson.pid) && parsedJson.pid > 0) {
				return parsedJson.pid;
			}
		}
	} catch {
		// Fall back to filename pattern.
	}

	const nameMatch = filename.match(/(?:^|[^0-9])(\d{1,9})\.lock$/);
	if (nameMatch?.[1]) {
		const parsed = Number(nameMatch[1]);
		if (Number.isInteger(parsed) && parsed > 0) return parsed;
	}
	return undefined;
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return code === "EPERM";
	}
}
