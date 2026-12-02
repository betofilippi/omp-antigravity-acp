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
	Effort,
	SessionBindingRecord,
} from "./types.ts";

export interface SessionStoreOptions {
	rootDir: string;
	fileName?: string;
	clock?: Clock;
	logger?: BridgeLogger;
}

interface PersistedSessionFile {
	version: 1;
	sessions: Record<string, SessionBindingRecord>;
}

const VALID_EFFORTS = new Set<string>(["minimal", "low", "medium", "high", "xhigh", "max"]);
const VALID_MODES = new Set<string>(["default", "auto_edit", "yolo", "plan"]);
const DEFAULT_CLOCK: Clock = { now: () => Date.now() };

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
	if (record.lastCompactionHash !== undefined) copy.lastCompactionHash = record.lastCompactionHash;
	return copy;
}

export class SessionStore {
	readonly #rootDir: string;
	readonly #filePath: string;
	readonly #clock: Clock;
	readonly #logger: BridgeLogger | undefined;
	readonly #records = new Map<string, SessionBindingRecord>();

	constructor(options: SessionStoreOptions) {
		this.#rootDir = path.resolve(options.rootDir);
		this.#filePath = path.join(this.#rootDir, options.fileName ?? "sessions.json");
		this.#clock = options.clock ?? DEFAULT_CLOCK;
		this.#logger = options.logger;
		this.reloadSync();
	}

	get filePath(): string {
		return this.#filePath;
	}

	get size(): number {
		return this.#records.size;
	}

	get(ompSessionId: string): SessionBindingRecord | undefined {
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
		this.#records.set(sanitized.ompSessionId, sanitized);
	}

	delete(ompSessionId: string): boolean {
		return this.#records.delete(ompSessionId);
	}

	list(): SessionBindingRecord[] {
		const all: SessionBindingRecord[] = [];
		for (const record of this.#records.values()) {
			all.push(cloneRecord(record));
		}
		all.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
		return all;
	}

	pruneOlderThan(maxAgeMs: number): number {
		const cutoff = this.#clock.now() - Math.max(0, maxAgeMs);
		let removed = 0;
		for (const [id, record] of this.#records.entries()) {
			if (record.updatedAtMs < cutoff) {
				this.#records.delete(id);
				removed++;
			}
		}
		return removed;
	}

	reloadSync(): void {
		this.#records.clear();
		if (!fs.existsSync(this.#filePath)) return;

		try {
			const rawText = fs.readFileSync(this.#filePath, "utf8");
			const parsed = JSON.parse(rawText) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;

			const obj = parsed as Record<string, unknown>;
			const sessionsObj = obj.sessions;
			if (!sessionsObj || typeof sessionsObj !== "object" || Array.isArray(sessionsObj)) return;

			for (const value of Object.values(sessionsObj as Record<string, unknown>)) {
				const sanitized = sanitizeRecord(value);
				if (sanitized) {
					this.#records.set(sanitized.ompSessionId, sanitized);
				}
			}
		} catch (err) {
			this.#logger?.warn("Failed to load session bindings store; starting clean.", {
				filePath: this.#filePath,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	flushSync(): void {
		fs.mkdirSync(this.#rootDir, { recursive: true, mode: 0o700 });
		try {
			fs.chmodSync(this.#rootDir, 0o700);
		} catch {
			// Best effort on filesystems without POSIX mode bits.
		}

		const sessions: Record<string, SessionBindingRecord> = {};
		for (const [id, record] of this.#records.entries()) {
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
	}
}
