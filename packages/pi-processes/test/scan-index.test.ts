import assert from "node:assert/strict";
import { test } from "node:test";

import type { CommandRunner } from "../src/scan/darwin.ts";
import { createScanner, type ScanRequest } from "../src/scan/index.ts";
import type { ProcFs } from "../src/scan/linux.ts";

/** Boot time the fixture reports, in epoch milliseconds. */
const BTIME_MS = 1_000_000;
/** `starttime` of the fixture process, in ticks since boot. */
const STAT_TICKS = 500;
/** `BTIME_MS` plus `STAT_TICKS` at the default 100 Hz. */
const STARTED_AT = 1_005_000;

/** The request every test starts from. */
function request(overrides: Partial<ScanRequest> = {}): ScanRequest {
	return {
		sessionId: "s1",
		managedByProcId: new Map(),
		selfPid: 1,
		uid: 1000,
		...overrides,
	};
}

/** Render a `/proc/net/tcp` table holding one listening socket. */
function netTcpTable(): string {
	const header =
		"  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
	const row =
		"   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 100 1 0000000000000000 100 0 0 10 0";
	return [header, row, ""].join("\n");
}

/** Render a `/proc/<pid>/stat` line whose 22nd field is `startTicks`. */
function statLine(pid: number, startTicks: number): string {
	const afterComm = `S 1 ${pid} ${pid} 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 ${startTicks} 6789 1234`;
	return `${pid} (node) ${afterComm}`;
}

/** A fake `/proc` plus the knobs and counters a test needs. */
type Linux = {
	fs: ProcFs;
	/** How many times `netTcp` has been read. */
	calls: number;
	/** When set, reading the tcp table throws instead of returning text. */
	broken: boolean;
};

/** The baseline fixture: pid 42 listens on 3000 and belongs to session `s1`. */
function linuxFixture(): Linux {
	const linux: Linux = { calls: 0, broken: false, fs: undefined as unknown as ProcFs };
	linux.fs = {
		netTcp: () => {
			linux.calls += 1;
			if (linux.broken) throw new Error("EACCES: permission denied");
			return netTcpTable();
		},
		netTcp6: () => "",
		pids: () => [42],
		fdTargets: () => ["/dev/null", "socket:[100]"],
		stat: (pid) => (pid === 42 ? statLine(pid, STAT_TICKS) : undefined),
		cmdline: (pid) => (pid === 42 ? "node\0server.js\0" : undefined),
		cwd: (pid) => (pid === 42 ? "/p/app" : undefined),
		environ: (pid) => (pid === 42 ? "PATH=/usr/bin\0PI_SESSION_ID=s1\0" : undefined),
		uid: (pid) => (pid === 42 ? 1000 : undefined),
		btimeMs: () => BTIME_MS,
	};
	return linux;
}

/** The classified listener the baseline Linux fixture must produce. */
const LISTENER_42 = {
	pid: 42,
	ppid: 1,
	pgid: 42,
	ports: [3000],
	children: 0,
	cmdline: "node server.js",
	cwd: "/p/app",
	startedAt: STARTED_AT,
	uid: 1000,
	sessionId: "s1",
	procId: undefined,
	tier: "session",
	identity: `42:${STARTED_AT}`,
};

/** `lsof -a -p 42 -iTCP -sTCP:LISTEN -Fn` output for pid 42 listening on 3000. */
const LISTEN_OUT = "p42\nn*:3000\n";
/** `lsof -a -p 42 -d cwd -Fn` output. */
const CWD_OUT = "p42\nn/p/app\n";
/** `ps eww -axo pid=,ppid=,pgid=,uid=,etime=,command=` output for the marked pid 42, up for 1h 2m 3s. */
const PS_OUT = "  42     1    42  1000 01:02:03 node server.js PI_SESSION_ID=s1\n";
/** The clock the darwin scanner is given. */
const NOW = 5_000_000;
/** `NOW` minus the fixture's 1h 2m 3s elapsed time. */
const DARWIN_STARTED_AT = NOW - 3_723_000;

/** The classified listener the Darwin fixture must produce: etime-derived start time. */
const LISTENER_42_DARWIN = {
	...LISTENER_42,
	cmdline: "node server.js",
	startedAt: DARWIN_STARTED_AT,
	procId: undefined,
	identity: `42:${DARWIN_STARTED_AT}`,
};

/** A fake `CommandRunner` plus its call counter. */
type Darwin = { run: CommandRunner; calls: number };

/**
 * Answer the three Darwin scanner commands (`ps eww`, then `lsof` for cwd
 * and for ports). With `hangAfter` set, every command after that many calls
 * returns a promise that never settles, simulating a wedged `ps`.
 */
function darwinFixture(options: { hangAfter?: number; fail?: boolean } = {}): Darwin {
	const darwin: Darwin = { calls: 0, run: undefined as unknown as CommandRunner };
	darwin.run = (file, args) => {
		darwin.calls += 1;
		if (options.hangAfter !== undefined && darwin.calls > options.hangAfter) {
			return new Promise(() => {});
		}
		if (options.fail === true) return Promise.reject(new Error("ps is not installed"));
		if (file === "lsof" && args.includes("-iTCP")) {
			return Promise.resolve({ code: 0, stdout: LISTEN_OUT });
		}
		if (file === "lsof") return Promise.resolve({ code: 0, stdout: CWD_OUT });
		return Promise.resolve({ code: 0, stdout: PS_OUT });
	};
	return darwin;
}

test("win32 is unsupported and never throws", async () => {
	const linux = linuxFixture();
	const s = createScanner({ platform: "win32", linux: linux.fs });

	assert.deepEqual(await s.scan(request()), { supported: false, listeners: [] });
	assert.equal(linux.calls, 0);
});

test("linux without a ProcFs and darwin without a runner are unsupported", async () => {
	assert.deepEqual(await createScanner({ platform: "linux" }).scan(request()), {
		supported: false,
		listeners: [],
	});
	assert.deepEqual(await createScanner({ platform: "darwin" }).scan(request()), {
		supported: false,
		listeners: [],
	});
	assert.deepEqual(await createScanner({ platform: "aix" }).scan(request()), {
		supported: false,
		listeners: [],
	});
});

test("linux scans the raw listeners and classifies them", async () => {
	const s = createScanner({ platform: "linux", linux: linuxFixture().fs });

	assert.deepEqual(await s.scan(request()), { supported: true, listeners: [LISTENER_42] });
});

test("darwin scans through the injected runner and classifies", async () => {
	const s = createScanner({ platform: "darwin", run: darwinFixture().run, now: () => NOW });

	assert.deepEqual(await s.scan(request()), { supported: true, listeners: [LISTENER_42_DARWIN] });
});

test("results are cached within cacheMs and fresh bypasses the cache", async () => {
	const linux = linuxFixture();
	const s = createScanner({ platform: "linux", linux: linux.fs });

	await s.scan(request());
	await s.scan(request());
	assert.equal(linux.calls, 1);

	await s.scan({ ...request(), fresh: true });
	assert.equal(linux.calls, 2);
});

test("a fresh scan writes the cache for the following scans", async () => {
	const linux = linuxFixture();
	const s = createScanner({ platform: "linux", linux: linux.fs });

	await s.scan({ ...request(), fresh: true });
	await s.scan(request());
	await s.scan(request());
	assert.equal(linux.calls, 1);
});

test("the cache expires after cacheMs", async () => {
	const linux = linuxFixture();
	let clock = 0;
	const s = createScanner({ platform: "linux", linux: linux.fs, cacheMs: 2000, now: () => clock });

	await s.scan(request());
	clock = 1999;
	await s.scan(request());
	assert.equal(linux.calls, 1);

	clock = 2000;
	await s.scan(request());
	assert.equal(linux.calls, 2);
});

test("the cache is per request key, not per scanner", async () => {
	const linux = linuxFixture();
	const s = createScanner({ platform: "linux", linux: linux.fs });

	await s.scan(request());
	await s.scan(request({ sessionId: "s2" }));
	assert.equal(linux.calls, 2);

	await s.scan(request());
	await s.scan(request({ managedByProcId: new Map([["s1/proc_1", "proc_1"]]) }));
	assert.equal(linux.calls, 4, "a different managed table is a different key");
});

test("a hung scanner returns the previous snapshot instead of blocking", async () => {
	const darwin = darwinFixture({ hangAfter: 3 });
	const s = createScanner({ platform: "darwin", run: darwin.run, timeoutMs: 10, now: () => NOW });

	const first = await s.scan(request());
	assert.deepEqual(first, { supported: true, listeners: [LISTENER_42_DARWIN] });

	const second = await s.scan({ ...request(), fresh: true });
	assert.deepEqual(second, first);
});

test("a timeout without a previous snapshot degrades to an empty result", async () => {
	const darwin = darwinFixture({ hangAfter: 0 });
	const s = createScanner({ platform: "darwin", run: darwin.run, timeoutMs: 5, now: () => NOW });

	assert.deepEqual(await s.scan(request()), { supported: true, listeners: [] });
});

test("a throwing /proc read degrades to an empty result", async () => {
	const linux = linuxFixture();
	linux.broken = true;
	const s = createScanner({ platform: "linux", linux: linux.fs });

	assert.deepEqual(await s.scan(request()), { supported: true, listeners: [] });
});

test("a rejected Darwin scan degrades to an empty result", async () => {
	const darwin = darwinFixture({ fail: true });
	const s = createScanner({ platform: "darwin", run: darwin.run });

	assert.deepEqual(await s.scan(request()), { supported: true, listeners: [] });
});

test("a failed scan is not cached, so the next scan retries", async () => {
	const linux = linuxFixture();
	const s = createScanner({ platform: "linux", linux: linux.fs });

	linux.broken = true;
	await s.scan(request());
	linux.broken = false;

	assert.deepEqual(await s.scan(request()), { supported: true, listeners: [LISTENER_42] });
	assert.equal(linux.calls, 2);
});
