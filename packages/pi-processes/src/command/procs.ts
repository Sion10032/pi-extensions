/**
 * The `/procs` slash command: open the process monitor in the editor slot, like `/sessions`.
 *
 * The command holds no state beyond the last scan result. It reads the manager
 * on each open (the extension fills it at `session_start`), takes one scan
 * before handing the picker over so the first render is populated, and gives the
 * picker a `refresh` closure so every later repaint re-scans.
 *
 * A scan failure never keeps the picker from opening: an empty, supported
 * result is shown instead, and a later failed refresh keeps the previous rows.
 * Every stop goes through the manager for a supervised row and through
 * `stopDiscovered` for a listener, with the row's identity, uid and tier, so the
 * permission gate stays in one place.
 *
 * Nothing here talks to pi-web; the picker is the whole surface.
 */
import { homedir } from "node:os";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import type { Config } from "../config.ts";
import type { ProcessManager } from "../managed/manager.ts";
import type { ScanResult } from "../scan/index.ts";
import { buildSnapshot } from "../snapshot.ts";
import { ProcessPicker } from "../tui/picker.ts";
import type { Tier } from "../types.ts";

/** What the command needs from the extension; the package index supplies it. */
export type ProcsCommandDeps = {
	/** The session's manager, or `undefined` before `session_start`. */
	manager: () => ProcessManager | undefined;
	/** The live session's id, or `undefined` before `session_start`; labels the managed rows. */
	sessionId: () => string | undefined;
	/** Metadata for another session id, used by the picker's scopes and labels. */
	sessionInfo: (id: string) => { name?: string; cwd?: string; firstMessage?: string } | undefined;
	/** Bumped whenever `sessionInfo` changes, so an open picker re-reads it. */
	sessionInfoVersion: () => number;
	scan: () => Promise<ScanResult>;
	stopDiscovered: (row: { identity: string; uid?: number; tier: Tier }) => Promise<{ ok: boolean; reason?: string }>;
	config: Config;
};

/** The result shown when the scanner fails: supported, but nothing found. */
const EMPTY_RESULT: ScanResult = { supported: true, listeners: [] };

/** The number of log lines the detail view asks the manager for. */
const LOG_LINES = 40;

/**
 * Register the `/procs` command.
 *
 * The handler never throws: a missing session is a warning and any other
 * failure becomes an error notification, because a thrown command handler loses
 * the message the user needs.
 */
export function registerProcsCommand(pi: ExtensionAPI, deps: ProcsCommandDeps): void {
	pi.registerCommand("procs", {
		description: "Show managed and discovered processes",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			try {
				const manager = deps.manager();
				if (!manager) {
					ctx.ui.notify("no active session yet", "warning");
					return;
				}

				let current: ScanResult;
				try {
					current = await deps.scan();
				} catch {
					// The picker must still open, even when the scanner cannot run.
					current = { ...EMPTY_RESULT, listeners: [] };
				}

				const refresh = async () => {
					try {
						current = await deps.scan();
					} catch {
						// Keep the previous snapshot: a transient failure must not blank the list.
					}
				};

				// The picker groups rows by session in the All scope, so it needs the
				// same id the snapshot labels the managed rows with.
				const sessionId = deps.sessionId() ?? "";

				await ctx.ui.custom((tui, theme, keybindings, done) =>
					new ProcessPicker({
						snapshot: () =>
							buildSnapshot({
								supported: current.supported,
								managed: manager.list(),
								sessionId,
								listeners: current.listeners,
								currentUid: process.getuid?.() ?? -1,
							}),
						stop: (row) =>
							row.kind === "managed"
								? manager.stop(row.id!).then((proc) => ({ ok: proc !== undefined }))
								: deps.stopDiscovered({ identity: row.identity!, uid: row.uid, tier: row.tier }),
						refresh,
						output: (row) => (row.id ? manager.output(row.id, LOG_LINES) : undefined),
						theme,
						keybindings,
						tui,
						cwd: ctx.cwd,
						sessionId,
						sessionInfo: deps.sessionInfo,
						sessionInfoVersion: deps.sessionInfoVersion,
						home: homedir(),
						done,
						intervalMs: deps.config.scanIntervalMs,
					}),
				);
			} catch (error) {
				ctx.ui.notify(`/procs failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
