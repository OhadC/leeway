# 0001: Per-folder dev port ranges

## Status

Accepted, 2026-10-17. leeway is extracted from the in-repo `dev-ports` tool; this records its design under the new names.

## Context

Several agents work in parallel git worktrees of one repository while the developer works in another. Every dev server, mock server and
preview server bound a hardcoded port, so the second dev server on the machine failed with `EADDRINUSE`, or worse, vite moved to port+1 and
tests in one worktree talked to a server of another. Nobody could say which folder was listening on which port without `netstat`
archaeology, and the developer lost the default ports whenever an agent needed a dev server. More than one repository on the machine has the
problem, each with a different number of ports.

Alternatives considered:

- **worktrunk** - a worktree manager that also hands out ports. It owns worktree creation, which is better left to other tools, and has no
  native Windows port-to-process listing.
- **portless, `get-port`, `kill-port`** - pick a free port at start-up. A free port is not a predictable one: bookmarks, `launch.json` and
  test preflights need the URL before the server exists, and a listing would have nothing stable to report.
- **Hash of the folder path to a port block** - stateless, but two folders whose hashes collide get the same ports, which is the
  `EADDRINUSE` this exists to remove.
- **A port file inside each folder** - committed it is wrong for everyone else, gitignored it is lost on a fresh clone, and no single place
  knows which ports are taken.
- **Fixed-width blocks computed from a number** (the first `dev-ports` design) - a fixed block wastes ports for small repos, caps large ones,
  and a catalogue longer than the block spills silently into the next block. One repo also can't name another repo's ports.

## Decision

**Config and catalogue.** Each repo has one `leeway.json`: `{ "ports": { "NAME": { "port": <default port>, ...any props } }, "agentGuard"?: <boolean> }`.
Its `ports` are the catalogue: the key is the environment variable the port travels in, `port` is the default port. Settings sit beside
`ports` and unknown ones are refused, so a typo fails loudly. The config is found by walking up from the current directory, and
the nearest wins; the folder holding it owns the range, so every worktree, or a sub-package with its own `leeway.json`, claims separately.
Every consumer resolves `env[NAME] ?? default` through `devPorts(config)`; no literal port is left in configs.

**Ranges in a machine-wide registry.** A folder's range is recorded in `~/.leeway/ranges.json`: a format `version`, the machine's `pools`
when its owner set any, and a map from absolute folder path (lowercased on Windows) to `{ start, end, ports }`, with `ports` naming each
port. A range is exactly as wide as its catalogue, and any tool can list and kill any repo's ports by reading entries, never by computing
them. The registry is global rather than per-repo so every repo shares one allocator and one listing.

**Machine pools.** A claim places every range inside one of the machine's pools. Some machines can't use just any ports: a firewall allows
only certain ones, or ports are forwarded into a container or VM. So the machine's owner sets the pools with `leeway pools set <start-end>...`,
in order of preference, and `leeway pools reset` goes back to the default pool, 21000-29999. The pools are the machine's, not a repo's:
they sit in the registry as a top-level `pools` list of `{ start, end }` beside `folders`, so every repo shares them, and a repo can't
claim ports the machine doesn't allow. The default pool is above the low ports products use and clear of the earlier `dev-ports` layouts
(20020-21999), so old and new tooling run side by side. A range never spans two pools, even adjacent ones, so every range sits inside a
pool the owner set. Pools that are not integers 1-65535, a start above its end, no pools or overlapping pools are refused by
`pools set` before anything is written, and the same pools read back from the registry make claims fail with a message to fix them rather
than guess. Setting or resetting the pools moves and warns about no range: a range outside every pool still holds its ports and is listed
and killed, but its folder's next claim moves it into a pool, with the usual warning. Older leeways ignore `pools` and claim in the default
pool ([0002](0002-forward-compatible-registry.md)).

**Claiming.** Under a lock, a claim keeps the folder's range when it sits inside one pool, overlaps no other stored range and its ports
pass the port test, without checking which ranges are living. Otherwise it drops entries whose folder holds no `leeway.json`, tries the folder's
current start first, so a grown catalogue stays put when the next ports are free, then each pool's gaps from low to high, pools in the
order they were set. It takes the first candidate that sits inside one pool, overlaps no living entry and whose ports all pass the port
test. When none fits, the claim fails naming every pool. Inside the range, a port name keeps its previous port when that port is still
inside the range and no earlier port name in the catalogue kept it; the other port names take the remaining ports low to high, in
catalogue order. So adding, reordering or renaming port names moves no port, and a moved range that overlaps its old one keeps what it
can. When the range moves, the CLI warns on stderr; when it stays put but a port name's port changes, the CLI warns naming that port name.
`leeway release` drops a folder's range from the registry right away, whether or not the folder still exists.

**Living ranges.** A range is living while its folder holds a `leeway.json`; the folder existing is not enough, because
`git worktree remove` on Windows often leaves the folder behind with only `node_modules` or build output, which would hold its ports for
good and hide its servers from the orphans. The cost is that a checkout switched to a branch without `leeway.json` loses its range once
another folder has to place one, and its running servers count as orphans meanwhile.

**Port test.** It binds `127.0.0.1`, `::1`, `0.0.0.0` and `::`, because on Windows a wildcard bind succeeds while something listens on a
loopback address (vite on `::1`). A missing address family is skipped. The result is free, in-use or unavailable (reserved, access
denied). A folder's own in-use ports pass, since they are its running servers; an unavailable port moves the range, so a port the OS
reserved since the last run relocates the range instead of failing the server. A claim cannot tell its folder's servers from a squatter,
so it keeps the range and names the pid on each in-use port, with `leeway kill` and `leeway move` as the fixes. It names no more than the
pid because the rest needs the process table, which takes seconds on Windows, and a port in use is normal while a folder's server runs. A
move takes a range sharing no port with the old one, so the folder's servers that still work restart cleanly.

**Lock and writes.** The lock is a directory next to the registry holding one file named by its holder's random token, taken by renaming a
prepared directory into place so it is never seen empty while held. Waiters retry; a token older than ten seconds is deleted so a crash
never blocks later claims, and the directory is only removed while empty, so breaking a stale lock or a late release never removes another
claim's lock. The holder touches its token every two seconds, so a slow claim is never judged stale. Before it writes the registry it checks
its token is still in the lock; when it isn't, because the holder was paused or the machine slept past ten seconds, it writes nothing, takes
the lock again and redoes its work. This changes no lock on disk, so older leeways keep working beside it
([0002](0002-forward-compatible-registry.md)). A claim that waits over 30 seconds on a lock it cannot break fails, naming the lock. The registry is written atomically (temp file, rename).
A claim is first planned from the registry as read without the lock. When the plan leaves the registry as it was, the claim returns it
and writes nothing, so it works where the registry folder refuses writes, as in an agent sandbox. That is safe: the registry is only ever
replaced whole, and other folders' claims already stay out of a stored range. Otherwise the claim takes the lock, reads and plans again,
and writes. Windows refuses a rename over a file another process is reading, so the write retries the rename for about a second.

**Unknown data.** The registry is forward-compatible, as [0002](0002-forward-compatible-registry.md) records: no leeway refuses it
because of its `version`, every write keeps data it doesn't understand, and every readable range holds its ports. One that isn't a
registry refuses claims rather than being overwritten.

**Claiming is the default.** `leeway <command>` claims the folder's range and runs the command on it, ignoring ports already in the
environment: a claim is cheap and repeatable, and an inherited environment can belong to another folder. `leeway --default <command>` runs
on the catalogue's default ports without touching the registry; default ports are each repo's own business and may collide across repos.
`leeway --inherit <command>` takes the ports in the environment, else default ports, so a script run by others follows its caller's mode
and a nested call never re-decides it.
The outermost call decides for the whole tree: `leeway` hands its folder down in `LEEWAY_FOLDER` beside the ports, and a no-flag call for
that same folder runs on the ports it was handed, silently, so composed scripts (`leeway concurrently "pnpm dev" ...` where `dev` is
`leeway vite`) neither re-claim nor print a second table, and an outer `--default` reaches every inner call. Only a no-flag call defers:
an explicit `--default` or `--inherit` keeps its meaning, a call for another folder claims its own range, and an environment that lacks
`LEEWAY_FOLDER` or one of the catalogue's ports is claimed as before. `leeway env --export` sets no `LEEWAY_FOLDER`: an agent session's exported range
is re-checked by the next claim.
`env`, `list`, `kill`, `move`, `release` and `pools` are reserved; `--` runs a command of that name. `{{NAME}}` in the command becomes the port, for tools that take a
port only as an argument. `{{LEEWAY_ENV}}` becomes every port as JSON, for bundlers without a leeway plugin to define the
browser's `LEEWAY_ENV` (`--define LEEWAY_ENV={{LEEWAY_ENV}}`); one name for both, so `LEEWAY_ENV` can't be a port name. JSON needs quoting, so it works only in several arguments, which leeway quotes; a one-argument
shell line with it fails rather than lose its quotes.

**Environment variables are the transport.** They pass through `concurrently`, `tsx`, package scripts and shells to every child process
with no integration. `leeway` runs the command through the system shell: one argument is a shell line, several are an argv quoted for
the shell. Stopping leeway stops the tree: on POSIX the command gets its own process group and SIGINT, SIGTERM, SIGHUP and SIGQUIT are
forwarded to it, and SIGWINCH too so a resize reaches it; on Windows, which has no process groups to signal, Ctrl+C, Ctrl+Break and
console close run `taskkill /T /F`.

**Browser and vite.** `devPorts` is browser-safe. `leeway/vite` sets `server.port` and `preview.port` with `strictPort`, so a taken port
fails instead of drifting. `preview.port` uses the dev server's port name unless `preview` names another: left alone, vite previews on
4173 without `strictPort`, so two worktrees' previews collide or drift. On `serve` the plugin defines `LEEWAY_ENV` so browser code
sees the server's ports; other bundlers get the same from `{{LEEWAY_ENV}}`. Builds keep default ports unless `alwaysInject` is set, so dev ports never leak into a production bundle.

**Agents.** Agents forget rules, so a repo can make forgetting loud. With `"agentGuard": true`, `devPorts` throws in an agent shell (`CLAUDECODE`, `GEMINI_CLI`,
`CURSOR_AGENT`, `AI_AGENT`) when none of the catalogue's variables are set, except under vitest (`VITEST`) and jest (`JEST_WORKER_ID`),
where app modules read ports at import time. The guard is off by default: a repo whose agents always go through `leeway` doesn't need it, and on it blocks every tool an agent
starts outside `leeway` without ports. Claude Code gets its range up front: a SessionStart hook appends `leeway env --export` to `$CLAUDE_ENV_FILE`, which is sourced before
every Bash command. Claude Code's PowerShell tool honours that file only when every line is a plain export, so `leeway env --export` writes only `export NAME=port` lines to stdout and everything else to
stderr. The earlier `dev-ports` rewrote every `pnpm <script>` in a PreToolUse hook; exporting the range once per session covers every command,
not just package scripts. Other agents are
told to run `leeway <command>`. Codex has no reliable marker, and Copilot and Aider document none, so for them the guard
can't fire.

**Listing and killing scan the OS.** `leeway list` shows this folder's range with the pid on each port, and
`leeway list --all` every range from every repo, plus orphans: listeners in any pool outside every living range. A registry-only listing can't tell a running server from a dead registration, which is most of the question.
`leeway kill [<port> | --orphans]` kills the listeners in this folder's range or in the range holding the port, or, for an orphan port in
any pool, just the listeners on it, and with `--orphans` every orphan's listeners that way; a port outside every range and every pool is refused. In a range, a listener started under `leeway` is killed with the nearest `leeway` run
above it and that run's tree, found by walking parent pids in a fresh process table and recognising the run by its command line
(`leeway/dist/cli.mjs`). Killing only the listener left watchers (`tsx watch`) alive to restart it on the next file change. A run
above `leeway kill` itself is never a range kill's target, since its tree holds the kill, which would die before it reports: the kill takes the
topmost process above the listener that is not above the kill, and refuses a listener that is. An orphan's run
is spared: it can be a moved range's old server under a run that also serves the current range. An orphan kill does not look for
its own ancestors, so a listener above it is killed like any other. Recording each run's pid in the registry was
rejected: it puts lock contention on every run, leaves stale pids after a hard kill, and a reused pid would kill an unrelated tree; the live
table has none of that. On Windows a parent pid is ignored when that process started after its child, since Windows reuses the pids of
exited parents. `leeway list --all --json` prints the listing for tools, so they never parse the registry or filter it down to living ranges. The
scan uses `netstat -ano` on Windows, `ss` on Linux and `lsof` on macOS, behind an injected command runner so parsing is tested on any OS.
On Windows a TCP row whose foreign port is 0 is a listener, so the localized state column is never read; PowerShell's
`Get-NetTCPConnection` was rejected for taking seconds to start.

**Rejected scope.** No `leeway init`: the catalogue is a few lines written by hand. No pool compaction.

## Consequences

- One folder means one range whoever starts the server, and any number of folders and repos run at once; URLs between servers follow the
  range they belong to.
- A small repo takes only the ports it has, and no catalogue spills into another range.
- Adding a server is one catalogue entry.
- A freed range whose orphaned servers still listen, or a port held by an unrelated process or reserved by the OS, is skipped at claim time.
- A port can still be taken between the claim and the server binding it; `strictPort` and bind errors make that loud.
- Pools are never compacted and can fragment; when no pool has room, the claim fails naming every pool, with a message to remove unused
  folders' ranges.
- A hard kill of `leeway` itself skips its cleanup and can leave the command tree running on any OS; `leeway kill` recovers it.
- Anything spawned with a scrubbed environment loses its ports, and in an agent shell of a guarded repo hits the guard.
- Reading a vite config no longer shows the port.
