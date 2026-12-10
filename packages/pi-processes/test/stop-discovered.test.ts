/**
 * `stopDiscovered`: the identity- and uid-checked stop for listeners the
 * scanner found but this extension does not manage.
 *
 * Every dependency is a fake here: the fresh scan returns fixed listeners, the
 * liveness probe and `sleep` are driven per test, and signals are recorded
 * instead of delivered. A refused row must never reach the scan or the kill,
 * and both grace windows are asserted in slept milliseconds rather than in
 * real time.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { stopDiscovered } from "../src/stop/discovered.ts";
import type { Listener, Tier } from "../src/types.ts";

/** The row a stop takes. */
type Row = Parameters<typeof stopDiscovered>[0];
/** The deps a stop takes, as the module declares them. */
type Deps = Parameters<typeof stopDiscovered>[1];
/** One recorded `kill` call: the target and the signal. */
type KillCall = [number, NodeJS.Signals];

/** A listener the fresh scan reports, identified as `${pid}:${startedAt}`. */
function listener(pid: number, startedAt: number, pgid?: number, tier: Tier = "session"): Listener {
	return {
		pid,
		pgid,
		ports: [3000],
		cmdline: "vite",
		startedAt,
		tier,
		identity: `${pid}:${startedAt}`,
	};
}

/** A row for `identity`, owned by the current uid unless a test says otherwise. */
function row(identity: string, o: { uid?: number; tier?: Tier } = {}): Row {
	return { identity, uid: o.uid ?? 1000, tier: o.tier ?? "session" };
}

/** How one test varies the fake dependencies. */
type HarnessOptions = {
	currentUid?: number;
	/** The listeners every scan returns; `scans` overrides this from the second scan on. */
	listeners?: Listener[];
	/** The listeners of the Nth scan (1-based), for a scan that must change its answer. */
	scans?: Record<number, Listener[]>;
	alive?: (pid: number) => boolean;
	kill?: (pid: number, signal: NodeJS.Signals) => void;
	sleep?: (ms: number) => Promise<void>;
};

/** A fake deps set plus the spies a test asserts on. */
type Harness = {
	deps: Deps;
	kills: KillCall[];
	sleeps: number[];
	/** The pids the liveness probe was asked about, in order. */
	aliveCalls: number[];
	/** How many times the fresh scan ran. */
	scans: () => number;
};

/** Build fake deps: no listeners, nothing alive, signals and waits recorded. */
function harness(o: HarnessOptions = {}): Harness {
	const kills: KillCall[] = [];
	const sleeps: number[] = [];
	const aliveCalls: number[] = [];
	const state = { scans: 0 };
	const deps: Deps = {
		currentUid: o.currentUid ?? 1000,
	async scanFresh() {
		state.scans += 1;
		return o.scans?.[state.scans] ?? o.listeners ?? [];
	},
		kill(pid, signal) {
			kills.push([pid, signal]);
			o.kill?.(pid, signal);
		},
		alive(pid) {
			aliveCalls.push(pid);
			return o.alive?.(pid) ?? false;
		},
		async sleep(ms) {
			sleeps.push(ms);
			await o.sleep?.(ms);
		},
	};
	return { deps, kills, sleeps, aliveCalls, scans: () => state.scans };
}

/** The error a signal or probe gets for a process that no longer exists. */
function esrch(): NodeJS.ErrnoException {
	return Object.assign(new Error("no such process"), { code: "ESRCH" });
}

test("refuses managed rows: those go through the manager, not here", async () => {
	const h = harness({ listeners: [listener(700, 1000, 700, "managed")] });
	const result = await stopDiscovered(row("700:1000", { tier: "managed" }), h.deps);

	assert.deepEqual(result, { ok: false, reason: "denied" }, "a managed row is the manager's to stop");
	assert.equal(h.scans(), 0, "a refused row is not even scanned");
	assert.deepEqual(h.aliveCalls, []);
	assert.deepEqual(h.kills, []);
});

test("refuses every tier that is not session or pi", async () => {
	// The removed tiers can still arrive through a stale row or a bad caller;
	// the gate is an allow-list, so anything but the two pi-created tiers is denied.
	for (const tier of ["project", "external", "unknown"] as unknown as Tier[]) {
		const h = harness({ listeners: [listener(700, 1000, 700, tier)] });
		const result = await stopDiscovered(row("700:1000", { tier }), h.deps);

		assert.deepEqual(result, { ok: false, reason: "denied" }, `tier ${String(tier)} is not stoppable`);
		assert.equal(h.scans(), 0, "a refused row is not even scanned");
		assert.deepEqual(h.kills, []);
	}
});

test("refuses a row without a uid", async () => {
	const h = harness({ listeners: [listener(700, 1000, 700)] });
	const result = await stopDiscovered({ identity: "700:1000", tier: "session" }, h.deps);

	assert.deepEqual(result, { ok: false, reason: "denied" }, "ownership is never guessed");
	assert.equal(h.scans(), 0);
	assert.deepEqual(h.kills, []);
});

test("refuses a pi row without a uid, however it was graded", async () => {
	// A pi row from another session, on a platform that could not read the uid:
	// shown, never signalled.
	const h = harness({ listeners: [listener(700, 1000, 700, "pi")] });
	const result = await stopDiscovered({ identity: "700:1000", tier: "pi" }, h.deps);

	assert.deepEqual(result, { ok: false, reason: "denied" });
	assert.equal(h.scans(), 0);
	assert.deepEqual(h.kills, []);
});

test("refuses a pid-0 identity whatever its tier or uid", async () => {
	// No scanner emits pid 0 any more, but a signal to pid 0 would mean the
	// caller's own process group, so the gate holds on the pid alone.
	for (const identity of ["0:0", "0:1000"]) {
		for (const tier of ["session", "pi"] as Tier[]) {
			const h = harness({ listeners: [listener(700, 1000, 700)], alive: () => true });
			const result = await stopDiscovered(row(identity, { tier }), h.deps);

			assert.deepEqual(result, { ok: false, reason: "denied" }, `identity ${identity}, tier ${tier}`);
			assert.equal(h.scans(), 0, "never looked up");
			assert.deepEqual(h.aliveCalls, [], "pid 0 is never probed: kill(0, 0) would mean the whole group");
			assert.deepEqual(h.kills, []);
		}
	}
});

test("refuses a different uid, for a pi row too", async () => {
	for (const tier of ["session", "pi"] as Tier[]) {
		const h = harness({ listeners: [listener(700, 1000, 700, tier)], currentUid: 1000 });
		const result = await stopDiscovered(row("700:1000", { uid: 1001, tier }), h.deps);

		assert.deepEqual(result, { ok: false, reason: "denied" }, `tier ${tier}`);
		assert.equal(h.scans(), 0, "a foreign process is never looked up or signalled");
		assert.deepEqual(h.kills, []);
	}
});

test("allows session and pi rows of the current uid", async () => {
	for (const tier of ["session", "pi"] as Tier[]) {
		const h = harness({ listeners: [listener(700, 1000, 700, tier)] });
		const result = await stopDiscovered(row("700:1000", { tier }), h.deps);

		assert.deepEqual(result, { ok: true, signal: "SIGTERM" }, `tier ${tier} is stoppable`);
		assert.deepEqual(h.kills, [[-700, "SIGTERM"]]);
	}
});

test("refuses when the pid disappeared before the stop", async () => {
	const h = harness({ listeners: [] });
	const result = await stopDiscovered(row("700:1000"), h.deps);

	assert.deepEqual(result, { ok: false, reason: "gone" });
	assert.deepEqual(h.aliveCalls, [700], "the identity's pid is what the probe is asked about");
	assert.deepEqual(h.kills, [], "a process that is gone is not signalled");
});

test("refuses when the pid was reused", async () => {
	const h = harness({ listeners: [listener(700, 2000, 700)], alive: () => true });
	const result = await stopDiscovered(row("700:1000"), h.deps);

	assert.deepEqual(result, { ok: false, reason: "changed" }, "the pid is alive but is another process");
	assert.deepEqual(h.kills, [], "a reused pid is never signalled");
});

test("refuses a listener whose identity moved to another pid", async () => {
	const h = harness({ listeners: [listener(701, 1000, 701)], alive: () => true });
	const result = await stopDiscovered(row("700:1000"), h.deps);

	assert.deepEqual(result, { ok: false, reason: "changed" });
	assert.deepEqual(h.kills, []);
});

test("a malformed identity is gone, never a guess", async () => {
	for (const identity of ["vite", "", ":1000", "12x:1000"]) {
		const h = harness({ alive: () => true });
		const result = await stopDiscovered(row(identity), h.deps);

		assert.deepEqual(result, { ok: false, reason: "gone" }, `identity ${JSON.stringify(identity)}`);
		assert.deepEqual(h.aliveCalls, [], "no pid means nothing to probe");
		assert.deepEqual(h.kills, []);
	}
});

test("kills the group when the pid is the group leader", async () => {
	const h = harness({ listeners: [listener(700, 1000, 700)] });
	const result = await stopDiscovered(row("700:1000"), h.deps);

	assert.deepEqual(result, { ok: true, signal: "SIGTERM" });
	assert.deepEqual(h.kills, [[-700, "SIGTERM"]]);
	assert.deepEqual(h.sleeps, [], "a pid that is already gone ends the wait at once");
});

test("signals the single pid when it does not lead its group", async () => {
	for (const pgid of [650, undefined]) {
		const h = harness({ listeners: [listener(700, 1000, pgid)] });
		const result = await stopDiscovered(row("700:1000"), h.deps);

		assert.deepEqual(result, { ok: true, signal: "SIGTERM" }, `pgid ${String(pgid)}`);
		assert.deepEqual(h.kills, [[700, "SIGTERM"]], "only a group leader is signalled as a group");
	}
});

test("escalates to SIGKILL after 5s, once a second scan confirms the identity", async () => {
	let sigkilled = false;
	let sleepsAfterKill = 0;
	const h = harness({
		// The process is still there, with the same identity, on the second scan.
		listeners: [listener(700, 1000, 700)],
		// The process ignores SIGTERM and dies only during the SIGKILL window.
		alive: () => !sigkilled || sleepsAfterKill < 1,
		kill: (_pid, signal) => {
			if (signal === "SIGKILL") sigkilled = true;
		},
		sleep: async () => {
			if (sigkilled) sleepsAfterKill += 1;
		},
	});

	const result = await stopDiscovered(row("700:1000"), h.deps);

	assert.deepEqual(result, { ok: true, signal: "SIGKILL" });
	assert.deepEqual(h.kills, [[-700, "SIGTERM"], [-700, "SIGKILL"]]);
	assert.equal(h.scans(), 2, "the identity is proven again before SIGKILL");
	assert.equal(h.sleeps.length, 51, "the full 5s TERM window plus one KILL poll");
	assert.equal(
		h.sleeps.slice(0, 50).reduce((sum, ms) => sum + ms, 0),
		5000,
		"SIGKILL is sent only after the whole grace period",
	);
	assert.ok(
		h.sleeps.every((ms) => ms === 100),
		"both windows poll every 100ms",
	);
});

test("SIGKILL is not waited for longer than a second", async () => {
	const h = harness({ listeners: [listener(700, 1000, 700)], alive: () => true });

	const result = await stopDiscovered(row("700:1000"), h.deps);

	assert.deepEqual(result, { ok: true, signal: "SIGKILL" });
	assert.deepEqual(h.kills, [[-700, "SIGTERM"], [-700, "SIGKILL"]]);
	assert.equal(h.sleeps.length, 60, "50 polls for SIGTERM and 10 for SIGKILL");
});

test("a pid reused during the grace window is not SIGKILLed", async () => {
	// The process ignored SIGTERM and is still alive after 5 s, but the second
	// scan no longer finds its identity: the pid now belongs to something else.
	const h = harness({
		scans: { 1: [listener(700, 1000, 700)], 2: [listener(700, 9000, 700)] },
		alive: () => true,
	});

	const result = await stopDiscovered(row("700:1000"), h.deps);

	assert.deepEqual(result, { ok: false, reason: "changed" }, "the kill is refused, not guessed");
	assert.deepEqual(h.kills, [[-700, "SIGTERM"]], "SIGKILL never reached the reused pid");
	assert.equal(h.scans(), 2);
	assert.equal(h.sleeps.length, 50, "the TERM window ran in full, the KILL window never started");
});

test("a pid that is alive but no longer proven during the grace window is not SIGKILLed", async () => {
	// The process ignored SIGTERM, every probe says alive, but the second scan
	// finds nothing for this identity: there is no proven process to kill.
	const h = harness({ scans: { 1: [listener(700, 1000, 700)], 2: [] }, alive: () => true });

	assert.deepEqual(await stopDiscovered(row("700:1000"), h.deps), { ok: false, reason: "changed" });
	assert.deepEqual(h.kills, [[-700, "SIGTERM"]]);
	assert.equal(h.scans(), 2);
	assert.equal(h.sleeps.length, 50, "the TERM window ran in full, the KILL window never started");
});

test("an ESRCH on SIGTERM means the process is already gone", async () => {
	const h = harness({
		listeners: [listener(700, 1000, 700)],
		kill: () => {
			throw esrch();
		},
	});

	const result = await stopDiscovered(row("700:1000"), h.deps);

	assert.deepEqual(result, { ok: true, signal: "SIGTERM" });
	assert.deepEqual(h.kills, [[-700, "SIGTERM"]]);
	assert.deepEqual(h.sleeps, [], "there is nothing left to wait for");
});

test("an ESRCH on SIGKILL still counts as stopped", async () => {
	const h = harness({
		listeners: [listener(700, 1000, 700)],
		alive: () => true,
		kill: (_pid, signal) => {
			if (signal === "SIGKILL") throw esrch();
		},
	});

	const result = await stopDiscovered(row("700:1000"), h.deps);

	assert.deepEqual(result, { ok: true, signal: "SIGKILL" });
	assert.equal(h.sleeps.length, 50, "the KILL window is skipped once the pid is gone");
});

test("any other kill failure is a denial", async () => {
	const h = harness({
		listeners: [listener(700, 1000, 700)],
		kill: () => {
			throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
		},
	});

	const result = await stopDiscovered(row("700:1000"), h.deps);

	assert.deepEqual(result, { ok: false, reason: "denied" });
	assert.equal(h.kills.length, 1, "the escalation is never attempted");
	assert.deepEqual(h.sleeps, []);
});

test("an alive probe that throws ESRCH counts as not alive", async () => {
	const h = harness({
		listeners: [],
		alive: () => {
			throw esrch();
		},
	});

	const result = await stopDiscovered(row("700:1000"), h.deps);

	assert.deepEqual(result, { ok: false, reason: "gone" }, "ESRCH is the one error that proves absence");
	assert.deepEqual(h.kills, []);
});

test("an alive probe that throws anything but ESRCH counts as alive", async () => {
	// EPERM means the process exists but belongs to someone else. Treating that
	// as gone would let a stop conclude a live process disappeared; the safe
	// reading is alive, which here means the row was reused.
	for (const code of ["EPERM", "EAGAIN", undefined]) {
		const h = harness({
			listeners: [],
			alive: () => {
				throw Object.assign(new Error("probe failed"), { code });
			},
		});

		const result = await stopDiscovered(row("700:1000"), h.deps);

		assert.deepEqual(result, { ok: false, reason: "changed" }, `code ${String(code)}`);
		assert.deepEqual(h.kills, []);
	}
});

test("an EPERM probe during the grace window keeps waiting instead of declaring victory", async () => {
	// The process ignores SIGTERM and the probe is refused for the whole window.
	// The window must run in full; only then does the second scan decide.
	const h = harness({
		listeners: [listener(700, 1000, 700)],
		alive: () => {
			throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
		},
	});

	const result = await stopDiscovered(row("700:1000"), h.deps);

	assert.deepEqual(result, { ok: true, signal: "SIGKILL" }, "still there with the same identity, so the escalation goes ahead");
	assert.deepEqual(h.kills, [[-700, "SIGTERM"], [-700, "SIGKILL"]]);
	assert.equal(h.sleeps.length, 60, "both windows ran in full");
});
