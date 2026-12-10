/**
 * One process's log: an append-only file capped at a fixed size, plus an
 * in-memory tail of the most recent output.
 *
 * The managed process manager (Task 10) creates one sink per process and pipes
 * the child's stdout/stderr into `append` from stream `data` handlers, so
 * everything here is synchronous and dependency free. The file is the durable
 * record; the ring buffer is what tool output and the TUI read back, and it
 * keeps working after the sink is closed.
 *
 * The cap is enforced on what reaches the file only: once the byte budget is
 * spent the sink writes one marker line, stops writing, and ignores further
 * chunks, so a chatty process can never fill the disk.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** A process log handle: durable on disk, readable in memory. */
export type LogSink = {
	/** The file the log is appended to. */
	path: string;
	/** Bytes actually written to the file, including the truncation marker. */
	size: number;
	/** Record one chunk of output, from stdout or stderr. */
	append(chunk: Buffer | string): void;
	/** The newest `lines` entries, joined by `\n`, partial line included. */
	tail(lines: number): string;
	/** Stop accepting output. Idempotent; the buffer stays readable. */
	close(): void;
};

/** Default cap on the file, in bytes. */
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
/** Default number of complete lines kept for `tail`. */
const DEFAULT_MAX_LINES = 2000;
/** Written once when the byte cap is crossed. */
const TRUNCATION_MARKER = "\n[pi-processes] log truncated at 8 MB\n";

/** Everything `createLogSink` can be told; the filesystem calls are injectable. */
type LogSinkOptions = {
	path: string;
	maxBytes?: number;
	maxLines?: number;
	mkdir?: (dir: string) => void;
	write?: (path: string, chunk: string) => void;
};

/** Append `chunk` to `path`, creating the file when it does not exist yet. */
function defaultWrite(path: string, chunk: string): void {
	appendFileSync(path, chunk, "utf8");
}

/** Create `dir` and any missing parent, doing nothing when it already exists. */
function defaultMkdir(dir: string): void {
	mkdirSync(dir, { recursive: true });
}

/**
 * At most `max` bytes of `text`, never splitting a UTF-8 code point, so the
 * file stays valid text and never exceeds the cap.
 */
function prefixByBytes(text: string, max: number): string {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= max) return text;
	let end = max;
	// 0b10xxxxxx marks a continuation byte: back up to the code point's start.
	while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
	return bytes.subarray(0, end).toString("utf8");
}

/**
 * Create the sink for `path`. Nothing touches the disk until the first
 * non-empty `append`, which also creates the parent directory once.
 */
export function createLogSink(opts: LogSinkOptions): LogSink {
	const { path } = opts;
	const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
	const maxLines = opts.maxLines ?? DEFAULT_MAX_LINES;
	const mkdir = opts.mkdir ?? defaultMkdir;
	const write = opts.write ?? defaultWrite;
	const dir = dirname(path);

	/** The complete lines `tail` can return, oldest first, capped at `maxLines`. */
	const lines: string[] = [];
	/** The text after the last newline seen, still without a line ending. */
	let partial = "";
	let written = 0;
	let truncated = false;
	let closed = false;
	let dirReady = false;

	/** Split one chunk into complete lines, keeping the remainder as `partial`. */
	function ingest(text: string): void {
		let start = 0;
		for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", start)) {
			lines.push(partial + text.slice(start, at));
			partial = "";
			start = at + 1;
		}
		partial += text.slice(start);
		if (lines.length > maxLines) lines.splice(0, lines.length - maxLines);
	}

	/** Create the log's directory once, before the very first write. */
	function ensureDir(): void {
		if (dirReady) return;
		mkdir(dir);
		dirReady = true;
	}

	/** Write `text` verbatim and count the bytes that reached the file. */
	function emit(text: string): void {
		ensureDir();
		write(path, text);
		written += Buffer.byteLength(text, "utf8");
	}

	return {
		path,
		get size() {
			return written;
		},
		append(chunk: Buffer | string): void {
			if (closed || truncated) return;
			const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
			if (text === "") return;

			// The buffer is independent of the file cap: it is already bounded,
			// and a chunk that overflows the file is still output worth tailing.
			ingest(text);

			const remaining = maxBytes - written;
			if (Buffer.byteLength(text, "utf8") <= remaining) {
				emit(text);
				return;
			}
			if (remaining > 0) emit(prefixByBytes(text, remaining));
			emit(TRUNCATION_MARKER);
			truncated = true;
		},
		tail(count: number): string {
			if (!Number.isFinite(count) || count < 1) return "";
			const entries = partial === "" ? lines : [...lines, partial];
			return entries.slice(-count).join("\n");
		},
		close(): void {
			closed = true;
		},
	};
}
