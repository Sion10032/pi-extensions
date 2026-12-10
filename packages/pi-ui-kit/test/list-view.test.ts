import assert from "node:assert/strict";
import { test } from "node:test";

import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { visibleWidth } from "@earendil-works/pi-tui";

import { ListView, treePrefix, type ListHint, type ListRow } from "../src/index.ts";

/** fg/bold are identity; bg marks the selected row so the test can find it. */
const theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => `<bg>${text}</bg>`,
	bold: (text: string) => text,
	italic: (text: string) => text,
} as unknown as Theme;

const KEYS: Record<string, string> = {
	"tui.select.up": "\u001b[A",
	"tui.select.down": "\u001b[B",
	"tui.select.pageUp": "\u001b[5~",
	"tui.select.pageDown": "\u001b[6~",
	"tui.select.confirm": "\r",
	"tui.select.cancel": "\u001b",
};

const kb = {
	matches: (data: string, action: string) => KEYS[action] === data,
} as unknown as KeybindingsManager;

const defaultRows = (): ListRow[] => [
	{ key: "a", label: "row-a", right: ["1", "2d"] },
	{ key: "b", label: "row-b", right: ["2", "1h"] },
	{ key: "c", label: "row-c", right: ["3", "now"] },
];

type ViewOptions = {
	rows?: ListRow[];
	selected?: string;
	title?: string;
	right?: string;
	hints?: ListHint[][];
	prompt?: () => string[];
	afterSearch?: () => string[];
	emptyText?: () => string;
	search?: boolean;
	searchMode?: () => "normal" | "search";
	searchPrompt?: string;
	onSearchSubmit?: () => void;
	onSearchCancel?: () => void;
	maxVisible?: number;
};

function makeView(options: ViewOptions = {}) {
	const state = {
		rows: options.rows ?? defaultRows(),
		selected: options.selected ?? (options.rows ?? defaultRows())[0]?.key,
		query: "",
	};
	const calls = {
		moves: [] as number[],
		opened: [] as ListRow[],
		cancels: 0,
		changes: [] as string[],
		submits: 0,
		searchCancels: 0,
		renders: 0,
	};
	const tui = {
		requestRender() {
			calls.renders++;
		},
	} as unknown as TUI;
	const view = new ListView({
		theme,
		tui,
		keybindings: kb,
		title: () => options.title ?? "Sessions",
		right: () => options.right ?? "RIGHT",
		hints: () => options.hints ?? [[{ key: "tab", label: "scope" }]],
		prompt: () => options.prompt?.() ?? [],
		rows: () => state.rows,
		selectedKey: () => state.selected,
		onMove: (delta) => calls.moves.push(delta),
		onOpen: (row) => calls.opened.push(row),
		onCancel: () => {
			calls.cancels++;
		},
		search: options.search === true
			? {
				query: () => state.query,
				onChange: (query) => {
					state.query = query;
					calls.changes.push(query);
				},
			}
			: undefined,
		searchMode: options.searchMode,
		searchPrompt: options.searchPrompt,
		onSearchSubmit: options.search === true
			? () => {
				calls.submits++;
				options.onSearchSubmit?.();
			}
			: options.onSearchSubmit,
		onSearchCancel: options.search === true
			? () => {
				calls.searchCancels++;
				options.onSearchCancel?.();
			}
			: options.onSearchCancel,
		afterSearch: options.afterSearch,
		emptyText: () => options.emptyText?.() ?? "No rows found.",
		maxVisible: options.maxVisible,
	});
	return { view, state, calls };
}

function mouse(over: Partial<TuiMouseEvent>): TuiMouseEvent {
	return {
		type: "click",
		button: "left",
		x: 0,
		y: 0,
		screenX: 0,
		screenY: 0,
		width: 80,
		height: 24,
		shift: false,
		alt: false,
		ctrl: false,
		...over,
	};
}

test("header, hints, prompt and search come before the rows, with a trailing blank line", () => {
	const hints: ListHint[][] = [
		[{ key: "tab", label: "scope" }, { key: "ctrl+e", label: "mode" }],
		[{ key: "enter", label: "open" }],
	];
	const { view } = makeView({ hints, search: true });
	const lines = view.render(80);

	assert.equal(lines[0], "Sessions" + " ".repeat(80 - "Sessions".length - "RIGHT".length) + "RIGHT");
	const hint1 = lines.findIndex((line) => line.includes("tab scope"));
	const hint2 = lines.findIndex((line) => line.includes("enter open"));
	const search = lines.findIndex((line) => line.includes("> "));
	const firstRow = lines.findIndex((line) => line.includes("row-a"));
	assert.ok(hint1 > 0 && hint1 < hint2, "hint lines render in order");
	assert.ok(hint2 < search && search < firstRow, "search sits between hints and rows");

	const lastRow = lines.findLastIndex((line) => line.includes("row-"));
	assert.ok(lastRow > firstRow);
	assert.equal(lines.slice(lastRow + 1).some((line) => line.includes("scope")), false);
	assert.equal(lines.at(-1), "");
});

test("12 rows render a 10-row centered viewport with the position line", () => {
	const rows = Array.from({ length: 12 }, (_, index) => ({
		key: `r${index}`,
		label: `row-${String(index).padStart(2, "0")}`,
	}));
	const { view } = makeView({ rows, selected: "r5" });
	const lines = view.render(80);

	assert.match(lines.join("\n"), /\(6\/12\)/);
	assert.equal(lines.filter((line) => line.includes("row-")).length, 10);
	const firstData = lines.findIndex((line) => line.includes("row-"));
	const selected = lines.findIndex((line) => line.includes("row-05"));
	assert.equal(selected - firstData, 5, "selection stays in the middle of the viewport");
	assert.ok(lines[selected]!.startsWith("<bg>"), "selected row carries the background");
});

test("selected rows use the theme background and every line fits the width", () => {
	const rows: ListRow[] = [
		{ key: "a", label: "alpha", right: ["123", "2d"] },
		{ key: "b", label: "selected", color: "warning", badge: "↳4", right: ["456", "1h"] },
		{ key: "c", label: "gamma", right: ["789", "now"] },
	];
	const { view } = makeView({
		rows,
		selected: "b",
		title: "A very long title that has to be truncated before the metadata",
		right: "right-side metadata that also has to be truncated",
		hints: [[{ key: "tab", label: "scope" }, { key: "enter", label: "open" }]],
		search: true,
	});
	const lines = view.render(40);

	for (const line of lines) assert.ok(visibleWidth(line) <= 40, `line too wide: ${line}`);
	assert.ok(lines.some((line) => line.includes("<bg>") && line.includes("selected")));
});

test("arrows page and move, while j/k are typed into the search input", () => {
	const { view, state, calls } = makeView({ search: true });
	view.handleInput("\u001b[A");
	view.handleInput("\u001b[B");
	view.handleInput("\u001b[5~");
	view.handleInput("\u001b[6~");
	assert.deepEqual(calls.moves, [-1, 1, -10, 10]);

	view.handleInput("j");
	view.handleInput("k");
	assert.equal(state.query, "jk");
	assert.deepEqual(calls.changes, ["j", "jk"]);
	assert.deepEqual(calls.moves, [-1, 1, -10, 10], "printable keys never move the selection");
});

test("enter opens the selected row and esc cancels in normal mode", () => {
	const { view, calls } = makeView({ selected: "b", searchMode: () => "normal" });
	view.handleInput("\r");
	assert.equal(calls.opened.length, 1);
	assert.equal(calls.opened[0]!.key, "b");

	view.handleInput("\u001b");
	assert.equal(calls.cancels, 1);
});

test("normal mode hides the search row and afterSearch and ignores typed text", () => {
	const { view, state, calls } = makeView({
		search: true,
		searchMode: () => "normal",
		afterSearch: () => ["  Loading sessions…"],
	});
	const lines = view.render(80);
	assert.equal(lines.some((line) => line.includes("> ")), false, "no search row");
	assert.equal(lines.some((line) => line.includes("Loading sessions")), false, "no afterSearch lines");

	view.handleInput("j");
	view.handleInput("x");
	assert.equal(state.query, "", "normal mode types nothing");
	assert.deepEqual(calls.changes, []);

	view.handleInput("\r");
	assert.equal(calls.opened.length, 1, "enter still opens the selection");
	assert.equal(calls.submits, 0);
});

test("search mode uses its prompt, prefills the query and routes submit and cancel", () => {
	const { view, state, calls } = makeView({
		search: true,
		searchMode: () => "search",
		searchPrompt: "/ ",
	});
	state.query = "pre";
	const lines = view.render(80);
	assert.ok(lines.some((line) => line.trimStart().startsWith("/ pre")), "prompt and prefilled query");

	view.handleInput("x");
	assert.equal(state.query, "prex", "typing continues after the prefilled query");

	view.handleInput("\r");
	assert.equal(calls.submits, 1);
	assert.equal(calls.opened.length, 0, "submit replaces open while searching");

	view.handleInput("\u001b");
	assert.equal(calls.searchCancels, 1);
	assert.equal(calls.cancels, 0, "cancel replaces onCancel while searching");
});

test("tree prefixes cover roots, branches and continuations", () => {
	assert.equal(treePrefix({ key: "0", label: "", depth: 0 }), "");
	assert.equal(treePrefix({ key: "1", label: "", depth: 1, isLast: false }), "├─ ");
	assert.equal(treePrefix({ key: "2", label: "", depth: 1, isLast: true }), "└─ ");
	assert.equal(
		treePrefix({ key: "3", label: "", depth: 2, isLast: true, ancestorContinues: [true] }),
		"│  └─ ",
	);
	assert.equal(
		treePrefix({ key: "4", label: "", depth: 2, isLast: false, ancestorContinues: [false] }),
		"   ├─ ",
	);

	const rows: ListRow[] = [
		{ key: "root", label: "root", depth: 0 },
		{ key: "a", label: "child-a", depth: 1, isLast: false },
		{ key: "b", label: "child-b", depth: 1, isLast: true },
		{ key: "c", label: "grand-c", depth: 2, isLast: true, ancestorContinues: [true] },
	];
	const { view } = makeView({ rows, selected: "root" });
	const lines = view.render(80);
	assert.ok(lines.some((line) => line.includes("├─ child-a")));
	assert.ok(lines.some((line) => line.includes("└─ child-b")));
	assert.ok(lines.some((line) => line.includes("│  └─ grand-c")));
	assert.ok(lines.some((line) => line.startsWith("<bg>") && line.includes("root")));
});

test("prompt lines render in place between the hints and the search", () => {
	const { view } = makeView({
		hints: [[{ key: "tab", label: "scope" }]],
		prompt: () => ["Delete this session? enter confirm", "esc cancel"],
		search: true,
	});
	const lines = view.render(80);
	const hint = lines.findIndex((line) => line.includes("tab scope"));
	const prompt1 = lines.findIndex((line) => line.includes("Delete this session?"));
	const prompt2 = lines.findIndex((line) => line.includes("esc cancel"));
	const search = lines.findIndex((line) => line.includes("> "));
	const firstRow = lines.findIndex((line) => line.includes("row-a"));
	assert.equal(prompt1, hint + 1);
	assert.equal(prompt2, prompt1 + 1);
	assert.equal(search, prompt2 + 1);
	assert.equal(firstRow, search + 1);
});

test("afterSearch lines sit between the search and the rows", () => {
	const { view } = makeView({
		search: true,
		afterSearch: () => ["  Loading sessions…", ""],
	});
	const lines = view.render(80);
	const search = lines.findIndex((line) => line.includes("> "));
	const loading = lines.findIndex((line) => line.includes("Loading sessions"));
	const firstRow = lines.findIndex((line) => line.includes("row-a"));
	assert.equal(loading, search + 1);
	assert.equal(lines[loading + 1], "");
	assert.equal(firstRow, loading + 2);
});

test("empty rows show the empty text and no position line", () => {
	const { view } = makeView({ rows: [], selected: undefined, emptyText: () => "Nothing to list." });
	const lines = view.render(80);
	const text = lines.join("\n");
	assert.match(text, /Nothing to list\./);
	assert.doesNotMatch(text, /\(\d+\/\d+\)/);
});

test("a blank empty text adds no line", () => {
	const { view } = makeView({ rows: [], selected: undefined, emptyText: () => "" });
	const lines = view.render(80);
	assert.equal(lines.at(-1), "");
	assert.equal(lines.length, 3, "header, hint and trailing blank only");
});

test("wheel and click translate into selection moves", () => {
	const rows = Array.from({ length: 12 }, (_, index) => ({
		key: `r${index}`,
		label: `row-${String(index).padStart(2, "0")}`,
	}));
	const { view, calls } = makeView({ rows, selected: "r5" });
	const lines = view.render(80);

	const wheel = view.handleMouse(mouse({ type: "wheel", button: "none", wheelDelta: 3 }));
	assert.deepEqual(wheel, { handled: true, render: true });
	assert.deepEqual(calls.moves, [3]);

	const rowsTop = lines.findIndex((line) => line.includes("row-00"));
	const click = view.handleMouse(mouse({ type: "click", button: "left", y: rowsTop + 2 }));
	assert.deepEqual(click, { handled: true, render: true });
	assert.deepEqual(calls.moves, [3, -3], "clicking row 3 moves the selection from row 6");
});
