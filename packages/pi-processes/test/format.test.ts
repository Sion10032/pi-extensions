/**
 * Display helpers for the `/procs` panel.
 *
 * Everything here is pure and returns plain strings: no theme, no ANSI, no
 * terminal queries. Width handling itself now lives in pi-tui, so these tests
 * only pin the small helpers the panel still uses.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { formatAge, tildePath } from "../src/tui/format.ts";

test("formatAge boundaries", () => {
	assert.equal(formatAge(9_000), "9s");
	assert.equal(formatAge(180_000), "3m");
	assert.equal(formatAge(7_200_000), "2h");
	assert.equal(formatAge(345_600_000), "4d");
	assert.equal(formatAge(59_999), "59s");
	assert.equal(formatAge(3_599_999), "59m");
	assert.equal(formatAge(86_399_999), "23h");
	assert.equal(formatAge(0), "0s");
	assert.equal(formatAge(-5_000), "0s");
});

test("tildePath only replaces the home prefix", () => {
	assert.equal(tildePath("/home/u/p", "/home/u"), "~/p");
	assert.equal(tildePath("/home/u", "/home/u"), "~");
	assert.equal(tildePath("/home/ux", "/home/u"), "/home/ux");
	assert.equal(tildePath("/srv/app", "/home/u"), "/srv/app");
});
