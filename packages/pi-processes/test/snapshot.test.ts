/**
 * Snapshot construction for the monitor.
 *
 * A snapshot is the only shape the TUI and later consumers read: managed
 * processes first, in manager order, then the other pi processes the scan
 * found that no managed process already owns. Ownership is by pid, so a
 * supervised process never shows up twice, and only rows the current user may
 * stop are marked `stoppable`.
 *
 * Everything is deterministic: the clock is injected, so the tests never depend
 * on wall time.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { buildSnapshot } from "../src/snapshot.ts";
import type { Listener, ManagedProc } from "../src/types.ts";

/** A supervised process, with only the fields a test cares about overridden. */
function managed(over: Partial<ManagedProc> = {}): ManagedProc {
	return {
		id: "proc_1",
		name: "web",
		command: "npm run dev",
		cwd: "/home/u/p/app",
		pid: 500,
		pgid: 500,
		startedAt: 1_000,
		status: "running",
		logPath: "/tmp/proc_1.log",
		ports: [3000],
		urls: [],
		readiness: "pending",
		...over,
	};
}

/** A scanned pi process, with only the fields a test cares about overridden. */
function listener(over: Partial<Listener> = {}): Listener {
	return {
		pid: 600,
		ppid: 1,
		pgid: 600,
		ports: [5173],
		cmdline: "node vite",
		cwd: "/home/u/p/app",
		startedAt: 2_000,
		uid: 1_000,
		sessionId: "s1",
		tier: "session",
		identity: "600:2000",
		...over,
	};
}

test("managed rows come first, own their ports and carry the session and pgid", () => {
	const snapshot = buildSnapshot({
		supported: true,
		managed: [managed({ recovered: true, urls: ["http://localhost:3000"] })],
		sessionId: "s1",
		listeners: [listener({ pid: 500, ports: [3000], cmdline: "stale duplicate" }), listener({ pid: 600 })],
		currentUid: 1_000,
		now: 5_000,
	});

	assert.equal(snapshot.supported, true);
	assert.deepEqual(snapshot.rows.map((row) => [row.kind, row.pid]), [["managed", 500], ["listener", 600]]);

	const [first] = snapshot.rows;
	assert.equal(first.kind, "managed");
	assert.equal(first.id, "proc_1");
	assert.equal(first.label, "web");
	assert.equal(first.command, "npm run dev");
	assert.equal(first.tier, "managed");
	assert.deepEqual(first.ports, [3000]);
	assert.equal(first.cwd, "/home/u/p/app");
	assert.equal(first.startedAt, 1_000);
	assert.equal(first.pgid, 500);
	assert.equal(first.sessionId, "s1", "the manager's session labels the row");
	assert.equal(first.status, "running");
	assert.equal(first.readiness, "pending");
	assert.deepEqual(first.urls, ["http://localhost:3000"]);
	assert.equal(first.stoppable, true);
	assert.equal(first.recovered, true);
});

test("listener rows carry tier, identity, uid, pgid and session id", () => {
	const snapshot = buildSnapshot({
		supported: true,
		managed: [],
		listeners: [listener({ pid: 1, identity: "1:2000", tier: "session", ppid: 0, pgid: 9, uid: 1_000 })],
		currentUid: 1_000,
		now: 0,
	});

	const [first] = snapshot.rows;
	assert.equal(first.kind, "listener");
	assert.equal(first.label, "node vite");
	assert.equal(first.command, "node vite");
	assert.equal(first.tier, "session");
	assert.equal(first.identity, "1:2000");
	assert.equal(first.uid, 1_000);
	assert.equal(first.ppid, 0, "the parent edge reaches the row, so the picker can build a tree");
	assert.equal(first.pgid, 9);
	assert.equal(first.sessionId, "s1");
	assert.deepEqual(first.ports, [5173]);
	assert.equal(first.cwd, "/home/u/p/app");
	assert.equal(first.startedAt, 2_000);
	assert.equal(first.stoppable, true);
});

test("a managed row is labelled with the current session, which the picker groups by", () => {
	const snapshot = buildSnapshot({
		supported: true,
		managed: [managed()],
		sessionId: "s9",
		listeners: [],
		currentUid: 1_000,
		now: 0,
	});

	assert.equal(snapshot.rows[0]?.sessionId, "s9");
	assert.equal(snapshot.rows[0]?.ppid, undefined, "a supervised row has no parent edge");
});

test("a pi-tier row from another session is shown and stoppable under the same uid", () => {
	// Another pi session's process, created by the same user: the panel lists
	// it (with a "not started by this session" note) and may stop it.
	const snapshot = buildSnapshot({
		supported: true,
		managed: [],
		listeners: [listener({ pid: 700, tier: "pi", sessionId: "s2", identity: "700:2000" })],
		currentUid: 1_000,
		now: 0,
	});

	assert.equal(snapshot.rows.length, 1);
	const [row] = snapshot.rows;
	assert.equal(row?.tier, "pi");
	assert.equal(row?.sessionId, "s2");
	assert.equal(row?.stoppable, true, "same uid, real pid: stoppable");
});

test("a pi row with a different uid is shown and is not stoppable", () => {
	const snapshot = buildSnapshot({
		supported: true,
		managed: [],
		listeners: [listener({ pid: 700, tier: "pi", sessionId: "s2", uid: 0 })],
		currentUid: 1_000,
		now: 0,
	});

	assert.equal(snapshot.rows.length, 1, "shown");
	assert.equal(snapshot.rows[0]?.stoppable, false, "never signalled");
});

test("stoppable requires a real pid and an exactly matching uid", () => {
	const snapshot = buildSnapshot({
		supported: true,
		managed: [],
		listeners: [
			listener({ pid: 1, identity: "1:2000", tier: "session", uid: 1_000 }),
			listener({ pid: 2, tier: "pi", sessionId: "s2", uid: 1_000 }),
			listener({ pid: 4, tier: "pi", sessionId: "s2", uid: 0 }),
			listener({ pid: 5, tier: "session", uid: undefined }),
			listener({ pid: 6, tier: "pi", sessionId: "s2", uid: undefined }),
			// No scanner emits a pid-0 row any more, but the gate must hold on
			// its own should one arrive: pid 0 names the caller's own group.
			listener({ pid: 0, pgid: undefined, ports: [], tier: "session", identity: "0:0" }),
		],
		currentUid: 1_000,
		now: 0,
	});

	assert.deepEqual(snapshot.rows.map((row) => row.stoppable), [true, true, false, false, false, false]);
});

test("a listener row carries the number of marked descendants the scan counted", () => {
	const snapshot = buildSnapshot({
		supported: true,
		managed: [managed()],
		listeners: [listener({ pid: 600, children: 3 })],
		currentUid: 1_000,
		now: 0,
	});

	assert.equal(snapshot.rows[1]?.children, 3, "the descendant count reaches the row");
	assert.equal(snapshot.rows[0]?.children, undefined, "a managed row is a single process");
});

test("a pi row with no ports is still a row", () => {
	const snapshot = buildSnapshot({
		supported: true,
		managed: [],
		listeners: [listener({ pid: 700, tier: "pi", sessionId: "s2", ports: [] })],
		currentUid: 1_000,
		now: 0,
	});

	assert.equal(snapshot.rows.length, 1);
	assert.deepEqual(snapshot.rows[0]?.ports, []);
});

test("only running managed processes become rows; finished ones are counted but hidden", () => {
	const snapshot = buildSnapshot({
		supported: false,
		managed: [
			managed({ id: "a", pid: 500 }),
			managed({ id: "b", pid: 501 }),
			managed({ id: "c", pid: 502, status: "exited" }),
			managed({ id: "d", pid: 503, status: "failed" }),
			managed({ id: "e", pid: 504, status: "killed" }),
		],
		listeners: [],
		currentUid: 1_000,
		now: 7_000,
	});

	assert.deepEqual(snapshot.rows.map((row) => row.id), ["a", "b"], "a failed or exited start is not a row");
	assert.equal(snapshot.managedRunning, 2);
	assert.equal(snapshot.managedFinished, 3);
	assert.equal(snapshot.generatedAt, 7_000);
	assert.equal(snapshot.supported, false);
});

test("a finished managed pid does not hide the live listener that now owns it", () => {
	// The finished record stays in the manager for `proc output`, but pid 600 is
	// a live scanned process now: it belongs in the rows as a listener.
	const snapshot = buildSnapshot({
		supported: true,
		managed: [managed({ id: "proc_1", name: "broken", pid: 600, status: "failed" })],
		listeners: [listener({ pid: 600, identity: "600:2000" })],
		currentUid: 1_000,
		now: 0,
	});

	assert.deepEqual(snapshot.rows.map((row) => [row.kind, row.pid]), [["listener", 600]]);
	assert.equal(snapshot.managedRunning, 0);
	assert.equal(snapshot.managedFinished, 1);
});

test("generatedAt falls back to the clock", () => {
	const before = Date.now();
	const snapshot = buildSnapshot({ supported: true, managed: [], listeners: [], currentUid: 1_000 });
	const after = Date.now();
	assert.ok(snapshot.generatedAt >= before && snapshot.generatedAt <= after);
});
