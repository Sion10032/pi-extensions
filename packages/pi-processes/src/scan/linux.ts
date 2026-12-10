/**
 * Linux scanner, process first: walk `/proc/<pid>` and keep the processes that
 * carry a pi marker (`PI_SESSION_ID` or `PI_PROC_ID`) in their environment,
 * then attach the listening ports each one owns through the `socket:[inode]`
 * links in `/proc/<pid>/fd` and the `/proc/net/tcp{,6}` tables.
 *
 * Every filesystem access goes through the injected `ProcFs`, so the scan is a
 * pure function of a fixture and `platform.ts` supplies the real `/proc`
 * reader. The marker is the only source of rows: a process without one (the
 * system's sshd, another user's app, a plain terminal) is never described, and
 * its `stat`, `fd`, `cmdline` or `cwd` are never read. A marked process that
 * listens on nothing is still part of a tree, with `ports: []`.
 *
 * Markers are inherited, so a command can leave a whole tree of marked
 * descendants; every marked pid stays a row, annotated with how many marked
 * descendants it has, and the picker assembles the tree from the `ppid` edges.
 */
import type { RawListener } from "../types.ts";
import { envValue, parseCmdline, parseProcStat, startTimeMs } from "./procfs/info.ts";
import { parseListeningSockets } from "./procfs/net-tcp.ts";
import { annotateChildren } from "./tree.ts";

/** The `/proc` reads the scanner needs, addressed by pid where applicable. */
export type ProcFs = {
	/** Contents of `/proc/net/tcp`, or `undefined` when it cannot be read. */
	netTcp: () => string | undefined;
	/** Contents of `/proc/net/tcp6`, or `undefined` when it cannot be read. */
	netTcp6: () => string | undefined;
	/** Every numeric pid directory under `/proc`. */
	pids: () => number[];
	/** `readlink` results for `/proc/<pid>/fd`, e.g. `socket:[123]`. */
	fdTargets: (pid: number) => string[];
	/** Contents of `/proc/<pid>/stat`. */
	stat: (pid: number) => string | undefined;
	/** Contents of `/proc/<pid>/cmdline`. */
	cmdline: (pid: number) => string | undefined;
	/** Resolved `/proc/<pid>/cwd`, or `undefined` when it is unreadable. */
	cwd: (pid: number) => string | undefined;
	/** Contents of `/proc/<pid>/environ`. */
	environ: (pid: number) => string | undefined;
	/** Real uid parsed out of `/proc/<pid>/status`. */
	uid: (pid: number) => number | undefined;
	/** Boot time from `/proc/stat`, in epoch milliseconds. */
	btimeMs: () => number;
};

/** A `readlink` result that points at a socket, capturing its inode. */
const SOCKET_TARGET = /^socket:\[(.+)\]$/;

/** Run one optional `/proc` read, treating any failure as "not available". */
function attempt<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch {
		return undefined;
	}
}

/**
 * Index the listening sockets of both address families by socket inode.
 *
 * A socket that listens on IPv4 and IPv6 at once appears in both tables with
 * the same inode and port, so the per-inode port list is deduplicated. A table
 * that cannot be read contributes nothing; the walk below still runs, so a
 * marked process is reported without its ports rather than not at all.
 */
function portsByInode(fs: ProcFs): Map<string, number[]> {
	const byInode = new Map<string, number[]>();

	for (const text of [fs.netTcp(), fs.netTcp6()]) {
		if (text === undefined) continue;
		for (const { port, inode } of parseListeningSockets(text)) {
			const ports = byInode.get(inode);
			if (ports === undefined) {
				byInode.set(inode, [port]);
			} else if (!ports.includes(port)) {
				ports.push(port);
			}
		}
	}

	return byInode;
}

/** The markers of one environment, or `undefined` when it carries neither. */
function markersOf(environ: string | undefined): { sessionId: string | undefined; procId: string | undefined } | undefined {
	if (environ === undefined) return undefined;
	const sessionId = envValue(environ, "PI_SESSION_ID");
	const procId = envValue(environ, "PI_PROC_ID");
	if (sessionId === undefined && procId === undefined) return undefined;
	return { sessionId, procId };
}

/** The listening ports of the inodes `targets` point at, sorted. */
function ownedPorts(targets: string[], byInode: Map<string, number[]>): number[] {
	const ports = new Set<number>();
	for (const target of targets) {
		const match = SOCKET_TARGET.exec(target);
		if (match === null) continue;
		for (const port of byInode.get(match[1]) ?? []) ports.add(port);
	}
	return [...ports].sort((a, b) => a - b);
}

/**
 * Collect one `RawListener` per marked pid, annotated with its descendant
 * count so the picker can badge a collapsed row.
 *
 * `environ` is read first for every pid and decides whether the pid is looked
 * at any further: without a marker the pid costs one failed or ignored read
 * and nothing else. For a marked pid, `stat` is required — without a parent,
 * group and start time the row cannot be identified or stopped, so the pid is
 * skipped. The display fields (`cmdline`, `cwd`, `uid`) and the ports are best
 * effort: an unreadable file leaves its field empty or `undefined`, and a pid
 * whose `fd` directory cannot be read contributes no ports.
 *
 * The entries keep their own `ppid` and their own ports: collapsing and port
 * aggregation are display decisions the picker makes, never scan decisions.
 *
 * There are no rows without a pid: every entry names a process that was read,
 * so nothing here is unattributable.
 */
export function scanLinux(fs: ProcFs): RawListener[] {
	const byInode = portsByInode(fs);
	const btimeMs = fs.btimeMs();
	const listeners: RawListener[] = [];

	for (const pid of [...fs.pids()].sort((a, b) => a - b)) {
		const markers = markersOf(attempt(() => fs.environ(pid)));
		if (markers === undefined) continue;

		const statText = attempt(() => fs.stat(pid));
		if (statText === undefined) continue;
		const stat = parseProcStat(statText);
		if (stat === undefined || !Number.isFinite(stat.startTicks)) continue;

		const cmdlineText = attempt(() => fs.cmdline(pid));
		const targets = attempt(() => fs.fdTargets(pid)) ?? [];
		const cwd = attempt(() => fs.cwd(pid));
		const uid = attempt(() => fs.uid(pid));

		listeners.push({
			pid,
			ppid: stat.ppid,
			pgid: stat.pgid,
			ports: ownedPorts(targets, byInode),
			cmdline: cmdlineText === undefined ? "" : parseCmdline(cmdlineText),
			cwd,
			startedAt: startTimeMs(String(stat.startTicks), btimeMs),
			uid,
			sessionId: markers.sessionId,
			procId: markers.procId,
		});
	}

	return annotateChildren(listeners);
}
