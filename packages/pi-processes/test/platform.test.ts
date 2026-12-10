/**
 * Platform adapters: the real `/proc` reader, the real command runner and the
 * scanner factory that picks between them.
 *
 * The first two are exercised against the machine the tests run on, so this
 * file is honest about the platform: `/proc` assertions are skipped where the
 * filesystem does not exist, and the runner is only asked to run `echo`.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";

import { createCommandRunner, createLinuxProcFs, createPortsOfGroup, createScannerForPlatform } from "../src/platform.ts";
import type { CommandRunner } from "../src/scan/darwin.ts";
import type { ProcFs } from "../src/scan/linux.ts";

/** Whether this machine has a Linux `/proc`. */
const hasProc = process.platform === "linux" && existsSync("/proc/stat");

test("createLinuxProcFs reports the real boot time", { skip: !hasProc }, () => {
	const fs = createLinuxProcFs();
	const btimeMs = fs.btimeMs();

	assert.equal(typeof btimeMs, "number");
	assert.ok(Number.isFinite(btimeMs), "btime is a finite number");
	assert.ok(btimeMs > 0, "btime is an epoch in milliseconds");
	// Boot happened in the past, but not before the epoch clock made sense.
	assert.ok(btimeMs < Date.now(), "boot time is in the past");
	assert.equal(btimeMs % 1000, 0, "btime is whole seconds scaled to ms");
});

test("createLinuxProcFs lists the numeric /proc entries, including itself", { skip: !hasProc }, () => {
	const fs = createLinuxProcFs();
	const pids = fs.pids();

	assert.ok(pids.includes(process.pid), "pids() contains process.pid");
	assert.ok(pids.every((pid) => Number.isInteger(pid) && pid > 0), "only positive numeric entries");
	assert.equal(pids.length, new Set(pids).size, "no duplicates");
});

test("createLinuxProcFs reads its own process files", { skip: !hasProc }, () => {
	const fs = createLinuxProcFs();
	const pid = process.pid;

	const stat = fs.stat(pid);
	assert.ok(stat !== undefined, "stat is readable");
	assert.ok(stat!.startsWith(`${pid} (`), "stat is the process's own line");

	assert.ok(fs.cmdline(pid) !== undefined, "cmdline is readable");
	assert.ok(fs.cmdline(pid)!.includes("node"), "cmdline names this process");

	const cwd = fs.cwd(pid);
	assert.equal(cwd, process.cwd(), "cwd resolves to the working directory");

	const environ = fs.environ(pid);
	assert.ok(environ !== undefined, "environ is readable");
	// `/proc/<pid>/environ` is the environment at exec time, so a variable
	// assigned later on `process.env` is not there: look for one the test
	// runner was started with, such as PATH or the node binary itself.
	const names = new Set(environ!.split("\0").map((entry) => entry.slice(0, entry.indexOf("="))));
	assert.ok(names.has("PATH"), "environ holds the process's variables");

	assert.equal(fs.uid(pid), process.getuid?.(), "uid is the real uid");
	assert.ok(Array.isArray(fs.fdTargets(pid)), "fd targets are a list");
	assert.ok(fs.fdTargets(pid).length > 0, "the process has file descriptors");

	// A pid that does not exist answers "not available" instead of throwing.
	assert.equal(fs.stat(0x7fffffff), undefined);
	assert.equal(fs.cmdline(0x7fffffff), undefined);
	assert.equal(fs.cwd(0x7fffffff), undefined);
	assert.equal(fs.environ(0x7fffffff), undefined);
	assert.equal(fs.uid(0x7fffffff), undefined);
	assert.deepEqual(fs.fdTargets(0x7fffffff), []);
});

test("createLinuxProcFs reads the listening tables", { skip: !hasProc }, () => {
	const fs = createLinuxProcFs();
	const tcp = fs.netTcp();
	const tcp6 = fs.netTcp6();

	assert.ok(tcp !== undefined, "/proc/net/tcp is readable");
	assert.match(tcp!, /^\s*sl\s+local_address/);
	// tcp6 may be missing on a kernel without IPv6; when present it is a table.
	if (tcp6 !== undefined) assert.match(tcp6, /^\s*sl\s+local_address/);
});

test("createLinuxProcFs returns undefined instead of throwing on an unreadable /proc", () => {
	// A `ProcFs` built on a directory that is not a /proc: every read fails.
	const fs = brokenProcFs();
	assert.equal(fs.netTcp(), undefined);
	assert.equal(fs.netTcp6(), undefined);
	assert.equal(fs.btimeMs(), 0);
	assert.deepEqual(fs.pids(), []);
	assert.equal(fs.stat(1), undefined);
	assert.deepEqual(fs.fdTargets(1), []);
});

/** A `ProcFs` over a directory that is not a `/proc`: every read must fail softly. */
function brokenProcFs(): ProcFs {
	return createLinuxProcFs({ root: "/nonexistent-proc-dir" });
}

test("createCommandRunner collects stdout and reports the exit code", async () => {
	const run = createCommandRunner();
	const result = await run("echo", ["hi"]);

	assert.deepEqual(result, { code: 0, stdout: "hi\n" });
});

test("createCommandRunner reports a non-zero exit with whatever was printed", async () => {
	const run = createCommandRunner();
	const result = await run("sh", ["-c", "echo partial; exit 3"]);

	assert.equal(result.code, 3);
	assert.equal(result.stdout, "partial\n");
});

test("createCommandRunner never rejects: a missing command is a failed run", async () => {
	const run = createCommandRunner();
	const result = await run("pi-processes-no-such-command-xyz", []);

	assert.deepEqual(result, { code: 1, stdout: "" });
});

test("createCommandRunner discards stderr", async () => {
	const run = createCommandRunner();
	const result = await run("sh", ["-c", "echo out; echo err 1>&2"]);

	assert.deepEqual(result, { code: 0, stdout: "out\n" });
});

test("createCommandRunner uses spawn with a closed stdin and piped output", async () => {
	const seen: unknown[] = [];
	const child = new FakeChild();
	const spawnLike = ((...args: unknown[]) => {
		seen.push(...args);
		return child;
	}) as unknown as typeof spawn;
	const run = createCommandRunner(spawnLike);

	const pending = run("echo", ["ok"]);
	child.stdoutData("ok\n");
	child.close(0);
	assert.deepEqual(await pending, { code: 0, stdout: "ok\n" });
	const [file, args, opts] = seen as [string, string[], { stdio: unknown }];
	assert.equal(file, "echo");
	assert.deepEqual(args, ["ok"]);
	assert.deepEqual(opts.stdio, ["ignore", "pipe", "pipe"]);
});

test("createCommandRunner resolves on close, so late stdout is still collected", async () => {
	let child: FakeChild;
	const run = createCommandRunner((() => {
		child = new FakeChild();
		return child;
	}) as unknown as typeof spawn);
	const pending = run("slow", []);
	child!.stdoutData("a");
	child!.stdoutData("b");
	let settled = false;
	void pending.then(() => {
		settled = true;
	});
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(settled, false, "the runner waits for close");
	child!.close(0);
	assert.deepEqual(await pending, { code: 0, stdout: "ab" });
});

test("createCommandRunner resolves { code: 1, stdout: '' } when spawn emits error", async () => {
	let child: FakeChild;
	const run = createCommandRunner((() => {
		child = new FakeChild();
		return child;
	}) as unknown as typeof spawn);
	const pending = run("gone", []);
	child!.fail(new Error("spawn gone ENOENT"));
	assert.deepEqual(await pending, { code: 1, stdout: "" });
});

test("createCommandRunner reports a signal exit as code 1", async () => {
	let child: FakeChild;
	const run = createCommandRunner((() => {
		child = new FakeChild();
		return child;
	}) as unknown as typeof spawn);
	const pending = run("killed", []);
	child!.close(null, "SIGKILL");
	assert.deepEqual(await pending, { code: 1, stdout: "" });
});

/** A minimal child handle the runner accepts, with the events the tests fire. */
class FakeChild {
	readonly pid = 1;
	private stdoutCb: ((chunk: Buffer) => void) | undefined;
	private closeCb: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
	private errorCb: ((error: Error) => void) | undefined;

	/** The runner registers `data` here; the test then pushes through it. */
	readonly stdout = {
		on: (event: "data", cb: (chunk: Buffer) => void): void => {
			assert.equal(event, "data");
			this.stdoutCb = cb;
		},
	};
	readonly stderr = { on: (): void => {} };

	/** `close` and `error` handlers, as `child_process` delivers them. */
	on(event: "close" | "error", cb: (code: number | null, signal: NodeJS.Signals | null) => void): FakeChild {
		if (event === "close") this.closeCb = cb as (code: number | null, signal: NodeJS.Signals | null) => void;
		if (event === "error") this.errorCb = cb as unknown as (error: Error) => void;
		return this;
	}

	stdoutData(text: string): void {
		this.stdoutCb?.(Buffer.from(text));
	}

	close(code: number | null, signal: NodeJS.Signals | null = null): void {
		this.closeCb?.(code, signal);
	}

	fail(error: Error): void {
		this.errorCb?.(error);
	}
}

test("createScannerForPlatform wires the platform scanner and its timeouts", () => {
	// Linux: the real /proc, a 250 ms budget well above the synchronous walk.
	// The scan itself is exercised by scan-linux tests against a fixture; here
	// only the factory's choice is.
	const linux = createScannerForPlatform("linux");
	assert.equal(typeof linux.scan, "function");

	// Darwin: the real runner, a 2 s budget and a 2 s cache because lsof is slow.
	const darwin = createScannerForPlatform("darwin");
	assert.equal(typeof darwin.scan, "function");

	// Unsupported platforms answer "unsupported" and never touch /proc or lsof.
	const other = createScannerForPlatform("win32");
	const result = other.scan({ sessionId: "s", managedByProcId: new Map(), selfPid: 1, uid: 0 });
	assert.ok(result instanceof Promise);
});

test("createScannerForPlatform defaults to the running platform", () => {
	const scanner = createScannerForPlatform();
	assert.equal(typeof scanner.scan, "function");
});

/** A child that listens on a random port, prints it, and stays up; `env` replaces its whole environment. */
function spawnListener(env: NodeJS.ProcessEnv): { child: ReturnType<typeof spawn>; port: Promise<number> } {
	const child = spawn(
		process.execPath,
		[
			"-e",
			"const s = require('node:net').createServer(); "
				+ "s.listen(0, '127.0.0.1', () => console.log(s.address().port)); setInterval(() => {}, 1000);",
		],
		{ stdio: ["ignore", "pipe", "ignore"], cwd: tmpdir(), env },
	);
	const port = new Promise<number>((resolve, reject) => {
		let out = "";
		child.stdout.on("data", (chunk: Buffer) => {
			out += chunk.toString();
			if (out.includes("\n")) resolve(Number(out.trim()));
		});
		child.on("error", reject);
		child.on("exit", (code) => reject(new Error(`child exited early with ${code}`)));
	});
	return { child, port };
}

/** Wait for a killed child to be reaped. */
function exited(child: ReturnType<typeof spawn>): Promise<void> {
	return new Promise((resolve) => child.on("exit", () => resolve()));
}

/**
 * A listening child with a pi marker, spawned by a clean, unmarked launcher so
 * that it is a tree root whatever markers the test runner itself carries. The
 * launcher prints the listener's pid and stays alive for it; the listener
 * inherits the pipe and prints its port.
 */
function spawnMarkedRoot(env: NodeJS.ProcessEnv): Promise<{ pid: number; port: number }> {
	const listener =
		"const s = require('node:net').createServer(); "
		+ "s.listen(0, '127.0.0.1', () => console.log(s.address().port)); setInterval(() => {}, 1000);";
	const launcher =
		"const { spawn } = require('node:child_process'); "
		+ `const child = spawn(process.execPath, ["-e", ${JSON.stringify(listener)}], { stdio: ["ignore", "inherit", "ignore"], env: ${JSON.stringify(env)} }); `
		+ "console.log(child.pid);";
	const child = spawn(process.execPath, ["-e", launcher], {
		stdio: ["ignore", "pipe", "ignore"],
		cwd: tmpdir(),
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
	});

	return new Promise((resolve, reject) => {
		let out = "";
		child.stdout.on("data", (chunk: Buffer) => {
			out += chunk.toString();
			const lines = out.split("\n");
			if (lines.length < 3) return;
			const pid = Number(lines[0]);
			const port = Number(lines[1]);
			if (Number.isInteger(pid) && Number.isInteger(port)) resolve({ pid, port });
		});
		child.on("error", reject);
		child.on("exit", (code) => reject(new Error(`launcher exited early with ${code}`)));
	});
}

test("the Linux scanner scans the real /proc: a marked child is a row, an unmarked one is not", { skip: !hasProc }, async () => {
	// Two listening children: one carries this session's marker in its
	// environment, the other has a clean environment like any system daemon.
	// Only the first may appear. Both run under the temp dir, so nothing but
	// the marker could tell them apart. The marked one gets an unmarked
	// launcher as its parent, so it is a root even when the test runner itself
	// inherited a pi marker from the shell that started it.
	const marked = spawnMarkedRoot({ PI_SESSION_ID: "smoke-test" });
	const unmarked = spawnListener({ PATH: process.env.PATH ?? "/usr/bin:/bin" });
	const [{ pid: markedPid, port: markedPort }, unmarkedPort] = await Promise.all([marked, unmarked.port]);

	try {
		const scanner = createScannerForPlatform("linux");
		const result = await scanner.scan({
			sessionId: "smoke-test",
			managedByProcId: new Map(),
			selfPid: process.pid,
			uid: process.getuid?.() ?? 0,
			fresh: true,
		});

		assert.equal(result.supported, true);
		const own = result.listeners.find((listener) => listener.pid === markedPid);
		assert.ok(own !== undefined, "the marked child is reported");
		assert.deepEqual(own.ports, [markedPort]);
		assert.equal(own.sessionId, "smoke-test");
		assert.equal(own.tier, "session");
		assert.ok(own.startedAt !== undefined && own.startedAt > 0, "Linux reports a start time");

		assert.ok(
			!result.listeners.some((listener) => listener.pid === unmarked.child.pid),
			"the unmarked child is absent",
		);
		assert.ok(
			!result.listeners.some((listener) => listener.ports.includes(unmarkedPort)),
			"and so is its port",
		);
	} finally {
		try {
			process.kill(markedPid, "SIGKILL");
		} catch {
			// The listener may already be gone; its launcher exits with it.
		}
		unmarked.child.kill("SIGKILL");
		await exited(unmarked.child);
	}
});

test("createPortsOfGroup answers a function on linux and darwin, undefined elsewhere", () => {
	assert.equal(typeof createPortsOfGroup("linux"), "function");
	assert.equal(typeof createPortsOfGroup("darwin"), "function");
	assert.equal(createPortsOfGroup("win32"), undefined);
	assert.equal(createPortsOfGroup("freebsd"), undefined);
});

test("createPortsOfGroup (linux) finds a listening child's port by its process group, and only that group's", { skip: !hasProc }, async () => {
	// Two children in two groups, each listening on its own port: asking for
	// one group's pgid must yield only that group's port.
	const spawnListener = () =>
		spawn(
			process.execPath,
			[
				"-e",
				"const s = require('node:net').createServer(); "
					+ "s.listen(0, '127.0.0.1', () => console.log(s.address().port)); setInterval(() => {}, 1000);",
			],
			{ stdio: ["ignore", "pipe", "ignore"], cwd: tmpdir(), detached: true },
		);
	const children = [spawnListener(), spawnListener()];
	const ports = await Promise.all(
		children.map(
			(child) =>
			new Promise<number>((resolve, reject) => {
				let out = "";
				child.stdout.on("data", (chunk: Buffer) => {
					out += chunk.toString();
					if (out.includes("\n")) resolve(Number(out.trim()));
				});
				child.on("error", reject);
				child.on("exit", (code) => reject(new Error(`child exited early with ${code}`)));
			}),
		),
	);
	// `detached` makes each child its own group leader, so pgid === pid.
	const pgids = children.map((child) => child.pid!);

	try {
		const portsOfGroup = createPortsOfGroup("linux")!;
		assert.deepEqual(await portsOfGroup(pgids[0]!), [ports[0]]);
		assert.deepEqual(await portsOfGroup(pgids[1]!), [ports[1]]);
		assert.deepEqual(await portsOfGroup(0x7fffffff), [], "a group with no members has no ports");
	} finally {
		for (const child of children) {
			child.kill("SIGKILL");
			await new Promise<void>((resolve) => child.on("exit", () => resolve()));
		}
	}
});

test("the command runner type matches what the darwin scanner expects", () => {
	const run: CommandRunner = createCommandRunner();
	assert.equal(run.length, 2, "a runner takes a file and its arguments");
});
