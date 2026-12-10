import assert from "node:assert/strict";
import { test } from "node:test";

import { type ProcFs, scanLinux } from "../src/scan/linux.ts";

/** Boot time the fixture reports, in epoch milliseconds. */
const BTIME_MS = 1_000_000;
/** `starttime` of the scaled fixture process, in ticks since boot. */
const STAT_TICKS = 500;
/** `BTIME_MS` plus `STAT_TICKS` at the default 100 Hz → the expected start. */
const STARTED_AT = 1_005_000;

/** Render a `/proc/net/tcp` table for the given listening sockets. */
function table(sockets: readonly { port: number; inode: string; uid?: number }[]): string {
	const header =
		"  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
	const rows = sockets.map(({ port, inode, uid = 1000 }, index) => {
		const hexPort = port.toString(16).toUpperCase().padStart(4, "0");
		return `   ${index}: 00000000:${hexPort} 00000000:0000 0A 00000000:00000000 00:00000000 00000000 ${uid} 0 ${inode} 1 0000000000000000 100 0 0 10 0`;
	});
	return [header, ...rows, ""].join("\n");
}

/** Render a `/proc/<pid>/stat` line whose 22nd field is `startTicks`. */
function statLine(pid: number, startTicks: number, ppid = 1): string {
	const afterComm = `S ${ppid} ${pid} ${pid} 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 ${startTicks} 6789 1234`;
	return `${pid} (node) ${afterComm}`;
}

/** What the fixture filesystem contains; every field can be overridden per test. */
type Fixture = {
	netTcp: string | undefined;
	netTcp6: string | undefined;
	pids: number[];
	/** A map value of `Error` makes `fdTargets` throw for that pid. */
	fds: Record<number, string[] | Error>;
	stats: Record<number, string | undefined>;
	cmdlines: Record<number, string | undefined>;
	cwds: Record<number, string | undefined>;
	environs: Record<number, string | undefined>;
	uids: Record<number, number | undefined>;
};

/** The baseline: the marked pid 42 owns the two listening sockets on ports 3000 and 3001. */
function fixture(overrides: Partial<Fixture> = {}): Fixture {
	return {
		netTcp: table([
			{ port: 3000, inode: "100" },
			{ port: 3001, inode: "101" },
		]),
		netTcp6: "",
		pids: [42],
		fds: { 42: ["/dev/null", "socket:[100]", "socket:[101]"] },
		stats: { 42: statLine(42, STAT_TICKS) },
		cmdlines: { 42: "node\0server.js\0--port\0" },
		cwds: { 42: "/home/sion/project" },
		environs: { 42: "PATH=/usr/bin\0PI_SESSION_ID=s1\0PI_PROC_ID=s1/proc_1\0" },
		uids: { 42: 1000 },
		...overrides,
	};
}

/** The baseline fixture with one more pid marked: `environ` is added, not replaced. */
function withMarked(overrides: Partial<Fixture>, pid: number, environ: string): Fixture {
	return { ...fixture(overrides), environs: { ...fixture().environs, [pid]: environ } };
}

/** Calls recorded by the fake `ProcFs`, so tests can assert what was not read. */
type Calls = {
	btime: number;
	netTcp: number;
	fdTargets: number[];
	stat: number[];
	cmdline: number[];
	cwd: number[];
	environ: number[];
	uid: number[];
};

function fakeFs(fixture: Fixture): { fs: ProcFs; calls: Calls } {
	const calls: Calls = {
		btime: 0,
		netTcp: 0,
		fdTargets: [],
		stat: [],
		cmdline: [],
		cwd: [],
		environ: [],
		uid: [],
	};

	const fs: ProcFs = {
		netTcp: () => {
			calls.netTcp += 1;
			return fixture.netTcp;
		},
		netTcp6: () => fixture.netTcp6,
		pids: () => fixture.pids,
		fdTargets: (pid) => {
			calls.fdTargets.push(pid);
			const value = fixture.fds[pid];
			if (value instanceof Error) throw value;
			return value ?? [];
		},
		stat: (pid) => {
			calls.stat.push(pid);
			return fixture.stats[pid];
		},
		cmdline: (pid) => {
			calls.cmdline.push(pid);
			return fixture.cmdlines[pid];
		},
		cwd: (pid) => {
			calls.cwd.push(pid);
			return fixture.cwds[pid];
		},
		environ: (pid) => {
			calls.environ.push(pid);
			return fixture.environs[pid];
		},
		uid: (pid) => {
			calls.uid.push(pid);
			return fixture.uids[pid];
		},
		btimeMs: () => {
			calls.btime += 1;
			return BTIME_MS;
		},
	};

	return { fs, calls };
}

test("scanLinux turns a marked, listening pid into one RawListener", () => {
	const { fs } = fakeFs(fixture());

	assert.deepEqual(scanLinux(fs), [
		{
			pid: 42,
			ppid: 1,
			pgid: 42,
			ports: [3000, 3001],
			children: 0,
			cmdline: "node server.js --port",
			cwd: "/home/sion/project",
			startedAt: STARTED_AT,
			uid: 1000,
			sessionId: "s1",
			procId: "s1/proc_1",
		},
	]);
});

test("a marked tree keeps every marked pid, each with its own ports and a descendant count", () => {
	// A marked bash (A, 10) started two marked children (B, 11 and C, 12) and
	// one unmarked child (13). Every marked pid stays a row: A is badged with
	// its two descendants while B, C and the independent root E (20) carry
	// none, and the sockets stay with the process that owns them.
	const { fs } = fakeFs({
		netTcp: table([
			{ port: 3000, inode: "102" },
			{ port: 8080, inode: "200" },
		]),
		netTcp6: "",
		pids: [10, 11, 12, 13, 20],
		fds: { 10: ["/dev/null"], 11: [], 12: ["socket:[102]"], 13: ["socket:[102]"], 20: ["socket:[200]"] },
		stats: {
			10: statLine(10, STAT_TICKS, 1),
			11: statLine(11, STAT_TICKS + 1, 10),
			12: statLine(12, STAT_TICKS + 2, 10),
			13: statLine(13, STAT_TICKS + 3, 10),
			20: statLine(20, STAT_TICKS + 4, 1),
		},
		cmdlines: {
			10: "bash\0-c\0make\0",
			11: "node\0worker.js\0",
			12: "node\0server.js\0",
			13: "other\0",
			20: "node\0admin.js\0",
		},
		cwds: { 10: "/p/app", 11: "/p/app", 12: "/p/app", 13: "/p/app", 20: "/p/other" },
		environs: {
			10: "PI_SESSION_ID=s1\0",
			11: "PI_SESSION_ID=s1\0",
			12: "PI_SESSION_ID=s1\0",
			13: "PATH=/usr/bin\0",
			20: "PI_SESSION_ID=s2\0",
		},
		uids: { 10: 1000, 11: 1000, 12: 1000, 13: 1000, 20: 1000 },
	});

	const listeners = scanLinux(fs);
	assert.deepEqual(
		listeners.map((listener) => [listener.pid, listener.ppid, listener.ports, listener.children]),
		[
			[10, 1, [], 2],
			[11, 10, [], 0],
			[12, 10, [3000], 0],
			[20, 1, [8080], 0],
		],
	);
	assert.deepEqual(listeners[0], {
		pid: 10,
		ppid: 1,
		pgid: 10,
		ports: [],
		children: 2,
		cmdline: "bash -c make",
		cwd: "/p/app",
		startedAt: STARTED_AT,
		uid: 1000,
		sessionId: "s1",
		procId: undefined,
	});
	assert.ok(!listeners.some((listener) => listener.pid === 13), "an unmarked process is never a row");
});

test("a marked pid with an unmarked parent, or a parent the scan did not collect, is a root of its own", () => {
	// 30's ppid is init, an unmarked process; 39 is not in the marked set (its
	// stat could not be read), so 40 has no collected parent either. Neither is
	// a descendant of the other, so both report zero children.
	const { fs } = fakeFs({
		netTcp: table([
			{ port: 3001, inode: "30" },
			{ port: 3002, inode: "40" },
		]),
		netTcp6: "",
		pids: [30, 40],
		fds: { 30: ["socket:[30]"], 40: ["socket:[40]"] },
		stats: { 30: statLine(30, STAT_TICKS, 1), 40: statLine(40, STAT_TICKS + 1, 39) },
		cmdlines: { 30: "node\0a.js\0", 40: "node\0b.js\0" },
		cwds: { 30: "/p/a", 40: "/p/b" },
		environs: { 30: "PI_SESSION_ID=s1\0", 40: "PI_SESSION_ID=s1\0" },
		uids: { 30: 1000, 40: 1000 },
	});

	assert.deepEqual(
		scanLinux(fs).map((listener) => [listener.pid, listener.ppid, listener.ports, listener.children]),
		[
			[30, 1, [3001], 0],
			[40, 39, [3002], 0],
		],
	);
});

test("an unmarked process with a listening port is absent, and nothing but its environ is read", () => {
	// The system's sshd on :22: a socket in the table, a pid that owns it, and
	// no marker in its environment. It must not become a row, and the scan must
	// not pay for its stat, fd, cmdline, cwd or uid to find that out.
	const { fs, calls } = fakeFs(
		fixture({
			netTcp: table([{ port: 3000, inode: "100" }, { port: 22, inode: "102", uid: 0 }]),
			pids: [42, 1],
			fds: { 42: ["socket:[100]"], 1: ["socket:[102]"] },
			stats: { 42: statLine(42, STAT_TICKS), 1: statLine(1, 1) },
			cmdlines: { 42: "node\0server.js\0", 1: "sshd\0/usr/sbin/sshd\0-D\0" },
			cwds: { 42: "/home/sion/project", 1: "/" },
			environs: { 42: "PI_SESSION_ID=s1\0PI_PROC_ID=s1/proc_1\0", 1: "PATH=/usr/sbin\0LANG=C\0" },
			uids: { 42: 1000, 1: 0 },
		}),
	);

	const listeners = scanLinux(fs);
	assert.deepEqual(
		listeners.map((listener) => listener.pid),
		[42],
		"only the marked pid is a row",
	);
	assert.ok(!listeners.some((listener) => listener.ports.includes(22)), "the sshd port is nowhere in the result");
	assert.deepEqual(calls.environ, [1, 42], "every pid's environ is read, in pid order");
	assert.deepEqual(calls.stat, [42], "the unmarked pid is never asked for its stat");
	assert.deepEqual(calls.fdTargets, [42], "nor its fd directory");
	assert.deepEqual(calls.cmdline, [42]);
	assert.deepEqual(calls.cwd, [42]);
	assert.deepEqual(calls.uid, [42]);
});

test("a marked process with no listening port is present with empty ports", () => {
	// A worker or a watcher that pi started: no socket, still a process the
	// user wants to see, and still stoppable.
	const { fs } = fakeFs(
		withMarked(
			{
				pids: [42, 43],
				fds: { 42: ["socket:[100]", "socket:[101]"], 43: ["/dev/null", "pipe:[7]", "socket:[999]"] },
				stats: { 42: statLine(42, STAT_TICKS), 43: statLine(43, STAT_TICKS + 1) },
				cmdlines: { 43: "node\0worker.js\0" },
				cwds: { 43: "/home/sion/project" },
				uids: { 43: 1000 },
			},
			43,
			"PI_SESSION_ID=s1\0",
		),
	);

	const listeners = scanLinux(fs);
	assert.equal(listeners.length, 2);
	const worker = listeners.find((listener) => listener.pid === 43);
	assert.deepEqual(worker, {
		pid: 43,
		ppid: 1,
		pgid: 43,
		ports: [],
		children: 0,
		cmdline: "node worker.js",
		cwd: "/home/sion/project",
		startedAt: STARTED_AT + 10,
		uid: 1000,
		sessionId: "s1",
		procId: undefined,
	});
});

test("a marked pid whose fd directory cannot be read is reported without ports", () => {
	// The marker was readable, so the process is known to be pi's; only its
	// sockets are hidden (a dumpable flag, an LSM). Reported with no ports.
	const { fs } = fakeFs(
		fixture({
			fds: { 42: new Error("EACCES: permission denied") },
		}),
	);

	const [listener] = scanLinux(fs);
	assert.equal(listener?.pid, 42);
	assert.deepEqual(listener?.ports, []);
	assert.equal(listener?.cmdline, "node server.js --port");
});

test("scanLinux keeps a marked process whose cwd cannot be read", () => {
	const { fs } = fakeFs(fixture({ cwds: { 42: undefined } }));

	const [listener] = scanLinux(fs);
	assert.equal(listener?.pid, 42);
	assert.equal(listener?.cwd, undefined);
});

test("scanLinux keeps every marked process when the tcp tables are unavailable", () => {
	// No port information at all is no reason to hide the processes: the rows
	// are the processes, and the ports are an attribute that may be missing.
	const { fs } = fakeFs(fixture({ netTcp: undefined, netTcp6: undefined }));

	const [listener] = scanLinux(fs);
	assert.equal(listener?.pid, 42);
	assert.deepEqual(listener?.ports, []);
});

test("scanLinux reads the tcp tables once per scan", () => {
	const { fs, calls } = fakeFs(
		withMarked(
			{
				pids: [42, 43],
				fds: { 42: ["socket:[100]"], 43: ["socket:[101]"] },
				stats: { 42: statLine(42, STAT_TICKS), 43: statLine(43, STAT_TICKS) },
			},
			43,
			"PI_SESSION_ID=s2\0",
		),
	);

	assert.equal(scanLinux(fs).length, 2);
	assert.equal(calls.netTcp, 1);
});

test("scanLinux merges ports from the IPv4 and IPv6 tables", () => {
	const { fs } = fakeFs(
		fixture({
			netTcp: table([{ port: 3001, inode: "100" }]),
			netTcp6: table([
				{ port: 3000, inode: "200" },
				{ port: 3001, inode: "100" },
			]),
			fds: { 42: ["socket:[100]", "socket:[200]"] },
		}),
	);

	const [listener] = scanLinux(fs);
	assert.deepEqual(listener?.ports, [3000, 3001]);
});

test("scanLinux skips a marked pid whose stat cannot be read", () => {
	const { fs } = fakeFs(fixture({ stats: { 42: undefined } }));

	assert.deepEqual(scanLinux(fs), [], "no pgid or start time means no identity, so no row");
});

test("scanLinux skips a marked pid whose stat has no usable start time", () => {
	const { fs } = fakeFs(fixture({ stats: { 42: "42 (node) S 1 42 42" } }));

	assert.deepEqual(scanLinux(fs), []);
});

test("scanLinux leaves cmdline empty and uid undefined when unreadable", () => {
	const { fs } = fakeFs(
		fixture({
			cmdlines: { 42: undefined },
			uids: { 42: undefined },
		}),
	);

	assert.deepEqual(scanLinux(fs), [
		{
			pid: 42,
			ppid: 1,
			pgid: 42,
			ports: [3000, 3001],
			children: 0,
			cmdline: "",
			cwd: "/home/sion/project",
			startedAt: STARTED_AT,
			uid: undefined,
			sessionId: "s1",
			procId: "s1/proc_1",
		},
	]);
});

test("an unreadable environ is an unmarked process: skipped without a glance", () => {
	// Another user's process: environ is EACCES. It is treated exactly like a
	// process without a marker, which is what an unreadable marker amounts to.
	const { fs, calls } = fakeFs(
		fixture({
			pids: [42, 1000],
			stats: { 42: statLine(42, STAT_TICKS), 1000: statLine(1000, 1) },
			cmdlines: { 42: "node\0server.js\0", 1000: "other\0" },
		}),
	);
	fs.environ = (pid) => {
		calls.environ.push(pid);
		if (pid === 1000) throw new Error("EACCES: permission denied");
		return fixture().environs[pid];
	};

	assert.deepEqual(
		scanLinux(fs).map((listener) => listener.pid),
		[42],
	);
	assert.deepEqual(calls.environ, [42, 1000]);
	assert.deepEqual(calls.stat, [42]);
});

test("scanLinux reads the boot time once per scan", () => {
	const { fs, calls } = fakeFs(
		withMarked(
			{
				pids: [42, 43],
				fds: { 42: ["socket:[100]"], 43: ["socket:[101]"] },
				stats: { 42: statLine(42, STAT_TICKS), 43: statLine(43, STAT_TICKS) },
			},
			43,
			"PI_SESSION_ID=s2\0",
		),
	);

	assert.equal(scanLinux(fs).length, 2);
	assert.equal(calls.btime, 1);
});

test("scanLinux orders listeners by pid ascending, whatever pids() returns", () => {
	const { fs } = fakeFs(
		withMarked(
			{
				pids: [43, 42],
				fds: { 42: ["socket:[100]"], 43: ["socket:[101]"] },
				stats: { 42: statLine(42, STAT_TICKS), 43: statLine(43, STAT_TICKS) },
			},
			43,
			"PI_SESSION_ID=s2\0",
		),
	);

	assert.deepEqual(
		scanLinux(fs).map((listener) => [listener.pid, listener.sessionId]),
		[
			[42, "s1"],
			[43, "s2"],
		],
	);
});

test("an empty process table yields nothing", () => {
	const { fs, calls } = fakeFs(fixture({ pids: [] }));

	assert.deepEqual(scanLinux(fs), []);
	assert.deepEqual(calls.environ, []);
});

test("scanLinux lets a failing tcp table propagate instead of hiding it", () => {
	const { fs } = fakeFs(fixture());
	const broken: ProcFs = {
		...fs,
		netTcp: () => {
			throw new Error("boom");
		},
	};

	assert.throws(() => scanLinux(broken), /boom/);
});
