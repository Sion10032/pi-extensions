import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createLogSink, type LogSink } from "../src/managed/log-file.ts";

/** What a truncated log ends with, after the last byte the cap allowed. */
const MARKER = "\n[pi-processes] log truncated at 8 MB\n";

/** A sink plus the calls it made into its injected filesystem. */
type Recorder = {
	sink: LogSink;
	writes: { path: string; chunk: string }[];
	dirs: string[];
};

/** Build a sink over a fake `write`/`mkdir` that only records its input. */
function recorder(overrides: Partial<Parameters<typeof createLogSink>[0]> = {}): Recorder {
	const writes: { path: string; chunk: string }[] = [];
	const dirs: string[] = [];
	const sink = createLogSink({
		path: "/logs/process.log",
		write: (path, chunk) => writes.push({ path, chunk }),
		mkdir: (dir) => dirs.push(dir),
		...overrides,
	});
	return { sink, writes, dirs };
}

test("tail returns the last N lines", () => {
	const { sink } = recorder();
	sink.append("a\nb\nc\n");
	assert.equal(sink.tail(2), "b\nc");
});

test("partial lines are kept until a newline arrives", () => {
	const { sink } = recorder();
	sink.append("a");
	assert.equal(sink.tail(1), "a");
	sink.append("\n");
	assert.equal(sink.tail(1), "a");
	assert.equal(sink.tail(10), "a");
});

test("writing stops at maxBytes and appends one marker", () => {
	const { sink, writes } = recorder({ maxBytes: 10 });
	sink.append("0123456789ABCDEF");
	assert.equal(writes.length, 2);
	assert.ok(Buffer.byteLength(writes[0]!.chunk, "utf8") <= 10, "data write stays under the cap");
	assert.equal(writes[1]!.chunk, MARKER);
	sink.append("more");
	assert.equal(writes.length, 2, "no data is written after truncation");
	assert.equal(sink.size, 10 + Buffer.byteLength(MARKER, "utf8"));
});

test("close is idempotent", () => {
	const { sink, writes } = recorder();
	sink.append("a\n");
	sink.close();
	assert.doesNotThrow(() => {
		sink.close();
		sink.close();
	});
	sink.append("b\n");
	assert.equal(writes.length, 1);
	assert.equal(sink.tail(5), "a", "the buffer stays readable after close");
});

test("the ring buffer keeps the last maxLines lines", () => {
	const { sink } = recorder({ maxLines: 3 });
	sink.append("1\n2\n3\n4\n5\n");
	assert.equal(sink.tail(10), "3\n4\n5");
});

test("the partial line is the newest tail entry and is not capped away", () => {
	const { sink } = recorder({ maxLines: 3 });
	sink.append("1\n2\n3\n4\n");
	sink.append("5");
	assert.equal(sink.tail(10), "2\n3\n4\n5");
});

test("tail never returns a newline it did not receive", () => {
	const { sink } = recorder();
	sink.append("a\nb\n");
	assert.equal(sink.tail(10), "a\nb");
	assert.equal(sink.tail(1), "b");
});

test("tail with a count below one is empty", () => {
	const { sink } = recorder();
	sink.append("a\nb\n");
	assert.equal(sink.tail(0), "");
	assert.equal(sink.tail(-3), "");
});

test("buffers are decoded as UTF-8", () => {
	const { sink, writes } = recorder();
	sink.append(Buffer.from("héllo\n"));
	assert.equal(writes[0]!.chunk, "héllo\n");
	assert.equal(sink.tail(1), "héllo");
	assert.equal(sink.size, Buffer.byteLength("héllo\n", "utf8"));
});

test("the parent directory is created once, before the first write", () => {
	const { sink, dirs } = recorder();
	assert.deepEqual(dirs, [], "nothing is created by the factory");
	sink.append("a\n");
	sink.append("b\n");
	assert.deepEqual(dirs, ["/logs"]);
});

test("an empty chunk writes nothing and creates no directory", () => {
	const { sink, writes, dirs } = recorder();
	sink.append("");
	assert.equal(writes.length, 0);
	assert.deepEqual(dirs, []);
});

test("a chunk that fits exactly is written whole, without a marker", () => {
	const { sink, writes } = recorder({ maxBytes: 10 });
	sink.append("0123456789");
	assert.deepEqual(
		writes.map((write) => write.chunk),
		["0123456789"],
	);
	assert.equal(sink.size, 10);
	sink.append("x");
	assert.deepEqual(
		writes.map((write) => write.chunk),
		["0123456789", MARKER],
		"only the marker fits once the cap is reached",
	);
});

test("the default write appends to the path and creates its parent", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-processes-log-"));
	try {
		const path = join(root, "nested", "process.log");
		const sink = createLogSink({ path });
		sink.append("hello\n");
		sink.append("world");
		assert.equal(sink.path, path);
		assert.equal(readFileSync(path, "utf8"), "hello\nworld");
		assert.equal(sink.size, Buffer.byteLength("hello\nworld", "utf8"));
		sink.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
