/**
 * The `proc` tool: one model-facing tool for supervising long-lived commands.
 *
 * A single tool with an `action` discriminator keeps the system prompt short:
 * `start`, `list`, `output`, `stop`, `restart` and `clear` all live here. Every
 * dependency is injected (`manager`, `scan`, `stopDiscovered`) so the dispatch
 * is testable without a shell, a scanner or a signal, and nothing in this file
 * keeps state.
 *
 * A start is reported in one line plus its output tail. When that tail shows a
 * refused bind, the same result gains the one-line hint from `ports.ts` so the
 * model learns which pi process holds the port without a second tool call. A
 * stop accepts a managed name, or the pid of a pi process this session created;
 * anything else is refused as read-only.
 *
 * Errors never escape `execute`: a manager failure becomes an `isError` result
 * with the message the model needs, because a thrown tool call loses that text.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

import type { ProcessManager, StartResult } from "../managed/manager.ts";
import type { ScanResult } from "../scan/index.ts";
import type { Listener, ManagedProc, Tier } from "../types.ts";
import { busyPortLine, findBusyPort } from "./ports.ts";

/** What the tool needs from the extension; Task 21 supplies the real ones. */
export type ProcToolDeps = {
	manager: ProcessManager;
	scan: () => Promise<ScanResult>;
	stopDiscovered: (row: { identity: string; uid?: number; tier: Tier }) => Promise<{ ok: boolean; reason?: string }>;
};

/** The tool's parameters: one call shape for all six actions. */
const parameters = Type.Object({
	action: Type.Union([
		Type.Literal("start"),
		Type.Literal("list"),
		Type.Literal("output"),
		Type.Literal("stop"),
		Type.Literal("restart"),
		Type.Literal("clear"),
	]),
	name: Type.Optional(Type.String({ description: "Process name; unique per session" })),
	pid: Type.Optional(Type.Number({ description: "The pid of a pi process, for stop" })),
	command: Type.Optional(Type.String({ description: "Shell command to keep running (start/restart)" })),
	cwd: Type.Optional(Type.String({ description: "Working directory; defaults to the session cwd" })),
	lines: Type.Optional(Type.Number({ description: "Output tail lines, default 100, max 500" })),
	timeout: Type.Optional(
		Type.Number({
			description:
				"Seconds to wait for readiness or waitForOutput, default 10, 0 disables, max 120; " +
				"the process is not killed on timeout and stays running with readiness unknown",
		}),
	),
	waitForOutput: Type.Optional(
		Type.String({ description: "Optional text; ready once the output contains it (plain substring, not a regex)" }),
	),
	force: Type.Optional(Type.Boolean({ description: "SIGKILL instead of SIGTERM" })),
	all: Type.Optional(Type.Boolean({ description: "list: also list the pi processes the manager does not supervise" })),
});

/** The validated parameters of one call. */
type ProcParams = Static<typeof parameters>;

/** A tool result whose details are plain JSON, as the transcript requires. */
type ProcDetails = Record<string, unknown>;

type ToolResult = {
	content: Array<{ type: "text"; text: string }>;
	details: ProcDetails | undefined;
	isError?: boolean;
};

/** The slice of the tool context this file reads. */
type ToolContext = { cwd: string };

/** Tail lines `output` returns when the call names none. */
const DEFAULT_OUTPUT_LINES = 100;
/** The narrowest and widest tail `output` may ask for. */
const MIN_OUTPUT_LINES = 1;
const MAX_OUTPUT_LINES = 500;
/** Process rows `list` prints before it summarizes the rest. */
const MAX_LIST_ROWS = 30;

/** A successful result, with the details the transcript records. */
function ok(text: string, details?: ProcDetails): ToolResult {
	return { content: [{ type: "text", text }], details };
}

/** A failed result: the message is all the model gets, so it must be useful. */
function fail(text: string): ToolResult {
	return { content: [{ type: "text", text }], details: undefined, isError: true };
}

/** A thrown value's message, since `catch` binds `unknown`. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** `lines` forced into `1..500`, so a call cannot ask for unbounded output. */
function clampOutputLines(lines: number): number {
	return Math.min(MAX_OUTPUT_LINES, Math.max(MIN_OUTPUT_LINES, Math.trunc(lines)));
}

/** `started web (proc_1) pid 500 · running · readiness ready · http://…`. */
function procSummary(verb: string, proc: ManagedProc): string {
	const readiness = proc.readiness === "unknown"
		// `unknown` is what an expired readiness wait reports: the process is still
		// running, so the result must not read like a failure.
		? "readiness unknown (timed out waiting)"
		: `readiness ${proc.readiness}`;
	const parts = [`${verb} ${proc.name} (${proc.id}) pid ${proc.pid}`, proc.status, readiness];
	return [...parts, ...proc.urls].join(" · ");
}

/** The listener holding `port`, or `undefined` when the scan fails or misses it. */
async function findHolder(deps: ProcToolDeps, port: number): Promise<Listener | undefined> {
	try {
		const result = await deps.scan();
		return result.listeners.find((listener) => listener.ports.includes(port));
	} catch {
		// A scan is a convenience here; the start itself already succeeded.
		return undefined;
	}
}

/**
 * Report a start or restart: the one-line summary, the initial output tail when
 * there is one, and the busy-port hint when that tail shows a refused bind.
 * The scan that feeds the hint runs at most once, and only then.
 */
async function describeStart(deps: ProcToolDeps, verb: string, result: StartResult): Promise<ToolResult> {
	const { proc, output } = result;
	let text = procSummary(verb, proc);
	if (output.trim() !== "") text += `\n\n${output.trimEnd()}`;
	const port = findBusyPort(output);
	if (port !== undefined) {
		const holder = await findHolder(deps, port);
		text += `\n\n${busyPortLine(port, holder)}`;
	}
	return ok(text, { id: proc.id, pid: proc.pid, readiness: proc.readiness, urls: proc.urls, status: proc.status });
}

/** One managed process as a `list` row. */
function managedRow(proc: ManagedProc): string {
	const parts = [proc.id, proc.name, proc.status, `pid=${proc.pid}`, proc.readiness];
	if (proc.ports.length > 0) parts.push(`ports=${proc.ports.join(",")}`);
	parts.push(...proc.urls);
	return `${parts.join(" ")} — ${proc.command}`;
}

/** One scanned pi process as a `list: true` row. */
function listenerRow(listener: Listener): string {
	const parts = [listener.tier, `pid=${listener.pid}`];
	if (listener.ports.length > 0) parts.push(`ports=${listener.ports.join(",")}`);
	parts.push(listener.cmdline, `(${listener.cwd ?? "unknown cwd"})`);
	return parts.join(" ");
}

/** The pi processes that no managed process accounts for, as rows. */
async function piRows(deps: ProcToolDeps, procs: ManagedProc[]): Promise<string[]> {
	const managedPids = new Set(procs.map((proc) => proc.pid));
	const result = await deps.scan();
	return result.listeners.filter((listener) => !managedPids.has(listener.pid)).map(listenerRow);
}

/**
 * The running managed processes, oldest first, plus the pi processes section
 * when asked for. Finished entries stay in the manager so `output` can still
 * read them, but they are not listed: only a trailing line says how many are
 * hidden. Rows are capped at 30 in total — managed rows first — and a final
 * line says how many were left out and where to see them.
 */
async function listProcs(deps: ProcToolDeps, all: boolean): Promise<ToolResult> {
	const entries = deps.manager.list();
	const procs = entries.filter((proc) => proc.status === "running");
	const finished = entries.length - procs.length;
	const pi = all ? await piRows(deps, procs) : [];
	const details = { managed: procs.length, listeners: pi.length };
	const finishedLine = `${finished} finished hidden; proc clear removes them`;
	if (procs.length === 0 && pi.length === 0) {
		const lines = ["no managed processes"];
		if (finished > 0) lines.push(finishedLine);
		return ok(lines.join("\n"), details);
	}

	const managed = procs.map(managedRow);
	const shownManaged = managed.slice(0, MAX_LIST_ROWS);
	const budget = Math.max(0, MAX_LIST_ROWS - shownManaged.length);
	const shownPi = pi.slice(0, budget);
	const omitted = managed.length + pi.length - shownManaged.length - shownPi.length;

	const lines = [...shownManaged];
	if (all) lines.push("pi processes:", ...shownPi);
	if (omitted > 0) lines.push(`… ${omitted} more; /procs shows all`);
	if (finished > 0) lines.push(finishedLine);
	return ok(lines.join("\n"), details);
}

/** The newest output of a managed process, clamped and reported as-is. */
function outputOf(deps: ProcToolDeps, params: ProcParams): ToolResult {
	if (params.name === undefined) return fail("no such process");
	const lines = clampOutputLines(params.lines ?? DEFAULT_OUTPUT_LINES);
	const tail = deps.manager.output(params.name, lines);
	if (tail === undefined) return fail("no such process");

	const proc = deps.manager.get(params.name);
	const details: ProcDetails = {};
	if (proc !== undefined) {
		details.id = proc.id;
		details.pid = proc.pid;
		details.status = proc.status;
	}
	return ok(tail === "" ? "(no output)" : tail, details);
}

/** A stopped process's details, with its exit code only when it has one. */
function stopDetails(proc: ManagedProc): ProcDetails {
	const details: ProcDetails = { id: proc.id, pid: proc.pid, status: proc.status };
	if (proc.exitCode !== undefined) details.exitCode = proc.exitCode;
	return details;
}

/**
 * Stop a scanned pi process by pid, but only one this session created. A
 * pid that belongs to one of the manager's own processes goes to the manager
 * instead: it is this session's, and the manager has its exit event. A process
 * another pi session created (`pi` tier) is refused: the model may clean up
 * after itself, not after a session it cannot see. The stop itself re-scans
 * and re-checks identity and uid, so the tier gate here is about what the
 * model may ask for, not about safety.
 */
async function stopByPid(deps: ProcToolDeps, pid: number): Promise<ToolResult> {
	// The manager's own process first, so a managed pid is never refused as a
	// foreign listener (the scan lists it under its pid too).
	const managed = deps.manager.list().find((proc) => proc.pid === pid);
	if (managed !== undefined) {
		const stopped = await deps.manager.stop(managed.id);
		if (stopped === undefined) return fail(`no such process: ${managed.name}`);
		return ok(`stopped ${stopped.name} (${stopped.status})`, stopDetails(stopped));
	}

	const result = await deps.scan();
	const listener = result.listeners.find((entry) => entry.pid === pid);
	if (listener === undefined) return fail("no such process");
	if (listener.tier !== "session") {
		return fail("read-only: only this session's listeners can be stopped from the tool");
	}

	const stopped = await deps.stopDiscovered({ identity: listener.identity, uid: listener.uid, tier: listener.tier });
	if (!stopped.ok) return fail(`not stopped: ${stopped.reason ?? "unknown"}`);
	return ok(`stopped pid ${listener.pid}`, { pid: listener.pid });
}

/**
 * Stop a managed process by name, else a pi process this session created by
 * pid.
 *
 * `name` and `pid` are two different requests and never fall through to each
 * other: a name the manager does not know is an error, not a pid to look up,
 * and a pid is only consulted when no name was given. A pid that names one of
 * the manager's own processes is stopped through the manager — it is this
 * session's, with its log and exit event — rather than refused as read-only.
 */
async function stopProc(deps: ProcToolDeps, params: ProcParams): Promise<ToolResult> {
	if (params.name !== undefined) {
		const managed = deps.manager.get(params.name);
		if (managed === undefined) return fail(`no such process: ${params.name}`);
		const stopped = await deps.manager.stop(params.name, params.force === true);
		if (stopped === undefined) return fail(`no such process: ${params.name}`);
		return ok(`stopped ${stopped.name} (${stopped.status})`, stopDetails(stopped));
	}
	if (params.pid !== undefined) return stopByPid(deps, params.pid);
	return fail("no such process");
}

/** Restart a managed process by name; unknown names are an error. */
async function restartProc(deps: ProcToolDeps, params: ProcParams): Promise<ToolResult> {
	if (params.name === undefined) return fail("restart requires name");
	const result = await deps.manager.restart(params.name);
	if (result === undefined) return fail("no such process");
	return describeStart(deps, "restarted", result);
}

/** Start a named command, defaulting the cwd to the session's. */
async function startProc(
	deps: ProcToolDeps,
	params: ProcParams,
	signal: AbortSignal | undefined,
	ctx: ToolContext,
): Promise<ToolResult> {
	if (params.name === undefined) return fail("start requires name");
	if (params.command === undefined) return fail("start requires command");

	const result = await deps.manager.start({
		name: params.name,
		command: params.command,
		cwd: params.cwd ?? ctx.cwd,
		timeoutSeconds: params.timeout,
		waitForOutput: params.waitForOutput,
		signal,
	});
	return describeStart(deps, "started", result);
}

/** Dispatch one call; every failure becomes a result rather than a throw. */
async function executeOne(
	deps: ProcToolDeps,
	params: ProcParams,
	signal: AbortSignal | undefined,
	ctx: ToolContext,
): Promise<ToolResult> {
	try {
		switch (params.action) {
			case "start":
				return await startProc(deps, params, signal, ctx);
			case "list":
				return await listProcs(deps, params.all === true);
			case "output":
				return outputOf(deps, params);
			case "stop":
				return await stopProc(deps, params);
			case "restart":
				return await restartProc(deps, params);
			case "clear": {
				const cleared = deps.manager.clearFinished();
				return ok(`cleared ${cleared} finished process(es)`, { cleared });
			}
			default:
				return fail(
					`unknown action ${String((params as { action?: unknown }).action)}; ` +
						"use one of start, list, output, stop, restart, clear",
				);
		}
	} catch (error) {
		return fail(messageOf(error));
	}
}

/**
 * Register the `proc` tool with pi. Called once, at load, by the extension
 * entry point: the `manager` it is given is a facade that resolves the live
 * session per call, so the one registration follows `/new`, `/resume`, `/tree`
 * and in-place replacement without ever answering for a retired session.
 */
export function registerProcTool(pi: ExtensionAPI, deps: ProcToolDeps): void {
	pi.registerTool({
		name: "proc",
		label: "Processes",
		description:
			"Supervise long-running commands from pi: start one, list the managed processes and the other " +
			"pi processes, read output, stop or restart by name, and clear finished entries. Use proc for " +
			"long-lived commands instead of & or nohup, which leak past pi.",
		promptGuidelines: [
			"Run long-lived commands with proc start instead of backgrounding them in bash.",
			"Do not use &, nohup or setsid to keep a process alive: it leaks past pi and cannot be read or stopped with proc.",
			"Read a process's output with proc output instead of tailing its log file with bash.",
		],
		parameters,
		execute: async (_toolCallId, params, signal, _onUpdate, ctx) => executeOne(deps, params, signal, ctx),
	});
}
