/**
 * Stopping a process the scanner found but this extension does not manage.
 *
 * The caller names a row by its `identity` (`pid:startedAt`) and, because the
 * scan that produced the row may already be stale, this module re-scans before
 * it signals anything. A permission gate runs first: only rows this session
 * or another pi session created (`session` and `pi` tiers), and only rows
 * owned by the current uid, are stoppable, so anything else is refused before
 * any scan or signal. The `managed` tier is refused here too — it has the
 * manager for that — as is any tier that is not one of the two.
 *
 * The stop mirrors the manager: SIGTERM to the process group when the listener
 * leads its own group (else to the single pid), a five second grace window,
 * then SIGKILL and one second more. Every dependency is injected and the
 * module holds no state, so each call is independent and nothing here knows
 * about the manager.
 */
import type { Listener, Tier } from "../types.ts";

/** How long a discovered process gets to honour SIGTERM before SIGKILL, in ms. */
const TERM_GRACE_MS = 5000;
/** How long it gets to honour SIGKILL, in ms. */
const KILL_GRACE_MS = 1000;
/** How often the stop re-checks the pid while it waits, in ms. */
const POLL_MS = 100;

/** What a stop did: one signal that sufficed, or why nothing was signalled. */
export type StopDiscoveredResult =
	| { ok: true; signal: "SIGTERM" | "SIGKILL" }
	| { ok: false; reason: "gone" | "changed" | "denied" };

/** Everything a stop needs from the outside world; all of it injected. */
export type StopDiscoveredDeps = {
	currentUid: number;
	scanFresh: () => Promise<Listener[]>;
	kill: (pid: number, signal: NodeJS.Signals) => void;
	alive: (pid: number) => boolean;
	sleep: (ms: number) => Promise<void>;
};

/** Whether `kill` or `alive` failed because the process no longer exists. */
function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
}

/**
 * The pid in an identity, or `undefined` when it names no process.
 *
 * The identity format is `${pid}:${startedAt}`, so only the part before the
 * first colon is read; anything that is not a non-negative integer is
 * malformed and yields no pid at all, which is never guessed around. A `0`
 * parses but is rejected by the gate below, since a signal to pid 0 would mean
 * the caller's own process group.
 */
function pidOf(identity: string): number | undefined {
	const head = identity.split(":", 1)[0] ?? "";
	if (!/^\d+$/.test(head)) return undefined;
	return Number(head);
}

/**
 * Whether this row may be stopped at all.
 *
 * Only `session` and `pi` rows are pi-created processes outside the manager,
 * and only an exactly matching uid proves ownership: a row without a uid is
 * refused rather than assumed to be ours. A row whose identity parses to pid
 * 0 is refused too, whatever its tier came out as: there is nothing to signal
 * and nothing to prove. An identity that names no pid at all is left to the
 * caller, which reports it as `gone`.
 */
function isPermitted(row: { identity: string; uid?: number; tier: Tier }, deps: StopDiscoveredDeps): boolean {
	if (row.tier !== "session" && row.tier !== "pi") return false;
	if (row.uid === undefined) return false;
	if (row.uid !== deps.currentUid) return false;
	const pid = pidOf(row.identity);
	return pid === undefined || pid > 0;
}

/**
 * Whether `pid` still exists.
 *
 * Only `ESRCH` proves the process is gone. A probe that fails for any other
 * reason — `EPERM` for a process owned by another user, a transient error —
 * counts as alive: the safe error is to keep waiting or to refuse a kill, never
 * to conclude that a live process disappeared.
 */
function isAlive(deps: StopDiscoveredDeps, pid: number): boolean {
	try {
		return deps.alive(pid);
	} catch (error) {
		return !isMissing(error);
	}
}

/** One wait window: `true` once `pid` is gone, polling every `POLL_MS`. */
async function waitForExit(deps: StopDiscoveredDeps, pid: number, ms: number): Promise<boolean> {
	for (let waited = 0; waited < ms; waited += POLL_MS) {
		if (!isAlive(deps, pid)) return true;
		await deps.sleep(POLL_MS);
	}
	return !isAlive(deps, pid);
}

/** How a signal delivery ended: delivered, already gone, or refused. */
type Delivery = "sent" | "missing" | "failed";

/** Send `sig` to `target`, reporting an already gone process as `missing`. */
function deliver(deps: StopDiscoveredDeps, target: number, sig: NodeJS.Signals): Delivery {
	try {
		deps.kill(target, sig);
		return "sent";
	} catch (error) {
		return isMissing(error) ? "missing" : "failed";
	}
}

/**
 * Stop one row the scanner found, if this user is allowed to and the process is
 * still the one the row named.
 *
 * The order matters: the tier/uid/pid gate runs before the scan, so a refused
 * row is never looked up and never signalled. The fresh scan decides whether
 * the identity still exists; a pid that is alive without its identity having
 * moved means the row was reused by another process (`changed`), and anything
 * else means it is `gone`. Only an identity match is signalled, and it is
 * signalled by its fresh pid and pgid rather than by anything the row carried.
 *
 * A process that leads its own group is signalled as `-pid` so the shell's
 * children are reached too; otherwise only its own pid is signalled. SIGTERM
 * gets five seconds. If the process is still alive after that, the identity is
 * proven again with a second fresh scan before SIGKILL — the pid may have been
 * reused by something else during the grace window — and a row whose identity
 * moved is refused as `changed` without the kill. SIGKILL then gets one more
 * second. An `ESRCH` at either signal means the process vanished, which is the
 * outcome a stop wanted, while any other kill failure is reported as `denied`
 * because nothing was delivered.
 */
export async function stopDiscovered(
	row: { identity: string; uid?: number; tier: Tier },
	deps: StopDiscoveredDeps,
): Promise<StopDiscoveredResult> {
	if (!isPermitted(row, deps)) return { ok: false, reason: "denied" };

	const listeners = await deps.scanFresh();
	const listener = listeners.find((entry) => entry.identity === row.identity);
	if (listener === undefined) {
		const pid = pidOf(row.identity);
		// A malformed identity, or one for pid 0 that slipped past the gate: no
		// process is named, so nothing is probed and nothing is signalled.
		if (pid === undefined || pid <= 0) return { ok: false, reason: "gone" };
		return { ok: false, reason: isAlive(deps, pid) ? "changed" : "gone" };
	}

	const pid = listener.pid;
	// The group is what reaches a shell's children, but only a process that is
	// its own group leader has a group worth signalling.
	const target = listener.pgid === pid ? -pid : pid;

	const term = deliver(deps, target, "SIGTERM");
	if (term === "missing") return { ok: true, signal: "SIGTERM" };
	if (term === "failed") return { ok: false, reason: "denied" };
	if (await waitForExit(deps, pid, TERM_GRACE_MS)) return { ok: true, signal: "SIGTERM" };

	// Still alive after the whole grace window: the pid has been unattended for
	// five seconds, long enough to have been reused had it died. Prove the
	// identity again before the irreversible signal.
	const confirmed = (await deps.scanFresh()).find((entry) => entry.identity === row.identity);
	if (confirmed === undefined) return { ok: false, reason: "changed" };

	const kill = deliver(deps, target, "SIGKILL");
	if (kill === "failed") return { ok: false, reason: "denied" };
	if (kill === "missing") return { ok: true, signal: "SIGKILL" };
	await waitForExit(deps, pid, KILL_GRACE_MS);
	return { ok: true, signal: "SIGKILL" };
}
