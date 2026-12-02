import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AcpHostPool } from "../src/core/acp-host-pool.ts";
import { ProcessRegistry } from "../src/core/process-cleanup.ts";
import type { AccountProfile, AcpSessionUpdate } from "../src/core/types.ts";

/**
 * Lightweight real Bun fake-ACP executable script (invoked via `#!/usr/bin/env bun`
 * or `bun <script>`) supporting concurrent sessions, delayed prompts, permission
 * callbacks, authenticate tracking, and config/mode audit logs.
 */
const FAKE_POOL_ACP_SERVER = `#!/usr/bin/env bun
let sessionSeq = 0;
let serverReqSeq = 1;
const authMethodsCalled = [];
const configHistory = new Map();
const pendingServerReqs = new Map();

function getNumericFlag(prefix, fallback) {
	const found = process.argv.find(a => a.startsWith(prefix));
	if (!found) return fallback;
	const parsed = Number(found.slice(prefix.length));
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

const slowInitMs = getNumericFlag("--slow-init-ms=", 25);
const slowCloseMs = getNumericFlag("--slow-close-ms=", 0);

function send(obj) {
	process.stdout.write(JSON.stringify(obj) + "\\n");
}

function sendServerRequest(method, params) {
	const id = "pool-srv-" + (++serverReqSeq);
	const deferred = Promise.withResolvers();
	pendingServerReqs.set(id, deferred);
	send({ jsonrpc: "2.0", id, method, params });
	return deferred.promise;
}

async function handleRequest(msg) {
	const { id, method, params } = msg;

	if (method === "initialize") {
		// Configurable startup delay to exercise concurrent cold-start coalescing and mid-start shutdown.
		if (slowInitMs > 0) {
			await Bun.sleep(slowInitMs);
		}
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: 1,
				agentInfo: { name: "fake-agy-pool", version: "1.5.22-pool" },
				agentCapabilities: {
					argv: process.argv.slice(2),
					pid: process.pid,
					profileMarker: process.env.TEST_PROFILE_MARKER ?? "",
				},
			},
		});
		return;
	}

	if (method === "authenticate") {
		authMethodsCalled.push(params?.methodId ?? "");
		send({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/new") {
		const sessionId = "pool-sess-" + (++sessionSeq);
		configHistory.set(sessionId, []);
		send({
			jsonrpc: "2.0",
			id,
			result: {
				sessionId,
				configOptions: [
					{
						id: "model",
						category: "model",
						currentValue: "gemini-4-neon-high",
						options: [
							{ value: "gemini-4-neon-high" },
							{ value: "gemini-4-neon-xhigh" },
							{ value: "gemini-pro-orchestrator" },
						],
					},
					{
						id: "thought_level",
						category: "thought_level",
						currentValue: "High",
						options: [
							{ value: "Low" },
							{ value: "Medium" },
							{ value: "High" },
							{ value: "Extra" },
						],
					},
				],
				modes: {
					currentModeId: "default",
					availableModes: [
						{ id: "default" },
						{ id: "auto_edit" },
						{ id: "yolo" },
					],
				},
			},
		});
		return;
	}

	if (method === "session/resume" || method === "session/load") {
		const sid = params?.sessionId ?? "resumed-1";
		if (!configHistory.has(sid)) {
			configHistory.set(sid, []);
		}
		if (sid === "non-reasoning-session") {
			send({
				jsonrpc: "2.0",
				id,
				result: {
					configOptions: [
						{
							id: "model",
							category: "model",
							currentValue: "gemini-pro-orchestrator",
							options: [{ value: "gemini-pro-orchestrator" }],
						},
					],
					modes: {
						currentModeId: "default",
						availableModes: [{ id: "default" }, { id: "auto_edit" }],
					},
				},
			});
			return;
		}
		// Claim currentValue already matches to verify applySessionConfig STILL re-applies!
		send({
			jsonrpc: "2.0",
			id,
			result: {
				configOptions: [
					{
						id: "model",
						category: "model",
						currentValue: "gemini-4-neon-high",
						options: [
							{ value: "gemini-4-neon-high" },
							{ value: "gemini-4-neon-xhigh" },
							{ value: "gemini-pro-orchestrator" },
						],
					},
					{
						id: "thought_level",
						category: "thought_level",
						currentValue: "High",
						options: [
							{ value: "Low" },
							{ value: "Medium" },
							{ value: "High" },
							{ value: "Extra" },
						],
					},
				],
				modes: {
					currentModeId: "auto_edit",
					availableModes: [
						{ id: "default" },
						{ id: "auto_edit" },
						{ id: "yolo" },
					],
				},
			},
		});
		return;
	}

	if (method === "session/set_config_option") {
		const sid = params?.sessionId;
		const log = configHistory.get(sid) ?? [];
		log.push({ op: "config", configId: params?.configId, value: params?.value });
		configHistory.set(sid, log);

		// Simulate switching to non-reasoning model dropping thought_level option.
		const nextOptions =
			params?.configId === "model" && params?.value === "gemini-pro-orchestrator"
				? [
						{
							id: "model",
							category: "model",
							currentValue: "gemini-pro-orchestrator",
							options: [{ value: "gemini-pro-orchestrator" }],
						},
					]
				: [
						{
							id: "model",
							category: "model",
							currentValue: params?.configId === "model" ? String(params?.value) : "gemini-4-neon-high",
							options: [
								{ value: "gemini-4-neon-high" },
								{ value: "gemini-4-neon-xhigh" },
								{ value: "gemini-pro-orchestrator" },
							],
						},
						{
							id: "thought_level",
							category: "thought_level",
							currentValue:
								params?.configId === "thought_level" ? String(params?.value) : "High",
							options: [
								{ value: "Low" },
								{ value: "Medium" },
								{ value: "High" },
								{ value: "Extra" },
							],
						},
					];
		send({ jsonrpc: "2.0", id, result: { configOptions: nextOptions } });
		return;
	}

	if (method === "session/set_mode") {
		const sid = params?.sessionId;
		const log = configHistory.get(sid) ?? [];
		log.push({ op: "mode", modeId: params?.modeId });
		configHistory.set(sid, log);
		send({ jsonrpc: "2.0", id, result: {} });
		return;
	}

	if (method === "session/prompt") {
		const sid = params?.sessionId;
		const text = Array.isArray(params?.prompt)
			? params.prompt.map(b => (b?.type === "text" ? b.text : "")).join("")
			: "";

		if (text === "__GET_DIAGNOSTICS__") {
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: {
							type: "text",
							text: JSON.stringify({
								pid: process.pid,
								argv: process.argv.slice(2),
								authMethodsCalled,
								configLog: configHistory.get(sid) ?? [],
							}),
						},
					},
				},
			});
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			return;
		}

		// Concurrent multiplexed turn with interleaved chunks + session-scoped permission.
		if (text.startsWith("__WORK__:")) {
			const tag = text.slice("__WORK__:".length);
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: tag + ":part1;" },
					},
				},
			});
			await Bun.sleep(25);
			const permRes = await sendServerRequest("session/request_permission", {
				sessionId: sid,
				toolCall: { toolCallId: "tc-" + tag, title: "Tool for " + tag },
				options: [
					{ optionId: "allow-" + tag, name: "Allow", kind: "allow_once" },
				],
			});
			await Bun.sleep(15);
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: {
							type: "text",
							text: tag + ":perm=" + (permRes?.outcome?.optionId ?? permRes?.outcome?.outcome ?? "none") + ";",
						},
					},
				},
			});
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			return;
		}

		if (text === "__ELICIT_NO_SESSION__") {
			const elicRes = await sendServerRequest("elicitation/create", {
				message: "Confirm deployment without sessionId",
				mode: "form",
			});
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: JSON.stringify(elicRes) },
					},
				},
			});
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			return;
		}

		if (text.startsWith("__HOLD__:")) {
			const ms = Number(text.slice("__HOLD__:".length)) || 100;
			await Bun.sleep(ms);
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			return;
		}

		send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}

	send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
	buf += chunk;
	let nl = buf.indexOf("\\n");
	while (nl !== -1) {
		const line = buf.slice(0, nl).trim();
		buf = buf.slice(nl + 1);
		if (line) {
			try {
				const msg = JSON.parse(line);
				if (msg.id !== undefined && msg.method === undefined) {
					const deferred = pendingServerReqs.get(String(msg.id));
					if (deferred) {
						pendingServerReqs.delete(String(msg.id));
						deferred.resolve(msg.result);
					}
				} else if (msg.method && msg.id !== undefined) {
					void handleRequest(msg);
				}
			} catch {
				// Ignore malformed input in test harness.
			}
		}
		nl = buf.indexOf("\\n");
	}
});
process.stdin.on("end", () => {
	if (slowCloseMs > 0) {
		setTimeout(() => process.exit(0), slowCloseMs);
		return;
	}
	process.exit(0);
});
`;

let tmpDir = "";
let fakeAgyBinPath = "";

function makeProfile(overrides: Partial<AccountProfile> = {}): AccountProfile {
	return {
		id: "default",
		label: "Default",
		kind: "agy-acp",
		authMethod: "oauth-personal",
		billingClass: "subscription",
		storage: "default",
		priority: 0,
		maxInFlight: 4,
		enabled: true,
		...overrides,
	};
}

beforeAll(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-acp-pool-test-"));
	fakeAgyBinPath = path.join(tmpDir, "fake-agy");
	fs.writeFileSync(fakeAgyBinPath, FAKE_POOL_ACP_SERVER, { encoding: "utf8", mode: 0o755 });
	fs.chmodSync(fakeAgyBinPath, 0o755);
});

afterAll(() => {
	if (tmpDir) {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

describe("AcpHostPool #1884 immunity & process-per-session", () => {
	it("coalesces concurrent cold starts into ONE long-lived process per profileId and isolates distinct profiles", async () => {
		const registry = new ProcessRegistry();
		let spawnCount = 0;

		const pool = new AcpHostPool({
			binaryPath: fakeAgyBinPath,
			processRegistry: registry,
			idleEvictMs: 0,
			buildProfileEnv: profile => {
				spawnCount += 1;
				return {
					args: [],
					env: { ...process.env, TEST_PROFILE_MARKER: profile.id },
				};
			},
		});

		const profileA = makeProfile({ id: "work", maxInFlight: 4 });
		const profileB = makeProfile({ id: "personal", maxInFlight: 4 });

		try {
			// Fire 4 concurrent cold acquires for profileA simultaneously -> must spawn ONLY 1 process!
			const leasesA = await Promise.all([
				pool.acquire({ profile: profileA, cwd: tmpDir, ompSessionId: "omp-1" }),
				pool.acquire({ profile: profileA, cwd: tmpDir, ompSessionId: "omp-2" }),
				pool.acquire({ profile: profileA, cwd: tmpDir, ompSessionId: "omp-3" }),
				pool.acquire({ profile: profileA, cwd: tmpDir, ompSessionId: "omp-4" }),
			]);

			expect(spawnCount).toBe(1);
			const pidsA = new Set(leasesA.map(l => l.client.pid));
			expect(pidsA.size).toBe(1);
			expect(leasesA[0]?.client.initializeResult?.agentCapabilities?.argv).toEqual(["acp"]);

			// Second distinct profile gets its OWN dedicated host process.
			const leaseB = await pool.acquire({ profile: profileB, cwd: tmpDir, ompSessionId: "omp-b1" });
			expect(spawnCount).toBe(2);
			expect(leaseB.client.pid).not.toBe(leasesA[0]?.client.pid);

			const st = pool.stats();
			expect(st.aliveHosts).toBe(2);
			expect(st.activeHosts).toBe(2);
			expect(st.totalInFlight).toBe(5);
			expect(st.totalQueued).toBe(0);

			for (const l of leasesA) l.release();
			leaseB.release();

			expect(pool.stats().totalInFlight).toBe(0);
		} finally {
			await pool.shutdownAll();
			registry.uninstallHostSafeHandlers();
		}
		expect(registry.activeCount).toBe(0);
	});

	it("adds --process-per-session when useHttpMcp or processPerSession is enabled", async () => {
		const registry = new ProcessRegistry();
		const pool = new AcpHostPool({
			binaryPath: fakeAgyBinPath,
			processRegistry: registry,
			idleEvictMs: 0,
			buildProfileEnv: () => ({ args: ["--gemini-dir", tmpDir], env: process.env }),
		});

		const profile = makeProfile({ id: "mcp-prof" });

		try {
			// First acquire without HTTP MCP -> no --process-per-session.
			const lease1 = await pool.acquire({ profile, cwd: tmpDir, useHttpMcp: false });
			const argv1 = lease1.client.initializeResult?.agentCapabilities?.argv as string[];
			expect(argv1).toContain("acp");
			expect(argv1).toContain("--gemini-dir");
			expect(argv1).not.toContain("--process-per-session");
			const pid1 = lease1.client.pid;
			lease1.release();

			// Next acquire (when idle) requests HTTP MCP -> upgrades host with --process-per-session.
			const lease2 = await pool.acquire({ profile, cwd: tmpDir, useHttpMcp: true });
			const argv2 = lease2.client.initializeResult?.agentCapabilities?.argv as string[];
			expect(argv2).toContain("--process-per-session");
			expect(lease2.client.pid).not.toBe(pid1);
			lease2.release();
		} finally {
			await pool.shutdownAll();
			registry.uninstallHostSafeHandlers();
		}
	});
});

describe("AcpHostPool concurrent subagent multiplexing & semaphore", () => {
	it("multiplexes concurrent subagents with strict session-keyed update and permission isolation", async () => {
		const registry = new ProcessRegistry();
		const pool = new AcpHostPool({
			binaryPath: fakeAgyBinPath,
			processPerSession: true,
			processRegistry: registry,
			idleEvictMs: 0,
			buildProfileEnv: () => ({ args: [], env: process.env }),
		});

		const profile = makeProfile({ id: "multi-prof", maxInFlight: 4 });
		const tags = ["main", "sub-alpha", "sub-beta"];

		try {
			const results = await Promise.all(
				tags.map(async tag => {
					const chunks: string[] = [];
					const permTitles: string[] = [];

					const lease = await pool.acquire({
						profile,
						cwd: tmpDir,
						ompSessionId: `omp-${tag}`,
						onSessionUpdate: (update: AcpSessionUpdate) => {
							if (update.kind === "agent_message_chunk") {
								chunks.push(update.text);
							}
						},
						onPermissionRequest: async req => {
							permTitles.push(req.toolCall?.title ?? "");
							const optionId = req.options[0]?.optionId ?? "allow";
							return { outcome: { outcome: "selected", optionId } };
						},
					});

					try {
						const session = await lease.client.sessionNew({ cwd: tmpDir });
						lease.bindSession(session.sessionId);
						const promptRes = await lease.client.sessionPrompt({
							sessionId: session.sessionId,
							prompt: [{ type: "text", text: `__WORK__:${tag}` }],
						});
						expect(promptRes.stopReason).toBe("end_turn");
						return { tag, pid: lease.client.pid, output: chunks.join(""), permTitles };
					} finally {
						lease.release();
					}
				}),
			);

			// All 3 concurrent turns shared the SAME single host PID!
			expect(new Set(results.map(r => r.pid)).size).toBe(1);

			// Zero cross-talk between concurrent sessions!
			for (const r of results) {
				expect(r.output).toBe(`${r.tag}:part1;${r.tag}:perm=allow-${r.tag};`);
				expect(r.permTitles).toEqual([`Tool for ${r.tag}`]);
			}

			expect(pool.stats().profiles[0]?.activeSessions).toBe(0);
		} finally {
			await pool.shutdownAll();
			registry.uninstallHostSafeHandlers();
		}
	});

	it("enforces per-profile maxInFlight semaphore and releases aborted queued waiters immediately", async () => {
		const registry = new ProcessRegistry();
		const pool = new AcpHostPool({
			binaryPath: fakeAgyBinPath,
			processRegistry: registry,
			idleEvictMs: 0,
			buildProfileEnv: () => ({ args: [], env: process.env }),
		});

		const profile = makeProfile({ id: "sem-prof", maxInFlight: 2 });

		try {
			const lease1 = await pool.acquire({ profile, cwd: tmpDir, ompSessionId: "s1" });
			const lease2 = await pool.acquire({ profile, cwd: tmpDir, ompSessionId: "s2" });

			const abortCtrl3 = new AbortController();
			const pending3 = pool.acquire({
				profile,
				cwd: tmpDir,
				ompSessionId: "s3-cancelled",
				signal: abortCtrl3.signal,
			});

			let lease4Acquired = false;
			const pending4 = pool
				.acquire({
					profile,
					cwd: tmpDir,
					ompSessionId: "s4-survivor",
				})
				.then(lease => {
					lease4Acquired = true;
					return lease;
				});

			// Both s3 and s4 are queued behind s1 and s2.
			expect(pool.stats().totalInFlight).toBe(2);
			expect(pool.stats().totalQueued).toBe(2);
			expect(pool.stats().queuedRequests).toBe(2);

			// Aborting s3 must reject immediately and vacate the queue.
			abortCtrl3.abort();
			await expect(pending3).rejects.toMatchObject({ name: "AbortError" });
			expect(pool.stats().totalQueued).toBe(1);
			expect(lease4Acquired).toBe(false);

			// Releasing lease1 admits s4 immediately (never blocked by cancelled s3).
			lease1.release();
			// Calling release() twice must be strictly idempotent!
			lease1.release();

			const lease4 = await pending4;
			expect(lease4Acquired).toBe(true);
			expect(pool.stats().totalInFlight).toBe(2);
			expect(pool.stats().totalQueued).toBe(0);

			lease2.release();
			lease4.release();
			expect(pool.stats().totalInFlight).toBe(0);
		} finally {
			await pool.shutdownAll();
			registry.uninstallHostSafeHandlers();
		}
	});
});

describe("AcpHostPool applySessionConfig, auth & lifecycle", () => {
	it("ALWAYS re-applies model, thought_level (with effort mapping), and mode after session/resume", async () => {
		const registry = new ProcessRegistry();
		const pool = new AcpHostPool({
			binaryPath: fakeAgyBinPath,
			processRegistry: registry,
			idleEvictMs: 0,
			buildProfileEnv: () => ({ args: [], env: process.env }),
		});

		const profile = makeProfile({ id: "cfg-prof" });

		try {
			const diagChunks: string[] = [];
			const lease = await pool.acquire({
				profile,
				cwd: tmpDir,
				onSessionUpdate: u => {
					if (u.kind === "agent_message_chunk") diagChunks.push(u.text);
				},
			});

			try {
				const resumed = await lease.client.sessionResume({
					sessionId: "existing-conv-1",
					cwd: tmpDir,
				});
				lease.bindSession(resumed.sessionId);

				// Even though resumed.configOptions claims currentValue already matches
				// model="gemini-4-neon-high" and mode="auto_edit", applySessionConfig
				// MUST still explicitly re-apply them, and map effort "xhigh" -> "Extra"!
				const applied = await pool.applySessionConfig(lease.client, resumed, {
					model: "gemini-4-neon-high",
					effort: "xhigh",
					mode: "auto_edit",
				});

				expect(applied.modelApplied).toBe("gemini-4-neon-high");
				expect(applied.thoughtLevelApplied).toBe("Extra");
				expect(applied.modeApplied).toBe("auto_edit");

				await lease.client.sessionPrompt({
					sessionId: resumed.sessionId,
					prompt: [{ type: "text", text: "__GET_DIAGNOSTICS__" }],
				});

				const diag = JSON.parse(diagChunks.join("")) as {
					configLog: Array<{ op: string; configId?: string; value?: string; modeId?: string }>;
				};
				expect(diag.configLog).toEqual([
					{ op: "config", configId: "model", value: "gemini-4-neon-high" },
					{ op: "config", configId: "thought_level", value: "Extra" },
					{ op: "mode", modeId: "auto_edit" },
				]);

				// Switching to a non-reasoning model drops thought_level cleanly without error.
				const nonReasoningSession = await lease.client.sessionResume({
					sessionId: "non-reasoning-session",
					cwd: tmpDir,
				});
				const appliedNoThought = await pool.applySessionConfig(lease.client, nonReasoningSession, {
					model: "gemini-pro-orchestrator",
					effort: "high",
					mode: "plan", // Not in availableModes -> gracefully skipped!
				});
				expect(appliedNoThought.modelApplied).toBe("gemini-pro-orchestrator");
				expect(appliedNoThought.thoughtLevelApplied).toBeUndefined();
				expect(appliedNoThought.modeApplied).toBeUndefined();
			} finally {
				lease.release();
			}
		} finally {
			await pool.shutdownAll();
			registry.uninstallHostSafeHandlers();
		}
	});

	it("authenticates gemini-api-key profiles on startup and evicts idle hosts after idleEvictMs", async () => {
		const registry = new ProcessRegistry();
		const pool = new AcpHostPool({
			binaryPath: fakeAgyBinPath,
			processRegistry: registry,
			idleEvictMs: 80,
			buildProfileEnv: () => ({ args: [], env: process.env }),
		});

		const apiKeyProfile = makeProfile({
			id: "api-overflow",
			kind: "gemini-api-key",
			authMethod: "gemini-api-key",
			billingClass: "metered",
		});

		try {
			const chunks: string[] = [];
			const lease = await pool.acquire({
				profile: apiKeyProfile,
				cwd: tmpDir,
				onSessionUpdate: u => {
					if (u.kind === "agent_message_chunk") chunks.push(u.text);
				},
			});

			const session = await lease.client.sessionNew({ cwd: tmpDir });
			lease.bindSession(session.sessionId);
			await lease.client.sessionPrompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "__GET_DIAGNOSTICS__" }],
			});

			const diag = JSON.parse(chunks.join("")) as { authMethodsCalled: string[] };
			expect(diag.authMethodsCalled).toEqual(["gemini-api-key"]);

			lease.release();
			expect(pool.stats().aliveHosts).toBe(1);

			// Wait for idle eviction timer (80ms) + graceful EOF exit.
			await Bun.sleep(220);
			expect(pool.stats().aliveHosts).toBe(0);
		} finally {
			await pool.shutdownAll();
			registry.uninstallHostSafeHandlers();
		}
		expect(registry.activeCount).toBe(0);
	});

	it("evictProfile closes a live or mid-start host cleanly without touching sibling profiles", async () => {
		const registry = new ProcessRegistry();
		const pool = new AcpHostPool({
			binaryPath: fakeAgyBinPath,
			processRegistry: registry,
			idleEvictMs: 0,
			buildProfileEnv: profile => ({
				args: profile.id === "slow-start" ? ["--slow-init-ms=400"] : [],
				env: process.env,
			}),
		});

		const work = makeProfile({ id: "work" });
		const personal = makeProfile({ id: "personal" });
		const slow = makeProfile({ id: "slow-start" });

		try {
			const leaseWork = await pool.acquire({ profile: work, cwd: tmpDir });
			const leasePersonal = await pool.acquire({ profile: personal, cwd: tmpDir });
			leaseWork.release();
			leasePersonal.release();

			expect(pool.stats().aliveHosts).toBe(2);
			expect(registry.activeCount).toBe(2);

			// Evict only "work" -> "personal" remains alive and untouched.
			await pool.evictProfile("work", 1_000);
			expect(pool.stats().totalHosts).toBe(1);
			expect(pool.stats().aliveHosts).toBe(1);
			expect(pool.stats().profiles[0]?.profileId).toBe("personal");
			expect(registry.activeCount).toBe(1);

			// Idempotent on nonexistent profile.
			await pool.evictProfile("nonexistent-profile");

			// Evict a profile mid-start -> rejects in-flight acquire and leaves zero orphans!
			const midStartAcquire = pool.acquire({ profile: slow, cwd: tmpDir });
			await Bun.sleep(40);
			await pool.evictProfile("slow-start", 1_000);
			await expect(midStartAcquire).rejects.toThrow();
			expect(pool.stats().totalHosts).toBe(1);
			expect(registry.activeCount).toBe(1);
		} finally {
			await pool.shutdownAll();
			registry.uninstallHostSafeHandlers();
		}
		expect(registry.activeCount).toBe(0);
	});

	it("serializes #1884 upgrade close+spawn atomically inside entry.starting under concurrent acquires", async () => {
		const registry = new ProcessRegistry();
		let spawnCount = 0;

		const pool = new AcpHostPool({
			binaryPath: fakeAgyBinPath,
			processRegistry: registry,
			idleEvictMs: 0,
			buildProfileEnv: () => {
				spawnCount += 1;
				return {
					args: ["--slow-close-ms=120", "--slow-init-ms=40"],
					env: process.env,
				};
			},
		});

		const profile = makeProfile({ id: "upgrade-race", maxInFlight: 4 });

		try {
			// Initial host without --process-per-session.
			const lease0 = await pool.acquire({ profile, cwd: tmpDir, useHttpMcp: false });
			const oldPid = lease0.client.pid;
			expect(spawnCount).toBe(1);
			lease0.release();

			// Trigger upgrade (previous.close takes ~120ms) and fire concurrent acquires while closing!
			const p1 = pool.acquire({ profile, cwd: tmpDir, useHttpMcp: true });
			await Bun.sleep(20);
			const p2 = pool.acquire({ profile, cwd: tmpDir, useHttpMcp: true });
			const p3 = pool.acquire({ profile, cwd: tmpDir, useHttpMcp: false });

			const [l1, l2, l3] = await Promise.all([p1, p2, p3]);

			// Strictly ONE replacement process spawned (2 total = initial + upgraded), NEVER 3!
			expect(spawnCount).toBe(2);
			expect(l1.client.pid).not.toBe(oldPid);
			expect(l2.client.pid).toBe(l1.client.pid);
			expect(l3.client.pid).toBe(l1.client.pid);
			expect(l1.client.initializeResult?.agentCapabilities?.argv).toContain("--process-per-session");
			expect(registry.activeCount).toBe(1);

			l1.release();
			l2.release();
			l3.release();
		} finally {
			await pool.shutdownAll();
			registry.uninstallHostSafeHandlers();
		}
		expect(registry.activeCount).toBe(0);
	});

	it("shutdownAll closes mid-start spawning clients immediately so zero orphan processes escape", async () => {
		const registry = new ProcessRegistry();
		const pool = new AcpHostPool({
			binaryPath: fakeAgyBinPath,
			processRegistry: registry,
			idleEvictMs: 0,
			buildProfileEnv: () => ({
				args: ["--slow-init-ms=450"],
				env: process.env,
			}),
		});

		const profile = makeProfile({ id: "mid-start-shutdown" });

		try {
			const pendingAcquire = pool.acquire({ profile, cwd: tmpDir });
			// Allow subprocess to spawn and enter initialize wait.
			await Bun.sleep(40);
			expect(registry.activeCount).toBe(1);

			await pool.shutdownAll();
			await expect(pendingAcquire).rejects.toThrow();

			expect(pool.stats().totalHosts).toBe(0);
			expect(pool.stats().aliveHosts).toBe(0);
			expect(registry.activeCount).toBe(0);

			// Ensure nothing re-registers or escapes after original init window elapses.
			await Bun.sleep(500);
			expect(pool.stats().totalHosts).toBe(0);
			expect(registry.activeCount).toBe(0);
		} finally {
			await pool.shutdownAll();
			registry.uninstallHostSafeHandlers();
		}
	});

	it("routes elicitation/create without sessionId to sole active session and stays fail-closed when 0 or >1 sessions exist", async () => {
		const registry = new ProcessRegistry();
		const pool = new AcpHostPool({
			binaryPath: fakeAgyBinPath,
			processPerSession: true,
			processRegistry: registry,
			idleEvictMs: 0,
			buildProfileEnv: () => ({ args: [], env: process.env }),
		});

		const profile = makeProfile({ id: "elicit-prof", maxInFlight: 4 });

		try {
			// Case 1: Sole active session -> routed to its onElicitationRequest handler!
			const soleChunks: string[] = [];
			let soleElicitCalls = 0;
			const soleLease = await pool.acquire({
				profile,
				cwd: tmpDir,
				onSessionUpdate: u => {
					if (u.kind === "agent_message_chunk") soleChunks.push(u.text);
				},
				onElicitationRequest: async () => {
					soleElicitCalls += 1;
					return { action: "accept", content: { target: "sole-session" } };
				},
			});
			try {
				const sess = await soleLease.client.sessionNew({ cwd: tmpDir });
				soleLease.bindSession(sess.sessionId);
				await soleLease.client.sessionPrompt({
					sessionId: sess.sessionId,
					prompt: [{ type: "text", text: "__ELICIT_NO_SESSION__" }],
				});
				expect(soleElicitCalls).toBe(1);
				expect(JSON.parse(soleChunks.join(""))).toEqual({
					action: "accept",
					content: { target: "sole-session" },
				});
			} finally {
				soleLease.release();
			}

			// Case 2: Two concurrent active sessions -> fail-closed { action: "decline" }!
			const chunksA: string[] = [];
			let elicitCallsMulti = 0;
			const leaseA = await pool.acquire({
				profile,
				cwd: tmpDir,
				onSessionUpdate: u => {
					if (u.kind === "agent_message_chunk") chunksA.push(u.text);
				},
				onElicitationRequest: async () => {
					elicitCallsMulti += 1;
					return { action: "accept", content: { from: "A" } };
				},
			});
			const leaseB = await pool.acquire({
				profile,
				cwd: tmpDir,
				onElicitationRequest: async () => {
					elicitCallsMulti += 1;
					return { action: "accept", content: { from: "B" } };
				},
			});
			try {
				const sessA = await leaseA.client.sessionNew({ cwd: tmpDir });
				const sessB = await leaseB.client.sessionNew({ cwd: tmpDir });
				leaseA.bindSession(sessA.sessionId);
				leaseB.bindSession(sessB.sessionId);

				await leaseA.client.sessionPrompt({
					sessionId: sessA.sessionId,
					prompt: [{ type: "text", text: "__ELICIT_NO_SESSION__" }],
				});
				expect(elicitCallsMulti).toBe(0);
				expect(JSON.parse(chunksA.join(""))).toEqual({ action: "decline" });
			} finally {
				leaseA.release();
				leaseB.release();
			}

			// Case 3: Zero bound session handlers -> fail-closed { action: "decline" }!
			const leaseZero = await pool.acquire({ profile, cwd: tmpDir });
			try {
				const sessZ = await leaseZero.client.sessionNew({ cwd: tmpDir });
				const zeroUpdates: string[] = [];
				const unsub = leaseZero.client.subscribeSession(sessZ.sessionId, {
					onSessionUpdate: u => {
						if (u.kind === "agent_message_chunk") zeroUpdates.push(u.text);
					},
				});
				try {
					await leaseZero.client.sessionPrompt({
						sessionId: sessZ.sessionId,
						prompt: [{ type: "text", text: "__ELICIT_NO_SESSION__" }],
					});
					expect(JSON.parse(zeroUpdates.join(""))).toEqual({ action: "decline" });
				} finally {
					unsub();
				}
			} finally {
				leaseZero.release();
			}
		} finally {
			await pool.shutdownAll();
			registry.uninstallHostSafeHandlers();
		}
	});
});
