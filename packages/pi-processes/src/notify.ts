/**
 * Two conveniences that sit on top of a scan: an edge-triggered notification
 * when a session-tier process starts listening, and the `[pi-processes]` line
 * appended to a tool result that failed with `EADDRINUSE`.
 *
 * Both are pure bookkeeping: no timers, no I/O, and the only side effect is
 * the injected `notify`, so the extension wiring can drive them from its own
 * scan loop and tests can feed them scans directly.
 */
import type { Listener } from "./types.ts";
import { busyPortLine, findBusyPort } from "./tool/ports.ts";

/** One part of a tool result, as the annotation sees it. */
export type ContentPart = { type: "text"; text: string } | { type: "image" };

/** The marker a previous annotation leaves behind, used to stay idempotent. */
const MARKER = "[pi-processes]";

/** What one port has done since the notifier last heard about it. */
type PortState = {
	/** Scans in a row without the port; the entry dies at two. */
	misses: number;
	/** Whether the current appearance has already been announced. */
	notified: boolean;
};

/**
 * A notifier that speaks once per port and per appearance.
 *
 * Ports are tracked by number only, so a dev server that restarts on the same
 * port stays quiet: the port never disappeared, so it was never re-armed. A
 * one-scan gap (a reload, a short restart) does not re-arm either — only two
 * consecutive scans without the port drop the state, which also keeps a flaky
 * scanner from producing a stream of notifications.
 */
export function createScanNotifier(deps: {
	notify: (text: string, level: "info" | "warning") => void;
}): {
	onScan(listeners: Listener[]): void;
	reset(): void;
} {
	const ports = new Map<number, PortState>();
	return {
		onScan(listeners: Listener[]): void {
			const seen = new Set<number>();
			for (const l of listeners) {
				if (l.tier !== "session") continue;
				for (const port of l.ports) {
					seen.add(port);
					let state = ports.get(port);
					if (state === undefined) {
						state = { misses: 0, notified: false };
						ports.set(port, state);
					} else {
						state.misses = 0;
					}
					if (state.notified) continue;
					deps.notify(`port ${port} → pid ${l.pid} (${l.cmdline}, ${l.cwd ?? "unknown cwd"})`, "info");
					state.notified = true;
				}
			}
			for (const [port, state] of ports) {
				if (seen.has(port)) continue;
				state.misses += 1;
				if (state.misses >= 2) ports.delete(port);
			}
		},
		reset(): void {
			ports.clear();
		},
	};
}

/**
 * Append the busy-port hint to a tool result, or `undefined` when there is
 * nothing to add.
 *
 * The port is read from the result's own text: that is what the user sees.
 * `output` is only consulted when the result carries no text part at all, so
 * an image-only result can still be annotated. A text part that already holds
 * the marker means either this hook ran before or the `proc` tool wrote the
 * line itself, and both cases must not repeat it. Without a listener that
 * actually holds the port the annotation stays away: the hint names a pid, and
 * guessing one would be worse than saying nothing.
 */
export function annotateBusyPort(
	content: ContentPart[],
	output: string,
	listeners: Listener[],
): ContentPart[] | undefined {
	const text = content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n");
	const port = findBusyPort(text === "" ? output : text);
	if (port === undefined) return undefined;
	if (content.some((part) => part.type === "text" && part.text.includes(MARKER))) return undefined;
	const holder = listeners.find((l) => l.ports.includes(port));
	if (holder === undefined) return undefined;
	return [...content, { type: "text", text: "\n\n" + busyPortLine(port, holder) }];
}
