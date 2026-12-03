import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	AGY_DISABLE_AUTO_UPDATE_ENV_KEY,
	AGY_DISABLE_AUTO_UPDATE_ENV_VALUE,
	ISOLATED_PROFILE_SCRUB_ENV_KEYS,
} from "../src/core/compliance.ts";
import { ProfileStore, validateProfileId } from "../src/core/profiles.ts";
import type { AccountProfile, AgyCommandRunner, Clock, SubprocessResult } from "../src/core/types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "omp-agy-profiles-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeFakeClock(initialMs = 1_765_000_000_000): { clock: Clock; set(ms: number): void; advance(ms: number): void } {
	let nowMs = initialMs;
	return {
		clock: { now: () => nowMs },
		set(ms: number) {
			nowMs = ms;
		},
		advance(ms: number) {
			nowMs += ms;
		},
	};
}

function makeIsolatedProfile(overrides?: Partial<AccountProfile>): AccountProfile {
	return {
		id: "work",
		label: "Work Profile",
		kind: "agy-acp",
		authMethod: "oauth-business",
		billingClass: "subscription",
		storage: "isolated",
		priority: 1,
		reservePct: 15,
		reclaimAbovePct: 25,
		maxInFlight: 4,
		enabled: true,
		...overrides,
	};
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && fs.existsSync(dir)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("ProfileStore", () => {
	test("auto-creates sane default config with 0700 parent dir and 0600 file mode", () => {
		const rootDir = path.join(makeTempDir(), "nested-store");
		const fakeClock = makeFakeClock();
		const store = new ProfileStore({ rootDir, clock: fakeClock.clock, platform: "linux" });

		const config = store.load();
		expect(config.version).toBe(1);
		expect(config.defaultProfileId).toBe("default");
		expect(config.profiles).toHaveLength(1);

		const def = config.profiles[0];
		expect(def).toBeDefined();
		expect(def?.id).toBe("default");
		expect(def?.storage).toBe("default");
		expect(def?.authMethod).toBe("oauth-personal");
		expect(def?.billingClass).toBe("subscription");
		expect(def?.priority).toBe(0);
		expect(def?.reservePct).toBe(15);
		expect(def?.maxInFlight).toBe(4);
		expect(def?.enabled).toBe(true);

		const dirStat = fs.statSync(rootDir);
		const fileStat = fs.statSync(store.configPath);
		expect(dirStat.mode & 0o777).toBe(0o700);
		expect(fileStat.mode & 0o777).toBe(0o600);
	});

	test("CRUD operations persist cleanly and protect default profile unless forced", () => {
		const rootDir = makeTempDir();
		const store = new ProfileStore({ rootDir, platform: "linux" });
		store.load();

		const work = makeIsolatedProfile({ id: "work", label: "Work" });
		store.upsertProfile(work);
		expect(store.listProfiles().map(p => p.id)).toEqual(["default", "work"]);
		expect(store.getProfile("work")?.label).toBe("Work");

		// Protecting default ~/.gemini profile unless force: true
		expect(() => store.removeProfile("default")).toThrow(/force: true/);

		// Create isolated dirs and remove with deleteIsolatedDir
		const dirs = store.ensureIsolatedDirs("work");
		expect(fs.existsSync(dirs.appDataDir)).toBe(true);

		expect(store.removeProfile("work", { deleteIsolatedDir: true })).toBe(true);
		expect(store.getProfile("work")).toBeUndefined();
		expect(fs.existsSync(dirs.profileRoot)).toBe(false);
		expect(store.removeProfile("nonexistent")).toBe(false);
	});

	test("save() strips unknown secret properties, redacts emails, and rejects raw API keys in apiKeyEnvVar", () => {
		const rootDir = makeTempDir();
		const store = new ProfileStore({ rootDir, platform: "linux" });
		const config = store.load();

		const dirtyProfile = {
			...makeIsolatedProfile({
				id: "client-a",
				label: "Client A (alice@example.com) ya29.a0AfH6SMC1234567890abcdef1234567890",
			}),
			accessToken: "ya29.super-secret-oauth-token-value-1234567890",
			email: "alice@example.com",
		} as AccountProfile;

		config.profiles.push(dirtyProfile);
		store.save(config);

		const diskText = fs.readFileSync(store.configPath, "utf8");
		expect(diskText).not.toContain("alice@example.com");
		expect(diskText).not.toContain("ya29.");
		expect(diskText).not.toContain("accessToken");
		expect(diskText).toContain("<redacted-email>");
		expect(diskText).toContain("<redacted-oauth-token>");

		// Reject raw API key mistakenly put into apiKeyEnvVar
		expect(() =>
			store.upsertProfile(
				makeIsolatedProfile({
					id: "bad-key",
					kind: "gemini-api-key",
					authMethod: "gemini-api-key",
					billingClass: "metered",
					apiKeyEnvVar: "AIzaSyD12345678901234567890123456789012",
				}),
			),
		).toThrow(/apiKeyEnvVar/);
	});

	test("ensureIsolatedDirs creates 0700 dirs with zero symlinks and rejects traversal/symlinks", () => {
		const rootDir = makeTempDir();
		const store = new ProfileStore({ rootDir, platform: "linux" });

		const dirs = store.ensureIsolatedDirs("work_1");
		for (const target of [dirs.profileRoot, dirs.geminiDir, dirs.appDataDir, dirs.configDir]) {
			const stat = fs.lstatSync(target);
			expect(stat.isDirectory()).toBe(true);
			expect(stat.isSymbolicLink()).toBe(false);
			expect(stat.mode & 0o777).toBe(0o700);
		}

		// Path traversal & invalid slugs rejected
		expect(() => validateProfileId("../escape")).toThrow();
		expect(() => store.ensureIsolatedDirs("../escape")).toThrow(/path separators|traversal/i);
		expect(() => store.ensureIsolatedDirs("nested/slash")).toThrow();
		expect(() => store.ensureIsolatedDirs(".hidden")).toThrow();

		// Pre-planted symlink inside profiles dir must be rejected
		const outsideDir = makeTempDir("omp-agy-outside-");
		fs.symlinkSync(outsideDir, path.join(store.profilesDir, "symlinked"));
		expect(() => store.ensureIsolatedDirs("symlinked")).toThrow(/symlink/i);

		// Dangling symlink must also be rejected
		fs.symlinkSync(path.join(outsideDir, "does-not-exist"), path.join(store.profilesDir, "dangling"));
		expect(() => store.ensureIsolatedDirs("dangling")).toThrow(/symlink/i);
	});

	test("buildAgyRuntimeEnv handles default, isolated Linux, and gemini-api-key profiles properly", () => {
		const rootDir = makeTempDir();
		const parentEnv: Record<string, string | undefined> = {
			HOME: "/home/real-user",
			PATH: "/usr/bin",
			GEMINI_API_KEY: "ambient-key-should-be-scrubbed",
			GOOGLE_API_KEY: "ambient-google-key",
			GOOGLE_APPLICATION_CREDENTIALS: "/tmp/adc.json",
			GOOGLE_CLOUD_PROJECT: "ambient-proj",
			GOOGLE_CLOUD_LOCATION: "us-central1",
			AGY_ADC_AUTH: "1",
			GNOME_KEYRING_CONTROL: "/run/user/1000/keyring",
			XDG_CONFIG_HOME: "/home/real-user/.config",
			XDG_DATA_HOME: "/home/real-user/.local/share",
			XDG_CACHE_HOME: "/home/real-user/.cache",
			XDG_STATE_HOME: "/home/real-user/.local/state",
			MY_PAID_GEMINI_KEY: "test-env-api-key-value",
		};
		const store = new ProfileStore({ rootDir, platform: "linux", env: parentEnv });
		const defProfile = store.load().profiles[0]!;

		// Default profile preserves real HOME and native keyring, sets AGY_CLI_DISABLE_AUTO_UPDATE="true"
		const defBuild = store.buildAgyRuntimeEnv(defProfile);
		expect(defBuild.args).toEqual([]);
		expect(defBuild.env.HOME).toBe("/home/real-user");
		expect(defBuild.env.GNOME_KEYRING_CONTROL).toBe("/run/user/1000/keyring");
		expect(defBuild.env.SSH_TTY).toBeUndefined();
		expect(defBuild.env[AGY_DISABLE_AUTO_UPDATE_ENV_KEY]).toBe(AGY_DISABLE_AUTO_UPDATE_ENV_VALUE);
		expect(defBuild.env[AGY_DISABLE_AUTO_UPDATE_ENV_KEY]).toBe("true");

		// Isolated profile keeps real HOME, passes --gemini-dir/--app-data-dir, scrubs keys, sets Linux SSH_TTY + DBUS
		const isoProfile = makeIsolatedProfile({ id: "work" });
		const isoBuild = store.buildAgyRuntimeEnv(isoProfile);
		expect(isoBuild.env.HOME).toBe("/home/real-user");
		expect(isoBuild.geminiDir).toBe(path.join(rootDir, "profiles", "work", ".gemini"));
		expect(isoBuild.appDataDir).toBe(path.join(rootDir, "profiles", "work", ".gemini", "antigravity-cli"));
		// agy >= 1.5.22 requires --app-data-dir to be relative ("antigravity-cli") under --gemini-dir
		expect(isoBuild.args).toEqual(["--gemini-dir", isoBuild.geminiDir!, "--app-data-dir", "antigravity-cli"]);
		for (const key of ISOLATED_PROFILE_SCRUB_ENV_KEYS) {
			expect(isoBuild.env[key]).toBeUndefined();
		}
		expect(isoBuild.env.SSH_TTY).toBe("omp-profile-work");
		expect(isoBuild.env.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/nonexistent/omp-work");
		expect(isoBuild.env[AGY_DISABLE_AUTO_UPDATE_ENV_KEY]).toBe("true");

		// gemini-api-key profile maps profile.apiKeyEnvVar -> GEMINI_API_KEY without storing key on disk
		const paygProfile = makeIsolatedProfile({
			id: "gemini-payg",
			kind: "gemini-api-key",
			authMethod: "gemini-api-key",
			billingClass: "metered",
			apiKeyEnvVar: "MY_PAID_GEMINI_KEY",
		});
		const paygBuild = store.buildAgyRuntimeEnv(paygProfile);
		expect(paygBuild.env.GEMINI_API_KEY).toBe("test-env-api-key-value");
		expect(paygBuild.env.GOOGLE_API_KEY).toBeUndefined();
		expect(paygBuild.env[AGY_DISABLE_AUTO_UPDATE_ENV_KEY]).toBe("true");
	});

	test("buildUsageProbeEnv sets HOME=<profileRoot> for isolated profiles and scrubs API keys", () => {
		const rootDir = makeTempDir();
		const store = new ProfileStore({
			rootDir,
			platform: "linux",
			env: {
				HOME: "/home/real-user",
				GEMINI_API_KEY: "should-scrub",
				GOOGLE_API_KEY: "should-scrub-too",
			},
		});

		const isoProfile = makeIsolatedProfile({ id: "client-b" });
		const probe = store.buildUsageProbeEnv(isoProfile);
		expect(probe.args).toEqual([]);
		expect(probe.env.HOME).toBe(path.join(rootDir, "profiles", "client-b"));
		expect(probe.env.GEMINI_API_KEY).toBeUndefined();
		expect(probe.env.GOOGLE_API_KEY).toBeUndefined();
		expect(probe.env.SSH_TTY).toBe("omp-profile-client-b");
		expect(probe.env[AGY_DISABLE_AUTO_UPDATE_ENV_KEY]).toBe("true");
	});

	test("checkMacOsKeychainSafety warns on darwin + isolated agy-acp and blocks unsafe login by default", async () => {
		const rootDir = makeTempDir();
		const darwinStore = new ProfileStore({ rootDir, platform: "darwin", env: { HOME: "/Users/dev" } });
		darwinStore.load();

		const isoOauth = darwinStore.upsertProfile(makeIsolatedProfile({ id: "work-mac" }));
		const defaultProfile = darwinStore.getProfile("default")!;
		const paygProfile = darwinStore.upsertProfile(
			makeIsolatedProfile({
				id: "payg-mac",
				kind: "gemini-api-key",
				authMethod: "gemini-api-key",
				billingClass: "metered",
				apiKeyEnvVar: "GEMINI_API_KEY",
			}),
		);

		const isoSafety = darwinStore.checkMacOsKeychainSafety(isoOauth);
		expect(isoSafety.safe).toBe(false);
		expect(isoSafety.warning).toContain("1.5.16");
		expect(isoSafety.warning).toContain("Keychain");
		expect(isoSafety.recommendation).toContain("gemini-api-key");
		expect(isoSafety.recommendation).toContain("agent-platform");

		expect(darwinStore.checkMacOsKeychainSafety(defaultProfile).safe).toBe(true);
		expect(darwinStore.checkMacOsKeychainSafety(paygProfile).safe).toBe(true);

		let invoked = false;
		const runner: AgyCommandRunner = {
			async exec(): Promise<SubprocessResult> {
				invoked = true;
				return { exitCode: 0, stdout: "ok", stderr: "" };
			},
		};

		// Refuses unsafe isolated OAuth login on macOS without explicit override
		const blockedRes = await darwinStore.runOfficialLogin("work-mac", {
			binaryPath: "/usr/local/bin/agy",
			runner,
		});
		expect(blockedRes.ok).toBe(false);
		expect(blockedRes.macOsSafety.safe).toBe(false);
		expect(invoked).toBe(false);
	});

	test("runOfficialLogin invokes official `agy acp --login` via AgyCommandRunner and redacts output", async () => {
		const rootDir = makeTempDir();
		const store = new ProfileStore({ rootDir, platform: "linux", env: { HOME: "/home/dev" } });
		store.load();
		store.upsertProfile(makeIsolatedProfile({ id: "work" }));

		const calls: Array<{ binaryPath: string; args: string[]; env: Record<string, string | undefined> }> = [];
		const runner: AgyCommandRunner = {
			async exec(binaryPath, args, options): Promise<SubprocessResult> {
				calls.push({ binaryPath, args, env: options.env });
				return {
					exitCode: 0,
					stdout: "Login complete Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload",
					stderr: "",
				};
			},
		};

		const result = await store.runOfficialLogin("work", {
			binaryPath: "/usr/bin/agy",
			runner,
		});

		expect(result.ok).toBe(true);
		expect(result.macOsSafety.safe).toBe(true);
		expect(result.stdout).toContain("Bearer <redacted>");
		expect(result.stdout).not.toContain("secretpayload");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.binaryPath).toBe("/usr/bin/agy");
		expect(calls[0]?.args[0]).toBe("acp");
		expect(calls[0]?.args[1]).toBe("--login");
		expect(calls[0]?.args).toContain("--gemini-dir");
		expect(calls[0]?.args).toContain("--app-data-dir");
		expect(calls[0]?.env[AGY_DISABLE_AUTO_UPDATE_ENV_KEY]).toBe("true");
		// Isolated dirs created before invoking agy
		expect(fs.existsSync(path.join(rootDir, "profiles", "work", ".gemini", "antigravity-cli"))).toBe(true);
	});

	test("pruneIsolatedArtifacts removes logs older than 7d and dead-PID locks while keeping recent logs and live locks", () => {
		const rootDir = makeTempDir();
		const fakeClock = makeFakeClock(1_800_000_000_000);
		const store = new ProfileStore({ rootDir, platform: "linux", clock: fakeClock.clock });
		const dirs = store.ensureIsolatedDirs("work");

		const logDir = path.join(dirs.appDataDir, "log");
		const presenceDir = path.join(dirs.appDataDir, "presence");
		fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
		fs.mkdirSync(presenceDir, { recursive: true, mode: 0o700 });

		const oldLog = path.join(logDir, "cli-old.log");
		const freshLog = path.join(logDir, "cli-fresh.log");
		fs.writeFileSync(oldLog, "old");
		fs.writeFileSync(freshLog, "fresh");

		const eightDaysAgoSec = (fakeClock.clock.now() - 8 * 86_400_000) / 1000;
		const oneDayAgoSec = (fakeClock.clock.now() - 1 * 86_400_000) / 1000;
		fs.utimesSync(oldLog, eightDaysAgoSec, eightDaysAgoSec);
		fs.utimesSync(freshLog, oneDayAgoSec, oneDayAgoSec);

		// Dead PID lock (999999999 is safely above Linux pid_max on standard systems)
		const deadLock = path.join(presenceDir, "999999999.lock");
		const liveLock = path.join(presenceDir, `${process.pid}.lock`);
		fs.writeFileSync(deadLock, JSON.stringify({ pid: 999999999 }));
		fs.writeFileSync(liveLock, `${process.pid}`);

		const pruned = store.pruneIsolatedArtifacts("work");
		expect(pruned.removedLogs).toBe(1);
		expect(pruned.removedLocks).toBe(1);
		expect(fs.existsSync(oldLog)).toBe(false);
		expect(fs.existsSync(freshLog)).toBe(true);
		expect(fs.existsSync(deadLock)).toBe(false);
		expect(fs.existsSync(liveLock)).toBe(true);
	});

	test("rejects dangling symlinks and rootDir/profilesDir symlinks across ensureIsolatedDirs, prune, remove, and buildAgyRuntimeEnv", () => {
		const outer = makeTempDir("omp-agy-symlink-");
		const missingTarget = path.join(outer, "nonexistent-target");

		// 1. Dangling rootDir symlink rejected by ensureIsolatedDirs
		const symlinkRoot = path.join(outer, "symlink-root");
		fs.symlinkSync(missingTarget, symlinkRoot);
		const badRootStore = new ProfileStore({ rootDir: symlinkRoot, platform: "linux" });
		expect(() => badRootStore.ensureIsolatedDirs("work")).toThrow(/symlink/i);

		// 2. Dangling profilesDir symlink rejected by ensureIsolatedDirs & buildAgyRuntimeEnv
		const root2 = makeTempDir();
		fs.symlinkSync(missingTarget, path.join(root2, "profiles"));
		const badProfilesStore = new ProfileStore({ rootDir: root2, platform: "linux" });
		expect(() => badProfilesStore.ensureIsolatedDirs("work")).toThrow(/symlink/i);
		expect(() => badProfilesStore.buildAgyRuntimeEnv(makeIsolatedProfile({ id: "work" }))).toThrow(/symlink/i);

		// 3. Dangling profileRoot symlink rejected by pruneIsolatedArtifacts, removeProfile, and buildAgyRuntimeEnv
		const root3 = makeTempDir();
		const store3 = new ProfileStore({ rootDir: root3, platform: "linux" });
		store3.load();
		const danglingProfile = store3.upsertProfile(makeIsolatedProfile({ id: "dangling-work" }));
		fs.mkdirSync(store3.profilesDir, { recursive: true, mode: 0o700 });
		fs.symlinkSync(missingTarget, path.join(store3.profilesDir, "dangling-work"));

		expect(() => store3.pruneIsolatedArtifacts("dangling-work")).toThrow(/symlink/i);
		expect(() => store3.buildAgyRuntimeEnv(danglingProfile)).toThrow(/symlink/i);
		expect(() => store3.removeProfile("dangling-work", { deleteIsolatedDir: true })).toThrow(/symlink/i);

		// 4. Dangling log dir symlink inside valid isolated profile rejected by pruneIsolatedArtifacts
		const root4 = makeTempDir();
		const store4 = new ProfileStore({ rootDir: root4, platform: "linux" });
		const dirs4 = store4.ensureIsolatedDirs("work-log");
		fs.symlinkSync(missingTarget, path.join(dirs4.appDataDir, "log"));
		expect(() => store4.pruneIsolatedArtifacts("work-log")).toThrow(/symlink/i);
	});

	test("buildAgyRuntimeEnv enforces macOS Keychain safety guard even when profiles.json is edited directly", () => {
		const rootDir = makeTempDir();
		const darwinStore = new ProfileStore({
			rootDir,
			platform: "darwin",
			env: { HOME: "/Users/dev", GEMINI_API_KEY: "test-mac-payg-key" },
		});
		const isoOauth = makeIsolatedProfile({ id: "edited-mac-oauth" });

		// Isolated OAuth profile on darwin MUST throw in buildAgyRuntimeEnv
		expect(() => darwinStore.buildAgyRuntimeEnv(isoOauth)).toThrow(/macOS|Keychain/i);

		// Metered isolated gemini-api-key and default OAuth profiles remain allowed on darwin
		const isoPayg = makeIsolatedProfile({
			id: "mac-payg",
			kind: "gemini-api-key",
			authMethod: "gemini-api-key",
			billingClass: "metered",
			apiKeyEnvVar: "GEMINI_API_KEY",
		});
		expect(() => darwinStore.buildAgyRuntimeEnv(isoPayg)).not.toThrow();

		const defProfile = darwinStore.load().profiles[0]!;
		expect(() => darwinStore.buildAgyRuntimeEnv(defProfile)).not.toThrow();
	});

	test("buildAgyRuntimeEnv scrubs GOOGLE_API_KEY and GOOGLE_APPLICATION_CREDENTIALS for gemini-api-key even with storage: default", () => {
		const rootDir = makeTempDir();
		const store = new ProfileStore({
			rootDir,
			platform: "linux",
			env: {
				HOME: "/home/real-user",
				GEMINI_API_KEY: "ambient-gemini",
				GOOGLE_API_KEY: "ambient-google",
				GOOGLE_APPLICATION_CREDENTIALS: "/etc/secret/adc.json",
				CUSTOM_API_KEY: "chosen-api-key",
			},
		});

		const defaultStorageApiKey: AccountProfile = {
			id: "payg-default-storage",
			label: "PAYG Default Storage",
			kind: "gemini-api-key",
			authMethod: "gemini-api-key",
			billingClass: "metered",
			storage: "default",
			apiKeyEnvVar: "CUSTOM_API_KEY",
			priority: 2,
			enabled: true,
		};

		const built = store.buildAgyRuntimeEnv(defaultStorageApiKey);
		expect(built.env.GEMINI_API_KEY).toBe("chosen-api-key");
		expect(built.env.GOOGLE_API_KEY).toBeUndefined();
		expect(built.env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
	});

	test("load() recovers cleanly with warning and default config when profiles.json contains corrupt JSON or invalid schema", () => {
		const rootDir = makeTempDir();
		const warnings: string[] = [];
		const store = new ProfileStore({
			rootDir,
			platform: "linux",
			logger: {
				debug: () => {},
				info: () => {},
				warn: msg => warnings.push(msg),
				error: () => {},
			},
		});

		fs.writeFileSync(store.configPath, "{corrupt json!!!", "utf8");
		const recovered1 = store.load();
		expect(recovered1.version).toBe(1);
		expect(recovered1.defaultProfileId).toBe("default");
		expect(recovered1.profiles).toHaveLength(1);
		expect(recovered1.profiles[0]?.id).toBe("default");
		expect(warnings.length).toBeGreaterThanOrEqual(1);

		// Invalid top-level schema (array) also recovers cleanly
		fs.writeFileSync(store.configPath, "[]", "utf8");
		const recovered2 = store.load();
		expect(recovered2.defaultProfileId).toBe("default");
		expect(warnings.length).toBeGreaterThanOrEqual(2);
	});

	test("runOfficialLogin streams stdout/stderr chunks live via onOutput (redacted) when using default Bun spawn", async () => {
		const rootDir = makeTempDir();
		const store = new ProfileStore({ rootDir, platform: "linux", env: { HOME: rootDir, PATH: process.env.PATH } });
		store.load();
		store.upsertProfile(makeIsolatedProfile({ id: "live-login" }));

		const flagPath = path.join(rootDir, "saw-auth-url.flag");
		const fakeLoginBin = path.join(rootDir, "fake-agy-login");
		const script = `#!/usr/bin/env bun
import * as fs from "node:fs";
process.stdout.write("Visit https://accounts.google.com/device?code=LIVE-1234\\n");
process.stderr.write("debug Bearer eyJhbGciOiJIUzI1NiJ9.supersecrettokenvalue\\n");
const deadline = Date.now() + 4000;
while (!fs.existsSync(${JSON.stringify(flagPath)}) && Date.now() < deadline) {
	await Bun.sleep(15);
}
if (!fs.existsSync(${JSON.stringify(flagPath)})) {
	process.stderr.write("timed out waiting for live onOutput callback\\n");
	process.exit(2);
}
process.stdout.write("Login complete\\n");
`;
		fs.writeFileSync(fakeLoginBin, script, { encoding: "utf8", mode: 0o755 });
		fs.chmodSync(fakeLoginBin, 0o755);

		const streamedChunks: string[] = [];
		const result = await store.runOfficialLogin("live-login", {
			binaryPath: fakeLoginBin,
			timeoutMs: 5_000,
			onOutput: chunk => {
				streamedChunks.push(chunk);
				if (chunk.includes("https://accounts.google.com/device?code=LIVE-1234")) {
					fs.writeFileSync(flagPath, "seen", "utf8");
				}
			},
		});

		expect(result.ok).toBe(true);
		expect(result.exitCode).toBe(0);
		expect(fs.existsSync(flagPath)).toBe(true);
		const combinedStreamed = streamedChunks.join("");
		expect(combinedStreamed).toContain("https://accounts.google.com/device?code=LIVE-1234");
		expect(combinedStreamed).toContain("Bearer <redacted>");
		expect(combinedStreamed).not.toContain("supersecrettokenvalue");
	});

	test("runOfficialLogin pipes interactive OAuth authorization code via stdin (and exits cleanly on cancel)", async () => {
		const rootDir = makeTempDir();
		const store = new ProfileStore({ rootDir, platform: "linux", env: { HOME: rootDir, PATH: process.env.PATH } });
		store.load();
		store.upsertProfile(makeIsolatedProfile({ id: "oauth-interactive" }));

		const fakeLoginBin = path.join(rootDir, "fake-agy-oauth-stdin");
		const script = `#!/usr/bin/env bun
process.stdout.write("Open this link in a browser to log in with Google:\\n\\n  https://accounts.google.com/o/oauth2/auth?client_id=test&state=xyz\\n\\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\\n");
const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let buf = "";
while (true) {
	const { done, value } = await reader.read();
	if (done) break;
	buf += decoder.decode(value, { stream: true });
	if (buf.includes("\\n")) break;
}
const code = buf.trim();
if (code === "4/0A_VALID_AUTH_CODE") {
	process.stdout.write("Successfully logged in.\\n");
	process.exit(0);
}
process.stderr.write("login cancelled: no authorization code was entered\\n");
process.exit(1);
`;
		fs.writeFileSync(fakeLoginBin, script, { encoding: "utf8", mode: 0o755 });
		fs.chmodSync(fakeLoginBin, 0o755);

		let receivedUrl: string | undefined;
		const okRes = await store.runOfficialLogin("oauth-interactive", {
			binaryPath: fakeLoginBin,
			timeoutMs: 5_000,
			promptForCode: async prompt => {
				receivedUrl = prompt.authUrl;
				return "4/0A_VALID_AUTH_CODE";
			},
		});
		expect(okRes.ok).toBe(true);
		expect(okRes.exitCode).toBe(0);
		expect(receivedUrl).toBe("https://accounts.google.com/o/oauth2/auth?client_id=test&state=xyz");
		expect(okRes.authUrl).toBe("https://accounts.google.com/o/oauth2/auth?client_id=test&state=xyz");

		// Cancelled prompt closes stdin cleanly without hanging
		const cancelRes = await store.runOfficialLogin("oauth-interactive", {
			binaryPath: fakeLoginBin,
			timeoutMs: 5_000,
			promptForCode: async () => undefined,
		});
		expect(cancelRes.ok).toBe(false);
		expect(cancelRes.exitCode).toBe(1);
		expect(cancelRes.stderr).toContain("login cancelled");
	});

	test("isolated agent-platform restores Vertex/ADC env vars while keeping non-ADC keys scrubbed for all isolated profiles", () => {
		const rootDir = makeTempDir();
		const parentEnv: Record<string, string | undefined> = {
			HOME: "/home/real-user",
			PATH: "/usr/bin",
			GEMINI_API_KEY: "ambient-gemini-key",
			GOOGLE_API_KEY: "ambient-google-key",
			GOOGLE_APPLICATION_CREDENTIALS: "/etc/gcp/adc.json",
			AGY_ADC_AUTH: "1",
			GOOGLE_CLOUD_PROJECT: "env-gcp-project",
			GOOGLE_CLOUD_LOCATION: "us-east1",
			GNOME_KEYRING_CONTROL: "/run/user/1000/keyring",
			XDG_CONFIG_HOME: "/home/real-user/.config",
		};
		const store = new ProfileStore({ rootDir, platform: "linux", env: parentEnv });

		// Isolated agent-platform WITH vertexConfig overrides project/location and restores ADC credentials
		const vertexWithConfig = makeIsolatedProfile({
			id: "vertex-prod",
			kind: "agent-platform",
			authMethod: "agent-platform",
			billingClass: "metered",
			vertexConfig: { project: "cfg-project", location: "europe-west4" },
		});
		const builtWithCfg = store.buildAgyRuntimeEnv(vertexWithConfig);
		expect(builtWithCfg.env.GOOGLE_APPLICATION_CREDENTIALS).toBe("/etc/gcp/adc.json");
		expect(builtWithCfg.env.AGY_ADC_AUTH).toBe("1");
		expect(builtWithCfg.env.GOOGLE_CLOUD_PROJECT).toBe("cfg-project");
		expect(builtWithCfg.env.GOOGLE_CLOUD_LOCATION).toBe("europe-west4");
		// Unrelated API keys & keyring/XDG remain scrubbed!
		expect(builtWithCfg.env.GEMINI_API_KEY).toBeUndefined();
		expect(builtWithCfg.env.GOOGLE_API_KEY).toBeUndefined();
		expect(builtWithCfg.env.GNOME_KEYRING_CONTROL).toBeUndefined();
		expect(builtWithCfg.env.XDG_CONFIG_HOME).toBeUndefined();
		expect(builtWithCfg.env[AGY_DISABLE_AUTO_UPDATE_ENV_KEY]).toBe("true");

		// Isolated agent-platform WITHOUT vertexConfig falls back to base env project/location
		const vertexEnvFallback = makeIsolatedProfile({
			id: "vertex-env",
			kind: "agent-platform",
			authMethod: "agent-platform",
			billingClass: "metered",
		});
		const builtFallback = store.buildAgyRuntimeEnv(vertexEnvFallback);
		expect(builtFallback.env.GOOGLE_APPLICATION_CREDENTIALS).toBe("/etc/gcp/adc.json");
		expect(builtFallback.env.AGY_ADC_AUTH).toBe("1");
		expect(builtFallback.env.GOOGLE_CLOUD_PROJECT).toBe("env-gcp-project");
		expect(builtFallback.env.GOOGLE_CLOUD_LOCATION).toBe("us-east1");

		// Isolated OAuth profile still scrubs ALL ISOLATED_PROFILE_SCRUB_ENV_KEYS including ADC!
		const isoOauth = makeIsolatedProfile({ id: "oauth-iso" });
		const builtOauth = store.buildAgyRuntimeEnv(isoOauth);
		for (const key of ISOLATED_PROFILE_SCRUB_ENV_KEYS) {
			expect(builtOauth.env[key]).toBeUndefined();
		}
	});

	test("gemini-api-key fails fast with actionable error when apiKeyEnvVar is unset or empty", () => {
		const rootDir = makeTempDir();
		const store = new ProfileStore({
			rootDir,
			platform: "linux",
			env: {
				HOME: "/home/dev",
				EMPTY_GEMINI_KEY: "   ",
			},
		});

		const missingKeyProfile = makeIsolatedProfile({
			id: "payg-missing",
			kind: "gemini-api-key",
			authMethod: "gemini-api-key",
			billingClass: "metered",
			apiKeyEnvVar: "UNSET_GEMINI_KEY",
		});
		expect(() => store.buildAgyRuntimeEnv(missingKeyProfile)).toThrow(/UNSET_GEMINI_KEY.*unset or empty/i);
		expect(() => store.buildModelDiscoveryEnv(missingKeyProfile)).toThrow(/UNSET_GEMINI_KEY.*unset or empty/i);

		const emptyKeyProfile = makeIsolatedProfile({
			id: "payg-empty",
			kind: "gemini-api-key",
			authMethod: "gemini-api-key",
			billingClass: "metered",
			apiKeyEnvVar: "EMPTY_GEMINI_KEY",
		});
		expect(() => store.buildAgyRuntimeEnv(emptyKeyProfile)).toThrow(/EMPTY_GEMINI_KEY.*unset or empty/i);
	});

	test("buildModelDiscoveryEnv preserves gemini-api-key and agent-platform credentials while isolating HOME", () => {
		const rootDir = makeTempDir();
		const store = new ProfileStore({
			rootDir,
			platform: "linux",
			env: {
				HOME: "/home/dev",
				GEMINI_API_KEY: "ambient-should-not-leak-to-oauth",
				MY_PAYG_KEY: "payg-discovery-key",
				GOOGLE_APPLICATION_CREDENTIALS: "/etc/gcp/adc.json",
				AGY_ADC_AUTH: "1",
				GOOGLE_CLOUD_PROJECT: "vertex-proj",
				GOOGLE_CLOUD_LOCATION: "us-central1",
			},
		});

		const payg = makeIsolatedProfile({
			id: "payg",
			kind: "gemini-api-key",
			authMethod: "gemini-api-key",
			billingClass: "metered",
			apiKeyEnvVar: "MY_PAYG_KEY",
		});
		const paygEnv = store.buildModelDiscoveryEnv(payg);
		expect(paygEnv.args).toEqual([]);
		expect(paygEnv.env.HOME).toBe(path.join(rootDir, "profiles", "payg"));
		expect(paygEnv.env.GEMINI_API_KEY).toBe("payg-discovery-key");
		expect(paygEnv.env[AGY_DISABLE_AUTO_UPDATE_ENV_KEY]).toBe("true");

		const vertex = makeIsolatedProfile({
			id: "vertex",
			kind: "agent-platform",
			authMethod: "agent-platform",
			billingClass: "metered",
			vertexConfig: { project: "override-proj", location: "us-west1" },
		});
		const vertexEnv = store.buildModelDiscoveryEnv(vertex);
		expect(vertexEnv.env.HOME).toBe(path.join(rootDir, "profiles", "vertex"));
		expect(vertexEnv.env.GOOGLE_APPLICATION_CREDENTIALS).toBe("/etc/gcp/adc.json");
		expect(vertexEnv.env.AGY_ADC_AUTH).toBe("1");
		expect(vertexEnv.env.GOOGLE_CLOUD_PROJECT).toBe("override-proj");
		expect(vertexEnv.env.GOOGLE_CLOUD_LOCATION).toBe("us-west1");
		expect(vertexEnv.env.GEMINI_API_KEY).toBeUndefined();

		const oauth = makeIsolatedProfile({ id: "oauth-sub" });
		const oauthEnv = store.buildModelDiscoveryEnv(oauth);
		expect(oauthEnv.env.GEMINI_API_KEY).toBeUndefined();
		expect(oauthEnv.env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
		expect(oauthEnv.env.HOME).toBe(path.join(rootDir, "profiles", "oauth-sub"));
	});

	test("supports opt-in process knobs across profiles.json, profile fields, and runtime options without forbidden flags", () => {
		const rootDir = makeTempDir();
		const store = new ProfileStore({ rootDir, platform: "linux", env: { HOME: "/home/dev" } });
		const cfg = store.load();
		cfg.sandbox = true;
		cfg.disableTelemetry = true;
		cfg.autoCompactOverride = "800K";
		cfg.disableEmbeddedRipgrep = true;
		cfg.hideAccountInfo = true;
		store.save(cfg);

		// Reload verifies knobs persist cleanly in profiles.json
		const reloaded = store.load();
		expect(reloaded.sandbox).toBe(true);
		expect(reloaded.disableTelemetry).toBe(true);
		expect(reloaded.autoCompactOverride).toBe("800K");
		expect(reloaded.disableEmbeddedRipgrep).toBe(true);
		expect(reloaded.hideAccountInfo).toBe(true);

		const defProfile = reloaded.profiles[0]!;
		const builtFromTopLevel = store.buildAgyRuntimeEnv(defProfile);
		expect(builtFromTopLevel.args).toContain("--sandbox");
		expect(builtFromTopLevel.args).toContain("--disable-telemetry");
		expect(builtFromTopLevel.env.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("800K");
		expect(builtFromTopLevel.env.ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP).toBe("true");
		expect(builtFromTopLevel.env.AGY_CLI_HIDE_ACCOUNT_INFO).toBe("true");
		expect(builtFromTopLevel.env[AGY_DISABLE_AUTO_UPDATE_ENV_KEY]).toBe("true");

		// Profile-level fields override top-level config, and call options override profile fields
		const customProfile = store.upsertProfile({
			...makeIsolatedProfile({ id: "knob-override" }),
			sandbox: false,
			autoCompactOverride: "80%",
			hideAccountInfo: false,
		});
		const builtProfileOverride = store.buildAgyRuntimeEnv(customProfile);
		expect(builtProfileOverride.args).not.toContain("--sandbox");
		expect(builtProfileOverride.args).toContain("--disable-telemetry");
		expect(builtProfileOverride.env.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("80%");
		expect(builtProfileOverride.env.AGY_CLI_HIDE_ACCOUNT_INFO).toBeUndefined();

		const builtCallOverride = store.buildAgyRuntimeEnv(customProfile, {
			sandbox: true,
			disableTelemetry: false,
			autoCompactOverride: "0.5M",
		});
		expect(builtCallOverride.args).toContain("--sandbox");
		expect(builtCallOverride.args).not.toContain("--disable-telemetry");
		expect(builtCallOverride.env.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("0.5M");

		// Rejects invalid/secret autoCompactOverride on save
		expect(() =>
			store.upsertProfile({
				...makeIsolatedProfile({ id: "bad-compact" }),
				autoCompactOverride: "ya29.secret_token_value_1234567890",
			}),
		).toThrow(/autoCompactOverride/);

		// Also supports nested `processKnobs` property from shared types.ts contract
		const nestedKnobProfile = store.upsertProfile({
			...makeIsolatedProfile({ id: "nested-knobs" }),
			processKnobs: { sandbox: false, autoCompactOverride: "700000" },
		});
		expect(nestedKnobProfile.processKnobs).toEqual({ sandbox: false, autoCompactOverride: "700000" });
		const builtNested = store.buildAgyRuntimeEnv(nestedKnobProfile);
		expect(builtNested.args).not.toContain("--sandbox");
		expect(builtNested.env.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("700000");
	});

	test("runConversationsCommand enforces --dry-run by default on compact/clean, serializes per profile, and redacts output", async () => {
		const rootDir = makeTempDir();
		const store = new ProfileStore({ rootDir, platform: "linux", env: { HOME: "/home/dev" } });
		store.load();
		store.upsertProfile(makeIsolatedProfile({ id: "work" }));

		const calls: Array<{ args: string[]; home?: string; autoUpdate?: string }> = [];
		const runner: AgyCommandRunner = {
			async exec(_bin, args, options): Promise<SubprocessResult> {
				calls.push({
					args: [...args],
					home: options.env.HOME,
					autoUpdate: options.env[AGY_DISABLE_AUTO_UPDATE_ENV_KEY],
				});
				return {
					exitCode: 0,
					stdout: "Conversations output Bearer eyJhbGciOiJIUzI1NiJ9.supersecretvalue",
					stderr: "",
				};
			},
		};

		// 1. list with limit & sort
		const listRes = await store.runConversationsCommand("work", "list", {
			binaryPath: "/usr/bin/agy",
			runner,
			limit: 10,
			sort: "size",
		});
		expect(listRes.ok).toBe(true);
		expect(listRes.dryRun).toBe(false);
		expect(listRes.stdout).toContain("Bearer <redacted>");
		expect(listRes.stdout).not.toContain("supersecretvalue");
		expect(calls[0]?.args).toEqual(["conversations", "list", "--limit", "10", "--sort", "size"]);
		expect(calls[0]?.home).toBe(path.join(rootDir, "profiles", "work"));
		expect(calls[0]?.autoUpdate).toBe("true");

		// 2. compact without confirm enforces --dry-run
		const compactDry = await store.runConversationsCommand("work", "compact", {
			binaryPath: "/usr/bin/agy",
			runner,
			ids: ["conv-123"],
		});
		expect(compactDry.dryRun).toBe(true);
		expect(calls[1]?.args).toEqual(["conversations", "compact", "--dry-run", "conv-123"]);

		// 3. clean without confirm enforces --dry-run; with confirm: true passes --yes
		const cleanDry = await store.runConversationsCommand("work", "clean", {
			binaryPath: "/usr/bin/agy",
			runner,
			keepRecent: 20,
			minSize: "50MB",
			olderThan: "30d",
		});
		expect(cleanDry.dryRun).toBe(true);
		expect(calls[2]?.args).toEqual([
			"conversations",
			"clean",
			"--dry-run",
			"--keep-recent",
			"20",
			"--min-size",
			"50MB",
			"--older-than",
			"30d",
		]);

		const cleanConfirmed = await store.runConversationsCommand("work", "clean", {
			binaryPath: "/usr/bin/agy",
			runner,
			confirm: true,
			keepRecent: 5,
		});
		expect(cleanConfirmed.dryRun).toBe(false);
		expect(calls[3]?.args).toEqual(["conversations", "clean", "--yes", "--keep-recent", "5"]);

		// 4. Rejects flag injection in ids / minSize / olderThan
		await expect(
			store.runConversationsCommand("work", "compact", {
				binaryPath: "/usr/bin/agy",
				runner,
				ids: ["--yes"],
			}),
		).rejects.toThrow(/Invalid conversation id/i);
		await expect(
			store.runConversationsCommand("work", "clean", {
				binaryPath: "/usr/bin/agy",
				runner,
				minSize: "--yes",
			}),
		).rejects.toThrow(/Invalid minSize/i);
		await expect(
			store.runConversationsCommand("work", "clean", {
				binaryPath: "/usr/bin/agy",
				runner,
				olderThan: "--agent",
			}),
		).rejects.toThrow(/Invalid olderThan/i);

		// 5. Serializes concurrent invocations on the same profile (#1884 safety)
		let activeCount = 0;
		let maxConcurrent = 0;
		const serialRunner: AgyCommandRunner = {
			async exec(): Promise<SubprocessResult> {
				activeCount += 1;
				maxConcurrent = Math.max(maxConcurrent, activeCount);
				await Bun.sleep(15);
				activeCount -= 1;
				return { exitCode: 0, stdout: "ok", stderr: "" };
			},
		};
		await Promise.all([
			store.runConversationsCommand("work", "list", { binaryPath: "/usr/bin/agy", runner: serialRunner }),
			store.runConversationsCommand("work", "list", { binaryPath: "/usr/bin/agy", runner: serialRunner }),
		]);
		expect(maxConcurrent).toBe(1);
	});

	test("runRemoteControlStatus runs strictly read-only status with bounded timeout and redacted output", async () => {
		const rootDir = makeTempDir();
		const store = new ProfileStore({ rootDir, platform: "linux", env: { HOME: "/home/dev" } });
		store.load();

		const captured: Array<{ args: string[]; timeoutMs?: number }> = [];
		let responseText = "antigravity-cli-daemon.service: inactive (dead)";
		let exitCode = 0;

		const runner: AgyCommandRunner = {
			async exec(_bin, args, options): Promise<SubprocessResult> {
				captured.push({ args: [...args], timeoutMs: options.timeoutMs });
				return { exitCode, stdout: responseText, stderr: "" };
			},
		};

		const inactive = await store.runRemoteControlStatus("default", {
			binaryPath: "/usr/bin/agy",
			runner,
			timeoutMs: 999_999, // must be bounded to <= 30_000
		});
		expect(inactive.ok).toBe(true);
		expect(inactive.active).toBe(false);
		expect(inactive.status).toBe("inactive");
		expect(captured[0]?.args).toEqual(["remote-control", "status"]);
		expect(captured[0]?.timeoutMs).toBeLessThanOrEqual(30_000);

		responseText = "Remote control daemon is active (running) Bearer abcdef1234567890_secret";
		const active = await store.runRemoteControlStatus("default", {
			binaryPath: "/usr/bin/agy",
			runner,
		});
		expect(active.ok).toBe(true);
		expect(active.active).toBe(true);
		expect(active.status).toBe("active");
		expect(active.stdout).toContain("Bearer <redacted>");
		expect(active.stdout).not.toContain("abcdef1234567890_secret");

		exitCode = 1;
		responseText = "";
		const failed = await store.runRemoteControlStatus("default", {
			binaryPath: "/usr/bin/agy",
			runner,
		});
		expect(failed.ok).toBe(false);
		expect(failed.active).toBe(false);
		expect(failed.status).toBe("unknown");
	});
});
