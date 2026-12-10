import assert from "node:assert/strict";
import { test } from "node:test";

import { parseListeningSockets } from "../src/scan/procfs/net-tcp.ts";

/** A /proc/net/tcp table as the kernel prints it, with a few uninteresting rows. */
const fixture = [
	"  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
	"   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 12345 1 0000000000000000 100 0 0 10 0",
	"   1: 00000000000000000000000000000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 67890 1 0000000000000000 100 0 0 10 0",
	"   2: 0100007F:0BB9 00000000:0000 01 00000000:00000000 00:00000000 00000000 1000 0 22222 1 0000000000000000 100 0 0 10 0",
	"   3: 00000000:0BBA 00000000:0000 0A 00000000:00000000",
	"",
].join("\n");

test("keeps only listening rows, IPv4 and IPv6 alike", () => {
	assert.deepEqual(parseListeningSockets(fixture), [
		{ port: 3000, inode: "12345" },
		{ port: 8080, inode: "67890" },
	]);
});

test("the owner uid column is not read: the process, not the socket, is the row", () => {
	// Root-owned and user-owned listeners side by side. Attribution goes the
	// other way now (pid → its sockets), so the uid a socket reports is noise.
	const text = [
		"   0: 00000000:006F 00000000:0000 0A 00000000:00000000 00:00000000 00000000    0 0 11111 1",
		"   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 22222 1",
	].join("\n");
	assert.deepEqual(parseListeningSockets(text), [
		{ port: 111, inode: "11111" },
		{ port: 8080, inode: "22222" },
	]);
});

test("deduplicates by inode and keeps the first port", () => {
	const text = [
		"   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 12345 1",
		"   1: 00000000:270F 00000000:0000 0A 00000000:00000000 00:00000000 00000000    0 0 12345 1",
	].join("\n");
	assert.deepEqual(parseListeningSockets(text), [{ port: 3000, inode: "12345" }]);
});

test("drops port 0, unparsable ports and rows without a separator", () => {
	const text = [
		"   0: 00000000:0000 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 11111 1",
		"   1: 00000000:ZZZZ 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 22222 1",
		"   2: 0000000000000000 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 33333 1",
		"   3: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 44444 1",
	].join("\n");
	assert.deepEqual(parseListeningSockets(text), [{ port: 8080, inode: "44444" }]);
});

test("an empty table yields nothing", () => {
	assert.deepEqual(parseListeningSockets(""), []);
});
