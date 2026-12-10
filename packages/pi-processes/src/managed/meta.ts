/**
 * One JSON file per managed process, holding everything a later session needs
 * to re-adopt a survivor: its identity, how it was started, and where its log
 * lives.
 *
 * The manager (Task 10) writes the file right after a successful spawn; session
 * start (Task 13) lists the directory, checks which pids still run, and adopts
 * the ones that do. Reads are deliberately forgiving — a half-written or
 * hand-edited file is ignored rather than thrown — so one bad record can never
 * break adoption of the rest.
 *
 * The identity in the file is also the file name, so `metaPath` rejects
 * anything that is not a process id and validates before it joins paths: a
 * hostile or corrupt id can never escape the log directory.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What is persisted for one managed process. */
export type ProcMeta = {
	id: string;
	name: string;
	command: string;
	cwd: string;
	pid: number;
	pgid: number;
	startedAt: number;
	logPath: string;
};

/** The only ids that may become file names. */
const ID_PATTERN = /^proc_\d+$/;
/** The only directory entries `listMeta` reads. */
const FILE_PATTERN = /^proc_\d+\.json$/;

/**
 * The metadata file for `id` inside `logDir`. Throws for an id that is not a
 * process id, before any path is built, so `../x` cannot address another file.
 */
export function metaPath(logDir: string, id: string): string {
	if (!ID_PATTERN.test(id)) throw new Error("invalid process id");
	return join(logDir, `${id}.json`);
}

/**
 * Persist `meta`, creating `logDir` when it does not exist. The file is
 * replaced, never merged: the caller always writes the record in full.
 */
export function writeMeta(logDir: string, meta: ProcMeta): void {
	const path = metaPath(logDir, meta.id);
	mkdirSync(logDir, { recursive: true });
	writeFileSync(path, JSON.stringify(meta), "utf8");
}

/**
 * The metadata stored for `id`, or `undefined` when the file is missing,
 * unreadable, not JSON, or not shaped like a record. Fields this module does
 * not know about are kept, so newer writers stay readable.
 */
export function readMeta(logDir: string, id: string): ProcMeta | undefined {
	const path = metaPath(logDir, id);
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	if (typeof record.id !== "string" || typeof record.pid !== "number") return undefined;
	return value as ProcMeta;
}

/**
 * Every readable record in `logDir`, ordered by id ascending. A missing or
 * unreadable directory, and any entry that is not a metadata file, yields
 * nothing. Ordering is lexicographic on the id, so `proc_10` precedes `proc_2`;
 * it is stable across sessions and never depends on directory order.
 */
export function listMeta(logDir: string): ProcMeta[] {
	let names: string[];
	try {
		names = readdirSync(logDir);
	} catch {
		return [];
	}
	const metas: ProcMeta[] = [];
	for (const name of names) {
		if (!FILE_PATTERN.test(name)) continue;
		const meta = readMeta(logDir, name.slice(0, -".json".length));
		if (meta !== undefined) metas.push(meta);
	}
	return metas.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
