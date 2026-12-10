/**
 * The manager's recovery surface: adopting same-session survivors after a
 * restart, dropping recovered processes that vanish, and stopping everything
 * on quit.
 *
 * A recovered process is not the manager's child, so recovery never spawns or
 * listens: these tests place metadata files on disk and answer the liveness
 * probe themselves. `shutdown` reuses the fake spawn/kill/sleep harness of the
 * stop tests, so no real shell, timer or signal is involved.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { ProcessManager, type SpawnLike } from "../src/managed/manager.ts";
import { readMeta, writeMeta, type ProcMeta } from "../src/managed/meta.ts";
import type { Listener } from "../src/types.ts";

/** The three arguments one `spawn` call receives. */
type SpawnCall = Parameters<SpawnLike>;
/** One recorded `kill` call: the target and the signal. */
type KillCall = [number, NodeJS.Signals];

type ExitCb = (code: number | null, signal: NodeJS.Signals | null) => void;
type ErrorCb = (err: Error) => void;

/** A fake `spawn` plus the handle a test uses to end its children. */
type Fake = {
	spawn: SpawnLike;
	calls: SpawnCall[];
	/** Emit the exit event for the child spawned by call `index`. */
	exit(index: number, code: number | null, signal?: NodeJS.Signals | null): void;
};

/** Temp log directories created by the tests, removed once the file is done. */
const dirs: string[] = [];

after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A fresh log directory that the manager may read logs and metadata from. */
function logDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-processes-recover-"));
	dirs.push(dir);
	return dir;
}

/** A fake `spawn` whose children get pids 500, 501, … in call order. */
function fakeSpawn(): Fake {
	const calls: SpawnCall[] = [];
	const exitCbs: ExitCb[][] = [];

	const spawn: SpawnLike = (file, args, opts) => {
		const index = calls.length;
		calls.push([file, args, opts]);
		exitCbs.push([]);

		return {
			pid: 500 + index,
			stdout: { on() {} },
			stderr: { on() {} },
			on(event: "exit" | "error", cb: ExitCb | ErrorCb) {
				if (event === "exit") exitCbs[index]!.push(cb as ExitCb);
			},
		};
	};

	return {
		spawn,
		calls,
		exit(index, code, signal = null) {
			for (const cb of exitCbs[index]!) cb(code, signal);
		},
	};
}

/** A listener as the scanner reports one, with the fields under test varied. */
function listener(overrides: Partial<Listener> = {}): Listener {
	return {
		pid: 500,
		pgid: 500,
		ports: [3000],
		cmdline: "node server.js",
		cwd: "/p/app",
		startedAt: 1000,
		sessionId: "s1",
		procId: "s1/proc_1",
		tier: "managed",
		identity: "s1/proc_1",
		...overrides,
	};
}

/** Write the metadata `proc_1` would have left behind, with overrides applied. */
function writeProc(dir: string, overrides: Partial<ProcMeta> = {}): ProcMeta {
	const id = overrides.id ?? "proc_1";
	const meta: ProcMeta = {
		id,
		name: "web",
		command: "npm run dev",
		cwd: "/p/app",
		pid: 500,
		pgid: 500,
		startedAt: 1000,
		logPath: join(dir, `${id}.log`),
		...overrides,
	};
	writeMeta(dir, meta);
	return meta;
}

/** What one test may vary about the manager's deps. */
type ManagerOptions = {
	sessionId?: string;
	isPidAlive?: (pid: number) => boolean;
	kill?: (pid: number, signal: NodeJS.Signals) => void;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
	spawn?: SpawnLike;
};

/** A manager wired to a fake clock, a fake liveness probe and no real child. */
function manager(dir: string, opts: ManagerOptions = {}): ProcessManager {
	return new ProcessManager({
		sessionId: opts.sessionId ?? "s1",
		logDir: dir,
		maxProcesses: 8,
		spawn: opts.spawn ?? fakeSpawn().spawn,
		kill: opts.kill ?? (() => {}),
		sleep: opts.sleep ?? (async () => {}),
		now: opts.now ?? (() => 2000),
		isPidAlive: opts.isPidAlive ?? (() => true),
	});
}

test("recovers metadata for a live same-session listener", () => {
	const dir = logDir();
	const meta = writeProc(dir);
	const stored = readFileSync(join(dir, "proc_1.json"), "utf8");
	const managed = manager(dir);

	const added = managed.recover([listener()]);

	assert.equal(added, 1);
	const proc = managed.list()[0]!;
	assert.equal(proc.id, "proc_1");
	assert.equal(proc.name, meta.name);
	assert.equal(proc.command, meta.command);
	assert.equal(proc.cwd, meta.cwd);
	assert.equal(proc.pid, 500);
	assert.equal(proc.pgid, 500);
	assert.equal(proc.startedAt, 1000);
	assert.equal(proc.logPath, meta.logPath);
	assert.equal(proc.status, "running");
	assert.equal(proc.readiness, "ready");
	assert.equal(proc.recovered, true);
	assert.deepEqual(proc.ports, [3000]);
	assert.deepEqual(proc.urls, ["http://localhost:3000"]);
	assert.equal(managed.runningCount, 1);
	assert.equal(readFileSync(join(dir, "proc_1.json"), "utf8"), stored, "recovery never rewrites metadata");
	assert.equal(managed.recover([listener()]), 0, "a second recover adds nothing");
	assert.equal(managed.list().length, 1);
});

test("recovers a listener whose startedAt differs from the metadata's", () => {
	const dir = logDir();
	// The manager stamps `startedAt` from the wall clock; the scanner derives
	// it from `/proc` (btime + ticks) or from `ps etime`. The two clocks differ
	// by design, so a strict equality would make recovery dead.
	writeProc(dir, { startedAt: 1_700_000_000_000 });
	const managed = manager(dir);

	assert.equal(managed.recover([listener({ startedAt: 1_700_000_003_000 })]), 1, "the clocks differing is not a mismatch");
	assert.equal(managed.get("proc_1")?.startedAt, 1_700_000_000_000, "the record's start time is what is kept");
	assert.equal(managed.recover([listener({ startedAt: 1_700_000_003_000 })]), 0, "a second recover adds nothing");
	assert.equal(managed.list().length, 1);
});

test("recover ignores the listener's startedAt entirely", () => {
	const dir = logDir();
	writeProc(dir);
	// macOS reports no start time at all; Linux reports one in another clock.
	assert.equal(manager(dir).recover([listener({ startedAt: undefined })]), 1);
});

test("a start after a failed adoption never reuses an id whose metadata file exists", async () => {
	const dir = logDir();
	// `proc_1.json` survived but its process did not, so nothing was adopted.
	writeProc(dir);
	const fake = fakeSpawn();
	const managed = manager(dir, { spawn: fake.spawn, isPidAlive: () => false });

	assert.equal(managed.recover([listener()]), 0, "a dead pid is not adopted");
	const { proc } = await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	assert.equal(proc.id, "proc_2", "the surviving record's id is skipped");
	assert.equal(readFileSync(join(dir, "proc_1.json"), "utf8").includes('"pid":500'), true, "the old record is untouched");
	assert.equal(readMeta(dir, "proc_2")?.pid, 500, "the new process has its own record");

	const next = await managed.start({ name: "api", command: "npm run api", cwd: "/p/app" });
	assert.equal(next.proc.id, "proc_3", "ids stay monotonic after the skip");
});

test("a start skips several existing metadata files and keeps going after them", async () => {
	const dir = logDir();
	writeProc(dir, { id: "proc_1" });
	writeProc(dir, { id: "proc_2" });
	writeProc(dir, { id: "proc_3" });
	const fake = fakeSpawn();
	const managed = manager(dir, { spawn: fake.spawn });

	const { proc } = await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	assert.equal(proc.id, "proc_4");
	const again = await managed.start({ name: "api", command: "npm run api", cwd: "/p/app" });
	assert.equal(again.proc.id, "proc_5");
});

test("a cleared finished process frees its id only when its metadata file is gone too", async () => {
	const dir = logDir();
	const fake = fakeSpawn();
	const managed = manager(dir, { spawn: fake.spawn });
	await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app", timeoutSeconds: 0 });
	fake.exit(0, 0);
	assert.equal(managed.clearFinished(), 1);
	assert.equal(existsSync(join(dir, "proc_1.json")), false);

	const next = await managed.start({ name: "api", command: "npm run api", cwd: "/p/app" });
	assert.equal(next.proc.id, "proc_2", "the counter still moves forward; the free id is not handed back out");
});

test("recover assigns fresh ids after the adopted ones", async () => {
	const dir = logDir();
	writeProc(dir, { id: "proc_7", startedAt: 1000 });
	const fake = fakeSpawn();
	const managed = manager(dir, { spawn: fake.spawn });

	managed.recover([listener({ procId: "s1/proc_7", identity: "s1/proc_7" })]);
	const { proc } = await managed.start({ name: "api", command: "npm run api", cwd: "/p/app" });

	assert.equal(proc.id, "proc_8", "a new process never reuses an adopted id");
	assert.equal(managed.get("proc_7")?.recovered, true, "the adopted entry survives the start");
});

test("the default liveness probe adopts a pid that exists", () => {
	const dir = logDir();
	// The test runner's own pid is the one pid guaranteed to be alive.
	writeProc(dir, { pid: process.pid, pgid: process.pid });
	const managed = new ProcessManager({
		sessionId: "s1",
		logDir: dir,
		maxProcesses: 8,
		spawn: fakeSpawn().spawn,
		kill: () => {},
		sleep: async () => {},
		now: () => 2000,
	});

	assert.equal(managed.recover([listener({ pid: process.pid })]), 1);
	assert.equal(managed.get("proc_1")?.recovered, true);
});

test("skips a listener whose pid does not match the metadata", () => {
	const dir = logDir();
	writeProc(dir);
	const managed = manager(dir);

	assert.equal(managed.recover([listener({ pid: 501 })]), 0, "another pid is not ours");
	assert.equal(managed.recover([listener({ procId: "s1/proc_2" })]), 0, "there is no record for that id");
	assert.equal(managed.list().length, 0);
});

test("skips a record whose id disagrees with the file it was read from", () => {
	const dir = logDir();
	// A hand-edited or half-copied record: the file is `proc_1.json` but the
	// content claims another id. It is not the survivor the listener names.
	writeProc(dir, { id: "proc_2" });
	const managed = manager(dir);

	assert.equal(managed.recover([listener()]), 0);
	assert.equal(managed.list().length, 0);
});

test("skips a listener without metadata", () => {
	const dir = logDir();
	const managed = manager(dir);

	assert.equal(managed.recover([listener()]), 0);
	assert.equal(managed.list().length, 0);
});

test("skips listeners from another session, without an id, or already dead", () => {
	const dir = logDir();
	writeProc(dir);

	assert.equal(manager(dir).recover([listener({ procId: "s2/proc_1" })]), 0, "another session's survivor");
	assert.equal(manager(dir).recover([listener({ procId: undefined })]), 0, "no process id at all");
	assert.equal(manager(dir).recover([listener({ procId: "s1/not-a-proc" })]), 0, "a suffix that is not an id");
	assert.equal(manager(dir, { isPidAlive: () => false }).recover([listener()]), 0, "a pid that no longer exists");
});

test("recover does not overwrite an existing managed entry", async () => {
	const dir = logDir();
	const fake = fakeSpawn();
	const managed = manager(dir, { spawn: fake.spawn });
	const { proc: started } = await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });
	// The surviving file claims the same id the running entry already has.
	writeProc(dir, { startedAt: 1000, pid: 500 });

	assert.equal(managed.recover([listener()]), 0);
	assert.equal(managed.get("proc_1"), started, "the managed entry is kept as it is");
	assert.equal(started.recovered, undefined);
	assert.equal(managed.list().length, 1);
});

test("syncRecovered marks a recovered process exited when its listener disappears", () => {
	const dir = logDir();
	writeProc(dir);
	let alive = true;
	let clock = 2000;
	const managed = manager(dir, { isPidAlive: () => alive, now: () => clock });
	managed.recover([listener()]);
	const proc = managed.list()[0]!;

	managed.syncRecovered([listener()]);
	assert.equal(proc.status, "running", "a listener that is still there keeps it running");

	managed.syncRecovered([]);
	assert.equal(proc.status, "running", "a live pid is kept even while it listens on nothing");

	managed.syncRecovered([listener({ pid: 999 })]);
	assert.equal(proc.status, "running", "a different pid is not a match, but the process is alive");

	alive = false;
	clock = 3000;
	managed.syncRecovered([listener({ pid: 999 })]);
	assert.equal(proc.status, "exited");
	assert.equal(proc.endedAt, 3000);
	assert.equal(managed.runningCount, 0);
});

test("syncRecovered leaves processes this manager started alone", async () => {
	const dir = logDir();
	const fake = fakeSpawn();
	const managed = manager(dir, { isPidAlive: () => false, spawn: fake.spawn });
	const { proc } = await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	managed.syncRecovered([]);

	assert.equal(proc.status, "running", "only recovered entries are reconciled by a scan");
	assert.equal(managed.runningCount, 1);
});

test("a recovered process whose pid vanishes is stopped after one poll", async () => {
	const dir = logDir();
	writeProc(dir);
	let alive = true;
	let sleeps = 0;
	const kills: KillCall[] = [];
	const managed = manager(dir, {
		isPidAlive: () => alive,
		kill: (pid, signal) => kills.push([pid, signal]),
		// The recovered process dies during the grace window, without an exit
		// event this manager could ever observe.
		sleep: async () => {
			sleeps += 1;
			alive = false;
		},
		now: () => 3000,
	});
	managed.recover([listener()]);
	const proc = managed.list()[0]!;

	const result = await managed.stop("proc_1");

	assert.equal(result, proc);
	assert.equal(proc.status, "killed", "the status the stop set is kept");
	assert.equal(proc.endedAt, 3000, "a vanished pid counts as ended");
	assert.equal(sleeps, 1, "the wait ends at the first poll that sees the pid gone");
	assert.deepEqual(kills, [[-500, "SIGTERM"]], "no SIGKILL is needed");
	assert.equal(managed.runningCount, 0);
});

test("shutdown ends a recovered process at the first poll instead of the 6s worst case", async () => {
	const dir = logDir();
	writeProc(dir);
	let alive = true;
	let slept = 0;
	const kills: KillCall[] = [];
	const managed = manager(dir, {
		isPidAlive: () => alive,
		kill: (pid, signal) => kills.push([pid, signal]),
		sleep: async (ms) => {
			slept += ms;
			alive = false;
		},
	});
	managed.recover([listener()]);

	await managed.shutdown();

	assert.equal(slept, 100, "one 100 ms poll, not the 5 s grace plus the 1 s kill window");
	assert.deepEqual(kills, [[-500, "SIGTERM"]]);
	assert.deepEqual(
		managed.list().map((proc) => [proc.status, proc.endedAt]),
		[["killed", 2000]],
	);
	assert.equal(managed.runningCount, 0);
});

test("shutdown sends SIGTERM to every running process group and awaits exits", async () => {
	const dir = logDir();
	const fake = fakeSpawn();
	const kills: KillCall[] = [];
	// Each stop's grace period ends with the exit event of the child being
	// stopped, one per sleep, so the second stop still signals its own process
	// and neither escalates to SIGKILL.
	const exited = new Set<number>();
	const sleep = async (): Promise<void> => {
		const index = fake.calls.findIndex((_call, at) => !exited.has(at));
		if (index === -1) return;
		exited.add(index);
		fake.exit(index, 0, "SIGTERM");
	};
	const managed = manager(dir, {
		kill: (pid, signal) => kills.push([pid, signal]),
		sleep,
		spawn: fake.spawn,
	});

	await managed.shutdown();
	assert.deepEqual(kills, [], "an empty manager signals nothing");

	await managed.start({ name: "web", command: "npm run dev", cwd: "/p/app" });
	await managed.start({ name: "api", command: "npm run api", cwd: "/p/app" });
	await managed.shutdown();

	assert.deepEqual(kills, [
		[-500, "SIGTERM"],
		[-501, "SIGTERM"],
	]);
	assert.equal(managed.runningCount, 0);
	assert.deepEqual(
		managed.list().map((proc) => proc.status),
		["killed", "killed"],
	);

	await managed.shutdown();
	assert.equal(kills.length, 2, "a second shutdown is a no-op");
});
