/**
 * Pure display helpers for the `/procs` picker.
 *
 * Nothing here touches the terminal or knows about a theme: the picker styles
 * and truncates its own ANSI-safe lines with pi-tui, while these helpers cover
 * how to shorten a path or an age for a single row.
 */

/** Render a duration as one short unit: `9s`, `3m`, `2h`, `4d`. */
export function formatAge(ms: number): string {
	const [unit, suffix] =
		ms < 60_000
			? [1_000, "s"]
			: ms < 3_600_000
				? [60_000, "m"]
				: ms < 86_400_000
					? [3_600_000, "h"]
					: [86_400_000, "d"];
	return `${Math.max(0, Math.floor(ms / unit))}${suffix}`;
}

/** Replace the home directory prefix with `~`, and nothing else. */
export function tildePath(path: string, home: string): string {
	if (path === home) return "~";
	if (path.startsWith(home + "/")) return "~/" + path.slice(home.length + 1);
	return path;
}
