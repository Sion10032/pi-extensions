/**
 * The manager's start/list/get/output surface, driven by a fake `spawn`.
 *
 * Every assertion is about what the manager asked the child for and what it
 * recorded: no real shell runs, so nothing here depends on the host's tools or
 * timing. The fake lets a test deliver stdout/stderr, the exit, and the error
 * event at the moment it wants them.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { ProcessManager, type SpawnLike } from "../src/managed/manager.ts";
import { readMeta } from "../src/managed/meta.ts";

/** The three arguments one `spawn` call receives. */
type SpawnCall = Parameters<SpawnLike>;

type ExitCb = (code: number | null, signal: NodeJS.Signals | null) => void;
type ErrorCb = (err: Error) => void;

/** A fake `spawn` plus the handles a test uses to drive its children. */
type Fake = {
	spawn: SpawnLike;
	calls: SpawnCall[];
	/** Deliver `text` on the stdout of the child spawned by call `index`. */
	stdout(index: number, text: string): void;
	/** Deliver `text` on the stderr of the child spawned by call `index`. */
	stderr(index: number, text: string): void;
	/** Emit the exit event for the child spawned by call `index`. */
	exit(index: number, code: number | null, signal?: NodeJS.Signals | null): void;
	/** Emit the error event for the child spawned by call `index`. */
	error(index: number, err: Error): void;
};

/** Temp log directories created by the tests, removed once the file is done. */
const dirs: string[] = [];

after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A fresh log directory that the manager may write logs and metadata into. */
function logDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-processes-manager-"));
	dirs.push(dir);
	return dir;
}

/**
 * A fake `spawn` that records its arguments and returns a child with pid 500.
 *
 * `beforeReturn` is delivered as soon as the manager starts listening on
 * stdout, which is how a real pipe hands over output that was already there
 * when the handlers were attached. `pid: null` fakes a spawn that produced no
 * child at all.
 */
function fakeSpawn(options: { pid?: number | null; beforeReturn?: string } = {}): Fake {
	const calls: SpawnCall[] = [];
	const stdoutCbs: Array<Array<(chunk: Buffer) => void>> = [];
	const stderrCbs: Array<Array<(chunk: Buffer) => void>> = [];
	const exitCbs: ExitCb[][] = [];
	const errorCbs: ErrorCb[][] = [];

	const spawn: SpawnLike = (file, args, opts) => {
		const index = calls.length;
		calls.push([file, args, opts]);
		stdoutCbs.push([]);
		stderrCbs.push([]);
		exitCbs.push([]);
		errorCbs.push([]);

		return {
			pid: options.pid === undefined ? 500 : (options.pid ?? undefined),
			stdout: {
				on(_event, cb) {
					stdoutCbs[index]!.push(cb);
					if (options.beforeReturn !== undefined) cb(Buffer.from(options.beforeReturn));
				},
			},
			stderr: {
				on(_event, cb) {
					stderrCbs[index]!.push(cb);
				},
			},
			on(event: "exit" | "error", cb: ExitCb | ErrorCb) {
				if (event === "exit") exitCbs[index]!.push(cb as ExitCb);
				else errorCbs[index]!.push(cb as ErrorCb);
			},
		};
	};

	return {
		spawn,
		calls,
		stdout(index, text) {
			for (const cb of stdoutCbs[index]!) cb(Buffer.from(text));
		},
		stderr(index, text) {
			for (const cb of stderrCbs[index]!) cb(Buffer.from(text));
		},
		exit(index, code, signal = null) {
			for (const cb of exitCbs[index]!) cb(code, signal);
		},
		error(index, err) {
			const cbs = errorCbs[index]!;
			// A ChildProcess with no 'error' listener does not drop the event: it
			// throws it, which is exactly what an unlistened failed spawn does.
			if (cbs.length === 0) throw err;
			for (const cb of cbs) cb(err);
		},
	};
}

test("start registers a running process and returns its output so far", async () => {
	const dir = logDir();
	const fake = fakeSpawn({ beforeReturn: "listening on 3000\n" });
	const manager = new ProcessManager({
		sessionId: "s1",
		logDir: dir,
		maxProcesses: 4,
		spawn: fake.spawn,
		now: () => 1000,
	});

	const { proc, output } = await manager.start({
		name: "web",
		command: "npm run dev",
		cwd: "/p/app",
		timeoutSeconds: 0,
	});

	assert.equal(proc.id, "proc_1");
	assert.equal(proc.pid, 500);
	assert.equal(proc.pgid, 500);
	assert.equal(proc.status, "running");
	assert.equal(proc.readiness, "pending");
	assert.deepEqual(proc.ports, []);
	assert.deepEqual(proc.urls, []);
	assert.equal(proc.startedAt, 1000);
	assert.equal(proc.cwd, "/p/app");
	assert.equal(proc.logPath, join(dir, "proc_1.log"));
	assert.equal(output, "listening on 3000");
	assert.equal(manager.runningCount, 1);
});

test("start persists metadata for later adoption", async () => {
	const dir = logDir();
	const fake = fakeSpawn();
	const manager = new ProcessManager({ sessionId: "s1", logDir: dir, maxProcesses: 4, spawn: fake.spawn, now: () => 1000 });

	await manager.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	assert.deepEqual(readMeta(dir, "proc_1"), {
		id: "proc_1",
		name: "web",
		command: "npm run dev",
		cwd: "/p/app",
		pid: 500,
		pgid: 500,
		startedAt: 1000,
		logPath: join(dir, "proc_1.log"),
	});
});

test("ids count up and lookups resolve by id first, then by first name", async () => {
	const fake = fakeSpawn();
	const manager = new ProcessManager({ sessionId: "s1", logDir: logDir(), maxProcesses: 4, spawn: fake.spawn });

	const first = await manager.start({ name: "web", command: "npm run dev", cwd: "/p/app" });
	const second = await manager.start({ name: "web", command: "npm run build", cwd: "/p/app" });

	assert.equal(second.proc.id, "proc_2");
	assert.equal(second.proc.name, "web");
	assert.equal(manager.list().length, 2);
	assert.deepEqual(
		manager.list().map((proc) => proc.id),
		["proc_1", "proc_2"],
		"list keeps insertion order",
	);
	assert.equal(manager.get("web"), first.proc, "the first name match wins");
	assert.equal(manager.get("proc_1"), first.proc);
	assert.equal(manager.get("proc_2"), second.proc);
	assert.equal(manager.get("nope"), undefined);
});

test("spawn receives the shell, the verbatim command and the PI environment", async () => {
	const fake = fakeSpawn();
	const manager = new ProcessManager({
		sessionId: "s1",
		logDir: logDir(),
		maxProcesses: 4,
		shell: "/bin/sh",
		env: { PATH: "/custom/bin", MARKER: "from-deps" },
		spawn: fake.spawn,
	});

	await manager.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	const [file, args, opts] = fake.calls[0]!;
	assert.equal(file, "/bin/sh");
	assert.deepEqual(args, ["-c", "npm run dev"]);
	assert.equal(opts.cwd, "/p/app");
	assert.equal(opts.detached, true);
	assert.deepEqual(opts.stdio, ["ignore", "pipe", "pipe"]);
	assert.equal(opts.env.PI_SESSION_ID, "s1");
	assert.equal(opts.env.PI_PROC_ID, "s1/proc_1");
	assert.equal(opts.env.PATH, "/custom/bin", "deps.env wins over the inherited environment");
	assert.equal(opts.env.MARKER, "from-deps");
});

test("the default shell is $SHELL, with /bin/sh as the last resort", async () => {
	const fake = fakeSpawn();
	const manager = new ProcessManager({ sessionId: "s1", logDir: logDir(), maxProcesses: 4, spawn: fake.spawn });

	await manager.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	const [file, , opts] = fake.calls[0]!;
	assert.equal(file, process.env.SHELL ?? "/bin/sh");
	assert.equal(opts.env.PATH, process.env.PATH, "the parent environment is inherited");
});

test("a command with quotes, newlines and $ is passed verbatim", async () => {
	const command = `sh -c 'echo "a b" && printf "%s\\n" "$HOME"' && echo "\\ndone"`;
	const fake = fakeSpawn();
	const manager = new ProcessManager({ sessionId: "s1", logDir: logDir(), maxProcesses: 4, spawn: fake.spawn });

	await manager.start({ name: "quoted", command, cwd: "/p/app" });

	const [, args] = fake.calls[0]!;
	assert.deepEqual(args, ["-c", command]);
	assert.equal(args[1], command);
});

test("output and get return undefined for an unknown process", async () => {
	const manager = new ProcessManager({ sessionId: "s1", logDir: logDir(), maxProcesses: 4, spawn: fakeSpawn().spawn });

	assert.equal(manager.get("web"), undefined);
	assert.equal(manager.output("web", 10), undefined);
	assert.deepEqual(manager.list(), []);
	assert.equal(manager.runningCount, 0);
});

test("stdout and stderr both reach the tail, which clamps to 500 lines", async () => {
	const fake = fakeSpawn();
	const manager = new ProcessManager({ sessionId: "s1", logDir: logDir(), maxProcesses: 4, spawn: fake.spawn });
	const { proc } = await manager.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	const many = Array.from({ length: 600 }, (_, i) => String(i + 1));
	fake.stdout(0, `${many.join("\n")}\n`);
	fake.stderr(0, "boom\n");
	const all = [...many, "boom"];

	assert.equal(manager.output("proc_1", 500), all.slice(-500).join("\n"));
	assert.equal(manager.output("proc_1", 10_000), all.slice(-500).join("\n"), "upper bound is 500");
	assert.equal(manager.output("proc_1", 1), "boom");
	assert.equal(manager.output("proc_1", 0), "boom", "lower bound is one line");
	assert.equal(manager.output("web", 2), "600\nboom", "a name works too");
	assert.equal(proc.status, "running");
});

test("exit(0) ends the process as exited and frees its running slot", async () => {
	const fake = fakeSpawn();
	let clock = 1000;
	const manager = new ProcessManager({ sessionId: "s1", logDir: logDir(), maxProcesses: 4, spawn: fake.spawn, now: () => clock });
	const { proc } = await manager.start({ name: "web", command: "npm run dev", cwd: "/p/app" });
	fake.stdout(0, "bye\n");

	clock = 2000;
	fake.exit(0, 0);

	assert.equal(proc.status, "exited");
	assert.equal(proc.exitCode, 0);
	assert.equal(proc.signal, undefined);
	assert.equal(proc.endedAt, 2000);
	assert.equal(manager.runningCount, 0);
	assert.equal(manager.output("web", 5), "bye", "the tail survives the exit");
});

test("a non-zero exit ends the process as failed", async () => {
	const fake = fakeSpawn();
	let clock = 1000;
	const manager = new ProcessManager({ sessionId: "s1", logDir: logDir(), maxProcesses: 4, spawn: fake.spawn, now: () => clock });
	const { proc } = await manager.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	clock = 3000;
	fake.exit(0, 1);

	assert.equal(proc.status, "failed");
	assert.equal(proc.exitCode, 1);
	assert.equal(proc.endedAt, 3000);
	assert.equal(manager.runningCount, 0);
});

test("an exit by signal keeps the signal and no exit code", async () => {
	const fake = fakeSpawn();
	const manager = new ProcessManager({ sessionId: "s1", logDir: logDir(), maxProcesses: 4, spawn: fake.spawn, now: () => 1000 });
	const { proc } = await manager.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	fake.exit(0, null, "SIGTERM");

	assert.equal(proc.status, "failed");
	assert.equal(proc.exitCode, undefined);
	assert.equal(proc.signal, "SIGTERM");
	assert.equal(proc.endedAt, 1000);
});

test("a second terminal event does not overwrite the first", async () => {
	const fake = fakeSpawn();
	let clock = 1000;
	const manager = new ProcessManager({ sessionId: "s1", logDir: logDir(), maxProcesses: 4, spawn: fake.spawn, now: () => clock });
	const { proc } = await manager.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	clock = 2000;
	fake.exit(0, 0);
	clock = 3000;
	fake.exit(0, 1);
	fake.error(0, new Error("late"));

	assert.equal(proc.status, "exited");
	assert.equal(proc.exitCode, 0);
	assert.equal(proc.endedAt, 2000);
});

test("an error event ends a running process as failed", async () => {
	const fake = fakeSpawn();
	let clock = 1000;
	const manager = new ProcessManager({ sessionId: "s1", logDir: logDir(), maxProcesses: 4, spawn: fake.spawn, now: () => clock });
	const { proc } = await manager.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	clock = 4000;
	fake.error(0, new Error("spawn ENOENT"));

	assert.equal(proc.status, "failed");
	assert.equal(proc.endedAt, 4000);
	assert.equal(manager.runningCount, 0);
});

test("a spawn without a pid is not registered", async () => {
	const fake = fakeSpawn({ pid: null });
	const manager = new ProcessManager({ sessionId: "s1", logDir: logDir(), maxProcesses: 4, spawn: fake.spawn });

	await assert.rejects(manager.start({ name: "web", command: "npm run dev", cwd: "/p/app" }), /failed to spawn process/);
	assert.deepEqual(manager.list(), []);
	assert.equal(manager.runningCount, 0);
});

test("a failed spawn consumes the late error event instead of throwing it", async () => {
	const fake = fakeSpawn({ pid: null });
	const manager = new ProcessManager({ sessionId: "s1", logDir: logDir(), maxProcesses: 4, spawn: fake.spawn });

	await assert.rejects(manager.start({ name: "web", command: "npm run dev", cwd: "/p/app" }), /failed to spawn process/);

	// A real failed spawn emits 'error' on a later tick. With no listener that
	// event becomes an uncaught exception, so by then one must be attached.
	await new Promise<void>((resolve, reject) => {
		setImmediate(() => {
			try {
				fake.error(0, new Error("spawn ENOENT"));
			} catch (error) {
				reject(error as Error);
			}
			resolve();
		});
	});

	assert.deepEqual(manager.list(), []);
	assert.equal(manager.runningCount, 0);
});

test("a log write failure never escapes the stream handler", async () => {
	const dir = logDir();
	// A directory where the log file belongs makes every append fail.
	mkdirSync(join(dir, "proc_1.log"));
	const fake = fakeSpawn();
	const manager = new ProcessManager({ sessionId: "s1", logDir: dir, maxProcesses: 4, spawn: fake.spawn, now: () => 1000 });
	const { proc } = await manager.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	fake.stdout(0, "still tailed\n");
	fake.stderr(0, "also tailed\n");

	assert.equal(manager.output("proc_1", 5), "still tailed\nalso tailed");
	assert.equal(proc.status, "running");
	assert.equal(manager.runningCount, 1);
});

test("a metadata write failure undoes the start and signals the group", async () => {
	// The log directory is a file, so the metadata write cannot create it.
	const dir = logDir();
	writeFileSync(join(dir, "not-a-dir"), "");
	const fake = fakeSpawn();
	const kills: Array<[number, NodeJS.Signals]> = [];
	const manager = new ProcessManager({
		sessionId: "s1",
		logDir: join(dir, "not-a-dir"),
		maxProcesses: 4,
		spawn: fake.spawn,
		now: () => 1000,
		kill: (pid, signal) => kills.push([pid, signal]),
	});

	await assert.rejects(manager.start({ name: "web", command: "npm run dev", cwd: "/p/app" }), /EADDRINUSE|ENOTDIR|EEXIST|not a directory/i);

	assert.deepEqual(kills, [[-500, "SIGTERM"]], "the detached child is signalled, not orphaned");
	assert.deepEqual(manager.list(), [], "no entry survives");
	assert.equal(manager.runningCount, 0);
	// A late exit or error from the rolled-back child must not throw or resurrect.
	assert.doesNotThrow(() => fake.exit(0, 0, "SIGTERM"));
	assert.doesNotThrow(() => fake.error(0, new Error("late")));
	assert.deepEqual(manager.list(), []);
	// The manager is still usable: a second start is attempted (and fails the
	// same way), so the failure left no closed or wedged state behind.
	await assert.rejects(manager.start({ name: "api", command: "npm run api", cwd: "/p/app" }));
	assert.equal(fake.calls.length, 2, "the second start reached spawn");
	assert.deepEqual(kills, [[-500, "SIGTERM"], [-500, "SIGTERM"]]);
});
