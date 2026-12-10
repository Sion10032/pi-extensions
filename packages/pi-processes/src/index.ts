/**
 * The pi-processes extension entry point: it assembles every other module —
 * config, platform scanner, process manager, `proc` tool, `/procs` command,
 * background guard, port notifier, busy-port annotation and status line — and
 * binds them to pi's lifecycle hooks.
 *
 * What is registered when:
 *
 * - At load: the config is read (a warning goes to `console.warn`, since no UI
 *   exists yet), the platform scanner is built, the `/procs` command is
 *   registered with a `manager()` getter, the `proc` tool is registered once
 *   against a facade that resolves the live session per call, and every hook
 *   below is subscribed. No `ctx` exists here, so nothing session-scoped
 *   happens: before the first `session_start` the tool answers a no-session
 *   error.
 * - `session_start`: the only place with a session id and a cwd. It builds the
 *   session's manager and notifier, recovers same-session survivors from one
 *   scan, and starts the status interval when the widget is on.
 * - `tool_call` / `tool_result` (bash only): the background guard blocks what
 *   would outlive the turn, and a refused bind is annotated with who holds the
 *   port, from a fresh scan.
 * - `tool_execution_end` (bash) and `agent_end`: one scan (at most one per 2 s
 *   across both, leading edge), then the recovered processes are reconciled,
 *   new session ports are announced and the status line is refreshed.
 * - `session_shutdown`: timers are cleared; only a `quit` stops the processes
 *   (unless `keepAlive`), and the manager's sinks are released either way.
 *
 * A session switch (`new`/`resume`/`fork`) never kills: the next
 * `session_start` with a different session id closes the previous manager and
 * builds a new one, so a `/reload` after installing this package leaves the
 * user's dev servers alone. The same holds when pi rebinds the session under
 * this extension instance without a reload (`/tree`, in-place replacement):
 * the one `proc` registration follows the live session, so a stop the model
 * issues can only ever reach the current session's processes.
 *
 * `createPiProcesses(overrides)` exists so tests can inject a scanner, a
 * manager factory and timers; the default export uses real values throughout.
 */
import { join } from "node:path";

import type {
	ExtensionAPI,
	ExtensionContext,
	SessionInfo,
	SessionInfoChangedEvent,
	SessionShutdownEvent,
	SessionStartEvent,
	ToolCallEvent,
	ToolCallEventResult,
	ToolResultEvent,
	ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";

import { registerProcsCommand } from "./command/procs.ts";
import { loadConfig } from "./config.ts";
import { backgroundReason } from "./guard.ts";
import { type ManagerDeps, ProcessManager, type StartOptions } from "./managed/manager.ts";
import { annotateBusyPort, createScanNotifier } from "./notify.ts";
import { createPortsOfGroup, createScannerForPlatform } from "./platform.ts";
import { type ScanRequest, type ScanResult } from "./scan/index.ts";
import { stopDiscovered } from "./stop/discovered.ts";
import { registerProcTool } from "./tool/proc.ts";
import { findBusyPort } from "./tool/ports.ts";
import type { Listener, Tier } from "./types.ts";

/**
 * Test seams for the entry point. Every field is optional and the default
 * path uses the real platform, config directory, scanner, manager and timers.
 */
export type PiProcessesOverrides = {
	/** The platform the scanner is built for; defaults to `process.platform`. */
	platform?: NodeJS.Platform;
	/** The config file; defaults to `pi-processes.json` under the agent dir. */
	configPath?: string;
	/** Replaces `createScannerForPlatform()`. */
	scanner?: ReturnType<typeof createScannerForPlatform>;
	/** Wraps or replaces `new ProcessManager(deps)`. */
	managerFactory?: (deps: ManagerDeps) => ProcessManager;
	/** The clock the manager and notifier read; defaults to `Date.now`. */
	now?: () => number;
	/** The status interval; defaults to `setInterval`. */
	setIntervalFn?: typeof setInterval;
	/** Clears the status interval; defaults to `clearInterval`. */
	clearIntervalFn?: typeof clearInterval;
	/** Replaces `createPortsOfGroup(platform)`; `null` forces the full-scan fallback. */
	portsOfGroup?: ((pgid: number) => Promise<number[]>) | null;
	/** Lists one directory's sessions for the picker's metadata; defaults to `SessionManager.list(cwd)`. */
	listSessions?: (cwd: string) => Promise<SessionInfo[]>;
};

/** The row shape both stop paths accept: identity, uid and tier. */
type StopRow = { identity: string; uid?: number; tier: Tier };

/** What the stop helpers promise: whether they stopped, and why not. */
type StopResult = { ok: boolean; reason?: string };

/** What the picker needs to know about another session. */
type SessionInfoEntry = { name?: string; cwd?: string; firstMessage?: string };

/** The session-scoped bundle `session_start` builds and later hooks read. */
type Session = {
	sessionId: string;
	cwd: string;
	/** The user-visible session name, refreshed by `session_info_changed`. */
	name: string | undefined;
	/** The context of the latest `session_start`, which the notifier speaks to. */
	ctx: ExtensionContext;
	manager: ProcessManager;
	notifier: { onScan(listeners: Listener[]): void };
	/** The result of the most recent scan, kept for callers that want the cached view. */
	lastScan: ScanResult;
	/** Session metadata by id, for the picker's directory and session labels. */
	sessionInfo: Map<string, SessionInfoEntry>;
	/** When each directory's metadata was last read (or attempted), for the TTL. */
	sessionInfoDirs: Map<string, number>;
	/** Directories queued or in flight, so one directory is never read twice at once. */
	sessionInfoPending: Set<string>;
	/** Directories waiting for a free loader slot. */
	sessionInfoQueue: string[];
	/** How many directory reads are in flight. */
	sessionInfoActive: number;
	/** Bumped on every metadata update, so an open picker can notice it. */
	sessionInfoVersion: number;
	/** Set by `session_shutdown`: the manager was closed and must not be used. */
	retired: boolean;
};

/** A scan that ran before any session existed: supported, nothing found. */
const NO_SESSION_RESULT: ScanResult = { supported: true, listeners: [] };

/** The status key pi shows in its footer. */
const STATUS_KEY = "pi-processes";

/** What a `proc` call on a retired session is told, as an `isError` result. */
const NO_SESSION_ERROR = "no active session: pi-processes has no session until session_start";

/**
 * How often the event-driven hooks (`tool_execution_end`, `agent_end`) may run
 * a scan, leading edge. Both fire after nearly every model turn, and a Linux
 * scan blocks the loop for tens of milliseconds, so a burst of quick tool calls
 * must not each pay for a walk. The status interval, the panel's own refresh
 * and recovery scan on their own schedules and are not throttled here.
 */
const EVENT_SCAN_MIN_INTERVAL_MS = 2000;

/** How long a directory's session metadata stays fresh. */
const SESSION_INFO_TTL_MS = 60_000;

/** How many directory metadata reads may run at once. */
const SESSION_INFO_MAX_CONCURRENT = 4;

/**
 * Build the extension factory. The config and scanner are created once here,
 * so two `createPiProcesses()` calls read the config twice but share nothing.
 */
export function createPiProcesses(overrides: PiProcessesOverrides = {}): (pi: ExtensionAPI) => void {
	const configPath = overrides.configPath ?? join(getAgentDir(), "pi-processes.json");
	const { config, warning } = loadConfig(configPath);
	if (warning !== undefined) console.warn(`pi-processes: ${warning}`);

	const platform = overrides.platform ?? process.platform;
	const scanner = overrides.scanner ?? createScannerForPlatform(platform);
	const managerFactory = overrides.managerFactory ?? ((deps: ManagerDeps) => new ProcessManager(deps));
	const now = overrides.now ?? Date.now;
	const setIntervalFn = overrides.setIntervalFn ?? setInterval;
	const clearIntervalFn = overrides.clearIntervalFn ?? clearInterval;
	const listSessions = overrides.listSessions ?? ((cwd: string) => SessionManager.list(cwd));
	// Built once: on Linux it holds no state, on darwin it would otherwise spawn
	// nothing until called, and on any other platform it is `undefined`. An
	// explicit `null` (tests, or a platform that must not be probed) means "no
	// group scanner": `??` would replace it, so the presence of the key decides.
	const portsOfGroup =
		"portsOfGroup" in overrides ? (overrides.portsOfGroup ?? undefined) : createPortsOfGroup(platform);

	/** The current session, or `undefined` before the first `session_start`. */
	let session: Session | undefined;
	/** The status interval while the widget is on. */
	let statusTimer: ReturnType<typeof setInterval> | undefined;

	/** The uid the stop paths compare a row against; `-1` when the platform has none, so no row matches. */
	const currentUid = (): number => process.getuid?.() ?? -1;

	/** The live session, or `undefined` before the first start and after a shutdown. */
	const live = (): Session | undefined => (session?.retired === true ? undefined : session);

	/**
	 * Merge one directory's session metadata into the live map.
	 *
	 * The read is per directory, so a machine with thousands of sessions only
	 * pays for the directories its current rows point at. A failed read keeps
	 * the previous map and is cached for the same TTL, so a broken directory is
	 * not retried on every scan. The live session's own entry always wins.
	 */
	const loadSessionDir = async (target: Session, dir: string): Promise<void> => {
		try {
			const infos = await listSessions(dir);
			// A session switch or a shutdown may have landed while the list was read.
			if (session !== target) return;
			let changed = false;
			for (const info of infos) {
				// The live session is seeded from pi and follows `session_info_changed`;
				// an older on-disk record must not replace it.
				if (info.id === target.sessionId) continue;
				const entry: SessionInfoEntry = { name: info.name, cwd: info.cwd, firstMessage: info.firstMessage };
				const previous = target.sessionInfo.get(info.id);
				if (previous?.name === entry.name && previous?.cwd === entry.cwd && previous?.firstMessage === entry.firstMessage) {
					continue;
				}
				target.sessionInfo.set(info.id, entry);
				changed = true;
			}
			if (changed) target.sessionInfoVersion += 1;
		} catch {
			// Metadata is a convenience: keep the old map and try again after the TTL.
		} finally {
			target.sessionInfoDirs.set(dir, now());
			target.sessionInfoPending.delete(dir);
			target.sessionInfoActive -= 1;
			drainSessionInfo(target);
		}
	};

	/** Start queued directory reads until the concurrency limit is reached. */
	const drainSessionInfo = (target: Session): void => {
		if (session !== target || target.retired) return;
		while (target.sessionInfoActive < SESSION_INFO_MAX_CONCURRENT && target.sessionInfoQueue.length > 0) {
			const dir = target.sessionInfoQueue.shift()!;
			target.sessionInfoActive += 1;
			void loadSessionDir(target, dir);
		}
	};

	/**
	 * Queue a metadata read for every directory the current rows name, plus the
	 * session's own cwd. A directory read within the TTL, or one already queued,
	 * is skipped; nothing here blocks the scan or the hook that asked for it.
	 */
	const scheduleSessionInfo = (target: Session, listeners: Listener[] = target.lastScan.listeners): void => {
		if (session !== target || target.retired) return;
		const dirs = new Set<string>();
		if (target.cwd !== "") dirs.add(target.cwd);
		for (const listener of listeners) {
			if (listener.cwd !== undefined && listener.cwd !== "") dirs.add(listener.cwd);
		}
		for (const proc of target.manager.list()) {
			if (proc.cwd !== "") dirs.add(proc.cwd);
		}

		const at = now();
		for (const dir of dirs) {
			const loadedAt = target.sessionInfoDirs.get(dir);
			if (loadedAt !== undefined && at - loadedAt < SESSION_INFO_TTL_MS) continue;
			if (target.sessionInfoPending.has(dir)) continue;
			target.sessionInfoPending.add(dir);
			target.sessionInfoQueue.push(dir);
		}
		drainSessionInfo(target);
	};

	/**
	 * A manager facade for the `proc` tool that always answers with the live
	 * session's manager. The tool is registered once, at load, against this
	 * facade: there is no session to pin to yet, and pi rebinds sessions under
	 * the same extension instance for `/tree` and in-place replacement, so a
	 * registration pinned to the session that happened to be live at some
	 * `session_start` would keep answering for it after it was retired. Through
	 * the facade a call always targets the current session, and when there is
	 * none — before the first start, or after a shutdown — it throws, which
	 * the tool reports as an error instead of acting.
	 */
	const liveManager = (): ProcessManager => {
		const current = live();
		if (current === undefined) throw new Error(NO_SESSION_ERROR);
		return current.manager;
	};

	/** The members of `ProcessManager` the tool uses, forwarded to the live one. */
	const toolManager = {
		get runningCount() {
			return liveManager().runningCount;
		},
		list: () => liveManager().list(),
		get: (idOrName: string) => liveManager().get(idOrName),
		output: (idOrName: string, lines: number) => liveManager().output(idOrName, lines),
		start: (o: StartOptions) => liveManager().start(o),
		stop: (idOrName: string, force?: boolean) => liveManager().stop(idOrName, force),
		restart: (idOrName: string) => liveManager().restart(idOrName),
		clearFinished: () => liveManager().clearFinished(),
	} as unknown as ProcessManager;

	/**
	 * One scan of the current session, or an empty supported result when there
	 * is none. The request names the session, the running managed processes and
	 * this process, which is what the classifier needs to grade.
	 */
	const scan = async (o: { fresh?: boolean } = {}): Promise<ScanResult> => {
		const current = live();
		if (current === undefined) return NO_SESSION_RESULT;
		const { sessionId, manager } = current;
		const req: ScanRequest = {
			sessionId,
			managedByProcId: new Map(
				manager.list().filter((proc) => proc.status === "running").map((proc) => [`${sessionId}/${proc.id}`, proc.id]),
			),
			selfPid: process.pid,
			uid: currentUid(),
			fresh: o.fresh,
		};
		const result = await scanner.scan(req);
		// Names and directories follow the rows this scan just produced, so the
		// picker can group by session before the first global listing could land.
		scheduleSessionInfo(current, result.listeners);
		return result;
	};

	/**
	 * The listening ports of the process a `procId` names, for the readiness
	 * wait: `undefined` while it listens on nothing (or is unknown).
	 *
	 * The `procId` is resolved to the live manager's entry, and that entry's
	 * process group is scanned on its own (`portsOfGroup`) — one `stat` read per
	 * pid plus the `fd` walk of a handful of pids, instead of a full scan every
	 * 250 ms. Without a group scanner (an unsupported platform, or a test that
	 * injected `null`) the full fresh scan is the fallback. An entry the manager
	 * does not list is not this session's, so the answer is `undefined` at once.
	 */
	const scanProcId = async (procId: string): Promise<{ ports: number[] } | undefined> => {
		const current = live();
		if (current === undefined) return undefined;
		const entry = current.manager.list().find((proc) => `${current.sessionId}/${proc.id}` === procId);
		if (entry === undefined) return undefined;
		if (portsOfGroup === undefined) {
			const result = await scan({ fresh: true });
			const listener = result.listeners.find((candidate) => candidate.procId === procId);
			return listener === undefined ? undefined : { ports: listener.ports };
		}
		try {
			const ports = await portsOfGroup(entry.pgid);
			// Normalised here so the manager's contract holds whatever the probe returns.
			return ports.length === 0 ? undefined : { ports: [...new Set(ports)].sort((a, b) => a - b) };
		} catch {
			// Readiness is best effort: a failed probe is a poll that learned nothing.
			return undefined;
		}
	};

	/**
	 * Stop a discovered listener: a fresh scan confirms the row still names the
	 * same process, then the stop helper signals it. Signal 0 only probes; an
	 * `EPERM` proves the process exists but belongs to someone else, which is
	 * still alive.
	 */
	const stopDiscoveredRow = (row: StopRow): Promise<StopResult> =>
		stopDiscovered(row, {
			currentUid: currentUid(),
			scanFresh: async () => (await scan({ fresh: true })).listeners,
			kill: process.kill,
			alive: (pid) => {
				try {
					process.kill(pid, 0);
					return true;
				} catch (error) {
					return (error as NodeJS.ErrnoException).code === "EPERM";
				}
			},
			sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		}).then((result) => (result.ok ? { ok: true } : { ok: false, reason: result.reason }));

	/**
	 * The status line: how many pi processes there are, then their ports.
	 *
	 * The count is the scan's rows plus the managed processes the scan has not
	 * picked up yet (a process started since the last scan, or one on a machine
	 * where the scan is unsupported): a managed pid the scan already lists is
	 * counted once. The ports are every listening port among them, sorted and
	 * deduplicated. `undefined` when there is neither a row nor a managed
	 * process, which clears the slot.
	 */
	const statusText = (listeners: Listener[]): string | undefined => {
		const managed = live()?.manager.list() ?? [];
		const running = managed.filter((proc) => proc.status === "running");
		const scannedPids = new Set(listeners.map((listener) => listener.pid));
		const unscanned = running.filter((proc) => !scannedPids.has(proc.pid));
		const count = listeners.length + unscanned.length;
		const ports = [...new Set([...running.flatMap((proc) => proc.ports), ...listeners.flatMap((l) => l.ports)])].sort(
			(a, b) => a - b,
		);
		if (count === 0 && ports.length === 0) return undefined;
		return [`${count} pi`, ...ports.map((port) => `:${port}`)].join(" ");
	};

	/**
	 * Announce the session-tier ports of one scan, when `notify` is on. Every
	 * caller goes through here, so the flag is read in one place and a disabled
	 * notifier never accumulates per-port state.
	 */
	const announce = (listeners: Listener[]): void => {
		const current = live();
		if (!config.notify || current === undefined) return;
		current.notifier.onScan(listeners);
	};

	/** Push the status line, when the widget is on and a session exists. */
	const refreshStatus = (listeners: Listener[], ctx: ExtensionContext): void => {
		if (!config.statusWidget || live() === undefined) return;
		ctx.ui.setStatus(STATUS_KEY, statusText(listeners));
	};

	/** Drop the status interval, if one is running. */
	const clearStatus = (): void => {
		if (statusTimer === undefined) return;
		clearIntervalFn(statusTimer);
		statusTimer = undefined;
	};

	/** Start the status interval, when the widget is on. */
	const startStatus = (): void => {
		clearStatus();
		if (!config.statusWidget) return;
		// The tick reads the live session on every fire and again after its scan:
		// a shutdown or a session switch landing during the up-to-2 s scan must
		// leave the old session untouched, so the session is compared, not just
		// re-checked for liveness, before anything is written.
		statusTimer = setIntervalFn(() => {
			void (async () => {
				const started = live();
				if (started === undefined) return;
				try {
					const result = await scan();
					const current = live();
					if (current !== started) return;
					started.manager.syncRecovered(result.listeners);
					announce(result.listeners);
					refreshStatus(result.listeners, current.ctx);
				} catch {
					// A tick that fails is a tick without an update; the next one retries.
				}
			})();
		}, config.scanIntervalMs);
	};

	/**
	 * One scan followed by the bookkeeping every later hook shares: reconcile
	 * the recovered processes, announce new session ports, refresh the status.
	 * A scan failure is swallowed so the hook itself never throws.
	 *
	 * Event-driven callers are throttled to one scan per
	 * `EVENT_SCAN_MIN_INTERVAL_MS`, leading edge: a second hook inside the
	 * window returns at once, since its scan would see what the first one saw.
	 * `force` bypasses the window for a caller that knows the world changed.
	 */
	let lastEventScanAt = -Infinity;
	const scanAndSync = async (o: { force?: boolean } = {}): Promise<void> => {
		const started = live();
		if (started === undefined) return;
		if (o.force !== true && now() - lastEventScanAt < EVENT_SCAN_MIN_INTERVAL_MS) return;
		lastEventScanAt = now();
		try {
			const result = await scan({ fresh: true });
			// The session may have been retired or replaced while the scan ran;
			// its result then belongs to a session that is no longer this one.
			const current = live();
			if (current !== started) return;
			current.lastScan = result;
			current.manager.syncRecovered(result.listeners);
			announce(result.listeners);
			refreshStatus(result.listeners, current.ctx);
		} catch {
			// Nothing to do: the next hook or tick scans again.
		}
	};

	/** Whether `session_start` must build a manager: a new id, or one shut down. */
	const newSessionNeeded = (sessionId: string): boolean =>
		session === undefined || session.retired || session.sessionId !== sessionId;

	/**
	 * `session_start`: build (or keep) this session's manager and notifier,
	 * recover same-session survivors from one scan, and start the status
	 * interval when the widget is on. The `proc` tool is not registered here:
	 * it was registered once at load against the facade above.
	 */
	const onSessionStart = async (ctx: ExtensionContext, extensionApi: ExtensionAPI): Promise<void> => {
		const sessionId = ctx.sessionManager.getSessionId();

		if (newSessionNeeded(sessionId)) {
			// A different session (or the first): a predecessor that was not shut
			// down has its sinks released here, without a signal, so its processes
			// keep running; one that `session_shutdown` already closed is left alone.
			// A reload of the same session finds its manager closed by the shutdown
			// and builds a fresh one, which the scan below re-adopts the survivors into.
			if (session !== undefined && !session.retired) session.manager.close();
			const manager = managerFactory({
				sessionId,
				logDir: join(getAgentDir(), "pi-processes", "logs", sessionId),
				maxProcesses: config.maxProcesses,
				pollIntervalMs: platform === "darwin" ? 1000 : 250,
				readinessTimeoutMs: config.readinessTimeoutMs,
				// The readiness probe runs every poll interval while a start waits, so
				// it must not walk the whole process table each time: the process
				// group of the entry the procId names is scanned on its own, and the
				// full scan is only the fallback where that is unavailable.
				scanProcId: async (procId) => scanProcId(procId),
				now,
			});
			// The notifier reads the session's context lazily, so a later
			// `session_start` for the same session speaks to the current one.
			const notifier = createScanNotifier({
				notify: (text, level) => (session?.ctx ?? ctx).ui.notify(text, level),
			});
			session = {
				sessionId,
				cwd: ctx.cwd,
				name: extensionApi.getSessionName(),
				ctx,
				manager,
				notifier,
				lastScan: NO_SESSION_RESULT,
				sessionInfo: new Map(),
				sessionInfoDirs: new Map(),
				sessionInfoPending: new Set(),
				sessionInfoQueue: [],
				sessionInfoActive: 0,
				sessionInfoVersion: 0,
				retired: false,
			};
		}

		// Nothing below can retire the session, so it is live for the rest of this hook.
		const current = session as Session;
		// The cwd and context follow the latest start: a reload of the same session
		// may land elsewhere, and pi rebinds contexts per session.
		current.cwd = ctx.cwd;
		current.name = extensionApi.getSessionName();
		current.ctx = ctx;
		// The current session is always resolvable, even before the first list read.
		current.sessionInfo.set(current.sessionId, { name: current.name, cwd: current.cwd });
		current.sessionInfoVersion += 1;
		scheduleSessionInfo(current);

		// One scan adopts the survivors of a restart; a failure leaves the list
		// as it is and the next hook scans again.
		try {
			const result = await scan();
			current.lastScan = result;
			current.manager.recover(result.listeners);
		} catch {
			// Recovery is best effort; see above.
		}

		startStatus();
	};

	/** `tool_call`: the background guard, for bash, when enabled. */
	const onToolCall = (event: ToolCallEvent): ToolCallEventResult | undefined => {
		if (event.toolName !== "bash" || !config.blockBackgroundCommands || live() === undefined) return undefined;
		// The union does not narrow on `toolName` alone (a custom tool's name is
		// `string`), so the one field the guard reads is checked here.
		const command = (event.input as { command?: unknown }).command;
		if (typeof command !== "string") return undefined;
		const reason = backgroundReason(command);
		return reason === undefined ? undefined : { block: true, reason };
	};

	/**
	 * `tool_result`: a refused bind gains the one-line hint naming who holds
	 * the port. Idempotent through the marker, and off with `notify: false`,
	 * which is the same switch the port announcements use.
	 *
	 * The hint comes from a fresh scan, not the last one: the previous scan may
	 * predate the process that took the port, and naming the wrong holder is
	 * worse than naming none. The scan runs only when the text shows a busy
	 * port, so every other tool result returns at once.
	 */
	const onToolResult = async (event: ToolResultEvent): Promise<ToolResultEventResult | undefined> => {
		if (!config.notify || event.toolName !== "bash") return undefined;
		const current = live();
		if (current === undefined) return undefined;
		const joined = event.content
			.filter((part): part is { type: "text"; text: string } => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		if (findBusyPort(joined) === undefined) return undefined;

		let listeners: Listener[];
		try {
			listeners = (await scan({ fresh: true })).listeners;
		} catch {
			// A scan that fails annotates nothing; the hint is a convenience.
			return undefined;
		}
		// The session may have been retired while the scan ran.
		if (live() !== current) return undefined;
		// `annotateBusyPort` appends one text part and copies the rest as they
		// are, so what it returns is the pi content it was given, plus a text part.
		const content = annotateBusyPort(event.content, joined, listeners) as ToolResultEventResult["content"] | undefined;
		return content === undefined ? undefined : { content };
	};

	/** `tool_execution_end` (bash) and `agent_end`: one scan and its bookkeeping. */
	const onScanMoment = (): Promise<void> => scanAndSync();

	/** `session_info_changed`: a `/name` update for the live session. */
	const onSessionInfoChanged = (event: SessionInfoChangedEvent): void => {
		const current = live();
		if (current === undefined) return;
		current.name = event.name;
		current.sessionInfo.set(current.sessionId, { name: event.name, cwd: current.cwd });
		current.sessionInfoVersion += 1;
	};

	/**
	 * `session_shutdown`: clear the timers, stop the processes only on a real
	 * quit (and never with `keepAlive`), and release the sinks. The session is
	 * then retired: hooks treat it as gone, and the next `session_start` builds
	 * a fresh manager whose scan re-adopts whatever is still running.
	 */
	const onSessionShutdown = async (event: SessionShutdownEvent): Promise<void> => {
		clearStatus();
		const current = session;
		if (current === undefined || current.retired) return;
		if (event.reason === "quit" && !config.keepAlive) await current.manager.shutdown();
		current.manager.close();
		current.retired = true;
	};

	return function piProcesses(extensionApi: ExtensionAPI): void {
		registerProcsCommand(extensionApi, {
			manager: () => live()?.manager,
			sessionId: () => live()?.sessionId,
			sessionInfo: (id) => live()?.sessionInfo.get(id),
			sessionInfoVersion: () => live()?.sessionInfoVersion ?? 0,
			scan: () => scan(),
			stopDiscovered: stopDiscoveredRow,
			config,
		});

		// Registered once, here: the facade resolves the session per call, so
		// before `session_start` the tool answers the no-session error and after
		// a switch it follows the live session.
		registerProcTool(extensionApi, { manager: toolManager, scan: () => scan(), stopDiscovered: stopDiscoveredRow });

		extensionApi.on("session_start", (_event: SessionStartEvent, ctx) => onSessionStart(ctx, extensionApi));
		extensionApi.on("session_info_changed", (event) => onSessionInfoChanged(event));
		extensionApi.on("tool_call", (event) => onToolCall(event));
		extensionApi.on("tool_result", (event) => onToolResult(event));
		extensionApi.on("tool_execution_end", (event) => {
			if (event.toolName === "bash") return onScanMoment();
			return undefined;
		});
		extensionApi.on("agent_end", () => onScanMoment());
		extensionApi.on("session_shutdown", (event) => onSessionShutdown(event));
	};
}

/** The extension entry point, with every dependency real. */
export default function piProcesses(pi: ExtensionAPI): void {
	createPiProcesses()(pi);
}
