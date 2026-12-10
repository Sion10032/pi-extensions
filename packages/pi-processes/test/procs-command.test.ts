/**
 * The `/procs` command: registration and the wiring between the panel and the
 * manager, the scanner and the discovered-stop helper.
 *
 * A fake `pi` captures the command and a fake `ctx.ui.custom` invokes the panel
 * factory exactly as pi does, including calling `dispose` on the component when
 * the panel closes. The tests then inspect the panel's injected dependencies,
 * so every assertion is about wiring: which scan ran, which stop was dispatched,
 * and which interval is left running.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";

import { DEFAULT_CONFIG, type Config } from "../src/config.ts";
import { registerProcsCommand, type ProcsCommandDeps } from "../src/command/procs.ts";
import type { ProcessManager } from "../src/managed/manager.ts";
import type { ScanResult } from "../src/scan/index.ts";
import { ProcessPicker, type PickerDeps } from "../src/tui/picker.ts";
import type { Listener, ManagedProc, SnapshotRow, Tier } from "../src/types.ts";

/** The definition the fake `pi` captured. */
type CommandDefinition = {
	name?: string;
	description: string;
	handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
};

/** A fake `pi` that keeps the one registered command. */
function fakePi(): { pi: ExtensionAPI; command: () => CommandDefinition } {
	let captured: CommandDefinition | undefined;
	const pi = {
		registerCommand: (name: string, definition: { description: string; handler: CommandDefinition["handler"] }) => {
			captured = { name, ...definition };
		},
	} as unknown as ExtensionAPI;
	return {
		pi,
		command: () => {
			assert.ok(captured, "registerProcsCommand registered no command");
			return captured;
		},
	};
}

/** A supervised process, with only the fields a test cares about overridden. */
function managedProc(over: Partial<ManagedProc> = {}): ManagedProc {
	return {
		id: "proc_web",
		name: "web",
		command: "npm run dev",
		cwd: "/home/u/p/web",
		pid: 500,
		pgid: 500,
		startedAt: 95_000,
		status: "running",
		logPath: "/home/u/.pi/logs/proc_web.log",
		ports: [3_000],
		urls: ["http://localhost:3000"],
		readiness: "ready",
		...over,
	};
}

/** A scanned pi process, with only the fields a test cares about overridden. */
function listener(over: Partial<Listener> = {}): Listener {
	return {
		pid: 600,
		ports: [5_173],
		cmdline: "node vite",
		cwd: "/home/u/p/app",
		startedAt: 91_000,
		uid: 1_000,
		sessionId: "s1",
		tier: "session",
		identity: "600:91000",
		...over,
	};
}

/** A manager whose three used methods record their calls. */
function fakeManager(result: ManagedProc | undefined = managedProc()): {
	manager: ProcessManager;
	calls: { stop: string[]; output: Array<[string, number]>; list: number };
} {
	const calls = { stop: [] as string[], output: [] as Array<[string, number]>, list: 0 };
	const manager = {
		list: () => {
			calls.list++;
			return result === undefined ? [] : [result];
		},
		stop: async (idOrName: string) => {
			calls.stop.push(idOrName);
			return result;
		},
		output: (idOrName: string, lines: number) => {
			calls.output.push([idOrName, lines]);
			return "log tail";
		},
	} as unknown as ProcessManager;
	return { manager, calls };
}

/** The identity theme: styling never changes what a test sees. */
const theme = {
	fg: (_name: string, text: string) => text,
	bold: (text: string) => text,
	bg: (_name: string, text: string) => text,
};

/** The real keybindings table, forwarded exactly as the command received it. */
const testKeybindings = new KeybindingsManager(TUI_KEYBINDINGS) as unknown as CustomCall["keybindings"];

type CustomCall = {
	theme: typeof theme;
	keybindings: unknown;
	done: (result?: unknown) => void;
	tui: { requestRender: () => void };
};

/** A fake `ctx` whose `custom` mirrors pi's editor-slot lifecycle. */
function fakeContext(): {
	ctx: ExtensionCommandContext;
	notifications: Array<{ message: string; level: string | undefined }>;
	customOptions: unknown[];
	closes: number;
	renders: number;
	panel: () => ProcessPicker;
	lastCall: () => CustomCall;
} {
	const notifications: Array<{ message: string; level: string | undefined }> = [];
	const customOptions: unknown[] = [];
	let renders = 0;
	let closes = 0;
	let component: ProcessPicker | undefined;
	let lastCall: CustomCall | undefined;

	const ctx = {
		cwd: "/home/u/p",
		ui: {
			notify: (message: string, level?: string) => {
				notifications.push({ message, level });
			},
			custom: async (
				factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (result?: unknown) => void) => unknown,
				options?: unknown,
			) => {
				customOptions.push(options);
				const tui = {
					requestRender: () => {
						renders++;
					},
				};
				const done = () => {
					closes++;
					// pi disposes the component when the panel closes it.
					component?.dispose();
				};
				lastCall = { tui, theme, keybindings: testKeybindings, done };
				component = (await factory(tui, theme, testKeybindings, done)) as ProcessPicker;
				return component;
			},
		},
	} as unknown as ExtensionCommandContext;

	return {
		ctx,
		notifications,
		customOptions,
		get closes() {
			return closes;
		},
		get renders() {
			return renders;
		},
		panel: () => {
			assert.ok(component, "the panel factory was never invoked");
			return component;
		},
		lastCall: () => {
			assert.ok(lastCall, "the panel factory was never invoked");
			return lastCall;
		},
	};
}

/** The panel's injected dependencies, to assert the wiring behind its surface. */
function depsOf(panel: ProcessPicker): PickerDeps {
	return (panel as unknown as { deps: PickerDeps }).deps;
}

/** Dependencies with inert defaults; a test overrides just what it drives. */
function makeDeps(over: Partial<ProcsCommandDeps> = {}): {
	deps: ProcsCommandDeps;
	scanCalls: () => number;
	stopCalls: Array<{ identity: string; uid?: number; tier: Tier }>;
} {
	const stopCalls: Array<{ identity: string; uid?: number; tier: Tier }> = [];
	let scans = 0;
	const sessionInfo = new Map([["s1", { cwd: "/home/u/p" }]]);
	const defaults: ProcsCommandDeps = {
		manager: () => fakeManager().manager,
		sessionId: () => "s1",
		sessionInfo: (id) => sessionInfo.get(id),
		sessionInfoVersion: () => 0,
		scan: async () => ({ supported: true, listeners: [listener()] }),
		stopDiscovered: async (row) => {
			stopCalls.push(row);
			return { ok: true };
		},
		config: { ...DEFAULT_CONFIG, scanIntervalMs: 0 } as Config,
	};
	const scan = over.scan ?? defaults.scan;
	const deps: ProcsCommandDeps = {
		...defaults,
		...over,
		scan: async () => {
			scans++;
			return scan();
		},
	};
	return { deps, scanCalls: () => scans, stopCalls };
}

/** Register the command and run its handler once against `ctx`. */
async function open(deps: ProcsCommandDeps): Promise<ReturnType<typeof fakeContext>> {
	const { pi, command } = fakePi();
	registerProcsCommand(pi, deps);
	const fake = fakeContext();
	await command().handler("", fake.ctx);
	return fake;
}

/** Let a `void this.action()` promise chain finish. */
function settle(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

// --------------------------------------------------------------- registration

test("registers one command named procs with a description that mentions processes", () => {
	const { pi, command } = fakePi();
	registerProcsCommand(pi, makeDeps().deps);

	assert.equal(command().name, "procs");
	assert.equal(command().description, "Show managed and discovered processes");
	assert.match(command().description, /process/i);
});

// ------------------------------------------------------------------- no session

test("before a session exists it warns and never opens the panel", async () => {
	const { deps, scanCalls } = makeDeps({ manager: () => undefined });
	const fake = await open(deps);

	assert.deepEqual(fake.notifications, [{ message: "no active session yet", level: "warning" }]);
	assert.equal(fake.customOptions.length, 0, "no panel opened");
	assert.equal(scanCalls(), 0, "no scan before a session exists");
});

// ------------------------------------------------------------------ opening

test("opens the panel in the editor slot without an overlay option after one initial scan", async () => {
	const { deps, scanCalls } = makeDeps();
	const fake = await open(deps);

	assert.deepEqual(fake.customOptions, [undefined], "ctx.ui.custom receives no options");
	assert.ok(fake.panel() instanceof ProcessPicker);
	assert.equal(scanCalls(), 1, "one scan before the first render");
	assert.equal(fake.renders, 0, "the factory only builds the component");
	assert.deepEqual(fake.notifications, []);
});

test("forwards the keybindings manager, the session cwd and the session id to the panel", async () => {
	const { deps } = makeDeps();
	const fake = await open(deps);

	assert.equal(depsOf(fake.panel()).keybindings, testKeybindings);
	assert.equal(fake.lastCall().keybindings, testKeybindings);
	assert.equal(depsOf(fake.panel()).cwd, "/home/u/p");
	assert.equal(depsOf(fake.panel()).sessionId, "s1", "the picker groups the All scope by this session");
	assert.deepEqual(depsOf(fake.panel()).sessionInfo("s1"), { cwd: "/home/u/p" });
	assert.equal(depsOf(fake.panel()).sessionInfo("s2"), undefined);
	assert.equal(depsOf(fake.panel()).sessionInfoVersion?.(), 0);
});

test("the snapshot merges the manager list with the scan result", async () => {
	const { deps } = makeDeps();
	const fake = await open(deps);
	const snapshot = depsOf(fake.panel()).snapshot();

	assert.deepEqual(
		snapshot.rows.map((row) => row.kind),
		["managed", "listener"],
	);
	assert.equal(snapshot.rows[0]?.label, "web");
	assert.equal(snapshot.rows[0]?.id, "proc_web");
	assert.equal(snapshot.rows[0]?.sessionId, "s1", "the live session's id labels the managed row");
	assert.equal(snapshot.rows[1]?.identity, "600:91000");
	assert.equal(snapshot.rows[1]?.ports[0], 5_173);
	assert.equal(snapshot.rows[1]?.sessionId, "s1", "a scanned row carries the session its marker names");
	assert.equal(snapshot.managedRunning, 1);
});

test("the snapshot hides a finished managed process while its log stays readable", async () => {
	const running = managedProc();
	const failed = managedProc({
		id: "proc_broken",
		name: "broken",
		command: "python3 app.py",
		pid: 501,
		status: "failed",
		ports: [],
		urls: [],
	});
	const outputCalls: Array<[string, number]> = [];
	const manager = {
		list: () => [running, failed],
		output: (idOrName: string, lines: number) => {
			outputCalls.push([idOrName, lines]);
			return idOrName === "proc_broken" ? "python3: not found" : "running log";
		},
		stop: async () => undefined,
	} as unknown as ProcessManager;
	const { deps } = makeDeps({ manager: () => manager });
	const fake = await open(deps);
	const panelDeps = depsOf(fake.panel());

	const snapshot = panelDeps.snapshot();
	assert.deepEqual(snapshot.rows.map((row) => [row.kind, row.id]), [
		["managed", "proc_web"],
		["listener", undefined],
	]);
	assert.equal(snapshot.managedFinished, 1, "the hidden entry is still counted");

	// The hidden entry has no row, but the manager can still read its log.
	assert.equal(
		panelDeps.output({
			kind: "managed",
			id: "proc_broken",
			pid: 501,
			ports: [],
			label: "broken",
			command: "python3 app.py",
			tier: "managed",
			stoppable: true,
		}),
		"python3: not found",
	);
	assert.deepEqual(outputCalls, [["proc_broken", 40]]);
});

test("refresh re-scans and the snapshot follows the new scan", async () => {	let result: ScanResult = { supported: true, listeners: [listener()] };
	const { deps } = makeDeps({
		scan: async () => result,
	});
	const fake = await open(deps);
	const panelDeps = depsOf(fake.panel());

	assert.equal(panelDeps.snapshot().rows.length, 2);

	result = { supported: false, listeners: [listener({ pid: 601, identity: "601:91000", ports: [5_174] })] };
	await panelDeps.refresh();

	const snapshot = panelDeps.snapshot();
	assert.equal(snapshot.supported, false);
	assert.equal(snapshot.rows.length, 2);
	assert.equal(snapshot.rows[1]?.identity, "601:91000");
});

test("a failing refresh keeps the previous snapshot", async () => {
	let fail = false;
	const { deps } = makeDeps({
		scan: async () => {
			if (fail) throw new Error("offline");
			return { supported: true, listeners: [listener()] };
		},
	});
	const fake = await open(deps);
	const panelDeps = depsOf(fake.panel());

	fail = true;
	await panelDeps.refresh();

	const snapshot = panelDeps.snapshot();
	assert.equal(snapshot.supported, true);
	assert.equal(snapshot.rows[1]?.identity, "600:91000", "the old scan is still shown");
});

test("a failing first scan still opens the panel with an empty snapshot", async () => {
	const { deps } = makeDeps({
		scan: async () => {
			throw new Error("no /proc");
		},
	});
	const fake = await open(deps);
	const snapshot = depsOf(fake.panel()).snapshot();

	assert.equal(snapshot.supported, true);
	assert.equal(snapshot.rows.length, 1, "the managed row is still shown");
	assert.equal(snapshot.rows[0]?.kind, "managed");
	assert.deepEqual(fake.notifications, []);
});

// -------------------------------------------------------------------- stop

test("stop on a managed row goes to the manager and reports whether it stopped it", async () => {
	const { manager, calls } = fakeManager();
	const { deps } = makeDeps({ manager: () => manager });
	const fake = await open(deps);
	const panelDeps = depsOf(fake.panel());
	const [managed] = panelDeps.snapshot().rows;

	assert.ok(managed);
	const result = await panelDeps.stop(managed);

	assert.deepEqual(calls.stop, ["proc_web"]);
	assert.deepEqual(result, { ok: true });
});

test("stop on a managed row the manager did not stop is not ok", async () => {
	const { manager } = fakeManager();
	const { deps } = makeDeps({
		manager: () => ({ ...manager, stop: async () => undefined }) as unknown as ProcessManager,
	});
	const fake = await open(deps);
	const panelDeps = depsOf(fake.panel());
	const [managed] = panelDeps.snapshot().rows;

	assert.ok(managed);
	assert.deepEqual(await panelDeps.stop(managed), { ok: false });
});

test("stop on a listener row carries its identity, uid and tier to stopDiscovered", async () => {
	const { deps, stopCalls } = makeDeps();
	const fake = await open(deps);
	const panelDeps = depsOf(fake.panel());
	const row = panelDeps.snapshot().rows[1];

	assert.ok(row);
	const result = await panelDeps.stop(row);

	assert.deepEqual(stopCalls, [{ identity: "600:91000", uid: 1_000, tier: "session" }]);
	assert.deepEqual(result, { ok: true });
});

// ------------------------------------------------------------------- output

test("output reads the manager log tail for a managed row only", async () => {
	const { manager, calls } = fakeManager();
	const { deps } = makeDeps({ manager: () => manager });
	const fake = await open(deps);
	const panelDeps = depsOf(fake.panel());
	const [managed, discovered] = panelDeps.snapshot().rows;

	assert.ok(managed);
	assert.ok(discovered);
	assert.equal(panelDeps.output(managed), "log tail");
	assert.deepEqual(calls.output, [["proc_web", 40]]);

	assert.equal(panelDeps.output(discovered), undefined, "listeners have no manager log");
	assert.equal(calls.output.length, 1);
});

// ---------------------------------------------------------------- lifecycle

test("closing the panel leaves no interval behind", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const { deps, scanCalls } = makeDeps({
		config: { ...DEFAULT_CONFIG, scanIntervalMs: 10 },
	});
	const fake = await open(deps);
	assert.equal(scanCalls(), 1, "initial scan");

	t.mock.timers.tick(30);
	await settle();
	assert.equal(scanCalls(), 4, "the panel ticks on its own interval");

	fake.panel().handleInput("\x1b");
	assert.equal(fake.closes, 1, "esc closed the panel");
	const afterClose = scanCalls();

	t.mock.timers.tick(30);
	await settle();
	assert.equal(scanCalls(), afterClose, "dispose stopped the interval");
});

test("closing the panel calls clearInterval on the panel's timer", async (t) => {
	const clear = t.mock.method(globalThis, "clearInterval");
	const { deps } = makeDeps({
		config: { ...DEFAULT_CONFIG, scanIntervalMs: 60_000 },
	});
	const fake = await open(deps);

	assert.equal(clear.mock.callCount(), 0, "the timer is live while the panel is open");
	fake.panel().handleInput("\x1b");

	assert.equal(fake.closes, 1);
	assert.equal(clear.mock.callCount(), 1, "dispose cleared the interval");
});

test("a failing ui.custom is notified instead of thrown", async () => {
	const { pi, command } = fakePi();
	registerProcsCommand(pi, makeDeps().deps);
	const notifications: Array<{ message: string; level: string | undefined }> = [];
	const ctx = {
		ui: {
			notify: (message: string, level?: string) => notifications.push({ message, level }),
			custom: async () => {
				throw new Error("terminal gone");
			},
		},
	} as unknown as ExtensionCommandContext;

	await assert.doesNotReject(command().handler("", ctx));
	assert.equal(notifications.length, 1);
	assert.equal(notifications[0]?.level, "error");
	assert.match(notifications[0]?.message ?? "", /terminal gone/);
});

test("triggering a stop through the panel calls the manager for a managed row", async () => {
	const { manager, calls } = fakeManager();
	const { deps } = makeDeps({ manager: () => manager });
	const fake = await open(deps);
	const panel = fake.panel();
	const row: SnapshotRow | undefined = depsOf(panel).snapshot().rows[0];
	assert.ok(row);

	panel.handleInput("\x13");
	panel.handleInput("\r");
	await settle();

	assert.deepEqual(calls.stop, ["proc_web"]);
	assert.ok(panel.render(160).some((line) => line.includes("stopped")), "the list reports the stop");
});
