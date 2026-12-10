/**
 * Process-tree annotation shared by the platform scanners.
 *
 * The scanners emit one row per marked process; this module only counts how
 * many marked descendants each row has, so the picker can badge a collapsed
 * row without re-deriving the tree from a collapsed set.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { annotateChildren } from "../src/scan/tree.ts";
import type { RawListener } from "../src/types.ts";

/** A raw row with only the fields an annotation test needs. */
function raw(pid: number, ppid: number | undefined, ports: number[] = []): RawListener {
	return { pid, ppid, ports, cmdline: `proc ${pid}` };
}

test("annotateChildren keeps every entry, sorted by pid", () => {
	const annotated = annotateChildren([raw(20, 1), raw(10, 1), raw(12, 10)]);
	assert.deepEqual(
		annotated.map((entry) => entry.pid),
		[10, 12, 20],
	);
});

test("annotateChildren counts marked descendants transitively and never itself", () => {
	// A → B → C, plus an independent E: A counts both descendants, B counts
	// one, and C and E count none.
	const annotated = annotateChildren([raw(10, 1), raw(11, 10), raw(12, 11), raw(20, 1)]);
	assert.deepEqual(
		annotated.map((entry) => [entry.pid, entry.children]),
		[
			[10, 2],
			[11, 1],
			[12, 0],
			[20, 0],
		],
	);
});

test("annotateChildren leaves each process's own ports alone", () => {
	const annotated = annotateChildren([raw(10, 1, []), raw(11, 10, [3000]), raw(20, 1, [8080])]);
	assert.deepEqual(
		annotated.map((entry) => [entry.pid, entry.ports]),
		[
			[10, []],
			[11, [3000]],
			[20, [8080]],
		],
		"the root does not inherit its child's socket",
	);
});

test("annotateChildren counts only parents inside the set", () => {
	// 40's parent 39 was not collected, so 40 is nobody's descendant.
	const annotated = annotateChildren([raw(40, 39)]);
	assert.deepEqual(annotated.map((entry) => entry.children), [0]);
});

test("annotateChildren terminates on a malformed parent cycle", () => {
	// A stat file that lies: two pids claiming each other as parent. The count
	// stops where the walk started, so no row and no caller hangs.
	const annotated = annotateChildren([raw(10, 11), raw(11, 10), raw(20, 20)]);
	assert.deepEqual(
		annotated.map((entry) => entry.pid),
		[10, 11, 20],
	);
	for (const entry of annotated) assert.ok((entry.children ?? 0) >= 0);
});
