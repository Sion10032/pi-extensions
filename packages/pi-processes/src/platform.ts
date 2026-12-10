/**
 * Platform adapters: the real `/proc` reader, the real command runner and the
 * scanner factory that picks between them for the running platform.
 *
 * The scanners (`scan/linux.ts`, `scan/darwin.ts`) are pure functions of an
 * injected `ProcFs` / `CommandRunner`; this module is the only place that
 * touches the real filesystem and the real `spawn`. Every read is allowed to
 * fail: a process that exits mid-scan, a pid owned by another user, or a
 * kernel without IPv6 all answer "not available" instead of throwing, so the
 * scan keeps going and reports what it could read.
 */
import { spawn } from "node:child_process";
import { readFileSync, readdirSync, readlinkSync } from "node:fs";

import { type CommandRunner } from "./scan/darwin.ts";
import { createScanner } from "./scan/index.ts";
import { type ProcFs } from "./scan/linux.ts";
import { parseListeningSockets } from "./scan/procfs/net-tcp.ts";
import { parseProcStat, parseUid } from "./scan/procfs/info.ts";

/** Everything `createLinuxProcFs` can be told; the root exists for tests. */
type ProcFsOptions = {
	/** The procfs mount point; defaults to `/proc`. */
	root?: string;
};

/** Run one `/proc` read, treating any failure as "not available". */
function attempt<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch {
		return undefined;
	}
}

/**
 * Read a file under `/proc` as UTF-8 text, or `undefined` when it cannot be
 * read. `/proc` files report a size of 0, so the whole file is read at once.
 */
function readText(path: string): string | undefined {
	return attempt(() => readFileSync(path, "utf8"));
}

/**
 * The `/proc` reader the Linux scanner needs.
 *
 * `fdTargets` lists what each descriptor of a pid links to (`socket:[inode]`
 * for sockets); `pids` is every numeric entry of the procfs root. A pid that
 * disappears between two reads simply yields `undefined` for the later ones.
 */
export function createLinuxProcFs(opts: ProcFsOptions = {}): ProcFs {
	const root = opts.root ?? "/proc";
	const pidDir = (pid: number): string => `${root}/${pid}`;

	return {
		netTcp: () => readText(`${root}/net/tcp`),
		netTcp6: () => readText(`${root}/net/tcp6`),
		pids: () =>
			attempt(() =>
				readdirSync(root)
					.map((name) => Number(name))
					.filter((pid) => Number.isInteger(pid) && pid > 0),
			) ?? [],
		fdTargets: (pid) =>
			attempt(() =>
				readdirSync(`${pidDir(pid)}/fd`)
					.map((fd) => attempt(() => readlinkSync(`${pidDir(pid)}/fd/${fd}`)))
					.filter((target): target is string => target !== undefined),
			) ?? [],
		stat: (pid) => readText(`${pidDir(pid)}/stat`),
		cmdline: (pid) => readText(`${pidDir(pid)}/cmdline`),
		cwd: (pid) => attempt(() => readlinkSync(`${pidDir(pid)}/cwd`)),
		environ: (pid) => readText(`${pidDir(pid)}/environ`),
		uid: (pid) => {
			const status = readText(`${pidDir(pid)}/status`);
			return status === undefined ? undefined : parseUid(status);
		},
		btimeMs: () => {
			const stat = readText(`${root}/stat`);
			if (stat === undefined) return 0;
			for (const line of stat.split("\n")) {
				if (!line.startsWith("btime")) continue;
				const seconds = Number(line.slice("btime".length).trim());
				return Number.isFinite(seconds) ? seconds * 1000 : 0;
			}
			return 0;
		},
	};
}

/** `child_process.spawn`, narrowed to the one call shape the runner makes. */
type SpawnLike = (
	file: string,
	args: string[],
	opts: { stdio: ["ignore", "pipe", "pipe"] },
) => {
	pid?: number;
	stdout?: { on(event: "data", cb: (chunk: Buffer) => void): void };
	stderr?: { on(event: "data", cb: (chunk: Buffer) => void): void };
	on(event: "close", cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
	on(event: "error", cb: (err: Error) => void): unknown;
};

/**
 * A `CommandRunner` that runs a command with `spawn`, collects its stdout and
 * resolves on `close` with `{ code, stdout }`.
 *
 * stdin is closed and stderr is drained but discarded: the scanners only read
 * stdout. The promise never rejects — a command that cannot be spawned at all
 * (`error`) or that dies to a signal (`code === null`) resolves with
 * `{ code: 1, stdout: "" }`, which every caller treats as "no output".
 */
export function createCommandRunner(spawnLike: SpawnLike = spawn as unknown as SpawnLike): CommandRunner {
	return (file, args) =>
		new Promise((resolve) => {
			let child: ReturnType<SpawnLike>;
			try {
				child = spawnLike(file, args, { stdio: ["ignore", "pipe", "pipe"] });
			} catch {
				resolve({ code: 1, stdout: "" });
				return;
			}

			const chunks: Buffer[] = [];
			// Both handlers are attached before anything can fire, so a spawn
			// failure on the next tick is a resolved promise, never an unhandled
			// 'error' event. Whichever of the two settles first decides.
			let settled = false;
			child.on("error", () => {
				if (settled) return;
				settled = true;
				resolve({ code: 1, stdout: "" });
			});
			child.on("close", (code) => {
				if (settled) return;
				settled = true;
				resolve({ code: code ?? 1, stdout: Buffer.concat(chunks).toString("utf8") });
			});
			child.stdout?.on("data", (chunk) => {
				chunks.push(chunk);
			});
			child.stderr?.on("data", () => {});
		});
}

/**
 * How long a Linux raw scan may take before the last snapshot is returned.
 *
 * `scanLinux` is synchronous: it blocks the event loop for roughly 60 ms on a
 * 700-process table, and the budget cannot interrupt it. The budget exists
 * for pathological cases — a wedged `/proc` read on a huge host — not to
 * preempt the normal walk, so it is set well above that: a budget near the
 * walk's own duration would turn every large machine into a permanent
 * "last snapshot" and the monitor would never see a new process.
 */
const LINUX_TIMEOUT_MS = 250;
/** How long a darwin raw scan may take: a cold `lsof` is slow. */
const DARWIN_TIMEOUT_MS = 2000;
/** How long a darwin result is reused: `lsof` plus `ps` on every hook is too much. */
const DARWIN_CACHE_MS = 2000;

/** A `readlink` result that points at a socket, capturing its inode. */
const SOCKET_TARGET = /^socket:\[(.+)\]$/;

/**
 * The listening ports of one process group, without walking every pid.
 *
 * This is the readiness probe's scan: the manager asks about one `procId`
 * every 250 ms while a start waits, and a full scan per poll would cost the
 * whole process table each time. Instead only the group's pids are walked.
 *
 * Linux: `/proc/<pid>/stat` is read for every pid (cheap, one small file each)
 * to find the group's members, `/proc/net/tcp{,6}` gives the listening inodes,
 * and only then is `/proc/<pid>/fd` walked for those pids, so the cost is
 * proportional to the group, not to the machine. Darwin: `ps` lists pid and
 * pgid, then one `lsof -a -p <pids> -iTCP -sTCP:LISTEN -Fn` call names the
 * ports. Returns the sorted, deduplicated ports, or `[]` when nothing in the
 * group listens or nothing could be read.
 */
export function createPortsOfGroup(platform: NodeJS.Platform): ((pgid: number) => Promise<number[]>) | undefined {
	if (platform === "linux") {
		const fs = createLinuxProcFs();
		return async (pgid) => {
			const pids = fs
				.pids()
				.filter((pid) => parseProcStat(fs.stat(pid) ?? "")?.pgid === pgid);
			if (pids.length === 0) return [];
			const inodes = listeningInodes(fs);
			if (inodes.size === 0) return [];
			const ports = new Set<number>();
			for (const pid of pids) {
				for (const target of fs.fdTargets(pid)) {
					const inode = SOCKET_TARGET.exec(target)?.[1];
					if (inode === undefined) continue;
					for (const port of inodes.get(inode) ?? []) ports.add(port);
				}
			}
			return [...ports].sort((a, b) => a - b);
		};
	}
	if (platform === "darwin") {
		const run = createCommandRunner();
		return async (pgid) => {
			const ps = await run("ps", ["-axo", "pid=,pgid="]);
			if (ps.code !== 0) return [];
			const pids = ps.stdout
				.split("\n")
				.map((line) => /^\s*(\d+)\s+(\d+)\s*$/.exec(line))
				.filter((match): match is RegExpExecArray => match !== null && Number(match[2]) === pgid)
				.map((match) => match[1]!);
			if (pids.length === 0) return [];
			const lsof = await run("lsof", ["-a", "-p", pids.join(","), "-iTCP", "-sTCP:LISTEN", "-Fn"]);
			if (lsof.code !== 0) return [];
			const ports = new Set<number>();
			for (const line of lsof.stdout.split("\n")) {
				if (!line.startsWith("n")) continue;
				const text = line.slice(line.lastIndexOf(":") + 1);
				if (/^\d+$/.test(text)) ports.add(Number(text));
			}
			return [...ports].sort((a, b) => a - b);
		};
	}
	return undefined;
}

/** Listening inodes → ports, from both address families, as `scanLinux` reads them. */
function listeningInodes(fs: ProcFs): Map<string, number[]> {
	const byInode = new Map<string, number[]>();
	for (const text of [fs.netTcp(), fs.netTcp6()]) {
		if (text === undefined) continue;
		for (const { port, inode } of parseListeningSockets(text)) {
			const ports = byInode.get(inode);
			if (ports === undefined) byInode.set(inode, [port]);
			else if (!ports.includes(port)) ports.push(port);
		}
	}
	return byInode;
}

/**
 * The scanner for `platform` (the running one by default).
 *
 * Linux reads `/proc` directly and gets a 250 ms budget, far above the ~60 ms
 * the synchronous walk needs on a large table (see `LINUX_TIMEOUT_MS`). macOS
 * shells out to `lsof` and `ps`, which are slow, so it gets a 2 s budget and
 * keeps its result for 2 s. Any other platform is unsupported: the scanner
 * answers `{ supported: false, listeners: [] }` without touching anything.
 */
export function createScannerForPlatform(platform: NodeJS.Platform = process.platform): ReturnType<typeof createScanner> {
	if (platform === "linux") {
		return createScanner({ platform, linux: createLinuxProcFs(), timeoutMs: LINUX_TIMEOUT_MS });
	}
	if (platform === "darwin") {
		return createScanner({ platform, run: createCommandRunner(), timeoutMs: DARWIN_TIMEOUT_MS, cacheMs: DARWIN_CACHE_MS });
	}
	return createScanner({ platform });
}
