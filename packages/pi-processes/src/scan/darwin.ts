/**
 * macOS scanner, process first: `ps eww` lists every process with its
 * environment appended to the command, and the lines that carry a pi marker
 * (`PI_SESSION_ID` or `PI_PROC_ID`) become the rows. `lsof` then supplies
 * what `ps` cannot: each marked process's working directory and the TCP ports
 * it listens on.
 *
 * Every command goes through the injected `CommandRunner`, so the scan is a
 * pure function of fixture output and `platform.ts` supplies the real runner.
 * `ps` exposes no absolute start time, so the scanner derives one from the
 * elapsed-time column: `startedAt = now - etime`, which is exact enough to tell
 * a reused pid from the process a row named.
 *
 * Markers are inherited, so a command can leave a whole tree of marked
 * descendants; every marked pid stays a row with its own `ppid` and ports,
 * annotated with its descendant count so the picker can build the tree.
 */
import type { RawListener } from "../types.ts";
import { envValue } from "./procfs/info.ts";
import { annotateChildren } from "./tree.ts";

/** Runs one command and resolves with its exit code and standard output. */
export type CommandRunner = (
	file: string,
	args: string[],
) => Promise<{ code: number; stdout: string }>;

/** A marked process as one `ps eww -axo pid=,ppid=,pgid=,uid=,etime=,command=` line describes it. */
type PsProcess = {
	pid: number;
	ppid: number;
	pgid: number;
	uid: number;
	etimeMs?: number;
	/** The command with the environment suffix cut off. */
	cmdline: string;
	sessionId?: string;
	procId?: string;
};

/** How many pids one `lsof -a -p ...` call may ask about. */
const PID_CHUNK = 50;
/**
 * Where `ps eww` appends the environment to the command. Only a marker
 * preceded by whitespace counts, so an argument that merely contains the text
 * (a grep for it, say) is not mistaken for the environment.
 */
const ENV_START = /\s+(?:PI_SESSION_ID|PI_PROC_ID)=/;
/** `pid ppid pgid uid etime command…`; ps pads the numeric columns with spaces. */
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/;
/** `ps` elapsed time: `[[dd-]hh:]mm:ss`, each part one to three digits. */
const ETIME = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/;
/** The process table with the environment appended to every command. */
const PS_ARGS = ["eww", "-axo", "pid=,ppid=,pgid=,uid=,etime=,command="];
/** The owner's working directory, one `p`/`n` pair per pid. */
const CWD_SUFFIX = ["-d", "cwd", "-Fn"];
/** The listening TCP sockets of the named processes, one `p`/`n` group per pid. */
const LISTEN_SUFFIX = ["-iTCP", "-sTCP:LISTEN", "-Fn"];

/** One `lsof -F` record: the field letter and its value. */
function fields(stdout: string): { field: string; value: string }[] {
	const records: { field: string; value: string }[] = [];
	for (const rawLine of stdout.split("\n")) {
		// lsof terminates some fields with NUL; strip it so the value is clean.
		const line = rawLine.replaceAll("\0", "").trimEnd();
		if (line === "") continue;
		records.push({ field: line.slice(0, 1), value: line.slice(1) });
	}
	return records;
}

/** The port of an `n` address, taken from the digits after the last `:`. */
function portOf(address: string): number | undefined {
	const text = address.slice(address.lastIndexOf(":") + 1);
	if (!/^\d+$/.test(text)) return undefined;
	const port = Number(text);
	return port > 0 && port <= 65_535 ? port : undefined;
}

/**
 * Map the `p<pid>`/`n<address>` groups of `lsof -a -p … -iTCP -sTCP:LISTEN -Fn`
 * to the listening ports of each pid, deduplicated and sorted.
 *
 * A socket listed for IPv4 and IPv6 counts once. A pid with no `n` record
 * (nothing listening, or lsof refused) is absent from the map, which reads as
 * "no ports".
 */
export function parseLsofPorts(stdout: string): Map<number, number[]> {
	const byPid = new Map<number, Set<number>>();
	/** The pid whose `n` records are being read, or `undefined` outside a `p` group. */
	let currentPid: number | undefined;

	for (const { field, value } of fields(stdout)) {
		if (field === "p") {
			const pid = Number(value);
			currentPid = Number.isInteger(pid) && pid > 0 ? pid : undefined;
			continue;
		}
		if (field !== "n" || currentPid === undefined) continue;
		const port = portOf(value);
		if (port === undefined) continue;
		// An entry is created on the first port, so a pid with none is absent.
		let ports = byPid.get(currentPid);
		if (ports === undefined) {
			ports = new Set<number>();
			byPid.set(currentPid, ports);
		}
		ports.add(port);
	}

	return new Map([...byPid].map(([pid, ports]) => [pid, [...ports].sort((a, b) => a - b)]));
}

/** Map the `p<pid>`/`n<cwd>` pairs of `lsof ... -d cwd -Fn` by pid. */
export function parseLsofCwds(stdout: string): Map<number, string> {
	const byPid = new Map<number, string>();
	let pid: number | undefined;

	for (const { field, value } of fields(stdout)) {
		if (field === "p") {
			const parsed = Number(value);
			pid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
			continue;
		}
		if (field !== "n" || pid === undefined || byPid.has(pid)) continue;
		byPid.set(pid, value);
	}

	return byPid;
}

/**
 * `ps` etime (`[[dd-]hh:]mm:ss`) to milliseconds, or `undefined` when the
 * column is not shaped like an elapsed time at all.
 *
 * The three forms `ps` prints are `mm:ss` (under an hour), `hh:mm:ss` (under a
 * day) and `dd-hh:mm:ss`. Each field may be wider than two digits on a busy
 * or long-lived system, so every part is `\d+`.
 */
export function parseEtimeMs(etime: string): number | undefined {
	const match = ETIME.exec(etime);
	if (match === null) return undefined;
	const [, days, hours, minutes, seconds] = match.map((part) => (part === undefined ? 0 : Number(part)));
	return ((days * 24 + hours) * 60 + minutes) * 60_000 + seconds * 1000;
}

/**
 * Read one `ps eww` line into its process, or `undefined` when the line is
 * not a marked process.
 *
 * `command` holds the command followed by the environment, space separated.
 * The environment starts at the first marker, so everything before it is the
 * command line and everything from it on is the environment: the split is
 * what keeps `PI_SESSION_ID=…` out of `cmdline`. The markers are then read
 * with the exact-key lookup the Linux scanner uses, on the environment with
 * its separators turned into NULs, so a value is never taken from a variable
 * that merely ends in the marker's name.
 */
export function parsePsEwwLine(line: string): PsProcess | undefined {
	// Tolerate the line terminator, so the parser accepts a line with or without it.
	const match = PS_LINE.exec(line.trimEnd());
	if (match === null) return undefined;

	const command = match[6];
	const envAt = ENV_START.exec(command)?.index;
	if (envAt === undefined) return undefined;
	const cmdline = command.slice(0, envAt);
	// `ps eww` joins the environment with spaces; `envValue` wants NULs.
	const env = command.slice(envAt).replaceAll(" ", "\0");

	return {
		pid: Number(match[1]),
		ppid: Number(match[2]),
		pgid: Number(match[3]),
		uid: Number(match[4]),
		etimeMs: parseEtimeMs(match[5]),
		cmdline,
		sessionId: envValue(env, "PI_SESSION_ID"),
		procId: envValue(env, "PI_PROC_ID"),
	};
}

/**
 * The marked processes of one `ps eww` output, by pid.
 *
 * A pid that appears twice keeps its first line. Unparsable lines and lines
 * without a marker are dropped here, which is what keeps the system's own
 * daemons out of the monitor.
 */
export function parsePsEww(stdout: string): Map<number, PsProcess> {
	const byPid = new Map<number, PsProcess>();
	for (const line of stdout.split("\n")) {
		const parsed = parsePsEwwLine(line);
		if (parsed === undefined || byPid.has(parsed.pid)) continue;
		byPid.set(parsed.pid, parsed);
	}
	return byPid;
}

/** Run one optional command, treating a non-zero exit or a throw as no output. */
async function attempt(
	run: CommandRunner,
	file: string,
	args: string[],
): Promise<string | undefined> {
	try {
		const { code, stdout } = await run(file, args);
		return code === 0 ? stdout : undefined;
	} catch {
		return undefined;
	}
}

/** Run `lsof` once per chunk of `pids` with `suffix`, merging the maps `parse` returns. */
async function lsofByChunk<T>(
	run: CommandRunner,
	pids: number[],
	suffix: string[],
	parse: (stdout: string) => Map<number, T>,
): Promise<Map<number, T>> {
	const merged = new Map<number, T>();
	for (let start = 0; start < pids.length; start += PID_CHUNK) {
		const chunk = pids.slice(start, start + PID_CHUNK);
		const text = await attempt(run, "lsof", ["-a", "-p", chunk.join(","), ...suffix]);
		if (text === undefined) continue;
		for (const [pid, value] of parse(text)) merged.set(pid, value);
	}
	return merged;
}

/**
 * Collect one `RawListener` per marked pid `ps eww` reports.
 *
 * The process table is required: if it fails, nothing is known and the scan
 * stops with `[]`. The `lsof` calls are best effort — a failed call leaves the
 * cwd undefined or the ports empty while the processes are still reported.
 * Every marked pid is queried, descendants included, since each one is a row
 * of the tree the picker renders.
 *
 * `startedAt` is derived from `ps`'s elapsed time: `now - etime`. It is only
 * as exact as the second `ps` rounds to and the moment `now` was taken, so it
 * identifies a process across scans (a reused pid has a different etime) but
 * is not a precise start timestamp. Without an `etime` it stays undefined.
 */
export async function scanDarwin(run: CommandRunner, now: () => number = Date.now): Promise<RawListener[]> {
	const psText = await attempt(run, "ps", PS_ARGS);
	if (psText === undefined) return [];

	const processes = parsePsEww(psText);
	const pids = [...processes.keys()].sort((a, b) => a - b);
	if (pids.length === 0) return [];

	const cwds = await lsofByChunk(run, pids, CWD_SUFFIX, parseLsofCwds);
	const ports = await lsofByChunk(run, pids, LISTEN_SUFFIX, parseLsofPorts);
	// Read once, after the slow `lsof` calls: the etime is relative to `ps`
	// running, so the clock is taken as close to that as the order allows.
	const at = now();

	return annotateChildren(
		pids.map((pid) => {
			const process = processes.get(pid)!;
			return {
				pid,
				ppid: process.ppid,
				pgid: process.pgid,
				ports: ports.get(pid) ?? [],
				cmdline: process.cmdline,
				cwd: cwds.get(pid),
				startedAt: process.etimeMs === undefined ? undefined : at - process.etimeMs,
				uid: process.uid,
				sessionId: process.sessionId,
				procId: process.procId,
			};
		}),
	);
}
