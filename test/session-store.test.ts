import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hashProfilePin } from "../src/core/compliance.ts";
import { isTransientSessionId, SessionStore } from "../src/core/session-store.ts";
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

	test("multi-process flushSync merges sibling bindings without clobbering, honors delete tombstones, and bounds retention", () => {
		const dir = makeTempDir();
		let now = 1_765_000_000_000;
		const clock = { now: () => now };

		const base = {
			profileId: "default",
			profileHash: hashProfilePin("antigravity-native", "default"),
			cwd: "/repo",
			modelId: "gemini-4-neon",
			modelSlug: "gemini-4-neon-xhigh",
		};

		// Seed initial shared session on disk
		const seed = new SessionStore({ rootDir: dir, clock });
		seed.set({ ...base, ompSessionId: "shared", agyConversationId: "agy-shared-1", updatedAtMs: now });
		seed.flushSync();

		// Two sibling OMP processes open the same store concurrently
		const procA = new SessionStore({ rootDir: dir, clock });
		const procB = new SessionStore({ rootDir: dir, clock });

		// Process A writes session-A and updates shared session
		now += 1_000;
		procA.set({ ...base, ompSessionId: "sess-A", agyConversationId: "agy-A", updatedAtMs: now });
		procA.set({ ...base, ompSessionId: "shared", agyConversationId: "agy-shared-A", updatedAtMs: now });
		procA.flushSync();

		// Process B (opened BEFORE procA flushed!) writes session-B and flushes -> MUST NOT erase sess-A or newer shared!
		now += 1_000;
		procB.set({ ...base, ompSessionId: "sess-B", agyConversationId: "agy-B", updatedAtMs: now });
		procB.flushSync();

		// Both processes' sessions survive on disk, and procA's newer shared binding is preserved
		const check = new SessionStore({ rootDir: dir, clock });
		expect(check.get("sess-A")?.agyConversationId).toBe("agy-A");
		expect(check.get("sess-B")?.agyConversationId).toBe("agy-B");
		expect(check.get("shared")?.agyConversationId).toBe("agy-shared-A");

		// Live procA.get("sess-B") picks up sibling write from disk transparently
		expect(procA.get("sess-B")?.agyConversationId).toBe("agy-B");

		// Explicit delete() tombstone removes entry on flushSync without resurrecting it from disk
		now += 1_000;
		expect(procA.delete("sess-A")).toBe(true);
		procA.flushSync();
		const afterDelete = new SessionStore({ rootDir: dir, clock });
		expect(afterDelete.get("sess-A")).toBeUndefined();
		expect(afterDelete.get("sess-B")?.agyConversationId).toBe("agy-B");

		// Bounded retention: maxEntries keeps newest bindings only, and lockfile is cleaned up
		const bounded = new SessionStore({ rootDir: dir, clock, maxEntries: 2, maxAgeMs: 0 });
		now += 1_000;
		bounded.set({ ...base, ompSessionId: "sess-C", agyConversationId: "agy-C", updatedAtMs: now });
		bounded.flushSync();
		expect(bounded.list().map(r => r.ompSessionId)).toEqual(["sess-C", "sess-B"]);
		expect(fs.readdirSync(dir)).toEqual(["sessions.json"]);
	});

	test("isTransientSessionId classifies ephemeral and :side: keys and flushSync strips transient records", () => {
		expect(isTransientSessionId("")).toBe(true);
		expect(isTransientSessionId("ephemeral_1234")).toBe(true);
		expect(isTransientSessionId("01a233f6-6253-737f-8382-4e04af98728b:side:15e5795434b2ec45")).toBe(true);
		expect(isTransientSessionId("01a233f6-6253-737f-8382-4e04af98728b:side:conversation:btw")).toBe(true);
		expect(isTransientSessionId("01a233f6-6253-737f-8382-4e04af98728b")).toBe(false);

		const dir = makeTempDir();
		const base = {
			profileId: "personal",
			profileHash: hashProfilePin("antigravity-native", "personal"),
			cwd: "/workspace",
			modelId: "gemini-4-neon-teste",
			modelSlug: "gemini-4-neon",
			updatedAtMs: 1_765_000_000_000,
		};

		// Seed legacy disk file containing stale :side: and ephemeral_ records alongside a main session
		const sessionsPath = path.join(dir, "sessions.json");
		fs.writeFileSync(
			sessionsPath,
			JSON.stringify(
				{
					version: 1,
					sessions: {
						"main-1": { ...base, ompSessionId: "main-1", agyConversationId: "agy-main-1" },
						"main-1:side:abc123": { ...base, ompSessionId: "main-1:side:abc123", agyConversationId: "agy-side" },
						ephemeral_xyz: { ...base, ompSessionId: "ephemeral_xyz", agyConversationId: "agy-eph" },
					},
				},
				null,
				2,
			),
			{ mode: 0o600 },
		);

		const clock = { now: () => 1_765_000_002_000 };
		const store = new SessionStore({ rootDir: dir, clock });
		store.set({ ...base, ompSessionId: "main-2", agyConversationId: "agy-main-2", updatedAtMs: 1_765_000_001_000 });
		store.flushSync();

		const onDisk = JSON.parse(fs.readFileSync(sessionsPath, "utf8")) as {
			sessions: Record<string, unknown>;
		};
		expect(Object.keys(onDisk.sessions).sort()).toEqual(["main-1", "main-2"]);
	});

	test("list() merges sibling-process disk writes transparently without requiring reloadSync() or get()", () => {
		const dir = makeTempDir();
		let now = 1_765_000_000_000;
		const clock = { now: () => now };

		const base = {
			profileId: "default",
			profileHash: hashProfilePin("antigravity-native", "default"),
			cwd: "/repo",
			modelId: "gemini-4-neon",
			modelSlug: "gemini-4-neon-high",
		};

		const procA = new SessionStore({ rootDir: dir, clock });
		const procB = new SessionStore({ rootDir: dir, clock });

		procA.set({ ...base, ompSessionId: "sess-a", agyConversationId: "agy-a", updatedAtMs: now });
		procA.flushSync();
		expect(procA.list().map(r => r.ompSessionId)).toEqual(["sess-a"]);

		// Sibling procB writes a newer session to disk.
		now += 5_000;
		procB.set({ ...base, ompSessionId: "sess-b", agyConversationId: "agy-b", updatedAtMs: now });
		procB.flushSync();

		// procA.list() immediately observes sess-b from disk (newest first) without calling reloadSync() or get().
		expect(procA.list().map(r => r.ompSessionId)).toEqual(["sess-b", "sess-a"]);

		// Canonical ACP v1 modes (`accept-edits`, `auto`) and lastSyncedDeltaLedger survive persistence and reload cleanly.
		now += 1_000;
		procA.set({
			...base,
			ompSessionId: "sess-mode",
			agyConversationId: "agy-mode",
			mode: "accept-edits",
			lastSyncedTurnHash: "0123456789abcdef",
			lastSyncedDeltaLedger: [
				{ digest: "aaaaaaaaaaaaaaaa" },
				{ digest: "bbbbbbbbbbbbbbbb", toolCallId: "call_1" },
			],
			updatedAtMs: now,
		});
		procA.flushSync();
		const reloaded = new SessionStore({ rootDir: dir, clock });
		expect(reloaded.get("sess-mode")?.mode).toBe("accept-edits");
		expect(reloaded.get("sess-mode")?.lastSyncedDeltaLedger).toEqual([
			{ digest: "aaaaaaaaaaaaaaaa" },
			{ digest: "bbbbbbbbbbbbbbbb", toolCallId: "call_1" },
		]);
	});
});
