/**
 * Configuration for the pi-processes extension, read from `pi-processes.json`
 * next to the extension's other settings.
 *
 * Loading is deliberately forgiving, since a broken config must never keep pi
 * from starting: a missing file yields the defaults silently, an unreadable or
 * malformed file yields the defaults plus one warning, and a single invalid
 * field falls back to its default on its own.
 */
import { readFileSync } from "node:fs";

export type Config = {
	/** Announce new session-tier ports and annotate a refused bind with its holder. */
	notify: boolean;
	/** Show the background process status widget in the TUI. */
	statusWidget: boolean;
	/** Refuse background shell commands that would outlive the turn. */
	blockBackgroundCommands: boolean;
	/** Maximum number of processes supervised at the same time. */
	maxProcesses: number;
	/** Keep processes running after pi shuts down. */
	keepAlive: boolean;
	/** How often to poll supervised processes for readiness, in milliseconds. */
	scanIntervalMs: number;
	/** How long to wait for a process to signal readiness, in milliseconds. */
	readinessTimeoutMs: number;
};

export const DEFAULT_CONFIG: Config = {
	notify: true,
	statusWidget: false,
	blockBackgroundCommands: true,
	maxProcesses: 8,
	keepAlive: false,
	scanIntervalMs: 2000,
	readinessTimeoutMs: 10000,
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A boolean field, or `fallback` for anything else. */
function readBoolean(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

/** An integer field inside `min`..`max`, or `fallback` for anything else. */
function readInteger(value: unknown, min: number, max: number, fallback: number): number {
	if (typeof value !== "number" || !Number.isInteger(value)) return fallback;
	return value >= min && value <= max ? value : fallback;
}

/** Validate every known field, keeping the defaults for the invalid ones. */
function toConfig(value: Record<string, unknown>): Config {
	return {
		notify: readBoolean(value.notify, DEFAULT_CONFIG.notify),
		statusWidget: readBoolean(value.statusWidget, DEFAULT_CONFIG.statusWidget),
		blockBackgroundCommands: readBoolean(value.blockBackgroundCommands, DEFAULT_CONFIG.blockBackgroundCommands),
		maxProcesses: readInteger(value.maxProcesses, 1, 32, DEFAULT_CONFIG.maxProcesses),
		keepAlive: readBoolean(value.keepAlive, DEFAULT_CONFIG.keepAlive),
		scanIntervalMs: readInteger(value.scanIntervalMs, 500, 60_000, DEFAULT_CONFIG.scanIntervalMs),
		readinessTimeoutMs: readInteger(value.readinessTimeoutMs, 0, 120_000, DEFAULT_CONFIG.readinessTimeoutMs),
	};
}

/**
 * Read and validate the config at `file`. The returned config is always
 * complete; `warning` is set only when the file exists but cannot be read or
 * parsed, so an invalid single field stays quiet.
 */
export function loadConfig(file: string): { config: Config; warning?: string } {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (error) {
		// No config file is the normal case, not a problem worth reporting.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { config: { ...DEFAULT_CONFIG } };
		return {
			config: { ...DEFAULT_CONFIG },
			warning: `Could not read ${file}; using defaults`,
		};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return {
			config: { ...DEFAULT_CONFIG },
			warning: `Could not parse ${file}; using defaults`,
		};
	}

	// A JSON document that is not an object cannot carry any setting.
	if (!isRecord(parsed)) {
		return {
			config: { ...DEFAULT_CONFIG },
			warning: `${file} must contain a JSON object; using defaults`,
		};
	}

	return { config: toConfig(parsed) };
}
