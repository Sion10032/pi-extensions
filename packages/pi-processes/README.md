# @sion10032/pi-processes

Supervise long-lived commands from pi and see every process pi created. The `proc` tool starts a command, waits for it to become ready, streams its output into a log and stops or restarts it by name; one scan per hook also lists the other processes that carry a pi marker in their environment (`PI_SESSION_ID` / `PI_PROC_ID`) — the ones this session leaked through `bash`, and the ones another pi session is running — with their listening ports as an attribute. Markers are inherited, so a single command can leave a whole tree of marked descendants; every marked process is a row, and `/procs` shows them as a session-grouped tree that collapses a whole subtree into one badged row. `/procs` shows both kinds of row in one editor-slot picker with a `/` search mode, a detail view for the log tail and an inline stop confirmation. Processes pi did not create (the system's sshd, another user's app) are never listed.

## What it does

**`proc` tool.** One model-facing tool with an `action` discriminator:

| Action | Parameters | Behaviour |
| --- | --- | --- |
| `start` | `name`, `command`, `cwd?`, `timeout?`, `waitForOutput?` | Spawn the command through the shell in its own process group, log its output, and wait for readiness. `cwd` defaults to the session cwd; `timeout` is the readiness wait in seconds, defaults to 10 and is clamped to 0…120 (`0` returns while still `pending`); `waitForOutput` ends the wait once that text appears in the log. A timeout does not kill the process: the result then carries `readiness unknown (timed out waiting)` and the process keeps running. The result is one line — `started web (proc_1) pid 500 · running · readiness ready · http://localhost:3000` — plus the initial output tail. |
| `list` | `all?` | The running supervised processes, oldest first, as `proc_1 web running pid=500 ready ports=3000 http://localhost:3000 — npm run dev`. Finished entries are not rows: one trailing line says `N finished hidden; proc clear removes them` (they stay readable through `output`). `all: true` appends a `pi processes:` section with the scanned pi processes the manager does not account for, as `<tier> pid=<pid> [ports=…] <cmdline> (<cwd>)`. Rows are capped at 30, with a final line pointing at `/procs`. |
| `output` | `name`, `lines?` | The newest output of a supervised process; `lines` defaults to 100 and is clamped to 1…500. |
| `stop` | `name` or `pid`, `force?` | Stop a supervised process by name, or a pi process this session created by pid. `name` and `pid` are never mixed: a name the manager does not know is an error, not a pid to look up. A `pid` that names one of this session's supervised processes stops it through the manager. `force: true` sends SIGKILL first. |
| `restart` | `name` | Stop and start again with the same command and cwd, then wait for readiness. |
| `clear` | — | Drop the entries that already ended, and their metadata files. Only running processes count against `maxProcesses`. |

**`/procs` picker.** An editor-slot search list showing the running supervised processes and every other pi process. Only running managed processes are listed: a failed or exited start stays in the manager so `proc output` can still read its log, until `proc clear` removes it. The default screen is **Session**: only rows whose `PI_SESSION_ID` is the current pi session. `tab` cycles **Project** and **All**. Project keeps rows whose session working directory equals the current cwd exactly, using the process cwd when a row has no resolvable session. All shows every pi-created process of every session, grouped under a collapsible directory row (the session cwd, else the process cwd, else `unknown`) and then under a session row labelled by its `/name`, else its first user message (one trimmed line, at most 32 characters), else the first eight id characters; the current directory and current session start expanded, every other directory and session starts collapsed, so a 249-process wine prefix is one row. Rows with no session id hang directly under their directory. Session metadata is read per directory in the background with a 60 s cache, and grouping by session does not wait for it: an early render uses the short id and picks up names on a later tick. Process children come from `ppid`, so a process whose parent is filtered out stays a root instead of being re-parented. `h`/`l` (or `←`/`→`) walk the tree: collapse an expanded container, select its parent, expand a collapsed one, or step into its first child. A collapsed row shows `↳N` and its subtree's ports. `/` opens the search input; `enter` applies the query, `esc` clears it, and the title keeps `filter: …` while a query is active outside search. `q` closes the picker. The key hints sit above the list, directly under the title. It re-scans on `scanIntervalMs` and after every action; a failed refresh keeps the previous rows.

| Key | Behaviour |
| --- | --- |
| `j` / `k`, `↑` / `↓`, `pageUp` / `pageDown` | Move the selection, clamped at both ends; the mouse wheel does the same. While searching, `j`/`k` still move instead of typing |
| `h` / `←` | Collapse the selected expanded directory, session or process row; otherwise select its parent. A top-level row with nothing to collapse stays put |
| `l` / `→` | Expand the selected collapsed row, or select its first visible child when it is already expanded; a leaf stays put |
| `/` | Enter search mode, prefilled with the current filter; typing filters by command, cwd, ports or session label, and a match is shown with its ancestors |
| `enter` | While searching, apply the filter and leave search. Otherwise: detail view for a process row: command, cwd, ports, pid, pgid, session, age, state, and the last 40 log lines. On a directory or session row it toggles the row |
| `tab` | Cycle `◉ Session` (the current session) → `◉ Project` (this session cwd) → `◉ All` (every pi process, grouped by directory and session) |
| `ctrl+s` | Stop the selected process row after a confirmation line (`enter` confirm, `esc`/`ctrl+c` cancel); a read-only row or a grouping row says so instead |
| `ctrl+r` | Re-scan now |
| `ctrl+u` | While searching, clear the input line |
| `q` | Close the picker, also from the detail view; ignored while the stop confirmation is open |
| `esc` | While searching, clear the query and leave search. Otherwise cancel a confirmation, leave the detail view, clear an active filter, or close the picker |
| left click | Select the clicked row |

**Notifications.** With `notify: true`, every session-tier port is announced once per appearance: `port 3987 → pid 123 (node server.js, /home/x/proj)`. Ports are tracked by number, so a dev server that restarts on the same port stays quiet; only two consecutive scans without the port re-arm it.

**`EADDRINUSE` annotation.** When a `bash` tool result shows a refused bind, one line is appended naming the holder, taken from a fresh scan: `[pi-processes] port 3000 is held by pid 4242 (node server.js, /home/x/proj) — /procs can stop it`. When no pi process holds the port (a system service, another user's process), the line says so instead of naming anyone: `port 3000 is in use by another process (not started by pi; /procs lists pi processes only)`. The `[pi-processes]` marker keeps it from being added twice. `notify: false` turns this annotation and the port announcements off.

**Background guard.** With `blockBackgroundCommands: true`, a `bash` call that would leave a process running past the turn is refused before it runs — `nohup`, `setsid`, `disown`, and long-running starters such as `npm run dev`, `vite`, `next dev`, `tail -f`, `watch`, `uvicorn` — with a reason pointing at `proc`. Quoted text and heredoc bodies are ignored, so an example inside a commit message never trips it.

**Status line.** With `statusWidget: true`, the footer shows how many pi processes there are and their ports: `3 pi :3000 :5173`. It is cleared when there is no scanned row and no managed process.

## Install

```bash
pi install npm:@sion10032/pi-processes
```

From this repository instead (writes `~/.pi/agent/settings.json`):

```bash
pi install ./packages/pi-processes
```

Trying it once without touching the settings:

```bash
pi -e ./packages/pi-processes
```

The package declares `./src/index.ts` in `pi.extensions`, so pi loads the TypeScript source directly. `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui` and `typebox` come from pi itself (peer dependencies) and are not installed separately.

## Examples

```text
proc start name="web" command="npm run dev"
proc output name="web"
proc stop name="web"
```

```text
/procs
```

A start that binds a busy port reports it without a second call:

```text
started web (proc_2) pid 812 · running · readiness ready
...
Error: listen EADDRINUSE: address already in use :::3000

[pi-processes] port 3000 is held by pid 4242 (node server.js, /home/x/proj) — /procs can stop it
```

## Configuration

Read once when the extension loads, from `<agent>/pi-processes.json` — `<agent>` is `~/.pi/agent` unless `PI_CODING_AGENT_DIR` says otherwise. The file is **read-only** for this package: it is never written or created. A missing file silently means the defaults; an unreadable or malformed file means the defaults plus one `console.warn`; a single invalid field falls back to its own default and stays quiet.

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `notify` | boolean | `true` | Announce a session-tier port the first time it is seen listening, and annotate a refused `bash` bind with who holds the port. The `proc start` result keeps its busy-port line either way: it is part of the tool result the model needs |
| `statusWidget` | boolean | `false` | Show the footer status line with the pi process count and their ports |
| `blockBackgroundCommands` | boolean | `true` | Refuse `bash` commands that would outlive the turn and point at `proc` instead |
| `maxProcesses` | integer 1…32 | `8` | How many supervised processes may run at once |
| `keepAlive` | boolean | `false` | Keep supervised processes running after pi quits |
| `scanIntervalMs` | integer 500…60000 | `2000` | How often the picker and the status line re-scan, in ms |
| `readinessTimeoutMs` | integer 0…120000 | `10000` | Upper bound on a start's readiness wait, in ms (it can only shorten the caller's `timeout`) |

```json
{
  "notify": true,
  "statusWidget": true,
  "maxProcesses": 4,
  "readinessTimeoutMs": 20000
}
```

## Safety rules

Only pi-created processes are rows. Each carries a tier, and the tier decides what may happen to it:

| Tier | Meaning | Tool | Panel |
| --- | --- | --- | --- |
| `managed` | Started by `proc` in this session | stop / restart | stop |
| `session` | Carries this session's `PI_SESSION_ID` (leaked by a `bash` command, a nested script, a `!` command that inherited it) | stop by `pid` | stop |
| `pi` | Carries another pi session's marker: a different session of this user, or a survivor of a session that is gone | read-only | stop, after a `not started by this session` warning |

- **The tool is the narrower surface.** The model may stop supervised processes and `session`-tier rows; a `pi` row is refused with `read-only: only this session's listeners can be stopped from the tool`. The picker is the human surface and may also stop `pi`-tier rows when the current uid owns them, after the same stop confirmation.
- **Nothing else exists.** A process without a pi marker is not a row at all — not the system's sshd, not another user's dev server, not a port whose owner cannot be read. There is no pid-0 row and no unattributable port.
- **Same uid only.** A scanned row is stoppable only when its uid is exactly the current uid. A row without a readable uid is refused rather than assumed to be ours.
- **Identity is re-checked before every signal.** A scanned row is identified by `pid:startedAt`. Stopping re-scans first: a row whose identity has moved (the pid was reused) is refused as `changed`, a vanished one is `gone`, and only an identity match is signalled — by its fresh pid and pgid, not by anything the row carried. If the process outlives the SIGTERM grace window, the identity is proven again with a second scan before SIGKILL; a row that moved in the meantime is `changed`, and nothing is killed.
- **No escalation.** Signals go to the process group only when that process leads its own group, otherwise to the single pid: SIGTERM, a five second grace window, then SIGKILL and one more second. Nothing here raises privileges.

## Platform support

| Platform | Discovery | Notes |
| --- | --- | --- |
| Linux | procfs, process first: `/proc/<pid>/environ` decides, then `stat`, `cmdline`, `cwd`, `status`, and `fd` against `/proc/net/tcp{,6}` for the ports | Only processes whose environment carries a marker are read further; everything else costs one `environ` read. Every marked pid is a row with its own `ppid` and ports, annotated with how many marked descendants it has; the picker builds the tree from the `ppid` edges and aggregates ports only for collapsed rows. Full attribution, start time and identity. 250 ms scan budget (the walk itself takes ~60 ms on a 700-process table). Readiness polls every 250 ms, each poll scanning only the started process's group. |
| macOS | `ps eww` (every process with its environment; the lines with a marker become the rows, the command cut off at the first marker) plus `lsof` for cwd and listening ports, in chunks of 50 pids | Best effort, 2 s budget and a 2 s result cache, readiness polls every 1 s. Every marked pid is a row with its own `ppid` and ports, annotated with its marked descendant count; the picker builds the tree and aggregates ports only for collapsed rows. Start time is derived from `ps` etime (`now − etime`, second-granular), enough to tell a reused pid from the row's process; cwd and ports are missing when `lsof` refuses. A process that scrubs its environment, or one whose environment `ps` cannot show, is invisible. |
| Windows, others | none | The scanner reports `unsupported` and every function is read-only; `proc start` refuses outright, since supervision needs POSIX process groups and signals. |

## How attribution works

- **Environment markers are the whole rule.** `proc start` spawns the command with `PI_SESSION_ID` and `PI_PROC_ID` in its environment (`PI_PROC_ID` is `<sessionId>/<proc_N>`, written last so nothing can override it). pi's `bash` tool injects `PI_SESSION_ID` into every command it runs, so a dev server backgrounded with `&` keeps the marker after it is reparented to init. A process carrying a `PI_PROC_ID` the manager knows about is `managed`; one carrying this session's `PI_SESSION_ID` is `session`; one carrying either marker of another session is `pi`. A process with no marker is not listed, and neither its cwd nor its command line is consulted.
- **Ports are an attribute, not the row.** The scan lists processes; each row carries the TCP ports that process listens on — for a tree root, the union of every listening port in its marked subtree — which may be none (a worker, a watcher, a build).
- **One row per launched tree.** Environment markers are inherited, so a wine prefix or a build can leave hundreds of marked descendants. Only a root (a marked pid whose parent is not itself a marked pid) is a row; its marked descendants are counted and their ports aggregated into it, and their pids never appear on their own. A marked pid whose parent is unmarked, or whose parent the scan could not collect, is a root as well, so an orphaned listener stays visible.
- **Metadata on disk.** Each supervised process gets `<agent>/pi-processes/logs/<sessionId>/proc_N.log` and a `proc_N.json` record of its name, command, cwd, pid, pgid and start time.
- **Recovery.** `session_start` runs one scan and adopts survivors: a listener is adopted only when its `PI_PROC_ID` starts with this session id, its metadata record agrees on id and pid, its pid is still alive, and it is currently listening. The start time is not compared — the manager stamps it from the wall clock while the scanner derives it from `/proc` or `ps`, so the two differ by design. Recovered rows are `running` and `ready`, are marked `recovered`, keep their original name and log file, and are reconciled against later scans (a recovered pid that stops listening but is still alive stays; a dead one is marked `exited`). A new process never takes an id whose metadata file still exists, so a failed adoption cannot have its record overwritten. Another session's processes are never adopted, and a switch (`/new`, `/resume`, `/fork`, `/reload`) never kills anything — only a real quit does, and then only without `keepAlive`.

## Limitations

- **Marked processes only.** A process pi did not create is invisible, and so is one that scrubbed its environment or runs in a container with a clean one. Ports are TCP listeners; UDP sockets are not reported.
- **No PTY, no attach.** A supervised command's stdin is closed, and its output can only be read as a log tail — there is no interactive terminal to hand back to.
- **No cross-session logs.** A process managed by another pi session is visible as a `pi` row and stoppable from the picker (same uid), but its log file belongs to that session and is not readable from here.
- **No pi-web card yet.** Phase 1 covers the `proc` tool, the background guard, notifications and the `/procs` TUI picker. `Snapshot` and `buildSnapshot` are already shaped for the pi-web card that phase 2 adds.
- **The picker needs a TUI.** In a mode without `ui.custom` (print, RPC), `/procs` fails with a notification and the tool remains the only surface.
- **Not a system monitor.** The scan is bounded (250 ms on Linux, 2 s on macOS) and degrades to the last good result instead of blocking; on a busy machine a short-lived process can be missed entirely. It is not a port scanner: a port held by a process without a pi marker (another user's process, a system service, a container) is not shown anywhere, and an `EADDRINUSE` on such a port names no holder.
- **No Windows.** Supervision relies on POSIX process groups and signals; the package refuses to start processes there.

## Development

```bash
nix develop                        # Node.js 24 + git
npm ci                             # install dependencies
node --test packages/pi-processes/test/*.test.ts   # this package's tests
npm test                           # all packages
npm run typecheck                  # tsc --noEmit
```

Source layout:

| File | Responsibility |
| --- | --- |
| `src/index.ts` | Extension entry: config, scanner, manager, tool, command, hooks, status line |
| `src/config.ts` | `pi-processes.json` loading and validation |
| `src/platform.ts` | Real `/proc` reader, real command runner, per-platform scanner factory |
| `src/scan/linux.ts`, `src/scan/darwin.ts` | Platform scanners (pure functions of injected I/O) |
| `src/scan/tree.ts` | Annotate every marked pid with its marked descendant count |
| `src/scan/classify.ts` | Merge rows per pid, drop the unmarked, grade the rest into tiers |
| `src/managed/manager.ts` | Spawn, readiness, stop, restart, clear, recovery, shutdown |
| `src/managed/meta.ts`, `src/managed/log-file.ts` | Per-process metadata records and the append-only log sink |
| `src/tool/proc.ts` | The `proc` tool: dispatch, result text, error mapping |
| `src/tool/ports.ts` | `EADDRINUSE` parsing and the busy-port line |
| `src/stop/discovered.ts` | Tier/uid gate for scanned rows, fresh identity check, signal ladder |
| `src/guard.ts` | `bash` background-command detection |
| `src/notify.ts` | Port notifier and the busy-port annotation |
| `src/snapshot.ts` | Manager + scanned rows → one row list with the stoppable flags |
| `src/tui/format.ts`, `src/tui/picker.ts` | Row formatting helpers and the picker: search, selection, detail view, stop confirmation |
| `src/command/procs.ts` | `/procs` command: scan, picker wiring, refresh |

## Manual acceptance

Automated tests cover the scanners, classifier, manager, stop ladder, guard, notifier and picker logic with injected dependencies. These steps need a real terminal and a model session:

1. `pi -e ./packages/pi-processes`, then `proc start name="web" command="node -e \"require('http').createServer((_,r)=>r.end('ok')).listen(3456)\""` → the result carries `readiness ready` and `http://localhost:3456`.
2. `/procs` lists the managed row; press `enter` for the log, `esc`, `ctrl+s`, `enter` to stop it, and confirm the port is gone.
3. `bash "nohup sleep 300 &"` → refused with the `proc start` hint.
4. A leaked listener (`bash "node -e \"require('http').createServer().listen(3457)\" &"`) appears as a `session` row on the next scan, with one `port 3457 → pid …` notification; a listener started from a plain terminal does not appear at all.

## License

MIT, see [`LICENSE`](LICENSE).
