/**
 * Parser for the Linux listening-socket tables (`/proc/net/tcp` and its TCP6
 * sibling), which the scanner pairs with `/proc/<pid>/fd` to map sockets to
 * processes.
 *
 * The parser is pure: it takes the table text and returns the listening ports
 * tagged with the socket inode, so it can be unit tested against a fixture.
 */

/** A listening TCP socket, identified by the port it accepts on and its inode. */
export type ListeningSocket = { port: number; inode: string };

/** Columns of a table row: `sl local_address rem_address st ... inode ...`. */
const MIN_COLUMNS = 10;
const COLUMN_LOCAL = 1;
const COLUMN_STATE = 3;
const COLUMN_INODE = 9;
/** `0A` is `TCP_LISTEN`; every other state is a connection we do not report. */
const STATE_LISTEN = "0A";

/**
 * Extract the listening sockets from a `/proc/net/tcp` style table.
 *
 * The local address keeps its IPv4 or IPv6 form in the hex prefix, so only the
 * part after the last `:` matters here. Rows are returned in table order and
 * deduplicated by inode with the first sighting winning, because a socket
 * listening on both address families shows up in both tables.
 */
export function parseListeningSockets(text: string): ListeningSocket[] {
	const sockets: ListeningSocket[] = [];
	const seenInodes = new Set<string>();

	for (const line of text.split("\n")) {
		const columns = line.trim().split(/\s+/);
		if (columns.length < MIN_COLUMNS) continue;
		if (columns[COLUMN_STATE] !== STATE_LISTEN) continue;

		const local = columns[COLUMN_LOCAL];
		const separator = local.lastIndexOf(":");
		if (separator < 0) continue;

		const port = Number.parseInt(local.slice(separator + 1), 16);
		if (!Number.isFinite(port) || port === 0) continue;

		const inode = columns[COLUMN_INODE];
		if (seenInodes.has(inode)) continue;
		seenInodes.add(inode);
		sockets.push({ port, inode });
	}

	return sockets;
}
