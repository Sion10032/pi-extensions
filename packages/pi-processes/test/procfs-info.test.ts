import assert from "node:assert/strict";
import { test } from "node:test";

import {
	envValue,
	parseCmdline,
	parseProcStat,
	parseUid,
	startTimeMs,
} from "../src/scan/procfs/info.ts";

/**
 * A `/proc/<pid>/stat` line. The command name in parentheses holds a space and
 * a `)`, so the parser must split after the *last* `)` rather than the first.
 * starttime is field 22 overall, which is index 19 after the command name.
 */
const statLine = [
	"42 (my proc) S 1 42 42 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 12345 6789 1234",
	"0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0",
].join(" ");

test("parseProcStat reads the fields after the last `)`", () => {
	assert.deepEqual(parseProcStat(statLine), {
		ppid: 1,
		pgid: 42,
		startTicks: 12345,
		state: "S",
	});
});

test("parseProcStat survives a command name that ends with `)`", () => {
	const text = "7 (weird) name)) R 2 7 7 0 -1 0 1 2 3 4 5 6 7 8 9 10 11 12 999 0";
	assert.deepEqual(parseProcStat(text), {
		ppid: 2,
		pgid: 7,
		startTicks: 999,
		state: "R",
	});
});

test("parseProcStat rejects text without parentheses or too few fields", () => {
	assert.equal(parseProcStat("42 my proc S 1 42 42 0 -1 4194560"), undefined);
	assert.equal(parseProcStat("42 (my proc S 1 42 42 0 -1 4194560"), undefined);
	assert.equal(parseProcStat("42 (my proc) S 1 42 42 0 -1 4194560 100 0 0 0"), undefined);
	assert.equal(parseProcStat(""), undefined);
});

test("parseCmdline turns NUL separators into a trimmed, collapsed string", () => {
	assert.equal(parseCmdline("node\0app.js\0"), "node app.js");
	assert.equal(parseCmdline("node\0\0\0app.js\0"), "node app.js");
	assert.equal(parseCmdline(""), "");
	assert.equal(parseCmdline("\0\0"), "");
});

test("parseCmdline truncates to 300 characters", () => {
	const raw = `${"a".repeat(200)}\0${"b".repeat(199)}\0`;
	const parsed = parseCmdline(raw);
	assert.equal(parsed.length, 300);
	assert.equal(parsed, `${"a".repeat(200)} ${"b".repeat(99)}`);
});

test("envValue matches an exact key only", () => {
	assert.equal(envValue("A=1\0PI_SESSION_ID=s1\0", "PI_SESSION_ID"), "s1");
	assert.equal(envValue("NOTE=A=1 PI_SESSION_ID=x\0", "PI_SESSION_ID"), undefined);
	assert.equal(envValue("PI_SESSION_IDX=s1\0", "PI_SESSION_ID"), undefined);
	assert.equal(envValue("A=1\0", "PI_SESSION_ID"), undefined);
	assert.equal(envValue("", "PI_SESSION_ID"), undefined);
});

test("envValue rejects duplicate keys and returns empty values as empty", () => {
	assert.equal(envValue("K=1\0K=2\0", "K"), undefined);
	assert.equal(envValue("K=\0", "K"), "");
});

test("startTimeMs converts ticks since boot into an epoch timestamp", () => {
	assert.equal(startTimeMs("250", 1_000_000, 100), 1_002_500);
	assert.equal(startTimeMs("250", 1_000_000), 1_002_500);
	assert.equal(startTimeMs("1", 1_000_000, 3), 1_000_333);
});

test("startTimeMs yields NaN when the tick count is not finite", () => {
	assert.ok(Number.isNaN(startTimeMs("not-a-number", 1_000_000)));
	assert.ok(Number.isNaN(startTimeMs("12abc", 1_000_000)));
});

test("parseUid reads the first integer of the Uid line", () => {
	assert.equal(parseUid("Name:\tpi\nUid:\t1000\t1000\t1000\t1000\n"), 1000);
	assert.equal(parseUid("Uid:\t0\t1\t2\t3\nName:\troot\n"), 0);
});

test("parseUid returns undefined when the Uid line is absent", () => {
	assert.equal(parseUid("Name:\tpi\nGid:\t1000\t1000\t1000\t1000\n"), undefined);
	assert.equal(parseUid(""), undefined);
});
