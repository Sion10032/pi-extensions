/**
 * The extension entry point: what is registered when, and how the hooks wire
 * the config, the scanner, the manager, the notifier and the status line
 * together.
 *
 * A fake `pi` records `on`, `registerTool` and `registerCommand`; a fake `ctx`
 * carries the `cwd`, the session id and the `ui` surface. The scanner and the
 * manager are injected through `createPiProcesses`'s overrides, so every
 * assertion is about the wiring — which hook called which dependency, with
 * what — and never about a real `/proc`, shell or signal.
 *
 * `PI_CODING_AGENT_DIR` points at a temp directory so `getAgentDir()` never
 * reads (or writes) the developer's real agent directory.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { ExtensionAPI, ExtensionContext, SessionInfo } from "@earendil-works/pi-coding-agent";

import type { Config } from "../src/config.ts";
import type { ManagerDeps, ProcessManager } from "../src/managed/manager.ts";
import { createPiProcesses, default as piProcesses, type PiProcessesOverrides } from "../src/index.ts";
import type { ScanRequest, ScanResult } from "../src/scan/index.ts";
import type { Listener, ManagedProc } from "../src/types.ts";

// ------------------------------------------------------------------ fixtures

/** The temp agent directory every test's extension reads its config from. */
const agentDir = mkdtempSync(join(tmpdir(), "pi-processes-wiring-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

after(() => {
	rmSync(agentDir, { recursive: true, force: true });
});

/** A supervised process, with only the fields a test cares about overridden. */
function managedProc(over: Partial<ManagedProc> = {}): ManagedProc {
	return {
		id: "proc_1",
		name: "web",
		command: "npm run dev",
		cwd: "/home/u/p/app",
		pid: 500,
		pgid: 500,
		startedAt: 95_000,
		status: "running",
		logPath: "/home/u/.pi/agent/pi-processes/logs/s1/proc_1.log",
		ports: [3_000],
		urls: ["http://localhost:3000"],
		readiness: "ready",
		...over,
	};
}

/** A discovered listener, with only the fields a test cares about overridden. */
function listener(over: Partial<Listener> = {}): Listener {
	return {
		pid: 600,
		ports: [5_173],
		cmdline: "node vite",
		cwd: "/home/u/p/app",
		startedAt: 91_000,
		uid: 1_000,
		tier: "session",
		identity: "600:91000",
		...over,
	};
}

// ------------------------------------------------------------ fake scanner

type FakeScanner = {
	scanner: NonNullable<PiProcessesOverrides["scanner"]>;
	/** The result every scan returns; a test may reassign it. */
	result: ScanResult;
	/** Every request the scanner received. */
	requests: ScanRequest[];
	scanCalls: () => number;
};

/** A scanner that records its requests and answers with `result`. */
function fakeScanner(result: ScanResult = { supported: true, listeners: [] }): FakeScanner {
	const requests: ScanRequest[] = [];
	const fake: FakeScanner = {
		result,
		requests,
		scanner: {
			scan: async (req) => {
				requests.push(req);
				return fake.result;
			},
		},
		scanCalls: () => requests.length,
	};
	return fake;
}

// ------------------------------------------------------------ fake manager

type FakeManager = ProcessManager & {
	calls: {
		recover: Listener[][];
		syncRecovered: Listener[][];
		/** The ids or names `stop` was asked for, in order. */
		stop: string[];
		shutdown: number;
		close: number;
		start: number;
	};
};

/** A manager whose lifecycle methods record their calls; `list` answers `procs`. */
function fakeManager(procs: ManagedProc[] = []): FakeManager {
	const calls = {
		recover: [] as Listener[][],
		syncRecovered: [] as Listener[][],
		stop: [] as string[],
		shutdown: 0,
		close: 0,
		start: 0,
	};
	return {
		calls,
		list: () => procs,
		get: (idOrName: string) => procs.find((proc) => proc.id === idOrName || proc.name === idOrName),
		output: () => "",
		recover: (listeners: Listener[]) => {
			calls.recover.push(listeners);
			return 0;
		},
		syncRecovered: (listeners: Listener[]) => {
			calls.syncRecovered.push(listeners);
		},
		shutdown: async () => {
			calls.shutdown += 1;
		},
		close: () => {
			calls.close += 1;
		},
		start: async () => {
			calls.start += 1;
			throw new Error("not in a wiring test");
		},
		stop: async (idOrName: string) => {
			calls.stop.push(idOrName);
			return procs.find((proc) => proc.id === idOrName || proc.name === idOrName);
		},
		restart: async () => undefined,
		clearFinished: () => 0,
		get runningCount() {
			return procs.filter((proc) => proc.status === "running").length;
		},
	} as unknown as FakeManager;
}

type ManagerFactory = NonNullable<PiProcessesOverrides["managerFactory"]>;

/** `load`'s options: everything a test may inject on top of the overrides. */
type LoadOptions = {
	config?: Partial<Config>;
	scanner?: FakeScanner;
	procs?: ProcsSource;
	platform?: NodeJS.Platform;
	/** `null` forces the full-scan fallback; a function replaces the group scanner. */
	portsOfGroup?: ((pgid: number) => Promise<number[]>) | null;
	overrides?: PiProcessesOverrides;
};

/** The processes a fake manager lists: a fixed list, or one per built session. */
type ProcsSource = ManagedProc[] | ((sessionId: string) => ManagedProc[]);

/** Every manager the factory built, with the deps it was built with. */
function recordingFactory(procs: ProcsSource = []): {
	factory: ManagerFactory;
	managers: Array<{ manager: FakeManager; deps: ManagerDeps }>;
} {
	const managers: Array<{ manager: FakeManager; deps: ManagerDeps }> = [];
	return {
		managers,
		factory: (deps) => {
			const manager = fakeManager(typeof procs === "function" ? procs(deps.sessionId) : procs);
			managers.push({ manager, deps });
			return manager;
		},
	};
}

// --------------------------------------------------------------- fake pi/ctx

type Handler = (event: any, ctx: ExtensionContext) => any;

type ToolDefinition = { name: string; [key: string]: unknown };
type CommandDefinition = { name: string; description: string; handler: Handler };

/** A fake `pi` recording every registration and subscription. */
function fakePi(name?: string): {
	pi: ExtensionAPI;
	hooks: Map<string, Handler[]>;
	tools: () => ToolDefinition[];
	commands: () => CommandDefinition[];
	/** Fire every handler of `event` in order and collect their results. */
	emit: (event: { type: string } & Record<string, unknown>, ctx: ExtensionContext) => Promise<unknown[]>;} {
	const hooks = new Map<string, Handler[]>();
	const tools: ToolDefinition[] = [];
	const commands: CommandDefinition[] = [];
	const pi = {
		getSessionName: () => name,
		on: (event: string, handler: Handler) => {
			hooks.set(event, [...(hooks.get(event) ?? []), handler]);
			return () => {};
		},
		registerTool: (tool: ToolDefinition) => {
			tools.push(tool);
		},
		registerCommand: (name: string, definition: Omit<CommandDefinition, "name">) => {
			commands.push({ name, ...definition });
		},
	} as unknown as ExtensionAPI;
	return {
		pi,
		hooks,
		tools: () => tools,
		commands: () => commands,
		emit: async (event, ctx) => {
			const results: unknown[] = [];
			for (const handler of hooks.get(event.type) ?? []) results.push(await handler(event, ctx));
			return results;
		},
	};
}

type StatusCall = [key: string, text: string | undefined];

/** A fake `ctx` with a controllable session id and a recording `ui`. */
function fakeCtx(o: { sessionId?: string; cwd?: string } = {}): {
	ctx: ExtensionContext;
	state: { sessionId: string; cwd: string };
	status: StatusCall[];
	notifications: Array<{ message: string; level: string | undefined }>;
	/** Move to another session, as `/new` or `/resume` would. */
	switchTo: (sessionId: string) => void;
} {
	const state = { sessionId: o.sessionId ?? "s1", cwd: o.cwd ?? "/home/u/p/app" };
	const status: StatusCall[] = [];
	const notifications: Array<{ message: string; level: string | undefined }> = [];
	const ctx = {
		cwd: state.cwd,
		sessionManager: {
			getSessionId: () => state.sessionId,
		},
		ui: {
			notify: (message: string, level?: string) => {
				notifications.push({ message, level });
			},
			setStatus: (key: string, text: string | undefined) => {
				status.push([key, text]);
			},
			custom: async () => undefined,
		},
	} as unknown as ExtensionContext;
	return {
		ctx,
		state,
		status,
		notifications,
		switchTo: (sessionId) => {
			state.sessionId = sessionId;
		},
	};
}

/** Interval handles the extension may set, driven by the test. */
function fakeTimers(): {
	overrides: Pick<PiProcessesOverrides, "setIntervalFn" | "clearIntervalFn">;
	/** Fire every live interval once. */
	tick: () => Promise<void>;
	/** The most recently created tick, live or not. */
	lastTick: () => () => Promise<void>;
	/** The delay of every interval created so far, in order. */
	intervals: () => number[];
	live: () => number;
} {
	let next = 1;
	const live = new Map<number, () => void>();
	const intervals: number[] = [];
	let last: (() => Promise<void>) | undefined;
	const settle = async (): Promise<void> => {
		// Let the tick's async scan settle before the test inspects state.
		await new Promise<void>((resolve) => setImmediate(resolve));
	};
	const setIntervalFn: typeof setInterval = ((fn: () => void, ms?: number) => {
		const id = next++;
		intervals.push(ms ?? 0);
		live.set(id, fn);
		last = async () => {
			fn();
			await settle();
		};
		return id as unknown as ReturnType<typeof setInterval>;
	}) as typeof setInterval;
	const clearIntervalFn: typeof clearInterval = ((handle: number) => {
		live.delete(handle);
	}) as typeof clearInterval;
	return {
		overrides: { setIntervalFn, clearIntervalFn },
		tick: async () => {
			for (const fn of [...live.values()]) fn();
			await settle();
		},
		lastTick: () => {
			assert.ok(last, "no interval was created");
			return last;
		},
		intervals: () => [...intervals],
		live: () => live.size,
	};
}

/** The events the wiring test sends, minimally typed. */
const SESSION_START = { type: "session_start", reason: "startup" };
const AGENT_END = { type: "agent_end", messages: [] };

/** A `bash` tool call carrying `command`, as pi delivers it. */
function bashCall(command: string): { type: "tool_call" } & Record<string, unknown> {
	return { type: "tool_call", toolCallId: "c1", toolName: "bash", input: { command } };
}

function bashResult(content: Array<{ type: "text"; text: string } | { type: "image" }>): {
	type: "tool_result";
	toolCallId: string;
	toolName: "bash";
	input: Record<string, unknown>;
	content: typeof content;
	isError: boolean;
	details: undefined;
} {
	return { type: "tool_result", toolCallId: "c1", toolName: "bash", input: {}, content, isError: false, details: undefined };
}

const bashExecutionEnd = { type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: {}, isError: false };

/** Load the extension with fakes and return everything a test inspects. */
async function load(
	o: LoadOptions = {},
): Promise<{
	pi: ReturnType<typeof fakePi>;
	ctx: ReturnType<typeof fakeCtx>;
	scanner: FakeScanner;
	managers: ReturnType<typeof recordingFactory>["managers"];
	timers: ReturnType<typeof fakeTimers>;
	/** Run `session_start` once. */
	start: () => Promise<void>;
	/** The injected clock, which the event-scan throttle reads. */
	clock: { now: () => number; advance: (ms: number) => void };
}> {
	if (o.config !== undefined) {
		writeFileSync(join(agentDir, "pi-processes.json"), JSON.stringify(o.config), "utf8");
	}
	const pi = fakePi();
	const ctx = fakeCtx();
	const scanner = o.scanner ?? fakeScanner();
	const { factory, managers } = recordingFactory(o.procs);
	const timers = fakeTimers();
	// A test-owned clock: `now` is injected so the throttle never reads wall time.
	const clock = { at: 100_000 };
	const extension = createPiProcesses({
		platform: o.platform ?? "linux",
		scanner: scanner.scanner,
		managerFactory: factory,
		// The real group scanner would read this machine's /proc; the tests that
		// care inject their own, and the rest must not touch it.
		portsOfGroup: null,
		now: () => clock.at,
		// Never read the developer's real session directory in a wiring test.
		listSessions: async () => [],
		...timers.overrides,
		...(o.portsOfGroup === undefined ? {} : { portsOfGroup: o.portsOfGroup }),
		...o.overrides,
	});
	extension(pi.pi);
	return {
		pi,
		ctx,
		scanner,
		managers,
		timers,
		clock: { now: () => clock.at, advance: (ms) => { clock.at += ms; } },
		start: async () => {
			await pi.emit(SESSION_START, ctx.ctx);
			// session_start's scan is awaited; let any trailing promise settle.
			await new Promise<void>((resolve) => setImmediate(resolve));
		},
	};
}

/** The registered `proc` tool, as the model would call it. */
function procTool(pi: ReturnType<typeof fakePi>): {
	execute: (...args: unknown[]) => Promise<{ isError?: boolean; content: Array<{ text: string }>; details?: unknown }>;
} {
	const tool = pi.tools().find((candidate) => candidate.name === "proc");
	assert.ok(tool, "the proc tool is not registered");
	return tool as unknown as ReturnType<typeof procTool>;
}

// ------------------------------------------------------------------ load

test("the default export is createPiProcesses() applied to pi", () => {
	const pi = fakePi();
	assert.equal(typeof piProcesses, "function");
	// The default export must not throw at load; it reads real config, which the
	// temp agent dir makes safe, and builds the real platform scanner.
	assert.doesNotThrow(() => piProcesses(pi.pi));
	assert.equal(pi.commands().length, 1);
	assert.equal(pi.commands()[0]?.name, "procs");
	assert.equal(pi.tools().filter((tool) => tool.name === "proc").length, 1, "the proc tool exists at load");
});

test("at load it registers the procs command and the proc tool once, and subscribes every hook", async () => {
	const { pi } = await load();

	const commands = pi.commands();
	assert.equal(commands.length, 1);
	assert.equal(commands[0]?.name, "procs");
	assert.match(commands[0]?.description ?? "", /process/i);

	assert.deepEqual(
		pi.tools().map((tool) => tool.name),
		["proc"],
		"the proc tool is registered once, at load, against the live-session facade",
	);

	assert.deepEqual(
		[...pi.hooks.keys()].sort(),
		["agent_end", "session_info_changed", "session_shutdown", "session_start", "tool_call", "tool_execution_end", "tool_result"],
	);
	for (const handlers of pi.hooks.values()) assert.equal(handlers.length, 1);
});

test("before a session the proc tool answers the no-session error instead of acting", async () => {
	const { pi, ctx, managers } = await load();

	const result = await procTool(pi).execute("id", { action: "list" }, undefined, undefined, ctx.ctx);

	assert.equal(result.isError, true);
	assert.match(result.content[0]?.text ?? "", /no active session/i);
	assert.equal(managers.length, 0, "no manager was built for the call");
});

test("a config warning is reported once on console.warn at load", async () => {
	const warned: string[] = [];
	const original = console.warn;
	console.warn = (text: string) => {
		warned.push(text);
	};
	writeFileSync(join(agentDir, "pi-processes.json"), "{not json", "utf8");
	try {
		await load();
	} finally {
		console.warn = original;
	}
	assert.equal(warned.length, 1);
	assert.match(warned[0] ?? "", /Could not parse/);
});

test("/procs before a session warns and opens nothing", async () => {
	const { pi, ctx } = await load();

	await pi.commands()[0]!.handler("", ctx.ctx as never);

	assert.deepEqual(ctx.notifications, [{ message: "no active session yet", level: "warning" }]);
});

// ----------------------------------------------------------- session_start

test("session_start scans once and recovers; the tool is the one registered at load", async () => {
	const scanner = fakeScanner({ supported: true, listeners: [listener()] });
	const { pi, start, managers } = await load({ scanner });
	const registered = pi.tools()[0];

	await start();

	assert.equal(pi.tools().length, 1, "session_start registers no second tool");
	assert.equal(pi.tools()[0], registered, "the load-time registration is the one that stays");
	assert.equal(scanner.scanCalls(), 1, "exactly one scan at session start");
	assert.equal(managers.length, 1);
	assert.deepEqual(managers[0]!.manager.calls.recover, [scanner.result.listeners], "recover gets the scan's listeners");
});

test("session_start builds the manager with the session's log dir and the config", async () => {
	const { start, managers, scanner } = await load({
		config: { maxProcesses: 3, readinessTimeoutMs: 4321 },
	});
	await start();

	assert.equal(managers.length, 1);
	const { deps } = managers[0]!;
	assert.equal(deps.sessionId, "s1");
	assert.equal(deps.logDir, join(agentDir, "pi-processes", "logs", "s1"));
	assert.equal(deps.maxProcesses, 3);
	assert.equal(deps.readinessTimeoutMs, 4321);
	assert.equal(deps.pollIntervalMs, 250, "Linux polls every 250 ms");
	assert.equal(typeof deps.scanProcId, "function");
	assert.equal(scanner.scanCalls(), 1, "recover needs the one start scan");
});

test("darwin builds the manager with a 1000 ms readiness poll", async () => {
	const { start, managers } = await load({ platform: "darwin" });
	await start();

	assert.equal(managers[0]?.deps.pollIntervalMs, 1000);
});

test("the scan request carries the session, running managed processes and identity, and no project roots", async () => {
	const running = managedProc();
	const exited = managedProc({ id: "proc_2", name: "old", status: "exited" });
	const { start, scanner } = await load({ procs: [running, exited] });
	await start();

	const req = scanner.requests[0];
	assert.ok(req);
	assert.equal(req.sessionId, "s1");
	assert.equal("projectRoots" in req, false, "the cwd no longer grades anything");
	assert.equal(req.selfPid, process.pid);
	assert.equal(req.uid, process.getuid?.() ?? 0);
	assert.deepEqual([...req.managedByProcId], [["s1/proc_1", "proc_1"]], "only running processes are attributed");
});

test("session metadata loads per directory, caches the result and survives a rejected read", async (t) => {
	const calls: string[] = [];
	const file = (id: string, name: string | undefined, firstMessage: string): SessionInfo => ({
		path: `/home/u/.pi/agent/sessions/x/${id}.jsonl`,
		id,
		cwd: "/home/u/p/app",
		name,
		firstMessage,
		created: new Date(0),
		modified: new Date(0),
		messageCount: 1,
		allMessagesText: firstMessage,
	});
	const byDir: Record<string, SessionInfo[]> = {
		"/home/u/p/app": [file("s2", "Pilot", "hello there"), file("s1", "Disk name", "disk record")],
	};
	const scanner = fakeScanner({
		supported: true,
		listeners: [
			listener({ pid: 600, cwd: "/home/u/p/app" }),
			listener({ pid: 601, cwd: "/home/u/other", sessionId: "s3", identity: "601:91000" }),
		],
	});
	const { start, pi, ctx, clock } = await load({
		scanner,
		overrides: {
			listSessions: async (cwd) => {
				calls.push(cwd);
				if (cwd === "/home/u/other") throw new Error("unreadable directory");
				return byDir[cwd] ?? [];
			},
		},
	});
	await start();
	await new Promise<void>((resolve) => setImmediate(resolve));

	assert.deepEqual([...calls].sort(), ["/home/u/other", "/home/u/p/app"], "one read per distinct directory");
	// Both reads are cached, successful and failed alike; a later scan does not
	// retry them within the TTL.
	clock.advance(2_000);
	await pi.emit(AGENT_END, ctx.ctx);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(calls.length, 2, "the cached directories are not listed again");

	// The command forwards the live map to the picker; inspect it as pi would.
	let panel: { deps: { sessionInfo: (id: string) => unknown }; dispose: () => void } | undefined;
	t.after(() => panel?.dispose());
	(ctx.ctx.ui as unknown as { custom: (factory: unknown) => Promise<unknown> }).custom = async (factory) => {
		const make = factory as (
			tui: unknown,
			theme: unknown,
			keybindings: unknown,
			done: () => void,
		) => { deps: { sessionInfo: (id: string) => unknown } };
		panel = make({ requestRender: () => {} }, { fg: (_n: string, text: string) => text, bold: (text: string) => text, bg: (_n: string, text: string) => text }, {}, () => {}) as typeof panel;
		return panel;
	};
	await pi.commands()[0]!.handler("", ctx.ctx as never);
	assert.ok(panel, "the command opened the picker");

	assert.deepEqual(
		panel.deps.sessionInfo("s2"),
		{ name: "Pilot", cwd: "/home/u/p/app", firstMessage: "hello there" },
		"a successful directory read is merged",
	);
	assert.deepEqual(
		panel.deps.sessionInfo("s1"),
		{ name: undefined, cwd: "/home/u/p/app" },
		"the live session entry wins over its on-disk record",
	);
	assert.equal(panel.deps.sessionInfo("s3"), undefined, "a rejected read leaves the map usable, without inventing the directory's sessions");
});

test("a scan before any session is supported and empty", async () => {
	const { pi, ctx, scanner } = await load();

	// `/procs` before a session returns early; the command's scan helper is what
	// would answer, so drive it through a bash tool_result instead, which is
	// the first hook that can run a scan without a manager.
	const results = await pi.emit(bashResult([{ type: "text", text: "Error: listen EADDRINUSE: address already in use :::3000" }]), ctx.ctx);

	assert.deepEqual(results, [undefined], "no listener, so nothing to annotate");
	assert.equal(scanner.scanCalls(), 0, "a pre-session scan does not reach the scanner");
});

test("the manager's scanProcId scans the entry's process group and maps a procId to its ports", async () => {
	// The default path on Linux: the procId is resolved to the live manager's
	// entry and only that entry's process group is asked for its ports, so the
	// full scanner is never run and the request carries the entry's pgid.
	const asked: number[] = [];
	const { start, managers, scanner } = await load({
		procs: [managedProc({ pgid: 4242 })],
		portsOfGroup: async (pgid) => {
			asked.push(pgid);
			return [3001, 3000, 3001];
		},
	});
	await start();

	const scanProcId = managers[0]!.deps.scanProcId!;
	assert.deepEqual(await scanProcId("s1/proc_1"), { ports: [3000, 3001] }, "sorted and deduped by the manager, passed through as found");
	assert.deepEqual(asked, [4242], "the entry's pgid is what the group scanner is asked about");
	assert.equal(await scanProcId("s1/proc_9"), undefined, "an entry the manager does not list is not this session's");
	assert.deepEqual(asked, [4242], "and nothing is scanned for it");
	assert.equal(scanner.scanCalls(), 1, "only session_start's own scan ran: no full scan per readiness poll");
});

test("scanProcId answers undefined while the group listens on nothing or the probe fails", async () => {
	let ports: number[] = [];
	let fail = false;
	const { start, managers } = await load({
		procs: [managedProc()],
		portsOfGroup: async () => {
			if (fail) throw new Error("/proc vanished");
			return ports;
		},
	});
	await start();
	const scanProcId = managers[0]!.deps.scanProcId!;

	assert.equal(await scanProcId("s1/proc_1"), undefined, "not listening yet");
	ports = [4000];
	assert.deepEqual(await scanProcId("s1/proc_1"), { ports: [4000] }, "a later poll sees the listener");
	fail = true;
	assert.equal(await scanProcId("s1/proc_1"), undefined, "a failed probe is a poll that learned nothing, never a start failure");
});

test("scanProcId falls back to a fresh full scan where no group scanner exists", async () => {
	// `null` is what a test (or an unsupported platform) injects to force the
	// fallback: a full fresh scan, mapped by procId as before.
	const scanner = fakeScanner({ supported: true, listeners: [listener({ procId: "s1/proc_1", ports: [3_000, 3_001] })] });
	const { start, managers } = await load({ scanner, procs: [managedProc()], portsOfGroup: null });
	await start();

	const scanProcId = managers[0]!.deps.scanProcId!;
	assert.deepEqual(await scanProcId("s1/proc_1"), { ports: [3_000, 3_001] });
	assert.equal(await scanProcId("s1/proc_9"), undefined, "an entry the manager does not list is not this session's");
	assert.equal(scanner.scanCalls(), 2, "session_start's scan plus the fallback's one; nothing for the unknown id");
	assert.equal(scanner.requests.at(-1)?.fresh, true, "the fallback bypasses the cache");
});

test("scanProcId on win32 has no group scanner and uses the full-scan fallback", async () => {
	const scanner = fakeScanner({ supported: true, listeners: [listener({ procId: "s1/proc_1" })] });
	const { start, managers } = await load({ scanner, platform: "win32", procs: [managedProc()] });
	await start();

	assert.deepEqual(await managers[0]!.deps.scanProcId!("s1/proc_1"), { ports: [5_173] });
	assert.equal(scanner.scanCalls(), 2);
});

test("a second session_start with the same session id keeps the manager", async () => {
	const { start, managers, pi } = await load();
	await start();
	const manager = managers[0]!.manager;
	await start();

	assert.equal(managers.length, 1, "same session: the manager is kept");
	assert.equal(managers[0]!.manager, manager);
	assert.equal(manager.calls.close, 0);
	assert.equal(pi.tools().length, 1, "still the one load-time tool");
	assert.equal(manager.calls.recover.length, 2, "and each start recovers against its own scan");
});

test("a session-id change closes the old manager and never kills", async () => {
	const { start, managers, ctx, pi } = await load();
	await start();
	const old = managers[0]!.manager;

	ctx.switchTo("s2");
	await start();

	assert.equal(managers.length, 2);
	assert.equal(old.calls.close, 1, "the old manager's sinks are released");
	assert.equal(old.calls.shutdown, 0, "nothing is killed on a session switch");
	assert.equal(managers[1]!.deps.sessionId, "s2");
	assert.equal(managers[1]!.deps.logDir, join(agentDir, "pi-processes", "logs", "s2"));
	assert.equal(pi.tools().length, 1, "a session switch registers no new tool");
});

test("the one proc registration follows an in-place session switch and never reaches the old manager", async () => {
	// The runtime is not rebuilt here, as with `/tree` and in-place replacement:
	// the same extension instance sees session s2 replace s1. The load-time
	// registration must target whichever session is live, so a stop the model
	// issues for its own session can only ever reach that session's manager.
	const web = managedProc({ id: "proc_1", name: "web" });
	const api = managedProc({ id: "proc_7", name: "api" });
	const { start, pi, ctx, managers } = await load({
		procs: (sessionId) => (sessionId === "s1" ? [web] : [api]),
	});
	await start();
	const old = managers[0]!.manager;
	const tool = procTool(pi);

	const inS1 = await tool.execute("id", { action: "list" }, undefined, undefined, ctx.ctx);
	assert.match(inS1.content[0]?.text ?? "", /\bweb\b/, "s1's process is listed");
	assert.doesNotMatch(inS1.content[0]?.text ?? "", /\bapi\b/);

	ctx.switchTo("s2");
	await start();
	assert.equal(pi.tools().length, 1, "the same registration, nothing re-registered");
	assert.equal(managers.length, 2, "the switch built s2's manager");
	const current = managers[1]!.manager;

	const inS2 = await tool.execute("id", { action: "list" }, undefined, undefined, ctx.ctx);
	assert.match(inS2.content[0]?.text ?? "", /\bapi\b/, "the same registration now answers for s2");
	assert.doesNotMatch(inS2.content[0]?.text ?? "", /\bweb\b/);

	// A stop through the registration reaches the live manager only: the old
	// manager, which still lists `web` as running, is never asked.
	const stopped = await tool.execute("id", { action: "stop", name: "api" }, undefined, undefined, ctx.ctx);
	assert.equal(stopped.isError, undefined, "the stop succeeded against the live manager");
	assert.deepEqual(current.calls.stop, ["api"]);
	assert.deepEqual(old.calls.stop, [], "the retired session's manager is never signalled through the tool");

	// After a shutdown the same registration refuses rather than acting.
	await pi.emit({ type: "session_shutdown", reason: "reload" }, ctx.ctx);
	const after = await tool.execute("id", { action: "stop", name: "api" }, undefined, undefined, ctx.ctx);
	assert.equal(after.isError, true);
	assert.match(after.content[0]?.text ?? "", /no active session/i);
	assert.deepEqual(current.calls.stop, ["api"], "nothing reached the retired manager");
});

// ------------------------------------------------------------------- hooks

test("tool_call blocks nohup and lets npm test through", async () => {
	const { start, pi, ctx } = await load();
	await start();

	const blocked = await pi.emit(bashCall("nohup npm start &"), ctx.ctx);
	assert.equal(blocked.length, 1);
	const verdict = blocked[0] as { block?: boolean; reason?: string } | undefined;
	assert.equal(verdict?.block, true);
	assert.match(verdict?.reason ?? "", /proc tool/);

	assert.deepEqual(await pi.emit(bashCall("npm test"), ctx.ctx), [undefined]);
	assert.deepEqual(await pi.emit(bashCall("npm test"), ctx.ctx), [undefined], "stable");
});

test("tool_call ignores tools other than bash and respects blockBackgroundCommands", async () => {
	const { start, pi, ctx } = await load({ config: { blockBackgroundCommands: true } });
	await start();

	assert.deepEqual(await pi.emit({ type: "tool_call", toolCallId: "c", toolName: "read", input: { path: "/x" } }, ctx.ctx), [undefined]);

	const off = await load({ config: { blockBackgroundCommands: false } });
	await off.start();
	assert.deepEqual(await off.pi.emit(bashCall("nohup x"), off.ctx.ctx), [undefined]);
});

test("tool_call does not block before a session exists", async () => {
	const { pi, ctx } = await load();
	const results = await pi.emit(bashCall("nohup x"), ctx.ctx);
	assert.deepEqual(results, [undefined]);
});

test("tool_result appends one [pi-processes] item for a busy port and is idempotent", async () => {
	const scanner = fakeScanner({ supported: true, listeners: [listener({ ports: [3_000], cmdline: "node vite" })] });
	const { start, pi, ctx } = await load({ scanner });
	await start();

	const content: Array<{ type: "text"; text: string } | { type: "image" }> = [
		{ type: "text", text: "Error: listen EADDRINUSE: address already in use :::3000" },
		{ type: "image" },
	];
	const first = await pi.emit(bashResult(content), ctx.ctx);

	assert.equal(first.length, 1);
	const annotated = (first[0] as { content: typeof content } | undefined)?.content;
	assert.ok(annotated);
	assert.equal(annotated.filter((part) => part.type === "text" && part.text.includes("[pi-processes]")).length, 1);
	assert.equal(annotated.length, 3, "one item appended");
	assert.deepEqual(annotated[1], { type: "image" }, "the image part survives");
	assert.match((annotated[2] as { text: string }).text, /port 3000 is held by pid 600/);

	const second = await pi.emit(bashResult(annotated), ctx.ctx);
	assert.deepEqual(second, [undefined], "a second pass adds nothing");

	// A result with no busy port is left alone.
	assert.deepEqual(await pi.emit(bashResult([{ type: "text", text: "all good" }]), ctx.ctx), [undefined]);
	// A busy port nobody holds is left alone too.
	const unheld = await pi.emit(bashResult([{ type: "text", text: "EADDRINUSE :::9999" }]), ctx.ctx);
	assert.deepEqual(unheld, [undefined]);
});

test("tool_result annotates from a fresh scan, not the stale one session_start took", async () => {
	// The first scan (session_start) sees nobody on 3000; the holder appears
	// afterwards. The annotation must name it, which only a fresh scan can.
	const scanner = fakeScanner({ supported: true, listeners: [] });
	const { start, pi, ctx } = await load({ scanner });
	await start();
	assert.equal(scanner.scanCalls(), 1);
	scanner.result = { supported: true, listeners: [listener({ ports: [3_000], cmdline: "node vite" })] };

	const result = (await pi.emit(bashResult([{ type: "text", text: "EADDRINUSE :::3000" }]), ctx.ctx))[0] as
		| { content?: Array<{ type: string; text?: string }> }
		| undefined;

	assert.equal(scanner.scanCalls(), 2, "one fresh scan for the busy result");
	assert.equal(scanner.requests.at(-1)?.fresh, true, "the cache is bypassed");
	assert.ok(result?.content?.some((part) => part.type === "text" && part.text?.includes("held by pid 600")), "the fresh holder is named");
});

test("tool_result returns at once, without a scan, when the text shows no busy port", async () => {
	const scanner = fakeScanner({ supported: true, listeners: [listener({ ports: [3_000] })] });
	const { start, pi, ctx } = await load({ scanner });
	await start();
	const before = scanner.scanCalls();

	assert.deepEqual(await pi.emit(bashResult([{ type: "text", text: "all good" }]), ctx.ctx), [undefined]);
	assert.deepEqual(await pi.emit(bashResult([{ type: "text", text: "Error: listen EADDRINUSE: address already in use" }]), ctx.ctx), [undefined], "busy, but no port in the text");
	assert.equal(scanner.scanCalls(), before, "neither result reached the scanner");
});

test("tool_result ignores non-bash tools", async () => {
	const { start, pi, ctx, scanner } = await load({ scanner: fakeScanner({ supported: true, listeners: [listener()] }) });
	await start();
	const before = scanner.scanCalls();

	assert.deepEqual(
		await pi.emit(
			{ type: "tool_result", toolCallId: "c", toolName: "read", input: {}, content: [{ type: "text", text: "EADDRINUSE :::5173" }], isError: false },
			ctx.ctx,
		),
		[undefined],
	);
	assert.equal(scanner.scanCalls(), before, "a non-bash result never scans");
});

test("tool_execution_end for bash scans, syncs, notifies and refreshes the status", async () => {
	const scanner = fakeScanner({ supported: true, listeners: [listener()] });
	const { start, pi, ctx, managers } = await load({ scanner, config: { statusWidget: true } });
	await start();
	const manager = managers[0]!.manager;
	const scansBefore = scanner.scanCalls();
	ctx.status.length = 0;

	await pi.emit(bashExecutionEnd, ctx.ctx);

	assert.equal(scanner.scanCalls(), scansBefore + 1, "one fresh scan");
	assert.equal(manager.calls.syncRecovered.length, 1);
	assert.deepEqual(manager.calls.syncRecovered[0], scanner.result.listeners);
	assert.equal(ctx.notifications.length, 1, "a new session port is announced");
	assert.match(ctx.notifications[0]?.message ?? "", /^port 5173 → pid 600/);
	assert.deepEqual(
		ctx.status.at(-1),
		["pi-processes", "1 pi :5173"],
		"nothing is managed; the one scanned pi process and its port are shown",
	);

	// A second end for the same port is edge-triggered: no second notification.
	await pi.emit(bashExecutionEnd, ctx.ctx);
	assert.equal(ctx.notifications.length, 1);

	// Other tools do not trigger a scan.
	const before = scanner.scanCalls();
	await pi.emit({ ...bashExecutionEnd, toolName: "read" }, ctx.ctx);
	assert.equal(scanner.scanCalls(), before);
});

test("notify off silences both the port announcement and the busy-port annotation", async () => {
	// One switch covers both conveniences: the notifier that announces a new
	// session port and the tool_result annotation naming a busy port's holder.
	const busyResult = bashResult([{ type: "text", text: "Error: listen EADDRINUSE: address already in use :::5173" }]);
	try {
		const off = await load({ scanner: fakeScanner({ supported: true, listeners: [listener({ ports: [5_173] })] }), config: { notify: false } });
		await off.start();
		await off.pi.emit(AGENT_END, off.ctx.ctx);
		assert.deepEqual(off.ctx.notifications, [], "notify: false announces no session port");
		assert.deepEqual(await off.pi.emit(busyResult, off.ctx.ctx), [undefined], "and annotates no busy port");

		const on = await load({ scanner: fakeScanner({ supported: true, listeners: [listener({ ports: [5_173] })] }), config: { notify: true } });
		await on.start();
		await on.pi.emit(AGENT_END, on.ctx.ctx);
		assert.equal(on.ctx.notifications.length, 1, "notify: true announces the port");
		assert.match(on.ctx.notifications[0]?.message ?? "", /^port 5173 → pid 600/);
		const annotated = (await on.pi.emit(busyResult, on.ctx.ctx))[0] as
			| { content?: Array<{ type: string; text?: string }> }
			| undefined;
		assert.ok(
			annotated?.content?.some((part) => part.type === "text" && part.text?.includes("[pi-processes]")),
			"notify: true still annotates the busy port",
		);
	} finally {
		// `load` writes this shared file and never removes it; leave the other
		// tests the defaults, whatever happened above.
		writeFileSync(join(agentDir, "pi-processes.json"), "{}", "utf8");
	}
});

test("agent_end triggers exactly one scan, a syncRecovered and a notifier pass", async () => {
	const scanner = fakeScanner({ supported: true, listeners: [listener()] });
	const { start, pi, ctx, managers } = await load({ scanner });
	await start();
	const manager = managers[0]!.manager;
	const scansBefore = scanner.scanCalls();
	const syncsBefore = manager.calls.syncRecovered.length;

	await pi.emit(AGENT_END, ctx.ctx);

	assert.equal(scanner.scanCalls(), scansBefore + 1, "agent_end scans once");
	assert.equal(manager.calls.syncRecovered.length, syncsBefore + 1);
	assert.deepEqual(manager.calls.syncRecovered.at(-1), scanner.result.listeners);
	assert.equal(ctx.notifications.length, 1);
});

test("agent_end without a session does nothing", async () => {
	const { pi, ctx, scanner } = await load();
	await pi.emit(AGENT_END, ctx.ctx);
	assert.equal(scanner.scanCalls(), 0);
});

test("event-driven scans are throttled to one per 2 s, leading edge", async () => {
	const scanner = fakeScanner({ supported: true, listeners: [listener()] });
	const { start, pi, ctx, managers, clock } = await load({ scanner });
	await start();
	const manager = managers[0]!.manager;
	const scansBefore = scanner.scanCalls();
	const syncsBefore = manager.calls.syncRecovered.length;

	// A burst of hooks inside the window: only the first scans.
	await pi.emit(bashExecutionEnd, ctx.ctx);
	await pi.emit(AGENT_END, ctx.ctx);
	await pi.emit(bashExecutionEnd, ctx.ctx);
	assert.equal(scanner.scanCalls(), scansBefore + 1, "one scan for the burst");
	assert.equal(manager.calls.syncRecovered.length, syncsBefore + 1, "and one sync");

	// Still inside the window: nothing.
	clock.advance(1999);
	await pi.emit(AGENT_END, ctx.ctx);
	assert.equal(scanner.scanCalls(), scansBefore + 1, "1999 ms later is still throttled");

	// The window has passed: the next hook scans again.
	clock.advance(1);
	await pi.emit(AGENT_END, ctx.ctx);
	assert.equal(scanner.scanCalls(), scansBefore + 2, "2000 ms later scans");
	assert.equal(manager.calls.syncRecovered.length, syncsBefore + 2);
});

test("the status interval and session_start are not throttled by the event window", async () => {
	const scanner = fakeScanner({ supported: true, listeners: [listener()] });
	const { start, pi, ctx, timers } = await load({ scanner, config: { statusWidget: true } });
	await start();
	const before = scanner.scanCalls();

	// An event scan, then immediately a status tick: the tick scans regardless.
	await pi.emit(AGENT_END, ctx.ctx);
	assert.equal(scanner.scanCalls(), before + 1);
	await timers.tick();
	assert.equal(scanner.scanCalls(), before + 2, "the interval has its own schedule");

	// A second session_start for the same session scans and recovers on its own.
	await start();
	assert.equal(scanner.scanCalls(), before + 3, "recovery is never throttled");
});

test("a throttled hook still returns quietly and never throws", async () => {
	const { start, pi, ctx } = await load();
	await start();
	await pi.emit(AGENT_END, ctx.ctx);
	await assert.doesNotReject(pi.emit(AGENT_END, ctx.ctx));
});

test("a failing scan in agent_end is swallowed", async () => {
	const scanner = fakeScanner();
	let fail = false;
	scanner.scanner = {
		scan: async () => {
			if (fail) throw new Error("offline");
			return { supported: true, listeners: [] };
		},
	};
	const { start, pi, ctx } = await load({ scanner });
	await start();
	fail = true;

	await assert.doesNotReject(pi.emit(AGENT_END, ctx.ctx));
	await assert.doesNotReject(pi.emit(bashExecutionEnd, ctx.ctx));
});

// ------------------------------------------------------------------ status

test("with statusWidget on, a tick sets the exact status text: pi process count, then every port", async () => {
	// One managed process the scan lists under its pid (counted once), plus a
	// session-tier and a pi-tier row (another session's process): three
	// processes, every port among them, sorted and deduplicated.
	const procs = [managedProc()];
	const scanner = fakeScanner({
		supported: true,
		listeners: [
			listener({ pid: 500, ports: [3_000], tier: "managed", identity: "500:95000" }),
			listener(),
			listener({ pid: 601, ports: [8_000], tier: "pi", sessionId: "s2", identity: "601:91000" }),
		],
	});
	const { start, ctx, timers } = await load({ procs, scanner, config: { statusWidget: true } });
	await start();

	assert.equal(timers.live(), 1, "one status interval while the widget is on");
	ctx.status.length = 0;
	await timers.tick();

	assert.deepEqual(ctx.status, [["pi-processes", "3 pi :3000 :5173 :8000"]]);
});

test("a managed process the scan has not listed yet still counts, and contributes its ports", async () => {
	// The manager knows its process; the scan (unsupported, or stale) lists
	// nothing. The status must still name it.
	const scanner = fakeScanner({ supported: true, listeners: [] });
	const { start, ctx, timers } = await load({ procs: [managedProc()], scanner, config: { statusWidget: true } });
	await start();
	ctx.status.length = 0;
	await timers.tick();

	assert.deepEqual(ctx.status, [["pi-processes", "1 pi :3000"]]);
});

test("the status is cleared when there is neither a pi process nor a managed one", async () => {
	const scanner = fakeScanner({ supported: true, listeners: [] });
	const { start, ctx, timers } = await load({ procs: [], scanner, config: { statusWidget: true } });
	await start();
	ctx.status.length = 0;
	await timers.tick();

	assert.deepEqual(ctx.status, [["pi-processes", undefined]]);
});

test("with statusWidget off, setStatus is never called and no interval is set", async () => {
	const scanner = fakeScanner({ supported: true, listeners: [listener()] });
	const { start, ctx, timers, pi } = await load({ procs: [managedProc()], scanner, config: { statusWidget: false } });
	await start();
	await timers.tick();
	await pi.emit(AGENT_END, ctx.ctx);

	assert.equal(timers.live(), 0);
	assert.deepEqual(ctx.status, []);
});

test("the status interval is cleared on shutdown and re-created on the next session", async () => {
	const { start, ctx, timers, pi } = await load({ config: { statusWidget: true } });
	await start();
	assert.equal(timers.live(), 1);

	await pi.emit({ type: "session_shutdown", reason: "reload" }, ctx.ctx);
	assert.equal(timers.live(), 0, "shutdown clears the interval");

	await start();
	assert.equal(timers.live(), 1, "the next session starts a fresh interval");
});

test("a status tick after shutdown finds no session and does nothing", async () => {
	const scanner = fakeScanner({ supported: true, listeners: [listener()] });
	const { start, ctx, timers, pi } = await load({ scanner, config: { statusWidget: true } });
	await start();
	// Grab the tick before the shutdown clears it, then fire it late.
	const tick = timers.lastTick();
	await pi.emit({ type: "session_shutdown", reason: "reload" }, ctx.ctx);
	const scansBefore = scanner.scanCalls();
	ctx.status.length = 0;

	await tick();

	assert.equal(scanner.scanCalls(), scansBefore, "a retired session is never scanned for");
	assert.deepEqual(ctx.status, []);
});

test("a status tick whose scan overlaps a shutdown never writes to the retired context", async () => {
	// The tick reads the live session, then awaits a scan that can take up to
	// 50 ms on Linux and 2 s on darwin. A shutdown landing inside that window
	// retires the session; the tick must not touch the retired session's `ui`.
	const listeners = [listener()];
	let release: (() => void) | undefined;
	const scanner = fakeScanner({ supported: true, listeners });
	scanner.scanner = {
		scan: async (req) => {
			scanner.requests.push(req);
			// Every scan after the first (session_start's) waits for the test.
			if (scanner.requests.length > 1) await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { supported: true, listeners };
		},
	};
	const { start, ctx, timers, pi, managers } = await load({ scanner, config: { statusWidget: true } });
	await start();
	ctx.status.length = 0;
	const manager = managers[0]!.manager;

	// Fire the tick; its own promise settles while the scan is still parked.
	void timers.tick();
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(scanner.requests.length, 2, "the tick's scan is in flight");
	assert.ok(release, "the scan is parked");

	// The shutdown retires the session while the scan is still pending.
	await pi.emit({ type: "session_shutdown", reason: "reload" }, ctx.ctx);
	assert.deepEqual(ctx.status, [], "nothing was written before the scan resolved");

	// Let the in-flight scan finish and the tick resume into a retired session.
	// Two macrotask turns: one for the parked scan to settle, one for the tick's
	// continuation (its `await` resumes as a chain of microtasks after that).
	const syncsBefore = manager.calls.syncRecovered.length;
	release!();
	await new Promise<void>((resolve) => setImmediate(resolve));
	await new Promise<void>((resolve) => setImmediate(resolve));

	assert.deepEqual(ctx.status, [], "the retired context's setStatus is never called");
	assert.deepEqual(ctx.notifications, [], "nor its notify");
	assert.equal(manager.calls.syncRecovered.length, syncsBefore, "nor is the retired manager synced");
});

test("the status interval refreshes on config.scanIntervalMs and the tick notifies the latest ctx", async () => {
	const scanner = fakeScanner({ supported: true, listeners: [listener()] });
	const { start, ctx, timers, pi } = await load({ scanner, config: { statusWidget: true, scanIntervalMs: 1234 } });
	await start();
	assert.deepEqual(timers.intervals(), [1234]);

	// A second session_start for the same session rebinds the context (pi does
	// this per session); the notifier must speak to the newest one.
	const fresh = fakeCtx();
	fresh.state.sessionId = ctx.state.sessionId;
	await pi.emit(SESSION_START, fresh.ctx);
	ctx.notifications.length = 0;
	fresh.notifications.length = 0;
	await timers.tick();

	assert.equal(fresh.notifications.length, 1, "the newest context is notified");
	assert.equal(ctx.notifications.length, 0, "the stale context is not");
	assert.equal(fresh.status.length, 1, "the status goes to the newest context too");
	assert.deepEqual(ctx.status, []);
});

// -------------------------------------------------------------- shutdown

test("session_shutdown with reload does not shut the manager down, with quit it does", async () => {
	const { start, pi, ctx, managers } = await load();
	await start();
	const manager = managers[0]!.manager;

	await pi.emit({ type: "session_shutdown", reason: "reload" }, ctx.ctx);
	assert.equal(manager.calls.shutdown, 0);
	assert.equal(manager.calls.close, 1, "the sinks are released either way");

	const again = await load();
	await again.start();
	const quit = again.managers[0]!.manager;
	await again.pi.emit({ type: "session_shutdown", reason: "quit" }, again.ctx.ctx);
	assert.equal(quit.calls.shutdown, 1, "quit stops the processes");
	assert.equal(quit.calls.close, 1);
});

test("quit with keepAlive does not shut the manager down", async () => {
	const { start, pi, ctx, managers } = await load({ config: { keepAlive: true } });
	await start();

	await pi.emit({ type: "session_shutdown", reason: "quit" }, ctx.ctx);

	assert.equal(managers[0]!.manager.calls.shutdown, 0);
	assert.equal(managers[0]!.manager.calls.close, 1);
});

test("session_shutdown without a session does nothing", async () => {
	const { pi, ctx, managers } = await load();
	await assert.doesNotReject(pi.emit({ type: "session_shutdown", reason: "quit" }, ctx.ctx));
	assert.equal(managers.length, 0);
});

test("after a shutdown the proc tool reports no session instead of acting", async () => {
	const { start, pi, ctx, managers } = await load();
	await start();
	await pi.emit({ type: "session_shutdown", reason: "reload" }, ctx.ctx);
	const manager = managers[0]!.manager;

	const tool = pi.tools()[0] as unknown as { execute: (...args: unknown[]) => Promise<{ isError?: boolean; content: Array<{ text: string }> }> };
	const result = await tool.execute("id", { action: "list" }, undefined, undefined, ctx.ctx);

	assert.equal(result.isError, true);
	assert.match(result.content[0]?.text ?? "", /no active session/i);
	assert.equal(manager.calls.start, 0, "nothing reached the closed manager");
});

test("a second session_shutdown is a no-op", async () => {
	const { start, pi, ctx, managers } = await load();
	await start();
	await pi.emit({ type: "session_shutdown", reason: "reload" }, ctx.ctx);
	await pi.emit({ type: "session_shutdown", reason: "quit" }, ctx.ctx);
	assert.equal(managers[0]!.manager.calls.close, 1);
	assert.equal(managers[0]!.manager.calls.shutdown, 0, "a retired session is not shut down a second time");
});

test("a shutdown for a non-quit reason keeps the processes and re-adopts them on the next start", async () => {
	const scanner = fakeScanner({ supported: true, listeners: [listener({ procId: "s1/proc_1" })] });
	const { start, pi, ctx, managers } = await load({ scanner });
	await start();
	const manager = managers[0]!.manager;

	await pi.emit({ type: "session_shutdown", reason: "reload" }, ctx.ctx);
	assert.equal(manager.calls.shutdown, 0, "a reload never kills");
	assert.equal(manager.calls.close, 1, "but it does release the sinks");

	// The same session starts again: a fresh manager, and the scan re-adopts.
	await start();
	assert.equal(managers.length, 2, "the closed manager is never reused");
	assert.deepEqual(managers[1]!.manager.calls.recover, [scanner.result.listeners], "survivors are recovered");
	assert.equal(manager.calls.close, 1, "the old manager is closed exactly once");
});
