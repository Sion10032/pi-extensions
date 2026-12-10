/**
 * Pure post-processing of platform scanner output: merging duplicate rows for
 * the same process and grading each one by how it relates to this session.
 *
 * Both functions are pure and synchronous so they can be unit tested without a
 * real process table; the scanners only collect `RawListener`s, and only for
 * processes that carry a pi marker.
 */
import type { Listener, RawListener, Tier } from "../types.ts";

/**
 * Merge the rows of one process into a single entry, first sighting wins.
 *
 * The pid is the merge key and the ports of every sighting are unioned and
 * sorted. A scanner emits one row per pid, so in practice there is nothing to
 * merge; the union is kept so a scanner (or a test) that reports a process
 * piecewise still ends up with one entry per process.
 */
export function mergeRawByPid(raw: RawListener[]): RawListener[] {
	const byPid = new Map<number, { entry: RawListener; ports: Set<number> }>();
	for (const item of raw) {
		const seen = byPid.get(item.pid);
		if (seen === undefined) {
			byPid.set(item.pid, { entry: { ...item }, ports: new Set(item.ports) });
			continue;
		}
		for (const port of item.ports) seen.ports.add(port);
	}

	return [...byPid.values()]
		.map(({ entry, ports }) => ({ ...entry, ports: [...ports].sort((a, b) => a - b) }))
		.sort((a, b) => a.pid - b.pid);
}

/** What a row is graded against: the current session and the processes it supervises. */
export type ClassifyContext = {
	sessionId: string;
	managedByProcId: ReadonlyMap<string, string>;
	uid: number;
};

/** Grade one merged row, most specific tier first. */
function tierOf(listener: RawListener, ctx: ClassifyContext): Tier {
	if (listener.procId !== undefined && ctx.managedByProcId.has(listener.procId)) return "managed";
	if (listener.sessionId !== undefined && listener.sessionId === ctx.sessionId) return "session";
	return "pi";
}

/** Whether a pi marker of either kind is present on the row. */
function isMarked(listener: RawListener): boolean {
	return listener.sessionId !== undefined || listener.procId !== undefined;
}

/**
 * Merge, filter and grade the scanner output for display.
 *
 * Only pi-created processes are listed: a row with neither a `PI_SESSION_ID`
 * nor a `PI_PROC_ID` marker is dropped, whatever it listens on. Everything
 * that remains is a process some pi session started, so it gets one of the
 * three tiers — `managed` when this session's manager supervises it,
 * `session` when this session's marker is on it, `pi` when another session's
 * is. The result is ordered by pid, whatever the tiers come out as.
 */
export function classify(raw: RawListener[], ctx: ClassifyContext): Listener[] {
	const listeners: Listener[] = [];
	for (const entry of mergeRawByPid(raw)) {
		if (!isMarked(entry)) continue;
		listeners.push({
			...entry,
			tier: tierOf(entry, ctx),
			identity: `${entry.pid}:${entry.startedAt ?? 0}`,
		});
	}
	return listeners;
}
