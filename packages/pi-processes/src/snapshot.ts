/**
 * Snapshot construction for the monitor.
 *
 * A snapshot is a plain, deterministic view of what the extension supervises
 * and what the scanner found. Only running managed processes become rows: a
 * failed or exited entry stays in the manager (so `proc output` still reads its
 * log) but would look like a live service in the list. Managed rows come first
 * in manager order; the other pi processes follow in scan order, minus any pid
 * a running managed process already owns, so one process never produces two
 * rows. `managedFinished` counts the hidden entries.
 *
 * `stoppable` mirrors the gate in `stop/discovered.ts`: a managed row always
 * is, any other row only when its pid names a process and its uid is exactly
 * the current one — an unknown uid is never proof of ownership, and a row
 * with pid 0 names no process to signal. The tier plays no part: a process
 * another pi session started is as stoppable as one this session leaked, since
 * both were created by pi and belong to the same user.
 */
import type { Listener, ManagedProc, Snapshot, SnapshotRow } from "./types.ts";

/** Whether a scanned row may be stopped by the current user. */
function stoppable(listener: Listener, currentUid: number): boolean {
	return listener.pid > 0 && (listener.tier === "session" || listener.tier === "pi") && listener.uid === currentUid;
}

/** Build the complete row list and counters the TUI renders as-is. */
export function buildSnapshot(o: {
	supported: boolean;
	managed: ManagedProc[];
	/** The pi session the snapshot is built for; labels the managed rows. */
	sessionId?: string;
	listeners: Listener[];
	currentUid: number;
	now?: number;
}): Snapshot {
	const running = o.managed.filter((proc) => proc.status === "running");
	const managedPids = new Set(running.map((proc) => proc.pid));
	const rows: SnapshotRow[] = [];

	for (const proc of running) {
		rows.push({
			kind: "managed",
			id: proc.id,
			pid: proc.pid,
			pgid: proc.pgid,
			ports: [...proc.ports],
			label: proc.name,
			command: proc.command,
			tier: "managed",
			cwd: proc.cwd,
			startedAt: proc.startedAt,
			// The session is the manager's, which the caller names.
			sessionId: o.sessionId,
			status: proc.status,
			readiness: proc.readiness,
			urls: [...proc.urls],
			stoppable: true,
			recovered: proc.recovered,
		});
	}

	for (const listener of o.listeners) {
		if (managedPids.has(listener.pid)) continue;
		rows.push({
			kind: "listener",
			pid: listener.pid,
			ppid: listener.ppid,
			pgid: listener.pgid,
			ports: [...listener.ports],
			children: listener.children,
			label: listener.cmdline,
			command: listener.cmdline,
			tier: listener.tier,
			cwd: listener.cwd,
			startedAt: listener.startedAt,
			identity: listener.identity,
			uid: listener.uid,
			sessionId: listener.sessionId,
			stoppable: stoppable(listener, o.currentUid),
		});
	}

	return {
		supported: o.supported,
		rows,
		managedRunning: running.length,
		// Finished entries are hidden from the rows but still counted here.
		managedFinished: o.managed.length - running.length,
		generatedAt: o.now ?? Date.now(),
	};
}
