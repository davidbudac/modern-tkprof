# mtkprof desktop app: user guide

The desktop app opens Oracle 10046 trace files, one tab per trace, with the mtkprof engine running
next to it. It shows the same views as `mtkprof serve` (Overview, Statements, Waits, I/O map,
Timeline, Sessions, Pivot) plus **Trace**, the raw trace file. A file of optimizer trace dumps (event 10053)
opens in a tab of its own with the **10053** view (see "The 10053 view"), and a file of diagnostic dumps (a heap
dump, an errorstack, a process or system state, …) in a tab of its own with the **dump reader** (see "The dump
reader"). A *Tools ▾* menu follows after a divider: **Notes**, **Cut** and
**Reports** are tools of the tab, not views of the trace; while one of them is on screen the menu
button names it (*Notes ▾*) and is marked as the current page. Saved Pivot configurations, an
**Assistant** chat and **Connections** for fetching traces from other machines complete it.

It is an Electron shell around the `mtkprof engine` process (`docs/ARCHITECTURE.md` § Engine mode); the
code is in `desktop/` (build, dev mode, CI: `desktop/README.md`). Internal team tool: the macOS app is
signed with a Developer ID and notarized by Apple (since v0.10.1), the Windows and
Linux builds are unsigned; the app checks the releases page for updates (see "Updates").

## Install

Download the installer for your system from the
[releases page](https://github.com/davidbudac/modern-tkprof/releases) of this repository (from
v0.5.0, with the CLI binaries of the same `v*` tag), or make a
local build (`desktop/scripts/ci-local.sh`).

| System | File | Notes |
|---|---|---|
| Windows 10/11 x64 | `mtkprof_<version>_x64-setup.exe` | per-user install, no admin rights |
| macOS Apple Silicon | `mtkprof_<version>_arm64.dmg` (`_aarch64` up to v0.6.0) | drag to Applications |
| macOS Intel | `mtkprof_<version>_x64.dmg` | drag to Applications |
| Linux x64 | `mtkprof_<version>_*.AppImage` or `.deb` | |

The macOS app is signed and notarized since v0.10.1: it opens like any app from
the internet (macOS asks once whether to open it). The other builds, and v0.10.0 and earlier on
macOS, are not signed, so the first start needs one extra step:

- **Windows**: SmartScreen says "Windows protected your PC". Click *More info*, then *Run
  anyway*. Only the first start asks.
- **macOS, v0.10.0 and earlier**: Gatekeeper says "mtkprof.app" Not Opened ("Apple could not verify…"). Click
  *Done*, open System Settings → Privacy & Security, scroll to Security, click *Open Anyway*
  next to "mtkprof.app was blocked", then *Open Anyway* again and confirm with your password.
  Only the first start asks. (Right-click → *Open* no longer does this since macOS 15.) Or, in a
  terminal: `xattr -dr com.apple.quarantine /Applications/mtkprof.app`.
- **Linux**: AppImage: `chmod +x mtkprof_*.AppImage`, then run it. It needs FUSE 2
  (`sudo apt install libfuse2` on Ubuntu 22.04+). deb: `sudo apt install ./mtkprof_*.deb`.

The app installs updates itself where it can (see "Updates"). *Settings → About* shows the app version and opens
the releases page.

## First start

The app starts its engine (`mtkprof-engine`, the sidecar), which listens on `127.0.0.1` on a
free port with a random token per run. Nothing else on the machine can use it.

The **Engine** button at the bottom left shows the engine state. Green means ready, amber
means starting or restarting, and red means failed. Click it for uptime, open traces, cache
usage, restarts and *About*. With developer tools enabled, this menu also offers *Kill engine*.
The status bar shows the version and, for an open trace, whole-file totals and available
timestamps. These totals stay fixed when you filter the view.

Parsed traces are kept in the **index cache**, so the same file opens again in about a second
(see "Index cache").

## Opening traces

The **+** tab is the open screen. Use the buttons in the dashed drop zone, drag files onto
the window, or paste paths in the panel below.

- *Open files…* (one or more `.trc` files), *Open folder…* or *Open from ssh host…* (below). The files picked together open as one
  trace set in one tab, like `mtkprof report a.trc b.trc`; the engine follows `TRACE CONTINUES IN
  FILE` chains, so a set can hold more files than you picked. A folder is not opened at once: see
  "Choosing from a folder" below. *Open files…* starts in the folder of the last trace opened,
  however it was opened (a dialog, a drop, the paths box, Recent, from outside the app; a folder
  counts as its own files' folder); *Open folder…* starts one level above the last folder opened,
  with its neighbours in view. The app remembers them over restarts; a folder that is gone is
  skipped and the system picks.
- **Compressed traces** open as they are: `x.trc.gz`, and `x.zip`, whose `*.trc` files (in every folder of it) are
  one trace set. *Unpacking* comes first in the progress. The app reads a temporary copy, in `unpack/` in the index
  cache's folder, and deletes it when the tab closes, so it needs room for the unpacked trace while
  the tab is open. Notes, bookmarks and the index cache are the same as for the plain file. A zip with a password, or
  a damaged one, fails with the reason. *Follow* needs a plain file. Paths can name one file in a zip:
  `/dir/x.zip/name.trc`.
- Drop files or folders anywhere on the window (several at once: one set; a folder lists first). On this screen a drop
  opens with the **Options** shown below, exactly as the buttons and the paths box do; on any other
  screen (a tab, Settings, ...) it opens with the default options from Settings. The drop overlay
  says which ("Opens with the options above" / "Opens with the default options"). *Follow* is for
  one file: dropping several paths with follow on opens them as a plain set and a notice says so.
  The options on this screen start from the Settings defaults every time the screen is shown, and
  are not saved. Files handed to the app from outside, and the Connections page, always use the
  Settings defaults.
- *Or paths*: type or paste paths (one per line for several; a folder lists first). A line can also
  name a file on an ssh host: `user@host:/abs/path`, `user@host:2200:/abs/path` or
  `ssh://user@host[:port]/abs/path`. It opens through the saved ssh connection whose user, host and port
  are those (a port left out is 22); a host no connection reaches is said under the box with *Add this
  connection…*, which opens the Connections page with the user, host and port filled in. Local and
  remote lines in one paste open as separate tabs, one tab per connection; several files of one
  connection are one set. A line that has this form but cannot be used (a password in the URL, a bad
  port) is said under the box and stays in it.
- **Options** (a rollout under the drop zone, folded; its summary shows the choice, e.g.
  *Options · binds kept · follow*): bind values, a *keep · redact · none* button group: *keep*
  (default), *redact* (replaced by a salted hash; a *Salt* field appears, and the same salt gives
  the same hashes across opens) or *none* (dropped). *Follow as it grows* opens one file as a
  **live** session that updates while Oracle writes it.
- **Recent**: the last 20 trace sets with their options. Click to open again, × to forget. A
  single file shows `1 file · <its folder>`, a folder `N files in <folder>`, a set the file count;
  a folder is marked with a folder icon, and clicking it lists the folder again.

**Opening from an ssh host.** *Open from ssh host…* shows the files of a saved ssh connection in
the **+** tab: pick the connection (the one used last is chosen), then browse as on the Connections
page (the trace directories the host has, a path bar, a filter, sort by name, size or time). Tick
the files and press *Open* (Enter does the same; a double-click on a file opens that one; Esc goes
back). The selection opens as one trace set in one tab, with the Options of the screen; one file with
*Follow as it grows* ticked starts the live tab of the Connections page's *Follow* instead. Without an
ssh connection the screen says so and has a button to the Connections page.

**Compressed files on a host.** A `.gz` or `.zip` row carries a small tag (*gzip*, *zip*). Such a file
is not read on the host: *Open* on a selection of compressed files only is a fetch and the copy opens
when it is done. The button reads *Fetch and open the copy* (*Fetch and open 3 copies as one trace
set*) and a line under it says what happens: *Copied whole into the app's cache (kept under
remote/<connection>/), then the copy opens as a tab that does not follow the host.* A double-click on a
compressed row and Enter on a selection do the same. The copy is the ordinary fetch (the jobs panel shows
it, with its progress and *Cancel*, and the copy resumes by size), and the picker is left once the copy
has started; when it is done the copy opens as a local tab with the Options of the screen (a `.zip` is
a set of its members, a `.gz` one trace), and the tab does not say it came from the host. It opens
nothing if the copy fails or is cancelled: the jobs panel says *failed* with the reason, or *cancelled*,
once. The copy goes on if you leave the picker or the screen meanwhile, and the tab is added when it is
done (on the open screen it is shown; from another page it joins the tab strip and the page's way back
names it). Compressed and plain files do not open together: with both selected *Open* is disabled and
the line under it says to open them separately. *Follow as it grows* is disabled while a compressed file
is selected (*a compressed file does not grow*). Files of the same name from two directories (possible
with pasted lines) are not fetched together: the screen says so and nothing is started. Rows of `.trc.gz`
files are read like `.trc` rows but only from the first 64 KiB of the compressed file, so their *To* and
*Traced* cells are empty, the *partial* tag says why and the sessions count is a minimum; `.zip` rows and
other `.gz` rows (`alert.log.gz`) are not read. The Connections page's *Open* does the same, and its
*Follow* is disabled for a compressed file. A pasted line `user@host:/dir/x.trc.gz` (or several, of one
connection) is copied and opened the same way, in a tab of its own when plain files are pasted with it,
and a note under the box says so; *Follow as it grows* is ignored for it. A line that names a file inside
an archive on the host, `user@host:/dir/x.zip/a.trc`, opens a tab that fails with the archive named and
the way out: fetch the archive and open the member in the copy (`<cache>/remote/<connection>/x.zip/a.trc`).

**Remote picker columns.** The list of a remote directory (here and on the Connections page) has the
columns of the local folder picker for its trace files (`*.trc`): *From*, *To*, *Traced* and *Sessions*,
and under the name the instance, process and Oracle version and tags (the kind of file: *10053*,
*dump*; *no SQL trace*; *continued from*; *truncated*). Nothing is copied for it: the engine reads the first
and last 64 KiB of each file on the host (`POST /engine/connections/{id}/peek`, docs/REMOTE.md §
Peeking at remote files), a file of up to 128 KiB whole. Only the rows in view and the ticked ones are
read (a directory can hold thousands of files), a few at a time, a moment after they stop moving, and the
reading stops when you leave the directory, change the filter or leave the screen; scrolling fast past
a hundred rows reads none of them. Until a row's summary is in, its cells say *reading…*; the widths
and the row height are fixed, so nothing moves when it arrives. Files that are not `.trc` files, folders and
links are not read (the `.trc.gz` ones are: "Compressed files on a host"). A **partial** file (over 128 KiB) carries a *partial* tag and its cells a tooltip: its
sessions and dumps are counted from its start only (*≥2 sessions*, a trailing *…*), and its end time can be
missing. A file the host will not let the app read shows its error under the name. If the host stops
answering (a refused login, a cancelled password question, a host that went away) the reading stops with one
line above the list, *Stopped reading the files: <why>* and *Try again*; the listing itself is not
affected. Sort and filter stay on the listing's own fields (name, size, time): a summary exists only for the
rows that have been in view, so sorting or filtering on it would move rows as it arrives. The *Mode*
column gives way to the columns (the mode is in the tooltip of the name).

The files are copied into the app's cache first (a copy that was begun is continued, and a file already
copied is not fetched again) and read from the copy, so a trace on a host opens like a local one afterwards. While it
copies, the tab says *Copying from <connection>* with the bytes so far; *Cancel* stops the copy and
keeps what arrived, and *Open again* continues it. A password, passphrase or host-key question appears
over the tab as it does on the Connections page; cancelling it fails the tab with *prompt cancelled*.
The tab, Recent and the tab's tooltip name the connection (and the paths on the host, never the cache's
copy), the tab shows an *ssh* badge, and the file tooltips in *Files* read `user@host:port:/path`. The tab
and the Recent entry remember the connection, so a restart opens them from the host again (the copy in
the cache is used where it is complete). If the connection has been deleted the tab fails with *The
connection "<id>" was removed*: add it again with the same id and press *Open again*. After an engine
restart the connection is registered again before the files are opened.

**A copy because the host is away.** When the host cannot be reached at all (the name does not
resolve, the connection is refused or times out, there is no route) and every file of the tab has a
complete copy in the cache, the tab opens from the copies and says so: the badge reads *ssh · copy*, and
the trace popover's *host* row adds *copy of 2026-12-21 14:23, because the host was unreachable*
(the oldest copy of a set; the error in its tooltip) and a *Try the host again* link, which opens the
tab again from the host (a password question appears then as usual, and the tab is replaced when it has
loaded; if the host is still away, it opens from the copy again). While it opens, the tab says *The host is
unreachable: reading the copy*. A restored workspace with the host away opens its tabs this way without
asking anything, and without a dialog: only the badges and the popover line tell. A copy is complete when the
app wrote a marker for it after the last byte arrived (`<copy>.mtkprof-complete`, docs/REMOTE.md § Remote
inputs, "When the host is away"): a copy that was cancelled halfway has none. If a file of the tab has no
complete copy, the tab fails with the connection error and the files without one, and your other tabs
stay as they are. A failed login, a host key that was not accepted or a file that is gone fail the tab
as before: only a host that cannot be reached falls back. Copies made before this version have no marker;
open the files once while the host is up.

Two limits. A tab that is copying holds one of the two opening slots of a restore until its trace is
loaded, so many remote tabs at start up (or one waiting for a password) delay the ones behind them.
Opens from outside the app (its own command line, `mtkprof open`, the Finder) take local paths only: `mtkprof open`
refuses a `user@host:/path` and says to fetch it first, and the app's command line reads it as a file name in the
folder it was started from, so the tab fails with *no such file*.

**Choosing from a folder.** A folder (from *Open folder…*, a drop, the paths box, Recent or from
outside the app) shows its trace files (`*.trc` and `*.trc.gz` directly in it, not in subfolders; a `.trc.gz` whose
`.trc` is there too is left out, and a `.zip` is opened by itself) in a table
instead of opening them, with what a quick read of each file found: *From* and *To* (the traced
time, in the trace's own time zone), *Traced* (the span), *Sessions* (`sid.serial#` and module; the
tooltip lists every session with module, action, client id and service), *Size* (on the disk), and under the
name the instance, process id and version, plus tags for a chain (*continued from*, *continues
in*), *truncated* and *no SQL trace*. The quick read looks only at the header, the `***` lines and
the first and last `tim=`, at disk speed; rows say *reading…* until theirs is in. Nothing is opened
yet.

- Sort by a column header (newest first by default); filter by name, session, module, action,
  client id, service, instance or kind (`10053`, `dump`). *Show* chooses which files are listed: *SQL and optimizer
  traces* (the default) hides the files of diagnostic dumps and the files that have neither SQL trace lines nor
  optimizer dumps, such as an ADR folder's background process traces; *Also dump files* lists the dump files too;
  *All files* lists every file. A line beside it says what is hidden ("2 dump files and 3 without SQL trace
  hidden"). A file of
  optimizer (10053) dumps stays: a tag after its name reads *10053* (*10046 + 10053* when one session wrote both
  events to it) with the number of dumps (*2 dumps*), and the tag's tooltip says what opening it does. Its *From*,
  *To* and *Traced* come from the `***` timestamp lines, because a dump has no `tim=`: *Traced* is a span of a
  fraction of a second, not a traced time. A 10053 file opens in a tab of its own, also when it is selected with
  10046 files (below), see "The 10053 view". A file of diagnostic dumps only is tagged *dump* with what it holds
  (*2 heap dumps, 1 process state*) and opens in the dump reader, in a tab of its own (see "The dump reader").
- Select with the checkboxes or a click on the row (Shift-click selects a range; the header box
  selects all shown). The bar at the bottom sums the selection (files, size, from – to).
- *Open N as one trace set* opens the selection in one tab (oldest file first), *Open each in a
  tab* one tab per file; a double-click on a row opens that file alone. The open **Options** of
  the screen apply; follow only when one file is opened. When the selection holds 10053 files, the
  10046 files form the set and each 10053 file gets a tab of its own, after it: the button reads *Open 3 as
  one trace set, 2 on their own* (*Open 2 optimizer traces* when every file is a 10053 file), and the line
  above it says that the optimizer trace opens in a tab of its own.
- *← Open a trace* or Esc goes back (Esc first clears the filter). The folder goes into Recent.

Under the drop zone, with two ready, non-live traces open, a card *Compare two open traces* has
the *Compare tabs…* button (see "Tabs").

From outside the app (each request is one trace set in one tab, opened with the default bind
option from Settings; a set that is already open just gets its tab shown):

- **Double-click a `.trc` file** (the installers register the extension), *Open With → mtkprof*,
  or drop files on the Dock icon (macOS). Files selected together open as one set.
- **`mtkprof open a.trc b.trc` or `mtkprof open dir/`** from a terminal: starts the app if it is
  not running. The CLI finds it with `open -a mtkprof` on macOS,
  `%LOCALAPPDATA%\mtkprof\mtkprof-desktop.exe` (then `%ProgramFiles%`, then PATH) on Windows and
  `mtkprof-desktop` on PATH on Linux; `-app PATH` or `$MTKPROF_DESKTOP` names another one (an
  AppImage, say).
- Paths on the app's own command line (`mtkprof-desktop a.trc`), also when it is already running.
- Linux: the AppImage and .deb do not claim a MIME type for `.trc`, so double-click there needs
  *Open With → mtkprof* or `mtkprof open`.

While a trace opens, its tab shows the progress: the phase (cache lookup, parsing with bytes and
percentage, writing the index), lines and statements so far, and *Cancel*. A trace that was
opened before comes from the index cache at once.

## Making a trace

*Make a 10046 trace* (the book icon at the top right or the button on the open screen) is a cheatsheet of the ways to switch SQL trace on. Each recipe is split into steps (switch
on, switch off, find), each with its own *Copy*, so a paste never switches trace on and off at once;
the example values to change (a SID, a user, a SQL_ID, a path) are marked, and copied without the
marks.

- **Common**: your own session (event 10046, `sql_trace`, `DBMS_SESSION`), running the statement
  yourself (binds as the application has them, every row fetched, `exit` so every cursor writes its
  STAT lines; SQL Developer's partial fetch), another session by SID and serial# (`DBMS_MONITOR`),
  an application on a connection pool (what its sessions are tagged with, JDBC's `OCSID.*` client
  info), and a table of the levels and their named options.
- **Less common**: one SQL_ID in whichever session runs it (`alter system set events 'sql_trace
  [sql: …]'`; its file has no PARSE calls and no time between statements), by client identifier,
  by service/module/action, a logon trigger for one user (and stopping the sessions it traced),
  oradebug on an OS process, and every session; with what each does on RAC.
- **Afterwards**: finding the file, copying it off the server (`scp`, the ssh connection's
  *Fetch*), reading it over SQL (`V$DIAG_TRACE_FILE_CONTENTS`) without access to the server,
  merging with `trcsess`, and checking that no trace is left on (`DBA_ENABLED_TRACES`, sessions,
  trace files written in the last minutes, events) and stopping one session's trace however it
  was switched on.

Every command was run on Oracle 19.27 (sessions in a PDB) and its trace read back; the notes
record what that showed (privileges needed, what `V$SESSION.SQL_TRACE` shows, whether connected
sessions are picked up, what outlives a restart, when STAT lines are written). Notes on RAC and
JDBC come from Oracle's documentation. The content is `desktop/src/tracing/recipes.tsx`.

## Tabs

One tab per open trace, named after its file or folder (`name (+N)` for a set of several paths; a
folder icon marks a folder). The tooltip lists the paths and, when the engine opened more files
than you gave (folder expanded, continuation files followed), how many.

The top row holds Back and Forward, open tabs, **Commands** and the app pages. The second row
holds the active trace’s views and **Tools**. Press **⌘⇧P** on macOS or **Ctrl+Shift+P** elsewhere
to search views, tools, pages and open tabs. The Trace view keeps its own ⌘K or Ctrl+K commands.

In **Overview**, compare the response profile with **Top SQL**. The first five statements appear
by default. Expand the list to see up to eight, or open the full Statements view. The bars scale
to the largest statement while the percentages use the response time. In **Waits**, select an
event to see its SQL breakdown below the table. Select a statement to inspect its calls and jump
to the longest non-idle wait with a trace line. For statements with many events this uses the
top 50 events by total wait time. The jump follows your trace-line preference. Hold Shift to
use the other destination.

After its name, the active tab shows the file count, the file's status (`cut by
max_dump_file_size`, `continues an earlier file`), the response time as a small colour strip and a
▾. Clicking the active tab again opens a popover with the trace's facts (Oracle version and
instance, session, module, wall-clock span, the response profile) and the Files panel toggle. For a
trace opened from an ssh host, the popover has a *host* row with the connection's name and
`user@host[:port]` and the paths on that host (not the cache copies), and for a tab read from its
copies because the host was unreachable a line with the copy's time and *Try the host again*. A
banner such as the re-open notice shows as a dismissable amber row under the header.

Switching tabs keeps each trace's selection, filters, time window and Trace position. × (or a
middle click) closes a tab; the cache entry stays.

Right-click a tab (or press the context-menu key / Shift+F10 on it) for its menu: *Move left*,
*Move right*, *Compare with…* (the compare picker with this tab as baseline A), *Close* and
*Close others*; Escape or a click elsewhere closes it. With a tab's title focused,
Alt+Shift+Left / Right (⌥⇧← / ⌥⇧→ on macOS) moves it too; the active tab stays selected and the
trace tab order is saved.

**Compare tabs…** is on the open screen (the **+** tab), in a *Compare two open traces* card that
shows once two ready, non-live traces are open. Choose baseline A and trace B to create a fixed
snapshot of whole-trace SQL, CPU, elapsed time, waits and plan changes (deltas are B minus A).
Source filters are ignored when taking the snapshot. Statement links return to the original tab
and keep its filters; if its content changed or the tab closed, create a new comparison. Snapshot
tabs survive an engine restart but are not restored after quitting the app, and do not offer the
Trace view or report exports.

| Keys (⌘ on macOS, Ctrl elsewhere, unless noted) | Action |
|---|---|
| ⌘W | Close the tab; on a page (Settings, Connections, …) go back to the last tab |
| ⌘T | The open screen |
| ⌘1 … ⌘9 | The views of the trace (⌥⌘← / ⌥⌘→, Ctrl+PageUp / PageDown elsewhere, step through every view). A 10053 tab has one view, 10053, on ⌘1, a dump tab one view, Dump, on ⌘1; Notes ⌘8 and Reports ⌘9 as for any tab |
| ⌘I | The I/O map (Ctrl+I elsewhere) |
| ⌃1 … ⌃8 on macOS, Alt+1 … Alt+8 elsewhere; ⌃9 / Alt+9 | The tab at that position; ⌃9 / Alt+9 the last tab |
| Ctrl+Tab, Ctrl+Shift+Tab; ⌘⇧] and ⌘⇧[ on macOS | Next / previous tab, wrapping around |
| Alt+← / Alt+→; ⌘[ / ⌘] on macOS; the mouse's back and forward buttons | Back / Forward in the tab's views |
| ⌘J | The assistant's chat panel |
| ⌘, | Settings |
| ⌘+, ⌘−, ⌘0 (macOS) | Zoom in, zoom out, and return to actual size via the View menu |

Holding ⌘ (Ctrl) or ⌃ (Alt) for a moment shows each view's or tab's digit. The tab shortcuts do
nothing while the cursor is in a text field, except ⌘W on macOS, which is the app menu's *File →
Close Tab* (the window closes with *Window → Close Window*, ⇧⌘W, or the red button).

- A set of several files has a **Files panel** on the left (collapse it with the tab at its
  edge, or the Files toggle in the trace popover of the active tab). It starts open in Overview,
  Timeline, Sessions and Trace and folded to its edge tab in Statements, Waits, Pivot, Notes and
  Reports; the *▤ N files* chip in the filter row opens it anywhere, and your own open or close
  wins for that view until the tab is closed (that choice is not saved in `workspace.json`). It
  lists the files with their size, lines, contexts and share of time; click one to see only that
  file, Ctrl/⌘-click toggles, Shift-click selects a range. Every view, the statistics and the
  Pivot follow the selection, which shows as a *Files* chip in the filter row under the header (×
  selects all again). The selection is per tab and kept across restarts (`workspace.json`).
- **Active filters** show in a row under the header: the file selection, the selected sessions,
  the time window (and the lane block it came from) and hidden idle waits, a chip each. Click a
  chip's text to go to where it is set (the Files panel, Sessions, the Overview, Waits), × to
  remove that filter; *Clear all* appears with two or more. The row takes no room while nothing
  is filtered. On Overview and Timeline, the dedicated window bar holds the window's Trace, Zoom,
  Statement and clear actions, so the filter row does not repeat the window chip. Calls crossing a
  window boundary count whole; percentages use response time inside the window and can exceed
  100%. Recursive statement totals can overlap too. Pending scope queries show loading feedback
  instead of percentages from the previous selection.
- **Pane state is per tab** and kept across restarts (optional fields next to `files` in each
  `workspace.json` tab entry; older files load with the defaults: everything open): the Files
  panel (open or collapsed, dragged width), the wait-event **details pane** on the right (only in
  Waits and Timeline; leaving them hides it and coming back shows it again with the same event;
  collapse tab at its edge; collapsed, it stays collapsed for the next event until reopened, and
  the tab shows while an event is selected) and the Statements **context pane**. The lib keeps the
  context pane itself (a global localStorage flag), so `desktop/src/workspace/session/paneBridge.ts`
  applies the tab's saved state by pressing its own collapse tab when the pane first shows and
  records the change that follows a click. The Trace hits and bookmarks are not saved. There is no
  pane shortcut.
- A **live** tab (a followed file, *Follow as it grows*, or a remote *Follow*) shows a live badge
  beside its name: `live` and ❚❚/▶ (the snapshot number and its time are in the trace popover).
  The tab keeps one long request open on the engine (`api/doc?rev=N`, the same as the standalone
  `mtkprof serve` UI); each new snapshot (about once a second while the file grows) replaces the
  document, and the view, the selected statement or event, the filters, the time window and the
  Files selection stay. ❚❚ pauses: the tab asks for nothing and keeps showing its document until
  ▶. A tab in the background keeps following (it is current when you come back); closing the tab
  cancels the request. After a failed request the badge says *reconnecting* and retries with a
  growing delay. When the engine stops following (the file shrank or was replaced, the remote
  follow ended, the session was closed) the badge turns to *ended*, the last snapshot stays and
  the banner says why; *Open again* starts a new session.
- **Restore**: on the next start the app re-opens the tabs of the last run (instant, from the
  cache) unless *Settings → Start empty* is on. Live sessions are not re-opened. The tab you had
  open starts first and at most two traces are opened at a time; the others wait as *opening* until
  a slot frees (switching to a waiting tab moves it to the front, closing it cancels it). Opening a
  trace yourself is never queued.
- **Engine restart**: if the engine stops unexpectedly the app restarts it (toast "Engine
  restarted") and re-opens every tab from its paths, the active one first and two at a time; the
  views come back where they were.
- A crash in one tab's views shows an error card in that tab (*Reload*, *Copy details*); the
  other tabs and the frame keep working.

## Views

| View | |
|---|---|
| Overview, Statements, Waits, Timeline, Sessions, Pivot | as in `mtkprof serve`; the document is sliced by the engine, so a 2 GB trace stays light |
| **I/O map** (⌘I) | every physical I/O wait with a block address: one panel per datafile or tempfile, or per object (*Panels*), x = the n-th such wait (*I/O order*) or *Time*, y = the block number (*Display* › *Block axis*: linear, or packed with the empty block ranges collapsed), each mark as tall as the blocks it moved. *Colour* by event, object, object type, schema, tablespace, file, statement, session, latency, read size or *re-reads* (how often the mark's most read block was read in scope, counted over every wait); a click on a legend entry highlights its marks (⌘/Ctrl/Shift-click adds one). *Density* (auto, on, off) draws a layer under the marks that counts every wait in scope, not the sample, into cells of about 4 px: darker where more waits touched (*Display* › *Density*: count waits, blocks or time, square-root or log scale, and hide the marks to see it alone); *auto* shows it while the marks are a sample. Hover a cell where no mark is for its waits, blocks, time, main event and range. Objects are named from a reference bundle (owner, type, partition), else from the trace's own plans; *Import names…* (Objects and Display tabs) gets the bundle without a connection; *Display* chooses whether the schema, the PDB, the partition and the obj# show. Zoom: drag across the map (sideways: time, up or down: that panel's blocks, diagonal: both), ⌘ + wheel at the pointer, `+` / `−`, `0` for the whole range, ← → to pan, a double-click or *‹ Out* to go back; the strip on top shows the whole range with the zoom as a box you can drag. *Use as time window* makes the zoomed range every view's window. The side panel: per object (waits, time, blocks, re-reads per block, how sequential), *Hot blocks* (the blocks read over and over, as ranges of adjacent blocks with their reads per block, time, writes, first and last read and the statements that read them; a click zooms that panel to the range and highlights its marks; sort by re-reads, by the most reads of one block, or by time), per statement and file, latency histograms with p50 / p95 / p99 and blocks per wait per event. Objects, Hot blocks and Statements count every wait in scope ("Exact"), not the marks drawn; when a trace touches more blocks than the engine counts one by one, Hot blocks says so and how often a block it leaves out may have been read. Full scans are diagonals, a sort spill a write stripe then a read stripe, a multipass hash join a sawtooth of re-reads. Hover a mark for its wait, click to pin it (line and statement links); *Display* › *Marks* caps the rows (every k-th above it, "showing 1 in k"; a zoom asks again, so it needs fewer) |
| **Trace** | the raw trace file, paged. Kind colouring, gutter marks of the selected statement, the object at the clicked line, streaming search, jump to time, a file selector for sets |
| **Notes** (*Tools ▾*) | all notes of the trace |
| **Reports** (*Tools ▾*) | what the CLI writes, saved from the tab |

**"line N" links** ("show in trace") open the small **line drawer** at that line, which has *In
Trace tab*; Shift+click goes straight to the **Trace** tab at that line with the object there
highlighted. In Trace, *Bookmark* (or `b`, or a right-click on a line number) in the selected
line's *Actions* menu marks a line; bookmarks are kept per trace across restarts.

**From the timeline to the lines.** In the Overview lanes a click on a block makes its interval
the time window and selects its statement (double-click opens the statement, still filtered to
the block); drag sets any window. A *Window* row above the timeline (also in the Timeline tab)
shows the window and its block, with *Trace* (the Trace tab at the window's first line),
*Statement* and ×. In Trace the window's lines have a band in the gutter, *⇤ start* / *end ⇥*
jump to its ends, and the file picker marks the files that fall in the window. To drill into a
long trace, *Zoom* (in the Overview's window row) shows only the window in the lanes, with finer
blocks to click; a strip above them has *‹ Out* (the previous zoom) and *Reset*. Zooming is only a
view: the window and the filters stay as they are.

**User experiences.** Under the whole-trace strip of the Overview (and in the Timeline tab) a
strip shows every session cut into its *experiences*: what a session does between two pauses of at
least the think time (default 1 s; the *think ≥* menu beside the strip sets it from 1 ms to 60 s)
in which it waits only for the client. One block per experience, coloured by its largest part
(CPU, a wait class, unaccounted-for); experiences of sessions that ran at the same time are
stacked. Hover says what one is (session, start and end, calls, largest part, the statement the
client ran); a click makes its span the time window and its session the session filter, so every
view shows that experience alone. The Sessions tab lists them, longest first (a click does the
same). The engine computes them (`/api/experiences`); for a 2 GB trace it takes about a second.

**One event: highlight, filter, open.** A wait event's row on the Overview (the response profile and the lanes' wait
table) shows three buttons on hover or focus. *Highlight* draws the event out on the page's timeline and dims the
rest; the same button, or the chip in the Timeline's head, ends it. *Open* goes to Waits with the event selected.
*Filter* (also in Waits) narrows every view to the event: kept are the calls it happened in, whole, with all their
waits, and the event's own waits between calls. A chip in the filter row shows it, × takes it out, and more events add
up; in Waits, *Other events* lists those outside the filter, each with its button. The numbers follow what is kept: a
kept call counts its own time, a recursive call only when it is kept itself. In Trace the other lines are folded (`z`
opens them). Not narrowed, and the page says so: the findings, the Sessions tables, user experiences, the brief, the
assistant and Cut.

**Session lanes.** The Timeline of a set with more than one session has *by statement | by session*. By session is a
lane per session with its CPU and waits by class over time, as high as their share of the moment; the 24 longest
sessions get a lane, the rest share one. A click on a lane's name narrows the views to that session, a drag sets the
window. The strip under the lanes counts the sessions that were stalling at each moment (in non-idle waits or unaccounted call time); it is a
count, not a finding. Sessions traced on another clock (another host, or before a reboot) are left out, and a callout says how many.

**Lock queues.** A trace with enqueue waits (`enq: TX - row lock contention` and the like) adds *by lock* to the
Timeline's lane modes. It is a table with a row per locked resource (`TX usn.slot.wrap`, a table for `TM`, the type
and its two ids otherwise): the mode asked for, how many sessions waited, the waits, their total and the longest,
and a strip with a bar per wait on the time axis. For a resource whose waits overlapped, *Drain* is the time from the
first release to the last and *In order* says whether the sessions were released in the order they arrived. Click a
resource to open its queue: a bar per waiter by arrival with its session, statement and trace line, the releases on an
axis of their own with the gap after the one before, and above them the commits and rollbacks of the sessions that
were not waiting. The trace does not record who held the lock, so no holder is named; such a commit just before the
first release is a candidate. Drag on a strip to set the window. With one session the table lists its waits only.

**The set check.** When a set opens, a callout at the head of the Overview (and the text report's Notes line) says
what it mixes: databases, instances, hosts, Oracle versions, clocks. Files on different clocks keep their own wall
clock times, and a PX slave is attached only to a coordinator on its own clock and database.

**Row flow.** In Statements, each plan has *Table | Flow*. *Flow* draws the plan as rows
flowing from the leaves (left) through each row source to the client (right): a band is as wide
as the rows the step handed up (√ rows by default, *linear* in the legend), its dashed outline is
the optimizer's estimate, and a step's colour is its own time (darker = more in light mode,
brighter in dark mode). Each step reads "self 604 ms · pr 5,612 · pw 276": its time and physical
I/O minus its children's. Hover a step for all its numbers and the link to its STAT line; click
it to light up its path to the client and everything under it (click again or Esc clears). The
choice of view and scale is kept. A plan dumped without row-source statistics stays a table.

**SQL heat.** The third plan view (*Table | Row flow | SQL heat*, also the *SQL heat* button beside *Row flow*
above the SQL text) shows the statement's text with each part tinted by its share of the time: the table and its
filters, the join condition, the ORDER BY. A line above the text says how much of the execution the plan accounts
for ("The plan lines account for 30 µs of 624 µs, the EXEC and FETCH calls of the first execution"). A bar and the
percentage sit in the margin, and under the text each part names its plan lines with their own time and buffer gets.
What cannot be placed in the text is listed as "not placed" (and, when the shares are of the calls' time, a "rest"
line), so the shares add up to 100 %. A match the trace cannot prove (a table read twice, an index found by its name)
is marked ≈; with an imported reference bundle (aliases, query blocks, predicates) the matches are exact. Recursive
SQL run by a function of the statement: a function in a WHERE or ON condition runs inside the plan line, and a ≈ note
on the call names the statement it runs and how often per execution; a function in the select list runs outside the
plan, and its call is tinted with its own ≈ share. DML, PL/SQL blocks and plans without statistics show the table
with a note.

**Plan visualizer.** Each plan's header has *Open in plan viz ↗* (the plan in the visualizer chosen in *Settings →
Plan visualizer*: by default the built-in one, in a window of the app), *Copy link* (the link, to open elsewhere or
share; with the built-in visualizer it is the hosted visualizer's link, since an app window's link opens nowhere else),
a copy icon (the plan's JSON rows, to paste into the visualizer) and ⚙ (that setting). What happened shows in words
under the buttons: "Link copied (674 characters)", a warning when a copied link is over 2,000 characters (mail and
chat break such links), a link too long to open there (Windows hands a browser about 2,000 characters; the button
then stays off, *Copy link* still works), a plan too big for any link, or a visualizer that did not open, each with
*Copy JSON*. The 10053 plan band has the same buttons and messages on one line.

**Dialogue.** In Statements, click one execution and switch its detail from *Binds* to *Dialogue*
(the choice is kept): the execution as a sequence diagram. The client's calls go to the server
process, the server's waits go to Disk, TEMP or Others (only the ones used are drawn), the rows go
back as a dashed reply, and the client's gap before each call stands on the client's line. Alike
round trips fold into a *loop × n* frame with its server time and client gaps; a call ten times
slower than its loop (or after a ten times longer gap) stays outside it. A bar under the figure
puts CPU, the waits, the client gaps and the untimed rest to scale, with the time to first row.
Hover a mark for its numbers, click it to pin them with the trace lines.

**Replay.** In Statements, click one execution and switch its detail to *Replay*: the execution
plays back on its plan, from the EXEC to the last FETCH, in about 22 seconds (¼× and 4× change that).
A plan line lights up in the colour of the wait it is in, or blue while it is on CPU; rows travel
along the plan as dots and the counters climb to the plan's totals; every block the execution read
or wrote is a cell in a grid (datafiles, TEMP), and a read flies from its block to the line that read
it. Fetches go to the client; while the client keeps the server waiting the plan's borders are
dashed. Under it, the lanes show CPU, each line's waits and the client over the whole execution:
click or drag there to jump, ⏮ ⏭ (or ← → with the figure focused) go by chapter, space plays and
pauses. Numbers marked ≈ are inferred (the note under the lanes says how); without the plan's row
source statistics for this execution, only the waits are replayed.

**Swarm.** In Statements, the *Swarm* button of a statement (or *Swarm* beside *List* over its
executions; the choice is kept) draws every execution as a dot at its elapsed time on a log axis,
coloured by what most of it was: CPU, a wait class, or time neither accounts for. A statement
that is sometimes fast and sometimes slow shows as two groups; the line above gives the median,
the 95th percentile and how much of the elapsed time the slowest 5 % hold, and the numbers under
the axis count the executions in each decade. Where the dots of one column would not fit they are
a bar with its count. A ring marks a hard parse. Click a dot for its figures and its binds,
Dialogue and Replay below; shift-click two to compare them; drag for a range with its count, time
and share (`Esc` clears it). ← and → step through the executions with the figure focused. *Over
time* puts the same dots at their start time, the elapsed time upwards, to see when the slow ones
happened. The event filter does not narrow the Swarm: an execution is drawn with all its waits.
**Cursor ledger.** In Timeline, switch the lanes to *by cursor*: one lane per statement, and on it
every life of a cursor from its first call to its CLOSE. The start of a life says how it was
parsed: hollow for no PARSE call (the cursor was still open or cached), light for a soft parse,
dark red with a tick for a hard parse; a small diamond under it means the EXEC missed too. The end
says what the CLOSE did: a square is a hard close, a notch puts the cursor into the session cursor
cache, a dot found it there already, a dashed stub was never closed in the trace. Left of a lane
are its lives and the three parse counts, right its closes by type; the line above sums them for
the selection. Lives too close to draw apart are one thicker bar: click it for its lives, or drag
over it to narrow the window and split it. Click a life for its numbers and its trace line. The
statement inspector's Parse row and the findings about parsing and closing have *show in cursor
ledger*, which opens this for their statement.
**Client gaps.** In Sessions, above the user experiences: every pause between two database calls
(the session waiting for the client), by length on a log scale. Bars are the time spent in gaps of
that length (*Count* shows how many instead; the other is the strip underneath), coloured by the rows
the call before the gap returned, by its kind, or by its statement. Labels above the groups say how
many gaps they hold, their share of the gap time, their range and what they mostly follow: thousands
of gaps of a millisecond after fetches of 500 rows are round trips, a few of seconds are a person.
Click a bar to list its gaps (each with its trace line and the line of the call before); Esc or
*All bins* lists the longest again. The dashed line is the think time of the user experiences: drag
it (or use the arrow keys) and the experiences below are cut again; its flag says how many gaps are
at or above it. Not narrowed by the event filter. With fewer than 20 gaps the section is one line
with a *Show* button.
**Object map.** In Statements, switch *Statements | Objects* above the list: the objects the plans
of the trace touch. The map draws each table as a disc (its area is the time the plan lines spent
on it and its indexes, the ring shows how it was reached: full scan, by rowid, index unique, index
range, DML) and a line between two objects whose row sources a plan joins, as wide as the number of
statements that do, labelled with the join methods; a dashed line is a sequence feeding an insert.
The table below has one row per object and one column per access path: statements, rows, self time.
Click a disc, a row, a cell or a line for its statements on the right, each with the trace line of
its plan and *Row flow*, which opens that statement on that plan dump; Esc clears the selection.
Indexes are counted with their table (*own rows* shows them apart); dictionary objects are summed
in one row until you show them. The note under the map says how much of the plan time is on
operations that name no object (sorts, joins, parallel execution): the map does not cover that part.
It reads every plan dump of the selected files and sessions; the time window does not narrow it.

## The 10053 view

An optimizer trace (event 10053) is the optimizer's log of one hard parse: the statistics it read, the estimates it
derived, the transformations and join orders it weighed. The file holds one *dump* per optimized statement and no
times. A file that holds dumps and no 10046 record opens as a **10053 tab**: the tab, its view and its keys are those
of the file alone, never part of a trace set. The view is a reader: it makes the file navigable and says what its parts
are. It does not compute anything from the costs; the *Search map* draws the costs the trace prints.

**Search map.** *Search map* in the toolbar (key `m`) opens a panel across the bottom of the view for the costing run
the selected line is in (a menu picks another run). Each column is one join order, in the order the optimizer tried
it; its dots are the costs printed after each step, on a log scale. A completed order ends in a filled dot, an
abandoned one in a ✕ above the line of the best plan so far (the trace prints no cost when it gives an order up).
The winning order is marked, and a strip under the columns colours each position by table, so orders that start
with the same table read as a group. Hover a column for its tables and costs; click it to go to that join order in
the text. Below the map, every run of the dump: join orders tried and abandoned, the printed final cost, "same as
run N", and the run that gave the plan.

**What opens as 10053.** A file with at least one dump (from a `Registered qb: … (PARSER)` line to `END SQL Statement
Dump`) and no 10046 record. From the folder picker a 10053 file opens in a tab of its own, also when it is selected
with 10046 files (above). When files arrive in one request without the picker (a drop of several files, the paths
box, Recent, `mtkprof open a.trc b.trc`), the engine leaves a 10053 file out of the set and the set's Overview, in
its *Trace* section, carries the note "opt_two.trc is a 10053 file; open it on its own" with an *Open opt_two.trc*
button that opens it in a tab of its own. Of a set made only of 10053 files the first opens and the others are named
in the same words in notes above the 10053 view, each with its *Open* button. A file with 10046 and 10053 written
together by one session (an *interleaved* file) opens as a 10046 trace as before; see "An interleaved file" below.
The file is read with the 19c rules: for another version the information bar says so (below).

**The tab.** Its title carries a *10053* badge, in the tab strip and in the Recent list; a restored tab shows the
badge before it has opened (`workspace.json` keeps the kind). The view bar has the one view, *10053* (⌘1 /
Ctrl+1), and the Tools menu holds Notes and Reports; there is no filter bar and no Files panel. The trace popover
(the tab's title) names the file and its size, the Oracle version, instance and node, the pluggable database and the
session from the `***` lines, the number of dumps and lines, and for another version the 19c-rules line. The open
dump, the scroll position, the folds opened by hand, the search and the opened outline nodes are kept while the tab
exists, not across a restart; *Formatted | Raw* and the landmark switches are kept across restarts.

**Making a 10053 trace.** The app does not turn the event on. Any of these writes the dumps to the session's trace
file (find it as for a 10046 trace, `v$diag_info` › Default Trace File); a statement that finds a shareable cursor
writes nothing, so a statement must be hard parsed (a comment that makes it unique does that):

```
alter session set events '10053 trace name context forever, level 1';
select /* my test */ ... ;                              -- a hard parse; explain plan for … is one too
alter session set events '10053 trace name context off';

alter session set events 'trace[rdbms.SQL_Optimizer.*]';  -- unified tracing, 11g+; same format; '… off' stops it

exec dbms_sqldiag.dump_trace(p_sql_id => '…', p_child_number => 0, p_component => 'Optimizer', p_file_id => 'mytest')
```

`DBMS_SQLDIAG.DUMP_TRACE` re-optimizes an existing cursor without running it; the environment comes from
`V$SQL_OPTIMIZER_ENV`, so the result may differ from the original parse. Event 10046 on in the same session writes one
interleaved file; switch it off for a file that opens as 10053.

**Layout.** An information bar on top (file name, release, version, number of dumps, lines), the toolbar, then three
columns: the **outline** with the Landmarks and Bookmarks tabs on the left, the **text** in the centre with the
where-am-I path above it and the line map beside its scroll bar, the **Guide** with the SQL tab on the right. A status
bar below the text. When the file is not 19c, the information bar says "read with the 19c rules; this file is 23.6"
and "158 lines outside any known section" (the lines of the open dump that sit under no known section), and the open
dump's row in the outline says the same count; a dump the
file ended inside says "this dump is truncated: no end line". The status bar reads *Lines 1,200-1,260 of 32-18,278*
(the visible lines of the dump's range), *Dump 1 of 2*, *3 folds closed, 12,345 lines hidden* (or *Raw: the file as
it is*), and in a report that holds the digest only *Digest: 1,048 of 18,247 lines in this report*.

**The text.** *Formatted | Raw* (`v`, kept across sessions). *Formatted* is the trace's own lines in file order,
dressed: banners are headings, landmark lines are tinted, noise is folded, the one-line `UNPARSED QUERY IS`
statements are pretty-printed, the plan table can show as a plan, terms from the trace's legend have a dotted
underline and a card on hover. Nothing is re-rendered as a table of numbers. *Raw* is the open dump's lines
untouched (dump 1's lines include the file prologue). Line numbers are the file's. Click a line to select it
(`↑` `↓` or `j` `k` move the selection; `g` and `Shift+G` go to the first and last line of the dump).

**Folds.** Closed by default, each showing its line count and reason: the parameters with default values, the optimizer
state dump (its fix controls are a fold inside it), the adaptive plan's re-costing, a costing run whose text repeats
an earlier one ("same as run 2"), the statement text repeated, a repeated `UNPARSED` statement. Click the ▸ or the row,
or press `z` on the selected line, to open or close one; `Shift+Z` or the *Unfold all* button opens every fold, and the
button then reads *Default folds* and brings the defaults back. The status bar says how many folds are closed and how
many lines they hide. A jump to a hidden line (a search hit, a landmark, a bookmark) opens the folds around it.

**The outline** (left, tab *Outline*; *All | Runs*). The dumps of the file are its top level: sql_id, *dump N* (and
*#2* when a sql_id appears twice), the first words of the statement, the tables, the line count and the plan hash; a
*truncated* tag; the number of search hits. One dump is open at a time; click another to open it. Under the open dump
are its sections in file order, full depth: phases (Environment, Transformations, Costing, Result), query
transformations, each cost-based search with its iterations, each **costing run**, then its tables, join orders and join
steps. Every row shows its line count (the tooltip adds the lines); a click goes to its first line and opens it; ▾ and
▸ fold the outline. A run shows its iteration's verdict ("GBP: Updated best state, Cost = 384.608830", green dot if kept,
grey if not), a **final plan** tag for the run costed after *Final query after transformations*, and **same as run N**
for a run whose text equals an earlier one, addresses and memory figures ignored (this compares text, not numbers). A
join order shows its tables and its own result from the trace (`cost: 453.647906` or `aborted`) and a **best** tag on
the one the run's *Best join order* names; a table shows its *Best:: AccessPath*, a join step its *Best:: JoinMethod*.
The outline is in file order, so the runs of one query block are not adjacent (a block is costed once per iteration
that holds it); *Runs* lists the runs alone, in file order. With a search on, each row shows its hit count.

**Where am I.** Above the text a path of links names the sections that hold the first visible line (or the selected
one): dump › Costing › SEL$1BA63A14 run 3 of 9 › Join order 7 › Now joining: MTK_CUST. Click a part to go to its start.
The line number is at the right end.

**The line map** beside the scroll bar draws the dump: phases as bands, landmarks as ticks at the left edge (green kept,
grey rejected, red problems), search hits at the right edge, bookmarks, and the visible range as a box. Click or drag on
it to go there.

**Landmarks** (left, tab *Landmarks*). Key lines in the trace's words, seven kinds: *Updated / Not update best state,
Will not …* (verdicts), *Final cost for query block*, *Best:: AccessPath*, *Hint with an error*, *Best:: JoinMethod*,
*Join order aborted* and *Bypassed or refused transformation*. Each kind has a switch with its count; the list below
shows the lines of the kinds that are on, grouped by kind, with the line number, the line and where it is. All are on
except the refusals (one line per transformation per query block, in the hundreds). A kind that is off is not tinted,
not on the line map and not stepped through. Tints: green for kept, grey for rejected, red for problems; amber is the
selection and the search. The switches are kept across sessions. `]` and `[` (or the *Landmark* arrows in the toolbar,
which also show "3 / 232", or "– / 232" while no landmark is selected) step to the next and previous landmark of the
kinds that are on, and wrap around; `r` and `Shift+R` step to the next and previous **costing run**.

**Search.** The box in the toolbar searches the open dump (literal; `.*` makes it a regular expression, `Aa` matches
case), shows "3 / 41", and tints the hits in the text, on the line map and in the outline's counts. `/` or `⌘F`
(`Ctrl+F`) focuses it, `Enter` or `F3` goes to the next hit, `Shift+Enter` or `Shift+F3` to the previous, `Esc` returns
to the text. A regular expression that does not parse makes the count read *invalid*. The whole dump is searched in the
browser, hidden lines included; in a report that holds the digest only, the lines in the report are searched and the
status bar says "Search: searched the 1,048 lines in this report only".

**SQL** (right, tab *SQL*). Every `UNPARSED QUERY IS` statement of the dump, pretty-printed, in the order of the file,
each with its line, its label (what the trace calls it, for example *Final query after transformations*) and its size
(in characters), or "same as N" when it equals an earlier one. *Show in text* goes to its line. *Diff* (off when the tab
opens) shows it against the previous statement of the dump (it is often another query block's text) as lines out and
in, "3 lines out, 5 in, in the pretty-printed text"; the *Against* menu picks another earlier version. In the text, the
header line of each statement has a *diff with line N* button that opens this tab on the diff.

**The plan.** The dump's `Plan Table` shows as a plan in the text: the operations indented by depth with Rows, Bytes,
Cost and Time as the trace prints them (`96K`), the query block and object alias and the access and filter predicates
as rows under their operation. A partitioned or parallel plan has more columns in the trace (`Pstart`, `Pstop`; `TQ`,
`IN-OUT`, `PQ Distrib`): they follow Time, under the trace's own titles. The operation and the name give way first,
with an ellipsis; where the band is too narrow to keep a little of both beside the extra columns (about 1,300 px of
window with the side panels open, for a parallel plan) the extra columns are left out and the header's tooltip says
they are in the Text view. *Plan | Text* switches to the trace's own lines; *Open in plan viz ↗* opens the plan,
estimates only (a 10053 plan has no actual rows or times), in the plan visualizer.

**The Guide** (right, tab *Guide*). What the section and the line under the selection are (the first visible line when
nothing is selected): a fixed explanation per kind of section and per kind of line, and the terms on the line from the
trace's own legend. An explanation exists only where a named source backs it (the trace's legend, the format reference
`docs/trace-format-10053.md`, which cites Breitling, the Oracle Optimizer blog, Lewis, Pagano and Pachot); otherwise it
says "No guide text for this kind of section" (or "… of line"). Five kinds of section have no entry: the column usage
line, the banner sections between transformation steps, Optimizer Metrics, the one-line query block registry and the
Hint Report. It says what a part is and how to read it, never what happened in this trace. The sources are kept in the
data and listed in the format reference, not shown in the view.

**Keyboard in the lists.** The outline, the landmark list, the bookmark list and the SQL tab's list of versions take
focus: `Tab` enters a list at one row (the open node, the current landmark, the selected version), `↑` `↓` `Home` `End`
move between the rows, `Enter` or `Space` does what a click does (the outline also takes `→` to open a node and `←` to
close it or go to its parent). The view's single-letter keys still act with the focus in a list, and never in a text
field, so a note box takes every letter.

**Scroll.** The text scrolls by rows of 20 px; a dump of more than 400,000 rows (past what a browser can scroll) maps
the scroll bar to the first visible row (`data/scrollmap.ts`, as in the Trace view), so the last line of a
2,000,000-line dump is reached and a jump lands on its row. The view holds the open dump and the one before it; a
dump opened a third time back is asked for again.

**Bookmarks and notes.** `b` (or the bookmark button) bookmarks the selected line, or removes the bookmark when it has
one; the *Bookmarks* tab lists them with the path to the line and a note box (Enter saves), × removes one. As in the
Trace view they belong to the trace (by its content identity) and are listed in **Notes**, in the *Lines* group, as
*dump 2 · line 15,838* with the bookmark's label (the dump and its sql_id) beside it; a click opens the 10053 tab on that dump and selects the line. A 10053
tab has no statement, execution or window notes.

**Keys** (`?` lists them in the view):

| Key | Action |
|---|---|
| `v` | Formatted \| Raw |
| `/`, `⌘F` / `Ctrl+F` | Search |
| `Enter`, `Shift+Enter` in the box; `F3`, `Shift+F3` | Next, previous hit |
| `]`, `[` | Next, previous landmark |
| `r`, `Shift+R` | Next, previous costing run |
| `z`; `Shift+Z` | Open or close the fold at the line; unfold all, back to the defaults |
| `b` | Bookmark the line |
| `↑` `↓` or `k` `j` | Move the selection |
| `g`, `Shift+G` | First, last line of the dump |
| `d` | Next dump (wraps; only when the file has more than one) |
| `?`, `Esc` | The keys list; close it (`Esc` in the search box returns to the text) |

The keys act while the view is on screen and the focus is not in a text field, and without ⌘, Ctrl or Alt; `F3` and
`⌘F` / `Ctrl+F` also work from the search box. A click on a line selects it.

**The 10053 mark and the jump.** In a 10046 tab a **10053** mark stands beside a statement's sql_id in the Statements
list and beside its title in the statement's detail, when another open tab holds a dump with that sql_id. A click
switches to that tab and shows the 10053 view on the first dump of the file with that sql_id; no line is selected.
When several open 10053 tabs hold the sql_id, the one shown most recently is chosen. In the 10053 tab a dump's row in
the outline shows a **10046** link when another open 10046 tab (not a comparison) has a statement with that sql_id; a
click switches to the one shown most recently and selects the statement in its Statements view. Nothing is joined: the
two tabs keep their own numbers (a dump has no times; the statement's plan hash in the 10046 trace is the `plan_hash`
of the dump's other_xml section). The marks exist in the desktop only: `mtkprof serve` holds one session.

**An interleaved file.** A file in which one session wrote 10046 and 10053 together opens as a 10046 trace as before.
Its dumps are no longer counted as unknown lines, and the notes of the Overview's *Trace* section (and the *Notes* line
of `mtkprof report`) carry: "2 optimizer (10053) dumps in this file, lines 54-18356 and 18684-28072; not shown as 10053
yet". Beside that note, *Open as 10053* opens the same file in a new tab as a 10053 tab: its dumps, with the 10046
records between them left out (`mtkprof report -view 10053 file.trc` on the command line). A tab that already reads the
file that way is shown instead.

**What a 10053 tab does not have.** The 10046 views (Overview … Pivot, the I/O map, Trace), the filter bar, the Files
panel and the time window, Cut (not offered), saved pivots, reference data import: a dump has no calls, waits or times.
*Compare with…* in the tab's menu is disabled ("An optimizer (10053) trace has nothing to compare"). The assistant
button (⌘J) opens a panel that says "The assistant does not read optimizer (10053) traces in this version", and *Copy
brief…* in the Tools menu is disabled with its reason; `mtkprof mcp` stops with "mcp: x.trc is a 10053 file; the
assistant and MCP read 10046 traces only in this version" when every file given is a 10053 file. A 10053 file cannot be
followed live: with *Follow as it grows* the engine refuses with "follow: x.trc is a 10053 file (optimizer trace); it
cannot be followed live: open it without follow", and the tab then opens it again without follow by itself (the folder
picker's *Open*, *Open each in a tab* and *Open N as one trace set* open a 10053 file without follow from the start).
A tab's title counts the files the engine opened: `io_waits.trc (+1)` becomes `io_waits.trc` once the session says it
left the 10053 file out. The Reports page of the tab (Tools menu) has the *Text report* (the digest), the *JSON document* (the dumps'
models and the digest's lines) and *Standalone HTML* (*Save…* and *Open standalone HTML*); *CSV (zip)* is disabled
("An optimizer (10053) trace has no statements, calls or waits to export as tables").

**Reports.** `mtkprof report file.trc` (and the text report in the Reports view) prints the **digest**: the trace
without its noise, nothing computed. Per dump, the sql_id and the statement as typed, the altered parameters and fix
controls, the peeked binds, the outline with line numbers and line counts, the landmark lines verbatim with their line
numbers, each version of the transformed SQL pretty-printed, the final plan with its predicates and the hints with
their flags. `mtkprof html file.trc` (and *Open standalone HTML*) writes one HTML file with the same view fed with the
digest: the lines of the digest are in it and nothing else, so the text says "1,234 lines not in this report (lines
2032-3265)" where lines are missing, and search reads the lines in the report only. `-redact-binds` and `-binds none`
apply to the bind sections (*Bind Info*, *Peeked Binds*) of the digest and of the standalone HTML as to 10046 binds: a
value becomes a token of the 10046 kind (`<NUMBER len=2 h=4fc82b26>`, the same for the same value in either kind of
report), and with `-binds none` the digest says "2 binds; values left out (-binds none)" and the HTML's `value=` lines
are empty; literals in the SQL text and in the predicates stay. The view in a tab, on `serve` or in the desktop, reads
the file through the engine's routes and shows the binds as they are in the file; the Open options act on the Reports
page's outputs. `mtkprof lint file.trc` lists the 10053 line kinds and the dumps (line range and sql_id).

## The dump reader

Besides SQL trace records, Oracle writes *diagnostic dumps* into trace files: heap dumps, PGA memory dumps, the error
stack and call stack an errorstack writes, process state, system state, hang analysis, deadlock graphs, incident files, the memory tables of an ORA-04031 or
ORA-04036, the parallel execution trace (`_px_trace`).
They are long and hard to read as they come (a heap dump is one line per chunk of memory, a system state a tree of
state objects per process). The **dump reader** makes such a file navigable, and for the kinds it knows computes a
*reading*: a summary of the part, with every fact linked to its line. It is an add-on beside the 10046 and 10053
views, read best effort; 19c is the tested version.

**What opens there.** A file that holds diagnostic dumps and neither 10046 records nor optimizer dumps opens as a
**dump tab** (the *dump* badge in the tab strip and in Recent). Like a 10053 file it is never part of a trace set:
the folder picker opens it in a tab of its own, and a file given with 10046 files in one request is left out of the set
with the note "x.trc holds diagnostic dumps only; open it on its own" and an *Open x.trc* button. A file in which
nothing is recognised opens there too, as an outline of its header and its other lines.

**From a 10046 trace.** A 10046 trace that holds a dump (an errorstack written on an error, say) opens as a 10046 trace;
its dump's lines are no longer unknown lines (kind *diagnostic* in the Trace view), and the Overview's *Trace* section
carries a note such as "1 diagnostic dump in this file, lines 114-29753" with **Open in the dump reader**, which opens
the same file in a new dump tab. There its 10046 records are runs titled *SQL trace (10046) lines*, and the information
bar says how many record lines the file has, with **Open as SQL trace**, the way back. (On the command line: `mtkprof
report -view diag file.trc`.)

**Layout.** An information bar on top (the file name, what it holds, "2 heap dumps and 1 process state", the release
and version, the lines; for an incident file its id and problem; for another version than 19c "read with the 19c
rules; this file is …" and the number of lines outside any known part), the toolbar, then three columns: the
**outline** with the Bookmarks tab on the left, the **centre**, the **Guide** on the right. A status bar below the
centre: the visible lines, the folds closed and the lines they hide, the selected part. The side panels can be dragged
wider, and hidden with the tab at their edge (kept across restarts).

**The outline** lists the file in order: the *File header*, each section (*Heap dump: pga heap*, *Diagnostic dump
(level 2)*, *System state (level=1)*, …) and the *Other lines* between them, each with its line count. Under a section
are its parts: the titles and banners of an errorstack, its frames, the nested process state and heap dumps, the
processes of a system state, the state objects of a process, the chains of a hang analysis, the extents and free lists
of a heap, the entries of an incident file's table of contents. Parts are asked for when a row is opened, so a system
state with thousands of processes opens at once; a part with more than 2,000 children shows "2,000 of 5,000 shown ·
load more". *Expand* opens three levels, *Collapse* goes back to the first level and the way to the selection. A
section the file ended inside (or a line of another format came first) is tagged *cut*. With a search on, each loaded
row shows its hit count.

**Reading | Text.** The selection decides what the centre shows: click a row of the outline (or a link inside a
reading) and, when that part has a reading, the centre shows it, with a *Reading | Text* switch above (`v`); the choice
is kept across restarts and is *Reading* to begin with. *Text* is the file's own lines, paged from the engine, so a
file of gigabytes scrolls like the Trace view. Scrolling the text moves the where-am-I path above it and leaves the
selection and the reading alone. A part without a reading shows its text.

**The text.** Line numbers are the file's. Click a line to select it (`↑` `↓`, `PageUp` `PageDown`, `Home` `End`);
`g` or the *Go to line* box jumps to a line. **Folds**: the parts that are bulk by default are closed, each as its
heading and one row with its line count and the reason ("2,138 lines · memory around the arguments' and registers'
addresses"): the registers and memory of each frame, the process map, the fixed areas, block dumps, and the like.
Click the heading or press `z` to open or close one; *Unfold all* and *Fold all* in the toolbar. Where am I: above the
text a path of links names the parts that hold the first visible line, down to the deepest, also inside parts the
outline has not opened. The **line map** beside the scroll bar draws the top-level parts as bands, search hits,
bookmarks and the visible range; click or drag on it.

**Search.** The box searches the whole file on the engine (literal; `.*` for a regular expression, `Aa` to match case),
shows "3 / 41", tints the hits in the text and on the line map, and counts them on the outline's loaded rows; it stops
at 10,000 hits and says so. `/` or `⌘F` (`Ctrl+F`) focuses it, `Enter` / `F3` and `Shift+Enter` / `Shift+F3` step,
`Esc` returns to the text.

**The Guide** says what the selected part is: its lines, kind, children, folds, hits and reading, and a fixed text about
its kind of section, written only where the format reference (`docs/trace-format-diag.md`) backs it, with the section it
comes from; otherwise "No guide text for this kind of section". It says how to read a part, never what this dump means.

**The readings.** Each fact links to its line (a click shows it in *Text*).

- **Heap dump.** A header line (descriptor, depth, extents, chunks, lines), then **the check**: the sums of the chunk
  lines against the totals the dump prints, one sentence each: "Chunks sum to 4,707,160 bytes: matches the dump's Total
  heap size", the same for the free lists against *Total free space*, the permanent chunks against *Permanent space* and,
  in an SGA heap, the reserved free lists. The block is **green** when every check that could be made matches, red
  when one differs (with the difference), neutral when none could be made; a check that could not be made says why (a
  dump taken inside a PDB lists that PDB's chunks only, a heap with much free memory lists sample extents only, a
  header without extents lists nothing). Below: the **heap tree** (the selected heap's ancestors, siblings and children
  in its dump, with their sizes; click to go to one), then three tables: *By comment* (the 15-character comment Oracle
  gives each chunk; the shared pool's `KGLH0^80b2c0e9` and its kind are grouped by the part before `^`; the 300
  largest, the rest summed in one row), *By type* (free, freeable, recreate, perm, …) and *Sub-heaps*, each with chunks,
  bytes, share and a bar, sortable. A click on a row marks its chunk lines in the gutter and on the line map and opens a
  stepper ("160 chunk lines of koh-kghu call", previous, next, *In text*, *Clear*). Then the free lists as a histogram
  by bucket, the permanent chunks and the unpinned space.
- **PGA memory summary** (`pga_summary`, the memory part of an out-of-memory trace) and **PGA detail dump**: the dump's
  own tables as tables, sizes as printed with their bytes on hover: the top uses of the process, the private heap
  summary by depth, the instance-wide figures, the memory of each Oracle process (with the session detail the dump
  prints for the big ones), the estimated uses for all processes, swap. The summary's figures are rounded and it prints
  no total, so nothing is checked and no row is green or red.
- **Call stack** (an errorstack, the dump after a deadlock graph, an incident file): the error (the `ORA-` lines; a dump
  taken on request has none), the current statement and its sql_id, the PL/SQL call stack, **the stack as one line**
  (the form `oradebug short_stack` prints, to copy; *include the dump's own frames* adds them), the **frames**
  innermost first with component and offset, the dump's own leading frames (the functions that wrote the dump) folded
  into one row, the open and cached **cursors** with their binds, and the process state and heap dumps inside this
  one, each a link to its reading. Function names are shown, not explained.
- **Process** (a process state dump, or a *Process n* of a system state): the Oracle process (pid, OS pid, program, its
  short stack), **who** the session is (sid.serial, user, container, program, module and action, client), what it
  **runs** (the command and the statement; the statement is found through the library object lock the session holds
  on it, so a system state of level 1, which prints no locks, gives only an address), what it **waits** for and for how
  long, or "Not in wait", who blocks it and who it blocks (a session the dump names links to its process when that is
  in the file), the wait history, and what it **holds**: enqueues (held or requested), transactions with their Block
  List, DML locks, library object locks and pins.
- **System state**: who took it (the oradebug command and the stack of the process that took it, when printed); the
  **blocker tree** as the dump names it (the summary's *Blocked by* and *Final Blocker* lines, the bodies' *Dumping 1
  direct blocker(s)*): the final blocker on top, each session below blocked by the one above, each a card with its wait
  and statement; then the **process table** (pid, name, OS pid, sid.serial, waiting for, time in wait, blocked by, …;
  sortable; a row opens that process's reading). **Idle background processes are hidden** with their count and a
  *show idle background processes* switch (kept); a blocked or blocking session always shows. Idle means the wait event
  is of class Idle in Oracle's event list, or the process has no session; idle rows that show are dimmed. The summary is
  written before the bodies, so a process can have moved on between them; the row says so.
- **Hang analysis**: the chains the analysis reports, each drawn as the same tree of session cards with the head of the
  chain on top, the list of chains most likely to have caused the hang with their signatures, and the *State of ALL
  nodes* table. The `current sql_id` a hang analysis prints is a number, not a sql_id: the reader shows it as the
  *statement id* with the statement text the dump prints beside it.
- **Deadlock graph**: ORA-00060 and the session that wrote the trace (the victim), the cycle drawn as sessions waiting
  for a resource held by the next, the graph as the dump's own table, each waiting session's block, the rows waited on,
  and the diagnostic dump that follows, a link to its call stack reading.
- **SGA memory summary** (an ORA-04031 incident, where the call stack reading links to it; `oradebug dump sga_summary 1`):
  what was asked for, for what and from which heap, how much of the shared pool was free, then **the shared pool by name**
  with exact bytes, the most each has been and its container (sortable; the buttons limit it to one container), checked
  against the pool's extents, by container, by sub-pool and duration, the other pools, the components of the SGA with
  their resizes, the state objects. The dump does not print how large the free chunks are, so it cannot show why a small
  request failed with free memory left; the reading says so.
- **Over pga_aggregate_limit** (ORA-04036): the PGA memory summary with the instance's PGA and its limit (in the
  incident), or what this process asked for last, whether it was interrupted and its call stack (in its own trace file).
- **Parallel execution trace** (`alter session set "_px_trace" = high, all`): a row per parallelizer with the degree
  requested and obtained, and for the chosen one each reduction with Oracle's reason, the wait in the statement queue,
  and per DFO the granules and blocks each server got. It counts scans only. The coordinator's file says why the degree
  is what it is; a server's file has that server's part. Format: `docs/trace-format-px.md`.

**Bookmarks and notes.** `b` (or the bookmark button) bookmarks the selected line, or removes the bookmark; the
*Bookmarks* tab lists them with the part they are in and a note box. They belong to the file by its content identity
and are listed in **Notes**, where *line N* opens the dump reader at that line.

**Keys** (`?` lists them in the view):

| Key | Action |
|---|---|
| `/`, `⌘F` / `Ctrl+F` | Search |
| `Enter`, `Shift+Enter` in the box; `F3`, `Shift+F3` | Next, previous hit |
| `g` | Go to a line |
| `b` | Bookmark the line |
| `↑` `↓`, `PageUp` `PageDown`, `Home` `End` | Move the selection in the text |
| `v` | Reading \| Text (a part that has a reading) |
| `z` | Fold or unfold the part at the selection |
| `?`, `Esc` | The keys list; close it |

The keys act while the view is on screen and the focus is not in a text field, without ⌘, Ctrl or Alt (`F3` and `⌘F`
also from the search box).

**The dump and 10046 marks.** In a 10046 tab a **dump** mark stands beside a statement's sql_id (the Statements list,
the statement's title) and beside a session (the Sessions view) when an open dump tab names that sql_id or that
sid.serial (in a current statement, a cursor dump, a library handle, a session object, a blocker line, a chain, a
deadlock's waiting sessions; the first 300 of each). A click switches to the dump tab most recently shown and selects
the first line of the file that names it. In a dump tab a reading shows a **10046** link beside a statement or session
that an open 10046 tab holds; a click selects the statement in that tab, or the session in its Sessions view. Nothing
is joined: a dump has no times of the trace. Desktop only.

**What a dump tab does not have.** The 10046 views, the filter bar, the Files panel, the time window; Cut (not
offered); *Compare with…* (disabled: "A file of diagnostic dumps has nothing to compare"); the assistant ("The
assistant does not read diagnostic dump files in this version") and *Copy brief…*; follow (the engine refuses: "follow:
x.trc holds diagnostic dumps only; it cannot be followed live: open it without follow", and the folder picker opens such
a file without follow). The *db* connection's reference data does not list dump tabs (a dump has no object, file or
user ids to name).

**Reports.** The Reports page of a dump tab has the *Text report*, the **digest**: the file's facts, the outline to two
levels with line numbers and line counts, and each reading as text (shorter lists than the view's, each saying what it
left out; idle background processes of a system state left out and counted). *JSON document* is the document `mtkprof
json` writes (the file's facts and outline, and the digest). *Standalone HTML* is the dump reader in one file, fed with
the digest: the outline to two levels and the readings it holds, **not the file's text** (the centre says "The text is
not in this report"; open the file in the app or with `mtkprof serve` to read it). *CSV (zip)* is disabled. On the
command line: `mtkprof report file.trc`, `mtkprof html file.trc`, `mtkprof json file.trc`; `-redact-binds` and `-binds
none` act on the bind values of the cursor dumps in the digest and in the HTML, as on 10046 binds (literals in
statement text stay); the dump tab itself shows the file as it is. `mtkprof lint file.trc` lists the line kind
*diagnostic* and the sections with their ranges. `pivot`, `export`, `plan`, `refscript`, `compare` and `brief` stop with
one line for a file of diagnostic dumps.

## Pinned and coloured statements

In **Statements**, a statement can be pinned to the top of the list and given a colour; the
**Trace** view then shows its lines in that colour.

- **Pin**: the pin at the end of a row (it shows on hover and on the selected row), the pin in
  the statement detail's title, or `p` on the selected statement. Pinned rows stay at the top
  whatever the sort, in the sort's order among themselves, with a rule under the last one.
  Pinning does not override a filter: a pinned statement that the filter text, *no SYS*, the
  time window or the session scope hides is not listed, and a line under the header says how
  many are hidden. Pin it again (or `p`) to put it back in its place.
- **Colour**: the swatch beside the pin opens six colours and *None*; `c` gives the selected
  statement the next colour, `C` the previous one (after the last comes no colour). A pinned
  statement takes a colour when you pin it (the least used one); *None* keeps the pin.
- **In Trace**: every line of a coloured statement (its cursor, parse, binds, calls, waits,
  plan) is tinted in its colour in Raw and Formatted, with its colour in the line map at the
  right edge, and `m` / `M` step through its runs of lines, as for a statement highlighted
  with `l`. The statement picker lists pinned statements first, and the command palette
  (⌘K / Ctrl+K) has *Go to pinned …*, *Pin the line's statement* and a colour command per
  colour. Taking a coloured statement out of the highlight in Trace leaves it out there until
  you change its colour; its colour in Statements stays.
- Links to a coloured statement (the breadcrumb, the line drawer, lists) show a dot in its
  colour; the statement popover has the pin and the swatch too.

Pins and colours are kept with the trace's notes (same identity, across restarts and other
paths), listed on the **Notes** page and exported with them. `mtkprof serve` keeps them in the
browser, per trace path. The assistant gets them with the notes, so "look at my pinned
statements" works.

## Notes and bookmarks

Notes belong to a trace's content (its identity), not to its file name: the same trace opened
from another path, re-fetched under another name or opened with other bind options shows the same
notes. They are stored in `annotations.json` in the data folder (see "Files").

Unsaved work survives switching tabs, visiting a page and collapsing the assistant: the text of an open note editor, an unsent chat message and the Statements list's search, sort and *no SYS* are kept in memory with the tab, and are never written to disk, so they are gone when the tab is closed or the app quits.

| Note on | How | Matched by |
|---|---|---|
| Statement | *✎ Add note* next to *Copy SQL* in a statement's detail; the note shows under the title (with a *✎ note* tag) and survives a re-parse | sql_id and SQL text |
| Execution | the ✎ column of the executions table (lit when the execution has a note) | cursor line and execution number |
| Time window | set a window (drag in the minimap or the timeline), then *✎ Annotate window* in the Timeline, with an optional label. Window notes are chips above the timeline; a click applies the window | start and end |
| Line | *Note…* in the selected line's *Actions* menu in Trace (also bookmarks the line); the side panel's *Bookmarks* tab shows the notes, the gutter marks noted lines with ✎ | file and line |
| Line of a 10053 file | `b` in the 10053 view bookmarks the selected line; the *Bookmarks* tab of its left panel has a note box per bookmark | file and line |
| Line of a dump file | `b` in the dump reader bookmarks the selected line; the *Bookmarks* tab of its left panel has a note box per bookmark | file and line |

The **Notes** view of a tab lists them with links (statement → its detail, execution → its row,
window → the Timeline with the window applied, line → the Trace view), edit and delete.
It also lists the pinned and coloured statements, with their pin and colour.

- *Export ▾ → Markdown…*: a readable summary grouped by kind (trace name, identity, times).
- *Export ▾ → JSON…*: `{version: 1, identity, trace, annotations: [...], marks: [...]}` (`marks`: the
  pinned and coloured statements, when there are any).
- *Import JSON…*: merges such a file into this trace's notes and marks (same id or statement: the newer one wins). A
  file written on another trace also works: statements match by sql_id and text, lines and
  windows by number.

## Reports

The **Reports** view of a tab saves what the mtkprof CLI writes for the trace, produced by the
engine: the text report (sort, top N, executions, bind sets, recursive SYS statements, width),
the JSON document, the CSV files (one zip) and the standalone HTML report. **Text report options** opens
beside the formats or below them in a narrow window. Collapse it for a summary of the current
values. *Defaults* resets them. Each *Save* button opens a file dialog with a name based on
the trace. The dialog starts in the folder of the last save or import, or the downloads folder
on first use. Large files are streamed to disk. *Open standalone HTML* writes the report to `reports/` in the app's cache
folder (see "Files") and opens it in the default browser. Errors show under the list.

A live session's model is the aggregate one: its text report has no executions tables ("bind
sets 0" in the Volume line) and its JSON/HTML documents have no fact tables. Use the CLI on the
file for those.

## Cut

The **Cut** view (Tools menu) writes a new trace file from a part of the trace: the calls in the
time window and the sessions or files selected (*Calls in the window*), or one statement's calls
(*One statement*). With several files and no window it joins them into one file, like `trcsess`
but keeping every header line and session marker.

A cut never splits a call: a window edge inside a call keeps the whole call (the time strip
hatches what that adds), and each call keeps its waits, binds and recursive SQL. What the kept
lines need from elsewhere comes with them: the file header, the session markers in force, the SQL
text of the cursors they use and their plans. The map shows where every block of the new file
comes from: the source on the left, the new file on the right, a band between them per block,
colored kept, borrowed from before the cut, borrowed from after it, or generated. Hover a block,
a band or a label to see its lines and why it is there; *Show in Trace* opens the source lines.

Drag on the time strip to set the window (it is the window every view shows; *whole trace*
clears it). Options: *Whole executions* widens to every call of a kept call's execution; *Bind
values* Keep, Mask (each value becomes a token of its type, length and a hash, equal values
keep equal tokens: for sending the file to someone) or None; a tab opened with redacted values
offers only Mask and None. *Plans from outside the cut* and *Provenance lines* (a few
`mtkprof cut:` lines in the header saying where the file comes from) can be turned off.

*One statement* picks from every statement with calls, longest first; type a sql_id or part of
the SQL text to find one. While a changed selection is planned, the map shows the previous plan
dimmed with *Planning…*, and *Save as…*, *Open as new tab* and the check wait for the new plan.
In a live tab every new snapshot is planned again the same way; a check you asked for (a big
cut) is not re-run by itself on the next snapshot.

The side panel's *Re-parse check* writes the file, parses it back and compares its calls, waits
and wall clock with the selection: a tick means the file holds exactly what the map shows. It
runs by itself for a new file under 256 MB; a bigger one is checked when you ask (the engine
refuses an unasked check over 1 GB). *Save as…* asks where; *Open as new tab* writes it to
`cuts/` in the app's cache folder and opens it.

**Cuts folder.** `cuts/` in the app's cache folder belongs to the app: every *Open as new tab*
writes a file of its own there, `<trace>-cut-<yyyymmdd-hhmmss>.trc` (`-2`, `-3` for a second
cut in the same second), so an earlier cut's tab keeps its file and its results; the file is
written whole under a temporary name first. On start the app deletes the files of the folder
that no open tab and no recent entry references and that are older than 7 days. Save a cut you
want to keep with *Save as…*.

## Saved pivots

Saved Pivot configurations, shared by all traces. In a tab's Pivot view, *Saved ▾ → Save current
as…* stores the fact table, dimensions, sort, row limit and the scope: the time window (as an
offset from the trace start), the session-context filter, the statement and event filters and
the idle toggle. Choosing a saved one in any tab applies it; what that trace does not have (a
session, a statement, an event, a window past its end) is left out and the Pivot view says so.

*Manage…* in the same menu renames (click the name), deletes, and offers *Export…*
(`mtkprof-library.json`, `{version: 1, pivots: [...]}`) and *Import…* (same id: the newer one
wins). The list (the library) is kept in `library.json` (see "Files"). The library is exported on
its own; the connections file does not include it, a backup (*Settings → Backup*) does.

## Assistant

The desktop app configures `mtkprof mcp` as a bridge to the open trace when
it launches a CLI assistant. No separate MCP registration is needed. To use
the tools from your own client without the desktop app, see the
[MCP guide](MCP.md).

*Settings → Assistant* sets up the model providers the assistant talks to, and shows the CLI
agents the engine can run.

- **OpenAI-compatible**: a `/chat/completions` endpoint (OpenAI, vLLM, Ollama, LM Studio,
  LiteLLM, ...). Base URL up to the version (`http://localhost:11434/v1`), a model, *API key* or
  *no key*, and extra headers (`Name: value` per line).
- **Claude Code**: the `claude` CLI with its own login. It runs in an empty temp directory with
  no tools but mtkprof's (through `mtkprof mcp`), none of your Claude settings, and writes no
  transcript. Model: empty for the CLI's default.
- **Codex** (*Experimental*): `codex exec` with your own Codex home; see "Codex notes" below.
  Sign-in: the CLI's own login, or an OpenAI API key asked like any key (passed to codex as
  `CODEX_API_KEY`).

*CLI agents* lists `claude` and `codex` as the engine finds them on its PATH: version, login
state and path, or *not found*. On macOS and Linux the app starts the engine with your login
shell's PATH (`$SHELL -l -i -c`, 3 s at most) plus `/opt/homebrew/bin`, `/usr/local/bin` and
`~/.local/bin`, so a CLI your terminal finds is found when the app was started from the Finder
or a launcher too.

*Test* runs one short conversation ("reply OK") on the open trace (the tab Settings was opened
from, else the first one) and ends it: it passes when the model answers. With no trace open it
is off. It asks for the key when none is held. A CLI test runs one turn of the CLI (codex: about
70 to 90k input tokens).

### The chat panel

**⌘J** (Ctrl+J elsewhere) or *Assistant* in the top row opens the chat beside the views of the
tab; it is per tab, closed by default, and its dragged width is kept with the tab's panes in
`workspace.json`. Pick a provider: those of Settings, then the `claude` and `codex` CLIs the
engine found (with their own login; Codex is marked experimental).

- The first message about a trace to a provider shows what leaves the machine and asks; nothing
  is sent before *Agree and send*. The answer is remembered per trace (content identity) and
  provider.
- Answers stream in. Each tool call is a row: its arguments and, opened, exactly the text the
  model was given. Under each answer: the tokens in, cached and out; the chat's total is above
  *Send*. *Stop* ends the turn and keeps what came so far.
- Answers are Markdown rendered by the app itself (no HTML: markup in an answer shows as text).
  Only `https:` links open (in the browser) and `mtkprof:` links become chips. A chip opens what
  it cites in the views (a statement, an execution, a wait event, a time window, sessions, a
  trace line) as a click in the views would, so Back returns; one this trace has nothing for
  shows as dashed text marked `?`.
- *Show me*: when you ask the assistant to show something, it calls the `show` tool and the app
  moves the tab's views there as a chip would, after it has kept the views as they were in the
  tab's history. The chat row says *Moved by the assistant* with **Back** (⌘[ too); Back is on
  the latest move only, while the views still stand where it left them. A Pivot is set from the
  intent (fact, dimensions, measure, the one statement or event). With *Settings → Assistant →
  Ask before moving the view* on, the row stays a chip (*Asked to show*) and the views move on
  your click. A place this trace does not have leaves the views alone and shows as *Could not
  show … Not in this trace: statement*. An intent moves only the tab the question was asked in,
  and only while that tab still shows the trace the chat is about.
- **Save as note** under an answer attaches it, as a note (with *From the assistant (provider)*
  on top and the links as their labels), to the statement, execution or time window its links
  name; a menu lists them when it names several, and it is off when it names none. A place that
  has a note gets the answer after it, and saving the same answer twice changes nothing. The
  notes are the ones of *Notes*: kept per trace in `annotations.json`.
- The chat of each trace is kept in `assist.json` (by content identity, the 30 most recently
  used traces), never in a backup. A live trace's chat lasts until the tab closes. *New chat*
  starts over. When the engine's conversation is gone (engine restart, idle session closed,
  another provider), the next message starts a new one carrying the earlier questions and
  answers.

### Privacy and security

- Nothing about a trace is sent to a provider until you agree, once per trace and provider.
  *Test* is a send you start yourself: the provider sees the trace's file names and may call the
  analysis tools on it.
- Bind values are masked by default (*Bind values sent to the assistant*: each value becomes its
  type, length and a hash salted per conversation; the same value matches within one
  conversation). *keep* sends them as traced. SQL text, literals included, is never masked.
- The model reads the trace only through mtkprof's analysis tools, and the chat shows every tool
  result it was given.
- A provider definition holds no secret. A header whose name looks like a credential (auth, key,
  token, secret, password, cookie) or whose value starts with `Bearer`/`Basic` is refused, and so
  is a base URL with a user, a query or a fragment: the key goes through the key prompt.
- The key prompt asks for a provider's API key on first use. In the app, *Remember in keychain*
  (on by default) stores it encrypted in the app's data folder (`secrets.json`), with the
  encryption key in the OS keychain (Keychain on macOS, DPAPI on Windows, the Secret Service or
  kwallet on Linux), account `assist:<provider id>`. The app's shell reads it there and answers the engine itself, so a
  stored key never reaches the web page, `settings.json`, a backup or a log. Unchecked, the key
  lives only in the engine's memory until the engine stops. With no keychain (Linux without a
  Secret Service) the prompt says so and the key is kept in the app's memory until it quits.
- *Forget key* drops the key from the engine and the keychain. A key the provider refuses during
  *Test* is forgotten; so is the key of a provider whose base URL, kind or sign-in changes, or
  that is removed.
- Provider ids are random, so a remembered key never answers for a new provider. A key is also
  bound to the endpoint it was typed for (the provider's kind and base URL): the shell reads the
  open prompt from the engine and answers only when its endpoint matches, else the prompt asks.
  The engine holds a typed key the same way.

### Codex notes

Codex runs with your own `~/.codex` (`CODEX_HOME`), so mtkprof confines it per run:

- It is labelled experimental.
- Every MCP server in your `config.toml` is switched off by name (the file is read, never
  written, before each run, so a server you add later is switched off too); plugins, hooks,
  `view_image`, image generation, multi-agent, web search and the shell are disabled; the
  sandbox is read-only and the approval policy is forced to *never*, so file writes are
  rejected. mtkprof's own server is the only one left.
- Your `~/.codex/AGENTS.md` instructions still apply to mtkprof's runs.
- mtkprof never reads, copies or links `auth.json`; codex uses its own login.
- `--ephemeral` keeps trace data out of `~/.codex/sessions`, so each turn resends the
  conversation so far.
- A codex turn costs about 70 to 90k input tokens before any trace data (claude: about 7k).

## Connections

*Connections* (the plug icon, top right) keeps ssh hosts and Oracle logins for fetching traces.
Its toolbar has *+ Add ▾* (*ssh host*, *Oracle database*, *Import from file…*), *Team file ▾* and
*Export…*; with none yet, the page also offers *ssh host*, *database* and *Import…* in the middle,
each explained. Details of the protocol, grants and what was verified:
[`docs/REMOTE.md`](REMOTE.md).

**No secrets at rest.** A definition has no password field. Passwords, key passphrases and
one-time codes are asked when a connection is used (a dialog; an unknown ssh host key shows its
fingerprint). A password or passphrase is asked once per connection per run and kept only in the
engine's memory until the app quits, the connection is deleted or you choose *Forget
credentials*. One-time codes and host-key answers are never kept. After an engine restart,
credentials are asked again. Nothing from a prompt is logged.

A prompt stays on screen until the engine has taken the answer. While it is being sent the card is
greyed (*Sending...*); if the answer could not be delivered (the engine is busy or gone, a network
error) the card stays with the error, the field kept, and offers *Retry* (the same answer) and
*Cancel*. If the prompt turns out to be gone already (answered elsewhere, timed out) it just closes.
An assistant API key is typed to the engine first and put in the keychain only once the engine
accepted it, so a failed delivery stores nothing.

### ssh

- *Test* runs `uname -sr`.
- The remote browser lists the trace directories it finds (`$ORACLE_BASE`, the homes in
  `oratab`) and any directory you type, with the columns of what the trace files hold (From, To,
  Traced, Sessions: "Remote picker columns" above).
- Select files and *Open*: opens them in a tab, as *Open from ssh host…* on the open screen does (both
  use this listing); the tab remembers the connection and the remote paths, so it opens again after a
  restart. Several files are one trace set. The files are copied into the index cache first. For
  compressed files (`.gz`, `.zip`) *Open* reads *Fetch and open the copy*: the copy is made as for
  *Fetch* and opens as a local tab when it is done (open screen, "Compressed files on a host");
  compressed and plain files together cannot be opened, and *Follow* is disabled for a compressed file.
- *Fetch* copies files and keeps the copy, opening nothing (gzip in transit with the checkbox, resumes a
  partial local copy). Files go to `remote/<connection>/` next to the index cache folder (see "Files"),
  and the jobs panel's *Open* on a finished copy opens it as a local file: that tab does not say it came
  from the host. There is no *open when done* any more: *Open* does it, keeps the origin, and does not
  leave a second copy.
- *Follow* one growing file: a **live** tab; closing the tab stops the follow.

| Transport | What |
|---|---|
| `auto` (default) | the system `ssh`/`sftp` (your `~/.ssh/config`, agent, bastions, ControlMaster); falls back to the built-in SSH for the rest of the run if `ssh` ignores askpass |
| `cli` | the system ssh only |
| `lib` | the built-in SSH only. Reads `Host`, `HostName`, `User`, `Port`, `IdentityFile` from `~/.ssh/config`; no `ProxyJump`, `Include`, `Match` |

**Windows**: Windows 11's `ssh.exe` is reported to ignore `SSH_ASKPASS`, so `auto` may switch to
the built-in SSH. This is implemented and tested with a fake ssh, not yet confirmed on a real
Windows 11 machine (`docs/REMOTE.md` § Open). On a Windows OpenSSH *server* only the built-in
SSH can list and fetch; diag and follow need a POSIX shell.

### db (Oracle login, no OS access needed)

- *Test* shows the version and ADR home.
- *Sessions* lists `V$SESSION` with *Trace on/off* (waits, binds, plan_stat) through
  `DBMS_MONITOR`.
- *Trace files* lists the ADR's files, with *Fetch*. The ADR view is slow (about 0.4–1 MB/s; a
  117 MB trace took 301 s on the lab): the job says when a fetch passes ~200 MB; fetch anything
  over that over ssh. A file listed but returning no lines belongs to a container the user cannot
  see.
- *Fetch reference data* runs the `refscript` queries for an open trace and applies the result
  to its tab (object, datafile and user names, plans). *Apply bundle from directory…* takes a
  bundle made by `mtkprof refscript` + SQL*Plus. *Paste script output…* needs no connection: the
  Import names dialog (below). The bundle is kept per trace identity, applied to every open tab of
  the trace and re-applied whenever the trace is opened.
- Username/password over TCP or TCPS. No sysdba, wallet or Kerberos. Grants needed:
  [`docs/REMOTE.md`](REMOTE.md) § Privileges. Without `SELECT_CATALOG_ROLE`, reference data falls
  back to the `ALL_` views for objects and users (the job message lists what was skipped).

### Import names (no connection)

Object, datafile and user names (and, if asked, plans) from a script you run yourself: the dialog
opens from the I/O map (*Import names…* in the Objects and Display tabs), the statement inspector
(an obj# without a name) and Connections › Reference data › *Paste script output…*.

1. *Copy script* or *Save names-<trace>.sql…* (*Execution plans too* adds DBMS_XPLAN). It is
   one read-only PL/SQL block; run it in SQL*Plus, SQLcl or SQL Developer (Run Script) as any
   user: without `SELECT_CATALOG_ROLE` it reads the `ALL_` views and says so.
2. Paste everything it printed (or *Open saved output…*); the dialog counts what it found and
   warns when the copy looks cut off. *Apply names* (⌘↩) sends it to the engine, which adds it to
   the trace's kept bundle (a pasted name replaces the kept one, the rest stays) and reloads the
   tab, and every other tab of the same trace. The tiles on top show how many of the trace's objects, datafiles, users and plans are
   named; the script's notes (what it could not read) are listed under the result.

The format: [`docs/REF-BUNDLE.md`](REF-BUNDLE.md) § Paste.

### Jobs, sharing, team file

- **Jobs** (bottom right of the Connections page): fetches, follows and reference-data runs, with
  progress, cancel and *Open*.
- **Export…** writes `mtkprof-connections.json` (`{"version": 1, "connections": [...]}`, no
  secrets). **Import…** adds a file's definitions (same id: replaced).
- **Team file** (the *Team file ▾* popover in the toolbar: its path or *none*, *Choose…*,
  *Clear*; e.g. a file in a shared repo checkout): re-read every 5 s and merged read-only (*team*
  badge). *Override locally* copies an entry so you can edit it; *Revert to team* drops the copy.
  Problems in the file are listed in the popover (the button shows a *!*); a broken file keeps the
  last good list.

## Settings

Sections, in this order, each with its actions inside it:

| Section | What it holds | Applies |
|---|---|---|
| Opening traces | the default bind values (keep · redact · none) and salt of the open options; *Start empty* (do not re-open last run's tabs) | next open; next start |
| Appearance | System follows the computer: Light by day, Graphite in dark mode. Choose Light, Sand, Glacier, Dark, Midnight, Plum or Graphite for a fixed theme. | at once |
| Assistant | bind values sent (mask · keep); *Ask before moving the view*; providers with *Test*, *Forget key*, *Edit*, *Remove*; the CLI agents found (see "Assistant") | at once |
| Engine | Cache location (*Change…* picks a folder, *Default* resets), cap (GiB), *Restart engine*; then the facts: version and protocol (and the protocol the app speaks), binary, listening address, status, uptime | location and cap after *Restart engine* |
| Plan visualizer | Where *Open in plan viz* opens plans: *Built-in* (default: the visualizer that ships with this version, in a window of the app, offline, links up to 2 million characters), *Hosted* (the GitHub Pages site, in the system browser) or *Custom URL* (any http/https copy, e.g. a local `npm run dev` of the visualizer, in the system browser). An invalid URL is flagged as typed and never replaces the saved one. The plan ⚙ in a statement opens this section | at once, every tab |
| Index cache | usage bar, *Refresh*, *Wipe cache…*; a folded rollout with the entries and *Remove* (see "Index cache") | at once |
| Backup | export and import of connections and the library (below) | at once |
| About (a folded rollout) | app version, the data and log folders; *Check for updates on start*, *Check now* (or *Download*), the releases page | at once |

*Restart engine* restarts the engine with the new settings; open tabs re-open from the cache.

### Updates

Since v0.6.0 the app asks the [releases page](https://github.com/davidbudac/modern-tkprof/releases)
for a newer version a few seconds after every start (turn it off in *Settings → About → Check for
updates on start*). When there is one, a note at the bottom right offers:

- **Install and restart** (since v0.10.0): downloads the update, checks that it is
  signed by mtkprof (the app refuses anything else), installs it over the app and starts it again;
  your tabs, settings, notes and connections stay. On macOS it replaces the app where it is (keep it
  in Applications, or another folder you can write; not on the disk image). On Linux the AppImage
  replaces itself; the `.deb` asks for your password (`pkexec`). On Windows the installer runs
  silently and starts the app (not offered yet: it has not been tried on Windows).
- **Download**, where the app cannot install it there (the note says why): opens that release's
  page; install the installer for your system over the app.
- **Later**: hides it until the next start.
- **Skip this version**: never offers that version on start again (*Check now* still finds it).

*Settings → About → Check now*, and on macOS *mtkprof → Check for Updates…* in the menu bar, check
at any time and say what they found (the menu's answer is a note too: up to date, the new version
even if you skipped it, or why the check failed). The app needs to reach
github.com; a failed check is only written to the log. v0.5.0 and earlier have no updater:
install the next release by hand once. v0.7.0 to v0.9.1 only offer *Download*: install the next
release from its page once; it installs the ones after it itself. On macOS an update of the
unsigned app (v0.10.0 and earlier) asks again for what you allowed mtkprof (a remembered Assistant
key, folders): macOS knows an unsigned app only by its exact build. The signed app keeps them across
updates; the update from v0.10.0 to it asks one last time.

**Coming from v0.6.0** (the last build of the old shell): its *Install and restart* moves you to
the new app once, on macOS and Linux; your tabs, settings, notes, connections and index cache
carry over. On Windows install v0.7.0 by hand: its installer removes the old app first (your data
stays). An API key the old app remembered is taken over on macOS the first time it is needed
(macOS asks you to allow mtkprof to use it); on Windows and Linux type it once more.

### Backup

*Settings → Backup* exports connections and the library together
(`mtkprof-desktop-backup.json`, `{"mtkprof-desktop": 1, "connections": [...], "library": [...]}`;
no passwords) and imports such a file with the same merge rules (connection: same id replaced;
saved pivot: same id, newer wins), then says how many came in.

The optional checkboxes apply to both export and import. Selecting any writes version 2:

- Notes and bookmarks for all trace identities; imports merge newer entries and update open tabs.
- Appearance and opening defaults: theme, bind mode and start-empty preference.
- Workspace path references. Imported references appear in Settings with an explicit
  **Open reference** button; they never open automatically and use the current bind defaults. A
  reference to a file on an ssh host names its connection (by id); it opens through that connection and
  is a different reference from the same path on another connection or on this computer.

The default remains version 1 with just connections and pivots. Neither version includes raw
traces or credentials; optional settings exclude redaction salts, cache paths, engine URLs,
team-file paths and the assistant's providers (their URLs and headers). Notes and paths may
themselves contain sensitive information. References point to the original computer, so missing
files must be located there or copied separately.

## Index cache

Parsing a big trace takes time; the result (model, indexes, line index) is kept in the index
cache, so the same file opens again in about a second. An entry is keyed by the file contents
(size and the first MiB of each file) plus the open options, not by path, so a changed file is
parsed again.

| | |
|---|---|
| Default location | `<cache dir>/com.davidbudac.mtkprof/mtkprof`, i.e. Windows `%LOCALAPPDATA%\com.davidbudac.mtkprof\mtkprof`; macOS `~/Library/Caches/com.davidbudac.mtkprof/mtkprof`; Linux `~/.cache/com.davidbudac.mtkprof/mtkprof` |
| Size | about the size of the traces |
| Cap | 20 GiB by default; the least recently used entries are removed beyond it |
| Change | *Settings → Engine → Cache location* / *Cap*, then *Restart engine* |

*Settings → Index cache* shows the usage bar, *Refresh* and *Wipe cache…*, and under them a
rollout (*5 entries*, folded) that lists the entries (the first source file with its folder below,
`(+N)` for a set, the full list in the tooltip; size; last use as "3 h ago" with the exact time
in the tooltip; whether an open tab uses it), removes one, or wipes all (entries in use are
kept).

## Files

| What | Windows | macOS | Linux |
|---|---|---|---|
| settings, workspace, notes, library, connections, assistant chats (the data folder) | `%APPDATA%\com.davidbudac.mtkprof\` | `~/Library/Application Support/com.davidbudac.mtkprof/` | `~/.local/share/com.davidbudac.mtkprof/` |
| logs | `%LOCALAPPDATA%\com.davidbudac.mtkprof\logs\` | `~/Library/Logs/com.davidbudac.mtkprof/` | `~/.local/share/com.davidbudac.mtkprof/logs/` |
| standalone reports (`reports/`) | `%LOCALAPPDATA%\com.davidbudac.mtkprof\reports\` | `~/Library/Caches/com.davidbudac.mtkprof/reports/` | `~/.cache/com.davidbudac.mtkprof/reports/` |
| index cache; fetched traces (`remote/`) and reference bundles (`ref/`) in the folder above it | see "Index cache" | | |

Traces opened from an ssh host are copied next to the index cache folder, into
`remote/<connection id>/<first 12 hex digits of the hash of the remote folder>/` (one copy per remote folder: two files of one name
in two folders do not meet), and the Connections page's *Fetch* keeps its copies in `remote/<connection id>/`. An open
continues or reuses a copy by its size. A copy that reached its full size has a small marker file beside
it, `<name>.mtkprof-complete`; it lets a tab open from the copy when the host is away.

In the data folder: `settings.json` (the settings above), `workspace.json` (open tabs and the
recent list), `annotations.json` (bookmarks and notes per trace, keyed by its content identity),
`assist.json` (the assistant's chat and consents per trace; never in a backup), `library.json`
(saved pivots), `connections.json` (connection definitions, the team file path, last test
results), `dialog-dirs.json` (the folders the open and save dialogs start in). In `workspace.json` a trace set from an ssh host
has `"remote": {"connection": "<id>"}` next to its `paths` (the paths on the host); a set from this computer has no
such field, and a file written before it existed loads as it is. Nothing in them is secret: a remembered assistant key is in the OS keychain (service
`com.davidbudac.mtkprof`), not here. Deleting them resets the app. *Settings → About* shows the
exact data and log folders, *Settings → Engine* the engine binary. `reports/` can be deleted at
any time.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Toast "Engine stopped, restarting…" then "Engine restarted" | The engine exited unexpectedly. The shell restarts it at once, after 1 s, after 5 s and re-opens the tabs. Credentials are asked again. The cause is in the log. |
| Blocking panel "The engine is not running" | Start failed (no ready line within 10 s), a protocol mismatch, or a fourth crash within a minute. The panel shows the error; *Retry* restarts. |
| `protocol mismatch (engine N, app 1)` | App and engine come from different builds. Reinstall one release; app and engine move together. |
| Linux: the app does not start or exits at once | The AppImage needs FUSE 2 (`sudo apt install libfuse2`). Without a Secret Service (GNOME Keyring, KWallet) the app runs, but a remembered assistant key lasts only until it quits. In a root shell or container Chromium's sandbox fails: run it with `--no-sandbox`. |
| Index cache full or suspect | *Settings → Index cache → Wipe cache…*, or delete the cache folder with the app closed. Everything is parsed again on the next open. |
| Fetch from a database is slow | ADR views read 0.4–1 MB/s. Use an ssh connection for files over ~200 MB. |
| ssh asks for the password again and again | The password was rejected (a wrong one is asked again up to three times), or the engine restarted. |
| Something else | *Settings → About* shows the log folder; the engine's stderr is in the log too. |
