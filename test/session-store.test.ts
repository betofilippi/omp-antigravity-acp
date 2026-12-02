import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hashProfilePin } from "../src/core/compliance.ts";
import { SessionStore } from "../src/core/session-store.ts";
import type { SessionBindingRecord } from "../src/core/types.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-sessions-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && fs.existsSync(dir)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("SessionStore", () => {
	test("persists bindings atomically with 0o600 permissions and survives immediate reload (omp -p / omp -c)", () => {
		const dir = makeTempDir();
		const now = 1_765_000_000_000;
		const store = new SessionStore({ rootDir: dir, clock: { now: () => now } });

		const profileHash = hashProfilePin("antigravity-native", "work");
		const record: SessionBindingRecord = {
			ompSessionId: "omp-sess-1",
			agyConversationId: "agy-conv-99",
			profileId: "work",
			profileHash,
			cwd: "/workspace/demo",
			modelId: "gemini-4-neon",
			modelSlug: "gemini-4-neon-high",
			effort: "high",
			mode: "default",
			lastSyncedTurnHash: "0123456789abcdef",
			updatedAtMs: now,
		};

		store.set(record);
		store.flushSync();

		expect(fs.existsSync(store.filePath)).toBe(true);
		const fileStat = fs.statSync(store.filePath);
		expect(fileStat.mode & 0o777).toBe(0o600);
		const dirStat = fs.statSync(dir);
		expect(dirStat.mode & 0o777).toBe(0o700);

		// No temp files left behind
		const entries = fs.readdirSync(dir);
		expect(entries).toEqual(["sessions.json"]);

		// New store instance reads persisted bindings immediately
		const reloaded = new SessionStore({ rootDir: dir, clock: { now: () => now } });
		expect(reloaded.get("omp-sess-1")).toEqual(record);
		expect(reloaded.size).toBe(1);
	});

	test("supports set, get, delete, list (sorted newest first), and pruneOlderThan", () => {
		const dir = makeTempDir();
		let now = 1_000_000;
		const store = new SessionStore({ rootDir: dir, clock: { now: () => now } });

		const base = {
			profileId: "default",
			profileHash: hashProfilePin("antigravity-native", "default"),
			cwd: "/repo",
			modelId: "gemini-4-carbon",
			modelSlug: "gemini-4-carbon-medium",
		};

		store.set({ ...base, ompSessionId: "s-old", agyConversationId: "c-old", updatedAtMs: 100_000 });
		store.set({ ...base, ompSessionId: "s-mid", agyConversationId: "c-mid", updatedAtMs: 700_000 });
		store.set({ ...base, ompSessionId: "s-new", agyConversationId: "c-new", updatedAtMs: 950_000 });

		expect(store.list().map(r => r.ompSessionId)).toEqual(["s-new", "s-mid", "s-old"]);

		const pruned = store.pruneOlderThan(400_000);
		expect(pruned).toBe(1);
		expect(store.get("s-old")).toBeUndefined();
		expect(store.list().map(r => r.ompSessionId)).toEqual(["s-new", "s-mid"]);

		expect(store.delete("s-mid")).toBe(true);
		expect(store.delete("s-mid")).toBe(false);
		store.flushSync();

		now = 2_000_000;
		const reloaded = new SessionStore({ rootDir: dir, clock: { now: () => now } });
		expect(reloaded.list().map(r => r.ompSessionId)).toEqual(["s-new"]);
	});

	test("returns defensive copies and recovers cleanly from corrupt JSON on disk", () => {
		const dir = makeTempDir();
		const filePath = path.join(dir, "sessions.json");
		fs.writeFileSync(filePath, "{not valid json", "utf8");

		let warned = false;
		const store = new SessionStore({
			rootDir: dir,
			logger: {
				debug() {},
				info() {},
				warn() {
					warned = true;
				},
				error() {},
			},
		});
		expect(warned).toBe(true);
		expect(store.size).toBe(0);

		store.set({
			ompSessionId: "s1",
			agyConversationId: "c1",
			profileId: "default",
			profileHash: hashProfilePin("antigravity-native", "default"),
			cwd: "/repo",
			modelId: "gemini-4-neon",
			modelSlug: "gemini-4-neon-high",
			updatedAtMs: 123,
		});
		const copy = store.get("s1");
		expect(copy).toBeDefined();
		if (copy) {
			copy.profileId = "mutated";
		}
		expect(store.get("s1")?.profileId).toBe("default");
	});
});
