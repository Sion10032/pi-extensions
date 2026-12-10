/**
 * Process-tree annotation for the platform scanners.
 *
 * Environment markers are inherited, so one `bash` command can leave hundreds
 * of marked descendants (a wine prefix, a build, a container runtime) in the
 * table. The monitor shows them as a tree, which needs every marked process —
 * not just the roots — so this module only annotates the raw entries with how
 * many marker-carrying descendants each one has. The edges themselves are the
 * `ppid` values the scanners already report, and the tree is assembled by the
 * picker from whichever rows survive its scope and query.
 */
import type { RawListener } from "../types.ts";

/**
 * Return every entry, sorted by pid, each with the number of marker-carrying
 * descendants it has inside `entries` (transitive, not counting itself).
 *
 * Ports are left exactly as each entry reported them: a process shows its own
 * sockets, and the picker aggregates them only for the rows it collapses. A pid
 * whose parent is unreadable, unmarked, or simply absent from `entries` is not
 * a descendant of anything here, which is what keeps a leaked listener visible
 * after it is reparented to init.
 *
 * A malformed parent cycle (a stat file that lies) cannot be walked twice: the
 * count stops where the walk started, so the function always terminates.
 */
export function annotateChildren(entries: RawListener[]): RawListener[] {
	const byPid = new Map(entries.map((entry) => [entry.pid, entry]));

	/** Marked children per marked parent; a parent outside the map is no parent. */
	const childrenOf = new Map<number, number[]>();
	for (const entry of entries) {
		if (entry.ppid === undefined || entry.ppid === entry.pid || !byPid.has(entry.ppid)) continue;
		const children = childrenOf.get(entry.ppid);
		if (children === undefined) {
			childrenOf.set(entry.ppid, [entry.pid]);
		} else {
			children.push(entry.pid);
		}
	}

	const counts = new Map<number, number>();
	const walking = new Set<number>();

	/** Marked descendants of `pid`, memoised and cycle-safe. */
	const countOf = (pid: number): number => {
		const known = counts.get(pid);
		if (known !== undefined) return known;
		if (walking.has(pid)) return 0;
		walking.add(pid);
		let total = 0;
		for (const child of childrenOf.get(pid) ?? []) total += 1 + countOf(child);
		walking.delete(pid);
		counts.set(pid, total);
		return total;
	};

	return [...entries]
		.sort((a, b) => a.pid - b.pid)
		.map((entry) => ({ ...entry, children: countOf(entry.pid) }));
}
