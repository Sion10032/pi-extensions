/**
 * Shared types for the pi-processes extension.
 *
 * This module is intentionally free of imports and side effects so every other
 * module can depend on it: the platform scanners produce `RawListener`s, the
 * classifier grades them into `Listener`s, and the manager and TUI exchange
 * `ManagedProc`s and `Snapshot`s.
 */

/** How a pi-created process relates to the current pi session. */
export type Tier = "managed" | "session" | "pi";

/**
 * A process created by pi, as reported by a platform scanner before merging.
 *
 * The row is the process, not a socket: `ports` lists the TCP ports it
 * listens on and may well be empty (a worker, a watcher, a build). The
 * `PI_SESSION_ID` / `PI_PROC_ID` markers are what make a process a row at
 * all; a scanner never emits one without either.
 */
export type RawListener = {
	pid: number;
	/** Parent pid, the edge the picker builds its tree from. */
	ppid?: number;
	pgid?: number;
	ports: number[];
	/** Marked descendants of this pid in the same scan; `0` when it is a leaf. */
	children?: number;
	cmdline: string;
	cwd?: string;
	startedAt?: number;
	uid?: number;
	sessionId?: string;
	procId?: string;
};

/** A merged, classified listener as shown by the TUI. */
export type Listener = RawListener & { tier: Tier; identity: string };

/** Lifecycle of a supervised process. */
export type ProcStatus = "running" | "exited" | "failed" | "killed";

/** Whether a supervised process has signalled that it is ready for work. */
export type Readiness = "pending" | "ready" | "unknown";

/** A process started and supervised by this extension. */
export type ManagedProc = {
	id: string;
	name: string;
	command: string;
	cwd: string;
	pid: number;
	pgid: number;
	startedAt: number;
	status: ProcStatus;
	exitCode?: number;
	signal?: string;
	endedAt?: number;
	logPath: string;
	ports: number[];
	urls: string[];
	readiness: Readiness;
	recovered?: boolean;
	pinned?: boolean;
};

/** One row of the monitor: either a supervised process or another pi-created process. */
export type SnapshotRow = {
	kind: "managed" | "listener";
	id?: string;
	pid: number;
	/** Parent pid of a scanned row; managed rows leave it undefined. */
	ppid?: number;
	pgid?: number;
	ports: number[];
	/** Marked descendants of a scanned row; managed rows leave it undefined. */
	children?: number;
	label: string;
	command: string;
	tier: Tier;
	cwd?: string;
	startedAt?: number;
	identity?: string;
	uid?: number;
	/** The pi session that created the process, from its `PI_SESSION_ID` marker. */
	sessionId?: string;
	status?: ProcStatus;
	readiness?: Readiness;
	/** Self-reported URLs of a managed process; the STATE column shows the first. */
	urls?: string[];
	stoppable: boolean;
	recovered?: boolean;
};

/** One complete view of the monitor, rendered as-is by the TUI. */
export type Snapshot = {
	supported: boolean;
	rows: SnapshotRow[];
	managedRunning: number;
	managedFinished: number;
	generatedAt: number;
};
