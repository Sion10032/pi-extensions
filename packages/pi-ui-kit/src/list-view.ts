/**
 * Shared list machinery for pi TUI pickers.
 *
 * `ListView` owns layout, selection movement, input routing and mouse
 * hit-testing, but it never owns the data: callers pass display-ready rows and
 * handle every action through the callbacks. A caller can switch between an
 * always-visible search input and a normal mode that only routes navigation,
 * open and cancel keys. Custom keys must be claimed by the caller before
 * `handleInput`, so the component only sees selection keys and text destined
 * for the search input.
 */
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
	Input,
	truncateToWidth,
	visibleWidth,
	type Component,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

/** Rows rendered at once, matching the native session picker. */
const MAX_VISIBLE = 10;

export type ListRow = {
	key: string;
	label: string;
	color?: "accent" | "warning" | "success" | "error";
	badge?: string;
	right?: string[];
	depth?: number;
	isLast?: boolean;
	ancestorContinues?: boolean[];
};

/** A dim key name followed by a muted description. */
export type ListHint = { key: string; label: string };

export type ListViewProps = {
	theme: Theme;
	tui: TUI;
	keybindings: KeybindingsManager;
	/** Plain text; the kit bolds it. */
	title: () => string;
	/** Already styled; right-aligned and truncated by the kit. */
	right: () => string;
	/** One rendered line per array. */
	hints: () => ListHint[][];
	/** Extra already-styled lines between the hints and the search input. */
	prompt: () => string[];
	/** Display order, already filtered and flattened. */
	rows: () => ListRow[];
	selectedKey: () => string | undefined;
	onMove: (delta: number) => void;
	onOpen: (row: ListRow) => void;
	onCancel: () => void;
	/**
	 * Which input mode the view is in. Search is the default so views like
	 * `/sessions` keep their always-visible filter; normal hides the input and
	 * only routes navigation, open and cancel keys.
	 */
	searchMode?: () => "normal" | "search";
	/** Prompt shown by the search input; defaults to `> `. */
	searchPrompt?: string;
	/** Enter while searching, instead of `onOpen`. */
	onSearchSubmit?: () => void;
	/** Esc while searching, instead of `onCancel`. */
	onSearchCancel?: () => void;
	search?: { query: () => string; onChange: (query: string) => void };
	/** Extra already-styled lines after the search row, before the rows or empty text. */
	afterSearch?: () => string[];
	emptyText: () => string;
	maxVisible?: number;
};

/** The tree prefix a row describes, copied from the native session list. */
export function treePrefix(row: ListRow): string {
	if ((row.depth ?? 0) === 0) return "";
	const parts = (row.ancestorContinues ?? []).map((continues) => (continues ? "│  " : "   "));
	const branch = row.isLast ? "└─ " : "├─ ";
	return parts.join("") + branch;
}

/**
 * Truncate plain text without emitting ANSI resets. `truncateToWidth` closes
 * its output with a full reset, which would clear the selected row's
 * background before the right-side metadata; labels are plain text anyway.
 */
function truncatePlain(text: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (visibleWidth(text) <= maxWidth) return text;
	let result = "";
	for (const char of text) {
		if (visibleWidth(result + char) > maxWidth - 1) break;
		result += char;
	}
	return `${result}…`;
}

export class ListView implements Component {
	private readonly props: ListViewProps;
	private input: Input | undefined;
	/** The prompt the current input was created with. */
	private inputPrompt: string | undefined;
	/** Rows rendered last, for mapping a click's row back to the selection. */
	private visibleRows: ListRow[] = [];
	/** First rendered line of the data rows; header, hints and prompt precede it. */
	private rowsTop = 0;
	/** Index of the selection inside `visibleRows`, or -1 when off-screen. */
	private selectedVisibleIndex = -1;

	constructor(props: ListViewProps) {
		this.props = props;
	}

	handleInput(data: string): void {
		const { keybindings: kb } = this.props;
		const page = this.maxVisible();
		const searching = this.isSearchMode();

		if (kb.matches(data, "tui.select.up")) {
			this.props.onMove(-1);
		} else if (kb.matches(data, "tui.select.down")) {
			this.props.onMove(1);
		} else if (kb.matches(data, "tui.select.pageUp")) {
			this.props.onMove(-page);
		} else if (kb.matches(data, "tui.select.pageDown")) {
			this.props.onMove(page);
		} else if (kb.matches(data, "tui.select.confirm")) {
			if (searching) {
				// Falling back keeps views that predate the callbacks unchanged.
				if (this.props.onSearchSubmit !== undefined) {
					this.props.onSearchSubmit();
				} else {
					const row = this.selectedRow();
					if (row !== undefined) this.props.onOpen(row);
				}
			} else {
				const row = this.selectedRow();
				if (row !== undefined) this.props.onOpen(row);
			}
			return;
		} else if (kb.matches(data, "tui.select.cancel")) {
			if (searching && this.props.onSearchCancel !== undefined) this.props.onSearchCancel();
			else this.props.onCancel();
			return;
		} else if (searching) {
			// `j`/`k` and every other printable key belong to the search input.
			const input = this.searchInput();
			if (input === undefined) return;
			input.handleInput(data);
			this.props.search!.onChange(input.getValue());
		} else {
			// Normal mode ignores text: only the navigation, open and cancel
			// keys above have any meaning.
			return;
		}
		this.props.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (delta === 0) return undefined;
			this.props.onMove(delta);
			return { handled: true, render: true };
		}
		if ((event.type === "press" || event.type === "click") && event.button === "left") {
			const offset = event.y - this.rowsTop;
			if (offset < 0 || offset >= this.visibleRows.length) return undefined;
			if (this.selectedVisibleIndex < 0) return undefined;
			this.props.onMove(offset - this.selectedVisibleIndex);
			return { handled: true, render: true };
		}
		return undefined;
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, width);
		const { theme } = this.props;
		const lines = [this.renderHeader(safeWidth), ...this.renderHints(safeWidth)];
		lines.push(...this.props.prompt());

		const searching = this.isSearchMode();
		if (searching) {
			const input = this.searchInput();
			if (input !== undefined) lines.push(...input.render(safeWidth));
			if (this.props.afterSearch !== undefined) lines.push(...this.props.afterSearch());
		}

		const rows = this.props.rows();
		const selectedIndex = rows.findIndex((row) => row.key === this.props.selectedKey());
		const visible = this.maxVisible();
		const start = Math.max(0, Math.min(
			selectedIndex - Math.floor(visible / 2),
			rows.length - visible,
		));
		const end = Math.min(start + visible, rows.length);
		this.rowsTop = lines.length;
		this.visibleRows = rows.slice(start, end);
		this.selectedVisibleIndex = selectedIndex >= start && selectedIndex < end
			? selectedIndex - start
			: -1;

		if (rows.length > 0) {
			for (const [offset, row] of this.visibleRows.entries()) {
				lines.push(this.renderRow(row, selectedIndex === start + offset, safeWidth));
			}
			if (start > 0 || end < rows.length) {
				const position = selectedIndex >= 0
					? `${selectedIndex + 1}/${rows.length}`
					: `${rows.length} rows`;
				lines.push(theme.fg("dim", truncateToWidth(`  (${position})`, safeWidth, "")));
			}
		} else {
			const empty = this.props.emptyText();
			if (empty !== "") {
				lines.push(theme.fg("dim", truncateToWidth(`  ${empty}`, safeWidth, "…")));
			}
		}

		lines.push("");
		return lines;
	}

	invalidate(): void {
		this.input?.invalidate();
		this.visibleRows = [];
		this.selectedVisibleIndex = -1;
		this.rowsTop = 0;
		this.props.tui.requestRender();
	}

	dispose(): void {
		// The view owns no timers, files or terminal resources.
	}

	private maxVisible(): number {
		return Math.max(1, this.props.maxVisible ?? MAX_VISIBLE);
	}

	private selectedRow(): ListRow | undefined {
		const key = this.props.selectedKey();
		return this.props.rows().find((row) => row.key === key);
	}

	private isSearchMode(): boolean {
		return (this.props.searchMode?.() ?? "search") === "search";
	}

	/**
	 * The search input is only needed in search mode by views that expose a
	 * query. Its value follows the caller's query so entering search can
	 * prefill it and cancelling can clear it.
	 */
	private searchInput(): Input | undefined {
		if (this.props.search === undefined || !this.isSearchMode()) return undefined;
		const prompt = this.props.searchPrompt ?? "> ";
		if (this.input === undefined || this.inputPrompt !== prompt) {
			this.input = new Input({ prompt });
			this.inputPrompt = prompt;
		}
		const query = this.props.search.query();
		if (query !== this.input.getValue()) {
			// Feeding the value through `handleInput` leaves the cursor at the
			// end, so typing continues after a prefilled query.
			this.input.setValue("");
			if (query !== "") this.input.handleInput(query);
		}
		return this.input;
	}

	/** Bold title on the left, caller-styled metadata on the right. */
	private renderHeader(width: number): string {
		const { theme } = this.props;
		const title = theme.bold(this.props.title());
		const right = truncateToWidth(this.props.right(), Math.max(0, width - 22), "");
		const availableLeft = Math.max(0, width - visibleWidth(right) - 1);
		const left = truncateToWidth(title, availableLeft, "");
		const spacing = Math.max(0, width - visibleWidth(left) - visibleWidth(right));
		return `${left}${" ".repeat(spacing)}${right}`;
	}

	private renderHints(width: number): string[] {
		const { theme } = this.props;
		const sep = theme.fg("muted", " · ");
		// Match the native picker: dim key names, muted descriptions.
		const keyHint = (key: string, label: string): string =>
			`${theme.fg("dim", key)} ${theme.fg("muted", label)}`;
		return this.props.hints().map((line) =>
			truncateToWidth(line.map((hint) => keyHint(hint.key, hint.label)).join(sep), width, "…")
		);
	}

	private renderRow(row: ListRow, selected: boolean, width: number): string {
		const { theme } = this.props;
		const cursor = selected ? theme.fg("accent", "› ") : "  ";
		const prefix = theme.fg("dim", treePrefix(row));
		const badge = row.badge !== undefined ? ` ${row.badge}` : "";
		const rightParts = row.right ?? [];
		const right = rightParts.length > 0 ? theme.fg("dim", rightParts.join("  ")) : "";

		const leftWidth = visibleWidth(cursor) + visibleWidth(prefix);
		const available = Math.max(10, width - leftWidth - visibleWidth(right) - 2 - visibleWidth(badge));
		let message = truncatePlain(row.label, available);
		if (row.color !== undefined) message = theme.fg(row.color, message);
		if (selected) message = theme.bold(message);

		const left = `${cursor}${prefix}${message}${theme.fg("dim", badge)}`;
		const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right));
		let line = `${left}${" ".repeat(gap)}${right}`;
		if (selected) line = theme.bg("selectedBg", line);
		return truncateToWidth(line, width);
	}
}
