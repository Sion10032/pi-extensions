/**
 * The `/procs` picker.
 *
 * The picker is a plain component: `render(width)` returns ANSI-safe strings,
 * `handleInput` mutates its own mode and selection, and every outside effect
 * goes through the injected `PickerDeps`. Input is driven through the same
 * `matchesKey` / `KeybindingsManager` path `/sessions` uses, including the Kitty
 * protocol's CSI-u sequences.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { KeybindingsManager, matchesKey, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";

import { type PickerDeps, type PickerSessionInfo, ProcessPicker } from "../src/tui/picker.ts";
import type { Snapshot, SnapshotRow } from "../src/types.ts";

const NOW = 100_000;

/** Session metadata the fake `sessionInfo` map returns by default. */
type SessionMap = Record<string, PickerSessionInfo>;

const SESSIONS: SessionMap = {
	s1: { cwd: "/home/u/p" },
	s2: { cwd: "/home/u/elsewhere" },
	s3: { cwd: "/home/u/p/app" },
	"wine-session-1": { cwd: "/home/u/.wine" },
};

/** A listener row; tests override the fields they care about. */
function listenerRow(over: Partial<SnapshotRow> = {}): SnapshotRow {
	return {
		kind: "listener",
		pid: 600,
		ports: [5173],
		label: "node vite",
		command: "node vite",
		tier: "session",
		cwd: "/home/u/p/app",
		startedAt: 91_000,
		identity: "600:91",
		uid: 1_000,
		sessionId: "s1",
		stoppable: true,
		...over,
	};
}

/** A supervised row. */
function managedRow(over: Partial<SnapshotRow> = {}): SnapshotRow {
	return {
		kind: "managed",
		id: "proc_1",
		pid: 500,
		pgid: 500,
		ports: [3_000],
		label: "web",
		command: "npm run dev",
		tier: "managed",
		cwd: "/home/u/p/web",
		startedAt: 95_000,
		sessionId: "s1",
		status: "running",
		readiness: "ready",
		urls: ["http://localhost:3000"],
		stoppable: true,
		...over,
	};
}

/** Another session's pi process with a port, owned by the current user. */
function piRow(over: Partial<SnapshotRow> = {}): SnapshotRow {
	return listenerRow({
		pid: 800,
		ports: [8_080],
		label: "python -m http.server",
		command: "python -m http.server",
		tier: "pi",
		sessionId: "s2",
		identity: "800:91",
		stoppable: true,
		...over,
	});
}

/** Another session's pi process that the current user does not own: read-only. */
function foreignRow(over: Partial<SnapshotRow> = {}): SnapshotRow {
	return listenerRow({
		pid: 700,
		ports: [9_090],
		label: "python -m http.server",
		command: "python -m http.server",
		tier: "pi",
		sessionId: "s2",
		identity: "700:91",
		uid: 0,
		stoppable: false,
		...over,
	});
}

/** A pi process with marked descendants but no port of its own. */
function childrenRow(over: Partial<SnapshotRow> = {}): SnapshotRow {
	return listenerRow({
		pid: 850,
		ports: [],
		children: 2,
		label: "pi --worker",
		command: "pi --worker",
		tier: "pi",
		sessionId: "s3",
		identity: "850:91",
		stoppable: true,
		...over,
	});
}

/** A pi process outside the project folder: only visible in "all". */
function idleRow(over: Partial<SnapshotRow> = {}): SnapshotRow {
	return listenerRow({
		pid: 900,
		ports: [],
		label: "pi --idle",
		command: "pi --idle",
		tier: "pi",
		cwd: "/home/u/elsewhere",
		sessionId: "s2",
		identity: "900:91",
		stoppable: true,
		...over,
	});
}

/** A snapshot whose counters match its rows. */
function snap(rows: SnapshotRow[], over: Partial<Snapshot> = {}): Snapshot {
	const managedRunning = rows.filter((row) => row.kind === "managed" && row.status === "running").length;
	const managedFinished = rows.filter((row) => row.kind === "managed" && row.status !== "running").length;
	return { supported: true, rows, managedRunning, managedFinished, generatedAt: NOW, ...over };
}

/** Every assertion in this file renders wide enough for full metadata. */
const WIDTH = 120;

/** A theme with real bold and background escapes, so selection is observable. */
const theme = {
	fg: (_name: string, text: string) => text,
	bold: (text: string) => `\x1b[1m${text}\x1b[0m`,
	bg: (_name: string, text: string) => `\x1b[48;5;236m${text}\x1b[0m`,
};

/** The real keybindings table, so arrows, tab, enter and escape behave as in pi. */
const keybindings = new KeybindingsManager(TUI_KEYBINDINGS) as unknown as PickerDeps["keybindings"];

/** Let a `void this.action()` promise chain finish. */
function settle(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

/** The line the picker marks as selected. */
function selectedLine(lines: string[]): string | undefined {
	return lines.find((line) => line.includes("\x1b[48;"));
}

/** Every rendered line must fit the width it was given. */
function assertWidth(lines: string[], width: number): void {
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= width, `${JSON.stringify(line)} is wider than ${width}`);
	}
}

/** The search row, which starts with the Input prompt in either mode. */
function queryLine(lines: string[]): string | undefined {
	return lines.find((line) => {
		const trimmed = line.trimStart();
		return trimmed.startsWith(">") || (trimmed.startsWith("/") && !trimmed.includes("·"));
	});
}

/** A mouse event with inert defaults; tests override the fields they drive. */
function mouse(over: Partial<TuiMouseEvent>): TuiMouseEvent {
	return {
		type: "press",
		button: "left",
		x: 0,
		y: 0,
		screenX: 0,
		screenY: 0,
		width: WIDTH,
		height: 24,
		shift: false,
		alt: false,
		ctrl: false,
		...over,
	};
}

type Calls = {
	stop: SnapshotRow[];
	refresh: number;
	render: number;
	done: number;
};

function setup(
	options: {
		rows?: SnapshotRow[];
		snapshot?: Snapshot;
		deps?: Partial<PickerDeps>;
		sessions?: SessionMap;
		intervalMs?: number;
	} = {},
): { panel: ProcessPicker; calls: Calls; setSnapshot: (next: Snapshot) => void } {
	let current = options.snapshot
		?? snap(options.rows ?? [managedRow(), listenerRow(), piRow(), childrenRow(), idleRow()]);
	const calls: Calls = { stop: [], refresh: 0, render: 0, done: 0 };
	const deps: PickerDeps = {
		snapshot: () => current,
		stop: async (row) => {
			calls.stop.push(row);
			return { ok: true };
		},
		refresh: async () => {
			calls.refresh++;
		},
		output: () => undefined,
		done: () => {
			calls.done++;
		},
		theme: theme as PickerDeps["theme"],
		keybindings,
		tui: { requestRender: () => { calls.render++; } } as unknown as PickerDeps["tui"],
		cwd: "/home/u/p",
		sessionId: "s1",
		sessionInfo: (id) => (options.sessions ?? SESSIONS)[id],
		sessionInfoVersion: () => 0,
		home: "/home/u",
		intervalMs: options.intervalMs ?? 0,
		now: () => NOW,
		...options.deps,
	};
	return {
		panel: new ProcessPicker(deps),
		calls,
		setSnapshot: (next) => {
			current = next;
		},
	};
}

// ------------------------------------------------------------------ rendering

test("renders the picker header, normal hint lines and the selected background", () => {
	const { panel } = setup();
	const lines = panel.render(WIDTH);
	const header = lines[0] ?? "";

	assert.ok(header.includes("Processes"), header);
	assert.ok(header.includes("◉ Session"), header);
	assert.ok(header.includes("○ Project"), header);
	assert.ok(header.includes("○ All"), header);
	assert.ok(header.includes("2/5"), header);
	assert.equal(queryLine(lines), undefined, "normal mode has no search row");

	const selected = selectedLine(lines) ?? "";
	assert.ok(selected.includes("npm run dev"), selected);
	assert.ok(selected.includes("3000"), selected);
	assert.ok(selected.includes("5s"), selected);
	assert.ok(selected.includes("pid 500"), selected);
	assert.ok(selected.includes("s s1"), selected);

	assert.ok(lines.some((line) => line.includes("node vite")), "another row of the current session");
	assert.ok(!lines.some((line) => line.includes("pi --worker")), "another session is not in Session");
	assert.ok(!lines.some((line) => line.includes("pi --idle")), "another session is not in Session");
	assertWidth(lines, WIDTH);

	const hints = lines.filter((line) => line.includes("move") || line.includes("/ search"));
	assert.equal(hints.length, 2);
	assert.ok(hints[0]?.includes("j/k/↑/↓ move"));
	assert.ok(hints[0]?.includes("h/l collapse/expand"));
	assert.ok(hints[0]?.includes("enter details"));
	assert.ok(hints[0]?.includes("q close"));
	assert.ok(hints[1]?.includes("/ search"));
	assert.ok(hints[1]?.includes("tab session/project/all"));
	assert.ok(hints[1]?.includes("ctrl+s stop"));
	assert.ok(hints[1]?.includes("ctrl+r refresh"));
});

test("hints render directly under the title, before the data rows", () => {
	const { panel } = setup();
	const lines = panel.render(WIDTH);
	const index = (predicate: (line: string) => boolean) => lines.findIndex(predicate);

	const title = index((line) => line.includes("Processes"));
	const hint1 = index((line) => line.includes("j/k/↑/↓ move"));
	const hint2 = index((line) => line.includes("/ search"));
	const firstRow = index((line) => line.includes("npm run dev"));
	const lastRow = lines.findLastIndex((line) => /pid \d+/.test(line));

	assert.equal(title, 0);
	assert.deepEqual([hint1, hint2], [1, 2], "title, then both hint lines");
	assert.equal(firstRow, hint2 + 1, "the data rows follow the hints directly");
	assert.ok(firstRow <= lastRow, "the rows form one block");
	assert.deepEqual(lines.slice(lastRow + 1), [""], "no footer after the last row, one blank line");
});

test("search mode shows the prefilled query row and its own hint line", () => {
	const { panel } = setup();
	panel.handleInput("/");
	const lines = panel.render(WIDTH);
	const query = queryLine(lines) ?? "";
	assert.ok(query.startsWith("/"), query);
	assert.ok(lines.some((line) => line.includes("enter apply")));
	assert.ok(lines.some((line) => line.includes("esc clear")));
	assert.ok(lines.some((line) => line.includes("ctrl+u clear line")));
	assert.ok(!lines.some((line) => line.includes("q close")), "normal hints are replaced while searching");
});

test("backspace on an empty query leaves search mode without closing the panel", () => {
	const { panel, calls } = setup();
	panel.handleInput("/");
	assert.ok(queryLine(panel.render(WIDTH)) !== undefined, "search row visible");

	panel.handleInput("\x7f");
	assert.equal(queryLine(panel.render(WIDTH)), undefined, "search row hidden");
	assert.ok(panel.render(WIDTH).some((line) => line.includes("q close")), "normal hints are back");
	assert.equal(calls.done, 0, "the panel stays open");
});

test("backspace with a query edits it and stays in search", () => {
	const { panel } = setup();
	panel.handleInput("/");
	panel.handleInput("n");
	assert.ok((queryLine(panel.render(WIDTH)) ?? "").includes("n"));

	panel.handleInput("\x7f");
	assert.ok(queryLine(panel.render(WIDTH)) !== undefined, "still searching");
	assert.ok(!(queryLine(panel.render(WIDTH)) ?? "").includes("n"), "the character is gone");
});

test("page up and page down move by a screen and are not listed in the hints", () => {
	const rows = Array.from({ length: 12 }, (_, index) => listenerRow({
		pid: 1_000 + index,
		command: `proc ${index}`,
		label: `proc ${index}`,
		identity: `${1_000 + index}:91`,
	}));
	const { panel } = setup({ rows });
	const picked = () => selectedLine(panel.render(WIDTH)) ?? "";

	panel.handleInput("\x1b[6~");
	assert.ok(picked().includes("proc 10"), picked());
	panel.handleInput("\x1b[5~");
	assert.ok(picked().includes("proc 0"), picked());

	panel.handleInput("/");
	panel.handleInput("\x1b[6~");
	assert.ok(picked().includes("proc 10"), picked());
	assert.ok(!panel.render(WIDTH).some((line) => /page\s?up|page\s?down|pgup|pgdn/i.test(line)));
});

test("typing letters filters the list and shows the query in the search row", () => {
	const wine = listenerRow({
		pid: 610,
		ports: [5_174],
		command: "wine app.exe",
		label: "wine app.exe",
		identity: "610:91",
	});
	const { panel } = setup({ rows: [managedRow(), wine, piRow(), childrenRow(), idleRow()] });

	assert.ok(panel.render(WIDTH).some((line) => line.includes("npm run dev")));
	panel.handleInput("/");
	let typed = "";
	for (const char of "wine") {
		typed += char;
		panel.handleInput(char);
		const lines = panel.render(WIDTH);
		assert.ok(queryLine(lines)?.includes(typed), `query row after ${typed}`);
	}

	const lines = panel.render(WIDTH);
	assert.ok(lines.some((line) => line.includes("wine app.exe")), "matching row");
	assert.ok(!lines.some((line) => line.includes("npm run dev")), "non-matching managed row is hidden");
	assert.ok(!lines.some((line) => line.includes("python -m http.server")), "non-matching listener is hidden");
	assertWidth(lines, WIDTH);
});

test("slash enters search, j/k still move, enter applies, esc clears and q types", () => {
	const wine = listenerRow({
		pid: 610,
		ports: [5_174],
		command: "wine app.exe",
		label: "wine app.exe",
		identity: "610:91",
	});
	const { panel } = setup({ rows: [managedRow(), wine, piRow(), childrenRow(), idleRow()] });
	const picked = () => selectedLine(panel.render(WIDTH)) ?? "";

	panel.handleInput("/");
	assert.ok((queryLine(panel.render(WIDTH)) ?? "").startsWith("/"), "slash opens the input");
	assert.ok(picked().includes("npm run dev"));

	panel.handleInput("j");
	assert.ok(picked().includes("wine app.exe"), "j moves while searching");
	panel.handleInput("k");
	assert.ok(picked().includes("npm run dev"), "k moves while searching");

	panel.handleInput("q");
	assert.ok((queryLine(panel.render(WIDTH)) ?? "").includes("q"), "q is a normal character while searching");
	panel.handleInput("\x15");
	assert.ok(!(queryLine(panel.render(WIDTH)) ?? "").includes("q"), "ctrl+u clears the line");

	for (const char of "wine") panel.handleInput(char);
	assert.ok(panel.render(WIDTH).some((line) => line.includes("wine app.exe")));
	panel.handleInput("\r");

	const committed = panel.render(WIDTH);
	assert.equal(queryLine(committed), undefined, "enter leaves search");
	assert.ok((committed[0] ?? "").includes("filter: wine"), "the query stays as a filter");
	assert.ok(committed.some((line) => line.includes("wine app.exe")));
	assert.ok(!committed.some((line) => line.includes("npm run dev")), "the filter still hides rows");

	panel.handleInput("/");
	assert.ok((queryLine(panel.render(WIDTH)) ?? "").includes("wine"), "the input is prefilled from the filter");
	panel.handleInput("\x1b");

	const cleared = panel.render(WIDTH);
	assert.equal(queryLine(cleared), undefined, "esc leaves search");
	assert.ok(!(cleared[0] ?? "").includes("filter:"), "esc clears the query");
	assert.ok(cleared.some((line) => line.includes("npm run dev")));
});

test("normal j/k move, q closes, and esc clears a filter before closing", () => {
	const wine = listenerRow({
		pid: 610,
		ports: [5_174],
		command: "wine app.exe",
		label: "wine app.exe",
		identity: "610:91",
	});
	const { panel, calls } = setup({ rows: [managedRow(), wine, piRow(), childrenRow(), idleRow()] });
	const picked = () => selectedLine(panel.render(WIDTH)) ?? "";

	panel.handleInput("j");
	assert.ok(picked().includes("wine app.exe"), "j moves");
	panel.handleInput("k");
	assert.ok(picked().includes("npm run dev"), "k moves");
	assert.equal(queryLine(panel.render(WIDTH)), undefined, "j/k did not type");

	panel.handleInput("/");
	panel.handleInput("wine");
	panel.handleInput("\r");
	assert.ok((panel.render(WIDTH)[0] ?? "").includes("filter: wine"));

	panel.handleInput("\x1b");
	const filtered = panel.render(WIDTH);
	assert.equal(calls.done, 0, "esc clears the filter first");
	assert.ok(!(filtered[0] ?? "").includes("filter:"));
	assert.ok(filtered.some((line) => line.includes("npm run dev")));

	panel.handleInput("\x1b");
	assert.equal(calls.done, 1, "the second esc closes");

	const quit = setup();
	quit.panel.handleInput("q");
	assert.equal(quit.calls.done, 1, "q closes the panel");
});

test("navigation, enter and cancel are routed through the injected keybindings manager", () => {
	const seen: string[] = [];
	const spy = {
		matches: (data: string, action: Parameters<PickerDeps["keybindings"]["matches"]>[1]) => {
			seen.push(action);
			return keybindings.matches(data, action);
		},
	} as unknown as PickerDeps["keybindings"];
	const { panel, calls } = setup({ deps: { keybindings: spy } });

	panel.handleInput("\x1b[B");
	panel.handleInput("\x1b[A");
	assert.ok(seen.includes("tui.select.down"), "down arrow through the list");
	assert.ok(seen.includes("tui.select.up"), "up arrow through the list");

	panel.handleInput("\r");
	assert.ok(seen.includes("tui.select.confirm"), "enter through the list");
	assert.ok(panel.render(WIDTH).some((line) => line.includes("command")), "detail opened");

	panel.handleInput("\x1b");
	assert.ok(seen.includes("tui.select.cancel"), "esc through the list");
	assert.equal(calls.done, 0, "esc left detail, not the picker");
	panel.handleInput("\x1b");
	assert.equal(calls.done, 1, "esc closes from the list");
});

test("the selected row carries the kit background and every line fits 80 columns", () => {
	const { panel } = setup();
	const lines = panel.render(80);
	const selected = selectedLine(lines) ?? "";

	assert.ok(selected.includes("npm run dev"), selected);
	assert.ok(selected.startsWith("\x1b[48;5;236m"), JSON.stringify(selected));
	assertWidth(lines, 80);
});

test("selection follows the row key across refreshes and clamps when it disappears", () => {
	const { panel, setSnapshot } = setup();
	panel.handleInput("\x1b[B");
	assert.ok((selectedLine(panel.render(WIDTH)) ?? "").includes("node vite"));

	setSnapshot(snap([piRow(), listenerRow(), managedRow()]));
	assert.ok((selectedLine(panel.render(WIDTH)) ?? "").includes("node vite"), "same key after reorder");

	// piRow belongs to another session, so Session keeps only the managed row;
	// the vanished key clamps the old index into the one-row range.
	setSnapshot(snap([managedRow(), piRow()]));
	assert.ok((selectedLine(panel.render(WIDTH)) ?? "").includes("npm run dev"), "clamped when the key is outside the scope");

	setSnapshot(snap([managedRow()]));
	assert.ok((selectedLine(panel.render(WIDTH)) ?? "").includes("npm run dev"), "clamped to the first row");
});

// --------------------------------------------------------------------- keys

test("ctrl+s is accepted in both legacy and Kitty CSI-u forms", () => {
	assert.ok(matchesKey("\x13", "ctrl+s"), "legacy ctrl+s");
	assert.ok(matchesKey("\x1b[115;5u", "ctrl+s"), "Kitty ctrl+s");

	for (const sequence of ["\x13", "\x1b[115;5u"]) {
		const { panel, calls } = setup();
		panel.handleInput(sequence);
		const lines = panel.render(WIDTH);
		const stopLine = lines.findIndex((line) => line.includes("Stop npm run dev (pid 500)? enter confirm"));
		assert.equal(stopLine, 1, "the confirmation hint sits under the title");
		assert.ok(lines[stopLine]?.includes("esc/ctrl+c cancel"), JSON.stringify(sequence));
		assert.equal(calls.stop.length, 0);
	}
});

test("enter opens detail, esc returns to the list, and esc in the list calls done", () => {
	const { panel, calls } = setup();
	panel.handleInput("\r");
	const detail = panel.render(WIDTH);
	const text = detail.join("\n");
	for (const expected of ["command", "npm run dev", "cwd", "~/p/web", "ports", ":3000", "pid", "500", "pgid", "session", "s1", "age", "state", "running ready"]) {
		assert.ok(text.includes(expected), expected);
	}
	assert.ok(!detail.some((line) => line.trimStart().startsWith(">")), "detail hides the search input");
	assert.equal(detail.findIndex((line) => line.includes("esc back")), 1, "detail hints sit under the title");
	assert.ok(!detail.some((line) => line.includes("enter details")), "no list hints in detail");
	assert.equal(detail.at(-1), "", "the detail view ends with a blank line");
	assertWidth(detail, WIDTH);

	panel.handleInput("\x1b");
	const list = panel.render(WIDTH);
	assert.equal(queryLine(list), undefined, "normal mode has no search row");
	assert.ok(list.some((line) => line.includes("enter details")), "back in the list");
	assert.equal(calls.done, 0, "detail does not close the picker");

	panel.handleInput("\x1b");
	assert.equal(calls.done, 1, "esc closes from the list");
});

test("q closes from detail but does nothing in a pending confirmation", () => {
	const detail = setup();
	detail.panel.handleInput("\r");
	detail.panel.handleInput("q");
	assert.equal(detail.calls.done, 1, "q closes from detail");

	const confirm = setup();
	confirm.panel.handleInput("\x13");
	confirm.panel.handleInput("q");
	assert.equal(confirm.calls.done, 0, "q is ignored while the stop prompt owns the keys");
	assert.ok(confirm.panel.render(WIDTH).some((line) => line.includes("Stop npm run dev")));
});

test("session is the default scope; tab cycles project and all", () => {
	const otherHere = listenerRow({
		pid: 700,
		ports: [7_000],
		command: "node other-here",
		label: "node other-here",
		identity: "700:91",
		sessionId: "s2",
		cwd: "/home/u/p/app",
	});
	const orphanHere = listenerRow({
		pid: 710,
		ports: [7_100],
		command: "node orphan-here",
		label: "node orphan-here",
		identity: "710:91",
		sessionId: undefined,
		cwd: "/home/u/p",
	});
	const orphanOutside = listenerRow({
		pid: 720,
		ports: [7_200],
		command: "node orphan-outside",
		label: "node orphan-outside",
		identity: "720:91",
		sessionId: undefined,
		cwd: "/home/u/other",
	});
	const sub = childrenRow({ pid: 730, command: "node sub", label: "node sub", identity: "730:91", sessionId: "s3" });
	const { panel } = setup({
		rows: [managedRow(), listenerRow(), otherHere, orphanHere, orphanOutside, sub],
		sessions: { ...SESSIONS, s2: { cwd: "/home/u/p" } },
	});

	const session = panel.render(WIDTH);
	assert.ok((session[0] ?? "").includes("◉ Session"), session[0]);
	assert.ok((session[0] ?? "").includes("○ Project"), session[0]);
	assert.ok((session[0] ?? "").includes("○ All"), session[0]);
	assert.ok((session[0] ?? "").includes("2/6"), session[0]);
	assert.ok(session.some((line) => line.includes("npm run dev")), "the current session's managed row");
	assert.ok(session.some((line) => line.includes("node vite")), "the current session's listener");
	assert.ok(!session.some((line) => line.includes("node other-here")), "another session is out");
	assert.ok(!session.some((line) => line.includes("node orphan-here")), "a row with no session is out");

	panel.handleInput("\t");
	const project = panel.render(WIDTH);
	assert.ok((project[0] ?? "").includes("○ Session"), project[0]);
	assert.ok((project[0] ?? "").includes("◉ Project"), project[0]);
	assert.ok((project[0] ?? "").includes("4/6"), project[0]);
	assert.ok(project.some((line) => line.includes("npm run dev")), "the current session cwd matches");
	assert.ok(project.some((line) => line.includes("node vite")), "the current session's tree is visible");
	assert.ok(project.some((line) => line.includes("s1 · 2 procs")), "the current session has a heading");
	assert.ok(project.some((line) => line.includes("s2 · 1 procs")), "another session in this cwd has a heading");
	assert.ok(!project.some((line) => line.includes("node other-here")), "a non-current session starts collapsed");
	assert.ok(project.some((line) => line.includes("node orphan-here")), "an unresolvable session falls back to the process cwd");
	assert.ok(!project.some((line) => line.includes("node sub")), "a session subdirectory is not an exact match");
	assert.ok(!project.some((line) => line.includes("node orphan-outside")), "an outside process cwd does not match");
	assert.ok(!project.some((line) => line.includes("~/p ·")), "project has no directory node");

	panel.handleInput("\t");
	const all = panel.render(WIDTH);
	assert.ok((all[0] ?? "").includes("○ Session"), all[0]);
	assert.ok((all[0] ?? "").includes("○ Project"), all[0]);
	assert.ok((all[0] ?? "").includes("◉ All"), all[0]);
	assert.ok((all[0] ?? "").includes("6/6"), all[0]);
	assert.ok(all.some((line) => line.includes("~/p · 4 procs")), "the current directory first");
	assert.ok(!all.some((line) => line.includes("node orphan-outside")), "another directory starts collapsed");

	panel.handleInput("\t");
	const again = panel.render(WIDTH);
	assert.ok((again[0] ?? "").includes("◉ Session"), "tab wraps back to session");
});

test("project compares the session cwd exactly and falls back to the process cwd", () => {
	// The managed row was launched with a cwd outside the project, but its
	// session started in it: the session cwd is what Project compares.
	const managedOutside = managedRow({ cwd: "/srv/www" });
	// Another session's process happens to run in the project, but that session
	// started elsewhere: its session cwd wins over the process cwd.
	const otherSessionHere = listenerRow({
		pid: 700,
		ports: [7_000],
		command: "node other-session",
		label: "node other-session",
		identity: "700:91",
		sessionId: "s2",
		cwd: "/home/u/p",
	});
	// No session entry at all: the process cwd is the only directory available.
	const orphan = listenerRow({
		pid: 710,
		ports: [7_100],
		command: "node orphan",
		label: "node orphan",
		identity: "710:91",
		sessionId: undefined,
		cwd: "/home/u/p",
	});
	const { panel } = setup({ rows: [managedOutside, otherSessionHere, orphan] });

	assert.ok((panel.render(WIDTH)[0] ?? "").includes("1/3"), "Session holds only the managed row");
	panel.handleInput("\t");
	const project = panel.render(WIDTH);
	assert.ok((project[0] ?? "").includes("2/3"), project[0]);
	assert.ok(project.some((line) => line.includes("npm run dev")), "the session cwd keeps a managed row with an outside process cwd");
	assert.ok(project.some((line) => line.includes("node orphan")), "an unresolvable session uses the process cwd");
	assert.ok(!project.some((line) => line.includes("node other-session")), "a resolvable session cwd wins over the process cwd");
	assert.ok(project.some((line) => line.includes("s1 · 1 procs")), "the matching session has a heading");
});

// --------------------------------------------------------------------- tree

/**
 * Two sessions as the scanner now reports them: every marked process is a row
 * with its own `ppid` and ports.
 *
 * The current session holds a supervised root and a marked bash with two
 * generations under it. The other session is a wine prefix whose second root
 * lost its parent to init when it was reparented, plus a nested child.
 */
function treeRows(): SnapshotRow[] {
	const wine = "wine-session-1";
	return [
		managedRow({ pid: 500, ports: [3_000] }),
		listenerRow({
			pid: 610,
			ports: [],
			command: "bash -c make",
			label: "bash -c make",
			identity: "610:91",
			cwd: "/home/u/p/app/build",
		}),
		listenerRow({ pid: 611, ppid: 610, ports: [], command: "node worker", label: "node worker", identity: "611:91" }),
		listenerRow({ pid: 612, ppid: 611, ports: [4_444], command: "node server", label: "node server", identity: "612:91" }),
		piRow({ pid: 800, ports: [5_000], command: "wine app.exe", label: "wine app.exe", sessionId: wine, identity: "800:91" }),
		piRow({ pid: 802, ppid: 800, ports: [5_002], command: "wine child", label: "wine child", sessionId: wine, identity: "802:91" }),
		piRow({ pid: 801, ppid: 999, ports: [5_001], command: "wine orphan", label: "wine orphan", sessionId: wine, identity: "801:91" }),
	];
}

test("all groups rows under directories, then session nodes, current first", () => {
	const { panel } = setup({ rows: treeRows() });
	panel.handleInput("\t");
	panel.handleInput("\t");
	const lines = panel.render(WIDTH);
	const text = lines.join("\n");

	assert.ok((lines[0] ?? "").includes("◉ All"), lines[0]);
	assert.ok((lines[0] ?? "").includes("7/7"), lines[0]);
	assert.ok(text.includes("~/p · 4 procs"), text);
	assert.ok(text.includes("s1 · 4 procs"), text);
	assert.ok(text.includes("npm run dev"), "the current session expands");
	assert.ok(text.includes("bash -c make"), "its process forest is visible");
	assert.ok(text.includes("~/.wine · 3 procs"), "another directory is a collapsed row");
	assert.ok(!text.includes("wine app.exe"), "a collapsed directory hides its sessions");
	assert.ok(
		(lines.findIndex((line) => line.includes("~/p ·")) < lines.findIndex((line) => line.includes("~/.wine ·"))),
		"the current directory comes first",
	);
	assert.ok(
		(lines.find((line) => line.includes("s1 · 4 procs")) ?? "").includes("3000,4444"),
		"a session shows its subtree's ports",
	);
	assertWidth(lines, WIDTH);
});

test("expanding a directory and its session renders the process forest with tree prefixes", () => {
	const { panel } = setup({ rows: treeRows() });
	panel.handleInput("\t");
	panel.handleInput("\t");
	// From the selected managed row down to the wine directory.
	for (let index = 0; index < 5; index += 1) panel.handleInput("\x1b[B");
	assert.ok((selectedLine(panel.render(WIDTH)) ?? "").includes("~/.wine"), "the wine directory is selected");
	panel.handleInput("\x1b[C");

	const opened = panel.render(WIDTH);
	assert.ok(opened.some((line) => line.includes("wine-ses · 3 procs")), "its session node appears");
	assert.ok(!opened.some((line) => line.includes("wine app.exe")), "the session itself stays collapsed");

	panel.handleInput("\x1b[B");
	panel.handleInput("\x1b[C");
	const lines = panel.render(WIDTH);
	assert.ok(lines.some((line) => line.includes("   ├─ wine app.exe")), "first root of the session");
	assert.ok(lines.some((line) => line.includes("   │  └─ wine child")), "its nested child");
	assert.ok(lines.some((line) => line.includes("   └─ wine orphan")), "the reparented root is a sibling");
	assertWidth(lines, WIDTH);
});

test("a row whose session cannot be resolved hangs directly under its directory", () => {
	const loose = listenerRow({
		pid: 900,
		ports: [9_000],
		command: "node loose",
		label: "node loose",
		identity: "900:91",
		sessionId: undefined,
		cwd: "/home/u/p/loose",
	});
	const { panel } = setup({ rows: [loose] });
	panel.handleInput("\t");
	panel.handleInput("\t");

	const collapsed = panel.render(WIDTH);
	assert.ok(collapsed.some((line) => line.includes("~/p/loose · 1 procs")), "the process cwd names the directory");
	assert.ok(!collapsed.some((line) => line.includes("node loose")), "a non-current directory starts collapsed");
	assert.ok(!collapsed.some((line) => line.includes("session ")), "no session node is invented");

	panel.handleInput("\x1b[C");
	const lines = panel.render(WIDTH);
	assert.ok(lines.some((line) => line.includes("└─ node loose")), "the process hangs directly under the directory");
	assert.ok(!lines.some((line) => line.includes("session ")), "still no session node");
});

test("all groups by session even when no session metadata is loaded", () => {
	const alpha = "alpha1234";
	const beta = "beta5678";
	const rows = [
		listenerRow({ pid: 620, ports: [], command: "node shared", label: "node shared", identity: "620:91", sessionId: alpha, cwd: "/home/u/p" }),
		listenerRow({ pid: 621, ppid: 620, ports: [], command: "node shared", label: "node shared", identity: "621:91", sessionId: alpha, cwd: "/home/u/p" }),
		listenerRow({ pid: 630, ports: [], command: "node shared", label: "node shared", identity: "630:91", sessionId: beta, cwd: "/home/u/p" }),
		listenerRow({ pid: 640, ports: [], command: "node shared", label: "node shared", identity: "640:91", sessionId: undefined, cwd: "/home/u/p" }),
	];
	const { panel } = setup({ rows, sessions: {} });
	panel.handleInput("\t");
	panel.handleInput("\t");
	// Searching ignores collapse, so every process row is visible at once.
	panel.handleInput("/");
	for (const char of "node") panel.handleInput(char);
	const lines = panel.render(WIDTH);
	const text = lines.join("\n");

	assert.ok(text.includes("~/p · 4 procs"), text);
	assert.ok(text.includes("alpha123 · 2 procs"), "the session node comes from the id alone");
	assert.ok(text.includes("beta5678 · 1 procs"), "another session node comes from its id alone");
	const alphaRow = lines.find((line) => line.includes("pid 620")) ?? "";
	const betaRow = lines.find((line) => line.includes("pid 630")) ?? "";
	const looseRow = lines.find((line) => line.includes("pid 640")) ?? "";
	assert.ok(alphaRow.includes("s alpha123"), alphaRow);
	assert.ok(betaRow.includes("s beta5678"), betaRow);
	assert.ok(!looseRow.includes(" s "), "a row without a session id has no session metadata");
});

test("a session name is used in its session node and in process metadata", () => {
	const named = listenerRow({
		pid: 650,
		ports: [6_500],
		command: "node named",
		label: "node named",
		identity: "650:91",
		sessionId: "named-session",
		cwd: "/home/u/p/app",
	});
	const { panel } = setup({
		rows: [named],
		sessions: { "named-session": { name: "Pilot", cwd: "/home/u/p" } },
	});

	panel.handleInput("\t");
	const project = panel.render(WIDTH);
	assert.ok(project.some((line) => line.includes("Pilot · 1 procs")), "the session node uses the name");
	assert.ok(!project.some((line) => line.includes("named-se")), "the short id is not used when a name exists");

	panel.handleInput("\x1b[C");
	panel.handleInput("\x1b[B");
	assert.ok((selectedLine(panel.render(WIDTH)) ?? "").includes("s Pilot"), "a process row uses the session name");

	panel.handleInput("\t");
	const all = panel.render(WIDTH);
	assert.ok(all.some((line) => line.includes("Pilot · 1 procs")), "the session node uses the name");
	assert.ok(all.some((line) => line.includes("node named") && line.includes("s Pilot")), "the process keeps the name");
});

test("a session label prefers its name, then its sanitized first message, then the short id", () => {
	const longMessage = "  Fix   the\n\nsession   picker labels with a very long message  ";
	const expected = "Fix the session picker labels with a very long message";
	const truncated = `${expected.slice(0, 31)}…`;
	const rows = [
		listenerRow({ pid: 601, ports: [], command: "node named", label: "node named", identity: "601:91", sessionId: "named-one", cwd: "/home/u/p" }),
		listenerRow({ pid: 602, ports: [], command: "node messaged", label: "node messaged", identity: "602:91", sessionId: "message-one", cwd: "/home/u/p" }),
		listenerRow({ pid: 603, ports: [], command: "node empty", label: "node empty", identity: "603:91", sessionId: "empty-one", cwd: "/home/u/p" }),
	];
	const { panel } = setup({
		rows,
		sessions: {
			"named-one": { name: "Pilot", firstMessage: "ignored", cwd: "/home/u/p" },
			"message-one": { firstMessage: longMessage, cwd: "/home/u/p" },
			"empty-one": { firstMessage: " \n\t ", cwd: "/home/u/p" },
		},
	});
	panel.handleInput("\t");
	panel.handleInput("\t");
	panel.handleInput("/");
	for (const char of "node") panel.handleInput(char);
	const lines = panel.render(WIDTH);
	const text = lines.join("\n");

	assert.ok(text.includes("Pilot · 1 procs"), text);
	assert.ok(text.includes(`${truncated} · 1 procs`), text);
	assert.ok(text.includes("empty-on · 1 procs"), "an empty first message falls back to the short id");
	assert.ok(!text.includes("ignored"), "a name wins over the first message");
	assert.ok(lines.some((line) => line.includes("pid 602") && line.includes(`s ${truncated}`)), "row metadata uses the same label");
	assert.ok(lines.some((line) => line.includes("pid 603") && line.includes("s empty-on")));
	assert.ok(truncated.length <= 32, "the label is capped at 32 characters");
});

test("a collapsed process row shows ↳N and its subtree's ports, and expands again", () => {
	const { panel } = setup({ rows: treeRows() });
	panel.handleInput("\t");
	panel.handleInput("\t");
	panel.handleInput("\x1b[B");
	panel.handleInput("\x1b[B");
	panel.handleInput("\x1b[D");

	const collapsed = panel.render(WIDTH);
	const bash = collapsed.find((line) => line.includes("bash -c make")) ?? "";
	assert.ok(bash.includes("↳2"), bash);
	assert.ok(bash.includes("4444"), "a collapsed process aggregates its subtree's ports");
	assert.ok(!collapsed.some((line) => line.includes("node worker")), "its children are hidden");

	panel.handleInput("\x1b[C");
	assert.ok(panel.render(WIDTH).some((line) => line.includes("node worker")), "right expands it again");
});

test("h and left collapse an expanded row, then select its parent, and stop at the top", () => {
	const { panel } = setup({ rows: treeRows() });
	panel.handleInput("\t");
	panel.handleInput("\t");
	const picked = () => selectedLine(panel.render(WIDTH)) ?? "";

	assert.ok(picked().includes("s1 · 4 procs"), "the current session starts selected");
	panel.handleInput("j");
	panel.handleInput("j");
	assert.ok(picked().includes("bash -c make"), "a process with children is selected");

	panel.handleInput("\x1b[D");
	assert.ok(!panel.render(WIDTH).some((line) => line.includes("node worker")), "left collapses the process");
	assert.ok(picked().includes("bash -c make"), "the collapsed row stays selected");

	panel.handleInput("h");
	assert.ok(picked().includes("s1 · 4 procs"), "a second h selects the parent session");

	panel.handleInput("\x1b[D");
	assert.ok(!panel.render(WIDTH).some((line) => line.includes("npm run dev")), "left collapses the session");
	panel.handleInput("h");
	assert.ok(picked().includes("~/p · 4 procs"), "the parent directory is selected");

	panel.handleInput("h");
	assert.ok(!panel.render(WIDTH).some((line) => line.includes("s1 · 4 procs")), "h collapses the directory");
	const top = selectedLine(panel.render(WIDTH));
	panel.handleInput("h");
	assert.equal(selectedLine(panel.render(WIDTH)), top, "a top-level row has no parent to select");
});

test("l and right expand a collapsed row, then select its first visible child", () => {
	const { panel } = setup({ rows: treeRows() });
	panel.handleInput("\t");
	panel.handleInput("\t");
	for (let index = 0; index < 5; index += 1) panel.handleInput("j");
	const picked = () => selectedLine(panel.render(WIDTH)) ?? "";

	assert.ok(picked().includes("~/.wine"), "the collapsed wine directory is selected");
	panel.handleInput("\x1b[C");
	assert.ok(panel.render(WIDTH).some((line) => line.includes("wine-ses · 3 procs")), "right expands it");
	assert.ok(picked().includes("~/.wine"), "expanding keeps the row selected");

	panel.handleInput("l");
	assert.ok(picked().includes("wine-ses · 3 procs"), "the next l selects the first child");
	panel.handleInput("\x1b[C");
	assert.ok(picked().includes("wine-ses · 3 procs"), "right expands the collapsed session");
	panel.handleInput("l");
	assert.ok(picked().includes("wine app.exe"), "the next l selects its first process");

	panel.handleInput("l");
	assert.ok(picked().includes("wine child"), "an expanded process selects its child");
	panel.handleInput("l");
	assert.ok(picked().includes("wine child"), "a leaf has no child to select");

	panel.handleInput("\x1b[C");
	assert.ok(picked().includes("wine child"), "right behaves the same on a leaf");
});

test("a collapsed process stays collapsed when its ports change", () => {
	const { panel, setSnapshot } = setup({ rows: treeRows() });
	panel.handleInput("\t");
	panel.handleInput("\t");
	panel.handleInput("\x1b[B");
	panel.handleInput("\x1b[B");
	panel.handleInput("\x1b[D");

	const before = panel.render(WIDTH);
	assert.ok((before.find((line) => line.includes("bash -c make")) ?? "").includes("↳2"));
	assert.ok(!before.some((line) => line.includes("node worker")), "its children are hidden");

	// The same process now listens on a port: its pid is unchanged, so the
	// collapse state must survive the new row key.
	const changed = treeRows().map((row) => (row.pid === 610 ? { ...row, ports: [5_500] } : row));
	setSnapshot(snap(changed));

	const after = panel.render(WIDTH);
	const bash = after.find((line) => line.includes("bash -c make")) ?? "";
	assert.ok(bash.includes("↳2"), "still collapsed after the port change");
	assert.ok(bash.includes("5500"), "the collapsed row shows the new port of its subtree");
	assert.ok(!after.some((line) => line.includes("node worker")), "its children stay hidden");
	assert.ok((selectedLine(after) ?? "").includes("bash -c make"), "the selection follows the same pid");
});

test("a wine root that lost its parent stays a sibling under its session", () => {
	const { panel } = setup({ rows: treeRows() });
	panel.handleInput("\t");
	panel.handleInput("\t");
	for (let index = 0; index < 5; index += 1) panel.handleInput("\x1b[B");
	panel.handleInput("\x1b[C");
	panel.handleInput("\x1b[B");
	panel.handleInput("\x1b[C");

	const lines = panel.render(WIDTH);
	assert.ok(lines.some((line) => line.includes("   ├─ wine app.exe")), "first root");
	assert.ok(lines.some((line) => line.includes("   │  └─ wine child")), "its nested child");
	assert.ok(
		lines.some((line) => line.includes("   └─ wine orphan")),
		"the reparented root is a sibling, not a child of the first root",
	);
});

test("project keeps a session's whole process tree under its session row", () => {
	const root = listenerRow({ pid: 610, ports: [], command: "node root", label: "node root", identity: "610:91" });
	const child = listenerRow({ pid: 611, ppid: 610, ports: [], command: "node child", label: "node child", identity: "611:91", cwd: "/tmp/elsewhere" });
	const grandchild = listenerRow({ pid: 612, ppid: 611, ports: [], command: "node grandchild", label: "node grandchild", identity: "612:91", cwd: "/var/tmp" });
	const outside = listenerRow({ pid: 700, ppid: 1, ports: [], command: "node outside", label: "node outside", identity: "700:91", sessionId: "s2", cwd: "/home/u/other" });
	const { panel } = setup({ rows: [root, child, grandchild, outside] });
	panel.handleInput("\t");

	const lines = panel.render(WIDTH);
	assert.ok((lines[0] ?? "").includes("◉ Project"), lines[0]);
	assert.ok(lines.some((line) => line.includes("s1 · 3 procs")), "the session heading comes first");
	assert.ok(!lines.some((line) => line.includes("~/p ·")), "project has no directory row");
	assert.ok((lines[0] ?? "").includes("3/4"), lines[0]);
	assert.ok(lines.some((line) => line.includes("node root")), "the session's process is a root here");
	assert.ok(lines.some((line) => line.includes("└─ node child")), "a descendant with another cwd stays");
	assert.ok(lines.some((line) => line.includes("   └─ node grandchild")), "and its own descendant too");
	assert.ok(!lines.some((line) => line.includes("node outside")), "another session's root is absent");
	assertWidth(lines, WIDTH);
});

test("project groups the current directory's rows under session headings, current first", () => {
	const secondRoot = listenerRow({
		pid: 700,
		ports: [7_000],
		command: "node second",
		label: "node second",
		identity: "700:91",
		sessionId: "s2",
	});
	const secondChild = listenerRow({
		pid: 701,
		ppid: 700,
		ports: [7_001],
		command: "node second-child",
		label: "node second-child",
		identity: "701:91",
		sessionId: "s2",
	});
	const elsewhere = listenerRow({
		pid: 800,
		ports: [8_000],
		command: "node elsewhere",
		label: "node elsewhere",
		identity: "800:91",
		sessionId: "s3",
	});
	const { panel } = setup({
		rows: [managedRow({ pid: 500 }), listenerRow({ pid: 600 }), secondRoot, secondChild, elsewhere],
		sessions: { ...SESSIONS, s2: { cwd: "/home/u/p" }, s3: { cwd: "/home/u/p/app" } },
	});
	panel.handleInput("\t");
	const lines = panel.render(WIDTH);
	const text = lines.join("\n");

	assert.ok((lines[0] ?? "").includes("◉ Project"), lines[0]);
	assert.ok((lines[0] ?? "").includes("4/5"), lines[0]);
	const current = lines.findIndex((line) => line.includes("s1 · 2 procs"));
	const other = lines.findIndex((line) => line.includes("s2 · 2 procs"));
	assert.ok(current >= 0, "the current session has a heading");
	assert.ok(other > current, "the other session heading comes after the current one");
	assert.ok(!text.includes("~/p ·"), "project has no directory node");
	assert.ok(text.includes("npm run dev") && text.includes("node vite"), "the current session expands");
	assert.ok(!text.includes("node second"), "another session starts collapsed");
	assert.ok(!text.includes("node elsewhere"), "a session in another directory is absent");
	assert.ok((lines[current] ?? "").includes("3000,5173"), "the session aggregates its tree's ports");
	assert.ok((lines[other] ?? "").includes("7000,7001"), "the other session aggregates its ports too");
	assertWidth(lines, WIDTH);
});

test("expanding a non-current project session shows its processes and survives a port change", () => {
	const root = listenerRow({
		pid: 700,
		ports: [7_000],
		command: "node second",
		label: "node second",
		identity: "700:91",
		sessionId: "s2",
	});
	const child = listenerRow({
		pid: 701,
		ppid: 700,
		ports: [],
		command: "node second-child",
		label: "node second-child",
		identity: "701:91",
		sessionId: "s2",
	});
	const { panel, setSnapshot } = setup({
		rows: [managedRow({ pid: 500 }), root, child],
		sessions: { ...SESSIONS, s2: { cwd: "/home/u/p" } },
	});
	panel.handleInput("\t");
	assert.ok(!panel.render(WIDTH).some((line) => line.includes("node second")), "the other session starts collapsed");

	// The current session heading, its managed row, then the other heading.
	panel.handleInput("\x1b[B");
	panel.handleInput("\x1b[B");
	assert.ok((selectedLine(panel.render(WIDTH)) ?? "").includes("s2 · 2 procs"), "the other heading is selected");
	panel.handleInput("\x1b[C");

	const expanded = panel.render(WIDTH);
	assert.ok(expanded.some((line) => line.includes("node second")), "its root is visible");
	assert.ok(expanded.some((line) => line.includes("└─ node second-child")), "its child is visible");

	setSnapshot(snap([managedRow({ pid: 500 }), { ...root, ports: [7_500] }, { ...child, ports: [7_501] }]));
	const after = panel.render(WIDTH);
	assert.ok(after.some((line) => line.includes("node second-child")), "the session stays expanded after the port change");
	assert.ok(
		(after.find((line) => line.includes("s2 · 2 procs")) ?? "").includes("7500,7501"),
		"the heading shows the new ports",
	);
});

test("a row without a session id hangs at the top level of project", () => {
	const loose = listenerRow({
		pid: 900,
		ports: [9_000],
		command: "node loose",
		label: "node loose",
		identity: "900:91",
		sessionId: undefined,
		cwd: "/home/u/p",
	});
	const outside = listenerRow({
		pid: 910,
		ports: [9_100],
		command: "node outside",
		label: "node outside",
		identity: "910:91",
		sessionId: undefined,
		cwd: "/home/u/other",
	});
	const { panel } = setup({ rows: [managedRow({ pid: 500 }), loose, outside] });
	panel.handleInput("\t");
	const lines = panel.render(WIDTH);
	const looseLine = lines.find((line) => line.includes("node loose")) ?? "";

	assert.notEqual(looseLine, "", "the loose row is visible in the current directory");
	assert.ok(!looseLine.includes("─ node loose"), "it is not nested under a session");
	assert.ok(!lines.some((line) => line.includes("unknown ·")), "no session heading is invented");
	assert.ok(!lines.some((line) => line.includes("node outside")), "a loose row in another directory is absent");
	assert.ok(lines.some((line) => line.includes("s1 · 1 procs")), "the current session still has its heading");
});

test("enter on a directory or session row toggles it, and on a process row opens its detail", () => {
	const { panel } = setup({ rows: treeRows() });
	panel.handleInput("\t");
	panel.handleInput("\t");
	assert.ok((selectedLine(panel.render(WIDTH)) ?? "").includes("s1 · 4 procs"), "the current session row is selected");

	panel.handleInput("\r");
	assert.ok(!panel.render(WIDTH).some((line) => line.includes("npm run dev")), "enter collapsed the session");

	panel.handleInput("\r");
	assert.ok(panel.render(WIDTH).some((line) => line.includes("npm run dev")), "enter expanded it again");

	panel.handleInput("\x1b[B");
	panel.handleInput("\r");
	const detail = panel.render(WIDTH);
	assert.ok(detail.some((line) => line.includes("command")), "a process row opens the detail view");
	assert.ok(detail.some((line) => line.includes("npm run dev")));
});

test("ctrl+s on a directory or session row is read-only and never stops anything", () => {
	const { panel, calls } = setup({ rows: treeRows() });
	panel.handleInput("\t");
	panel.handleInput("\t");
	panel.handleInput("\x1b[A");
	panel.handleInput("\x13");

	const lines = panel.render(WIDTH);
	assert.equal(lines.findIndex((line) => line === "read-only"), 1, "message under the title");
	assert.ok(!lines.some((line) => line.includes("Stop ")), "no confirmation question");
	assert.equal(calls.stop.length, 0);
});

test("a search shows matches with their ancestors, ignoring collapse, until it is cleared", () => {
	const { panel } = setup({ rows: treeRows() });
	panel.handleInput("\t");
	panel.handleInput("\t");
	assert.ok(!panel.render(WIDTH).some((line) => line.includes("wine orphan")));

	panel.handleInput("/");
	for (const char of "orphan") panel.handleInput(char);
	const found = panel.render(WIDTH);
	assert.ok(found.some((line) => line.includes("wine orphan")), "a match inside a collapsed directory is shown");
	assert.ok(found.some((line) => line.includes("wine-ses · 1 procs")), "its session row comes along");
	assert.ok(found.some((line) => line.includes("~/.wine · 1 procs")), "and its directory row");
	assert.ok(!found.some((line) => line.includes("npm run dev")), "rows that do not match are hidden");

	for (let index = 0; index < "orphan".length; index += 1) panel.handleInput("\x7f");
	const cleared = panel.render(WIDTH);
	assert.ok(!cleared.some((line) => line.includes("wine orphan")), "clearing restores the collapse");
	assert.ok(cleared.some((line) => line.includes("~/.wine · 3 procs")));
});

test("ancestors of a match are shown even when they do not match, and cannot collapse", () => {
	const { panel } = setup({ rows: treeRows() });
	panel.handleInput("\t");
	panel.handleInput("\t");

	panel.handleInput("/");
	for (const char of "node server") panel.handleInput(char);
	const lines = panel.render(WIDTH);
	assert.ok(lines.some((line) => line.includes("node server")), "the match");
	assert.ok(lines.some((line) => line.includes("node worker")), "its non-matching parent");
	assert.ok(lines.some((line) => line.includes("bash -c make")), "and its non-matching grandparent");

	panel.handleInput("\x1b[D");
	assert.ok(panel.render(WIDTH).some((line) => line.includes("node server")), "collapse is off while searching");
});

// -------------------------------------------------------------------- stop

test("ctrl+s on a stoppable row asks for confirmation and enter stops it", async () => {
	const { panel, calls } = setup();
	panel.handleInput("\x1b[B");
	panel.handleInput("\x13");
	const confirm = panel.render(WIDTH);
	assert.ok(confirm.some((line) => line.includes("Stop node vite (pid 600)? enter confirm · esc/ctrl+c cancel")));
	assert.ok(confirm.some((line) => line.includes("node vite")), "the list stays visible");
	assert.equal(calls.stop.length, 0);

	panel.handleInput("\r");
	await settle();
	assert.equal(calls.stop.length, 1);
	assert.equal(calls.stop[0]?.pid, 600);
	assert.equal(calls.refresh, 1);

	const list = panel.render(WIDTH);
	assert.ok(list.some((line) => line.includes("stopped")));
	assert.ok(list.some((line) => line.includes("node vite")), "back in the list");
});

test("esc and ctrl+c cancel a confirmation without stopping", () => {
	for (const cancel of ["\x1b", "\x03"]) {
		const { panel, calls } = setup();
		panel.handleInput("\x13");
		assert.ok(panel.render(WIDTH).some((line) => line.includes("Stop npm run dev")));
		panel.handleInput(cancel);
		const lines = panel.render(WIDTH);
		assert.ok(!lines.some((line) => line.includes("Stop npm run dev")), JSON.stringify(cancel));
		assert.equal(calls.stop.length, 0);
		assert.equal(calls.done, 0);
		assert.ok(lines.some((line) => line.includes("enter details")));
	}
});

test("ctrl+s on a non-stoppable row sets read-only and never calls stop", () => {
	const { panel, calls } = setup({ rows: [managedRow(), foreignRow({ sessionId: "s1" })] });
	panel.handleInput("\x1b[B");
	panel.handleInput("\x13");

	const lines = panel.render(WIDTH);
	assert.equal(lines.findIndex((line) => line === "read-only"), 1, "message under the title");
	assert.ok(!lines.some((line) => line.includes("Stop ")), "no confirmation question");
	assert.equal(calls.stop.length, 0);
});

test("a failure to stop is reported in the hint line", async () => {
	const { panel } = setup({
		deps: {
			stop: async () => ({ ok: false, reason: "permission denied" }),
		},
	});
	panel.handleInput("\x13");
	panel.handleInput("\r");
	await settle();
	assert.ok(panel.render(WIDTH).some((line) => line.includes("not stopped: permission denied")));
});

// ----------------------------------------------------------------- viewport

test("the viewport shows ten rows, centers the selection and reports its position", () => {
	const rows = Array.from({ length: 12 }, (_, index) => listenerRow({
		pid: 600 + index,
		ports: [5_000 + index],
		command: `cmd ${index + 1}`,
		label: `cmd ${index + 1}`,
		identity: `${600 + index}:91`,
	}));
	const { panel } = setup({ rows });

	for (let index = 0; index < 5; index++) panel.handleInput("\x1b[B");
	const lines = panel.render(WIDTH);

	assert.equal(lines.filter((line) => /pid \d+/.test(line)).length, 10, "ten visible rows");
	assert.ok(lines.some((line) => line.includes("cmd 10")), "last visible row");
	assert.ok(!lines.some((line) => line.includes("cmd 11")), "viewport is clipped");
	assert.ok(lines.some((line) => line.includes("(6/12)")), "position line");
	assert.ok((selectedLine(lines) ?? "").includes("cmd 6"), "selection is centered");
	assertWidth(lines, WIDTH);
});

test("the mouse wheel moves the selection and a left click selects the clicked row", () => {
	const rows = Array.from({ length: 12 }, (_, index) => listenerRow({
		pid: 600 + index,
		ports: [5_000 + index],
		command: `cmd ${index + 1}`,
		label: `cmd ${index + 1}`,
		identity: `${600 + index}:91`,
	}));
	const picked = (panel: ProcessPicker) => selectedLine(panel.render(WIDTH)) ?? "";

	const wheel = setup({ rows }).panel;
	wheel.render(WIDTH);
	assert.equal(wheel.handleMouse(mouse({ type: "wheel", button: "none", wheelDelta: 3 }))?.handled, true);
	assert.ok(picked(wheel).includes("cmd 4"), picked(wheel));

	const click = setup({ rows }).panel;
	const lines = click.render(WIDTH);
	const rowsTop = lines.findIndex((line) => line.includes("cmd 1"));
	assert.equal(click.handleMouse(mouse({ type: "click", y: rowsTop + 4 }))?.handled, true);
	assert.ok(picked(click).includes("cmd 5"), picked(click));
});

// --------------------------------------------------------------- lifecycle

test("ctrl+r refreshes once and requests a render", async () => {
	const { panel, calls } = setup();
	panel.handleInput("\x12");
	await settle();
	assert.equal(calls.refresh, 1);
	assert.equal(calls.render, 1);
});

test("tick refreshes, requests a render and clears a transient message", async () => {
	const { panel, calls } = setup();
	panel.handleInput("\x13");
	panel.handleInput("\r");
	await settle();
	assert.ok(panel.render(WIDTH).some((line) => line.includes("stopped")));

	const rendersBefore = calls.render;
	await panel.tick();
	assert.equal(calls.refresh, 2);
	assert.equal(calls.render, rendersBefore + 1);
	assert.ok(panel.render(WIDTH).some((line) => line.includes("enter details")), "message lasts one tick");
});

test("a failing refresh is shown by tick and by ctrl+r without throwing", async () => {
	const { panel } = setup({
		deps: {
			refresh: async () => {
				throw new Error("offline");
			},
		},
	});
	await panel.tick();
	assert.ok(panel.render(WIDTH).some((line) => line.includes("error: offline")));

	panel.handleInput("\x12");
	await settle();
	assert.ok(panel.render(WIDTH).some((line) => line.includes("error: offline")));
});

test("invalidate clears visible-row caches and requests a render", () => {
	const { panel, calls } = setup();
	panel.render(WIDTH);
	const renders = calls.render;
	panel.invalidate();
	assert.equal(calls.render, renders + 1);
});

test("a positive interval ticks until dispose, and dispose is idempotent", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const { panel, calls } = setup({ intervalMs: 10 });

	t.mock.timers.tick(30);
	await settle();
	assert.equal(calls.refresh, 3);
	assert.equal(calls.render, 3);

	panel.dispose();
	panel.dispose();
	t.mock.timers.tick(30);
	await settle();
	assert.equal(calls.refresh, 3, "no ticks after dispose");
});
