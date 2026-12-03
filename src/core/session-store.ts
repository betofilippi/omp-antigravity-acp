/**
 * Atomic synchronous session binding persistence (`<rootDir>/sessions.json`).
 *
 * Uses atomic temp-file + rename with `0o600` permissions and synchronous
 * `flushSync()` on every turn settlement so fast `omp -p` exits never lose
 * `omp -c` resume bindings. Stores only SHA-256 `profileHash` and non-secret
 * ACP session metadata (never emails, tokens, or credentials).
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
	AgySessionMode,
	BridgeLogger,
	Clock,
	DeltaLedgerEntry,
	Effort,
	SessionBindingRecord,
} from "./types.ts";

export interface SessionStoreOptions {
	rootDir: string;
	fileName?: string;
	clock?: Clock;
	logger?: BridgeLogger;
	/** Maximum session bindings retained on flushSync (default 500, newest first). */
	maxEntries?: number;
	/** Maximum binding age in ms pruned automatically on flushSync (default 30 days; 0 disables). */
	maxAgeMs?: number;
}

interface PersistedSessionFile {
	version: 1;
	sessions: Record<string, SessionBindingRecord>;
}

const VALID_EFFORTS = new Set<string>(["minimal", "low", "medium", "high", "xhigh", "max"]);
const VALID_MODES = new Set<string>(["default", "accept-edits", "auto", "auto_edit", "yolo", "plan"]);
const DEFAULT_CLOCK: Clock = { now: () => Date.now() };
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 5_000;
const LOCK_WAIT_MS = 250;
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

/**
 * Returns true for transient/ephemeral OMP session keys that should not be
 * persisted to durable disk stores (`sessions.json`, `router-state.json`):
 * - synthetic no-session keys (`ephemeral_<uuid>`)
 * - OMP side-query / `/btw` / handoff side-conversation keys (`<id>:side:<...>`)
 */
export function isTransientSessionId(sessionId: string): boolean {
	const trimmed = sessionId.trim();
	if (!trimmed) return true;
	return /^ephemeral_/i.test(trimmed) || trimmed.includes(":side:");
}

/**
 * Lightweight zero-dependency synchronous lockfile helper for multi-process
 * read-merge-write persistence (`sessions.json`, `router-state.json`).
 * Always unlinks the lockfile in `finally` when acquired and never hangs
 * indefinitely (falls through best-effort after ~250ms).
 */
export function withSyncFileLock<T>(lockPath: string, fn: () => T): T {
	let acquired = false;
	const deadline = Date.now() + LOCK_WAIT_MS;

	while (!acquired) {
		try {
			const fd = fs.openSync(lockPath, "wx", 0o600);
			try {
				fs.writeSync(fd, `${process.pid}\n`);
			} finally {
				fs.closeSync(fd);
			}
			acquired = true;
			break;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "EEXIST") {
				break;
			}
			try {
				const st = fs.statSync(lockPath);
				if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
					fs.unlinkSync(lockPath);
					continue;
				}
			} catch {
				// Lock disappeared concurrently; retry immediately.
				continue;
			}
			if (Date.now() >= deadline) {
				break;
			}
			try {
				Atomics.wait(LOCK_SLEEP_BUF, 0, 0, 10);
			} catch {
				break;
			}
		}
	}

	try {
		return fn();
	} finally {
		if (acquired) {
			try {
				fs.unlinkSync(lockPath);
			} catch {
				// Best-effort lock cleanup.
			}
		}
	}
}

const MAX_DELTA_LEDGER_ENTRIES = 512;

function sanitizeDeltaLedger(raw: unknown): DeltaLedgerEntry[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const entries: DeltaLedgerEntry[] = [];
	const start = Math.max(0, raw.length - MAX_DELTA_LEDGER_ENTRIES);
	for (let i = start; i < raw.length; i++) {
		const item = raw[i];
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const rec = item as Record<string, unknown>;
		if (typeof rec.digest !== "string" || rec.digest.length === 0 || rec.digest.length > 64) {
			continue;
		}
		const entry: DeltaLedgerEntry = { digest: rec.digest };
		if (typeof rec.toolCallId === "string" && rec.toolCallId.length > 0 && rec.toolCallId.length <= 256) {
			entry.toolCallId = rec.toolCallId;
		}
		entries.push(entry);
	}
	return entries.length > 0 ? entries : undefined;
}

function cloneDeltaLedger(entries: readonly DeltaLedgerEntry[] | undefined): DeltaLedgerEntry[] | undefined {
	if (!entries || entries.length === 0) return undefined;
	return entries.slice(-MAX_DELTA_LEDGER_ENTRIES).map(entry =>
		entry.toolCallId !== undefined ? { digest: entry.digest, toolCallId: entry.toolCallId } : { digest: entry.digest },
	);
}

function sanitizeRecord(raw: unknown): SessionBindingRecord | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	if (
		typeof rec.ompSessionId !== "string" ||
		!rec.ompSessionId ||
		typeof rec.agyConversationId !== "string" ||
		!rec.agyConversationId ||
		typeof rec.profileId !== "string" ||
		!rec.profileId ||
		typeof rec.profileHash !== "string" ||
		!rec.profileHash ||
		typeof rec.cwd !== "string" ||
		typeof rec.modelId !== "string" ||
		typeof rec.modelSlug !== "string" ||
		typeof rec.updatedAtMs !== "number" ||
		!Number.isFinite(rec.updatedAtMs)
	) {
		return undefined;
	}

	const clean: SessionBindingRecord = {
		ompSessionId: rec.ompSessionId,
		agyConversationId: rec.agyConversationId,
		profileId: rec.profileId,
		profileHash: rec.profileHash,
		cwd: rec.cwd,
		modelId: rec.modelId,
		modelSlug: rec.modelSlug,
		updatedAtMs: rec.updatedAtMs,
	};

	if (typeof rec.effort === "string" && VALID_EFFORTS.has(rec.effort)) {
		clean.effort = rec.effort as Effort;
	}
	if (typeof rec.mode === "string" && VALID_MODES.has(rec.mode)) {
		clean.mode = rec.mode as AgySessionMode;
	}
	if (typeof rec.lastSyncedTurnHash === "string" && rec.lastSyncedTurnHash) {
		clean.lastSyncedTurnHash = rec.lastSyncedTurnHash;
	}
	const sanitizedLedger = sanitizeDeltaLedger(rec.lastSyncedDeltaLedger);
	if (sanitizedLedger) {
		clean.lastSyncedDeltaLedger = sanitizedLedger;
	}
	if (typeof rec.lastCompactionHash === "string" && rec.lastCompactionHash) {
		clean.lastCompactionHash = rec.lastCompactionHash;
	}

	return clean;
}

function cloneRecord(record: SessionBindingRecord): SessionBindingRecord {
	const copy: SessionBindingRecord = {
		ompSessionId: record.ompSessionId,
		agyConversationId: record.agyConversationId,
		profileId: record.profileId,
		profileHash: record.profileHash,
		cwd: record.cwd,
		modelId: record.modelId,
		modelSlug: record.modelSlug,
		updatedAtMs: record.updatedAtMs,
	};
	if (record.effort !== undefined) copy.effort = record.effort;
	if (record.mode !== undefined) copy.mode = record.mode;
	if (record.lastSyncedTurnHash !== undefined) copy.lastSyncedTurnHash = record.lastSyncedTurnHash;
	const clonedLedger = cloneDeltaLedger(record.lastSyncedDeltaLedger);
	if (clonedLedger) copy.lastSyncedDeltaLedger = clonedLedger;
	if (record.lastCompactionHash !== undefined) copy.lastCompactionHash = record.lastCompactionHash;
	return copy;
}

export class SessionStore {
	readonly #rootDir: string;
	readonly #filePath: string;
	readonly #clock: Clock;
	readonly #logger: BridgeLogger | undefined;
	readonly #maxEntries: number;
	readonly #maxAgeMs: number;
	readonly #records = new Map<string, SessionBindingRecord>();
	readonly #deleted = new Map<string, number>();
	#lastDiskSig: string | undefined;

	constructor(options: SessionStoreOptions) {
		this.#rootDir = path.resolve(options.rootDir);
		this.#filePath = path.join(this.#rootDir, options.fileName ?? "sessions.json");
		this.#clock = options.clock ?? DEFAULT_CLOCK;
		this.#logger = options.logger;
		this.#maxEntries =
			typeof options.maxEntries === "number" && Number.isFinite(options.maxEntries) && options.maxEntries > 0
				? Math.trunc(options.maxEntries)
				: DEFAULT_MAX_ENTRIES;
		this.#maxAgeMs =
			typeof options.maxAgeMs === "number" && Number.isFinite(options.maxAgeMs) && options.maxAgeMs >= 0
				? options.maxAgeMs
				: DEFAULT_MAX_AGE_MS;
		this.reloadSync();
	}

	get filePath(): string {
		return this.#filePath;
	}

	get size(): number {
		return this.#records.size;
	}

	get(ompSessionId: string): SessionBindingRecord | undefined {
		this.#mergeDiskChangesIfModified();
		const record = this.#records.get(ompSessionId);
		return record ? cloneRecord(record) : undefined;
	}

	set(record: SessionBindingRecord): void {
		const sanitized = sanitizeRecord({
			...record,
			updatedAtMs: Number.isFinite(record.updatedAtMs) ? record.updatedAtMs : this.#clock.now(),
		});
		if (!sanitized) {
			throw new Error("Invalid SessionBindingRecord: missing required session binding fields.");
		}
		this.#deleted.delete(sanitized.ompSessionId);
		this.#records.set(sanitized.ompSessionId, sanitized);
	}

	delete(ompSessionId: string): boolean {
		const existed = this.#records.delete(ompSessionId);
		if (existed) {
			this.#deleted.set(ompSessionId, this.#clock.now());
		}
		return existed;
	}

	list(): SessionBindingRecord[] {
		this.#mergeDiskChangesIfModified();
		const all: SessionBindingRecord[] = [];
		for (const record of this.#records.values()) {
			all.push(cloneRecord(record));
		}
		all.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
		return all;
	}

	pruneOlderThan(maxAgeMs: number): number {
		const now = this.#clock.now();
		const cutoff = now - Math.max(0, maxAgeMs);
		let removed = 0;
		for (const [id, record] of this.#records.entries()) {
			if (record.updatedAtMs < cutoff) {
				this.#records.delete(id);
				this.#deleted.set(id, now);
				removed++;
			}
		}
		return removed;
	}

	reloadSync(): void {
		this.#records.clear();
		this.#deleted.clear();
		const { records, sig } = this.#readDiskRecordsSync();
		this.#lastDiskSig = sig;
		for (const [id, record] of records.entries()) {
			this.#records.set(id, record);
		}
	}

	flushSync(): void {
		fs.mkdirSync(this.#rootDir, { recursive: true, mode: 0o700 });
		try {
			fs.chmodSync(this.#rootDir, 0o700);
		} catch {
			// Best effort on filesystems without POSIX mode bits.
		}

		const lockPath = `${this.#filePath}.lock`;
		withSyncFileLock(lockPath, () => {
			// Read-merge-write so concurrent OMP processes never clobber each other's session bindings.
			const { records: diskRecords } = this.#readDiskRecordsSync();
			const merged = new Map<string, SessionBindingRecord>();

			for (const [id, diskRec] of diskRecords.entries()) {
				if (isTransientSessionId(id)) {
					continue;
				}
				const deletedAt = this.#deleted.get(id);
				if (deletedAt !== undefined && diskRec.updatedAtMs <= deletedAt) {
					continue;
				}
				merged.set(id, diskRec);
			}

			for (const [id, localRec] of this.#records.entries()) {
				if (isTransientSessionId(id)) {
					continue;
				}
				const existing = merged.get(id);
				if (!existing || localRec.updatedAtMs >= existing.updatedAtMs) {
					merged.set(id, cloneRecord(localRec));
				}
			}

			// Bounded automatic retention (age + entry cap, keeping newest bindings).
			if (this.#maxAgeMs > 0) {
				const cutoff = this.#clock.now() - this.#maxAgeMs;
				if (cutoff > 0) {
					for (const [id, rec] of merged.entries()) {
						if (rec.updatedAtMs < cutoff) {
							merged.delete(id);
						}
					}
				}
			}

			if (merged.size > this.#maxEntries) {
				const sorted = Array.from(merged.values()).sort((a, b) => b.updatedAtMs - a.updatedAtMs);
				merged.clear();
				for (const rec of sorted.slice(0, this.#maxEntries)) {
					merged.set(rec.ompSessionId, rec);
				}
			}

			const sessions: Record<string, SessionBindingRecord> = {};
			for (const [id, record] of merged.entries()) {
				sessions[id] = cloneRecord(record);
			}

			const payload: PersistedSessionFile = {
				version: 1,
				sessions,
			};
			const serialized = `${JSON.stringify(payload, null, 2)}\n`;

			const nonce = crypto.randomBytes(6).toString("hex");
			const tmpPath = `${this.#filePath}.${process.pid}.${nonce}.tmp`;
			try {
				fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
				try {
					fs.chmodSync(tmpPath, 0o600);
				} catch {
					// Best effort on filesystems without POSIX mode bits.
				}
				fs.renameSync(tmpPath, this.#filePath);
			} catch (err) {
				try {
					if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
				} catch {
					// Ignore temp cleanup failure.
				}
				throw err;
			}

			this.#records.clear();
			for (const [id, rec] of merged.entries()) {
				this.#records.set(id, rec);
			}
			this.#deleted.clear();
			this.#lastDiskSig = this.#statDiskSig();
		});
	}

	#statDiskSig(): string | undefined {
		try {
			const st = fs.statSync(this.#filePath);
			return `${st.ino}:${st.mtimeMs}:${st.size}`;
		} catch {
			return undefined;
		}
	}

	#mergeDiskChangesIfModified(): void {
		const sig = this.#statDiskSig();
		if (!sig || sig === this.#lastDiskSig) return;
		const { records } = this.#readDiskRecordsSync();
		this.#lastDiskSig = sig;
		for (const [id, diskRec] of records.entries()) {
			const deletedAt = this.#deleted.get(id);
			if (deletedAt !== undefined && diskRec.updatedAtMs <= deletedAt) {
				continue;
			}
			const existing = this.#records.get(id);
			if (!existing || diskRec.updatedAtMs > existing.updatedAtMs) {
				this.#records.set(id, diskRec);
			}
		}
	}

	#readDiskRecordsSync(): { records: Map<string, SessionBindingRecord>; sig: string | undefined } {
		const records = new Map<string, SessionBindingRecord>();
		const sig = this.#statDiskSig();
		if (!sig) return { records, sig: undefined };

		try {
			const rawText = fs.readFileSync(this.#filePath, "utf8");
			const parsed = JSON.parse(rawText) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { records, sig };

			const obj = parsed as Record<string, unknown>;
			const sessionsObj = obj.sessions;
			if (!sessionsObj || typeof sessionsObj !== "object" || Array.isArray(sessionsObj)) return { records, sig };

			for (const value of Object.values(sessionsObj as Record<string, unknown>)) {
				const sanitized = sanitizeRecord(value);
				if (sanitized) {
					records.set(sanitized.ompSessionId, sanitized);
				}
			}
		} catch (err) {
			this.#logger?.warn("Failed to load session bindings store; starting clean.", {
				filePath: this.#filePath,
				error: err instanceof Error ? err.message : String(err),
			});
		}

		return { records, sig };
	}
}
