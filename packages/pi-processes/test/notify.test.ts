/**
 * Notifications and the `EADDRINUSE` annotation.
 *
 * The notifier is edge-triggered per port: it speaks once when a session-tier
 * listener first shows up and only after the port has been gone for two scans
 * may it speak again. The annotation appends the same hint the `proc` tool
 * prints, but only when the failed output names a port the scan can attribute
 * to a real holder.
 *
 * Everything here is synchronous and timer-free: the notifier is fed explicit
 * scans and the annotation gets its content and output directly.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { annotateBusyPort, createScanNotifier } from "../src/notify.ts";
import type { Listener } from "../src/types.ts";

/** One notification the fake recorded: the text and the level. */
type Note = [text: string, level: "info" | "warning"];

/** A session listener, with only the fields a test cares about overridden. */
function listener(over: Partial<Listener> = {}): Listener {
	return {
		pid: 42,
		ports: [3000],
		cmdline: "npm run dev",
		cwd: "~/p/app",
		tier: "session",
		identity: "42:1000",
		...over,
	};
}

/** A notifier over a list that records every notification it receives. */
function notifier(): { notes: Note[]; onScan(listeners: Listener[]): void; reset(): void } {
	const notes: Note[] = [];
	const created = createScanNotifier({ notify: (text, level) => notes.push([text, level]) });
	return { notes, onScan: created.onScan, reset: created.reset };
}

/** The content a text tool result carries. */
function textContent(text: string): Array<{ type: "text"; text: string }> {
	return [{ type: "text", text }];
}

test("notifies once when a session port appears", () => {
	const n = notifier();
	n.onScan([listener()]);
	n.onScan([listener()]);
	assert.deepEqual(n.notes, [["port 3000 → pid 42 (npm run dev, ~/p/app)", "info"]]);
});

test("a restart on the same port does not notify again", () => {
	const n = notifier();
	n.onScan([listener()]);
	n.onScan([listener({ pid: 43, identity: "43:2000", cmdline: "node server.js" })]);
	assert.deepEqual(n.notes, [["port 3000 → pid 42 (npm run dev, ~/p/app)", "info"]]);
});

test("the port re-arms after two scans without it", () => {
	const n = notifier();
	n.onScan([listener()]);
	n.onScan([]);
	n.onScan([]);
	n.onScan([listener({ pid: 44 })]);
	assert.deepEqual(n.notes, [
		["port 3000 → pid 42 (npm run dev, ~/p/app)", "info"],
		["port 3000 → pid 44 (npm run dev, ~/p/app)", "info"],
	]);
});

test("a one-scan gap does not notify again", () => {
	const n = notifier();
	n.onScan([listener()]);
	n.onScan([]);
	n.onScan([listener()]);
	assert.equal(n.notes.length, 1);
});

test("each port of a listener notifies once, in listener order", () => {
	const n = notifier();
	n.onScan([listener({ ports: [3000, 5173] })]);
	n.onScan([listener({ ports: [3000, 5173] })]);
	assert.deepEqual(n.notes.map(([text]) => text), [
		"port 3000 → pid 42 (npm run dev, ~/p/app)",
		"port 5173 → pid 42 (npm run dev, ~/p/app)",
	]);
});

test("managed and pi listeners never notify: only this session's own processes do", () => {
	const n = notifier();
	n.onScan([
		listener({ tier: "pi", sessionId: "s2", ports: [3001] }),
		listener({ tier: "managed", ports: [3003] }),
	]);
	assert.deepEqual(n.notes, []);
});

test("a session port with an unknown cwd says so", () => {
	const n = notifier();
	n.onScan([listener({ cwd: undefined })]);
	assert.deepEqual(n.notes, [["port 3000 → pid 42 (npm run dev, unknown cwd)", "info"]]);
});

test("reset forgets every port, so the next scan notifies again", () => {
	const n = notifier();
	n.onScan([listener()]);
	n.reset();
	n.onScan([listener()]);
	assert.equal(n.notes.length, 2);
});

test("annotateBusyPort appends one line and never duplicates", () => {
	const content = textContent("Error: listen EADDRINUSE: address already in use :::3000");
	const annotated = annotateBusyPort(content, "Error: listen EADDRINUSE: address already in use :::3000", [listener()]);
	assert.ok(annotated);
	assert.equal(annotated.length, 2);
	assert.deepEqual(annotated[0], content[0]);
	assert.deepEqual(annotated[1], {
		type: "text",
		text: "\n\n[pi-processes] port 3000 is held by pid 42 (npm run dev, ~/p/app) — /procs can stop it",
	});
	// The input is left alone.
	assert.equal(content.length, 1);
	// A second pass sees the marker and stays silent.
	assert.equal(annotateBusyPort(annotated, "EADDRINUSE: 3000", [listener()]), undefined);
});

test("annotateBusyPort keeps image parts and leaves unrelated results alone", () => {
	const image = { type: "image" } as const;
	const content = [{ type: "text", text: "listen EADDRINUSE: address already in use :::3000" } as const, image];
	const annotated = annotateBusyPort([...content], "EADDRINUSE: 3000", [listener()]);
	assert.ok(annotated);
	assert.equal(annotated.length, 3);
	assert.equal(annotated[0], content[0]);
	assert.equal(annotated[1], image);
	assert.equal(annotated[2].type, "text");

	const clean = textContent("vite build finished in 2.1s");
	assert.equal(annotateBusyPort(clean, clean[0].text, [listener()]), undefined);
});

test("annotateBusyPort does not guess when no listener holds the port", () => {
	const content = textContent("EADDRINUSE: 3000");
	assert.equal(annotateBusyPort(content, "EADDRINUSE: 3000", []), undefined);
	assert.equal(annotateBusyPort(content, "EADDRINUSE: 3000", [listener({ ports: [8080] })]), undefined);
});

test("annotateBusyPort uses the first listener that holds the port", () => {
	const content = textContent("EADDRINUSE :::3000");
	const annotated = annotateBusyPort(content, "EADDRINUSE :::3000", [
		listener(),
		listener({ pid: 43, ports: [3000, 5173] }),
	]);
	assert.ok(annotated);
	const last = annotated[annotated.length - 1];
	assert.equal(last.type, "text");
	assert.match(last.text, /pid 42 /);
});

test("annotateBusyPort falls back to the raw output when no text part carries it", () => {
	const image = { type: "image" } as const;
	const annotated = annotateBusyPort([image], "listen EADDRINUSE: address already in use :::3000", [listener()]);
	assert.ok(annotated);
	assert.equal(annotated.length, 2);
	assert.equal(annotated[0], image);
	const last = annotated[annotated.length - 1];
	assert.equal(last.type, "text");
	assert.match(last.text, /^\n\n\[pi-processes\] port 3000 is held by pid 42/);
});
