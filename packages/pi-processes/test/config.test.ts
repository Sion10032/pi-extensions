import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";

import { DEFAULT_CONFIG, loadConfig } from "../src/config.ts";

let tmp: string;

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "pi-processes-config-"));
});

/** Write `body` as the extension's config file and return its path. */
function write(body: string): string {
	const file = join(tmp, "pi-processes.json");
	writeFileSync(file, body);
	return file;
}

test("missing file returns defaults without a warning", () => {
	assert.deepEqual(loadConfig(join(tmp, "nope.json")).config, DEFAULT_CONFIG);
});

test("malformed JSON returns defaults and one warning", () => {
	const r = loadConfig(write("{nope"));
	assert.deepEqual(r.config, DEFAULT_CONFIG);
	assert.match(r.warning ?? "", /pi-processes\.json/);
});

test("a bad single field falls back alone", () => {
	const r = loadConfig(write(JSON.stringify({ notify: false, maxProcesses: -1 })));
	assert.equal(r.config.notify, false);
	assert.equal(r.config.maxProcesses, DEFAULT_CONFIG.maxProcesses);
	assert.equal(r.warning, undefined);
});
