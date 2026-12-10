/**
 * The `/sessions` TUI picker component.
 *
 * A thin view over `PickerState`: this file decides how the state looks and
 * which keystroke does what, but it never reads the filesystem, archives or
 * restores anything itself. Every action goes through the callbacks in
 * `SessionPickerProps`, so the command layer owns loading, moving files and
 * switching sessions.
 *
 * Rows, header, hints, search and the viewport are rendered by `ListView` from
 * `@sion10032/pi-ui-kit`; this adapter only maps state to display rows and
 * claims the custom keys before the list sees them.
 */
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	Input,
	matchesKey,
	truncateToWidth,
	type Component,
	type KeyId,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { ListView, type ListHint, type ListRow } from "@sion10032/pi-ui-kit";

import { displayTitle, relativeTime } from "./paths.ts";
import { hasName } from "./search.ts";
import type { ArchiveAction, PickerState } from "./picker-state.ts";
import type { TreeRow } from "./sessions.ts";
import type { Scope, SessionRecord } from "./types.ts";

/** Rows rendered at once, matching the native session picker. */
const MAX_VISIBLE = 10;

/**
 * Per-row expand/collapse keys. Deliberately unset while no dedicated pair is
 * chosen; `setSelectedExpanded` and the handler stay so assigning a pair here
 * restores the feature. `whenSearchEmpty` keeps plain arrows from stealing
 * cursor movement if they are chosen later. Candidates:
 *   { collapse: "alt+-", expand: "alt+=" }
 *   { collapse: "left", expand: "right", whenSearchEmpty: true }
 */
const ROW_EXPAND_KEYS:
	| { collapse: KeyId; expand: KeyId; whenSearchEmpty?: boolean }
	| undefined = undefined;

/** A pending archive or delete action, waiting for Enter to confirm. */
type Confirmation =
	| {
		kind: "archive";
		record: SessionRecord;
		action: ArchiveAction;
		/** Descendant count captured when the prompt was opened. */
		children: number;
	  }
	| {
		kind: "delete";
		record: SessionRecord;
		children: number;
	  };

export interface SessionPickerProps {
	state: PickerState;
	theme: Theme;
	tui: TUI;
	keybindings: KeybindingsManager;
	/** Resume the selected session, restoring it first when needed. */
	onResume(record: SessionRecord): void;
	/**
	 * Rename the record; the owner writes the name and refreshes the rows.
	 * Optional so a caller that cannot rename simply gets no `ctrl+r`, the same
	 * way the native picker hides rename when it has no handler.
	 */
	onRename?(record: SessionRecord, name: string): void;
	/**
	 * Delete the record together with its subtree. Optional like `onRename`: no
	 * handler means the picker does not claim `ctrl+d`.
	 */
	onDelete?(record: SessionRecord): void;
	/** Explain why `ctrl+d` did nothing: the running session, or its subtree. */
	onDeleteRefused?(reason: "current" | "protected"): void;
	/** Archive or unarchive the record; the owner refreshes the rows. */
	onToggleArchive(record: SessionRecord): void;
	onCancel(): void;
	/** Called after a scope switch so the owner can reload that scope. */
	onReload?(scope: Scope): void;
}

function expansionLabel(state: PickerState): string {
	if (state.expansionMode === "collapsed") return "Collapsed";
	if (state.expansionMode === "children") return "Children";
	return "All";
}

function archiveFilterLabel(state: PickerState): string {
	if (state.archiveFilter === "active") return "Active";
	if (state.archiveFilter === "archived") return "Archived";
	return "All";
}

function scopeLabel(state: PickerState): string {
	return state.scope === "current" ? "Current Folder" : "All";
}

function sortLabel(state: PickerState): string {
	if (state.sort === "threaded") return "Threaded";
	if (state.sort === "recent") return "Recent";
	return "Relevance";
}

/** The stable row identity: the session file path never changes per record. */
function rowKey(row: TreeRow): string {
	return row.record.info.path;
}

export class SessionPicker implements Component {
	private readonly props: SessionPickerProps;
	private readonly list: ListView;
	/** Set while `ctrl+a` waits for Enter on a parent with children. */
	private confirming: Confirmation | undefined;
	/** Set while `ctrl+r` edits the selected session's name. */
	private rename: { record: SessionRecord; input: Input } | undefined;
	/** Last render width, so the loading and prompt lines truncate like before. */
	private renderWidth = 80;

	constructor(props: SessionPickerProps) {
		this.props = props;
		const { state } = props;
		this.list = new ListView({
			theme: props.theme,
			tui: props.tui,
			keybindings: props.keybindings,
			title: () => `Sessions (${scopeLabel(state)})`,
			right: () => {
				const scope = state.scope === "current"
					? `${props.theme.fg("accent", "◉ Current Folder")}${props.theme.fg("muted", " | ○ All")}`
					: `${props.theme.fg("muted", "○ Current Folder | ")}${props.theme.fg("accent", "◉ All")}`;
				const name = `${props.theme.fg("muted", "Name: ")}${props.theme.fg("accent", state.namedOnly ? "Named" : "All")}`;
				const sort = `${props.theme.fg("muted", "Sort: ")}${props.theme.fg("accent", sortLabel(state))}`;
				const expand = `${props.theme.fg("muted", "Expand: ")}${props.theme.fg("accent", expansionLabel(state))}`;
				const filter = `${props.theme.fg("muted", "Filter: ")}${props.theme.fg("accent", archiveFilterLabel(state))}`;
				return `${scope}  ${expand}  ${name}  ${sort}  ${filter}`;
			},
			hints: () => this.hints(),
			prompt: () => this.confirming === undefined
				? []
				: [
					props.theme.fg("error", truncateToWidth(this.confirmationPrompt(), this.renderWidth, "…")),
					// The old header kept a blank line between the prompt and the search.
					"",
				],
			rows: () => state.rows().map((row): ListRow => {
				const { info } = row.record;
				const rightParts: string[] = [];
				if (row.record.archived) rightParts.push("[archived]");
				if (state.showPath) rightParts.unshift(info.path);
				rightParts.push(String(info.messageCount));
				rightParts.push(relativeTime(row.record.archived ? row.record.archiveDate : info.modified));
				return {
					key: rowKey(row),
					label: displayTitle(info),
					color: state.isCurrent(row.record) ? "accent" : hasName(info) ? "warning" : undefined,
					badge: row.descendantCount > 0 ? `↳${row.descendantCount}` : undefined,
					right: rightParts,
					depth: row.depth,
					isLast: row.isLast,
					ancestorContinues: row.ancestorContinues,
				};
			}),
			selectedKey: () => {
				const row = state.selectedRow();
				return row === undefined ? undefined : rowKey(row);
			},
			onMove: (delta) => state.move(delta),
			onOpen: (row) => {
				const record = state.rows().find((candidate) => rowKey(candidate) === row.key)?.record;
				if (record !== undefined) props.onResume(record);
			},
			onCancel: () => props.onCancel(),
			search: {
				query: () => state.query,
				onChange: (query) => state.setQuery(query),
			},
			afterSearch: () => [
				state.loading
					? props.theme.fg("dim", truncateToWidth(`  ${this.loadingText()}`, this.renderWidth, "…"))
					: "",
			],
			emptyText: () => this.emptyText(),
			maxVisible: MAX_VISIBLE,
		});
	}

	handleInput(data: string): void {
		const { keybindings: kb, state, tui } = this.props;

		// The rename panel owns every key while it is open: Enter saves, Esc
		// cancels, the rest is text.
		if (this.rename !== undefined) {
			if (kb.matches(data, "tui.select.confirm")) {
				const { record, input } = this.rename;
				this.rename = undefined;
				this.props.onRename?.(record, input.getValue());
			} else if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) {
				this.rename = undefined;
			} else {
				this.rename.input.handleInput(data);
			}
			tui.requestRender();
			return;
		}

		// A pending archive owns every key: Enter confirms, Esc cancels, the
		// rest must not leak into the filter or the list.
		if (this.confirming !== undefined) {
			if (kb.matches(data, "tui.select.confirm")) {
				const pending = this.confirming;
				this.confirming = undefined;
				if (pending.kind === "archive") this.props.onToggleArchive(pending.record);
				else this.props.onDelete?.(pending.record);
			} else if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) {
				this.confirming = undefined;
			}
			tui.requestRender();
			return;
		}

		// Claim the custom control keys before the list sees them. `matchesKey`
		// covers both legacy control bytes and the Kitty keyboard protocol's
		// CSI-u sequences, so ctrl+e/ctrl+a work in terminals that negotiate it.
		if (matchesKey(data, "ctrl+t")) {
			state.cycleArchiveFilter();
			tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+e")) {
			state.cycleExpansion();
			tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+a")) {
			this.archiveSelected();
			tui.requestRender();
			return;
		}
		// Delete follows the native picker: `ctrl+d` always, and
		// `ctrl+backspace` only while the filter is empty, so the same key can
		// still delete a word inside the query.
		if (this.props.onDelete !== undefined && kb.matches(data, "app.session.delete")) {
			this.deleteSelected();
			tui.requestRender();
			return;
		}
		if (
			this.props.onDelete !== undefined
			&& kb.matches(data, "app.session.deleteNoninvasive")
			&& state.query.length === 0
		) {
			this.deleteSelected();
			tui.requestRender();
			return;
		}

		// `ctrl+r`: rename in place. The input starts from the session's own
		// name, as the native picker does, so an unnamed session starts empty.
		if (kb.matches(data, "app.session.rename") && this.props.onRename !== undefined) {
			const row = state.selectedRow();
			if (row !== undefined) {
				const input = new Input({ prompt: "> " });
				// Type the name in rather than `setValue`: `setValue` leaves the
				// cursor at 0, so the first typed character would land in front of
				// the existing name instead of after it.
				input.handleInput(row.record.info.name ?? "");
				this.rename = { record: row.record, input };
			}
			tui.requestRender();
			return;
		}

		if (kb.matches(data, "tui.input.tab")) {
			state.cycleScope();
			// The picker only holds the scope's records it was given; switching
			// to `all` has to be loaded by whoever opened the picker.
			this.props.onReload?.(state.scope);
			tui.requestRender();
			return;
		}
		if (kb.matches(data, "app.session.toggleSort")) {
			state.cycleSort();
			tui.requestRender();
			return;
		}
		if (kb.matches(data, "app.session.toggleNamedFilter")) {
			state.toggleNamed();
			tui.requestRender();
			return;
		}
		if (kb.matches(data, "app.session.togglePath")) {
			state.togglePath();
			tui.requestRender();
			return;
		}

		// Per-row expand/collapse is intentionally unbound until a dedicated key
		// pair is chosen; the handler and PickerState methods stay in place.
		if (ROW_EXPAND_KEYS !== undefined) {
			const searchEmpty = state.query.length === 0;
			if (!ROW_EXPAND_KEYS.whenSearchEmpty || searchEmpty) {
				if (matchesKey(data, ROW_EXPAND_KEYS.expand)) {
					state.setSelectedExpanded(true);
					tui.requestRender();
					return;
				}
				if (matchesKey(data, ROW_EXPAND_KEYS.collapse)) {
					state.setSelectedExpanded(false);
					tui.requestRender();
					return;
				}
			}
		}

		// Navigation, search, confirm and cancel belong to the kit.
		this.list.handleInput(data);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return this.list.handleMouse(event);
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, width);
		this.renderWidth = safeWidth;
		const { theme } = this.props;
		if (this.rename !== undefined) {
			return [
				theme.bold("Rename Session"),
				...this.rename.input.render(safeWidth),
				"",
				theme.fg("dim", truncateToWidth("enter to save · esc to cancel", safeWidth, "…")),
				"",
			];
		}
		return this.list.render(safeWidth);
	}

	private loadingText(): string {
		const { state } = this.props;
		if (state.loadingPhase === "archive" && state.loadingTotal > 0) {
			return `Loading archived folders… ${state.loadingLoaded}/${state.loadingTotal}`;
		}
		const label = state.scope === "all" ? "Loading all sessions" : "Loading sessions";
		const progress = state.loadingTotal > 0 ? ` ${state.loadingLoaded}/${state.loadingTotal}` : "";
		return `${label}…${progress}`;
	}

	private emptyText(): string {
		const { state } = this.props;
		if (state.loading) return "";
		return state.query.trim() !== ""
			|| state.archiveFilter !== "active"
			|| state.namedOnly
			? "No sessions match the current filter."
			: state.scope === "current"
				? "No sessions in current folder. Press Tab to view all."
				: "No sessions found.";
	}

	private hints(): ListHint[][] {
		const { state } = this.props;
		if (this.confirming !== undefined) return [];
		// `ListView` styles each key dim and each label muted.
		return [
			[
				{ key: "tab", label: "scope" },
				{ key: "re:<pattern>", label: 'regex · "phrase" exact' },
			],
			// Browsing keys and action keys each get a line: one combined line no
			// longer fits 80 columns once rename and delete are listed.
			[
				{ key: "ctrl+e", label: "mode" },
				{ key: "ctrl+t", label: "filter" },
				{ key: "ctrl+s", label: "sort" },
				{ key: "ctrl+n", label: "named" },
				{ key: "ctrl+p", label: `path (${state.showPath ? "on" : "off"})` },
			],
			[
				{ key: "ctrl+a", label: "archive" },
				{ key: "ctrl+r", label: "rename" },
				{ key: "ctrl+d", label: "delete" },
			],
		];
	}

	invalidate(): void {
		this.rename?.input.invalidate();
		this.list.invalidate();
	}

	/** `ctrl+a`: every archive/unarchive action asks for confirmation first. */
	private archiveSelected(): void {
		const { state } = this.props;
		const row = state.selectedRow();
		if (row === undefined) return;
		const action = state.archiveAction();
		if (action === "none") return;
		// Count every loaded descendant, not the visible rows: a query or the
		// recent sort flattens the list and would archive children silently.
		this.confirming = { kind: "archive", record: row.record, action, children: state.descendantCount(row.record) };
	}

	/** `ctrl+d`: ask first, and never for the session pi is still writing. */
	private deleteSelected(): void {
		const { state } = this.props;
		const row = state.selectedRow();
		if (row === undefined) return;
		const action = state.deleteAction();
		if (action === "none") {
			this.props.onDeleteRefused?.("current");
			return;
		}
		if (action === "protected") {
			this.props.onDeleteRefused?.("protected");
			return;
		}
		// Count every loaded descendant, as the archive prompt does: a query or a
		// hidden subagent subtree must not make the number lie.
		this.confirming = { kind: "delete", record: row.record, children: state.descendantCount(row.record) };
	}

	/** The title is deliberately omitted: a long title must not hide the action. */
	private confirmationPrompt(): string {
		const pending = this.confirming!;
		if (pending.kind === "delete") {
			const scope = pending.children > 0 ? ` this session and ${pending.children} child sessions?` : " this session?";
			return `Delete${scope} enter confirm · esc/ctrl+c cancel`;
		}
		const { action, children } = pending;
		if (action === "deferred-archive") {
			return "Archive the current session when it closes? enter confirm · esc/ctrl+c cancel";
		}
		const verb = action === "unarchive" ? "Unarchive" : "Archive";
		const scope = children > 0 ? ` this session and ${children} child sessions?` : " this session?";
		return `${verb}${scope} enter confirm · esc/ctrl+c cancel`;
	}
}
