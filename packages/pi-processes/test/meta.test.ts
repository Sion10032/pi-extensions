import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { listMeta, metaPath, readMeta, writeMeta, type ProcMeta } from "../src/managed/meta.ts";

/** A fresh metadata directory, removed again when `body` returns. */
function withLogDir(body: (logDir: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "pi-processes-meta-"));
	try {
		body(join(root, "logs"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

/** A complete metadata record for process 1. */
function sample(overrides: Partial<ProcMeta> = {}): ProcMeta {
	return {
		id: "proc_1",
		name: "web",
		command: "npm run dev",
		cwd: "/proj",
		pid: 4321,
		pgid: 4320,
		startedAt: 1_700_000_000_000,
		logPath: "/logs/proc_1.log",
		...overrides,
	};
}

test("round-trips a meta file", () => {
	withLogDir((logDir) => {
		const meta = sample();
		writeMeta(logDir, meta);
		assert.equal(metaPath(logDir, "proc_1"), join(logDir, "proc_1.json"));
		assert.deepEqual(readMeta(logDir, "proc_1"), meta);
		assert.equal(readFileSync(metaPath(logDir, "proc_1"), "utf8"), JSON.stringify(meta));
	});
});

test("writeMeta creates a missing log directory", () => {
	withLogDir((logDir) => {
		writeMeta(logDir, sample());
		assert.deepEqual(readdirSync(logDir), ["proc_1.json"]);
	});
});

test("writeMeta overwrites instead of merging", () => {
	withLogDir((logDir) => {
		writeMeta(logDir, sample());
		writeMeta(logDir, sample({ name: "api", pid: 99 }));
		assert.deepEqual(readMeta(logDir, "proc_1"), sample({ name: "api", pid: 99 }));
	});
});

test("readMeta returns undefined for an unknown id and a missing directory", () => {
	withLogDir((logDir) => {
		assert.equal(readMeta(logDir, "proc_7"), undefined);
		writeMeta(logDir, sample());
		assert.equal(readMeta(logDir, "proc_2"), undefined);
	});
});

test("extra fields are preserved", () => {
	withLogDir((logDir) => {
		const stored = { ...sample(), pinned: true, ports: [3000] };
		mkdirSync(logDir, { recursive: true });
		writeFileSync(metaPath(logDir, "proc_1"), JSON.stringify(stored), "utf8");
		assert.deepEqual(readMeta(logDir, "proc_1"), stored);
	});
});

test("a corrupt meta file is ignored", () => {
	withLogDir((logDir) => {
		mkdirSync(logDir, { recursive: true });
		writeFileSync(metaPath(logDir, "proc_1"), "{", "utf8");
		assert.equal(readMeta(logDir, "proc_1"), undefined);
		assert.deepEqual(listMeta(logDir), []);
	});
});

test("a meta file without a string id or numeric pid is ignored", () => {
	withLogDir((logDir) => {
		mkdirSync(logDir, { recursive: true });
		const bad = [
			"null",
			"[]",
			'"text"',
			JSON.stringify({ ...sample(), id: 1 }),
			JSON.stringify({ ...sample(), pid: "4321" }),
			JSON.stringify({ pid: 4321 }),
			JSON.stringify({ id: "proc_1" }),
		];
		bad.forEach((body, at) => {
			writeFileSync(join(logDir, `proc_${at + 1}.json`), body, "utf8");
		});
		assert.deepEqual(listMeta(logDir), []);
	});
});

test("an unreadable meta file is ignored", () => {
	withLogDir((logDir) => {
		mkdirSync(join(logDir, "proc_1.json"), { recursive: true });
		assert.equal(readMeta(logDir, "proc_1"), undefined);
		assert.deepEqual(listMeta(logDir), []);
	});
});

test("listMeta on a missing directory is empty", () => {
	withLogDir((logDir) => {
		assert.deepEqual(listMeta(logDir), []);
	});
});

test("listMeta ignores non-json and non-proc_ files", () => {
	withLogDir((logDir) => {
		mkdirSync(logDir, { recursive: true });
		writeMeta(logDir, sample());
		writeFileSync(join(logDir, "proc_2.log"), "output", "utf8");
		writeFileSync(join(logDir, "notes.txt"), "hi", "utf8");
		writeFileSync(join(logDir, "other.json"), JSON.stringify(sample({ id: "proc_9", pid: 9 })), "utf8");
		writeFileSync(join(logDir, "proc_x.json"), JSON.stringify(sample({ id: "proc_x", pid: 8 })), "utf8");
		writeFileSync(join(logDir, "proc_3.json.tmp"), JSON.stringify(sample({ id: "proc_3", pid: 7 })), "utf8");
		assert.deepEqual(
			listMeta(logDir).map((meta) => meta.id),
			["proc_1"],
		);
	});
});

test("listMeta orders by id, not by insertion or directory order", () => {
	withLogDir((logDir) => {
		const extra = sample({ id: "proc_10", pid: 30, logPath: "/logs/proc_10.log" });
		for (const meta of [extra, sample({ id: "proc_2", pid: 20 }), sample()]) writeMeta(logDir, meta);
		assert.deepEqual(
			listMeta(logDir).map((meta) => meta.id),
			["proc_1", "proc_10", "proc_2"],
		);
		assert.deepEqual(listMeta(logDir)[1], extra);
	});
});

test("metaPath rejects ids that escape the directory", () => {
	withLogDir((logDir) => {
		for (const id of ["../x", "", "proc_", "proc_1/../x", "proc_1.json", "PROC_1", "/proc_1", "proc_1 "]) {
			assert.throws(() => metaPath(logDir, id), new Error("invalid process id"), id);
		}
		assert.doesNotThrow(() => metaPath(logDir, "proc_0"));
		assert.doesNotThrow(() => metaPath(logDir, "proc_123"));
	});
});

test("readMeta and writeMeta refuse an invalid id before touching the disk", () => {
	withLogDir((logDir) => {
		assert.throws(() => readMeta(logDir, "../x"), new Error("invalid process id"));
		assert.throws(() => writeMeta(logDir, sample({ id: "../x" })), new Error("invalid process id"));
		assert.equal(existsSync(logDir), false, "nothing was created");
	});
});
