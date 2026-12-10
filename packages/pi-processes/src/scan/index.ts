/**
 * Platform scanner assembly: pick the scanner for the running platform, cache
 * its classified result per request shape, and make a slow or broken scanner
 * degrade instead of blocking the caller.
 *
 * Task 15/20/21 create one scanner and call `scan` repeatedly, so the cache
 * lives here rather than in the platform scanners, which stay pure functions of
 * their injected `ProcFs` / `CommandRunner`. The timeout only decides what
 * `scan` returns: the scanners do not take an abort signal, so a scan that
 * overruns keeps running in the background and its result is dropped.
 */
import type { Listener, RawListener } from "../types.ts";
import { classify } from "./classify.ts";
import { type CommandRunner, scanDarwin } from "./darwin.ts";
import { type ProcFs, scanLinux } from "./linux.ts";

/** One monitor refresh: which session and processes to attribute. */
export type ScanRequest = {
	sessionId: string;
	managedByProcId: ReadonlyMap<string, string>;
	selfPid: number;
	uid: number;
	/** Skip the cache read, e.g. to confirm a process is actually listening. */
	fresh?: boolean;
};

/** A scanner answer: no listeners on an unsupported platform, else the rows. */
export type ScanResult = { supported: boolean; listeners: Listener[] };

/** A scan that degraded without ever succeeding: supported, but nothing found. */
const EMPTY_RESULT: ScanResult = { supported: true, listeners: [] };

/** How long a classified result is reused when the request is not `fresh`. */
const DEFAULT_CACHE_MS = 2000;
/**
 * How long a raw scan may take before the last snapshot is returned instead,
 * when the platform factory does not name a budget. The Linux walk is
 * synchronous and takes ~60 ms on a large table, so this sits well above it
 * (see `createScannerForPlatform`); it exists for pathological cases only.
 */
const DEFAULT_TIMEOUT_MS = 250;

/** One raw scan, or `undefined` when this platform has no implementation. */
type RawScan = () => RawListener[] | Promise<RawListener[]>;

/** Everything `createScanner` can be told; all fields default for production. */
type ScannerDeps = {
	platform?: NodeJS.Platform;
	linux?: ProcFs;
	run?: CommandRunner;
	cacheMs?: number;
	now?: () => number;
	timeoutMs?: number;
};

/** Identify a request by everything that can change the classified result. */
function cacheKey(req: ScanRequest): string {
	const managed = [...req.managedByProcId].map(([id, value]) => `${id}=${value}`).join(",");
	return `${req.sessionId}|${managed}|${req.selfPid}|${req.uid}`;
}

/**
 * The raw scanner for a platform, or `undefined` when it is unsupported.
 *
 * `now` is the one clock both the cache and the darwin start-time derivation
 * read, so a test that holds the clock still sees a stable identity too.
 */
function rawScanFor(platform: NodeJS.Platform, deps: ScannerDeps, now: () => number): RawScan | undefined {
	if (platform === "linux") {
		const fs = deps.linux;
		return fs === undefined ? undefined : () => scanLinux(fs);
	}
	if (platform === "darwin") {
		const run = deps.run;
		return run === undefined ? undefined : () => scanDarwin(run, now);
	}
	return undefined;
}

/**
 * Resolve with the scan's value, or with `undefined` once `timeoutMs` elapses.
 *
 * The timer is cleared as soon as either side settles, and the scan's rejection
 * is turned into `undefined` first so a scan that fails after the timeout can
 * never surface as an unhandled rejection.
 */
async function withinTimeout(scan: RawScan, timeoutMs: number): Promise<RawListener[] | undefined> {
	const work: Promise<RawListener[] | undefined> = (async () => scan())().catch(() => undefined);

	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), timeoutMs);
	});

	try {
		return await Promise.race([work, timeout]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/**
 * Build a scanner for one platform, memoising its last classified result.
 *
 * The scan never rejects. A raw scan that throws (or times out) yields the last
 * successful result for any key, or an empty supported result when there has
 * never been one; only a completed scan updates the cache and that snapshot.
 */
export function createScanner(deps: ScannerDeps = {}): { scan(req: ScanRequest): Promise<ScanResult> } {
	const now = deps.now ?? Date.now;
	const rawScan = rawScanFor(deps.platform ?? process.platform, deps, now);
	if (rawScan === undefined) {
		return { scan: async () => ({ supported: false, listeners: [] }) };
	}

	const cacheMs = deps.cacheMs ?? DEFAULT_CACHE_MS;
	const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	/** The single cached entry, keyed by request shape. */
	let cached: { key: string; at: number; result: ScanResult } | undefined;
	/** The most recent completed scan, used when a later scan degrades. */
	let lastSuccess: ScanResult | undefined;

	return {
		async scan(req: ScanRequest): Promise<ScanResult> {
			const key = cacheKey(req);
			if (!req.fresh && cached !== undefined && cached.key === key && now() - cached.at < cacheMs) {
				return cached.result;
			}

			const raw = await withinTimeout(rawScan, timeoutMs);
			if (raw === undefined) return lastSuccess ?? EMPTY_RESULT;

			const result: ScanResult = { supported: true, listeners: classify(raw, req) };
			cached = { key, at: now(), result };
			lastSuccess = result;
			return result;
		},
	};
}
