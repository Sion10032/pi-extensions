/**
 * Supervises the processes this extension starts: it spawns one detached
 * shell per command, keeps the child's output in a log sink, records the
 * process in memory and on disk, and tracks how it ended.
 *
 * Everything the outside world depends on is injectable (`spawn`, `now`,
 * `shell`, `env`), so tests drive fake children instead of real shells. The
 * spawn contract is deliberately narrow: the manager hands the whole command
 * to `shell -c` verbatim and never tries to parse it.
 *
 * A start waits for the process to signal readiness: an output marker if the
 * caller named one, else the scanner reporting listener ports for its
 * `PI_PROC_ID`. That wait spends the caller's timeout, capped by the readiness
 * timeout, and an aborted start is rolled back before it rejects.
 *
 * Recovery adopts the processes whose metadata files survived a pi restart:
 * they are not this manager's children, so no handlers are attached and their
 * metadata is never rewritten. A later scan drops an adopted process once its
 * pid is gone, and quitting stops everything the manager still runs.
 *
 * This file ships the spawn/list/get/output core plus readiness, stop,
 * restart, clearing finished processes, recovery, the process-count limit and
 * the non-killing `close` a session switch uses.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import type { Listener, ManagedProc, ProcStatus } from "../types.ts";
import { createLogSink, type LogSink } from "./log-file.ts";
import { metaPath, readMeta, writeMeta, type ProcMeta } from "./meta.ts";

/** One output chunk handler, as the child's streams deliver it. */
type DataHandler = (chunk: Buffer) => void;

/** One exit handler, as `child_process` delivers it. */
type ExitHandler = (code: number | null, signal: NodeJS.Signals | null) => void;

/** The child a `SpawnLike` returns: only the parts the manager uses. */
export type SpawnedChild = {
	pid?: number;
	stdout?: { on(event: "data", cb: DataHandler): void };
	stderr?: { on(event: "data", cb: DataHandler): void };
	on(event: "exit", cb: ExitHandler): void;
	on(event: "error", cb: (err: Error) => void): void;
};

/** `child_process.spawn`, narrowed to the one call shape the manager makes. */
export type SpawnLike = (
	file: string,
	args: string[],
	opts: {
		cwd: string;
		env: NodeJS.ProcessEnv;
		detached: boolean;
		stdio: ["ignore", "pipe", "pipe"];
	},
) => SpawnedChild;

export type ManagerDeps = {
	sessionId: string;
	logDir: string;
	maxProcesses: number;
	shell?: string;
	env?: NodeJS.ProcessEnv;
	spawn?: SpawnLike;
	now?: () => number;
	/** Delivers one signal; defaults to `process.kill`. */
	kill?: (pid: number, signal: NodeJS.Signals) => void;
	/** Waits `ms`, the unit the stop and readiness loops poll in; defaults to `setTimeout`. */
	sleep?: (ms: number) => Promise<void>;
	/**
	 * The listening ports of a process, by its `PI_PROC_ID`, or `undefined`
	 * while it listens on none. Without it only `waitForOutput` can make a
	 * start ready, and a start with neither source is `unknown` at once, since
	 * no poll could ever change that verdict.
	 */
	scanProcId?: (procId: string) => Promise<{ ports: number[] } | undefined>;
	/** How often the readiness loop polls, in ms; defaults to 250. */
	pollIntervalMs?: number;
	/**
	 * The longest a start waits for readiness, in ms; defaults to 10000. It
	 * caps, and never extends, the caller's `timeoutSeconds`.
	 */
	readinessTimeoutMs?: number;
	/**
	 * Whether a pid still exists; defaults to `process.kill(pid, 0)`, where a
	 * permission error still proves the process is there.
	 */
	isPidAlive?: (pid: number) => boolean;
};

export type StartOptions = {
	name: string;
	command: string;
	cwd: string;
	timeoutSeconds?: number;
	waitForOutput?: string;
	signal?: AbortSignal;
};

/** What `start` returns: the process and the output it produced so far. */
export type StartResult = { proc: ManagedProc; output: string };

/** The lines `start` returns without being asked. */
const START_TAIL_LINES = 20;
/** What `output` may be asked for, in lines. */
const MIN_OUTPUT_LINES = 1;
const MAX_OUTPUT_LINES = 500;
/** How long a stopped process gets to honour SIGTERM before SIGKILL, in ms. */
const STOP_GRACE_MS = 5000;
/** How long a stopped process gets to honour SIGKILL, in ms. */
const STOP_KILL_MS = 1000;
/** How often stop re-checks for the exit event while it waits, in ms. */
const STOP_POLL_MS = 100;
/** How much output the readiness wait looks through for `waitForOutput`. */
const READY_TAIL_LINES = 200;
/** How often the readiness loop polls unless the deps say otherwise, in ms. */
const DEFAULT_POLL_MS = 250;
/** How long a start waits for readiness when the deps do not say, in ms. */
const DEFAULT_READINESS_TIMEOUT_MS = 10_000;
/** `timeoutSeconds` a start waits by default, in seconds. */
const DEFAULT_START_TIMEOUT_S = 10;
/** The longest `timeoutSeconds` a start honours, in seconds. */
const MAX_START_TIMEOUT_S = 120;
/** The only ids a metadata file can be adopted under. */
const PROC_ID_PATTERN = /^proc_\d+$/;

/**
 * The readiness wait was aborted by the caller's signal. `start` rolls the
 * process back and rejects with this error; its message is the tool-visible
 * reason the start produced no process.
 */
class StartAborted extends Error {
	constructor() {
		super("proc start aborted");
		this.name = "AbortError";
	}
}

/** One supervised process: its public record, its log, and its child. */
type Entry = {
	proc: ManagedProc;
	sink: LogSink;
};

/** `lines` forced into `1..500`, so a caller cannot ask for unbounded output. */
function clampLines(lines: number): number {
	return Math.min(MAX_OUTPUT_LINES, Math.max(MIN_OUTPUT_LINES, Math.trunc(lines)));
}

/** Wait `ms` before resolving, the default unit of the stop loop. */
function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
/** Whether a `kill` failure means the target no longer exists. */
function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
}

/**
 * Whether `pid` still exists. Signal 0 delivers nothing and only checks for
 * the process; `EPERM` means it exists but belongs to someone else, which is
 * still alive, while any other failure counts as gone.
 */
function defaultIsPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
	}
}

/** Delete `path`, ignoring a file that is already gone or cannot be deleted. */
function removeFile(path: string): void {
	try {
		unlinkSync(path);
	} catch {
		// Best effort: a file the cleanup cannot remove is not worth failing a
		// tool call over, and a missing one is already the desired state.
	}
}

/** The record persisted for `proc`; exactly the fields Task 9 defines. */
function toMeta(proc: ManagedProc): ProcMeta {
	return {
		id: proc.id,
		name: proc.name,
		command: proc.command,
		cwd: proc.cwd,
		pid: proc.pid,
		pgid: proc.pgid,
		startedAt: proc.startedAt,
		logPath: proc.logPath,
	};
}

export class ProcessManager {
	private readonly deps: ManagerDeps;
	/** Entries in spawn order, which is the order `list` reports. */
	private readonly entries = new Map<string, Entry>();
	/** The number in the last id handed out. */
	private lastId = 0;
	/** Set by `close`: nothing may be started through a closed manager. */
	private closed = false;

	constructor(deps: ManagerDeps) {
		this.deps = deps;
	}

	/** Processes still considered running, ended ones excluded. */
	get runningCount(): number {
		let count = 0;
		for (const { proc } of this.entries.values()) if (proc.status === "running") count += 1;
		return count;
	}

	/**
	 * Spawn `o.command` in `o.cwd` through the shell and start tracking it.
	 *
	 * The command is passed as one `-c` argument, never split, so quoting
	 * inside it reaches the shell exactly as the caller wrote it. The child
	 * gets `detached`, which makes it the leader of its own process group — the
	 * group `pgid` names and later tasks signal — and both pipes, since its
	 * output is the reason it is supervised at all.
	 *
	 * Readiness is waited for unless `o.timeoutSeconds` is `0`, which starts the
	 * process and returns while it is still `pending`. The caller's timeout is
	 * clamped to `0..120` seconds before it is multiplied, so an oversized value
	 * waits no longer than the maximum instead of overflowing the deadline; the
	 * result is then capped by `readinessTimeoutMs`, and the wait ends `ready` on
	 * an output marker or on scanned listener ports, `unknown` when the process
	 * exits or the deadline passes. `ports` and `urls` are filled from the scan.
	 * An aborted start is killed and forgotten, not returned.
	 *
	 * Only running processes count against `maxProcesses`: a session that has
	 * finished many commands can keep starting new ones until it clears them.
	 */
	async start(o: StartOptions): Promise<StartResult> {
		// A closed manager belongs to a session that is gone: a start through it
		// would spawn a process nobody supervises and nothing can stop.
		if (this.closed) throw new Error("process manager is closed");
		// Detached groups and POSIX signals are the whole supervision model, and
		// neither exists on Windows: refuse before anything is spawned.
		if (process.platform === "win32") throw new Error("pi-processes supports Linux and macOS");
		// The limit is checked before the counter advances or a child exists, so
		// a refused start changes nothing about the manager's state.
		if (this.runningCount >= this.deps.maxProcesses) {
			throw new Error(`too many managed processes (max ${this.deps.maxProcesses})`);
		}

		// Ids are monotonic and never reused while their metadata file exists: a
		// failed adoption can leave `proc_1.json` behind, and a start that took
		// that id would overwrite the survivor's record and log.
		let id: string;
		do {
			this.lastId += 1;
			id = `proc_${this.lastId}`;
		} while (existsSync(metaPath(this.deps.logDir, id)));
		const procId = `${this.deps.sessionId}/${id}`;
		const now = this.deps.now ?? Date.now;
		const spawn = this.deps.spawn ?? (nodeSpawn as unknown as SpawnLike);
		const shell = this.deps.shell ?? process.env.SHELL ?? "/bin/sh";
		const logPath = join(this.deps.logDir, `${id}.log`);
		const sink = createLogSink({ path: logPath });
		// The PI_ identity is written last so an inherited stale value, or one a
		// caller put in `env` by accident, can never override it: the scanner
		// attributes a process to this session by these two variables alone.
		const env: NodeJS.ProcessEnv = {
			...process.env,
			...this.deps.env,
			PI_SESSION_ID: this.deps.sessionId,
			PI_PROC_ID: procId,
		};

		const child = spawn(shell, ["-c", o.command], {
			cwd: o.cwd,
			env,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});

		const pid = child.pid;
		// A spawn that produced no child has nothing to supervise, but it still
		// emits `error` on a later tick. An `'error'` event with no listener is
		// thrown as an uncaught exception, so one is attached before the check
		// below can throw: the failure must stay a rejected promise. The managed
		// path adds its own handler further down.
		child.on("error", () => {});
		if (pid === undefined) throw new Error("failed to spawn process");

		const proc: ManagedProc = {
			id,
			name: o.name,
			command: o.command,
			cwd: o.cwd,
			pid,
			// A detached child is its own group leader, so the two ids agree.
			pgid: pid,
			startedAt: now(),
			status: "running",
			logPath,
			ports: [],
			urls: [],
			readiness: "pending",
		};

		const entry: Entry = { proc, sink };
		this.entries.set(id, entry);
		// The record must exist before anything can adopt the process. If it cannot
		// be written, the start is undone: a detached child with no record is a
		// process nobody can ever find or stop.
		try {
			writeMeta(this.deps.logDir, toMeta(proc));
		} catch (error) {
			this.rollbackStart(proc, sink);
			throw error;
		}

		// A broken log must never take the session down with it: the buffer keeps
		// the output readable even when the file cannot be written.
		const append = (chunk: Buffer): void => {
			try {
				sink.append(chunk);
			} catch {
				// Intentionally ignored; see above.
			}
		};
		child.stdout?.on("data", append);
		child.stderr?.on("data", append);

		const end = (status: ProcStatus, code: number | null, signal: NodeJS.Signals | null): void => {
			// `exit` and `error` can both fire, and either can fire after a stop
			// already ended the process: the first terminal event is the truth.
			// A stop marks the process `killed` before signalling it, so that
			// status survives, while the event still supplies how the child
			// actually died.
			if (proc.endedAt !== undefined) return;
			if (proc.status === "running") proc.status = status;
			proc.exitCode = code ?? undefined;
			proc.signal = signal ?? undefined;
			proc.endedAt = now();
			// Only an entry the manager still tracks is persisted: one that
			// `clearFinished` removed has had its metadata deleted on purpose, and
			// this late event must not resurrect it.
			if (this.entries.get(proc.id) !== entry) return;
			try {
				writeMeta(this.deps.logDir, toMeta(proc));
			} catch {
				// Best effort: a failed metadata write must not throw out of an
				// event handler.
			}
		};

		child.on("exit", (code, signal) => {
			end(code === 0 ? "exited" : "failed", code, signal);
		});
		child.on("error", () => {
			end("failed", null, null);
		});

		// `timeoutSeconds: 0` means "do not wait": the caller wants the child, not
		// a readiness verdict. Every other start waits, clamped to the documented
		// 0..120 second range, and the readiness timeout can only shorten the wait,
		// never extend it past the caller's budget.
		const requested = o.timeoutSeconds ?? DEFAULT_START_TIMEOUT_S;
		const timeoutSeconds = Math.min(MAX_START_TIMEOUT_S, Math.max(0, requested));
		if (timeoutSeconds > 0) {
			const readinessTimeoutMs = this.deps.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
			const deadline = now() + Math.min(timeoutSeconds * 1000, readinessTimeoutMs);
			try {
				await this.waitForReadiness(proc, sink, o, deadline);
			} catch (error) {
				// The caller never receives a handle for an aborted start, so nothing
				// may outlive it: the process is killed and both files are removed
				// before the rejection leaves this method.
				if (error instanceof StartAborted) this.rollbackStart(proc, sink);
				throw error;
			}
		}

		return { proc, output: sink.tail(START_TAIL_LINES) };
	}

	/** Every supervised process, oldest first. */
	list(): ManagedProc[] {
		return [...this.entries.values()].map(({ proc }) => proc);
	}

	/** The process with this id, or the first one with this name. */
	get(idOrName: string): ManagedProc | undefined {
		return this.find(idOrName)?.proc;
	}

	/** The newest `lines` of the process's output, or `undefined` if unknown. */
	output(idOrName: string, lines: number): string | undefined {
		return this.find(idOrName)?.sink.tail(clampLines(lines));
	}

	/**
	 * Stop the process with this id or name, returning its final record.
	 *
	 * An unknown process yields `undefined`, and one that already ended is
	 * returned untouched with no signal sent. Otherwise the entry is marked
	 * `killed` before the first signal, so an exit caused by that signal cannot
	 * relabel it `failed`.
	 *
	 * `force` skips the grace period and sends SIGKILL straight away. The
	 * graceful path sends SIGTERM, waits up to five seconds for the exit event,
	 * then escalates to SIGKILL and waits one more second. The process group is
	 * signalled first — that is what reaches the shell's children — with the
	 * single pid as the fallback when the group is no longer addressable.
	 */
	async stop(idOrName: string, force = false): Promise<ManagedProc | undefined> {
		const entry = this.find(idOrName);
		if (entry === undefined) return undefined;
		const { proc } = entry;
		if (proc.status !== "running") return proc;

		proc.status = "killed";
		try {
			if (!force) {
				if (this.signal(proc, "SIGTERM") === "gone") {
					this.markGone(proc);
					return proc;
				}
				if (await this.waitForExit(proc, STOP_GRACE_MS)) return proc;
			}

			if (this.signal(proc, "SIGKILL") === "gone") this.markGone(proc);
			await this.waitForExit(proc, STOP_KILL_MS);
			return proc;
		} catch (error) {
			// A signal that never reached the process (EPERM, an unsupported
			// signal) must not leave it marked killed: it is still running, and a
			// later stop may still succeed.
			proc.status = "running";
			throw error;
		}
	}

	/**
	 * Stop the process with this id or name, then start a fresh one from its
	 * stored name, command and working directory. The replacement gets the next
	 * `proc_N` id; `restart` accepts no new options. Unknown names yield
	 * `undefined`.
	 */
	async restart(idOrName: string): Promise<StartResult | undefined> {
		const proc = await this.stop(idOrName);
		if (proc === undefined) return undefined;
		return this.start({ name: proc.name, command: proc.command, cwd: proc.cwd });
	}

	/**
	 * Forget every process that is no longer running, closing its sink and
	 * deleting its log and metadata file. Returns how many entries were removed.
	 */
	clearFinished(): number {
		let removed = 0;
		for (const [id, entry] of [...this.entries]) {
			if (entry.proc.status === "running") continue;
			this.entries.delete(id);
			entry.sink.close();
			removeFile(entry.proc.logPath);
			try {
				removeFile(metaPath(this.deps.logDir, id));
			} catch {
				// An id that cannot name a metadata file has none to remove.
			}
			removed += 1;
		}
		return removed;
	}

	/**
	 * Adopt the processes of this session that are still running, from the
	 * listeners a scan found, and return how many were added.
	 *
	 * A listener qualifies only under this session's `procId` — its suffix is
	 * the id the metadata file is named after — and only while its pid and
	 * metadata id agree, the pid is still alive, and the manager does not track
	 * that id already. The `PI_PROC_ID` marker plus a live pid that matches the
	 * record is the whole identity proof: `startedAt` is deliberately not
	 * compared, because the manager stamps it from the wall clock while the
	 * scanner derives it from `/proc` (`btime + ticks/100`, or `ps etime` on
	 * macOS), so the two differ by design and an equality would never hold.
	 *
	 * The adopted record is rebuilt from `pid`-independent metadata with the
	 * ports the listener reports: it is `running` and `ready`, and `recovered`
	 * marks it as not this manager's child. No child handlers exist for it, its
	 * log is reopened for appending, and nothing on disk is rewritten. Calling
	 * `recover` again with the same listeners is a no-op.
	 */
	recover(listeners: Listener[]): number {
		const prefix = `${this.deps.sessionId}/`;
		let added = 0;
		for (const instance of listeners) {
			const procId = instance.procId;
			if (procId === undefined || !procId.startsWith(prefix)) continue;
			const id = procId.slice(prefix.length);
			if (!PROC_ID_PATTERN.test(id) || this.entries.has(id)) continue;

			const meta = readMeta(this.deps.logDir, id);
			if (meta === undefined) continue;
			if (meta.id !== id || meta.pid !== instance.pid) continue;
			if (!this.pidAlive(instance.pid)) continue;

			const proc: ManagedProc = {
				id,
				name: meta.name,
				command: meta.command,
				cwd: meta.cwd,
				pid: meta.pid,
				pgid: meta.pgid,
				startedAt: meta.startedAt,
				status: "running",
				logPath: meta.logPath,
				ports: [...instance.ports],
				urls: instance.ports.map((port) => `http://localhost:${port}`),
				readiness: "ready",
				recovered: true,
			};
			this.entries.set(id, { proc, sink: createLogSink({ path: meta.logPath }) });
			// A start after this adoption must not hand out an id that is taken.
			this.lastId = Math.max(this.lastId, Number(id.slice("proc_".length)));
			added += 1;
		}
		return added;
	}

	/**
	 * Reconcile adopted processes with the latest scan: a recovered process that
	 * no listener accounts for any more is ended once its pid is gone too.
	 *
	 * The pid check is what keeps a survivor that simply stopped listening — a
	 * worker serving no socket — in the list, while a process that really died
	 * is marked `exited` at `now` and has its sink closed. Processes this
	 * manager started are never touched: their own exit events already decide.
	 */
	syncRecovered(listeners: Listener[]): void {
		const seen = new Set<string>();
		for (const instance of listeners) {
			if (instance.procId !== undefined) seen.add(`${instance.procId}@${instance.pid}`);
		}

		const now = this.deps.now ?? Date.now;
		for (const { proc, sink } of this.entries.values()) {
			if (proc.recovered !== true || proc.status !== "running") continue;
			if (seen.has(`${this.deps.sessionId}/${proc.id}@${proc.pid}`)) continue;
			if (this.pidAlive(proc.pid)) continue;
			proc.status = "exited";
			proc.endedAt = now();
			sink.close();
		}
	}

	/**
	 * Stop every process still running and release the log sinks, in parallel.
	 * An empty manager does nothing, and a second call finds nothing to stop.
	 */
	async shutdown(): Promise<void> {
		const running = this.list().filter((proc) => proc.status === "running");
		await Promise.all(running.map((proc) => this.stop(proc.id)));
		for (const { sink } of this.entries.values()) sink.close();
	}

	/**
	 * Release the log sinks of every tracked entry and retire this manager,
	 * without signalling anything.
	 *
	 * This is what a session switch needs: the extension instance is torn down
	 * but the processes must keep running, so their records stay on disk and
	 * only the file handles are let go. The entries remain listed, so a caller
	 * can still read what was running; a later `start` is refused because the
	 * manager no longer has a session to attribute processes to. Idempotent.
	 */
	close(): void {
		this.closed = true;
		for (const { sink } of this.entries.values()) sink.close();
	}

	/** Whether `pid` still exists, by the injected probe or the default one. */
	private pidAlive(pid: number): boolean {
		return (this.deps.isPidAlive ?? defaultIsPidAlive)(pid);
	}

	/**
	 * Poll for readiness until the output, the scanner, the process itself, the
	 * deadline or the caller's signal ends the wait.
	 *
	 * `waitForOutput` is checked first and needs no listener at all: a process
	 * that says it is ready is ready. Otherwise the scanner decides, and the
	 * ports it reports become `ports` and `urls`. A process that is no longer
	 * running can never become ready, so its exit ends the wait at the next
	 * poll, and running out of time is reported as `unknown` rather than as a
	 * failure — a healthy long-running process that never listens is the common
	 * case for this path.
	 *
	 * Aborting rejects at once instead of on the next poll, and the poll loop
	 * stops touching a process `start` is already rolling back. The listener is
	 * removed however the wait ends. Throws `StartAborted` when `o.signal`
	 * fires, which `start` rolls back.
	 */
	private async waitForReadiness(proc: ManagedProc, sink: LogSink, o: StartOptions, deadline: number): Promise<void> {
		// With neither an output marker nor a scanner, nothing can ever change
		// the verdict, so further polls could only confirm it: the answer is
		// `unknown` either way, and waiting for it would only spend the caller's
		// timeout. A configured source always gets the full wait below, because
		// its answer can change.
		if (this.deps.scanProcId === undefined && o.waitForOutput === undefined) {
			proc.readiness = "unknown";
			return;
		}

		const signal = o.signal;
		// Shared with the abort listener, which flips it: the loop checks it
		// before every step that touches the process.
		const state = { stopped: signal?.aborted === true };
		let onAbort: (() => void) | undefined;
		let aborting: Promise<void> | undefined;

		if (signal !== undefined) {
			let wake: (() => void) | undefined;
			aborting = new Promise<void>((resolve) => {
				wake = resolve;
			});
			onAbort = () => {
				state.stopped = true;
				wake?.();
			};
			signal.addEventListener("abort", onAbort, { once: true });
		}

		try {
			const poll = this.pollReadiness(proc, sink, o, deadline, state);
			// Racing means an abort does not wait out the current interval. The
			// poll that loses the race stops at its next check and never rejects.
			await (aborting === undefined ? poll : Promise.race([poll, aborting]));
		} finally {
			if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
		}

		if (signal?.aborted === true) throw new StartAborted();
	}

	/**
	 * One readiness check per poll interval until a verdict, the deadline, the
	 * slept-interval budget or `state.stopped` ends the pass.
	 *
	 * A process that is no longer running can never become ready, so its exit
	 * ends the wait at the next check. The budget mirrors the deadline in slept
	 * intervals, which is what makes the wait finite when `now` is held still.
	 */
	private async pollReadiness(
		proc: ManagedProc,
		sink: LogSink,
		o: StartOptions,
		deadline: number,
		state: { stopped: boolean },
	): Promise<void> {
		const now = this.deps.now ?? Date.now;
		const sleep = this.deps.sleep ?? defaultSleep;
		// A zero interval would spin the loop without ever moving the clock.
		const pollMs = Math.max(1, this.deps.pollIntervalMs ?? DEFAULT_POLL_MS);
		const procId = `${this.deps.sessionId}/${proc.id}`;
		const budget = Math.max(0, deadline - now());
		let waited = 0;

		while (!state.stopped) {
			if (o.waitForOutput !== undefined && sink.tail(READY_TAIL_LINES).includes(o.waitForOutput)) {
				proc.readiness = "ready";
				return;
			}
			const ports = await this.scanPorts(procId);
			// The wait may have been aborted while the scanner ran: the process is
			// being rolled back, so nothing may be written to it any more.
			if (state.stopped) return;
			if (ports !== undefined) {
				proc.ports = ports;
				proc.urls = ports.map((port) => `http://localhost:${port}`);
				proc.readiness = "ready";
				return;
			}
			if (proc.status !== "running" || now() >= deadline || waited >= budget) {
				proc.readiness = "unknown";
				return;
			}
			await sleep(pollMs);
			waited += pollMs;
		}
	}

	/**
	 * The listener ports of `procId`, sorted and deduped, or `undefined` while it
	 * has none, when no scanner was supplied, or when the scan itself failed:
	 * readiness is best effort and must never fail a start.
	 */
	private async scanPorts(procId: string): Promise<number[] | undefined> {
		const scan = this.deps.scanProcId;
		if (scan === undefined) return undefined;
		let found: { ports: number[] } | undefined;
		try {
			found = await scan(procId);
		} catch {
			return undefined;
		}
		if (found === undefined) return undefined;
		return [...new Set(found.ports)].sort((a, b) => a - b);
	}

	/**
	 * Undo an aborted start: kill the child's group (the pid as the fallback),
	 * forget the entry, close the sink, and delete the log and metadata file.
	 *
	 * Every step is best effort and none may throw: the caller is already being
	 * told the start failed, and a process that vanished by itself is exactly
	 * the outcome the abort wanted. Marking the record ended first keeps the
	 * child's later `exit` event from relabelling it or rewriting the metadata
	 * file this method just removed.
	 */
	private rollbackStart(proc: ManagedProc, sink: LogSink): void {
		proc.status = "killed";
		proc.endedAt = (this.deps.now ?? Date.now)();
		try {
			this.signal(proc, "SIGTERM");
		} catch {
			// Best effort: the process is unreachable, and the rejection the caller
			// sees is about the abort rather than about this signal.
		}
		this.entries.delete(proc.id);
		sink.close();
		removeFile(proc.logPath);
		try {
			removeFile(metaPath(this.deps.logDir, proc.id));
		} catch {
			// An id that cannot name a metadata file has none to remove.
		}
	}

	/**
	 * Send `sig` to the process's group, falling back to its pid when the group
	 * cannot be addressed. `"gone"` means neither target exists any more, so
	 * the process ended without this manager seeing the exit event; any other
	 * failure from the fallback is rethrown rather than reported as a stop.
	 */
	private signal(proc: ManagedProc, sig: NodeJS.Signals): "sent" | "gone" {
		const kill = this.deps.kill ?? process.kill;
		let groupError: unknown;
		try {
			kill(-proc.pgid, sig);
			return "sent";
		} catch (error) {
			groupError = error;
		}
		try {
			kill(proc.pid, sig);
			return "sent";
		} catch (error) {
			if (isMissing(groupError) || isMissing(error)) return "gone";
			throw error;
		}
	}

	/** Record a process that vanished without an exit event as ended now. */
	private markGone(proc: ManagedProc): void {
		if (proc.endedAt !== undefined) return;
		proc.endedAt = (this.deps.now ?? Date.now)();
	}

	/**
	 * Wait up to `ms` for the process to end, polling every `STOP_POLL_MS`.
	 * Returns whether the process is known to have ended.
	 *
	 * The exit event is checked first, so a child this manager spawned ends the
	 * wait with the code and signal it reported. An adopted process has no such
	 * event, so a pid that no longer exists is the other proof of an exit: it is
	 * stamped ended now, keeping whatever terminal status a stop already set.
	 */
	private async waitForExit(proc: ManagedProc, ms: number): Promise<boolean> {
		const sleep = this.deps.sleep ?? defaultSleep;
		for (let waited = 0; waited < ms; waited += STOP_POLL_MS) {
			if (proc.endedAt !== undefined) return true;
			if (!this.pidAlive(proc.pid)) {
				proc.endedAt = (this.deps.now ?? Date.now)();
				return true;
			}
			await sleep(STOP_POLL_MS);
		}
		return proc.endedAt !== undefined;
	}

	/** The entry with this id, else the first one with this name. */
	private find(idOrName: string): Entry | undefined {
		const byId = this.entries.get(idOrName);
		if (byId !== undefined) return byId;
		for (const entry of this.entries.values()) if (entry.proc.name === idOrName) return entry;
		return undefined;
	}
}
