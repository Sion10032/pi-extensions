/**
 * The `proc` tool: its schema, its dispatch, and the text it returns.
 *
 * The tool is captured from a fake `pi` and its `execute` is called directly,
 * with a fake manager and scan, so every branch is asserted without a shell.
 * Two tests drive the real `ProcessManager` with a fake spawn to prove the
 * start wiring: the pid, the `pending` readiness and the EADDRINUSE hint.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { ProcessManager, type SpawnLike, type StartOptions } from "../src/managed/manager.ts";
import type { ScanResult } from "../src/scan/index.ts";
import { registerProcTool, type ProcToolDeps } from "../src/tool/proc.ts";
import type { Listener, ManagedProc, Tier } from "../src/types.ts";

/** The shape of the definition the fake `pi` captures. */
type ToolResult = {
	content: Array<{ type: string; text: string }>;
	details?: Record<string, unknown>;
	isError?: boolean;
};

type ToolDefinition = {
	name: string;
	label: string;
	description: string;
	promptGuidelines?: string[];
	parameters: { type: string; properties: Record<string, unknown> };
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
		onUpdate?: unknown,
		ctx?: ExtensionContext,
	): Promise<ToolResult>;
};

/** A fake `pi` that keeps the one registered tool. */
function fakePi(): { pi: ExtensionAPI; tool: () => ToolDefinition } {
	let captured: ToolDefinition | undefined;
	const pi = {
		registerTool: (definition: ToolDefinition) => {
			captured = definition;
		},
	} as unknown as ExtensionAPI;
	return {
		pi,
		tool: () => {
			assert.ok(captured, "registerProcTool registered no tool");
			return captured;
		},
	};
}

/** The tool context: only `cwd` is read. */
const ctx = { cwd: "/work/app" } as unknown as ExtensionContext;

/** Every text part of a result, joined, which is what the model reads. */
function textOf(result: ToolResult): string {
	return result.content.map((part) => part.text).join("\n");
}

/** The lines of a result's text, for line-oriented assertions. */
function linesOf(result: ToolResult): string[] {
	return textOf(result).split("\n");
}

/** A session listener, with only the fields a test cares about overridden. */
function listener(over: Partial<Listener> = {}): Listener {
	return {
		pid: 42,
		ports: [3000],
		cmdline: "node server.js",
		cwd: "/work/app",
		tier: "session",
		uid: 1000,
		sessionId: "s1",
		identity: "42:1000",
		...over,
	};
}

/** A managed process, with only the fields a test cares about overridden. */
function proc(over: Partial<ManagedProc> = {}): ManagedProc {
	return {
		id: "proc_1",
		name: "web",
		command: "npm run dev",
		cwd: "/work/app",
		pid: 500,
		pgid: 500,
		startedAt: 1,
		status: "running",
		logPath: "/tmp/proc_1.log",
		ports: [],
		urls: [],
		readiness: "ready",
		...over,
	};
}

type FakeManagerOptions = {
	procs?: ManagedProc[];
	clear?: number;
	start?: (options: StartOptions) => Promise<{ proc: ManagedProc; output: string }>;
	restart?: (idOrName: string) => Promise<{ proc: ManagedProc; output: string } | undefined>;
};

/** A manager that records what the tool asked it to do. */
function fakeManager(options: FakeManagerOptions = {}) {
	const procs = [...(options.procs ?? [])];
	const calls = {
		start: [] as StartOptions[],
		output: [] as Array<[string, number]>,
		stop: [] as Array<[string, boolean | undefined]>,
		restart: [] as string[],
	};
	const find = (idOrName: string | undefined): ManagedProc | undefined =>
		idOrName === undefined ? undefined : procs.find((entry) => entry.id === idOrName || entry.name === idOrName);

	const manager: ProcessManager = {
		list: () => [...procs],
		get: (idOrName: string) => find(idOrName),
		output: (idOrName: string, lines: number) => {
			calls.output.push([idOrName, lines]);
			const found = find(idOrName);
			return found === undefined ? undefined : `tail of ${found.name}`;
		},
		start: async (startOptions: StartOptions) => {
			calls.start.push(startOptions);
			if (options.start !== undefined) return options.start(startOptions);
			return { proc: proc({ name: startOptions.name, pid: 500, readiness: "pending" }), output: "" };
		},
		stop: async (idOrName: string, force?: boolean) => {
			calls.stop.push([idOrName, force]);
			const found = find(idOrName);
			return found === undefined ? undefined : { ...found, status: "killed" as const };
		},
		restart: async (idOrName: string) => {
			calls.restart.push(idOrName);
			if (options.restart !== undefined) return options.restart(idOrName);
			return { proc: proc({ id: "proc_2", name: idOrName, pid: 501, readiness: "unknown" }), output: "" };
		},
		clearFinished: () => options.clear ?? 0,
	} as unknown as ProcessManager;

	return { manager, calls };
}

type FakeDepsOptions = {
	manager?: ProcessManager;
	listeners?: Listener[];
	stopDiscovered?: ProcToolDeps["stopDiscovered"];
};

/** The tool's dependencies, with a fake manager, scan and discovered stop. */
function fakeDeps(options: FakeDepsOptions = {}): {
	deps: ProcToolDeps;
	scans: () => number;
	stopped: Array<{ identity: string; uid?: number; tier: Tier }>;
} {
	let scanCount = 0;
	const stopped: Array<{ identity: string; uid?: number; tier: Tier }> = [];
	const result: ScanResult = { supported: true, listeners: options.listeners ?? [] };
	const deps: ProcToolDeps = {
		manager: options.manager ?? fakeManager().manager,
		scan: async () => {
			scanCount += 1;
			return result;
		},
		stopDiscovered:
			options.stopDiscovered ??
			(async (row) => {
				stopped.push(row);
				return { ok: true };
			}),
	};
	return { deps, scans: () => scanCount, stopped };
}

/** Register the tool against fresh deps and run one call. */
async function run(deps: ProcToolDeps, params: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
	const { pi, tool } = fakePi();
	registerProcTool(pi, deps);
	return tool().execute("call-1", params, signal, undefined, ctx);
}

/** Temp log directories created by the integration tests, removed at the end. */
const dirs: string[] = [];

after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A fresh log directory for the real manager. */
function logDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-processes-proc-tool-"));
	dirs.push(dir);
	return dir;
}

/** A fake `spawn` whose child is pid 500 and says `beforeReturn` at once. */
function fakeSpawn(beforeReturn: string): SpawnLike {
	return () => ({
		pid: 500,
		stdout: {
			on(_event, cb) {
				if (beforeReturn !== "") cb(Buffer.from(beforeReturn));
			},
		},
		stderr: { on() {} },
		on() {},
	});
}

test("registers one proc tool with three prompt guidelines and the full schema", () => {
	const { pi, tool } = fakePi();
	registerProcTool(pi, fakeDeps().deps);
	const definition = tool();

	assert.equal(definition.name, "proc");
	assert.equal(definition.label, "Processes");
	assert.equal(definition.promptGuidelines?.length, 3);
	const guidelines = definition.promptGuidelines?.join(" ") ?? "";
	assert.match(guidelines, /proc start/);
	assert.match(guidelines, /nohup/);
	assert.match(guidelines, /proc output/);

	assert.deepEqual(
		Object.keys(definition.parameters.properties).sort(),
		["action", "all", "command", "cwd", "force", "lines", "name", "pid", "timeout", "waitForOutput"],
	);
});

test("an unknown action is an error naming all six actions", async () => {
	const result = await run(fakeDeps().deps, { action: "bogus" });

	assert.equal(result.isError, true);
	for (const action of ["start", "list", "output", "stop", "restart", "clear"]) {
		assert.match(textOf(result), new RegExp(action));
	}
});

test("start without name names the missing field and starts nothing", async () => {
	const { manager, calls } = fakeManager();
	const result = await run(fakeDeps({ manager }).deps, { action: "start", command: "npm run dev" });

	assert.equal(result.isError, true);
	assert.match(textOf(result), /name/);
	assert.equal(calls.start.length, 0);
});

test("start without command names the missing field and starts nothing", async () => {
	const { manager, calls } = fakeManager();
	const result = await run(fakeDeps({ manager }).deps, { action: "start", name: "web" });

	assert.equal(result.isError, true);
	assert.match(textOf(result), /command/);
	assert.equal(calls.start.length, 0);
});

test("start forwards its options, defaults cwd to the session and returns the pid", async () => {
	const { manager, calls } = fakeManager();
	const signal = new AbortController().signal;
	const result = await run(
		fakeDeps({ manager }).deps,
		{ action: "start", name: "web", command: "npm run dev", timeout: 0, waitForOutput: "ready" },
		signal,
	);

	const forwarded = calls.start[0];
	assert.equal(forwarded?.name, "web");
	assert.equal(forwarded?.command, "npm run dev");
	assert.equal(forwarded?.cwd, "/work/app");
	assert.equal(forwarded?.timeoutSeconds, 0);
	assert.equal(forwarded?.waitForOutput, "ready");
	assert.equal(forwarded?.signal, signal);

	const text = textOf(result);
	assert.match(text, /started web \(proc_1\) pid 500/);
	assert.match(text, /readiness pending/);
	assert.deepEqual(result.details, { id: "proc_1", pid: 500, readiness: "pending", urls: [], status: "running" });
});

test("start passes an explicit cwd through", async () => {
	const { manager, calls } = fakeManager();
	await run(fakeDeps({ manager }).deps, { action: "start", name: "web", command: "npm run dev", cwd: "/work/other" });

	assert.equal(calls.start[0]?.cwd, "/work/other");
});

test("start maps timeout to the manager's timeoutSeconds and passes an oversized value through", async () => {
	// The schema documents a 120 s maximum, but the manager owns the clamp and
	// the tool must not silently rewrite what the caller asked for.
	const { manager, calls } = fakeManager();
	const { deps } = fakeDeps({ manager });

	await run(deps, { action: "start", name: "web", command: "npm run dev", timeout: 5000 });

	assert.equal(calls.start[0]?.timeoutSeconds, 5000);
});

test("start appends the initial output tail after a blank line", async () => {
	const { manager } = fakeManager({
		start: async () => ({ proc: proc(), output: "server listening on :3000\n" }),
	});
	const result = await run(fakeDeps({ manager }).deps, { action: "start", name: "web", command: "npm run dev" });

	assert.match(textOf(result), /\n\nserver listening on :3000$/);
});

test("start with EADDRINUSE names the listener holding the port", async () => {
	const { manager } = fakeManager({
		start: async () => ({ proc: proc(), output: "listen EADDRINUSE: address already in use :::3000" }),
	});
	const { deps, scans } = fakeDeps({
		manager,
		listeners: [listener({ pid: 42, ports: [3000], cwd: "/work/conflict" })],
	});
	const result = await run(deps, { action: "start", name: "web", command: "npm run dev" });

	const text = textOf(result);
	assert.match(text, /port 3000 is held by pid 42 \(node server\.js, \/work\/conflict\)/);
	assert.equal(scans(), 1);
});

test("start with EADDRINUSE and no matching listener still names the port", async () => {
	const { manager } = fakeManager({
		start: async () => ({ proc: proc(), output: "listen EADDRINUSE: address already in use :::3000" }),
	});
	const result = await run(fakeDeps({ manager }).deps, { action: "start", name: "web", command: "npm run dev" });

	assert.match(textOf(result), /port 3000 is in use by another process/);
});

test("a manager start failure becomes an isError result instead of a throw", async () => {
	const { manager } = fakeManager({
		start: async () => {
			throw new Error("too many managed processes (max 8)");
		},
	});
	const result = await run(fakeDeps({ manager }).deps, { action: "start", name: "web", command: "npm run dev" });

	assert.equal(result.isError, true);
	assert.match(textOf(result), /too many managed processes \(max 8\)/);
});

test("list reports only running managed processes and hides the finished ones", async () => {
	const { manager } = fakeManager({
		procs: [
			proc(),
			proc({ id: "proc_2", name: "api", command: "node api.js", pid: 501, status: "exited" }),
			proc({ id: "proc_3", name: "broken", command: "python3 app.py", pid: 502, status: "failed" }),
			proc({ id: "proc_4", name: "stopped", command: "sleep 300", pid: 503, status: "killed" }),
		],
	});
	const result = await run(fakeDeps({ manager }).deps, { action: "list" });

	assert.deepEqual(linesOf(result), [
		"proc_1 web running pid=500 ready — npm run dev",
		"3 finished hidden; proc clear removes them",
	]);
	assert.deepEqual(result.details, { managed: 1, listeners: 0 });
});

test("list with only finished entries says how many are hidden", async () => {
	const { manager } = fakeManager({
		procs: [proc({ id: "proc_1", name: "broken", status: "failed", pid: 500 })],
	});
	const result = await run(fakeDeps({ manager }).deps, { action: "list" });

	assert.deepEqual(linesOf(result), [
		"no managed processes",
		"1 finished hidden; proc clear removes them",
	]);
	assert.deepEqual(result.details, { managed: 0, listeners: 0 });
});

test("list with all excludes the finished managed pids from the pi rows", async () => {
	const { manager } = fakeManager({
		procs: [
			proc(),
			proc({ id: "proc_2", name: "api", command: "node api.js", pid: 501, status: "exited" }),
		],
	});
	const { deps, scans } = fakeDeps({
		manager,
		listeners: [listener({ pid: 500 }), listener({ pid: 501 }), listener({ pid: 42, identity: "42:1" })],
	});
	const result = await run(deps, { action: "list", all: true });

	// pid 500 is the running managed process; pid 501's finished record must not
	// hide the live listener that now owns that pid.
	assert.deepEqual(linesOf(result), [
		"proc_1 web running pid=500 ready — npm run dev",
		"pi processes:",
		"session pid=501 ports=3000 node server.js (/work/app)",
		"session pid=42 ports=3000 node server.js (/work/app)",
		"1 finished hidden; proc clear removes them",
	]);
	assert.equal(scans(), 1);
	assert.deepEqual(result.details, { managed: 1, listeners: 2 });
});

test("list with all appends a `pi processes` section: the scanned rows that are not managed", async () => {
	const { manager } = fakeManager({ procs: [proc()] });
	const { deps } = fakeDeps({
		manager,
		listeners: [
			listener({ pid: 500 }),
			listener({ pid: 42, ports: [3000], cwd: "/work/conflict" }),
			listener({ pid: 43, tier: "pi", sessionId: "s2", ports: [8080], cmdline: "python -m http.server", cwd: undefined, identity: "43:1" }),
			listener({ pid: 44, tier: "pi", sessionId: "s2", ports: [], cmdline: "node worker.js", cwd: "/work/other", identity: "44:1" }),
		],
	});
	const result = await run(deps, { action: "list", all: true });

	assert.deepEqual(linesOf(result), [
		"proc_1 web running pid=500 ready — npm run dev",
		"pi processes:",
		"session pid=42 ports=3000 node server.js (/work/conflict)",
		"pi pid=43 ports=8080 python -m http.server (unknown cwd)",
		"pi pid=44 node worker.js (/work/other)",
	]);
	assert.deepEqual(result.details, { managed: 1, listeners: 3 });
});

test("list without all leaves the pi processes out", async () => {
	const { deps } = fakeDeps({ manager: fakeManager({ procs: [proc()] }).manager, listeners: [listener({ pid: 42 })] });
	const result = await run(deps, { action: "list" });

	assert.deepEqual(linesOf(result), ["proc_1 web running pid=500 ready — npm run dev"]);
	assert.deepEqual(result.details, { managed: 1, listeners: 0 });
});

test("list with all and nothing managed still prints the pi processes section", async () => {
	const { deps } = fakeDeps({ listeners: [listener({ pid: 42 })] });
	const result = await run(deps, { action: "list", all: true });

	assert.deepEqual(linesOf(result), ["pi processes:", "session pid=42 ports=3000 node server.js (/work/app)"]);
});

test("list caps the process rows at 30 and says how many are left", async () => {
	const procs = Array.from({ length: 35 }, (_, index) =>
		proc({ id: `proc_${index + 1}`, name: `p${index + 1}`, pid: 500 + index }),
	);
	const { manager } = fakeManager({ procs });
	const result = await run(fakeDeps({ manager }).deps, { action: "list" });

	const lines = linesOf(result);
	assert.equal(lines.filter((line) => line.startsWith("proc_")).length, 30);
	assert.equal(lines.at(-1), "… 5 more; /procs shows all");
});

test("list caps managed and pi-process rows together", async () => {
	const procs = Array.from({ length: 25 }, (_, index) =>
		proc({ id: `proc_${index + 1}`, name: `p${index + 1}`, pid: 500 + index }),
	);
	const listeners = Array.from({ length: 10 }, (_, index) =>
		listener({ pid: 100 + index, identity: `${100 + index}:1`, ports: [4000 + index] }),
	);
	const { manager } = fakeManager({ procs });
	const result = await run(fakeDeps({ manager, listeners }).deps, { action: "list", all: true });

	const lines = linesOf(result);
	const rows = lines.filter((line) => line.startsWith("proc_") || /^(session|pi|managed) pid=/.test(line));
	assert.equal(rows.length, 30);
	assert.equal(lines.at(-1), "… 5 more; /procs shows all");
});

test("output clamps the requested lines to 500", async () => {
	const { manager, calls } = fakeManager({ procs: [proc()] });
	const result = await run(fakeDeps({ manager }).deps, { action: "output", name: "web", lines: 1000 });

	assert.deepEqual(calls.output, [["web", 500]]);
	assert.equal(textOf(result), "tail of web");
});

test("output clamps the requested lines up to 1 and defaults to 100", async () => {
	const { manager, calls } = fakeManager({ procs: [proc()] });
	const { deps } = fakeDeps({ manager });

	await run(deps, { action: "output", name: "web", lines: 0 });
	await run(deps, { action: "output", name: "web" });

	assert.deepEqual(calls.output, [
		["web", 1],
		["web", 100],
	]);
});

test("output of a finished process still returns its log", async () => {
	const { manager, calls } = fakeManager({
		procs: [proc({ id: "proc_2", name: "broken", status: "failed", pid: 501 })],
	});
	const result = await run(fakeDeps({ manager }).deps, { action: "output", name: "broken" });

	assert.equal(result.isError, undefined);
	assert.equal(textOf(result), "tail of broken");
	assert.deepEqual(calls.output, [["broken", 100]]);
	assert.deepEqual(result.details, { id: "proc_2", pid: 501, status: "failed" });
});

test("output of an unknown process is an error", async () => {
	const result = await run(fakeDeps().deps, { action: "output", name: "ghost" });

	assert.equal(result.isError, true);
	assert.match(textOf(result), /no such process/);
});

test("stop by name stops the managed process", async () => {
	const { manager, calls } = fakeManager({ procs: [proc()] });
	const result = await run(fakeDeps({ manager }).deps, { action: "stop", name: "web", force: true });

	assert.deepEqual(calls.stop, [["web", true]]);
	assert.equal(textOf(result), "stopped web (killed)");
	assert.deepEqual(result.details, { id: "proc_1", pid: 500, status: "killed" });
});

test("stop by name still reaches a finished entry, which is not a list row", async () => {
	const { manager, calls } = fakeManager({ procs: [proc({ status: "failed" })] });
	const result = await run(fakeDeps({ manager }).deps, { action: "stop", name: "web" });

	assert.deepEqual(calls.stop, [["web", false]]);
	assert.equal(textOf(result), "stopped web (killed)");
});

test("stop of an unknown name is an error naming it, and scans nothing", async () => {
	const { deps, scans } = fakeDeps();
	const result = await run(deps, { action: "stop", name: "ghost" });

	assert.equal(result.isError, true);
	assert.equal(textOf(result), "no such process: ghost");
	assert.equal(scans(), 0);
});

test("stop with a name never falls through to pid, even when the name is unknown", async () => {
	// The model named a process and added a pid for good measure. If the name
	// misses, the pid must not be silently stopped instead: that would turn a
	// typo into a kill of whatever happened to listen on that pid.
	const { deps, scans, stopped } = fakeDeps({ listeners: [listener({ pid: 42 })] });
	const result = await run(deps, { action: "stop", name: "ghost", pid: 42 });

	assert.equal(result.isError, true);
	assert.equal(textOf(result), "no such process: ghost");
	assert.equal(scans(), 0, "the pid is never looked up");
	assert.deepEqual(stopped, [], "and nothing is signalled");
});

test("stop by pid stops a managed process through the manager, not read-only", async () => {
	// The scan lists the managed process under its pid too. A stop by that pid
	// is a stop of this session's own process and must reach the manager.
	const { manager, calls } = fakeManager({ procs: [proc()] });
	const { deps, scans, stopped } = fakeDeps({
		manager,
		listeners: [listener({ pid: 500, tier: "managed", identity: "500:1" })],
	});
	const result = await run(deps, { action: "stop", pid: 500 });

	assert.equal(result.isError, undefined);
	assert.equal(textOf(result), "stopped web (killed)");
	assert.deepEqual(result.details, { id: "proc_1", pid: 500, status: "killed" });
	assert.deepEqual(calls.stop, [["proc_1", undefined]], "the manager stops it by id");
	assert.equal(scans(), 0, "no scan is needed: the manager knows its own pids");
	assert.deepEqual(stopped, [], "the discovered path is never taken");
});

test("stop by pid of a session listener still goes through the discovered path", async () => {
	// A managed process and a leaked listener side by side: only the leaked
	// one is a discovered stop.
	const { manager, calls } = fakeManager({ procs: [proc()] });
	const { deps, stopped } = fakeDeps({ manager, listeners: [listener({ pid: 42 }), listener({ pid: 500, tier: "managed" })] });
	const result = await run(deps, { action: "stop", pid: 42 });

	assert.equal(textOf(result), "stopped pid 42");
	assert.deepEqual(calls.stop, [], "the manager is not asked");
	assert.deepEqual(stopped, [{ identity: "42:1000", uid: 1000, tier: "session" }]);
});

test("stop by pid stops a session listener through stopDiscovered", async () => {
	const { deps, scans, stopped } = fakeDeps({ listeners: [listener({ pid: 42 })] });
	const result = await run(deps, { action: "stop", pid: 42 });

	assert.equal(scans(), 1);
	assert.deepEqual(stopped, [{ identity: "42:1000", uid: 1000, tier: "session" }]);
	assert.equal(textOf(result), "stopped pid 42");
	assert.deepEqual(result.details, { pid: 42 });
});

test("stop by pid refuses a pi-tier row (another session's process) as read-only", async () => {
	// The model may clean up after its own session only; another pi session's
	// process is for the panel, which asks the user first.
	const { deps, stopped } = fakeDeps({ listeners: [listener({ pid: 42, tier: "pi", sessionId: "s2" })] });
	const result = await run(deps, { action: "stop", pid: 42 });

	assert.equal(result.isError, true);
	assert.equal(textOf(result), "read-only: only this session's listeners can be stopped from the tool");
	assert.deepEqual(stopped, [], "stopDiscovered is never asked");
});

test("stop by pid refuses a managed-tier row that the manager does not list", async () => {
	// A stale `managed` grade for a pid the manager no longer tracks is not a
	// session process either; the tool refuses rather than guess.
	const { deps, stopped } = fakeDeps({ listeners: [listener({ pid: 42, tier: "managed" })] });
	const result = await run(deps, { action: "stop", pid: 42 });

	assert.equal(result.isError, true);
	assert.match(textOf(result), /read-only/);
	assert.deepEqual(stopped, []);
});

test("stop by pid of an unknown listener is an error", async () => {
	const result = await run(fakeDeps().deps, { action: "stop", pid: 999 });

	assert.equal(result.isError, true);
	assert.match(textOf(result), /no such process/);
});

test("a refused discovered stop reports its reason", async () => {
	const { deps } = fakeDeps({
		listeners: [listener({ pid: 42 })],
		stopDiscovered: async () => ({ ok: false, reason: "changed" }),
	});
	const result = await run(deps, { action: "stop", pid: 42 });

	assert.equal(result.isError, true);
	assert.equal(textOf(result), "not stopped: changed");
});

test("restart restarts the managed process and reports it like a start", async () => {
	const { manager, calls } = fakeManager();
	const result = await run(fakeDeps({ manager }).deps, { action: "restart", name: "web" });

	assert.deepEqual(calls.restart, ["web"]);
	const text = textOf(result);
	assert.match(text, /restarted web \(proc_2\) pid 501/);
	assert.match(text, /readiness unknown/);
});

test("restart of a finished entry still restarts it", async () => {
	const { manager, calls } = fakeManager({ procs: [proc({ status: "failed" })] });
	const result = await run(fakeDeps({ manager }).deps, { action: "restart", name: "web" });

	assert.deepEqual(calls.restart, ["web"]);
	assert.match(textOf(result), /restarted web \(proc_2\) pid 501/);
});

test("restart of an unknown name is an error", async () => {
	const { manager } = fakeManager({ restart: async () => undefined });
	const result = await run(fakeDeps({ manager }).deps, { action: "restart", name: "ghost" });

	assert.equal(result.isError, true);
	assert.match(textOf(result), /no such process/);
});

test("clear reports how many finished processes it removed", async () => {
	const { manager } = fakeManager({ clear: 2 });
	const result = await run(fakeDeps({ manager }).deps, { action: "clear" });

	assert.equal(textOf(result), "cleared 2 finished process(es)");
	assert.deepEqual(result.details, { cleared: 2 });
});

test("start on the real manager reports the pid, pending readiness and the output tail", async () => {
	const manager = new ProcessManager({
		sessionId: "s1",
		logDir: logDir(),
		maxProcesses: 4,
		spawn: fakeSpawn("server listening on :3000\n"),
		now: () => 1000,
	});
	const result = await run(fakeDeps({ manager }).deps, {
		action: "start",
		name: "web",
		command: "npm run dev",
		timeout: 0,
	});

	const text = textOf(result);
	assert.match(text, /started web \(proc_1\) pid 500 · running · readiness pending/);
	assert.match(text, /\n\nserver listening on :3000/);
});

test("start on the real manager adds the busy-port line for EADDRINUSE output", async () => {
	const manager = new ProcessManager({
		sessionId: "s1",
		logDir: logDir(),
		maxProcesses: 4,
		spawn: fakeSpawn("listen EADDRINUSE: address already in use :::3000\n"),
		now: () => 1000,
	});
	const { deps } = fakeDeps({
		manager,
		listeners: [listener({ pid: 42, ports: [3000], cwd: "/work/conflict" })],
	});
	const result = await run(deps, { action: "start", name: "web", command: "npm run dev", timeout: 0 });

	assert.match(textOf(result), /\[pi-processes\] port 3000 is held by pid 42 \(node server\.js, \/work\/conflict\)/);
});

test("timeout 0 skips the readiness wait: the process is still pending and running", async () => {
	let scans = 0;
	const manager = new ProcessManager({
		sessionId: "s1",
		logDir: logDir(),
		maxProcesses: 4,
		spawn: fakeSpawn(""),
		now: () => 1000,
		scanProcId: async () => {
			scans += 1;
			return { ports: [3000] };
		},
	});
	const result = await run(fakeDeps({ manager }).deps, {
		action: "start",
		name: "web",
		command: "npm run dev",
		timeout: 0,
		waitForOutput: "never appears",
	});

	assert.match(textOf(result), /readiness pending/);
	assert.equal(scans, 0, "no wait means no readiness scan");
	assert.equal(manager.list()[0]?.status, "running");
});

test("timeout 2 with a never-appearing waitForOutput returns unknown and leaves the process running", async () => {
	let clock = 1000;
	const manager = new ProcessManager({
		sessionId: "s1",
		logDir: logDir(),
		maxProcesses: 4,
		spawn: fakeSpawn("booting\n"),
		now: () => clock,
		// Time moves only when the manager sleeps, so the 2 s budget is exact.
		sleep: async (ms) => {
			clock += ms;
		},
	});
	const result = await run(fakeDeps({ manager }).deps, {
		action: "start",
		name: "worker",
		command: "npm run worker",
		timeout: 2,
		waitForOutput: "ready",
	});

	const text = textOf(result);
	assert.match(text, /readiness unknown \(timed out waiting\)/);
	assert.equal(clock, 3000, "the start waited exactly its 2 s timeout");
	assert.equal(manager.list()[0]?.status, "running", "a timeout never kills the process");
	assert.deepEqual(manager.list().map((proc) => proc.readiness), ["unknown"]);
});

test("a finished managed process is hidden from list, readable with output and removed by clear", async () => {
	let exit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
	const manager = new ProcessManager({
		sessionId: "s1",
		logDir: logDir(),
		maxProcesses: 4,
		spawn: () => ({
			pid: 500,
			stdout: {
				on(_event, cb) {
					cb(Buffer.from("python3: not found\n"));
				},
			},
			stderr: { on() {} },
			on(event: "exit" | "error", cb: unknown) {
				if (event === "exit") exit = cb as typeof exit;
			},
		}),
		now: () => 1000,
	});
	const { deps } = fakeDeps({ manager });

	const started = await run(deps, { action: "start", name: "web", command: "python3 app.py", timeout: 0 });
	assert.equal(started.isError, undefined);

	exit?.(127, null);

	const listed = await run(deps, { action: "list" });
	assert.deepEqual(linesOf(listed), [
		"no managed processes",
		"1 finished hidden; proc clear removes them",
	]);

	const output = await run(deps, { action: "output", name: "web" });
	assert.equal(textOf(output), "python3: not found");
	assert.equal(output.details?.status, "failed");

	const cleared = await run(deps, { action: "clear" });
	assert.deepEqual(cleared.details, { cleared: 1 });
	assert.deepEqual(linesOf(await run(deps, { action: "list" })), ["no managed processes"]);
});
