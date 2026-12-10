import assert from "node:assert/strict";
import { test } from "node:test";

import {
	type CommandRunner,
	parseEtimeMs,
	parseLsofCwds,
	parseLsofPorts,
	parsePsEww,
	parsePsEwwLine,
	scanDarwin,
} from "../src/scan/darwin.ts";

/** One command the fake runner was asked to run. */
type Call = { file: string; args: string[] };

/** What the fake runner answers with: output, a failure, or a thrown error. */
type Reply = { code: number; stdout: string } | Error;

/** `ps eww -axo pid=,ppid=,pgid=,uid=,etime=,command=` output for the marked pid 42, up for 1h 2m 3s. */
const PS_LINE_42 = "  42     1    42  1000 01:02:03 node server.js --port 3000 PI_SESSION_ID=s1 PI_PROC_ID=s1/proc_1 PATH=/usr/bin:/bin\n";
/** An unmarked line, as the system's own daemon appears. */
const PS_LINE_SSHD = "  7     1     7     0 01:02:03 /usr/sbin/sshd -D LANG=C PATH=/usr/sbin\n";
/** `ps eww` output for the marked pid 42 alone. */
const PS_OUT = PS_LINE_42;
/** `lsof -a -p 42 -d cwd -Fn` output. */
const CWD_OUT = "p42\nn/p/app\n";
/** `lsof -a -p 42 -iTCP -sTCP:LISTEN -Fn` output for 3000 and 5173, with 3000 twice. */
const LISTEN_OUT = ["p42", "n*:3000", "n127.0.0.1:5173", "n[::1]:3000", ""].join("\n");

/** The clock `scanDarwin` is given: 1 000 000 ms after the epoch. */
const NOW = 1_000_000;
/** `NOW` minus the fixture's 1h 2m 3s elapsed time. */
const STARTED_AT = NOW - 3_723_000;

const PS_ARGS = ["eww", "-axo", "pid=,ppid=,pgid=,uid=,etime=,command="];

/** The full `scanDarwin` result for a healthy pid 42. */
const LISTENER_42 = {
	pid: 42,
	ppid: 1,
	pgid: 42,
	ports: [3000, 5173],
	children: 0,
	cmdline: "node server.js --port 3000",
	cwd: "/p/app",
	startedAt: STARTED_AT,
	uid: 1000,
	sessionId: "s1",
	procId: "s1/proc_1",
};

/**
 * A fake runner keyed by the exact argv, so a scanner that passes the wrong
 * flags fails loudly instead of silently getting a plausible answer.
 */
function fakeRunner(replies: Record<string, Reply>, calls: Call[] = []): CommandRunner {
	return async (file, args) => {
		calls.push({ file, args });
		const reply = replies[JSON.stringify([file, ...args])];
		if (reply === undefined) throw new Error(`unexpected command: ${file} ${args.join(" ")}`);
		if (reply instanceof Error) throw reply;
		return reply;
	};
}

/** The healthy replies, keyed by the argv each scanner step must use. */
function healthyReplies(overrides: Record<string, Reply> = {}): Record<string, Reply> {
	return {
		[JSON.stringify(["ps", ...PS_ARGS])]: { code: 0, stdout: PS_OUT },
		[JSON.stringify(["lsof", "-a", "-p", "42", "-d", "cwd", "-Fn"])]: { code: 0, stdout: CWD_OUT },
		[JSON.stringify(["lsof", "-a", "-p", "42", "-iTCP", "-sTCP:LISTEN", "-Fn"])]: { code: 0, stdout: LISTEN_OUT },
		...overrides,
	};
}

test("parsePsEwwLine splits a marked line into its process, with the env cut out of the command", () => {
	assert.deepEqual(parsePsEwwLine(PS_LINE_42), {
		pid: 42,
		ppid: 1,
		pgid: 42,
		uid: 1000,
		etimeMs: 3_723_000,
		cmdline: "node server.js --port 3000",
		sessionId: "s1",
		procId: "s1/proc_1",
	});
});

test("parsePsEwwLine drops an unmarked line", () => {
	assert.equal(parsePsEwwLine(PS_LINE_SSHD), undefined);
	assert.equal(parsePsEwwLine(""), undefined);
	assert.equal(parsePsEwwLine("garbage"), undefined);
});

test("parsePsEwwLine needs a marker preceded by whitespace, so an argument that merely contains the text is not one", () => {
	// A grep for the marker is not a marked process, and neither is a command
	// whose argument has the marker text glued to it.
	assert.equal(parsePsEwwLine("  7     1     7  1000 00:01 grep PI_SESSION_ID= PI_PROC_ID=x\n")?.procId, "x", "the real marker at the end counts");
	assert.equal(parsePsEwwLine("  7     1     7  1000 00:01 echo XPI_SESSION_ID=y\n"), undefined);
	assert.equal(parsePsEwwLine("  7     1     7  1000 00:01 tail -f /tmp/PI_SESSION_ID=foo\n"), undefined);
});

test("parsePsEwwLine reads the marker by exact key, not by suffix", () => {
	// A variable whose name merely ends in the marker's name must not count,
	// and the first marker decides where the command ends.
	const line = "  7     1     7  1000 00:01 run MY_PI_SESSION_ID=nope PI_SESSION_ID=real\n";
	const parsed = parsePsEwwLine(line);
	assert.equal(parsed?.cmdline, "run MY_PI_SESSION_ID=nope");
	assert.equal(parsed?.sessionId, "real");
	assert.equal(parsed?.procId, undefined);
});

test("parsePsEwwLine keeps the command whole when the marker is the first env entry", () => {
	const parsed = parsePsEwwLine("  9     1     9  1000 00:01 npm run dev PI_PROC_ID=s2/proc_1\n");
	assert.equal(parsed?.cmdline, "npm run dev");
	assert.equal(parsed?.procId, "s2/proc_1");
});

test("parsePsEww keeps only the marked lines, by pid, first line winning", () => {
	const byPid = parsePsEww([PS_LINE_SSHD, PS_LINE_42, PS_LINE_42.replace("node server.js", "other")].join(""));
	assert.deepEqual([...byPid.keys()], [42]);
	assert.equal(byPid.get(42)?.cmdline, "node server.js --port 3000");
});

test("parseLsofPorts groups n records by pid, dedupes and sorts", () => {
	assert.deepEqual(
		[...parseLsofPorts(["p43", "n*:8000", "n[::1]:8000", "p42", "n*:5173", "n*:3000", "n*:5173", "p99", "n*", ""].join("\n")).entries()],
		[
			[43, [8000]],
			[42, [3000, 5173]],
		],
	);
});

test("parseLsofPorts ignores records outside a p group, portless addresses and pids with no port", () => {
	assert.deepEqual([...parseLsofPorts(["n*:3000", "pabc", "n*:3001", "p42", "n/p/app", "n*", "p99", ""].join("\n")).entries()], []);
});

test("parseLsofCwds maps the first n of each pid", () => {
	assert.deepEqual([...parseLsofCwds("p42\nn/p/app\nn/other\np43\nn/p/api\n").entries()], [
		[42, "/p/app"],
		[43, "/p/api"],
	]);
});

test("scanDarwin attributes a marked process through ps, then lsof for cwd and ports", async () => {
	const calls: Call[] = [];
	const run = fakeRunner(healthyReplies(), calls);

	assert.deepEqual(await scanDarwin(run, () => NOW), [LISTENER_42]);
	assert.deepEqual(calls, [
		{ file: "ps", args: PS_ARGS },
		{ file: "lsof", args: ["-a", "-p", "42", "-d", "cwd", "-Fn"] },
		{ file: "lsof", args: ["-a", "-p", "42", "-iTCP", "-sTCP:LISTEN", "-Fn"] },
	]);
});

test("scanDarwin drops an unmarked ps line, and never asks lsof about it", async () => {
	const calls: Call[] = [];
	const run = fakeRunner(
		healthyReplies({
			[JSON.stringify(["ps", ...PS_ARGS])]: { code: 0, stdout: PS_LINE_SSHD + PS_LINE_42 },
		}),
		calls,
	);

	const listeners = await scanDarwin(run, () => NOW);
	assert.deepEqual(
		listeners.map((listener) => listener.pid),
		[42],
	);
	assert.ok(!calls.some((call) => call.args.includes("7")), "the unmarked pid is never named to lsof");
});

test("scanDarwin keeps a marked process that listens on nothing, with empty ports", async () => {
	const run = fakeRunner(
		healthyReplies({
			[JSON.stringify(["lsof", "-a", "-p", "42", "-iTCP", "-sTCP:LISTEN", "-Fn"])]: { code: 0, stdout: "" },
		}),
	);

	assert.deepEqual(await scanDarwin(run, () => NOW), [{ ...LISTENER_42, ports: [] }]);
});

test("parseEtimeMs reads every form ps prints", () => {
	assert.equal(parseEtimeMs("00:07"), 7_000, "mm:ss");
	assert.equal(parseEtimeMs("12:34"), 754_000);
	assert.equal(parseEtimeMs("01:02:03"), 3_723_000, "hh:mm:ss");
	assert.equal(parseEtimeMs("123:45:56"), 123 * 3_600_000 + 45 * 60_000 + 56_000, "hours wider than two digits");
	assert.equal(parseEtimeMs("2-01:02:03"), 2 * 86_400_000 + 3_723_000, "dd-hh:mm:ss");
	assert.equal(parseEtimeMs("100-00:00:01"), 100 * 86_400_000 + 1_000);
	assert.equal(parseEtimeMs("00:00"), 0, "just started");
	for (const bad of ["", "-", "1:2:3:4", "a:b", "1-2", "1:", ":5"]) {
		assert.equal(parseEtimeMs(bad), undefined, `${JSON.stringify(bad)} is not an elapsed time`);
	}
});

test("scanDarwin derives startedAt from ps etime and the injected clock", async () => {
	const run = fakeRunner(healthyReplies({
		[JSON.stringify(["ps", ...PS_ARGS])]: { code: 0, stdout: "  42     1    42  1000 2-00:00:00 node PI_SESSION_ID=s1\n" },
	}));

	assert.equal((await scanDarwin(run, () => NOW))[0]?.startedAt, NOW - 2 * 86_400_000);
});

test("scanDarwin gives two pids with different etimes different identities", async () => {
	// The identity is `pid:startedAt`; with etime, a reused pid on a later scan
	// no longer matches the row the user selected.
	const ps =
		"  42     1    42  1000 00:00:05 node PI_SESSION_ID=s1\n  43     1    43  1000 10-20:30:40 python3 PI_SESSION_ID=s2\n";
	const run = fakeRunner({
		[JSON.stringify(["ps", ...PS_ARGS])]: { code: 0, stdout: ps },
		[JSON.stringify(["lsof", "-a", "-p", "42,43", "-d", "cwd", "-Fn"])]: { code: 0, stdout: "p42\nn/p/app\np43\nn/p/api\n" },
		[JSON.stringify(["lsof", "-a", "-p", "42,43", "-iTCP", "-sTCP:LISTEN", "-Fn"])]: { code: 0, stdout: "p42\nn*:3000\np43\nn*:8000\n" },
	});
	const startedAt = (await scanDarwin(run, () => NOW)).map((listener) => listener.startedAt);
	assert.deepEqual(startedAt, [NOW - 5_000, NOW - (10 * 86_400_000 + 20 * 3_600_000 + 30 * 60_000 + 40_000)]);
	const identities = startedAt.map((at, index) => `${42 + index}:${at}`);
	assert.notEqual(identities[0], identities[1]);
});

test("scanDarwin leaves startedAt undefined when ps prints no usable etime", async () => {
	const run = fakeRunner(healthyReplies({
		[JSON.stringify(["ps", ...PS_ARGS])]: { code: 0, stdout: "  42     1    42  1000 - node PI_SESSION_ID=s1\n" },
	}));

	assert.equal((await scanDarwin(run, () => NOW))[0]?.startedAt, undefined, "never guessed");
});

test("scanDarwin returns nothing when the ps call exits non-zero, and runs lsof not at all", async () => {
	const calls: Call[] = [];
	const failing: Reply = { code: 1, stdout: "" };
	const run = fakeRunner(healthyReplies({ [JSON.stringify(["ps", ...PS_ARGS])]: failing }), calls);

	assert.deepEqual(await scanDarwin(run, () => NOW), []);
	assert.deepEqual(calls, [{ file: "ps", args: PS_ARGS }]);
});

test("scanDarwin returns nothing when the ps call throws", async () => {
	const run = fakeRunner(healthyReplies({
		[JSON.stringify(["ps", ...PS_ARGS])]: new Error("spawn ps ENOENT"),
	}));

	assert.deepEqual(await scanDarwin(run, () => NOW), []);
});

test("scanDarwin returns nothing when no process is marked", async () => {
	const run = fakeRunner(healthyReplies({
		[JSON.stringify(["ps", ...PS_ARGS])]: { code: 0, stdout: PS_LINE_SSHD },
	}));

	assert.deepEqual(await scanDarwin(run, () => NOW), []);
});

test("scanDarwin keeps the process when the cwd call fails", async () => {
	const run = fakeRunner(healthyReplies({
		[JSON.stringify(["lsof", "-a", "-p", "42", "-d", "cwd", "-Fn"])]: { code: 1, stdout: "" },
	}));

	assert.deepEqual(await scanDarwin(run, () => NOW), [{ ...LISTENER_42, cwd: undefined }]);
});

test("scanDarwin keeps the process when the cwd call throws", async () => {
	const run = fakeRunner(healthyReplies({
		[JSON.stringify(["lsof", "-a", "-p", "42", "-d", "cwd", "-Fn"])]: new Error("timed out"),
	}));

	assert.deepEqual(await scanDarwin(run, () => NOW), [{ ...LISTENER_42, cwd: undefined }]);
});

test("scanDarwin keeps the process, with empty ports, when the listen call fails or throws", async () => {
	for (const reply of [{ code: 1, stdout: "" }, new Error("lsof exploded")] as Reply[]) {
		const run = fakeRunner(healthyReplies({ [JSON.stringify(["lsof", "-a", "-p", "42", "-iTCP", "-sTCP:LISTEN", "-Fn"])]: reply }));

		assert.deepEqual(await scanDarwin(run, () => NOW), [{ ...LISTENER_42, ports: [] }]);
	}
});

test("scanDarwin orders processes by pid ascending, with each one's own env cut out of its cmdline", async () => {
	const ps =
		"  43     1    43  1000 00:10 python3 -m http.server PI_SESSION_ID=s2 PI_PROC_ID=s2/proc_1\n  42     1    42  1000 00:01 node PI_SESSION_ID=s1\n";
	const run = fakeRunner({
		[JSON.stringify(["ps", ...PS_ARGS])]: { code: 0, stdout: ps },
		[JSON.stringify(["lsof", "-a", "-p", "42,43", "-d", "cwd", "-Fn"])]: { code: 0, stdout: "p42\nn/p/app\np43\nn/p/api\n" },
		[JSON.stringify(["lsof", "-a", "-p", "42,43", "-iTCP", "-sTCP:LISTEN", "-Fn"])]: { code: 0, stdout: "p42\nn*:3000\np43\nn*:8000\n" },
	});

	assert.deepEqual(await scanDarwin(run, () => NOW), [
		{ ...LISTENER_42, cmdline: "node", ports: [3000], startedAt: NOW - 1_000, procId: undefined },
		{
			pid: 43,
			ppid: 1,
			pgid: 43,
			ports: [8000],
			children: 0,
			cmdline: "python3 -m http.server",
			cwd: "/p/api",
			startedAt: NOW - 10_000,
			uid: 1000,
			sessionId: "s2",
			procId: "s2/proc_1",
		},
	]);
});

test("scanDarwin keeps every marked pid of a tree, with its own ppid and ports", async () => {
	// The marked bash (A, 10) started two marked children (B, 11 and C, 12) and
	// one unmarked child (13). Every marked pid is a row: A carries both marked
	// descendants as its count, C keeps its own port, and the independent root
	// E (20) stays a root with its own port.
	const ps = [
		"  10     1    10  1000 00:10 bash -c make PI_SESSION_ID=s1",
		"  11    10    10  1000 00:09 node worker.js PI_SESSION_ID=s1",
		"  12    10    10  1000 00:08 node server.js PI_SESSION_ID=s1",
		"  13    10    10  1000 00:07 other PATH=/usr/bin",
		"  20     1    20  1000 00:06 node admin.js PI_SESSION_ID=s2",
		"",
	].join("\n");
	const run = fakeRunner({
		[JSON.stringify(["ps", ...PS_ARGS])]: { code: 0, stdout: ps },
		[JSON.stringify(["lsof", "-a", "-p", "10,11,12,20", "-d", "cwd", "-Fn"])]: {
			code: 0,
			stdout: "p10\nn/p/app\np11\nn/p/app\np12\nn/p/app\np20\nn/p/other\n",
		},
		[JSON.stringify(["lsof", "-a", "-p", "10,11,12,20", "-iTCP", "-sTCP:LISTEN", "-Fn"])]: {
			code: 0,
			stdout: "p12\nn*:3000\np20\nn*:8080\n",
		},
	});

	const listeners = await scanDarwin(run, () => NOW);
	assert.deepEqual(
		listeners.map((listener) => [listener.pid, listener.ppid, listener.ports, listener.children]),
		[
			[10, 1, [], 2],
			[11, 10, [], 0],
			[12, 10, [3000], 0],
			[20, 1, [8080], 0],
		],
	);
	assert.equal(listeners[0]?.cmdline, "bash -c make", "the environment stays out of the command");
	assert.ok(!listeners.some((listener) => listener.pid === 13), "the unmarked child is not a row");
});

test("scanDarwin asks lsof about cwd and ports in chunks of 50 pids", async () => {
	const lines = Array.from({ length: 51 }, (_, index) => `  ${index + 1}     0  ${index + 1}  1000 00:01 node PI_SESSION_ID=s${index + 1}\n`);
	const calls: Call[] = [];
	const run: CommandRunner = async (file, args) => {
		calls.push({ file, args });
		if (file === "ps") return { code: 0, stdout: lines.join("") };
		return { code: 0, stdout: "" };
	};

	const listeners = await scanDarwin(run, () => NOW);
	assert.equal(listeners.length, 51);
	assert.deepEqual(
		listeners.map((listener) => listener.pid),
		Array.from({ length: 51 }, (_, index) => index + 1),
	);
	assert.equal(calls.filter((call) => call.file === "ps").length, 1, "one ps call for the whole table");
	const lsof = calls.filter((call) => call.file === "lsof");
	assert.deepEqual(
		lsof.map((call) => [call.args[2], call.args[3]]),
		[
			[Array.from({ length: 50 }, (_, index) => index + 1).join(","), "-d"],
			["51", "-d"],
			[Array.from({ length: 50 }, (_, index) => index + 1).join(","), "-iTCP"],
			["51", "-iTCP"],
		],
		"cwd for every chunk, then ports for every chunk",
	);
});
