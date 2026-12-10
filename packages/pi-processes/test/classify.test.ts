import assert from "node:assert/strict";
import { test } from "node:test";

import { classify, mergeRawByPid } from "../src/scan/classify.ts";
import type { RawListener } from "../src/types.ts";

/** The grading context every test starts from. */
const ctx = { sessionId: "s1", managedByProcId: new Map([["s1/proc_1", "proc_1"]]), uid: 1000 };

/** A raw row with only the fields a test cares about overridden. */
function raw(over: Partial<RawListener> = {}): RawListener {
	return { pid: 10, pgid: 10, ports: [3000], cmdline: "node vite", cwd: "/p/app", sessionId: "s1", uid: 1000, ...over };
}

test("managed wins over session", () => {
	const [l] = classify([raw({ procId: "s1/proc_1" })], ctx);
	assert.equal(l.tier, "managed");
	assert.equal(l.identity, "10:0");
});

test("a row with this session's marker is session tier", () => {
	const [l] = classify([raw({ procId: undefined })], ctx);
	assert.equal(l.tier, "session");
});

test("a row with another session's marker is pi tier", () => {
	const [l] = classify([raw({ sessionId: "s2", procId: "s2/proc_1" })], ctx);
	assert.equal(l.tier, "pi", "another pi session's process: shown, not this session's");
});

test("a procId this session's manager does not know is pi tier, not managed", () => {
	const [l] = classify([raw({ sessionId: "s2", procId: "s1/proc_9" })], ctx);
	assert.equal(l.tier, "pi", "the id names this session but the manager has no such process");
});

test("a row with neither marker is dropped, whatever its command, cwd or ports", () => {
	// The system's sshd, another user's dev server, a plain terminal: none of
	// them was created by pi, so none of them is a row — not even one whose
	// command line looks like a dev server or whose cwd is inside the project.
	const listeners = classify(
		[
			raw({ pid: 13, sessionId: undefined, procId: undefined, cmdline: "sshd: /usr/sbin/sshd -D", cwd: undefined, uid: 0 }),
			raw({ pid: 14, sessionId: undefined, procId: undefined, cmdline: "python -m http.server 8000", cwd: "/p/app" }),
			raw({ pid: 15, sessionId: undefined, procId: undefined, cmdline: "vite", ports: [5173] }),
		],
		ctx,
	);
	assert.deepEqual(listeners, []);
});

test("a row with only a procId marker is kept", () => {
	const [l] = classify([raw({ sessionId: undefined, procId: "s2/proc_1" })], ctx);
	assert.equal(l?.tier, "pi");
});

test("this pi process itself is no longer special: a marked self row is listed", () => {
	// The scan is process first and keyed on markers; a pid is dropped for
	// lacking a marker, never for being the scanning process.
	const [l] = classify([raw({ pid: 4242 })], ctx);
	assert.equal(l?.tier, "session");
});

test("a marked row without ports is kept", () => {
	const [l] = classify([raw({ ports: [] })], ctx);
	assert.deepEqual(l?.ports, []);
	assert.equal(l?.tier, "session");
});

test("identity is pid and start time", () => {
	const [l] = classify([raw({ pid: 7, startedAt: 1_700_000_000_000 })], ctx);
	assert.equal(l?.identity, "7:1700000000000");
});

test("mergeRawByPid unions ports and keeps the first entry, ordered by pid", () => {
	const merged = mergeRawByPid([
		raw({ pid: 7, ports: [3000] }),
		raw({ pid: 7, ports: [3000, 5173] }),
		raw({ pid: 3, ports: [8080] }),
	]);
	assert.deepEqual(
		merged.map((entry) => [entry.pid, entry.ports]),
		[[3, [8080]], [7, [3000, 5173]]],
	);
	assert.equal(merged[1]?.cmdline, "node vite", "the first sighting's fields win");
});
