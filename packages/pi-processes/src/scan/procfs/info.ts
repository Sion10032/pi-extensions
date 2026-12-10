/**
 * Parsers for the per-process files under `/proc/<pid>`: `stat` (parent, group
 * and start time), `cmdline`, `environ` and `status` (owner).
 *
 * Every function here is pure — text in, values out — so the scanner in Task 5
 * can read the files (and fail gracefully) while these stay unit testable.
 */

/** Fields after the command name that must be present before field 22. */
const MIN_STAT_FIELDS = 20;
/** Index of `starttime` once the `pid (comm)` prefix is removed (field 22). */
const STAT_STARTTIME = 19;
/** Longest command line the TUI is willing to render. */
const CMDLINE_LIMIT = 300;
/** Linux `USER_HZ`, the divisor between `starttime` ticks and milliseconds. */
const DEFAULT_CLK_TCK = 100;

/**
 * Parse the interesting fields of `/proc/<pid>/stat`.
 *
 * The second field is the executable name in parentheses and may itself contain
 * spaces and `)`, so the fields are taken after the *last* `)`. Returns
 * `undefined` when the text is not shaped like a stat line at all.
 */
export function parseProcStat(
	text: string,
): { ppid: number; pgid: number; startTicks: number; state: string } | undefined {
	const open = text.indexOf("(");
	const close = text.lastIndexOf(")");
	if (open < 0 || close < 0 || close < open) return undefined;

	const fields = text.slice(close + 1).trim().split(/\s+/);
	if (fields.length < MIN_STAT_FIELDS) return undefined;

	return {
		state: fields[0],
		ppid: Number(fields[1]),
		pgid: Number(fields[2]),
		startTicks: Number(fields[STAT_STARTTIME]),
	};
}

/**
 * Render `/proc/<pid>/cmdline` as a single displayable line.
 *
 * Arguments are NUL separated; the remaining whitespace is collapsed so the
 * result stays one line, and it is cut to 300 characters for the TUI.
 */
export function parseCmdline(raw: string): string {
	return raw
		.replaceAll("\0", " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, CMDLINE_LIMIT);
}

/**
 * Look up an environment variable in the NUL separated `/proc/<pid>/environ`.
 *
 * Only an exact `key=` entry matches, and a key that appears more than once is
 * treated as unknown rather than guessed, since callers use this to attribute a
 * process to a session.
 */
export function envValue(raw: string, key: string): string | undefined {
	const prefix = `${key}=`;
	let found: string | undefined;

	for (const entry of raw.split("\0")) {
		if (!entry.startsWith(prefix)) continue;
		if (found !== undefined) return undefined;
		found = entry.slice(prefix.length);
	}

	return found;
}

/**
 * Convert a `starttime` tick count into an epoch timestamp in milliseconds.
 *
 * `btimeMs` is the boot time from `/proc/stat`, so the process start is boot
 * time plus the ticks elapsed since boot. A non-finite tick count yields `NaN`;
 * the scanner filters those rows out before calling this.
 */
export function startTimeMs(startTicksRaw: string, btimeMs: number, clkTck = DEFAULT_CLK_TCK): number {
	const ticks = Number(startTicksRaw);
	if (!Number.isFinite(ticks)) return Number.NaN;
	return Math.round(btimeMs + (ticks * 1000) / clkTck);
}

/**
 * Read the real user id from `/proc/<pid>/status`.
 *
 * The line is `Uid:\treal\teffective\tsaved\tfs`; the real uid is the one that
 * owns the process from the supervisor's point of view.
 */
export function parseUid(statusText: string): number | undefined {
	for (const line of statusText.split("\n")) {
		if (!line.startsWith("Uid:")) continue;
		const match = /\d+/.exec(line);
		if (match === null) return undefined;
		return Number(match[0]);
	}
	return undefined;
}
