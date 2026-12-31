# Handoff — state of mtkprof on 2026-12-31

Read this, then `docs/DESIGN.md` (the decisions), `docs/ARCHITECTURE.md` (how the code is shaped) and
`docs/trace-format-19c.md` (what the parser must accept). Desktop: `desktop/CLAUDE.md`, the user guide
`docs/DESKTOP.md`, the remote part `docs/REMOTE.md`. Longer tail: `docs/ROADMAP.md`.

This file holds the current state and what is open. The history (dated round-by-round entries, the desktop
package table, the two-repo workflow, milestones 1 to 6) was pruned on 2026-11-07; older plans cite those
sections, read them with `git show 27932c3:docs/HANDOFF.md`. Per-round detail is also in the plans' logs
(`docs/PLAN-*.md`, `desktop/docs/PLAN-*.md`) and the release notes (`docs/releases/`).

## Where things stand

- `davidbudac/modern-tkprof` is **public**, `main` pushed. One repository, two clients (since 2026-11-02;
  `davidbudac/mtkprof-desktop` is archived): engine + CLI at the root, `web/` (CLI UI and the shared lib
  `web/src/lib`), `desktop/` (Electron since v0.7.0; Tauri 2 until `tauri-final`, see below). One version and one tag for both.
- **v0.13.1 is tagged (2026-12-31), its release is being made**: five more views (Swarm, Client gaps, Lock queues,
  Cursor ledger, Object map; notes `docs/releases/v0.13.1.md`). **v0.13.0** (`f3b0c73`) is a pre-release with the CLI
  binaries only: its desktop leg failed twice at `macos-x64: smoke` ("no 'Engine restarted' toast after the restart").
  Not the app: the x64 app runs under Rosetta and needed 24 to 27 s to re-open the fixture after the restart, the
  toast lives 10 s and the check read it from the screenshot taken after the re-open. An A/B on that Mac the same
  morning (smoke on the published v0.12.0 x64 app and the built v0.13.0 x64 app, twice each, alternating) gave 12 to
  18 s for both, against 4 s for v0.12.0 on 2026-12-22; the frontend needs about 0.4 s of main-thread time for that
  open on Linux. Why x64 was four times slower that day was not found (the Mac was in use: VS Code, Safari, T3 Code,
  `softwareupdated` at 50 %). The smoke now reads the page's log line `toast: Engine restarted` (`834cd2a`). A tag
  with published binaries is not moved, hence v0.13.1. To finish if it is not out: on the Mac, lid open and on power,
  in a clean checkout of the tag (the main checkout there has untracked files, which both scripts refuse; the
  worktree `~/.t3/worktrees/modern-tkprof/release-v0.13.0` was used for v0.13.0): `scripts/release-local.sh v0.13.1
  --notes-file docs/releases/v0.13.1.md`, then `caffeinate -i desktop/scripts/release-local.sh v0.13.1` (Docker legs:
  `DOCKER_CONTEXT=orbstack` when Docker Desktop is not running). Then on `main`: `git revert 30d581b` with 0.13.0
  replaced by 0.13.1 (the site shows the views as "coming" until then, with the downloads on v0.12.0), the
  installers' sizes in `site/index.html` and `site/download.js`, `scripts/publish-site.sh`, and this entry.
- Latest release **v0.12.0** (2026-12-22, from `2aa35e3`): remote inputs, compressed traces, listing by command, the
  event filter and highlight, session lanes, the set check, and the ORA-04031, ORA-04036 and `_px_trace` readings;
  cache format 15 (was 12); notes `docs/releases/v0.12.0.md`. The desktop leg first refused because this Mac had no
  notary profile `mtkprof-notary` (the owner stored it again), then ran for hours because the Mac was on battery and
  fell asleep: run it as `caffeinate -i desktop/scripts/release-local.sh <tag>` with the lid open. The build finished;
  sleep broke the uploads off, so the last installers, `latest.json` and the switch to latest were done by hand from
  the same `out/`, every asset's digest compared first. The Windows installer was not smoked at
  release time; tried on 2026-12-28 (below).
  Before it **v0.11.1** (2026-12-16, from `0e11fb1`): v0.11.0 plus zoom shortcuts on macOS; notes
  `docs/releases/v0.11.1.md`. Before it **v0.11.0** (2026-12-15, from `9f4182c`): the Expert Console desktop layout, the command
  palette (⌘⇧P), five more themes, Top SQL on the Overview, the Waits SQL breakdown and the longest-wait jump;
  cache format unchanged (12); notes `docs/releases/v0.11.0.md`. The first release with the pre-release → latest
  order (`1d3d892`); it worked. The desktop leg first stopped because OrbStack was not running (`orbctl start`).
  Before it **v0.10.3** (2026-12-13, from `d868352`): no feature changes, like v0.10.2 (2026-12-10, from
  `2dc9837`); both released to test updates between signed macOS builds (PLAN-MACOS-SIGNING Phase D step 3):
  0.10.1 → 0.10.2 → 0.10.3 installed themselves on the owner's Mac ("all good", 2026-12-14). Since `1d3d892` the
  CLI leg publishes a pre-release and the desktop leg makes it the latest after `latest.json` (during the v0.10.3
  build an app was offered it without its feed: HTTP 404). The desktop release now
  uploads one file at a time with three tries each; this run needed none. Notes `docs/releases/v0.10.2.md`.
  Before it **v0.10.1** (2026-12-08, from `371040e`): the first with Developer ID signed and notarized macOS
  builds (`docs/PLAN-MACOS-SIGNING.md`, team UN99B3NKXM, notary profile `mtkprof-notary`) and user experiences;
  notes `docs/releases/v0.10.1.md`. The desktop leg failed twice at the DMG codesign ("A timestamp was expected but
  was not found": Apple's timestamp server once, a local outage once); the third run built everything but the
  upload stopped on HTTP 408 (AppImage), so the installers were uploaded by hand from the same `out/`, one file at a
  time, `latest.json` last. Migration test v0.10.0 → v0.10.1 (PLAN-MACOS-SIGNING Phase D step 2): the Mac ended on the signed 0.10.1;
  whether by the in-app update or the DMG was not recorded.
  Before it **v0.10.0** (2026-12-07, from `fb7e4b1`, released from the MacBook): the 2026-12-07 round and the
  in-place updates below, the engine memory fix and three model fixes; notes `docs/releases/v0.10.0.md`. The
  installers' first `gh release upload` failed on a network error and was redone by hand from the same `out/`
  (the script's three upload steps); a Docker Hub TLS error right after `orbctl start` went away on retry.
  Before it **v0.9.1** (2026-11-26): the keychain prompt after a macOS update gone (cookie-encryption fuse
  off), *Context* and *Recursive statements* at the bottom of the statement detail, leftover *Lines* labels now
  *Trace*. Notes `docs/releases/v0.9.1.md`. Before it **v0.9.0** (2026-11-19): the dump reader, SQL heat and the Search map. CLI binaries, the
  installers (DMG arm64/x64, deb, AppImage, NSIS) and the Tauri bridge (`.app.tar.gz` per arch and `latest.json`,
  signed with `~/.tauri/mtkprof-updater.key`; no Windows entry) in one GitHub release; notes
  `docs/releases/v0.9.0.md`. Before it: v0.8.0 (2026-11-18, the 10053 reader and Plan replay; Windows unsmoked), v0.7.0 (2026-11-09, from `36f1e14`, PR #16), the first with the Electron app.
- **Windows, first run** (2026-12-28, the released v0.12.0 on Windows 11 build 26300):
  - The installer's app unpacked, throwaway profile: `desktop/scripts/smoke.sh <unpacked mtkprof.exe> <name>` from Git
    Bash passes (open, engine kill, restart, reopen). Also opened: a name with spaces in an accented folder,
    `.trc.gz` and `.zip` (no unpacked copy left afterwards), a 10053 file, a deadlock dump.
  - The owner's install upgraded from v0.7.0 with `setup.exe /S`: version, engine, Start menu shortcut and `.trc`
    association right; a copy of the v0.7.0 profile restored its tab; a window close left no process behind.
  - Seen: the installer is unsigned; `latest.json` has no Windows entry, so no in-place update there. On Windows the
    smoke script's "engine outlived the app" check proves nothing (`kill -0` does not see Windows pids): use
    `tasklist`.
  - Not tried: the installer's UI and SmartScreen (run silently, downloaded by script), a first install on a clean
    machine, the Tauri-removing step, double-click on a `.trc`, native dialogs, drag and drop, a second instance,
    safeStorage (no saved secrets), SSH.
- **Go tests on Windows** (2026-12-28): `go test ./...` passes (all 23 packages), from Git Bash and from PowerShell; Git for Windows must be
  installed (its `sh` runs the fake host's commands). A test's folder on the host is `sshtest.HostDir(t)` joined with `path.Join`, never
  `t.TempDir()`: a `C:\` path is not a remote path. TMP must be on the repository's drive, else those tests skip. This covers the library
  transport (sshlib) only: every test of the ssh client transport (sshcli, the `/cli` cases) skips on Windows, its fakes are shell scripts.
- **Compressed traces** (2026-12-21, released in v0.12.0; DESIGN § Compressed traces): `.trc.gz` and `.zip`
  open in the CLI, the desktop app and MCP (`internal/unpack`). Protocol additive (job phase `unpack`), cache format
  unchanged. Driven in dev browser mode on macOS; the native dialog's filter is not
  checked yet (the packaged app on Windows was, 2026-12-28). Open: `.bz2`, a split chain across single
  `.trc.gz` files. From a host (second cut, 2026-12-21, REMOTE § Remote inputs "A compressed file", DESKTOP
  § Compressed files on a host): the picker, the Connections page and pasted `user@host:/path` lines fetch a
  `.trc.gz`, `.gz` or `.zip` whole and open the copy as a local tab that does not follow the host (mixed with plain
  files, and Follow, are disabled with the reason shown); the peek route answers `compressed` and reads the head of
  a `.trc.gz` (`peek.CappedGzip`, 66,184 bytes on the wire for a 95,207-byte file). A file inside an archive on a
  host (`.../x.zip/member`) is refused with the commands that work (CLI, engine, desktop). Still not done: a
  fetched archive is resumed by size like every fetch, so a cancelled copy of an archive that was rewritten longer
  can resume into a corrupt copy (documented in REMOTE); same-named files from two directories share
  `remote/<connection>/<name>` (the desktop says so and opens neither).
- **Remote inputs** (2026-12-21, released in v0.12.0; REMOTE § Remote inputs, DESIGN § Inputs and "Remote inputs in the
  desktop", DESKTOP § Open screen and § Connections): a trace on an ssh host opens like a local one. CLI: every
  command that reads traces takes `user@host[:port]:/abs/path` or `ssh://user@host[:port]/abs/path`
  (`cmd/mtkprof/remote_input.go`; not `mcp` and `open`, which say to `fetch` first); the copy goes to
  `<cache>/remote/<user@host[@port]>/<hash of the remote directory>/<name>` (`MTKPROF_CACHE` moves the cache),
  chain parts are copied with it (`internal/remote/inputs`), outputs are named after the remote base name in the
  current directory and reports show the origin. Engine: `POST /engine/sessions` with `remote: {connection}`, one
  job with a `fetch` phase, `SessionInfo.remote`; additive, protocol 1, no cache format change. Desktop: *Open from
  ssh host…* on the open screen, *Open* on the Connections page, pasted `user@host:/path` lines; tabs, Recent and
  the restored workspace keep connection + remote path. Checked on dbmint (2026-12-21, system ssh and `-transport
  lib`): `report` of a 10.4 MB remote trace equals the report of its scp copy, the copy is byte-equal, a second run
  copies nothing, a directory is refused; the engine opened the same file through a `lab` connection (`active:
  cli`) and its document shows the origin. The desktop flow was driven in dev browser mode against the in-process
  test server only (lib transport). Two follow-ups, same day (REMOTE §
  Remote inputs "When the host is away" and § Peeking at remote files; DESIGN has both decisions):
  (1) a copy is opened when the host cannot be reached at all, if every file has a completeness marker
  (`<copy>.mtkprof-complete`); the session, the job, the CLI line and the desktop (badge *ssh · copy*, popover
  line, *Try the host again*, a restored workspace with the host away) say so; a set with a file without a complete
  copy fails and names it; copies from before have no marker. (2) the remote picker and the Connections listing
  show From, To, Traced, Sessions and the file facts of each `.trc` file, read from its first and last 64 KiB
  (`POST /engine/connections/{id}/peek`, `peek.Capped`, ranged `Fetch` in both transports, `partial` on the
  summary), only for the rows in view and the ticked ones. Open: PX slave traces are not found for a remote
  coordinator (name each); two `mtkprof` processes copying one file are not coordinated; a remote file replaced by
  another of the same size is not noticed (resume compares sizes); re-registration after an engine restart has a
  unit test only; Follow tabs and tabs opened from a Fetch job still show the cache path; the copies under
  `remote/` are never removed and are outside the cache limit (REMOTE § Remote inputs, "Lifetime of the copies");
  on dbmint (2026-12-21) the peek route read six files of the trace directory (4,308 `.trc`), among them the
  2.35 GB demo batch, in 2.7 s (system ssh, Linux `dd`) and 3.6 s (lib): the summaries are equal field by field
  but for `modified`, which the system ssh's listing gives to the minute, and the CLI read
  a marked copy for a name that does not resolve (both transports; a truncated copy and an unmarked one failed);
  the desktop side of both ran against the in-process server only, and no AIX or Solaris `dd` was run; the peek's sort and filter are
  on the listing's fields only (a deliberate limit, DESIGN); a cancelled or failed open leaves no marker, so its
  partial copy is never read offline (the explicit *Fetch* keeps its copies elsewhere, `remote/<connection>/`, and
  writes no marker).
  Third round (2026-12-21, three rough spots; REMOTE § Security stance "One login per connection", § Remote inputs,
  DESIGN § Remote inputs/Compressed traces): (1) a file inside a remote archive is refused clearly
  (`remote.StatInput`, the CLI's and the engine's message with the commands that work); the host decides (a real
  directory named `x.zip` is not refused). (2) compressed files from a host, see Compressed traces above.
  (3) one authentication per connection for concurrent first uses: `internal/remote/sshconn` has a login gate (the
  first operation logs in, the others wait; a failure is shared once, the next operation logs in again; afterwards
  operations run concurrently), `sshlib.Client.Connect`, and `sshcli.Answerer` remembers a cancelled or failed
  prompt for one run of ssh. The cause was not the peek of three files (one first use already asked once): it was
  concurrent first operations on the system ssh (four parallel `ls` gave four host-key and four password prompts
  before a master existed), a cancelled prompt asked again by every waiter (3 on lib, 9 on cli), and a wrong
  password tried by every request (9). The tests are in `internal/engine/prompt_once_test.go` and
  `internal/remote/sshconn/login_test.go` (each fails with the gate disabled). Not covered: a second login after
  the cli master expires (ControlPersist 60 s) or a lib redial with a one-time password; the cli's cancelled
  prompt comes out as 502 `remote` (message says cancelled), lib's as 409 `cancelled`. Driven in dev browser mode
  against the in-process server with `transport: lib` only: one host-key and one password prompt when the
  picker's listing and peeks start together; the packaged app, native dialogs, a real host and the cli transport
  in the desktop flow were not driven. **macOS: OpenSSH reads `~` from the password database, not `$HOME`, so a
  test or run that uses the system ssh writes to the real `~/.ssh/known_hosts` whatever `HOME` is** (my cli tests
  did, 57 to 89 lines, until `privateSSH` in `prompt_once_test.go` put a wrapper `ssh` first on the PATH with
  `-F /dev/null` and a private `UserKnownHostsFile`; the 32 test entries were removed). Use `transport: lib` or
  that wrapper for any engine run against a test host.
  Listing by command (2026-12-21; REMOTE § Listing a directory): the slow SFTP listing of the lab's trace directory
  (16 s with `sftp`, 19 s through the engine when first seen; 7.7-9.7 s through the engine with the unmodified
  build when measured again, for a reason not found) is gone. Both transports run one `ls` on the host (GNU flags with
  `--time-style=+%s`, else POSIX `ls -ln`, else the old SFTP code), one script and one parser in `internal/remote`
  (`lscmd.go`), each transport only runs the command. Measured on dbmint through `GET .../ls` (8,376 entries): cli
  8.4 s -> 0.4 s, lib 7.7 s -> 0.4 s once logged in (9.7 -> 1.9 s and 8.9 -> 1.7 s with the login); `/bin` and `/etc`
  1.1-1.7 s -> 0.25 s. A missing or unreadable directory, an unreachable host and a refused login are not sent on to
  SFTP and read as before. Costs: a command is 0.23 s on that host, an SFTP stat on a warm lib connection 0.09 s, so a
  single file or a missing directory on lib is 0.15 s slower; lib entries come in name order, not the server's;
  times are UTC, seconds on a GNU `ls`, minutes (days past six months) on a POSIX one (the cli's SFTP times were
  client-zone minutes). No stored value compares a listing time (`RemoteModified` is only written). Names with a
  newline send that directory through SFTP (a count that disagrees is run once more first, for a busy directory). Not run: AIX, Solaris, HP-UX, a Windows OpenSSH server (REMOTE "Open").
  The cli transport cannot be used by an account that may not run commands at all, for its login test is a command
  (older than this work). `MTKPROF_REMOTE_LS=sftp|posix` forces a variant. Found on the way: `sshcli.limitBuffer`
  never enforced its limit (fixed). Tests: `internal/remote/lscmd_test.go`, `sshlib/ls_test.go`,
  `sshcli/ls_cmd_test.go` (real OpenSSH, private known_hosts), `internal/engine/listing_cmd_test.go`.
  Electron check (2026-12-21, `e92c2dd`, the app run from source with Playwright, private profiles, dbmint): add a
  connection, list the trace directory (8,380 rows in about 2.5 s; filter and sort under 1 s), open from the picker, a
  `user@host:/path` line in the paths box, quit and restore: all pass on the system ssh and on lib, no errors in the
  logs. lib copied the 10.4 MB trace in 31 s, the system ssh in 2.3 s: the host's SFTP is slow for reads too (plain
  `sftp get` 10 s for 6.4 MB, `ssh cat` 2.7 s). `auto` takes the system ssh. Not driven: an installed app, native
  dialogs, password and host-key cards against a real host.
  Older than this work (fails the same at `c786575`): `go test -race` on the askpass tests (`TestAskpassCommand`,
  sshcli `TestAskpassRoundTrip`: `FakePrompter` written by the test while read).
- **2026-12-07 round** (released in v0.10.0; owner's notes, five parallel worktrees merged to `main`):
  - *Overview* on one grid (DESIGN § Overview): the masthead, the response-time bar, the timeline and the statement bars
    share the lanes' label column and plot column; one shade per event everywhere (`data/eventshades.ts`); the
    whole-trace strip moved into the Timeline (it is a clock, the bar is not). A trace without a file header no longer
    crashes the masthead. Fixed after the round (branch of the fix round, DESIGN § Overview): axis tick labels that ran
    into the end label are left out at every width (`fitTicks`), segment labels take white or dark ink by the fill's
    contrast in both themes (`labelInk`, `data/ink.ts`), a share over 100 % (window) draws a bar cut at the column's end
    with an axis break.
  - *Statement marks* (DESIGN § Statement marks): pin and colour statements; pinned first in Statements and the picker,
    coloured lines in the Trace view (highlight set, line map, `m`/`M`); kept with the notes (desktop, export v1 +
    optional `marks`) or in localStorage (CLI page). Fixed after the round: Esc in the colour menu from the popover
    closes only the menu (popups stack, `popoverStack.ts`); the assistant gets the marks with the notes (`marks` on the
    conversation and message requests, listed by the `notes` tool), and so does `mtkprof mcp` in desktop bridge mode;
    the standalone MCP server has neither notes nor marks (MCP.md). Open: a second tab on the same trace does not update
    live; the brief (*Copy brief*) does not list marks.
  - *Built-in plan visualizer* (DESIGN § Plans, ARCHITECTURE): the viz's single-file build ships gzipped in
    `internal/planviz` (+684 KB), served at `/planviz/` by serve and the engine; desktop Settings → Plan visualizer
    (Built-in in an app window at `mtkprof://planviz` / Hosted / Custom), applied at once; Copy link; per-target link
    limits, every failure said with Copy JSON. Open items under § Smaller gaps.
  - *Desktop*: dialogs remember their folder (`electron/dialogdirs.ts`, `dialog-dirs.json`); the *Make a 10046 trace*
    page reviewed (one Copy per step, new cards, lab-checked on 19.27; RAC and JDBC notes from the documentation).
  - *Demo* (`docs/DEMO.md`): `run_gen.sh demo_pool` (300 small files) and `demo_batch` (one 2.35 GB trace), measured.
    The fresh open of the 2.35 GB file peaked at 2.8 GB RSS (the 2 GB file measured before: 146 MB): the builder's
    queue of recursive calls waiting for their parent, 56 bytes a call in a growing slice, and the batch's one PL/SQL
    block holds all 15.4M calls until it ends (the 2 GB file was big_loop ×17: 17 blocks of 0.6M). Now varint-encoded,
    ~7 bytes a call (`model.childQueue`, ARCHITECTURE § Aggregation-only mode): engine fresh open 0.22 GB,
    `-aggregate` 0.20 GB, outputs and cache files byte-identical; no default memory limit (measured, DESIGN § Inputs).
  - *Method R comparison* (`docs/COMPARE-METHOD-R.md`): the gaps worth closing, first the user-experience
    segmentation (islands) and an mrskew-like `where` over the pivot.
- **User experiences** (released in v0.10.1; DESIGN § User experiences, Method R gap 1): every session cut
  into experiences at client think time (`-think`, default 1 s): report section USER EXPERIENCES, `-experience ID`
  as a scope for report, brief and pivot, `/api/experiences` (serve `-spill`, engine; additive), a strip on the
  Overview lanes and in the Timeline (a click scopes the app), a list in Sessions. Real fixture
  `19c/think_time.trc` (`run_gen.sh think_time`): four experiences at 1 s, seven at 100 ms. Next from the
  comparison: an mrskew-like `where` over the pivot.
- **In-place updates** (2026-11-26, released in v0.10.0; DESIGN § Desktop app, desktop/README.md § Updates): the
  Electron app installs updates itself from the release's signed `latest.json` (the Tauri feed and key,
  `desktop/scripts/update-feed.mjs`, was `tauri-bridge.mjs`), verified in the main process
  (`electron/updatesig.ts`: minisign, BLAKE2b-512 from `@noble/hashes`, file name and version signed).
  Verified on macOS arm64: this code built as 0.9.0 in a scratch folder downloaded the real v0.9.1 from
  GitHub, verified it, swapped the bundle and relaunched into 0.9.1 with the test profile (`codesign
  --verify --deep --strict` passes), driven from the main process (`MTKPROF_SMOKE_UPDATE=install`) and
  through the page's own button path (`=page`); the next start removes the leftovers. It found an old
  bug: `will-quit` dropped the quit when the engine was already stopped (the app stayed open); fixed.
  Not tried: an install in `/Applications` that came from a browser-downloaded DMG (quarantine, macOS's
  App Management; the first real update is that test, a refusal shows the release link), the AppImage,
  the `.deb` (`pkexec`), Windows (its feed entry `windows-x86_64-electron` only with `update-feed.mjs
  --with-windows`; the NSIS flags `--updated /S --force-run` follow electron-updater, not checked in the
  NSIS sources), the x64 Mac. Installs of v0.9.1
  and older offer *Download* once more; the first release with this code updates itself from then on.
- **2026-11-08 desktop review round** (`docs/REVIEW-DESKTOP-PERFORMANCE-UX-2026-11-08.md`): 14 findings on
  transitions, work preservation, opening, prompts, keyboard and the Cut view, all fixed on `main` after v0.6.0 in one
  multi-agent run (five parallel worktrees, reviewed, merged); the tracking table there has the evidence per finding,
  DESIGN § Transitions and § Cut the decisions. Released in **v0.7.0**.
- **Electron shell, v0.7.0** (2026-11-09; DESIGN § Desktop app; the last Tauri commit is tag `tauri-final`):
  `desktop/src-tauri` (Rust) replaced by `desktop/electron/` (TypeScript main process, preload bridge
  `window.mtkprof`, esbuild), packaged by electron-builder (`electron-builder.yml`); the UI reaches the shell
  only through `src/shell.ts`. Hardened after two reviews of the shell (least-privilege file access, fuses,
  permission handlers, CSP, checked engine options; the engine's cache cleanup deletes only its own names).
  Tauri installs (v0.6.0) move over through their own updater: `scripts/update-feed.mjs` signs the Electron
  builds with the old key and writes `latest.json` (desktop/README.md § Updates); Windows is left out of it
  (`--with-windows`) until tried there. Verified on 2026-11-09:
  - CI (`desktop/scripts/ci-local.sh --arm64` and the Linux/Windows legs, root `scripts/ci-local.sh --strict`):
    checks, the arm64 DMG and its smoke, the Linux `.deb`/AppImage and their smoke in Docker, the NSIS build.
  - The bridge end to end on macOS arm64: a Tauri 0.6.0 build with a local feed installed the signed 0.7.0
    Electron app, relaunched it, and it ran. The `.deb` upgrade from the Tauri 0.6.0 package in Docker
    (one package `mtkprof`, `/usr/bin/mtkprof-desktop` now the Electron app, the old engine gone; it starts).
  - A copy of a real profile: tabs, settings, theme, the team-file record and the index cache (cache hits).
  - By hand on macOS (driven through the accessibility API, test profile): `open -a` / Finder open of a
    `.trc`, Cmd+W, window size restore, the open and save panels, a streamed report save, *Open standalone
    HTML*, *Check now*, the releases page, a drag from Finder.
  - Linux x64 natively on Oracle Linux 9 (dbmint, `~oracle/mtkprof-electron`, no root: Node, the GUI
    libraries and Xvfb unpacked from RPMs into `~/.local/sysroot`, env in `~/.mtkprof-env`): built, smoke
    passes. The Tauri shell cannot run there (OL9 has only WebKitGTK 4.0; the Tauri AppImage needs glibc 2.35).
  Not tried: Windows at all (install, the Tauri-removing `build/installer.nsh`, safeStorage/DPAPI, second
  instance argv), the x64 DMG on Intel hardware, the AppImage swap by the Tauri updater on Linux (the
  package-level upgrade was). Installers are ~100-125 MB (Tauri: ~12 MB). `MTKPROF_PROFILE=<dir>` (with
  `MTKPROF_SMOKE=1` for a packaged app) gives a run its own data, cache and logs: never launch a packaged
  build without it on a machine where someone uses the app (a second launch hands its argv to the running
  instance as files to open).
- **Folder picker** (2026-11-08, DESIGN § Opening a folder): a folder no longer opens all its traces;
  the desktop lists them with a quick peek (`internal/peek`, `POST /engine/files`, `POST /engine/peek`)
  and opens what the user picks. Cutting from the picker before loading (for very large files) is the
  agreed next step, not started. With it: the 11g marker fix (`*** SESSION ID:(15.1335) 2013-05-10
  07:26:55.095` kept the time in the value) and `CacheIndexFormat` 7. Released in **v0.7.0**.
- **The 10053 reader** (2026-11-11; DESIGN § The 10053 reader, `docs/PLAN-10053.md`, ARCHITECTURE § The 10053 reader,
  DESKTOP § The 10053 view; format `docs/trace-format-10053.md`; mock-up `docs/mockups/10053-reader/`). Optimizer
  (event 10053) traces are an input: a file of dumps and no 10046 record opens in a tab of its own with the 10053
  view (outline in file order, Formatted | Raw text, landmarks, folds, costing runs, SQL versions with a diff, the
  plan, a sourced guide, search, line map, notes and bookmarks); the CLI prints a text digest (`report`) and writes
  the standalone HTML (`html`); a statement of a 10046 tab and a dump of the same sql_id jump to each other. It
  computes nothing from the costs (the Search map, below, plots its printed costs). 19c is tested (ten lab scenarios and an interleaved file, `testdata/opt/19c`,
  `testdata/traces/19c/opt_interleaved.*`); another version opens best effort. An interleaved file (10046 and 10053
  in one session) still opens as a 10046 trace, with a note (since the dump reader it can also be opened as
  10053 on request, below). The scan (`internal/opt`) reads ~290 MB/s (Apple M4) in 24 MB for a
  two-million-line dump; snapshots pin its output. Released in **v0.8.0**
  (`docs/releases/v0.8.0.md`). Cache format 8 (`engine.CacheIndexFormat`, `model.PersistVersion`
  3): a session cached before holds unknown-line counts for a file with dumps.
- **SQL heat and Search map** (2026-11-19; DESIGN § SQL heat, § Search map, ARCHITECTURE § SQL heat, § The Search
  map, DESKTOP § Row flow, § The 10053 view; concepts 3 and 4 of `docs/viz-concepts/round3/`, kept local). SQL heat:
  a third plan view, the statement's text tinted by its plan lines' share of self time, with how much of the covered
  execution the plan accounts for and recursive SQL outside the plan as a share of its own (lib only). Search map: a
  panel of the 10053 view drawing one costing run's join-order search from the costs the trace prints (model fields
  `ref`, `accCost`, `stepCost`, `posCosts`, `finalCost`; no cache format change). Released in **v0.9.0**.
- **Plan replay** (2026-11-18; DESIGN § Plan replay, `docs/PLAN-REPLAY.md`, ARCHITECTURE § Plan replay, DESKTOP §
  Replay; prototype `docs/viz-concepts/plan-replay/`): a third mode of a picked execution, `Binds | Dialogue | Replay`,
  plays the execution back on its STAT plan (lines lit by their waits and CPU, rows as dots, the blocks touched as
  grids, fetches to the client, lanes with chapters and a scrub). Lib only, no engine work (`executions/trace` + the
  plan dump); one session (PX later). Verified on io_waits (stmt 22 hash join, stmt 21 sort) and opt_interleaved (cached
  adaptive plan) in the CLI's serve UI and the desktop's dev browser mode. Released in **v0.8.0**.
- **The dump reader** (2026-11-17 to 18; DESIGN § Diagnostic dumps, `docs/PLAN-DIAG.md` with the dated log of the build,
  ARCHITECTURE § The dump reader, DESKTOP § The dump reader; format `docs/trace-format-diag.md`; mock-up
  `docs/mockups/diag-reader/`). The diagnostic dumps Oracle writes to trace files are a third input, a best-effort
  add-on beside 10046 and 10053: the parser finds nine kinds of section (heap, PGA summary and detail, the diagnostic
  dump of an errorstack, process state, system state, hang analysis, deadlock graph, incident) and counts their lines
  as `diagnostic`; a file of dumps only opens in a *dump* tab with the dump reader (outline on demand, paged text,
  search, line map, folds, a sourced guide, notes and bookmarks) and a computed reading for every kind (a heap's sums
  checked against the totals the dump prints, and against `heapdump_analyzer`; the PGA tables; the call stack; the process; the system state's process table and blocker tree; the hang chains; the
  deadlock cycle); the CLI prints a text digest and writes the standalone HTML; the session option `view` (`-view`)
  opens a file another way (a 10046 trace with an errorstack in the dump reader, an interleaved file as 10053); a
  statement or session of a 10046 tab and a dump that names it jump to each other (desktop). 19c is tested (15 lab
  fixtures in `testdata/diag/19c`, `testdata/traces/19c/diag_in_10046.*` with tkprof output). Released in **v0.9.0**
  (`docs/releases/v0.9.0.md`). Cache
  format 9 (`engine.CacheIndexFormat`, `model.PersistVersion` 4): a session cached before holds unknown-line counts
  for a file with sections.
- Website `site/` is published on GitHub Pages (https://davidbudac.github.io/modern-tkprof/) with
  `scripts/publish-site.sh`; last published 2026-12-23: it describes v0.12.0; nothing is listed as the next release (`site/README.md`
  § Content says how to add that section again). Ask before publishing again.
- The plan visualizer (`~/claude_projects/ora_explain_plan_viz`) is pushed, `@davidbudac/ora-plan-core`
  included; mtkprof vendors the built package in `web/vendor/ora-plan-core` (`web/scripts/sync-core.sh`).

| Area | Location | Status |
|---|---|---|
| Streaming 10046 parser (every 19c line kind; 21c, 23ai) | `internal/trace` | 0 unknown lines on all fixtures |
| Compressed inputs | `internal/unpack` | unit tests; `internal/engine/unpack_test.go`, `cmd/mtkprof/unpack_test.go` |
| Dimensional model (statements, cursors, call hierarchy with self time, waits, binds, plans, contexts, wall clock); trace sets, chains, PX slaves | `internal/model` | unit tests |
| Aggregations, findings (configurable thresholds), pivot, compare, IO map | `internal/analyze` | unit tests on fixtures |
| tkprof parity | `internal/golden` | passes on every fixture with a tkprof output (34 in 19c, 19 in 21c, 19 in 23ai) |
| Text report, JSON document (format 3, packed columns), CSV export, plan JSON, ref bundle + DBMS_XPLAN overlay | `internal/report`, `internal/ref` | done |
| CLI: `report`, `pivot`, `html`, `serve` (`-slice`, `-spill`), `json`, `export`, `lint`, `plan`, `refscript`, `compare`, `findings-config`, `fetch`, `follow`, `trace`, `ref -db`, `open`, `mcp`, `engine` (+ `engine cache`) | `cmd/mtkprof` | done |
| Engine: sessions, jobs, SSE, prompts, persistent index cache, remote (ssh, Oracle), live follow, OpenAPI contract | `internal/engine`, `internal/remote`, `api/engine.openapi.yaml` | protocol 1; contract test |
| UI: Overview, Statements (Row flow, SQL heat, Dialogue, Replay, Execution Loom), Trace/Lines (raw and formatted), Waits, I/O map, Timeline, Sessions, Pivot, Compare; shell module; motion | `web/src/lib`, `web/src/app` → `internal/ui/dist/index.html` | `pnpm --filter mtkprof-web test` |
| Desktop: tabs, settings, connections, notes and bookmarks, library, reports, assistant, open requests, file associations | `desktop/` | `pnpm typecheck`, `pnpm test` |
| 10053 reader: dump tracking in the parser, `opt` scan and model (outline, landmarks, folds, runs, SQL versions, plan, digest), the 10053 view and its guide, peek kind, set exclusion, the Search map | `internal/trace/dump.go`, `internal/opt`, `internal/peek`, `internal/model/optdump.go`, `web/src/lib/views/opt`, `web/src/lib/data/opt*.ts` | snapshot, parity, prefix and mutation tests (`go test ./internal/opt`); `pnpm --filter mtkprof-web test`; harness `web/dev/opt.html` |
| Dump reader: sections in the parser, `diag` scan and model (outline on demand, paths, folds, marks), the readings (heap, PGA, call stack, process, system state, hang, deadlock), digest, `view` option, the reader and its readings, dump tab, picker filter, dump / 10046 marks | `internal/trace/section.go`, `internal/diag`, `internal/model/{sections,view}.go`, `internal/slice/diag.go`, `web/src/lib/views/diag`, `web/src/lib/data/diag*.ts` | snapshot, totals, `heapdump_analyzer`, invariant, prefix and mutation tests (`go test ./internal/diag`); guard rails in `internal/trace`, `internal/golden`; `pnpm --filter mtkprof-web test`; harness `web/dev/diag.html` |
| Fixtures: 19.27, 21c XE, 23ai Free + tkprof output + generators; the 10053 ones in `testdata/opt/19c`, the diagnostic dumps in `testdata/diag/19c` | `testdata/` | real traces only |
| CI and releases (no GitHub Actions, by decision) | `scripts/ci-local.sh`, `scripts/release-local.sh`, `desktop/scripts/{ci-local,release-local}.sh` | `ci-local.sh --strict` passes |

## Build, test, run

```
export PATH=$HOME/.local/go/bin:$PATH GOTOOLCHAIN=auto   # Go 1.27; /usr/local/go/bin on the Macs
make build                                  # bin/mtkprof
make test                                   # go test ./... (unit + golden) and the web tests
make web                                    # builds web/ and copies the single-file UI into internal/ui/dist
scripts/ci-local.sh                         # the whole CI (--strict, --no-release, --no-desktop)
./bin/mtkprof report testdata/traces/19c/plsql_recursive.trc | less
./bin/mtkprof html   testdata/traces/19c/io_waits.trc -o /tmp/io.html
./bin/mtkprof serve  testdata/traces/19c/io_waits.trc            # http://127.0.0.1:8046/
pnpm -r typecheck                                                 # before committing UI changes (lib + desktop)
```

After any change under `web/src`, run `make web` and rebuild Go, otherwise the binary serves the old UI. The
built `internal/ui/dist/index.html` is committed so `go build` alone works. Desktop: the `verify-mtkprof`
skill (dev browser mode, screenshots); `pnpm build:engine` in `desktop/` rebuilds the sidecar.

### Run the engine by hand

```
export MTKPROF_TOKEN=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')   # 48 hex chars; 32+ bytes required
./bin/mtkprof engine -cache /tmp/mtk-cache -detach > /tmp/engine.out &         # without -detach it exits when stdin closes
cat /tmp/engine.out                                                            # {"ready":true,"addr":"127.0.0.1:PORT","version":"…","protocol":1}
H="Authorization: Bearer $MTKPROF_TOKEN"; A=127.0.0.1:PORT
curl -s -XPOST -H "$H" -d '{"paths":["/abs/path/trace.trc"]}' http://$A/engine/sessions   # 202 {session, job}
curl -sN -H "$H" http://$A/engine/events                  # SSE: job (phase, done/total), session, prompt, log
curl -s  -H "$H" http://$A/engine/sessions                # state opening → ready; hit=true when it came from the cache
curl -s  -H "$H" http://$A/s/SESSION_ID/api/doc | head -c 300      # the document (format 3, slice: true)
curl -s  -H "$H" "http://$A/s/SESSION_ID/api/pivot?fact=waits&by=event,stmt"
curl -s  -H "$H" http://$A/engine/cache                   # entries, bytes, cap
curl -s  -XDELETE -H "$H" http://$A/engine/sessions/SESSION_ID    # closes; the cache entry stays
curl -s  -XDELETE -H "$H" http://$A/engine/jobs/JOB_ID            # cancel a running open
./bin/mtkprof engine cache ls -cache /tmp/mtk-cache               # also rm <identity-prefix>, wipe
```

Stop it with SIGTERM to the pid found by port. The per-session endpoints and parameters are those of
`serve -spill`; the schema is `api/engine.openapi.yaml`. Live sessions: `options.follow`, state `live`, `rev`
per snapshot, `api/doc?rev=` long poll (ARCHITECTURE § Engine mode).

## Things that are easy to get wrong

- **tkprof prints exclusive numbers.** Parent calls include their recursive children in `c/e/p/cr/cu`; the
  model keeps both (`E` and `SelfE`, etc.). The golden test compares the *self* columns. Response-time
  rankings in the UI use inclusive elapsed plus idle time between the statement's calls.
- **In-call waits belong to the call whatever their class** (`WaitEla`); `IdleEla`/`IdleUs`/profile idle are
  between-call waits only (a `PL/SQL lock timer` inside a call is not idle time twice).
- **Response time of a scope** is the sum over its sessions of each session's span (attached PX slaves out),
  not the wall clock (`analyze.ResponseOf`, `data/response.ts`).
- **Cursor adoption.** Calls for a cursor number that was never parsed in the file are attributed to the first
  statement later parsed under that number (tkprof's rule), flagged `Cursor.Assumed`. Split traces (`TRACE
  CONTINUED FROM FILE`) are partly excluded from the golden check for this reason (`internal/golden/golden_test.go`).
- **`END OF STMT` inside SQL text** is real (`nasty_sql.trc`); the parser only accepts the terminator once at
  least `len-4` bytes were read (in a CRLF file the stripped `\r` count too). `PARSE ERROR` text has no terminator; it ends after `len+1` bytes or at the
  next trace line.
- **Waits on cursor #0 after `XCTEND`** (log file sync) belong to the commit; the builder routes them to the
  last XCTEND until the next call.
- **`tim=0` is no time** (`timed_statistics=false`): such rows have no clock and are skipped by the Lines
  clock, Δ, gaps and fold threshold.
- **Version quirks**: 23ai writes `obj#=4294967295` where 19c writes `-1` (read as -1); `control file *`
  waits have a `file#` p1 that is not a datafile (`Event.IsFileP1` skips them).
- **Wait classes** come from `internal/ref/data/event_name_19c.csv` (a real `v$event_name` export); idle
  detection uses the `Idle` class.
- **Cache formats**: a persisted struct change bumps its version and `engine.CacheIndexFormat` (now 12; 10 to 12 are the 2026-11-26 model fixes under Open: commit parents, CRLF statement texts, whole STAT dumps
  with `model.PersistVersion` 5; 9 was the
  line kind `diagnostic` and the section ranges of a file in `FileEntry.Sections`, `model.PersistVersion` 4; 8 was the
  line kind `optimizer` and `FileEntry.Dumps`); see CLAUDE.md.
- **An engine session's model has no waits** (aggregation-only): anything that needs the waits' obj# or file#
  reads `Model.WaitRefIDs` (the accumulator keeps them since 2026-11-08), not `m.Waits`.
- **A dump can precede its statement's `PARSING IN CURSOR`.** In an interleaved file a statement with binds has
  `PARSING IN CURSOR`, `PARSE`, then the dump, then `EXEC` (the optimization is deferred to the first execution, for
  bind peeking); one without binds has the dump first, then `PARSING IN CURSOR` and `PARSE`. Join a dump to a
  statement by sql_id, never by position.
- **10046 records inside a dump.** The optimizer's dictionary lookups are complete `dep=1` records between its lines.
  The parser keeps their kind (and tkprof parity holds); the `opt` scan marks them `skip` and keeps them out of the
  outline, landmarks, facts and digest. The two detectors (`trace.optTracker`, `opt.scanner.recordStage`) are
  written twice and must agree on what a record is (`TestInterleaved`, `TestPeekKind`).
- **The `Bind Info` block looks like a `BINDS` body** (`Bind#0`, `oacdty=`, `value=`). Only a real `BINDS #` header
  opens the parser's bind state, so these stay optimizer lines; `value=` lines under `Bind Info` and `Peeked Binds`
  are what redaction acts on (`Dump.BindLines`).
- **The 10053 outline is in file order**, so the runs of one query block are not adjacent (a block is costed once per
  iteration that holds it, nine times in `opt_subq_binds`); the *Runs* mode lists them alone. Nested cost-based
  searches (JPPD in CVM) put the inner runs in the outer iteration's `RunIDs` too.
- **`plan_hash` of other_xml is the 10046 `plh`; the dump header's `plan_hash_value` is not.** `DumpInfo.PlanHash`
  is the first; the header's (`plan_hash_value=-1817478388(93ab7b0c)`) is another hash and is not the `plh` of the
  EXEC line (checked on the two statements of `opt_interleaved`).
- **A regenerated 10053 fixture has new sql_ids** (every scenario tags its statement with a time stamp so it is hard
  parsed on every run): the snapshots then change and need `go test ./internal/opt -run Snapshot -update` and a read
  of the diff. `docs/mockups/10053-reader/data/two.trc` is a separate copy the parity test reads; it does not
  change.
- **`peek.Summary.SQLTrace` is a 10046 property** (a line with `tim=`); a 10053-only file has it false and
  `Kind` `"10053"` (a file of diagnostic dumps `"diag"`). Anything that filters on `SQLTrace` (the folder picker's *Show* filter) must
  look at `Kind` too.
- **A diagnostic dump has no end line.** An errorstack's dump (`dbkedDefDump(): Starting …`), a PGA summary, a deadlock
  graph and an incident run to the next line a primary format owns (a 10046 record, the 21-`=` separator, an optimizer
  dump) or to the end of the file. Inside a 10046 trace that is the next 10046 record; seen on one fixture only
  (`diag_in_10046`).
- **A process state does have an end line**: `END OF PROCESS STATE`, in 19.27 too (the first reading of the lab files
  missed it). A system state ends at `END OF SYSTEM STATE`, a hang analysis at `END OF HANG ANALYSIS` (and its `HANG
  ANALYSIS DUMPS:` block's end when one follows).
- **The `*` rules between heaps are shared.** A run of heaps (a level with sub-heaps, `heapdump`) is partitioned at its
  rules: the rule above a `HEAP DUMP` line is the first line of that heap, the glue after a heap's end belongs to the
  heap before. One section per `HEAP DUMP`.
- **A section absorbs the starts inside it.** The process state and heap dumps inside an errorstack are parts of the
  errorstack's section (and nodes nested in it); only heap dumps are split. A reading is therefore addressed by node,
  not by section number.
- **The peek does not look for sections in a 10046 or 10053 file**: it stops at the first record or optimizer dump
  (searching on halved its speed). `peek.Summary.Sections` is set for diag-only files; a 10046 trace's sections come
  from the parse.
- **The document member is `dump`, not `diag`**: `doc.diag` is the parser's diagnostics (and the code says `diag` for
  diagnostic dumps because "dump" names a 10053 dump in `trace.Dump`, `opt.Dump`, `api/opt/dump`; the UI says "dump").
- **A hang analysis's `current sql_id` is not a hash value and not a sql_id**: it is the high 32 bits of the sql_id's
  64-bit number (bytes 9 to 12 of `FullHashValue`); the 10046 `hv=` is the low 32 bits. `HangSession.sqlIdHigh`,
  `diag.SQLIDParts`, `TestHangSqlIDHigh`.
- **`psql:` of a session object is the previous statement**, `sql:` the address of the current one's library handle;
  its sql_id is read from the library object lock the session holds on that handle. A system state of level 1 prints
  no library locks, so there a statement is an address.
- **The summary and the bodies of a system state are written at different moments**: a process can wait for another
  event in its body than in the summary (`bodyEvent`); the blocker tree is built from both kinds of blocker line.
- **Idle in a system state** is the event's class in `internal/ref/data/event_name_19c.csv`, or no session; an event
  the reference does not know is not idle.
- **Harness quirks** (Claude Code / T3): `cd` at the start of a Bash call is unreliable, use absolute paths;
  `pkill -f`/`pgrep -f` match the wrapper shell, find servers by port (`ss -ltnp | grep :8046`, `lsof -i` on
  macOS).
- **dbmint lab** (`~/.claude/skills/dbmint-oracle-test`): Oracle 19.27 in a VM, `ssh -p 2200 oracle@dbmint`,
  needs `dangerouslyDisableSandbox`. The VMs do not autostart after a host reboot (port 2200 reset); ask
  before starting them. SQL*Net at `dbmint:21521/pdb1.world`. Schema `MTK` in `PDB1`;
  `testdata/gen/run_gen.sh` regenerates the fixtures idempotently and runs tkprof on them (generator copy in
  `~/mtk_gen`; `docs/REMOTE.md` § Re-running the lab checks). Never run destructive SQL there.
- **Desktop Docker legs** leave the pnpm store in `/.pnpm-store/` (ignored, a cache; safe to delete).

## Measured budgets

| | target | measured |
|---|---|---|
| reopen a cached trace | 2 GB < 2 s | 2 GB: 0.25 s reopen, 13 s fresh open, 146 MB peak RSS (REMOTE.md); `big_loop.trc` (118 MB): 32 ms |
| engine RSS idle | < 300 MB with 2 GB open | 27 MB after a hit on `big_loop.trc` |
| pivot on 1 GB | ≤ 300 ms | 290 ms (spill) |
| `api/lines` page (2000 lines) | < 20 ms | ~2 ms fetch + 1 ms parse on `big_loop.trc` |
| literal search | 2 GB < 5 s | whole `big_loop.trc` 92 ms |
| I/O map routes (spill) | the order of `io/map` | `nbstest3` (284 MB, 386 k block waits) / `testcdb` (161 MB, 319 k): `io/map` 29 / 27 ms, `+reads=1` 42 / 32 ms, `io/hot` 90 / 63 ms, `io/density` 300 × 80 55 / 50 ms (`MTK_BIG=1 MTK_BIG_DIR=… go test ./internal/slice -run IOBig -v`); over HTTP from the engine binary, nbstest3 reopened from the cache: 30 / 88 / 74 ms, engine RSS 46 MB before and 52 MB after five I/O queries |
| hot-block counting, bounded | idle RSS < 300 MB | generated (`MTK_SCALE=1 go test ./internal/analyze -run IOHotScale -v`): 214 M block reads over 214 M distinct blocks 0.4 s, 98 MB peak heap, exact; 4 M scattered reads over 1.4 M blocks (prunes) 1.5 s, 85 MB, the hot blocks exact |
| follow latency | < 2 s | dbmint 149 ms (cli) / 501 ms (lib) |
| SSH fetch | line speed, resume | 117.7 MB in 0.97 s (gzip), resume correct |
| ADR (db) fetch | | 0.39 to ~1 MB/s |
| minimap / Timeline pan, zoom; Lines LRU on 2 GB | 60 fps on WebView2 | **not measured** on WebView2, WKWebView or WebKitGTK |
| dump reader: diag scan | ≥ 200 MB/s (`TestThroughput`) | 1.0 to 2.1 GB/s on every fixture incl. the 32.7 MB shared pool dump, 0.3 MB allocated (Apple M4); with the marks 1.3 to 1.9 GB/s |
| dump reader: memory held by the scan | < 64 MB for a 2 GB file | 0.3 MB allocated on the fixtures; no 2 GB dump file to measure |
| dump reader: children of a 100,000-line node | < 50 ms | 2 ms; 28 ms for a 357,000-line node |
| dump reader: readings | | heap of 357,000 lines 43 ms, chunk lines of a 26,000-chunk comment 33 ms; call stack of 115,000 lines 13 ms; process state of 7,000 lines 1 ms; system state level 266 (83,000 lines) 16 ms, 40,000 synthetic processes (360,000 lines) 46 ms |
| dump reader: fresh open of a 1 GB system state | < 5 s | **not measured** (the largest system state is 83,000 lines, 4.9 MB) |
| 10046 parse of a trace without sections | within 2 % | 668-671 MB/s before and after the section tracker (`BenchmarkParseFile`, 1.2 GB) |
| engine fresh open of a call-dense trace (desktop: 8-16 GB laptops) | peak RSS independent of the call count | demo batch (DEMO.md: 2.35 GB, 15.4M calls under one PL/SQL block), this Linux box 2026-12-07: **2.84 GB → 0.22 GB** peak (`VmHWM`), 18-25 s → 15-20 s (busy shared machine), 80 → 71 MB after; `big_loop.trc` 165 → 63 MB; a wait-heavy file (`io_waits.trc` ×200, 318 MB, 1.9M waits) 61 MB before and after. What is left grows ~7 bytes per pending recursive call and 8 per execution (`els`) |
| `report -aggregate` | memory ~ statement count | demo batch **2.8 GB / 10.4 s → 0.20 GB / 8.5 s**; `big_loop.trc` 138 → 29 MB, 0.49 → 0.41 s; wait-heavy ×200 26 MB both |
| `report` (everything in memory) | ~2 GB per GB for this shape | demo batch 4.6-5.2 → 4.4-5.0 GB (varies with GC timing), 16 → 13.4 s; the rest is data: 15.4M calls × 168 B = 2.6 GB, 5.2M executions × 200 B = 1.0 GB (`AllExecutions`); `big_loop.trc` 224 → 206 MB |
| model build throughput (`BenchmarkBuildFile`, `MTK_BENCH_FILE`) | no regression | `big_loop.trc`: aggregate 256-264 → 300-309 MB/s (244 → 48 MB allocated per build), full 311-325 → 333-338 MB/s; parser alone (`BenchmarkParseFile`) 465-473 MB/s on big_loop and the demo batch, code unchanged |

CLI: 118 MB trace → text report 0.61 s / 220 MB RSS, HTML 12.7 MB in 0.78 s; 1 GB → HTML 7.3 s / 2.1 GB
(1.6 GB `-lowmem`); 10 GB → text report with `-aggregate` 32 s / 454 MB.

## Open

### Needs you (a decision or a machine)

- **Release**: bump the app version, tag, `scripts/release-local.sh <tag>`, then
  `desktop/scripts/release-local.sh <tag>` on the Mac (needs the updater key).
- **Updater on Windows and Linux**: v0.6.0 → next is the first real update there; the macOS install and
  relaunch were tested end to end against a local feed, Windows (NSIS passive) and Linux (AppImage, deb
  via pkexec) never (Windows was upgraded by hand on 2026-12-28, not by the updater). The same holds for the Electron app's own in-place install (2026-11-26): tried on
  macOS arm64 only. To try the AppImage: a build as an older version with `MTKPROF_SMOKE=1
  MTKPROF_PROFILE=… MTKPROF_SMOKE_UPDATE=install`; Windows: release with `--with-windows` once tried.
- **Windows 11** (first run 2026-12-28, see "Where things stand"): `ssh.exe` + `SSH_ASKPASS`, the OpenSSH agent pipe,
  native dialogs and the in-place update are still untried.
- **Installers** are built and smoke-tested as release binaries (v0.5.0: macOS arm64 and x64, Linux), never
  installed and launched; the macOS drag-to-Applications hand install is open.
- **Remote** (`docs/REMOTE.md` § Open): TCPS (dbmint has no TCPS listener; needs a wallet and a listener
  restart), the AIX/Solaris scripts.
- **Visualizer** has no LICENSE file. It shows "0ms" for µs-scale plans (its display rounds to ms).
- **The lab's ADR** holds five ORA-06544 incidents
  (48 to 53) from the stage 1 out-of-memory attempts (`diag_oom`): purge them or keep them, your call; `run_gen.sh
  diag_oom` writes another.
- **History**: the stray 32 MB `mtkprof` binary (removed in `a89bc12`) is still in the history of the now
  public repo; rewriting it means a force-push.

### Five more views (2026-12-31; DESIGN §§ Swarm, Client gaps, Lock queues, Cursor ledger, Object map; `docs/PLAN-VIEWS-2.md`)

Built 2026-12-30/31 for v0.13.0: **Swarm** (Statements, a statement's executions), **Client gaps**
(Sessions), **Lock queues** (Timeline *by lock*), **Cursor ledger** (Timeline *by cursor*), **Object map**
(Statements *Objects*). Four new GET endpoints (`/api/exec/swarm`, `/api/gaps`, `/api/locks/waits`,
`/api/cursors/lives`), protocol 1, no cache-format change; the Object map is lib only. Each has a Go analyzer and a
TS twin tested on one shared JSON case (`web/src/lib/data/testdata/*-case.json`). Commits and the differences from
the plan: PLAN-VIEWS-2 § 11. Each package was built by one agent in a worktree, read by an independent reviewer
(another model), and the findings fixed in a second commit.

- **Tested**: the acceptance numbers of PLAN-VIEWS-2 § 2 in Go and TS tests and in both shells (desktop dev mode and
  `mtkprof serve`, light and dark); `scripts/ci-local.sh --strict`. Not run: an installed app, a trace of several GB
  (the new endpoints scan the calls and waits once per request), a set on two clocks in a UI (unit tests only: no
  fixture has two).
- **The time window is whole µs** (`store.setWindow` floors the start and ceils the end): the engine rounded a dragged
  window outward and a document did not, so the two selected different rows. It applies to every view.
- **A chart disposed while it still paints** threw "Cannot read properties of null (reading '0')" in zrender's next
  animation frame (leaving the Timeline *by statement* on a set; older than these views). `Chart.tsx` ends the paint
  before `dispose()`.
- **Review findings not fixed**: Lock queues over the row limit keep the clock of the rows they have, not of all
  waits; a missing route (404) is asked once per tab, not again after an engine update; the Cursor ledger keeps cursor
  handles as numbers (a 64-bit handle above 2^53 would lose digits; the fixtures' are small) and sorts the local
  twin's lives in one array.
- **Seen on the way, not fixed** (reported by the implementing agents): the Sessions view's context table and *By module* roll-up (`Sessions.tsx` `time()`) use the
  document's first clock for every file of a set on several clocks (`basic_binds` + `bind_types`: 23:51 where 09:30
  is meant; Client gaps resolve the row's own clock); the local `executions()` (`derive.ts`) does not leave out attached PX
  slave contexts as the engine does; `mtkprof serve` logs a 404 for `/api/at?line=1` on load; the pressed *no SYS*
  button is hard to read on hover; the no-facts callouts say "open with `mtkprof serve -facts=false`" where `serve`
  alone is meant; `clockWallOffset` (`swarm.ts`) repeats `clockOffsetUs` (`sessionlanes.ts`) with a fallback.
- **Open** (per view in DESIGN, "Not done"): the Timeline's lane mode is not in the URL hash; no pivot dimension for
  locks or gaps; the call before a gap is looked for in the gap's context, not its session; the graph draws at most
  24 objects; no MCP tool for any of the five.

### Trace sets: clocks and the set check (2026-12-16; DESIGN § Inputs, ARCHITECTURE § Trace sets)

- **Single-offset callers.** `Model.WallOf(tim)` anchors every tim with the span's first offset; across tim clocks
  it is right only for the clock of the file holding the first tim. Its callers: the minimap and timeline buckets'
  `StartUs` (`analyze/accum.go`, `analyze/analyze.go`), `Experience.StartWallUs`, the pivot's wall dimensions
  (`analyze/pivot.go`, `cmd/mtkprof/pivot.go` window parsing), the brief's range, `cut/text.go`, the text report's
  `clock()` fallback; in the UI `doc.wallOf` (timeline axis, window labels, `traceInfo` of a window). A window is
  a tim range, so on a set with two clocks it selects different wall times in each. `CallWall`/`WaitWall` use the
  per-file anchors and are right. The FILES table, the Files panel and the set's wall span use per-file walls.
- **Aggregate and spill builds** take a statement's first and last wall (`StmtStats.FirstWallUs`, `LastWallUs`) while
  they parse, before stale stamps are corrected: a call in a stale stretch keeps the stale wall. Such a stretch
  holds only the lines before Oracle's next stamp (in the lab's PX slaves, one idle wait and no call).
- **Not caught:** a file whose only stamp is stale (no later stamp in its chain) keeps the stale offset and may
  land on a clock of its own. RAC: two nodes have two tim origins and become two clocks; aligning them (offsets
  of seconds from NTP) is deferred.

### Session lanes and the co-stall rule (2026-12-16/17; DESIGN § Session lanes)

- **Built:** the Timeline's "by session" lanes and, under them, the strip of sessions in a stalling stretch with the
  K line (`stats.stalls`, `internal/analyze/costall.go`; cache format 14: the aggregates hold the result). The lane
  mode is `timelineBy` in the store.
- **No co-stall finding:** ported to Go with the frozen gate, it failed the second pre-registered run
  (`testdata/sets/lock_episodes_big`: recall 2 / 15; concept README § Second out-of-sample run). The null built by
  rotating the set's own stalls widens with every episode. The chance test still runs on each parse (its verdicts
  sit unused in `stats.stalls.found`); drop it if the cost shows on big sets. A next round needs another null and a
  new pre-registered run: the user's call.
- Validated against `validate.py` on every set (README § The Go rule; `validate.py --go` judges the Go result).
- The filter chip of a session selection counts contexts ("2 of 600 sessions" on the pool set of 300 sessions, two
  contexts each); the lanes count sessions.
- Lanes of a set on several tim clocks show one clock on its own range, but the bucket stays coarse: `api/timeline`
  buckets the whole span from its first tim (`MAX_BUCKETS` floor), and the span runs across both clocks' tims (two_boots:
  a 190 ms session in 2.2 s buckets). A range (`from`, `to`) on `api/timeline` would fix it, and the statement chart
  zoomed into a long trace. Otherwise: RAC alignment, an overlap picture in the folder picker,
  compare within a set and lock-holder matching stay deferred.

### SQL heat and Search map (2026-11-19)

- **SQL heat** leaves unparsed MODEL, PIVOT bodies, `AS OF` and hints that name indexes; joins on unqualified columns
  across several tables and views expanded into tables the text does not name stay "not placed". Not built from the
  concept: the hint underline and the data callouts (rows read, the TEMP spill). No component test (vitest runs
  `*.test.ts` only). Validated by hand on three private production statements (the concept's shares reproduced).
- **Search map**: the winner's last best-so-far cost differs from the printed final cost in 47 of 271 fixture runs
  (`opt_dml` dump 2 run 2, a MERGE source: 10.07 against 3,010.07; 45 runs of the licensed 11g/12c traces, where the
  final cost adds a sort after the search; a removed join); the panel shows both and asserts nothing. The dev harness
  data (`web/dev/opt-two.model.json`, `optsynth.ts`) lacks the new fields. Hundreds of orders were seen only on a
  synthetic run (724 orders); the ten-table probe with 498 orders is not a fixture.
- **Commits in nested PL/SQL, fixed** (2026-11-26, released in v0.10.0; ARCHITECTURE § Commits in the hierarchy,
  `internal/slice/xctend_test.go`): an `XCTEND` is one deeper than the call before it and is no call's parent. The
  `pinx_worker*` traces end inside their dep=1 block, so their dep=2 calls are now orphans (counted as top level), as
  the file says.
- **Open, seen while fixing it**: a call's parent is the next call of a lower depth even when that call's `[tim-e, tim]`
  cannot hold it (a CLOSE or LOB call of a few µs adopting seconds of recursive SQL, seen in an 11g trace), so those
  self times clamp to 0 and the time counts twice. `XCTEND`s left without a containing parent follow the same rule
  (a client's commit between calls goes to the next dep-0 call).
- **Statement texts in CRLF traces, fixed** (2026-11-26, released in v0.10.0; format reference § Cursor text): `len=` may
  count the `\r` the parser strips, so texts ran past `END OF STMT` and swallowed the calls after them. Cut now
  writes CRLF for a Windows source. **Still open**: an 11g trace prints some statements shorter than their `len=`
  with LF or CRLF counted either way (some GRANTs), and those still run on; a possible rule is to accept an
  `END OF STMT` that the cursor's own `PARSE #n:` follows (parser, `cut.sqlText` and `peek` alike). A `PARSE ERROR`
  text in a CRLF file is still counted without the `\r` (it ends at the next trace line).
- **STAT dumps split by other lines, fixed** (2026-11-26, released in v0.10.0; ARCHITECTURE § Plans): an interleaved 10053
  trace's dump is one plan again in every view, and each plan line keeps its trace line (`model.PersistVersion` 5,
  cache format 12). Replay and SQL heat no longer join pieces themselves.
- `TestFixtureKindsUnchanged` (`internal/trace/section_test.go`) skips the gitignored `antognini_*` traces, which
  made it fail on any machine that has them.

### Plan replay (2026-11-18; `docs/PLAN-REPLAY.md`)

- **PX**: replay the slaves with their coordinator. Needs the attached slaves' calls and waits of the same execution
  from the engine (an extended `executions/trace`); the prototype's PX scene (`px_io.trc` + 4 slave traces) shows the
  drawing: a grid coloured by slave, dots per slave on the slave lines, a lane per slave; `PX SEND QC` has no STAT in
  the slaves and takes its child's counts.
- Not tried: a long execution with hundreds of thousands of waits (the lanes paint every wait once), 21c and 23ai
  fixtures, WebKitGTK and WebView2 frame rates.

### The 10053 reader (2026-11-11; DESIGN § The 10053 reader, `docs/PLAN-10053.md`)

Released in v0.8.0; see "Where things stand". Open:

- **Candidates for later** (no order, chosen after use on real traces): a computed summary per statement; decision views
  (transformation ledger, access paths per table; the join order explorer is the Search map); the origin of a row estimate joined to the 10046
  actual rows of the same plan; comparing two dumps; a digest tool for the assistant and MCP; 21c and 23ai fixtures.
  (Reading the dumps of an interleaved file: done by the `view` option on the dump reader's branch.)
- **Not in this version**: producing the trace from the app (turning the event on, `DBMS_SQLDIAG.DUMP_TRACE`); the
  assistant and `mtkprof mcp` do not open 10053 files; Compare and Cut on a 10053 tab.
- **Not verified in the lab** (format reference § Not verified): 21c and 23ai (a 23.6 excerpt shows the bind section
  unchanged); `DBMS_SQLDIAG.DUMP_TRACE` output (the probe failed on a missing grant) and `trace[sql:<sql_id>]`
  filtering; a dump cut by `max_dump_file_size`, and a session whose trace continues in another file (the scan marks a
  dump the file ends inside as truncated and the parser cuts at `TRACE CONTINUES IN FILE`; neither has a real fixture, and a
  10053 file is read alone, chains are not followed); star transformation and SQL plan
  baselines in use have no fixture (partitioned, parallel, dynamic sampling, DML, set operations and OR expansion that
  applies have one each, `testdata/opt/19c`; the format reference describes them from the fixtures).
- **Other versions**: only 19.x is `Tested`; for another the header says "read with the 19c rules" and counts the
  lines outside any known section (`Unplaced`; the open dump's row in the outline says it too). Wording of new refusals (`bypassed`, `not valid since`, …) is matched
  by phrase, so a new phrase is a missed landmark, not an error.
- **The guide is as thin as its sources**: they are the format reference's sections and the trace's legend; the section
  kinds without an entry (`col-usage`, `tsec`, `opt-metrics`, `qbreg-xml`, `hint-report`) show "No guide text".
  Nothing in the guide is about a trace's numbers.
- **Rough spots in the view**: the side panels are fixed width (26 rem and 22 rem, no resize handle); the outline is not
  virtualised (the landmark list is), so a dump with hundreds of join orders opened to full depth renders every row (498
  join orders in the ten-table probe); a line over 4,000 characters is cut in the text; the plan link needs
  `CompressionStream` (else the link says so).
- The standalone report holds the digest's lines only: a dump's text outside them is "N lines not in this report"; the
  report cannot show a section's full text.
- The 10053 mark and jump exist in the desktop only (`serve` holds one session).
- **Left open by the independent review** (2026-11-11, found and not fixed): three slightly different detectors of a
  10046 record; chatter lines after a dump swallow genuinely unknown lines; the 64 MB sniff limit of the follow refusal;
  the redaction token of a multi-line quoted bind value hashes its first line only; no component tests for the React view.
- **The plan band leaves the extra columns out** (Pstart, Pstop; TQ, IN-OUT, PQ Distrib) when it cannot keep 12
  characters of the operation and 6 of the name beside them (a parallel plan below about 1,300 px of window); the
  Text view has them.

### The dump reader (2026-11-18; DESIGN § Diagnostic dumps, `docs/PLAN-DIAG.md`)

Released in v0.9.0; see "Where things stand". Since 2026-12-21, on `main` since `90f7cb6` (not released): the
SGA memory summary (ORA-04031), the block of a process over `pga_aggregate_limit` (ORA-04036) and the parallel execution
trace (`docs/trace-format-px.md`); cache format 15. Open:

- **Not verified** (format reference § Not verified): a real ORA-04030 trace (the lab fails the
  allocation with ORA-27102, an ORA-06544 incident; the memory blocks are read from `pga_summary`, and that an
  ORA-04030 trace prints the same blocks is not shown); any version but 19.27 (no committable public sample; local 10.2
  XE and 11.2 RAC files without a licence); RAC and shared server; a system state of a busy instance (the lab's has
  about 80 processes, three in a chain: it ships as "tested on a small lab system"); the end of a diagnostic dump
  inside a 10046 trace (one fixture); a hang chain session not in a wait, a chain over two instances; an ORA-04031
  with several sub-pools (every sample has one), the incident form of ORA-04036 (only local files, not committed);
  `_px_trace` on RAC;
  latch and mutex waits; a dump cut by `max_dump_file_size`. No reference tool for system state can be committed
  (`ass109.awk` is Oracle Support's): snapshots only.
- **Not built** (decided out or later): a resource table of holders and waiters; a cache part for the scan (only if a
  fresh open of a 1 GB file measures over 5 s; the scan runs on every open, the cache keeps only the empty model);
  block, redo, controlfile, buffer and library cache dumps, event traces such as 10032 and 10104; taking a dump from the app; the
  assistant and `mtkprof mcp`; Compare, Cut and follow on a dump tab.
- **Rough spots**: the heaps inside a process state are not nodes of the outline, so a call stack reading links the
  process state and only the heaps that are direct children of the dump; `RunLabel` (the oradebug command before a heap
  run) is set by no fixture; the standalone HTML holds no text of the file, only the outline to two levels and at most
  200 readings (8 MB of JSON), and a heap nested deeper has no reading there; the dump outline is not virtualised (a node's
  children come in pages of 2,000); the marks (`diagSqlIds`, `diagSessions`) stop at 300 each; the hang analysis's
  `current sql_id` cannot be matched to a 10046 statement by itself (no `diagSqlHashes`; `diag.SQLIDParts` splits a
  sql_id); the interleaved 10053 note still says "not shown as 10053 yet" while the desktop offers *Open as 10053*
  beside it (and the Lines view's help text for the `optimizer` kind says the same). Left unknown on purpose:
  oradebug's wrapper lines, the caller's short stack before a system state, the `ksqdld_hdr_dump()` line before a
  deadlock, the latch directory before the first shared pool heap.
- **Decided without asking, to be corrected on the real view**: time in wait is shown for every process of a system
  state and dimmed with the idle ones; the heap tree shows the selected heap's ancestors, siblings and children, not
  the whole dump run.
- **The lab's ADR** holds five ORA-06544 incidents (48 to 53) left by the out-of-memory attempts of stage 1; nothing
  was deleted (Needs you).

### Left by the 2026-11-08 desktop review (reviewers' should-fix items and app-only checks)

- `web/src/app/TopBar.tsx` still keeps `topw` for the waits-tab count under a window (same class as F01, outside the list).
- The open screen's picker and paths box do not apply the single-file follow rule that drops apply (F02).
- Whether a note editor is open is still component state: after a tab switch the draft comes back when the editor is
  reopened, not by itself (F03). The same note has two draft keys in the views and the Annotations page.
- Same-statement scope changes in Statement detail keep the previous rows without a stale marking (F14).
- Native keyboard and VoiceOver walkthrough in the Tauri app (F07: is the live region spoken, does Tab reach the sort
  buttons in WKWebView). Two cut tabs side by side and `pruneCuts` on a real profile (F09) are Tauri-only checks too.
- No fixture has more than 300 statements (max 210): the F12 picker past rank 300 was tested in vitest only.
- Optional: a server-side singleflight in `slice.Server.wrap` (F05); whole-engine RSS during a cut check in the app (F13).
- `ToolbarMenu` measures its popover during the drop-in animation, so its shift-back-into-view under-detects overflow
  (seen on the Cut statement picker, worked around with an end alignment and a viewport-bound width).

### Trace pane: the formatted Lines view (round 2 2026-11-06, round 3 and 3b 2026-11-07; DESIGN § Formatted Lines view, `docs/PLAN-FORMATTED-V2.md`, `docs/PLAN-TRACE-PANE-V3.md`)

State after round 3b (all five batches done; `internal/ui/dist` rebuilt at the end of batch 5, so the embedded CLI UI is current and needs the rebuilt engine for `api/lines/stmts`
and the `texts` of `what=frame`): the toolbar is Raw | Formatted, the search (Options), Hot spot ↑ ↓, Step, Go to ⌘K, the file select (several files), the state chips (Δ filter,
Fold repeats, lane colours, statement filter, pin, window, raw Highlighting) and the Display and Side panel buttons. The **side panel** has six icon tabs (the active name is the
heading) and its **Display** tab holds the settings (icon toggle grids for Show and Rows, the Δ filter's modes, folds as icon buttons, lane colours as a labelled list). The overview row is the **statement picker**
(searchable, virtualised, multi-select: Space highlight, `f` filter, `a` / `A` all; `L`, `l`, `F`) beside the time track. The pane keeps an ordered **set of highlighted statements**
(per file, colours from the categorical palette, kept while in the set; every other statement is neutral) that tints every line of the statement's cursors in both views, and a
**statement filter** (only those lines, the rest folded; the view's own folds are kept inside the kept runs). The **line map** beside the scroll bar shows where the highlighted
statements' lines are (one binned request per change of the set), the selected line, the visible range and quiet ticks for hits, bookmarks and hot spots; `m` / `M` step between the
runs of the highlighted statements. Rows: Duration bar as the share of the traced time with its 1 % tick, a call's Detail in groups that compact before they cut, the SQL band (wrap on: the
whole statement pretty-printed, its line number and `SQL` tag kept in view in a tall band).

Open:

- Blank lines before a `***` timestamp and after a marker group still take a row; only the blanks under a
  BINDS header fold. Finding the others is a read of the whole raw file (a Go pass over `LineIndex`, cached per
  file, would do).
- The `j` / `J` hot-spot list (`api/lines/hot`) still includes idle waits, which are not drawn hot, so `j` can
  land on an unmarked row. Dropping idle there is an engine change.
- Inline binds are decided by count (up to 4, chips cut at 40 characters), not by "values of up to 24
  characters" as the plan says (values are not known up front). `SQL with values →` sits at the end of the
  last bind row, not on its own row.
- Runs look ±60 lines and the bracket ±300 around a row; at a page edge or an unloaded page a wait is drawn as
  inside and the rule is not cut (rows are recomputed when pages load). With folds or the Δ filter on, the
  clock's "line before" is the previous trace line, not the previous displayed row.
- `z` on an opened framing handle does nothing (`Z` is for user folds). The raw view keeps its row tint, the
  cyan number cell of a selected row and the `exec #0` on a CLOSE in `.lv-head`.
- A prebuilt desktop sidecar (`desktop/binaries/`, gitignored; `desktop/src-tauri/binaries/` on `main`) may predate `what=frame`, its `texts` or `api/lines/stmts`: run
  `pnpm build:engine` before checking the framing folds, the SQL bands, the highlight, the filter or the line map in desktop dev mode.
- The gets box on the amber selected row reads as a slightly cooler patch in the light theme. With the side panel open at 1280 px the groups of a call's Detail are clipped
  (the waiting share and the hard-parse pill stay whole); only the panel's width gives more room.
- SQL band, wrap on: a reveal that must centre a band lands on a 20 px line, up to 10 px off; highlighting is per line of the pretty text, so a block comment or literal that runs
  over a line break is not known to the next line. `tightCalls` is a list of words: a call after a keyword of its list keeps the formatter's space.
- The line map has no error, cursor or commit ticks any more (they came with the density layer's `lines/profile` request; the engine route stays and the UI does not ask for it).
  A statement with more than 7 highlighted shares colours (slots repeat); pixel rows that hold several statements share the strip's 10 px in stripes of at least 2 px.
- `api/lines/stmts` assigns a statement to a PARSING IN CURSOR block the parser did not register (three in the SQLT fixture, about 100
  lines, its first PL/SQL block's `len=` is never reached) the way `annot=2` does not (the lines take the cursor before them in the page ids and the call
  before them in the route): the equality test allows them for that fixture only. Lines in no cursor (blank, `***`) take the previous call's statement, so a highlight or filter keeps them with it;
  only the `=====` rule above a cursor goes with that cursor. A filtered view of far-apart rows loads one page per row (a big file and a statement that ran everywhere: up to ~100 pages of
  2,000 lines; the screen waits for them).
- Toolbar: with every optional chip on at once (Δ filter, Fold repeats, lanes, statement filter, the pin, a window, a file select) the search is at its least width at 1100 px (128 px or more from 1280 px).
  With a filter on, the Go-to label folds to `⌘K` below 1792 px. `m` with a statement highlighted in a file that has none of its lines says so; with the engine's run list cut (100,000 runs) the
  steps stop at the last run it sent.

### The I/O map (2026-11-08; DESIGN § The I/O map, `docs/PLAN-IOMAP.md`)

The Blocks view, rebuilt and renamed: ⌘I, a toolbar like the Trace pane's, a zoom of its own (drag by shape, wheel, keys,
a navigator, "Use as time window"), titled axes, panels per file or per object, a linear or packed block axis, ten colour
modes with a legend that highlights, object names from the bundle or the plans (schema / PDB / partition / obj# options),
and a side panel (Objects, Statements, Distributions, Display). Engine: the aggregate model keeps the waits' obj# and file#,
so a bundle (and the desktop's "Fetch reference data") names datafiles and the objects only waits mention; cache format 6.

Round 3 (2026-11-08, DESIGN § The I/O map: density and hot blocks, `docs/PLAN-IOMAP-2.md`): three engine answers over every
matching wait, not the sample: `/api/io/density` (the waits counted into the cells of the view's layout, drawn under the marks;
toolbar *Density* auto / on / off, Display: waits / blocks / time, √ / log, marks on or off, a cell tooltip), `/api/io/hot` (block
reads per block in bounded memory: a roaring-like seen set, counters for re-read blocks, a Misra-Gries prune; the hottest runs
recounted exactly; the side panel's new *Hot blocks* tab, click to zoom and highlight; exact Objects and Statements tabs), and
`/api/io/map?reads=1` (the colour mode *Re-reads*). TS twins with one shared case (`ioblocks-case.json`); no protocol bump, no cache
format change.

Open:

- No real trace with millions of block I/O waits: `testdata/big` tops out at 386 k (nbstest3); the bounded counting is measured on
  generated streams only (`TestIOHotScale*`). A dbmint scenario for it would need the lab VMs (ask first).
- Density on a packed axis (panels per object, or *packed*) bins over the segments the sample's runs give: a wait outside them is
  not drawn (the panel's `out` count), as its mark would not be.
- The standalone report's `ioHotOf` takes ~310 ms per 400 k block waits on the main thread (the per-object and per-statement distinct
  sets cost most); it runs while Objects, Hot blocks or Statements shows, again on each zoom.
- Distinct blocks per object and statement are approximate past the owners' 32 MB cap (`distinctExact`; the UI says so); a block read
  by two object groups (a `n<file>` wait and an object) counts for each. A hot run merges adjacent blocks whatever their object.
- The Distributions tab still counts the rows drawn (every k-th wait is an unbiased sample for histograms; it says ≈).
- The re-reads colour of a multiblock read is its most read block's count (one hot block colours a 128-block read).
- The assistant's `show` tool does not offer the I/O map (`internal/assist/tools_show.go` lists the other views).
- Other views still name objects from the bundle only (`doc.objectName`); the plan-line fallback of `data/objnames.ts`
  is the I/O map's.
- The navigator shows the unzoomed answer, sampled at the marks limit (5,000 rows when zoomed on arrival); its bars are
  waits, not time. In I/O order the main axis restarts at 0 inside a zoom (the engine does not say how many waits came
  before the range).
- PDB of an object = the container of its first wait's session; obj# are keyed without the container, so the same obj#
  in two PDBs of one trace set are one object.
- Not measured: wheel zoom on 100,000 marks on WebView2 / WebKitGTK.

### Import names (2026-11-08; DESIGN § Enrichment, `docs/REF-BUNDLE.md` § Paste)

`refscript -paste` writes a names script (one read-only PL/SQL block printing tagged CSV lines; DBA_ views, else ALL_,
with notes); the desktop's *Import names* dialog (the I/O map's Objects and Display tabs, the statement inspector,
Connections › Reference data) hands it out and takes the pasted output; the engine merges it into the trace's kept
bundle (`GET api/ref`, `GET api/ref/script`, `POST api/ref/paste`). `-ref names.txt` reads a saved output in the CLI.
Run on the lab as SYSDBA and as MTK (`internal/ref/testdata/paste_io_waits_*.txt`, also the 2,500-id chunked script).
Every ref job (paste, directory, database) applies the stored bundle to all open sessions of the trace: another tab of the
same files reloads with the names.

Open:

- The CLI's `serve` and the standalone HTML take no paste (their views point to `-ref`).
- Not tried: SQL Developer, SQLcl and Toad/DBeaver (DBMS_OUTPUT must be on there); only SQL*Plus 19c on the lab.

### Row flow, Dialogue, Blocks (DESIGN § Three new views, `docs/PLAN-VIEWS.md`)

- Row flow's "table + note" state (STAT lines without `(cr=…)`) is unit-tested only: no 19c setting produces
  it (nine variants probed on 19.27); the bare form is the pre-9.2 trace format.
- On a `timed_statistics=false` trace (`stats_basic.trc`) the statement's response-time bar is empty:
  everything is unaccounted time and the bar does not draw that.
- A rerun of `run_gen.sh px_io` appends to the pooled PX slaves' existing `*_mtk_px_io.trc` files.
- Not built: the mock-up's fetch count on Row flow's client label; plan § 10 (whole-session Dialogue,
  side-by-side Dialogue in `ExecCompare`, 2-D binning for the I/O map, …).

### Cut (2026-11-06; DESIGN § Cut, ARCHITECTURE § Cut, DESKTOP § Cut)

A new trace file from a part of a trace set (a window, sessions or files, one statement; a join of a set's
files), desktop only: engine `internal/cut`, routes `api/cut`, `api/cut/check`, `api/cut/file` (additive,
protocol stays 1), the desktop's Cut view (Tools menu, `desktop/src/workspace/session/cut/`). Every fixture
of 19c/21c/23ai and the multisession, parallel and workload sets passes the re-parse check (whole, mask,
none, per session, quarter windows, executions, statements); a whole cut equals its source plus the
provenance lines. Rules found on the way: a cursor is restated before its BINDS block, not only its calls;
statement text must be followed by `len=`; a copied source timestamp anchors only when nothing between it
and the next `tim` was left out, else a generated one follows it.

Open:

- Not run in the Tauri window (native save dialog, *Open as new tab*).
- tkprof on cut files not compared yet (dbmint).
- Interleaving a join by time (trcsess's order) is not offered.
- An implicit cursor (open before tracing, never parsed) whose number collides with another process's in a
  join would take that cursor's statement.

### Smaller gaps

- Memory of call-dense traces (2026-12-07, above): the full `report`/`html` still materialise every execution of every
  statement (`analyze.AllExecutions`, 200 B each, 1.0 GB of the demo batch's 4.4-5.0 GB) for executions tables that
  print 20 per statement and for the finding rules; a lean per-execution record (ids, elapsed, rows, disk, fetch
  count, fetch rows and time) would save ~2/3 of it without changing an output. `execAgg.els` (8 B per execution,
  persisted in `agg.bin`) could be varint-encoded too (cache format bump); 42 MB of the demo's 71 MB idle RSS.

- Execution Loom is not available in reports without facts (`-aggregate`, the desktop's HTML export); a
  follow-up could embed the traces of a bounded set of executions. No fixture has one statement run several
  times with real I/O differences except `exec_loom.trc`.
- An engine session's model is the aggregate one: its text report has no executions tables and its JSON/HTML
  documents no fact tables. Sessions are evicted only with `engine -idle D`.
- Live follow: the remote chain tests run on the lib transport only.
- The notes under the trace facts still cover the whole trace set, not the file selection.
- Compare: no per-component profile table in the UI (the text report has one); its dark theme is unreviewed.
- PX matching is exercised on few QC + slave fixtures; cross-file `tim` ordering assumes one host (a note is
  emitted when offsets differ > 2 s).
- The remote (sliced) activity chart applies the context filter to CPU too; the local path never did.
- Statements sorts by one measure at a time (Pivot is the escape hatch); Overview lanes show the top 12
  statements.
- Executions table: exec # is per cursor (SQL*Plus reopens the cursor, so it is 1 on every row); the cursor
  line column disambiguates.
- Binds: collections (dty 123) stay hex; TSTZ region ids are not mapped to names. Literal redaction inside SQL
  text was deliberately not done.
- Plan viz (2026-12-07): the too-long and no-CompressionStream messages were checked in a browser with a stubbed
  CompressionStream (screenshots; no real trace has a plan over 100,000 characters). Untested: the desktop on Windows (the
  2,000-character ShellExecute limit for Hosted/Custom), `open_external_url` failures in a real shell. The vendored
  visualizer is 854c792 (its `main`, GitHub Pages): the single-file build loads no Google Fonts and share links made in
  the `mtkprof://planviz` window point at the hosted app. Resync after a visualizer change: `node scripts/sync-planviz.mjs`,
  commit `internal/planviz/`.
- Desktop top row: at 1,280 px with one tab, Pivot is under More (trade-off of the tab overflow).
- `commandName` is empty for synthetic statements (commit, LOB, unknown) by design; the UI shows the kind.
