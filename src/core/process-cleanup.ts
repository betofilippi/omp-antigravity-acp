/**
 * Host-aware detached process-group lifecycle and cleanup registry.
 *
 * Ensures spawned `agy acp` subprocess trees (including `--process-per-session`
 * workers) are torn down cleanly on process exit without hijacking the host's
 * SIGINT/SIGTERM handlers when OMP (or another host/extension) already owns them.
 */

type CleanupEvent = NodeJS.Signals | "exit";
type CleanupHandler = () => void;

export interface ProcessRegistryOptions {
	/** Injectable kill syscall wrapper (primarily for deterministic testing). */
	kill?: (pid: number, signal?: NodeJS.Signals | number) => void;
	/** Platform override (defaults to `process.platform`). */
	platform?: NodeJS.Platform;
}

export interface InstallHostSafeHandlersOptions {
	/** Signals guarded when no foreign host listener exists. Default: `["SIGINT", "SIGTERM"]`. */
	signals?: readonly NodeJS.Signals[];
	/** Injectable probe returning true when a foreign host owns `sig`. */
	hasHostListener?: (sig: NodeJS.Signals) => boolean;
	/** Injectable exit hook (defaults to `process.exit`). */
	exit?: (code: number) => void;
}

const GLOBAL_HANDLERS_KEY: unique symbol = Symbol.for("omp-antigravity-acp.process-cleanup.handlers");

function getGlobalHandlerStore(): Map<NodeJS.Signals, Set<CleanupHandler>> {
	const host = globalThis as typeof globalThis & Record<symbol, unknown>;
	const existing = host[GLOBAL_HANDLERS_KEY] as Map<NodeJS.Signals, Set<CleanupHandler>> | undefined;
	if (existing) return existing;
	const created = new Map<NodeJS.Signals, Set<CleanupHandler>>();
	host[GLOBAL_HANDLERS_KEY] = created;
	return created;
}

function trackOwnSignalHandler(sig: NodeJS.Signals, handler: CleanupHandler): void {
	const store = getGlobalHandlerStore();
	let set = store.get(sig);
	if (!set) {
		set = new Set<CleanupHandler>();
		store.set(sig, set);
	}
	set.add(handler);
}

function untrackOwnSignalHandler(sig: NodeJS.Signals, handler: CleanupHandler): void {
	const store = getGlobalHandlerStore();
	const set = store.get(sig);
	if (!set) return;
	set.delete(handler);
	if (set.size === 0) {
		store.delete(sig);
	}
}

/**
 * Returns true when at least one listener OUTSIDE this package's registries
 * is already attached to `sig`.
 */
export function hostOwnsSignal(sig: NodeJS.Signals): boolean {
	const ownCount = getGlobalHandlerStore().get(sig)?.size ?? 0;
	return process.listenerCount(sig) - ownCount > 0;
}

/** Conventional POSIX exit code for a termination signal. */
export function signalExitCode(sig: NodeJS.Signals): number {
	if (sig === "SIGINT") return 130;
	if (sig === "SIGTERM") return 143;
	return 129;
}

function isErrnoCode(err: unknown, code: string): boolean {
	if (!err || typeof err !== "object") return false;
	return (err as { code?: unknown }).code === code;
}

/**
 * Tracks active detached child process groups and terminates them cleanly on
 * explicit shutdown, synchronous process `exit`, or unowned termination signals.
 */
export class ProcessRegistry {
	#entries = new Map<number, number>();
	#installed: Array<[CleanupEvent, CleanupHandler]> = [];
	#kill: (pid: number, signal?: NodeJS.Signals | number) => void;
	#platform: NodeJS.Platform;

	constructor(options: ProcessRegistryOptions = {}) {
		this.#kill = options.kill ?? ((pid, signal) => process.kill(pid, signal));
		this.#platform = options.platform ?? process.platform;
	}

	/** Number of currently tracked live child processes. */
	get activeCount(): number {
		return this.#entries.size;
	}

	/** Register a child process PID and optional PGID (defaults to `pid` for detached groups). */
	register(pid: number, pgid?: number): void {
		if (!Number.isInteger(pid) || pid <= 0) return;
		const effectivePgid = pgid !== undefined && Number.isInteger(pgid) && pgid > 0 ? pgid : pid;
		this.#entries.set(pid, effectivePgid);
	}

	/** Stop tracking a child process after it has exited. */
	unregister(pid: number): void {
		this.#entries.delete(pid);
	}

	/**
	 * Send `signal` to the detached process group (`-pgid`) on POSIX, falling
	 * back to direct PID signaling if the process is not a group leader or on Windows.
	 * Returns true if the signal was delivered, false if the process was already gone.
	 */
	killProcessGroup(pid: number, signal: NodeJS.Signals = "SIGTERM"): boolean {
		if (!Number.isInteger(pid) || pid <= 0) return false;
		const pgid = this.#entries.get(pid) ?? pid;

		if (this.#platform !== "win32") {
			try {
				this.#kill(-pgid, signal);
				if (signal === "SIGKILL") {
					this.#entries.delete(pid);
				}
				return true;
			} catch (err) {
				if (!isErrnoCode(err, "ESRCH") && !isErrnoCode(err, "EPERM")) {
					return false;
				}
				// Fall through to direct PID kill in case process is not a group leader.
			}
		}

		try {
			this.#kill(pid, signal);
			if (signal === "SIGKILL") {
				this.#entries.delete(pid);
			}
			return true;
		} catch (err) {
			if (isErrnoCode(err, "ESRCH")) {
				this.#entries.delete(pid);
			}
			return false;
		}
	}

	/**
	 * Synchronously terminate all tracked process groups (safe inside `process.on("exit")`).
	 */
	killAll(signal: NodeJS.Signals = "SIGKILL"): void {
		const snapshot = [...this.#entries.keys()];
		for (const pid of snapshot) {
			try {
				const delivered = this.killProcessGroup(pid, signal);
				if (signal === "SIGKILL" || !delivered) {
					this.#entries.delete(pid);
				}
			} catch {
				this.#entries.delete(pid);
			}
		}
	}

	/**
	 * Install synchronous `exit` cleanup plus host-safe `SIGINT`/`SIGTERM` hooks.
	 *
	 * - Always registers `process.on("exit")` (non-blocking, does not conflict with host).
	 * - Installs signal hooks ONLY when no foreign host listener exists for that signal.
	 * - Re-checks foreign host ownership at signal delivery time so a host listener
	 *   registered later is never preempted by `process.exit()`.
	 * - Calling again replaces this registry's previous handlers cleanly (idempotent).
	 */
	installHostSafeHandlers(options: InstallHostSafeHandlersOptions = {}): void {
		// Remove this registry's own prior listeners first so re-installation
		// never confuses stale self-owned listeners for foreign host listeners.
		this.uninstallHostSafeHandlers();

		const hasHost = options.hasHostListener ?? hostOwnsSignal;
		const exitFn = options.exit ?? ((code: number) => process.exit(code));
		const signals = options.signals ?? (["SIGINT", "SIGTERM"] as const);

		const onExit: CleanupHandler = () => {
			this.killAll("SIGKILL");
		};
		process.on("exit", onExit);
		this.#installed.push(["exit", onExit]);

		for (const sig of signals) {
			if (hasHost(sig)) continue;
			const onSignal: CleanupHandler = () => {
				this.killAll("SIGKILL");
				// Re-check ownership at delivery time: if the host attached a handler
				// after our registration, let the host own termination.
				if (hasHost(sig)) return;
				exitFn(signalExitCode(sig));
			};
			trackOwnSignalHandler(sig, onSignal);
			process.on(sig, onSignal);
			this.#installed.push([sig, onSignal]);
		}
	}

	/** Remove all process listeners installed by this registry instance. */
	uninstallHostSafeHandlers(): void {
		for (const [event, handler] of this.#installed) {
			process.off(event, handler);
			if (event !== "exit") {
				untrackOwnSignalHandler(event, handler);
			}
		}
		this.#installed = [];
	}
}

/** Shared default process registry for spawned `agy acp` hosts. */
export const defaultProcessRegistry = new ProcessRegistry();
