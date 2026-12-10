/**
 * The EADDRINUSE helpers: pull the busy port out of a failed start's output
 * and say who holds it, in one line the tool can append.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { busyPortLine, findBusyPort } from "../src/tool/ports.ts";
import type { Listener } from "../src/types.ts";

/** A session listener, with only the fields a test cares about overridden. */
function listener(over: Partial<Listener> = {}): Listener {
	return {
		pid: 42,
		ports: [3000],
		cmdline: "node server.js",
		cwd: "/work/app",
		tier: "session",
		identity: "42:1000",
		...over,
	};
}

test("findBusyPort reads the port out of `:::3000`", () => {
	assert.equal(findBusyPort("listen EADDRINUSE: address already in use :::3000"), 3000);
});

test("findBusyPort falls back to the bare number", () => {
	assert.equal(findBusyPort("EADDRINUSE: 3000"), 3000);
});

test("findBusyPort reads the port out of `127.0.0.1:8080`", () => {
	assert.equal(findBusyPort("address already in use 127.0.0.1:8080"), 8080);
});

test("findBusyPort matches the error case-insensitively", () => {
	assert.equal(findBusyPort("error: Address Already In Use: 3100"), 3100);
});

test("findBusyPort uses only the first matching line", () => {
	assert.equal(findBusyPort("nothing yet\nEADDRINUSE: 4000\nEADDRINUSE: 5000"), 4000);
});

test("findBusyPort finds a busy line after unrelated output", () => {
	assert.equal(findBusyPort("starting\nready on :3000\nlisten EADDRINUSE: address already in use :::3000"), 3000);
});

test("findBusyPort answers undefined without the error", () => {
	assert.equal(findBusyPort("VITE v5 ready on http://localhost:5173"), undefined);
});

test("findBusyPort answers undefined for a busy line with no port", () => {
	assert.equal(findBusyPort("Error: EADDRINUSE"), undefined);
});

test("findBusyPort answers undefined for empty output", () => {
	assert.equal(findBusyPort(""), undefined);
});

test("busyPortLine names the holder's pid, command and cwd", () => {
	assert.equal(
		busyPortLine(3000, listener()),
		"[pi-processes] port 3000 is held by pid 42 (node server.js, /work/app) — /procs can stop it",
	);
});

test("busyPortLine says the cwd is unknown when the listener has none", () => {
	assert.equal(
		busyPortLine(3000, listener({ cwd: undefined })),
		"[pi-processes] port 3000 is held by pid 42 (node server.js, unknown cwd) — /procs can stop it",
	);
});

test("busyPortLine without a listener says the holder is not a pi process, which /procs will not show", () => {
	// The scan lists pi-created processes only: a port nobody in the result
	// holds belongs to something pi did not start, and the panel cannot show it.
	assert.equal(
		busyPortLine(3000, undefined),
		"[pi-processes] port 3000 is in use by another process (not started by pi; /procs lists pi processes only)",
	);
});
