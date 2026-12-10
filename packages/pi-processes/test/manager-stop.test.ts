/**
 * The manager's stop/restart/clearFinished surface and its process limit,
 * driven by a fake `spawn`, a fake `kill` and a fake `sleep`.
 *
 * Signals are recorded instead of delivered and time passes only when the
 * manager asks for it, so the grace period, the escalation to SIGKILL and the
 * ordering of `restart` are asserted without a real shell or real waiting.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { ProcessManager, type SpawnLike } from "../src/managed/manager.ts";

/** The three arguments one `spawn` call receives. */
type SpawnCall = Parameters<SpawnLike>;
/** One recorded `kill` call: the target and the signal. */
type KillCall = [number, NodeJS.Signals];

type ExitCb = (code: number | null, signal: NodeJS.Signals | null) => void;
type ErrorCb = (err: Error) => void;

/** A fake `spawn` plus the handles a test uses to drive its children. */
type Fake = {
	spawn: SpawnLike;
	calls: SpawnCall[];
	/** Deliver `text` on the stdout of the child spawned by call `index`. */
	stdout(index: number, text: string): void;
	/** Emit the exit event for the child spawned by call `index`. */
	exit(index: number, code: number | null, signal?: NodeJS.Signals | null): void;
};

/** Temp log directories created by the tests, removed once the file is done. */
const dirs: string[] = [];

after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A fresh log directory that the manager may write logs and metadata into. */
function logDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-processes-stop-"));
	dirs.push(dir);
	return dir;
}

/** A fake `spawn` that records its arguments and returns children with pid 500. */
function fakeSpawn(): Fake {
	const calls: SpawnCall[] = [];
	const stdoutCbs: Array<Array<(chunk: Buffer) => void>> = [];
	const exitCbs: ExitCb[][] = [];

	const spawn: SpawnLike = (file, args, opts) => {
		const index = calls.length;
		calls.push([file, args, opts]);
		stdoutCbs.push([]);
		exitCbs.push([]);

		return {
			pid: 500,
			stdout: {
				on(_event, cb) {
					stdoutCbs[index]!.push(cb);
				},
			},
			stderr: {
				on() {},
			},
			on(event: "exit" | "error", cb: ExitCb | ErrorCb) {
				if (event === "exit") exitCbs[index]!.push(cb as ExitCb);
			},
		};
	};

	return {
		spawn,
		calls,
		stdout(index, text) {
			for (const cb of stdoutCbs[index]!) cb(Buffer.from(text));
		},
		exit(index, code, signal = null) {
			for (const cb of exitCbs[index]!) cb(code, signal);
		},
	};
}

/** The manager deps a test may vary; everything else stays fixed. */
type ManagerOptions = {
	maxProcesses?: number;
	kill?: (pid: number, signal: NodeJS.Signals) => void;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
	/**
	 * Whether the pid still exists. The fake children use pids no real process
	 * holds, so the default says `true`: only a test about a vanished pid
	 * overrides it.
	 */
	isPidAlive?: (pid: number) => boolean;
};

/** A manager wired to a fake spawn, with the spied `kill`/`sleep` supplied. */
function manager(fake: Fake, dir: string, opts: ManagerOptions = {}): ProcessManager {
	return new ProcessManager({
		sessionId: "s1",
		logDir: dir,
		maxProcesses: opts.maxProcesses ?? 8,
		spawn: fake.spawn,
		kill: opts.kill ?? (() => {}),
		sleep: opts.sleep ?? (async () => {}),
		now: opts.now ?? (() => 1000),
		isPidAlive: opts.isPidAlive ?? (() => true),
	});
}

test("stop sends SIGTERM to the process group, then SIGKILL after 5s", async () => {
	const fake = fakeSpawn();
	const kills: KillCall[] = [];
	const killAt: number[] = [];
	let waited = 0;
	const kill = (pid: number, signal: NodeJS.Signals): void => {
		kills.push([pid, signal]);
		killAt.push(waited);
	};
	// The child ignores SIGTERM and dies only once the escalation arrives.
	const sleep = async (ms: number): Promise<void> => {
		waited += ms;
		if (kills.some(([, signal]) => signal === "SIGKILL")) fake.exit(0, null, "SIGKILL");
	};
	const managed = manager(fake, logDir(), { kill, sleep });
	const { proc } = await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	const result = await managed.stop("web");

	assert.deepEqual(kills, [[-500, "SIGTERM"], [-500, "SIGKILL"]]);
	assert.deepEqual(killAt, [0, 5000], "SIGKILL follows the full 5s grace period");
	assert.equal(result, proc, "stop returns the same entry");
	assert.equal(proc.status, "killed");
	assert.equal(proc.signal, "SIGKILL");
	assert.equal(proc.endedAt, 1000);
	assert.equal(managed.runningCount, 0);
});

test("stop returns the entry unchanged when the process already ended", async () => {
	const fake = fakeSpawn();
	const kills: KillCall[] = [];
	const managed = manager(fake, logDir(), { kill: (pid, signal) => kills.push([pid, signal]) });
	const { proc } = await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	fake.exit(0, 0);
	const result = await managed.stop("web");

	assert.equal(result, proc);
	assert.equal(proc.status, "exited");
	assert.deepEqual(kills, [], "a finished process is never signalled");
	assert.equal(await managed.stop("nope"), undefined);
});

test("a graceful SIGTERM ends stop after the first poll", async () => {
	const fake = fakeSpawn();
	const kills: KillCall[] = [];
	let sleeps = 0;
	const sleep = async (): Promise<void> => {
		sleeps += 1;
		fake.exit(0, null, "SIGTERM");
	};
	const managed = manager(fake, logDir(), { kill: (pid, signal) => kills.push([pid, signal]), sleep });
	const { proc } = await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });
	fake.stdout(0, "still here\n");

	await managed.stop("web");

	assert.deepEqual(kills, [[-500, "SIGTERM"]]);
	assert.equal(sleeps, 1, "one poll is enough once the exit event arrives");
	assert.equal(proc.status, "killed");
	assert.equal(proc.signal, "SIGTERM");
	assert.equal(proc.endedAt, 1000);
	assert.equal(managed.output("web", 5), "still here", "stopping keeps the tail readable");
});

test("a normal child still ends on its own exit event", async () => {
	const fake = fakeSpawn();
	const kills: KillCall[] = [];
	let probes = 0;
	const managed = manager(fake, logDir(), {
		kill: (pid, signal) => kills.push([pid, signal]),
		isPidAlive: () => {
			probes += 1;
			return true;
		},
		sleep: async () => {
			fake.exit(0, 7, "SIGTERM");
		},
	});
	const { proc } = await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	await managed.stop("web");

	assert.deepEqual(kills, [[-500, "SIGTERM"]]);
	assert.equal(proc.status, "killed");
	assert.equal(proc.exitCode, 7, "the child's own exit code is what is recorded");
	assert.equal(proc.signal, "SIGTERM");
	assert.equal(proc.endedAt, 1000);
	assert.equal(probes, 1, "the poll checks liveness before the exit event arrives");
});

test("force skips SIGTERM", async () => {
	const fake = fakeSpawn();
	const kills: KillCall[] = [];
	const sleep = async (): Promise<void> => {
		fake.exit(0, null, "SIGKILL");
	};
	const managed = manager(fake, logDir(), { kill: (pid, signal) => kills.push([pid, signal]), sleep });
	await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	const proc = await managed.stop("web", true);

	assert.deepEqual(kills, [[-500, "SIGKILL"]]);
	assert.equal(proc?.status, "killed");
	assert.equal(proc?.signal, "SIGKILL");
});

test("stop falls back to the single pid when the group kill throws", async () => {
	const fake = fakeSpawn();
	const kills: KillCall[] = [];
	const sleep = async (): Promise<void> => {
		fake.exit(0, null, "SIGTERM");
	};
	const kill = (pid: number, signal: NodeJS.Signals): void => {
		kills.push([pid, signal]);
		if (pid < 0) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
	};
	const managed = manager(fake, logDir(), { kill, sleep });
	const { proc } = await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	await managed.stop("web");

	assert.deepEqual(kills, [[-500, "SIGTERM"], [500, "SIGTERM"]]);
	assert.equal(proc.status, "killed");
});

test("a process gone from the process table is reported as ended", async () => {
	const fake = fakeSpawn();
	const kills: KillCall[] = [];
	let sleeps = 0;
	const kill = (pid: number, signal: NodeJS.Signals): void => {
		kills.push([pid, signal]);
		throw Object.assign(new Error("no such process"), { code: "ESRCH" });
	};
	const managed = manager(fake, logDir(), {
		kill,
		sleep: async () => {
			sleeps += 1;
		},
	});
	const { proc } = await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	const result = await managed.stop("web");

	assert.deepEqual(kills, [[-500, "SIGTERM"], [500, "SIGTERM"]]);
	assert.equal(result, proc);
	assert.equal(proc.status, "killed");
	assert.equal(proc.endedAt, 1000, "a vanished process counts as ended");
	assert.equal(sleeps, 0, "there is nothing left to wait for");
});

test("the group is signalled first and the pid only as a fallback", async () => {
	const fake = fakeSpawn();
	const kills: KillCall[] = [];
	const kill = (pid: number, signal: NodeJS.Signals): void => {
		kills.push([pid, signal]);
		if (pid < 0) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
	};
	const managed = manager(fake, logDir(), { kill });
	const { proc } = await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	await managed.stop("web");

	// SIGTERM: group throws, pid succeeds. Grace expires, SIGKILL: group throws,
	// pid succeeds. The group is retried per signal, never twice for one.
	assert.deepEqual(kills, [
		[-500, "SIGTERM"],
		[500, "SIGTERM"],
		[-500, "SIGKILL"],
		[500, "SIGKILL"],
	]);
	assert.equal(proc.status, "killed");
});

test("a signal that cannot be delivered leaves the process running", async () => {
	const fake = fakeSpawn();
	const kill = (): void => {
		throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
	};
	const managed = manager(fake, logDir(), { kill });
	const { proc } = await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	await assert.rejects(managed.stop("web"), /operation not permitted/);

	assert.equal(proc.status, "running", "the process is still alive, so it is still stoppable");
	assert.equal(proc.endedAt, undefined);
	assert.equal(managed.runningCount, 1);
});

test("a 9th start is refused, and only running processes count", async () => {
	const fake = fakeSpawn();
	const managed = manager(fake, logDir(), { maxProcesses: 8 });
	for (let i = 0; i < 8; i += 1) {
		await managed.start({ name: `web${i}`, command: "npm run dev", cwd: "/p/app" });
	}

	await assert.rejects(
		managed.start({ name: "web8", command: "npm run dev", cwd: "/p/app" }),
		/too many managed processes \(max 8\)/,
	);
	assert.equal(fake.calls.length, 8, "the refused start never reaches spawn");
	assert.deepEqual(
		managed.list().map((proc) => proc.id),
		["proc_1", "proc_2", "proc_3", "proc_4", "proc_5", "proc_6", "proc_7", "proc_8"],
	);

	fake.exit(0, 0);
	const { proc } = await managed.start({ name: "web8", command: "npm run dev", cwd: "/p/app" });

	assert.equal(proc.id, "proc_9", "a finished process frees its slot");
	assert.equal(managed.runningCount, 8);
});

test("restart waits for the old process to exit before spawning", async () => {
	const fake = fakeSpawn();
	let callsWhenOldExited = -1;
	const sleep = async (): Promise<void> => {
		callsWhenOldExited = fake.calls.length;
		fake.exit(0, null, "SIGTERM");
	};
	const managed = manager(fake, logDir(), { kill: () => {}, sleep });
	const { proc: old } = await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	const restarted = await managed.restart("web");

	assert.equal(callsWhenOldExited, 1, "the replacement is spawned only after the old exit");
	assert.equal(fake.calls.length, 2);
	assert.equal(fake.calls[1]![1][1], "npm run dev", "the stored command is reused verbatim");
	assert.equal(old.status, "killed");
	assert.equal(restarted?.proc.id, "proc_2");
	assert.equal(restarted?.proc.name, "web");
	assert.equal(restarted?.proc.command, "npm run dev");
	assert.equal(restarted?.proc.cwd, "/p/app");
	assert.equal(restarted?.output, "");
	assert.equal(managed.runningCount, 1);
	assert.equal(await managed.restart("nope"), undefined);
});

test("clearFinished removes finished entries, their logs and their metadata", async () => {
	const dir = logDir();
	const fake = fakeSpawn();
	const managed = manager(fake, dir);
	await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });
	await managed.start({ name: "api", command: "npm run api", cwd: "/p/app" });
	fake.stdout(0, "web output\n");
	fake.stdout(1, "api output\n");
	assert.equal(existsSync(join(dir, "proc_1.log")), true);
	assert.equal(existsSync(join(dir, "proc_1.json")), true);

	fake.exit(0, 0);
	const removed = managed.clearFinished();

	assert.equal(removed, 1);
	assert.deepEqual(
		managed.list().map((proc) => proc.id),
		["proc_2"],
	);
	assert.equal(managed.get("web"), undefined);
	assert.equal(managed.output("web", 5), undefined);
	assert.equal(existsSync(join(dir, "proc_1.log")), false);
	assert.equal(existsSync(join(dir, "proc_1.json")), false);
	assert.equal(existsSync(join(dir, "proc_2.log")), true, "a running process keeps its log");
	assert.equal(existsSync(join(dir, "proc_2.json")), true, "a running process keeps its metadata");

	// A closed sink ignores output, so the deleted log is not recreated.
	fake.stdout(0, "late\n");
	assert.equal(existsSync(join(dir, "proc_1.log")), false);
	assert.equal(managed.clearFinished(), 0, "nothing is left to clear");
});

test("a late exit after clearFinished does not resurrect the metadata file", async () => {
	// `stop` marks the process killed before it signals, then waits for the
	// exit event. A `clearFinished` that lands in that window removes the entry
	// and deletes its record; the exit event that arrives afterwards must not
	// write the record back.
	const dir = logDir();
	const fake = fakeSpawn();
	let exits = 0;
	const managed = manager(fake, dir, {
		sleep: async () => {
			// During the first poll of the stop's grace window: clear the list.
			if (exits === 0) {
				exits += 1;
				assert.equal(managed.clearFinished(), 1, "the killed entry is cleared while its exit is pending");
				assert.equal(existsSync(join(dir, "proc_1.json")), false);
			}
			fake.exit(0, null, "SIGTERM");
		},
	});
	const { proc } = await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app", timeoutSeconds: 0 });

	await managed.stop("web");

	assert.equal(proc.endedAt, 1000, "the exit event did arrive");
	assert.equal(existsSync(join(dir, "proc_1.json")), false, "the deleted record stays deleted");
	assert.equal(existsSync(join(dir, "proc_1.log")), false, "so does the deleted log");
	assert.deepEqual(managed.list(), []);
});

test("clearFinished is a no-op when only running processes exist", async () => {
	const fake = fakeSpawn();
	const managed = manager(fake, logDir());
	await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	assert.equal(managed.clearFinished(), 0);
	assert.equal(managed.list().length, 1);
});

test("close releases every sink, signals nothing and refuses a later start", async () => {
	const dir = logDir();
	const fake = fakeSpawn();
	const kills: KillCall[] = [];
	const managed = manager(fake, dir, { kill: (pid, signal) => kills.push([pid, signal]) });
	await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });
	await managed.start({ name: "api", command: "npm run api", cwd: "/p/app" });
	fake.stdout(0, "web output\n");
	fake.exit(1, 0);

	managed.close();
	managed.close();

	assert.deepEqual(kills, [], "close never signals a process");
	assert.deepEqual(
		managed.list().map((proc) => [proc.id, proc.status]),
		[["proc_1", "running"], ["proc_2", "exited"]],
		"the entries stay listed with their status unchanged",
	);
	assert.equal(managed.runningCount, 1);
	assert.equal(managed.output("web", 5), "web output", "the tail stays readable");

	// A closed sink ignores output, so a running process's later output is not written.
	fake.stdout(0, "after close\n");
	assert.equal(managed.output("web", 5), "web output");
	assert.equal(readFileSync(join(dir, "proc_1.log"), "utf8"), "web output\n", "nothing reached the file after close");
	assert.equal(existsSync(join(dir, "proc_1.json")), true, "the metadata stays for a later recovery");

	await assert.rejects(managed.start({ name: "late", command: "npm run dev", cwd: "/p/app" }), /process manager is closed/);
	assert.equal(fake.calls.length, 2, "the refused start never reaches spawn");
});
