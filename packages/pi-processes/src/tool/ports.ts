/**
 * Reading a failed start's `EADDRINUSE` output: which port could not be bound
 * and, when the scanner knows, who holds it.
 *
 * The `proc` tool and the `/procs` command both append the same one-line hint,
 * so the parsing and the wording live here instead of in either caller.
 */
import type { Listener } from "../types.ts";

/** The two spellings Node and most servers use for a refused bind. */
const BUSY_RE = /EADDRINUSE|address already in use/i;
/** A port written together with a host, e.g. `:::3000` or `127.0.0.1:8080`. */
const COLON_PORT_RE = /:(\d{2,5})\b/;
/** A port written on its own, e.g. `EADDRINUSE: 3000`. */
const BARE_PORT_RE = /\b(\d{2,5})\b/;

/**
 * The port named by the first `EADDRINUSE` / "address already in use" line of
 * `output`, preferring a `host:port` form over a bare number.
 *
 * Only the first busy line is read: a start binds one port at a time, and a
 * later line is either a retry or noise. Output without the error, or a busy
 * line that carries no port, yields `undefined` rather than a guess.
 */
export function findBusyPort(output: string): number | undefined {
	for (const line of output.split("\n")) {
		if (!BUSY_RE.test(line)) continue;
		const match = COLON_PORT_RE.exec(line) ?? BARE_PORT_RE.exec(line);
		return match === null ? undefined : Number(match[1]);
	}
	return undefined;
}

/**
 * One line naming a busy port, for a tool result: who holds it when the
 * scan found a pi process on it, and a pointer at the panel when it did not.
 *
 * The scan lists pi-created processes only, so a port with no holder in the
 * result is held by something pi did not start (a system service, another
 * user's process); the panel will not show it either, and the line says so.
 */
export function busyPortLine(port: number, listener: Listener | undefined): string {
	if (listener === undefined) {
		return `[pi-processes] port ${port} is in use by another process (not started by pi; /procs lists pi processes only)`;
	}
	const cwd = listener.cwd ?? "unknown cwd";
	return `[pi-processes] port ${port} is held by pid ${listener.pid} (${listener.cmdline}, ${cwd}) — /procs can stop it`;
}
