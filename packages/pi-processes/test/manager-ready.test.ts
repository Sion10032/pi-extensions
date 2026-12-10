/**
 * The manager's readiness wait and the rollback of an aborted start, driven by
 * a fake `spawn`, a fake scanner, a fake `kill` and a fake clock.
 *
 * Time passes only when the manager sleeps, so the deadline, the poll interval
 * and the number of scans are asserted exactly, and a start never blocks on a
 * real timer. Nothing here depends on a real shell, a real listener or real
 * signals.
 */
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { ProcessManager, type SpawnLike } from "../src/managed/manager.ts";

/** The three arguments one `spawn` call receives. */
type SpawnCall = Parameters<SpawnLike>;
/** One recorded `kill` call: the target and the signal. */
type KillCall = [number, NodeJS.Signals];
/** What the fake scanner answers one call with. */
type ScanResult = { ports: number[] } | undefined;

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
	const dir = mkdtempSync(join(tmpdir(), "pi-processes-ready-"));
	dirs.push(dir);
	return dir;
}

/**
 * A fake `spawn` that records its arguments and returns children with pid 500.
 * `beforeReturn` is delivered as soon as the manager listens on stdout.
 */
function fakeSpawn(options: { beforeReturn?: string } = {}): Fake {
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
					if (options.beforeReturn !== undefined) cb(Buffer.from(options.beforeReturn));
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

/** What one test may vary about the readiness wait. */
type ReadyOptions = {
	scanProcId?: (procId: string) => Promise<ScanResult>;
	pollIntervalMs?: number;
	readinessTimeoutMs?: number;
	kill?: (pid: number, signal: NodeJS.Signals) => void;
	/** Called on each `sleep`, after the clock advanced; drives the child. */
	onSleep?: (ms: number) => void;
	beforeReturn?: string;
};

/** A manager wired to fakes, plus the clock and the scan log the test reads. */
function harness(opts: ReadyOptions = {}) {
	const fake = fakeSpawn({ beforeReturn: opts.beforeReturn });
	const dir = logDir();
	const kills: KillCall[] = [];
	const scans: string[] = [];
	const slept: number[] = [];
	let clock = 1000;

	const scanProcId = async (procId: string): Promise<ScanResult> => {
		scans.push(procId);
		return opts.scanProcId?.(procId) ?? undefined;
	};
	const sleep = async (ms: number): Promise<void> => {
		clock += ms;
		slept.push(ms);
		opts.onSleep?.(ms);
	};

	const manager = new ProcessManager({
		sessionId: "s1",
		logDir: dir,
		maxProcesses: 4,
		spawn: fake.spawn,
		now: () => clock,
		sleep,
		kill: opts.kill ?? ((pid, signal) => kills.push([pid, signal])),
		scanProcId: opts.scanProcId === undefined ? undefined : scanProcId,
		pollIntervalMs: opts.pollIntervalMs,
		readinessTimeoutMs: opts.readinessTimeoutMs,
	});

	return { fake, dir, manager, kills, scans, slept, now: () => clock };
}

test("becomes ready when a listener with this PI_PROC_ID appears", async () => {
	// The scanner sees nothing on the first poll and the listener on the second,
	// which is what a dev server starting up looks like from the outside.
	let calls = 0;
	const h = harness({ scanProcId: async () => (++calls >= 2 ? { ports: [3000] } : undefined) });

	const { proc } = await h.manager.start({ name: "web", command: "npm run dev", cwd: "/p/app", timeoutSeconds: 10 });

	assert.equal(proc.readiness, "ready");
	assert.deepEqual(proc.ports, [3000]);
	assert.deepEqual(proc.urls, ["http://localhost:3000"]);
	assert.equal(proc.status, "running");
	assert.deepEqual(h.scans, ["s1/proc_1", "s1/proc_1"], "the scanner is asked about the PI_PROC_ID identity");
	assert.deepEqual(h.slept, [250], "one poll interval between the two scans");
	assert.equal(h.kills.length, 0);
	assert.equal(h.now(), 1250);
	assert.equal(h.manager.runningCount, 1);
});

test("timeoutSeconds 0 returns immediately with pending", async () => {
	const h = harness({ scanProcId: async () => ({ ports: [3000] }) });

	const { proc, output } = await h.manager.start({
		name: "web",
		command: "npm run dev",
		cwd: "/p/app",
		timeoutSeconds: 0,
	});

	assert.equal(proc.readiness, "pending");
	assert.deepEqual(proc.ports, []);
	assert.deepEqual(proc.urls, []);
	assert.deepEqual(h.scans, [], "no wait means no scan");
	assert.deepEqual(h.slept, []);
	assert.equal(output, "");
	assert.equal(h.manager.runningCount, 1);
});

test("a healthy non-listening process ends as unknown, not an error", async () => {
	// Nothing ever listens and no output marker is configured: the wait runs to
	// the deadline and reports the truth instead of failing the start.
	const h = harness({ scanProcId: async () => undefined, pollIntervalMs: 100, readinessTimeoutMs: 500 });

	const { proc } = await h.manager.start({ name: "worker", command: "npm run worker", cwd: "/p/app", timeoutSeconds: 10 });

	assert.equal(proc.readiness, "unknown");
	assert.equal(proc.status, "running", "unknown is not a failure");
	assert.deepEqual(proc.urls, []);
	assert.equal(h.now(), 1500, "the 500ms readiness timeout caps the 10s start timeout");
	assert.equal(h.scans.length, 6, "one scan per poll, the deadline included");
	assert.equal(h.kills.length, 0);
	assert.equal(h.manager.runningCount, 1);
	assert.deepEqual(h.manager.list().map((p) => p.id), ["proc_1"]);
});

test("waitForOutput wins without any listener", async () => {
	// The marker is already in the output when the child is adopted, so the
	// scanner is never asked and no port is invented.
	const h = harness({ scanProcId: async () => undefined, beforeReturn: "server ready\n" });

	const { proc, output } = await h.manager.start({
		name: "web",
		command: "npm run dev",
		cwd: "/p/app",
		timeoutSeconds: 10,
		waitForOutput: "ready",
	});

	assert.equal(proc.readiness, "ready");
	assert.deepEqual(proc.ports, [], "output says nothing about ports");
	assert.deepEqual(proc.urls, []);
	assert.deepEqual(h.scans, []);
	assert.deepEqual(h.slept, []);
	assert.equal(output, "server ready", "output is read at return time");
});

test("ports are sorted and deduped and output written during the wait is returned", async () => {
	let calls = 0;
	const h = harness({
		beforeReturn: "booting\n",
		scanProcId: async () => (++calls >= 2 ? { ports: [3000, 80, 3000] } : undefined),
		// Output that arrives while the wait polls is part of the initial output.
		onSleep: () => h.fake.stdout(0, "listening on 80 and 3000\n"),
	});

	const { proc, output } = await h.manager.start({ name: "web", command: "npm run dev", cwd: "/p/app", timeoutSeconds: 5 });

	assert.equal(proc.readiness, "ready");
	assert.deepEqual(proc.ports, [80, 3000]);
	assert.deepEqual(proc.urls, ["http://localhost:80", "http://localhost:3000"]);
	assert.equal(output, "booting\nlistening on 80 and 3000", "output is read when the wait returns");
});

test("without a scanner or a marker the start does not wait at all", async () => {
	// Nothing can change the verdict, so the wait ends at once as `unknown`
	// instead of sleeping out the caller's timeout for the same answer.
	const h = harness();

	const { proc } = await h.manager.start({ name: "worker", command: "npm run worker", cwd: "/p/app" });

	assert.equal(proc.readiness, "unknown");
	assert.equal(proc.status, "running");
	assert.deepEqual(h.slept, []);
	assert.equal(h.now(), 1000, "no time is spent on a verdict that cannot change");
	assert.equal(h.manager.runningCount, 1);
});

test("timeoutSeconds is clamped to 120 seconds before the readiness cap", async () => {
	// An oversized timeout must not stretch the wait (nor overflow the deadline):
	// 5000 seconds is what the schema cannot enforce on its own. Both starts run
	// against a readiness timeout far above the clamp, so only the clamp decides
	// how long they wait, and they must wait exactly as long as 120 seconds does.
	const huge = harness({ scanProcId: async () => undefined, pollIntervalMs: 5_000, readinessTimeoutMs: 1_000_000 });
	const exact = harness({ scanProcId: async () => undefined, pollIntervalMs: 5_000, readinessTimeoutMs: 1_000_000 });

	const clamped = await huge.manager.start({ name: "web", command: "npm run dev", cwd: "/p/app", timeoutSeconds: 5_000 });
	const reference = await exact.manager.start({ name: "web", command: "npm run dev", cwd: "/p/app", timeoutSeconds: 120 });

	assert.equal(clamped.proc.readiness, "unknown");
	assert.equal(huge.now(), 121_000, "the wait ends at the 120 s clamp, not at 5000 s");
	assert.equal(huge.now(), exact.now(), "5000 s waits exactly as long as 120 s");
	assert.equal(huge.scans.length, exact.scans.length);
	assert.equal(reference.proc.readiness, "unknown");
	assert.equal(huge.kills.length, 0, "a timeout is not a failure");
});

test("a process that exits during the wait ends as unknown", async () => {
	let exited = false;
	const h = harness({
		scanProcId: async () => undefined,
		// The child dies on the first poll interval, before any listener exists.
		onSleep: () => {
			if (exited) return;
			exited = true;
			h.fake.exit(0, 0);
		},
	});

	const { proc } = await h.manager.start({ name: "web", command: "npm run dev", cwd: "/p/app", timeoutSeconds: 10 });

	assert.equal(proc.readiness, "unknown");
	assert.equal(proc.status, "exited");
	assert.deepEqual(h.slept, [250], "an exited process ends the wait at the next poll");
});

test("a scanner failure is not a start failure", async () => {
	// Readiness detection is best effort: a broken `lsof` must not fail a start
	// that already produced a healthy child. A zero readiness timeout ends the
	// wait at the first check, so one scan is the whole test.
	const h = harness({
		scanProcId: async () => {
			throw new Error("scan failed");
		},
		readinessTimeoutMs: 0,
	});

	const { proc } = await h.manager.start({ name: "web", command: "npm run dev", cwd: "/p/app" });

	assert.equal(proc.readiness, "unknown");
	assert.equal(proc.status, "running");
	assert.equal(h.manager.runningCount, 1);
	assert.deepEqual(h.scans, ["s1/proc_1"], "the scanner was asked once");
});

test("abort during the wait kills the process group and rejects", async () => {
	const controller = new AbortController();
	let polls = 0;
	// The child prints once, then the wait is aborted during the first poll.
	const h = harness({
		beforeReturn: "starting\n",
		scanProcId: async () => undefined,
		pollIntervalMs: 250,
		readinessTimeoutMs: 10_000,
		onSleep: () => {
			polls += 1;
			controller.abort();
		},
	});

	await assert.rejects(
		h.manager.start({
			name: "web",
			command: "npm run dev",
			cwd: "/p/app",
			timeoutSeconds: 10,
			signal: controller.signal,
		}),
		/aborted/i,
	);

	assert.equal(polls, 1, "the abort arrives during the first poll");
	assert.deepEqual(h.kills, [[-500, "SIGTERM"]], "the whole process group is signalled");
	assert.deepEqual(h.manager.list(), [], "an aborted process is never listed");
	assert.equal(h.manager.runningCount, 0);
	assert.equal(existsSync(join(h.dir, "proc_1.log")), false, "the log is rolled back");
	assert.equal(existsSync(join(h.dir, "proc_1.json")), false, "the metadata file is rolled back");
	assert.deepEqual(getEventListeners(controller.signal, "abort"), [], "the abort listener is removed");
});
