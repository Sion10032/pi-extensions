/**
 * The `/procs` picker: a thin adapter over the shared `ListView`.
 *
 * The component owns only process-specific state: the scope, the query, the
 * selected row key, the collapsed set, the list/detail/confirm mode, a
 * transient message and the refresh timer. Every row comes from
 * `deps.snapshot()` and every action goes through an injected callback, so the
 * picker is testable without a terminal or a live manager.
 *
 * The rows are a tree. `All` adds two grouping layers: directories keyed by
 * the session's cwd, then one synthetic session row per session id under its
 * directory. `Project` keeps its directory implicit and adds only the session
 * layer. `Session` renders the process forest directly. Parents come from
 * `ppid`, so a process whose parent the filter dropped (another folder,
 * another session) stays a root instead of being re-parented to something it
 * never ran under.
 *
 * Header, hints, search, viewport, row rendering, mouse hit-testing and
 * navigation live in `ListView` from `@sion10032/pi-ui-kit`. This file maps
 * tree nodes to display rows and claims the custom control keys before the list
 * sees them.
 */
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { ListView, type ListHint, type ListRow } from "@sion10032/pi-ui-kit";

import type { Snapshot, SnapshotRow } from "../types.ts";
import { formatAge, tildePath } from "./format.ts";

/** Rows rendered at once, matching the `/sessions` picker. */
const MAX_VISIBLE = 10;

/** How many log lines the detail view keeps. */
const MAX_LOG_LINES = 40;

/** Labels in the detail view share this column. */
const DETAIL_LABEL_WIDTH = 9;

/** Session metadata the picker may show: a name, a first message and a working directory. */
export type PickerSessionInfo = { name?: string; cwd?: string; firstMessage?: string };

/** Everything the picker needs from the outside world. */
export type PickerDeps = {
	snapshot: () => Snapshot;
	stop: (row: SnapshotRow) => Promise<{ ok: boolean; reason?: string }>;
	refresh: () => Promise<void>;
	output: (row: SnapshotRow) => string | undefined;
	done: (result?: unknown) => void;
	theme: Theme;
	keybindings: KeybindingsManager;
	tui: TUI;
	/** The session's working directory, the anchor for the Project scope. */
	cwd: string;
	/** The current pi session: the Session scope and the first directory node. */
	sessionId: string;
	/** Metadata for another session, keyed by its id; the current session wins. */
	sessionInfo: (id: string) => PickerSessionInfo | undefined;
	/** Bumped when session metadata changes, so a render can notice the refresh. */
	sessionInfoVersion?: () => number;
	home: string;
	intervalMs?: number;
	now?: () => number;
};

/** Which surface the picker currently shows. */
type Mode = "list" | "detail" | "confirm";

/** The three scopes, in the order `tab` cycles them. */
type Scope = "session" | "project" | "all";

const SCOPES: Scope[] = ["session", "project", "all"];

/** One node of the rendered tree: a directory, a session or a process. */
type TreeNode = {
	/** Stable identity across refreshes: `dir:<path>`, `session:<id>` or `proc:<pid>`. */
	key: string;
	kind: "directory" | "session" | "process";
	/** The snapshot row of a process node; grouping nodes have none. */
	row?: SnapshotRow;
	/** The pi session a node belongs to, `""` for a directory. */
	sessionId: string;
	/** The directory a directory node stands for; other nodes have none. */
	dir?: string;
	children: TreeNode[];
	/** The node's own ports; grouping nodes own none. */
	ports: number[];
};

/** A node placed in the tree, ready for the kit's `treePrefix`. */
type VisibleRow = {
	node: TreeNode;
	depth: number;
	isLast: boolean;
	ancestorContinues: boolean[];
};

/** The key of the synthetic directory row of `dir`. */
function dirKey(dir: string): string {
	return `dir:${dir}`;
}

/** The key of the synthetic session row of `sessionId`. */
function sessionKey(sessionId: string): string {
	return `session:${sessionId}`;
}

/**
 * The key of the row a process node renders.
 *
 * Identity is the pid alone: a process keeps its collapse state and its
 * selection when it opens or closes a port, while ports are still merged per
 * pid by the scan, so a live pid names exactly one row.
 */
function processKey(row: SnapshotRow): string {
	return `proc:${row.pid}`;
}

/** Turn an unknown throwable into text a hint line can show. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Control characters would break a row, so a first message turns them into spaces. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/** Longest first-message label the picker shows. */
const MAX_MESSAGE_LABEL = 32;

/** Collapse a first message to one trimmed line, shortened with an ellipsis. */
function messageLabel(message: string | undefined): string | undefined {
	if (message === undefined) return undefined;
	const single = message.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
	if (single === "") return undefined;
	if (single.length <= MAX_MESSAGE_LABEL) return single;
	return `${single.slice(0, MAX_MESSAGE_LABEL - 1)}…`;
}

/** A short session label, enough to tell sessions apart in one row. */
function shortSession(id: string | undefined): string | undefined {
	if (id === undefined || id === "") return undefined;
	return id.length <= 8 ? id : id.slice(0, 8);
}

/** The command shown in a row, falling back to the scan's label. */
function rowCommand(row: SnapshotRow): string {
	return row.command === "" ? row.label : row.command;
}

/** Rows compare by pid; the scan's own order is not part of the contract. */
function byPidOrder(a: SnapshotRow, b: SnapshotRow): number {
	return a.pid - b.pid;
}

/** Process nodes compare by pid inside a directory's loose list. */
function byProcessPid(a: TreeNode, b: TreeNode): number {
	return (a.row?.pid ?? 0) - (b.row?.pid ?? 0);
}

/** Distinct ports of a node and its whole subtree, sorted. */
function aggregatedPorts(node: TreeNode): number[] {
	const ports = new Set<number>(node.ports);
	for (const child of node.children) {
		for (const port of aggregatedPorts(child)) ports.add(port);
	}
	return [...ports].sort((a, b) => a - b);
}

/** How many process rows a node and its subtree hold; grouping rows hold none. */
function processCount(node: TreeNode): number {
	const own = node.kind === "process" ? 1 : 0;
	return node.children.reduce((sum, child) => sum + processCount(child), own);
}

/** Group process roots by session id; a row without one stays loose. */
function groupBySession(nodes: TreeNode[]): { sessions: Map<string, TreeNode[]>; loose: TreeNode[] } {
	const sessions = new Map<string, TreeNode[]>();
	const loose: TreeNode[] = [];
	for (const node of nodes) {
		if (node.sessionId === "") {
			loose.push(node);
			continue;
		}
		const roots = sessions.get(node.sessionId);
		if (roots === undefined) {
			sessions.set(node.sessionId, [node]);
		} else {
			roots.push(node);
		}
	}
	return { sessions, loose };
}

/** A dim key name followed by a muted description, joined by a muted dot. */
function hintLine(theme: Theme, parts: ListHint[], width: number): string {
	const separator = theme.fg("muted", " · ");
	const text = parts
		.map(({ key, label }) => `${theme.fg("dim", key)} ${theme.fg("muted", label)}`)
		.join(separator);
	return truncateToWidth(text, width, "…");
}

export class ProcessPicker implements Component {
	private readonly deps: PickerDeps;
	private readonly list: ListView;
	private mode: Mode = "list";
	/** The active scope; Session is the default. */
	private scope: Scope = "session";
	/** The current search text; the kit's input mirrors this through `search`. */
	private query = "";
	/** True while `/` owns the keyboard through the kit's search input. */
	private searching = false;
	/** The key of the selected row, so a refresh cannot move the marker. */
	private selectedKey: string | undefined;
	/** The last selected index, used to clamp when the key disappears. */
	private selectedIndex = 0;
	/** Collapsed directory, session and process keys; everything else is expanded. */
	private readonly collapsed = new Set<string>();
	/** Directory keys already seen, so a new directory starts collapsed. */
	private readonly knownDirs = new Set<string>();
	/** Session keys already seen, so a new session starts collapsed. */
	private readonly knownSessions = new Set<string>();
	/** The last session-info version seen, so a metadata refresh is observed on render. */
	private sessionInfoVersion = -1;
	/** The row captured when the stop confirmation was opened. */
	private confirmRow: SnapshotRow | undefined;
	/** A one-shot line shown in place of the list hints. */
	private message: string | undefined;
	/** Last render width, so detail hints and messages truncate like the list. */
	private renderWidth = 80;
	private timer: ReturnType<typeof setInterval> | undefined;

	constructor(deps: PickerDeps) {
		this.deps = deps;
		this.list = new ListView({
			theme: deps.theme,
			tui: deps.tui,
			keybindings: deps.keybindings,
			title: () => "Processes",
			right: () => {
				const snapshot = this.deps.snapshot();
				return this.scopeRight(this.filteredRows(snapshot).length, snapshot.rows.length);
			},
			hints: () => this.hints(),
			prompt: () => this.prompt(),
			rows: () => this.visibleRows(this.deps.snapshot()).map((visible) => this.toListRow(visible)),
			selectedKey: () => this.currentKey(),
			onMove: (delta) => this.move(delta),
			onOpen: (row) => {
				if (this.mode !== "list") return;
				this.open(row.key);
			},
			onCancel: () => this.escape(),
			searchMode: () => this.searching ? "search" : "normal",
			searchPrompt: "/",
			onSearchSubmit: () => this.commitSearch(),
			onSearchCancel: () => this.cancelSearch(),
			search: {
				query: () => this.query,
				onChange: (query) => {
					this.query = query;
					this.resolveSelection(this.visibleRows(this.deps.snapshot()));
				},
			},
			emptyText: () => {
				if (this.scope === "session") return "No pi processes in this session.";
				if (this.scope === "project") return "No pi processes in this project.";
				return "No pi processes.";
			},
			maxVisible: MAX_VISIBLE,
		});

		if (typeof deps.intervalMs === "number" && deps.intervalMs > 0) {
			this.timer = setInterval(() => {
				void this.tick();
			}, deps.intervalMs);
		}
	}

	// --------------------------------------------------------------- rendering

	render(width: number): string[] {
		const safeWidth = Math.max(1, width);
		this.renderWidth = safeWidth;
		this.sessionInfoVersion = this.deps.sessionInfoVersion?.() ?? this.sessionInfoVersion;

		if (this.mode === "detail") {
			const snapshot = this.deps.snapshot();
			const rows = this.visibleRows(snapshot);
			const selectedIndex = this.resolveSelection(rows);
			const selected = selectedIndex >= 0 ? rows[selectedIndex]?.node.row : undefined;

			// A detail view for a row that vanished falls back to the list.
			if (selected !== undefined) {
				return [
					this.detailTitle(safeWidth, this.filteredRows(snapshot).length, snapshot.rows.length),
					...this.detailHints(safeWidth),
					"",
					...this.detailLines(selected, safeWidth),
					"",
				].map((line) => truncateToWidth(line, safeWidth));
			}
			this.mode = "list";
		}

		return this.list.render(safeWidth);
	}

	/** The active scope in accent, the others muted, the filter, then the count. */
	private scopeRight(shown: number, total: number): string {
		const { theme } = this.deps;
		const scopes = SCOPES.map((scope) => {
			const active = this.scope === scope;
			const label = `${active ? "◉" : "○"} ${scope.charAt(0).toUpperCase()}${scope.slice(1)}`;
			return theme.fg(active ? "accent" : "muted", label);
		});
		const filter = this.query !== "" && !this.searching
			? `   ${theme.fg("muted", `filter: ${this.query}`)}`
			: "";
		return `${scopes.join(" | ")}${filter}   ${theme.fg("muted", `${shown}/${total}`)}`;
	}

	/**
	 * The mode's hints, directly under the title and before the search row.
	 *
	 * A transient message and the confirmation prompt take their place.
	 */
	private hints(): ListHint[][] {
		if (this.mode === "confirm" || this.message !== undefined) return [];
		if (this.searching) {
			return [
				[
					{ key: "j/k/↑/↓", label: "move" },
					{ key: "type", label: "to filter" },
				],
				[
					{ key: "enter", label: "apply" },
					{ key: "esc", label: "clear" },
					{ key: "ctrl+u", label: "clear line" },
				],
			];
		}
		return [
			[
				{ key: "j/k/↑/↓", label: "move" },
				{ key: "h/l", label: "collapse/expand" },
				{ key: "enter", label: "details" },
				{ key: "q", label: "close" },
			],
			[
				{ key: "/", label: "search" },
				{ key: "tab", label: "session/project/all" },
				{ key: "ctrl+s", label: "stop" },
				{ key: "ctrl+r", label: "refresh" },
			],
		];
	}

	/**
	 * The confirmation question or transient message. The kit draws these
	 * between the hints and the search row, so confirm mode keeps the list
	 * visible while the prompt owns the keys.
	 */
	private prompt(): string[] {
		const { theme } = this.deps;
		if (this.mode === "confirm" && this.confirmRow !== undefined) {
			const pending = this.confirmRow;
			return [theme.fg("error", truncateToWidth(
				`Stop ${rowCommand(pending)} (pid ${pending.pid})? enter confirm · esc/ctrl+c cancel`,
				this.renderWidth,
				"…",
			))];
		}
		if (this.message !== undefined) return [this.styledMessage(this.renderWidth)];
		return [];
	}

	/** The metadata for a session, when it has an id and the map knows it. */
	private sessionInfoFor(id: string | undefined): PickerSessionInfo | undefined {
		if (id === undefined || id === "") return undefined;
		return this.deps.sessionInfo(id);
	}

	/** A session's display label: its user name, else its first message, else its short id. */
	private sessionLabel(id: string | undefined): string | undefined {
		const info = this.sessionInfoFor(id);
		const name = info?.name;
		if (name !== undefined && name !== "") return name;
		const message = messageLabel(info?.firstMessage);
		if (message !== undefined) return message;
		return shortSession(id);
	}

	/**
	 * The directory a row is grouped under in the All scope: the session's cwd,
	 * then the process's own cwd, then a literal `unknown`.
	 */
	private rowDirectory(row: SnapshotRow): string {
		const sessionCwd = this.sessionInfoFor(row.sessionId)?.cwd;
		if (sessionCwd !== undefined && sessionCwd !== "") return sessionCwd;
		return row.cwd !== undefined && row.cwd !== "" ? row.cwd : "unknown";
	}

	/** Map one tree node to the kit's display row, with its tree coordinates. */
	private toListRow(visible: VisibleRow): ListRow {
		const { node } = visible;
		const coordinates = {
			key: node.key,
			depth: visible.depth,
			isLast: visible.isLast,
			ancestorContinues: visible.ancestorContinues,
		};

		if (node.kind === "directory") {
			const ports = aggregatedPorts(node);
			return {
				...coordinates,
				label: `${tildePath(node.dir ?? "unknown", this.deps.home)} · ${processCount(node)} procs`,
				right: ports.length === 0 ? [] : [ports.join(",")],
				badge: undefined,
				color: undefined,
			};
		}

		if (node.kind === "session") {
			const ports = aggregatedPorts(node);
			return {
				...coordinates,
				label: `${this.sessionLabel(node.sessionId) ?? "unknown"} · ${processCount(node)} procs`,
				right: ports.length === 0 ? [] : [ports.join(",")],
				badge: undefined,
				color: node.sessionId === this.deps.sessionId ? "accent" : undefined,
			};
		}

		// Collapse is ignored while searching, so a matching row never hides.
		const isCollapsed = this.query.trim() === ""
			&& node.children.length > 0
			&& this.collapsed.has(node.key);
		const row = node.row!;
		const ports = isCollapsed ? aggregatedPorts(node) : [...row.ports];
		const rightParts: string[] = [];
		if (ports.length > 0) rightParts.push(ports.join(","));
		if (row.startedAt !== undefined) {
			rightParts.push(formatAge((this.deps.now?.() ?? Date.now()) - row.startedAt));
		}
		rightParts.push(`pid ${row.pid}`);
		const session = this.sessionLabel(row.sessionId);
		if (session !== undefined) rightParts.push(`s ${session}`);

		return {
			...coordinates,
			label: rowCommand(row) || "—",
			color: row.kind === "managed" || row.sessionId === this.deps.sessionId
				? "accent"
				: undefined,
			badge: isCollapsed ? `↳${processCount(node) - 1}` : undefined,
			right: rightParts,
		};
	}

	/** The detail title, sharing the list's scope indicator and count. */
	private detailTitle(width: number, shown: number, total: number): string {
		const { theme } = this.deps;
		const title = theme.bold("Processes");
		const right = truncateToWidth(this.scopeRight(shown, total), Math.max(0, width - 12), "");
		const availableLeft = Math.max(0, width - visibleWidth(right) - 1);
		const left = truncateToWidth(title, availableLeft, "");
		const spacing = Math.max(0, width - visibleWidth(left) - visibleWidth(right));
		return `${left}${" ".repeat(spacing)}${right}`;
	}

	/** The detail hint line, or a transient message in its place. */
	private detailHints(width: number): string[] {
		if (this.message !== undefined) return [this.styledMessage(width)];
		const parts: ListHint[] = [
			{ key: "esc", label: "back" },
			{ key: "ctrl+s", label: "stop" },
			{ key: "q", label: "close" },
		];
		return [hintLine(this.deps.theme, parts, width)];
	}

	/** The detail body: labelled fields and, for managed rows, the log tail. */
	private detailLines(row: SnapshotRow, width: number): string[] {
		const { theme } = this.deps;
		const field = (label: string, value: string): string =>
			truncateToWidth(` ${theme.fg("muted", label.padEnd(DETAIL_LABEL_WIDTH))}${value}`, width, "…");

		const age = row.startedAt === undefined
			? "—"
			: formatAge((this.deps.now?.() ?? Date.now()) - row.startedAt);
		const state = row.kind === "managed"
			? [row.status, row.readiness, row.recovered === true ? "recovered" : undefined].filter(Boolean).join(" ") || "—"
			: row.tier;

		const lines: string[] = [
			field("command", rowCommand(row) || "—"),
			field("cwd", row.cwd === undefined || row.cwd === "" ? "—" : tildePath(row.cwd, this.deps.home)),
			field("ports", row.ports.length === 0 ? "—" : row.ports.map((port) => `:${port}`).join(",")),
			field("pid", String(row.pid)),
			field("pgid", row.pgid === undefined ? "—" : String(row.pgid)),
			field("session", row.sessionId === undefined || row.sessionId === "" ? "—" : row.sessionId),
			field("age", age),
			field("state", state),
		];

		if (row.kind === "managed") {
			lines.push(truncateToWidth(` ${theme.fg("muted", "log")}`, width, "…"));
			const tail = this.logTail(this.deps.output(row));
			if (tail.length === 0) {
				lines.push(theme.fg("dim", truncateToWidth("  (no output)", width, "…")));
			} else {
				for (const entry of tail) lines.push(truncateToWidth(` ${entry}`, width, "…"));
			}
		}

		return lines;
	}

	/** Style a transient hint-line message by its kind. */
	private styledMessage(width: number): string {
		const { theme } = this.deps;
		const message = this.message ?? "";
		const text = truncateToWidth(message, width, "…");
		if (message.startsWith("error:")) return theme.fg("error", text);
		if (message === "stopped") return theme.fg("success", text);
		return theme.fg("warning", text);
	}

	/** The last `MAX_LOG_LINES` lines of output, without trailing blanks. */
	private logTail(output: string | undefined): string[] {
		if (output === undefined || output === "") return [];
		const lines = output.split("\n");
		while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
		return lines.slice(-MAX_LOG_LINES);
	}

	// --------------------------------------------------------------- filtering

	/**
	 * The rows a scope keeps, by pid.
	 *
	 * Session is the current session's own rows. Project compares the session's
	 * working directory to the current one exactly; a row with no resolvable
	 * session falls back to its own process cwd. All keeps every row.
	 */
	private scopeRows(snapshot: Snapshot): SnapshotRow[] {
		const rows = [...snapshot.rows].sort(byPidOrder);
		if (this.scope === "all") return rows;
		if (this.scope === "session") return rows.filter((row) => row.sessionId === this.deps.sessionId);

		return rows.filter((row) => {
			const info = this.sessionInfoFor(row.sessionId);
			const directory = info === undefined ? row.cwd : info.cwd;
			return directory === this.deps.cwd;
		});
	}

	/** The text a query is matched against, including the session's visible label. */
	private searchText(row: SnapshotRow): string {
		return [
			row.command,
			row.cwd ?? "",
			row.ports.join(","),
			row.sessionId ?? "",
			this.sessionLabel(row.sessionId) ?? "",
		].join("\n").toLowerCase();
	}

	/** The scope rows a non-empty query keeps: its matches plus their ancestors. */
	private filteredRows(snapshot: Snapshot): SnapshotRow[] {
		const rows = this.scopeRows(snapshot);
		const query = this.query.trim().toLowerCase();
		if (query === "") return rows;

		const byPid = new Map(rows.map((row) => [row.pid, row]));
		const keep = new Set<number>();
		for (const row of rows) {
			if (!this.searchText(row).includes(query)) continue;
			keep.add(row.pid);
			// An ancestor is shown so the match keeps its place in the tree,
			// even when it does not match the query itself.
			let parent = row.ppid === undefined ? undefined : byPid.get(row.ppid);
			while (parent !== undefined && !keep.has(parent.pid)) {
				keep.add(parent.pid);
				parent = parent.ppid === undefined ? undefined : byPid.get(parent.ppid);
			}
		}
		return rows.filter((row) => keep.has(row.pid));
	}

	/**
	 * Build the node forest for the current filter.
	 *
	 * A row whose `ppid` is not in the filtered set is a root: the filter is
	 * allowed to hide a parent (another folder, another query), and inventing a
	 * parent link would show a process under one it never ran under. All then
	 * adds a directory layer and a session layer; Project adds only the session
	 * layer, since its directory is the current one. Session renders the process
	 * forest directly.
	 */
	private forest(snapshot: Snapshot): TreeNode[] {
		const rows = this.filteredRows(snapshot);
		const byPid = new Map(rows.map((row) => [row.pid, row]));
		const childrenOf = new Map<number, SnapshotRow[]>();
		const roots: SnapshotRow[] = [];

		for (const row of rows) {
			const parent = row.ppid === undefined ? undefined : byPid.get(row.ppid);
			if (parent === undefined || parent.pid === row.pid) {
				roots.push(row);
				continue;
			}
			const children = childrenOf.get(parent.pid);
			if (children === undefined) {
				childrenOf.set(parent.pid, [row]);
			} else {
				children.push(row);
			}
		}

		const visited = new Set<number>();
		const path = new Set<number>();
		const nodeOf = (row: SnapshotRow): TreeNode => {
			visited.add(row.pid);
			path.add(row.pid);
			const children = (childrenOf.get(row.pid) ?? [])
				.sort(byPidOrder)
				.filter((child) => !path.has(child.pid))
				.map((child) => nodeOf(child));
			path.delete(row.pid);
			return {
				key: processKey(row),
				kind: "process",
				row,
				sessionId: row.sessionId ?? "",
				children,
				ports: [...row.ports].sort((a, b) => a - b),
			};
		};

		const processNodes = [...roots].sort(byPidOrder).map((row) => nodeOf(row));
		// A malformed parent cycle would leave rows unreachable; show them as
		// roots instead of dropping them.
		for (const row of rows) {
			if (!visited.has(row.pid)) processNodes.push(nodeOf(row));
		}
		processNodes.sort((a, b) => (a.row?.pid ?? 0) - (b.row?.pid ?? 0));

		if (this.scope === "project") return this.projectForest(processNodes);
		if (this.scope !== "all") return processNodes;

		type Bucket = {
			dir: string;
			children: TreeNode[];
		};
		const buckets = new Map<string, Bucket>();
		const bucketOf = (dir: string): Bucket => {
			const known = buckets.get(dir);
			if (known !== undefined) return known;
			const created: Bucket = { dir, children: [] };
			buckets.set(dir, created);
			return created;
		};

		for (const node of processNodes) {
			// Only a row without a session id belongs to the directory itself.
			bucketOf(this.rowDirectory(node.row!)).children.push(node);
		}

		const directories: TreeNode[] = [];
		for (const bucket of buckets.values()) {
			const { sessions: sessionRoots, loose } = groupBySession(bucket.children);
			const sessions = [...sessionRoots]
				.map(([sessionId, children]) => this.sessionNode(sessionId, children))
				.sort((a, b) => {
					const byCount = processCount(b) - processCount(a);
					if (byCount !== 0) return byCount;
					return a.sessionId.localeCompare(b.sessionId);
				});

			const node: TreeNode = {
				key: dirKey(bucket.dir),
				kind: "directory",
				sessionId: "",
				dir: bucket.dir,
				children: [...sessions, ...loose.sort(byProcessPid)],
				ports: [],
			};
			// Directories start collapsed except the current working directory.
			if (!this.knownDirs.has(node.key)) {
				this.knownDirs.add(node.key);
				if (bucket.dir !== this.deps.cwd) this.collapsed.add(node.key);
			}
			directories.push(node);
		}

		const current = this.deps.cwd;
		return directories.sort((a, b) => {
			if (a.dir === current && b.dir !== current) return -1;
			if (b.dir === current && a.dir !== current) return 1;
			const byCount = processCount(b) - processCount(a);
			if (byCount !== 0) return byCount;
			return (a.dir ?? "").localeCompare(b.dir ?? "");
		});
	}

	/**
	 * A synthetic session row. A session the user has never seen starts
	 * collapsed, except the current one: a wine prefix can be hundreds of rows.
	 */
	private sessionNode(sessionId: string, children: TreeNode[]): TreeNode {
		const node: TreeNode = { key: sessionKey(sessionId), kind: "session", sessionId, children, ports: [] };
		if (!this.knownSessions.has(node.key)) {
			this.knownSessions.add(node.key);
			if (sessionId !== this.deps.sessionId) this.collapsed.add(node.key);
		}
		return node;
	}

	/**
	 * The Project forest: session rows only, with the current directory implicit.
	 *
	 * The current session comes first so its rows stay under the selection on a
	 * scope switch, then larger sessions, then session id. Rows without a session
	 * id hang at the top level, as they do directly under a directory in All.
	 */
	private projectForest(processNodes: TreeNode[]): TreeNode[] {
		const { sessions, loose } = groupBySession(processNodes);
		const sessionNodes = [...sessions]
			.map(([sessionId, children]) => this.sessionNode(sessionId, children))
			.sort((a, b) => {
				if (a.sessionId === this.deps.sessionId && b.sessionId !== this.deps.sessionId) return -1;
				if (b.sessionId === this.deps.sessionId && a.sessionId !== this.deps.sessionId) return 1;
				const byCount = processCount(b) - processCount(a);
				if (byCount !== 0) return byCount;
				return a.sessionId.localeCompare(b.sessionId);
			});

		return [...sessionNodes, ...loose.sort(byProcessPid)];
	}

	/** Flatten the forest for the kit: DFS, skipping collapsed subtrees. */
	private visibleRows(snapshot: Snapshot): VisibleRow[] {
		const rows: VisibleRow[] = [];
		// A search shows every match with its ancestors, so collapse is off.
		const searching = this.query.trim() !== "";

		const walk = (nodes: TreeNode[], depth: number, ancestorContinues: boolean[]): void => {
			nodes.forEach((node, index) => {
				const isLast = index === nodes.length - 1;
				rows.push({ node, depth, isLast, ancestorContinues });
				if (node.children.length === 0) return;
				if (!searching && this.collapsed.has(node.key)) return;
				// The root level starts a fresh gutter for its children.
				const continues = depth === 0 ? [] : [...ancestorContinues, !isLast];
				walk(node.children, depth + 1, continues);
			});
		};

		walk(this.forest(snapshot), 0, []);
		return rows;
	}

	/** The node for an opened row, looked up by its stable key. */
	private nodeByKey(key: string): TreeNode | undefined {
		const find = (nodes: TreeNode[]): TreeNode | undefined => {
			for (const node of nodes) {
				if (node.key === key) return node;
				const found = find(node.children);
				if (found !== undefined) return found;
			}
			return undefined;
		};
		return find(this.forest(this.deps.snapshot()));
	}

	/** Resolve the selected row to the key the list should mark. */
	private currentKey(): string | undefined {
		const rows = this.visibleRows(this.deps.snapshot());
		return this.resolveSelection(rows) >= 0 ? this.selectedKey : undefined;
	}

	/**
	 * Resolve the selected row to an index for this filtered snapshot.
	 *
	 * The key wins as long as the row exists; otherwise the previous index is
	 * clamped into range. With no rows there is nothing selected.
	 */
	private resolveSelection(rows: VisibleRow[]): number {
		if (rows.length === 0) {
			this.selectedKey = undefined;
			this.selectedIndex = 0;
			return -1;
		}

		if (this.selectedKey !== undefined) {
			const found = rows.findIndex((visible) => visible.node.key === this.selectedKey);
			if (found >= 0) {
				this.selectedIndex = found;
				return found;
			}
		}

		const index = Math.min(Math.max(this.selectedIndex, 0), rows.length - 1);
		this.selectedIndex = index;
		this.selectedKey = rows[index].node.key;
		return index;
	}

	/** The node the user is acting on right now. */
	private selectedNode(): TreeNode | undefined {
		const rows = this.visibleRows(this.deps.snapshot());
		const index = this.resolveSelection(rows);
		return index >= 0 ? rows[index].node : undefined;
	}

	/**
	 * The nearest previous visible row one level up. Works across the directory,
	 * session and process layers because it only compares depths.
	 */
	private parentVisibleIndex(index: number, rows: VisibleRow[]): number {
		if (index < 0 || index >= rows.length) return -1;
		const depth = rows[index].depth;
		for (let candidate = index - 1; candidate >= 0; candidate -= 1) {
			if (rows[candidate].depth === depth - 1) return candidate;
			if (rows[candidate].depth < depth - 1) break;
		}
		return -1;
	}

	/** The first visible child of an expanded row, or -1. */
	private firstChildVisibleIndex(index: number, rows: VisibleRow[]): number {
		if (index < 0 || index >= rows.length) return -1;
		const current = rows[index];
		if (current.node.children.length === 0) return -1;
		const next = rows[index + 1];
		return next !== undefined && next.depth === current.depth + 1 ? index + 1 : -1;
	}

	/** Move the marker to a visible-row index and ask for a repaint. */
	private selectVisibleIndex(rows: VisibleRow[], index: number): void {
		const row = rows[index];
		if (row === undefined) return;
		this.selectedIndex = index;
		this.selectedKey = row.node.key;
		this.message = undefined;
		this.safeRequestRender();
	}

	/** `h`/`←`: collapse an expanded container, else select its parent. */
	private collapseOrParent(): void {
		if (this.mode !== "list") return;
		const rows = this.visibleRows(this.deps.snapshot());
		const index = this.resolveSelection(rows);
		if (index < 0) return;
		const current = rows[index];

		if (this.firstChildVisibleIndex(index, rows) >= 0) {
			this.setCollapsed(current.node.key, true);
			return;
		}

		this.selectVisibleIndex(rows, this.parentVisibleIndex(index, rows));
	}

	/** `l`/`→`: expand a collapsed container, else select its first child. */
	private expandOrChild(): void {
		if (this.mode !== "list") return;
		const rows = this.visibleRows(this.deps.snapshot());
		const index = this.resolveSelection(rows);
		if (index < 0) return;
		const current = rows[index];
		if (current.node.children.length === 0) return;

		const child = this.firstChildVisibleIndex(index, rows);
		if (child >= 0) {
			this.selectVisibleIndex(rows, child);
			return;
		}
		this.setCollapsed(current.node.key, false);
	}

	// ------------------------------------------------------------------ input

	handleInput(data: string): void {
		const { keybindings: kb } = this.deps;

		// A pending stop owns every key: Enter confirms, Esc/Ctrl+C cancels,
		// and nothing leaks into the search input or the list.
		if (this.mode === "confirm") {
			if (kb.matches(data, "tui.select.confirm")) {
				void this.confirmStop();
			} else if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) {
				this.cancelConfirm();
			}
			return;
		}

		// Claim custom control keys before the list sees them. `matchesKey`
		// covers legacy control bytes and the Kitty protocol's CSI-u sequences.
		if (matchesKey(data, "ctrl+s")) {
			this.askStop();
			return;
		}
		if (matchesKey(data, "ctrl+r")) {
			this.message = undefined;
			void this.refreshNow();
			return;
		}
		if (matchesKey(data, "tab")) {
			if (this.mode === "list") this.cycleScope();
			return;
		}

		// While searching every letter is text, except the vi movement keys.
		if (this.searching) {
			// Backspace on an empty query leaves search mode; it is the same
			// convenience as typing `/` to enter it.
			if (this.query === "" && (matchesKey(data, "backspace") || matchesKey(data, "delete"))) {
				this.searching = false;
				this.message = undefined;
				this.safeRequestRender();
				return;
			}
			if (matchesKey(data, "pageUp")) {
				this.move(-MAX_VISIBLE);
				return;
			}
			if (matchesKey(data, "pageDown")) {
				this.move(MAX_VISIBLE);
				return;
			}
			if (matchesKey(data, "j")) {
				this.move(1);
				return;
			}
			if (matchesKey(data, "k")) {
				this.move(-1);
				return;
			}
			this.list.handleInput(data);
			return;
		}

		if (this.mode === "list") {
			if (matchesKey(data, "q")) {
				this.deps.done();
				return;
			}
			if (matchesKey(data, "/")) {
				this.enterSearch();
				return;
			}
			if (matchesKey(data, "h") || matchesKey(data, "left")) {
				this.collapseOrParent();
				return;
			}
			if (matchesKey(data, "l") || matchesKey(data, "right")) {
				this.expandOrChild();
				return;
			}
			if (matchesKey(data, "pageUp")) {
				this.move(-MAX_VISIBLE);
				return;
			}
			if (matchesKey(data, "pageDown")) {
				this.move(MAX_VISIBLE);
				return;
			}
			if (matchesKey(data, "j")) {
				this.move(1);
				return;
			}
			if (matchesKey(data, "k")) {
				this.move(-1);
				return;
			}
		} else if (this.mode === "detail" && matchesKey(data, "q")) {
			this.deps.done();
			return;
		}

		// Navigation, enter, escape and search editing all belong to the kit.
		this.list.handleInput(data);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return this.list.handleMouse(event);
	}

	/** Move the marker by `delta`, clamped to the ends of the visible rows. */
	private move(delta: number): void {
		if (this.mode !== "list") return;
		const rows = this.visibleRows(this.deps.snapshot());
		if (rows.length === 0) {
			this.message = undefined;
			this.safeRequestRender();
			return;
		}
		const current = this.resolveSelection(rows);
		const next = Math.min(Math.max(current + delta, 0), rows.length - 1);
		this.selectedIndex = next;
		this.selectedKey = rows[next].node.key;
		this.message = undefined;
		this.safeRequestRender();
	}

	/** Advance to the next scope: Session, Project, All, then Session again. */
	private cycleScope(): void {
		const index = SCOPES.indexOf(this.scope);
		this.scope = SCOPES[(index + 1) % SCOPES.length];
		this.message = undefined;
		// New directories and sessions collapse on sight; the ones already
		// toggled keep the state they had, so tabbing back is not surprising.
		this.resolveSelection(this.visibleRows(this.deps.snapshot()));
		this.safeRequestRender();
	}

	/** `/`: focus the search input, prefilled from the current query. */
	private enterSearch(): void {
		if (this.mode !== "list" || this.searching) return;
		this.searching = true;
		this.message = undefined;
		this.safeRequestRender();
	}

	/** Enter while searching: keep the query and filter, leave search mode. */
	private commitSearch(): void {
		if (this.mode !== "list" || !this.searching) return;
		this.searching = false;
		this.resolveSelection(this.visibleRows(this.deps.snapshot()));
		this.message = undefined;
		this.safeRequestRender();
	}

	/** Esc while searching: clear the query and leave search mode. */
	private cancelSearch(): void {
		if (this.mode !== "list" || !this.searching) return;
		this.query = "";
		this.searching = false;
		this.resolveSelection(this.visibleRows(this.deps.snapshot()));
		this.message = undefined;
		this.safeRequestRender();
	}

	/** Collapse or expand the row named by `key`, when it has children. */
	private setCollapsed(key: string | undefined, collapsed: boolean): void {
		if (this.mode !== "list" || key === undefined) return;
		// A search shows matches with their ancestors: nothing is collapsible.
		if (this.query.trim() !== "") return;

		const node = this.nodeByKey(key);
		if (node === undefined || node.children.length === 0) return;
		if (collapsed) {
			this.collapsed.add(key);
		} else {
			this.collapsed.delete(key);
		}
		this.resolveSelection(this.visibleRows(this.deps.snapshot()));
		this.message = undefined;
		this.safeRequestRender();
	}

	/** Toggle the node named by `key`. */
	private toggleCollapsed(key: string): void {
		this.setCollapsed(key, !this.collapsed.has(key));
	}

	/** Enter on a grouping row toggles it; a process row opens its detail. */
	private open(key: string): void {
		const node = this.nodeByKey(key);
		if (node === undefined) return;
		if (node.kind !== "process") {
			this.toggleCollapsed(node.key);
			return;
		}
		if (node.row !== undefined) this.openDetail(node.row);
	}

	/** Open the detail view for a process row. */
	private openDetail(row?: SnapshotRow): void {
		if (this.mode !== "list") return;
		const target = row ?? this.selectedNode()?.row;
		if (target === undefined) return;
		this.selectedKey = processKey(target);
		this.resolveSelection(this.visibleRows(this.deps.snapshot()));
		this.mode = "detail";
		this.message = undefined;
		this.safeRequestRender();
	}

	/** Ask before stopping, or explain why the row is read-only. */
	private askStop(): void {
		const node = this.selectedNode();
		if (node === undefined) return;
		// A grouping row is a heading, not a process: there is nothing to signal.
		const row = node.kind === "process" ? node.row : undefined;
		if (row === undefined || !row.stoppable) {
			this.message = "read-only";
			this.safeRequestRender();
			return;
		}
		this.confirmRow = row;
		this.mode = "confirm";
		this.message = undefined;
		this.safeRequestRender();
	}

	/** Leave the confirmation without touching the process. */
	private cancelConfirm(): void {
		this.confirmRow = undefined;
		this.mode = "list";
		this.message = undefined;
		this.safeRequestRender();
	}

	/** Stop the captured row, then refresh and report the outcome. */
	private async confirmStop(): Promise<void> {
		const row = this.confirmRow;
		this.confirmRow = undefined;
		this.mode = "list";
		if (row === undefined || !row.stoppable) {
			this.safeRequestRender();
			return;
		}

		try {
			const result = await this.deps.stop(row);
			if (result.ok) {
				this.message = "stopped";
				await this.deps.refresh();
			} else {
				this.message = `not stopped: ${result.reason ?? "unknown"}`;
			}
		} catch (error) {
			this.message = `error: ${messageOf(error)}`;
		}
		this.safeRequestRender();
	}

	/** Esc: leave detail, clear a filter, or close the picker from the list. */
	private escape(): void {
		this.message = undefined;
		if (this.mode === "detail") {
			this.mode = "list";
			this.safeRequestRender();
			return;
		}
		if (this.query !== "") {
			this.query = "";
			this.searching = false;
			this.resolveSelection(this.visibleRows(this.deps.snapshot()));
			this.safeRequestRender();
			return;
		}
		this.deps.done();
	}

	/** Refresh on demand (`ctrl+r`); errors land in the hint line. */
	private async refreshNow(): Promise<void> {
		try {
			await this.deps.refresh();
		} catch (error) {
			this.message = `error: ${messageOf(error)}`;
		}
		this.safeRequestRender();
	}

	// --------------------------------------------------------------- lifecycle

	invalidate(): void {
		this.list.invalidate();
	}

	/** Refresh, then ask for a repaint; a transient message lasts one tick. */
	async tick(): Promise<void> {
		this.message = undefined;
		await this.refreshNow();
	}

	/** Stop the interval; safe to call more than once. */
	dispose(): void {
		if (this.timer !== undefined) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}

	/** Ask the TUI for a repaint without letting a render error escape. */
	private safeRequestRender(): void {
		try {
			this.deps.tui.requestRender();
		} catch {
			// A repaint request must never take the picker (or the session) down.
		}
	}
}
