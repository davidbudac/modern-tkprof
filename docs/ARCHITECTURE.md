# Architecture

`mtkprof` is a modern replacement for Oracle's `tkprof` and Trivadis' TVD$XTAT:
it parses raw SQL trace files (event 10046 / `sql_trace`), builds a
dimensional model of everything in the trace, and renders it as text,
JSON and an interactive web UI.

## Decisions

| Decision | Choice | Why |
|---|---|---|
| Core language | Go, pure (no cgo) | Must run on Linux, Windows **and AIX** DB servers as a single static binary, like `tkprof`. Go cross-compiles `aix/ppc64`, `windows/amd64`, `linux/{amd64,arm64}`, `solaris/amd64` from one machine. Rust has no usable AIX target; Java would pin us to the JDK 8 shipped in `$ORACLE_HOME`. |
| Trace format scope | Oracle 19c and later | Older line variants (pre-11.2 cursor numbers, `p1=/p2=/p3=` only waits, old bind blocks) are not a goal. The parser is lenient, so most of them still work, but they are not tested. |
| UI | TypeScript + Vite, embedded into the Go binary (`go:embed`) and into self-contained HTML reports | A DBA can run `mtkprof html trace.trc` on the server, copy one `.html` file to a laptop and explore it offline. `mtkprof serve` gives the same UI live. Trace data never leaves the machine. |
| Data model | Star schema in memory: fact tables (calls, waits, binds, plan lines, transactions, errors) + dimensions (statement, cursor instance, session context, event, object, time) | "Break it down by dimensions and measures" is the whole point. Every fact row carries the ids of its dimensions so any slice is a group-by. |
| Analysis | Done in Go, exported pre-aggregated + raw facts to the UI | Fast for multi-GB traces; the UI stays a thin, responsive explorer. Raw facts are also exportable as CSV/NDJSON for DuckDB, Excel, etc. |

## Pipeline

```
trace file ──► internal/trace (streaming line parser, emits typed records via a Handler)
           ──► internal/model  (Builder: cursors, statements, call hierarchy, wait attribution,
                                 bind sets, plan trees, session context, wall-clock anchoring)
           ──► internal/analyze (resource profiles, per-statement stats, executions, group-bys)
           ──► internal/report  (text report, JSON document for the UI, CSV export)
           ──► web/             (Vite + TS explorer, embedded)
```

An optimizer (10053) trace is not a 10046 trace and takes a path of its own (§ The 10053 reader):

```
trace file ──► internal/trace  (SniffFile / internal/peek: the file's kind; the parser counts dump lines as "optimizer")
           ──► internal/opt    (one streaming scan: File + a Dump per optimizer dump; text digest)
           ──► api/doc "opt" field, or the routes api/opt/dump and api/opt/text of the session
           ──► web/ OptSource  ──► web/src/lib/views/opt (OptView)
```

### internal/trace — line parser

* Reads with a large buffered reader, line by line, no regexes on the hot path.
* Recognises every 19c line kind: header, `*** ` markers (timestamp, SESSION ID,
  CLIENT ID, SERVICE NAME, MODULE NAME, ACTION NAME, CLIENT DRIVER, CONTAINER ID,
  dump-size / continuation markers), `PARSING IN CURSOR … END OF STMT`,
  `PARSE/EXEC/FETCH/CLOSE`, `WAIT`, `STAT`, `BINDS` (full bind blocks incl.
  `No oacdef`, hex dumps, multi-line values), `XCTEND`, `ERROR`, `PARSE ERROR`,
  `LOB*` calls, `RPC CALL/BINDS/EXEC`.
* Unknown lines are reported with line numbers, never fatal.
* Numbers are parsed from byte slices; event names and SQL ids are interned.

### internal/model — the dimensional model

Facts (slices of structs, referenced by index):

| Fact | Grain | Key measures |
|---|---|---|
| `Call` | one PARSE/EXEC/FETCH/CLOSE/LOB*/RPC/XCTEND line | c, e, p, cr, cu, mis, r, plus self-time (e minus recursive children) |
| `Wait` | one WAIT line | ela, p1..p3, obj#, attributed call |
| `Bind` | one bind value in one BINDS block | position, type, value (TIMESTAMP / INTERVAL memory dumps are decoded at build time: `model/bindtypes.go`), kind, typed (ISO 8601) |
| `PlanLine` | one STAT line | cnt (rows), str (starts), cr, pr, pw, time, cost, size, card |
| `Transaction` | one XCTEND | rlbk, rd_only |
| `Error` | ERROR / PARSE ERROR | err code |

Dimensions: `Statement` (sql_id, hash, text, command type, parsing user, depth),
`Cursor` (one PARSING IN CURSOR instance), `Context` (session id, client id,
service, module, action, client driver, container; a new snapshot whenever a
marker changes it), `Event` (name, wait class, parameter names), `Object`
(obj#), wall-clock time (derived from `tim` and the nearest `*** timestamp`).

Rules that give the model its meaning:

* **Cursor instances**: a cursor number (`#…`) is reused; each `PARSING IN
  CURSOR` opens a new instance. A call for a number with no open instance
  gets an implicit instance bound to an "unknown statement".
* **Recursion hierarchy**: a call line is written when the call *completes*,
  so every call at depth `d+1` that completed since the previous depth-`d`
  call is a child of the next depth-`d` call. Parent resources (`c`, `e`,
  `p`, `cr`, `cu`) include children; the model computes self-time to avoid
  double counting.
* **Plans**: a plan is one STAT dump of a cursor instance, from `id=1`. Its
  lines are mostly adjacent; across other lines (the optimizer's, in an
  interleaved 10053 trace) a line still belongs to it when its id goes on and
  its parent is in the dump (`Builder.continuesPlan`). Every plan line keeps
  its own trace line (`PlanLine.Line`): readers must not count from
  `Plan.Line`.
* **Commits in the hierarchy**: an `XCTEND` line prints no `dep`. It is taken
  as one deeper than the call line before it (that is below the COMMIT, which
  was parsed or last run at its own depth), becomes the child of the next call
  of a lower depth like any recursive call, and is never a parent: the calls
  written before it belong to the same parent it does. A commit with no call
  before it is at depth 1.
* **Wait attribution**: `WAIT #n` lines precede the call line of cursor `n`
  they belong to. Position, not class, decides where a wait counts: one whose
  `tim` is outside the call's `[tim-e, tim]` (think time, `SQL*Net message
  from client`) is flagged `Between` and summed in `Call.IdleEla`; one inside
  it is in the call's `e` and summed in `Call.WaitEla`, idle class or not (the
  `PL/SQL lock timer` of `dbms_session.sleep`, PX dequeues of a slave call).
  Without timestamps, for an XCTEND (no time window) and for a wait that finds
  no call, the class decides (idle = between). `Wait.Idle` keeps the class:
  the ledger rows, `idle=0|1` and the in-call-idle finding use it. So every
  idle total (`StmtStats.IdleUs`, the profiles' `IdleUs`, `ContextStats`,
  timeline buckets, PX totals) is between-call time only, and a statement's
  response time `elapsed + idleUs` counts a sleep once.
* **Synthetic statements**: `XCTEND` becomes a COMMIT/ROLLBACK statement,
  LOB calls become one statement per LOB operation kind, so they show up in
  profiles like everything else (tkprof silently drops them).
* **Wall clock**: `tim` is microseconds from an unspecified origin; every
  `*** <timestamp>` marker re-anchors it.
* **Bind redaction**: `RedactBinds` (`redact.go`) is a post-pass over
  `Binds` run by the CLI before any output, so every format agrees. `redact`
  replaces values with `<TYPE len=N h=8-hex SHA-256>` (dumps:
  `<TYPE dump len=N>`; NULLs and metadata kept). `-redact-salt S` (implies
  `redact`; `RedactBindsSalt`) hashes `S + 0x00 + value` instead, so equal
  values still match across traces with the same salt but cannot be looked up
  in a table of known-value hashes without it. `none` empties `Binds` and
  `BindSets` and sets every `Call.BindSet` to `None`. The mode is recorded
  in `Diag.BindMode` (`kept|redacted|none`) and in `Diag.Notes`.

* **Bind value decoding** (`bindtypes.go`): `Builder.Binds` turns the memory
  dump of a TSLTZ / INTERVAL YM / INTERVAL DS (and, should a version print
  them, TIMESTAMP / TSTZ / DATE) bind into text (`+03 04:05:06.789000000`,
  `-123-11`, `2024-07-01 22:59:59.5 (database time zone)`) and clears
  `IsDump`; an undecodable dump stays a dump. `Bind.Kind()` (from `Dty`) and
  `Bind.Typed()` (computed from `Value` on demand, so a redacted value never
  has one) give the ISO 8601 form: `P3DT4H5M6.789S`, `-P1Y6M`,
  `2024-02-29T13:14:15.123456+02:00`, `1999-12-31T00:00:00`; a restricted
  ROWID prints as the base-64 rowid with data object `AAAAAA`. The JSON binds
  table has a `kind` column (0 string, 1 number, 2 date, 3 timestamp,
  4 interval, 5 raw, 6 rowid, 7 other) and a `typed` string array (omitted when
  no bind can have one); `/api/executions` binds and `binds.csv` carry
  `kind` / `typed` too. Limits: RAW is printed by 19c one byte short (shown
  with a trailing `…`, no typed form); timestamps printed as NLS text keep the
  2-digit year (typed uses the RR rule), DATE text cut at 18 characters
  yields minute precision; TSLTZ has no offset (database time zone unknown);
  TSTZ regions show the UTC instant and the region id.

### Trace sets: file chains, sessions, PX (`internal/model/files.go`, `px.go`)

`model.BuildFiles(paths, opts)` is the entry point for everything the CLI
builds; `model.Build(path)` is the single-file case (`NoFollow`) and produces
the same model as before. Steps:

0. Compressed inputs are plain files by now (`internal/unpack`, DESIGN §
   Compressed traces): `unpack.Inputs(ctx, base, paths, progress)` writes the
   gzip files and zip members to `<base>/mtkprof-unpack-<pid>-*/<n>/` (one
   directory per archive, so a chain is not looked for in another one) and
   returns `Files` (what to read), `Labels` (what to call them) and `Notes`.
   The model is built from `Files`; `Model.SetSources(Labels)` then turns
   `FileEntry.Path` into the label. **Code that opens a file uses
   `FileEntry.Src()`, code that shows one uses `Path`.** `src` is not
   persisted: a cache entry read back gets its labels from the open.
1. `ExpandInputs`: directories become their `*.trc` (non-recursive, sorted),
   duplicates (by absolute path) are dropped.
2. Chains (`planFiles`): each file's head (64 KB) and tail are scanned for
   `TRACE CONTINUED FROM FILE` / `TRACE CONTINUES IN FILE`. A reference is
   resolved by the path in the marker, then its base name in the directory of
   the file that names it, then among the inputs (by file name, then by the
   file's own `Trace file` header, which survives renames), then among the
   neighbours in that directory by header name. Files found this way are added
   (`FileEntry.Followed`). Chains are ordered head to tail, chains and
   independent files in input order. Unresolved references are noted in
   `Diag.Notes` (only when several files are involved). `Options.NoFollow`
   skips all of it.
3. Parsing: one `trace.Parser` per file feeding one `Builder`.
   `Builder.NextFile(path, continuation)`: a **continuation** keeps all state
   (`open` cursors, pending waits/binds/parents, wall-clock offset), so calls
   after the split attribute to cursors parsed before it and there are no
   implicit/assumed cursors for them; an **independent** file first flushes
   orphan/unattributed counts and then resets cursor numbers, pending state and
   the session context (cursor addresses are only unique per process). In both
   cases the next record opens a new `Context` carrying `FileIdx`, and in a
   multi-file build the header's `Unix process pid` becomes `Context.Process`
   (as `trcsess` markers do). The wall-clock anchor of each file is its own.
4. `FileInfo.Files` (`FileEntry`: name, size, lines, first/last tim and wall
   time, pid, instance, `PX`, `Chain`, `Followed`, the chain markers, the
   header's version, node, database name and id, and `Clock`) lists the
   files; `FileInfo` itself still describes the first file. Clocks
   (`model/clocks.go`, in `Builder.Finish`): every `*** timestamp` followed by
   a tim gives a lower bound of the file's wall-minus-tim offset (the stamp is
   written before the line); an anchor whose offset is more than 60 s below
   the next anchor of its process (same file, or the next file of its chain)
   is a stale stamp and takes that offset (`fixStaleAnchors`; a PX slave
   writes a stamp when it starts and its first line hours later). The files of
   a chain are one unit with the largest offset of its anchors; units whose
   offsets are within 1 s of a neighbour's share a clock (measured: within
   3.3 ms for 300 sessions of one host, 0.5 s for a trcsess file), numbered in
   file order; a unit without a stamp joins clock 0 (`setClocks`). The span's
   first and last wall come from the files that hold its first and last tim.
   `setCheck` adds the `set: ` notes (`model.SetNotePrefix`): clocks,
   databases, instances, hosts, versions. Across clocks the set's wall span is
   `Model.WallRange` (`analyze.scopeSpan`, TS `wallSpanUs`). Line numbers
   (`Call.Line`, ...) are per file; `Context.FileIdx` says which. `Diag.Lines`
   and `Bytes` are summed. `Span` covers all files.
5. PX (`attachPX`, only when several files were built): a file is a PX slave
   when its header says `(P000)`/`(PZ99)` or its name is `..._p000_...`;
   its contexts get `Context.PX`. Each slave context is matched to a
   coordinator context: a non-PX context of another file whose tim window
   (widened by 0.5 s) overlaps the slave context's, without a contradicting
   client id or module (empty is neutral), on the slave's clock and, when both
   headers give it, of the slave's database (`Database id`); the best candidate by equal action,
   equal client id, equal module, then overlap length becomes `Context.Parent`.
   (PX wait events carry no qcsid in 19c, so the QC's identity cannot be read
   from the slave's lines.) `Model.PXChild(ctx)` = slave with a parent.

Attached slaves stay in their own contexts, but analysis keeps them out of the
coordinator's numbers: `analyze.Statements` accumulates their calls into
`StmtStats.PXElapsed` (Σ self elapsed), `PXCPU` and `PXSessions` (distinct
slave processes) instead of Parse/Exec/Fetch/Elapsed/Waits; the whole-trace
profile, statement profiles, executions and findings skip them
(`analyze.PX` totals their CPU/waits/idle for the report). Unattached slave
traces (no coordinator in the set) are analysed like any session, which keeps
tkprof parity. Pivot, the timeline and the UI's fact-based views contain the
slaves' calls under their own contexts.

Selecting some files of a set (the UI) means selecting their contexts
(`Context.FileIdx`): every slicing endpoint takes `contexts=`, and
`/api/statements?contexts=` recomputes the statement table for them
(`analyze.StatementsOn`; in a chain the parent of a recursive call may be in
the next file, and is looked up there). Attached PX slaves' calls stay in
`pxEla`/`pxCpu`/`pxSessions` in a subset too.

Session lanes (the Timeline "by session", `web/src/lib/views/SessionLanes.tsx`, `data/sessionlanes.ts`):
`sessionLanes(doc, scope, max)` groups the contexts in scope by `sessionsOf` (chain + process) without `pxOut`,
drops sessions without time, keeps the clock with the most sessions (`otherClocks` counts the rest), and folds the
sessions past the 24 longest into one lane. Each lane is one `source.timeline(bucket, {contexts: lane})` (local:
synchronous; a server: 3 requests at a time), folded by class (`foldTimeline`); no endpoint of its own. The axis reads
the lanes' clock (`clockOffsetUs`), not the span's first offset; with sessions of another clock left out, the axis is the
drawn sessions' range (the scope's range spans both clocks' tims). A label is the session id and the part of the file
name the lanes do not share (`distinctParts`). The LocalSource timeline's CPU follows the scope's contexts and window,
as `api/timeline` does (it used to draw every context's CPU under filtered waits).

Lock queues (the Timeline "by lock", `web/src/lib/views/LockQueues.tsx`, `data/lockqueue.ts`, `styles/lockqueues.css`;
docs/DESIGN.md § Lock queues): `source.lockWaits(scope, limit)` returns the enqueue waits in scope with the lock each
names, from `lockWaitsOf` (a document with facts) or `GET /api/locks/waits` (`analyze.LockWaitsOn`, `lockwaits.go`:
one pass over the waits whose event's p1 is `name|mode`, a min-heap of the `limit` longest, rows by start; null for a
404 of an older engine, asked once). `web/src/lib/data/testdata/lockwaits-case.json` (written by
`go test ./internal/analyze -run TestLockWaitsSharedCase -update-lockwaits-case`) keeps the two equal. The rest is TS
for both sources and unit-tested there: `lockResources` (resources by (type, id1, id2) on the clock with the most
waits, their groups of overlapping waits, depth, drain and order of the last group), `queueLayout` (a row's strip:
first-fit lanes by arrival, pixel bars, bars of a lane on the same pixels merged), `staircase` (one group: its bars
on the group's axis and on the axis around the releases, the gaps, the other sessions' commits and rollbacks from
`doc.transactions`) and `offsetTicks`. `Timeline.tsx` asks `lockWaits(scope without window, 1)` once per scope to
decide whether the mode is offered.

### internal/report — document for the UI

The document is format 3: dimension tables as JSON objects, fact tables
(calls, waits, bind sets, binds) as typed columns (i32, u8, f64 for `tim`, `plh`, p1–p3 and the µs measures
`c`, `e`, `selfE`, `selfC`, `waitEla`, `idleEla` and the waits' `ela`: one wait or call can last more than 2^31-1 µs,
35.8 min; the loader takes any type per column). In the packed form
(`WriteDocument` / `DocumentBytes` / `JSON` with `Packed`), every numeric
column of a table is laid out in one little-endian buffer, gzip compressed and
base64 encoded (`blob`); the column descriptors keep `{t, off, n}`, plus
`"d":1` for columns stored as differences to the previous row (`line` and `tim`
of calls and waits, the bind-set links `line`/`call`/`first`, the bind `set`
column): sorted ids and times gzip to a fraction as deltas, which took the
big_loop document from 20.1 to 11.5 MB (-43 %). The loader integrates them in
place (`web/src/lib/data/columns.ts`; `Int32Array` wraps like the writer's `int32`
subtraction). The browser decodes with `DecompressionStream` and creates
typed-array views, so a 600k-call trace is a ~11 MB document that loads in a
few seconds. The packed form is **streamed** (`stream.go`): the writer reads
the model column by column through getters, feeds gzip in 16k-row chunks and
base64-encodes straight into the output, so no column copy, packed buffer or
document string exists; `mtkprof html` writes the page around it
(`ui.WriteStandalone`). `BuildDocument` (unpacked arrays, used by `json`
without `-packed` and tests) still builds the columns in memory. `mtkprof html` inlines the document into the embedded UI page
(`internal/ui`); `mtkprof serve` serves it from `/api/doc` (always with
`Access-Control-Allow-Origin: *` and an OPTIONS reply, so `pnpm dev` can load
`?doc=http://127.0.0.1:8046/api/doc`; it is a local dev server). With
`-facts=false` (or `-slice`) the document carries `slice: true`, no fact tables,
and `serve` keeps the model to answer the slicing API below.
Unpacked documents (`mtkprof json` without `-packed`) carry u8 columns as
number arrays, like the other columns. `stats.contexts` is `analyze.Contexts`
(the SESSIONS numbers); the Sessions view uses it and only recomputes from the
fact tables for documents without it. `stats.bucketUs` / the time bucket of
pivot and timeline follow `analyze.BucketForSpan` (UI: `pickBucket`).

`planjson.go` turns each STAT dump (`model.Plan`) into the JSON row array that
`davidbudac/ora-explain-plan-viz` auto-detects (`PlanRows` / `PlanJSON`:
`id, parent_id` (null for the root), `depth, operation, object_name, object_id,
cardinality, bytes, cost, actual_rows, starts, actual_elapsed_time` (µs),
`cr_buffer_gets, physical_reads, physical_writes, sql_id, plan_hash_value`; the
first row also carries `sql_text`, `execution` and `trace_line`). `LatestPlans`
/ `PlansOf` select dumps per statement, and `PlanVizURL` builds the "Open in
plan viz" link (`<base>#gz=` + gzip + base64url of
`{"plans":[{"rawInput":rows}],"viewMode":"hierarchical"}`, refused above
100 000 chars). `mtkprof plan` is the CLI front end (`-list`, `-sql_id`,
`-plan-hash`, `-exec`, `-viz`, always the hosted visualizer unless
`-plan-viz-url`); `html`/`serve`/`json` take `-plan-viz-url`, stored as
`Document.planViz` for the UI (empty by default: the UI picks, see below).

### The built-in plan visualizer (`internal/planviz`, `web/src/lib/shell/planviz.tsx`)

`internal/planviz` embeds the visualizer's single-file build gzip-compressed
(`viz.html.gz`; `SOURCE`: repository, commit, sizes, sha256) and serves it at
`planviz.Path` (`/planviz/`, exactly; other paths 404, GET/HEAD only). The CSP
is computed once from the page: `InlineScripts` finds the `<script>`s without
`src` the way an HTML parser ends them (comments and `<style>` skipped) and
`CSP` allows exactly their sha256 hashes. Gzip-accepting clients get the stored
bytes; others a decompressed stream. `serve`, `compare -serve` and
`fetch -follow -serve` mount the handler; the engine has the route
`GET /planviz/` behind its token (OpenAPI `planViz`). `scripts/sync-planviz.mjs`
builds the visualizer (`npm run build:single` in a checkout), refuses analytics,
a service worker or an external script, drops Google Fonts links, and writes
both files; `TestVendoredPage` re-checks the page and SOURCE.

The lib's half (`web/src/lib/data/planviz.ts` + `web/src/lib/shell/planviz.tsx`):

- `PlanVizTarget {kind: builtin|hosted|custom, base, from, maxLink, limitWhy,
  open?, shareBase?, configure?}`: where a plan link goes, the longest link it
  takes and why, how to open it (default: a plain `<a target=_blank>`), the
  base *Copy link* uses (hosted, when the target works only in the app), and
  what the ⚙ does.
- `PlanVizContext` (`PlanVizShell {target?, builtin?}`): the desktop gives a
  whole `target` (from Settings); the CLI's `main.tsx` gives `builtin` (the
  `/planviz/` URL of the server that served the page; none for an inline
  document or a non-http page). `usePlanVizTarget(doc)` resolves it:
  the shell's target, else `resolvePlanViz(doc, {builtin, choice})` with
  this browser's choice (localStorage `mtkprof.planVizUrl`: '', `builtin`,
  `hosted` or a URL; `subscribePlanVizOverride` updates every plan at once),
  then `doc.planViz`, then built-in, then hosted.
- `usePlanVizUi(target, rows)`: the link (`linkOf`: `ok` up to `maxLink`,
  `long` up to `LINK_LIMITS.appWindow` (copy only), `big`, `nogzip`,
  `failed`), why *Open* / *Copy link* are off, and the message to show
  (`linkStatus`, `copiedMessage`, `openFailedMessage`), with `open`,
  `copyLink`, `copyJson`. `PlanVizActions` / `PlanVizNote` / `PlanVizConfig`
  (`web/src/lib/views/PlanVizActions.tsx`) render it in the statement plan;
  the 10053 band (`OptViewer`'s `PlanLink`) renders the same state on one
  line (`message.short`, the full text as its title).

The desktop's half: `desktop/src/settings/planviz.tsx` (`desktopPlanViz(settings,
env)` → the target; `PlanVizProvider` above the frame) and, in
`electron/main.ts`, the `mtkprof://planviz` host of the protocol handler
(`servePlanViz`: fetches the engine's `/planviz/` with the token and keeps its
CSP and headers; 503 page while the engine is down) and `open_plan_viz`
(`openPlanViz`: one sandboxed window per plan, no preload).

### Plan advisor (`web/vendor/ora-plan-core`, `web/src/lib/data/advisor.ts`)

The UI depends on `@davidbudac/ora-plan-core` (`"file:./vendor/ora-plan-core"` in `web/package.json`), the pure
part of the visualizer extracted into `packages/ora-plan-core` of `davidbudac/ora-explain-plan-viz` (types, parsers,
analysis helpers, advisor; no React or DOM; unpublished). It is **vendored**: `web/vendor/ora-plan-core/` holds its
`package.json`, built `dist/` and a README with the source commit; `web/scripts/sync-core.sh` refreshes it from a
checkout of the visualizer (`npm run build:core` there first; then `pnpm install`, since pnpm copies `file:` deps
into `node_modules`). A clean clone needs only `pnpm install --frozen-lockfile`.

Per STAT plan, `StatementDetail` feeds `planRows(doc, plan)` (the same JSON rows as "Open in plan viz") to the
core's `parsePlanRows`, gives the nodes Row flow's estimate over all starts (`alignEstimates`: `comparableEstimate` of
`rowflow.ts`, E-Rows × starts except below an iterator, wherever the core has a total) and runs `runAdvisor(plan, null)`
(no metadata bundle: only metadata-free rules run; cardinality mismatch needs `card=` on the STAT lines). The cardinality
rule and Row flow's ghost therefore compare A-Rows with the same number (`advisor.test.ts` on nasty_sql.trc). Findings (severity, title, explanation, node ids; the
suggestion is not shown) render as a "Plan advisor" block above the plan table, in the Findings ledger style; node ids jump to and
highlight the plan row; nothing renders without findings. Only `parsePlanRows`/`runAdvisor` are imported, so the
text and XML parsers tree-shake away (bundle +59 kB, +20 kB gzip).

### Row flow (`web/src/lib/views/RowFlow.tsx`, `data/rowflow.ts`)

Each plan section of the statement inspector has `Table | Flow` (`usePersisted('mtkprof.plan.view')`, one choice for
every section; the band scale `mtkprof.plan.flowScale`). Flow draws the dump as a Sankey: leaves left, the root right,
then a client bar; band width = the rows a child hands its parent (A-Rows, STAT `cnt`, summed over all starts), a dashed
ghost of the same slot = the estimate, node fill = self time in five bins (< 1 ms, 1 to 10 ms, 10 to 100 ms, 0.1 to 1 s,
≥ 1 s; one blue ramp in `styles/rowflow.css`, never a wait-class colour). A dump without row-source statistics shows the
table and a note. The plan advisor stays above either; its node links select the node in the flow.

- Tree (`rowFlow`): lines indexed by id, parent = `parentId`; a repeated id ends the dump (two STAT blocks glued
  together), lines no root reaches (a cycle) and lines whose parent is missing are left out, each with a note. Several
  lines with parent 0 hang off a synthetic statement node (id 0, not in the trace; its rows are the last top line's).
- Self numbers: self time = `time` minus the children's `time`, clamped at 0 with a note and a `*` on the node when a
  parent reports less than its children (row-source timings are sampled: io_waits.trc stmt 22's SORT AGGREGATE reports
  597 ms over a 610 ms HASH JOIN); self cr / pr / pw the same subtraction. A node's share in the popover is of Σ self
  time, so the join reads 99 %, not 101 % of the clamped root.
- Estimate: `card` (STAT lines with statistics), else `eRows` (the ref bundle's DBMS_XPLAN), else none. E-Rows is per
  start, A-Rows a total, so the ghost compares `est × starts` for a row source started more than once (the inner side
  of a nested loop), except below an iterator (INLIST ITERATOR, PARTITION …, PX BLOCK ITERATOR), whose card already
  covers every iteration. A row source with statistics that never started (starts 0: the PX slaves' lines in the
  coordinator's dump) has no ghost and reads "not started"; the notes say whether that is PX.
- Layout (`flowLayout`, all of it in the data module and unit-tested): columns = maxDepth + 2 (column = maxDepth −
  depth, the client last); nodes stack per column in DFS pre-order, each subtree in its own vertical slot, so bands
  never cross. Node height = scale(max(rows, Σ children's rows)), at least the children's bands stacked and 2 px; a band
  leaves the child's right edge and enters the parent's left edge in that child's slot; `minBand` 1.5 px. Scale: sqrt by
  default, linear on request; the thickest band grows with the decades of the largest flow (`defaultMaxBand`: 24 px + 16
  px per decade, at most 120 px), so a 5-row plan stays slim. The figure follows the inspector's width (the leaves'
  label gutter takes what the columns leave at their widest), scrolls sideways only for a plan too deep for it, and is
  as tall as the layout. Labels are an HTML layer over the SVG: operation + object and "self · pr · pw" left of a leaf,
  above an inner node; "rows · est. N" on a band where one of the three texts (full, compact, rows only) fits and
  collides with nothing, tried at a few points along the band and above or under a thin one.
- Interaction: hovering a node or a band (or tabbing to a node's label) opens a popover with every measure of the line and a `LineRef`
  to its own STAT line (`plan.line + index`: the builder starts a new dump on any non-adjacent STAT line); a click (or
  Enter) highlights the node's path to the root and its subtree, with a selection line under the figure (STAT link,
  clear); a second click or Esc clears it (after an open popover or line viewer, before the shell's Esc chain).

### SQL heat (`web/src/lib/views/SqlHeat.tsx`, `data/sqlheat.ts`, `styles/sqlheat.css`)

Decisions: DESIGN § SQL heat. A third plan view beside Table and Row flow; lib only, no engine work.

- **Input** (`heatInput`, `heatChildren`): the statement text, the picked dump's plan lines and the statement's
  recursive children (`StmtStats.children`,
  `Link { statement, calls, elapsed }`, with the per-execution count from the call facts when the document has them).
- **Cover** (`heatCover`, `heatCoverOfTrace`, `useSqlHeat`): the executions the dump covers (as many as the top row
  source's starts, the last ones of its cursor before the STAT line, Replay's `planOfExecution` rule) and their EXEC
  and FETCH elapsed with the recursive SQL in them. With call facts it is exact; without them (the desktop, `serve
  -facts=false`) the statement's numbers when the dump covers every execution, else a labelled average that
  `useSqlHeat` replaces with the execution's trace from the source (`executions/trace`, a dump of one execution, when
  the source's execution list is complete). All 178 dumps of the fixtures cover one execution.
- **`sqlHeat`** is pure and never throws. It tokenises with `sqlTokens` (`data/optsql.ts`, unchanged: the Go formatter
  is pinned to it by a golden file), parses query blocks (inline views, scalar subqueries, WITH, set operators) into
  select list, FROM items with aliases and ANSI ON conditions, WHERE conjuncts split at top-level AND, GROUP BY,
  HAVING, ORDER BY, CONNECT BY / START WITH, rownum predicates and FETCH FIRST, then maps each plan line to token
  spans by the rules of DESIGN § SQL heat, in order: ref-bundle `alias` / `qblock` / predicates (exact, predicates
  matched by column name), the table's FROM item, an index through its parent ROWID access (then a batched nested
  loop's inner index, an index under a cluster access, a name match, the one table no line reads, each marked ≈),
  joins to their ON or two-sided conjuncts, the clause operations, a FILTER without a predicate to the line below it
  (≈), a merge join's sorts to the join, FETCH FIRST's VIEW and window sort to that clause. Self time is Row flow's
  rule; shares are of the sum of self times, the rest is `unplaced`. Each call of a non-built-in function is placed:
  in no fragment a plan line evaluates, its recursive time is outside the plan; in such fragments, inside, unless
  (exact cover only) it exceeds their self time, and the excess is outside; in both, the split is reported unknown.
  Outside time is a group of its own and the shares become shares of the cover's time with a `rest` group. A result with `fallback` (DML, PL/SQL, an
  unparsable text, no statistics, no time, no lines) makes the view show the table with its note.
- **Display**: the spans are carried onto `formatSql`'s lines by aligning non-blank characters; the margin and the
  mapping lines are per group. Not parsed: MODEL, PIVOT bodies, `AS OF`, hints that name indexes. On the two large
  private production traces it ran over 13,389 plans without throwing, the shares summing to 100 % and the text
  rebuilding exactly, at about 0.1 ms per plan.
- Tests: `data/sqlheat.test.ts` on public fixtures (io_waits' hash join, plsql_recursive's function, a ref-bundle
  self-join, DML and PL/SQL fallbacks) and hand-written cases.

### Reference bundle (`internal/ref/bundle.go`, `internal/model/ref.go`, `internal/report/refscript.go`)

`report.RefQueries(m, lite)` holds the SQL per bundle file as values;
`report.RefScript(m, opts)` (`mtkprof refscript`) renders them into a
read-only SQL*Plus script and `internal/remote/db` `FetchRef` (`mtkprof ref
-db`) runs them directly, writing the same files. Per trace: the distinct
obj# (wait `obj#`, STAT `obj=`), file# (p1 of events whose first parameter is
`file#` / `file number`), parsing user ids and sql_ids with text are put into
chunked (<= 1000) IN-lists; it spools `ref/objects.csv`, `ref/datafiles.csv`
(datafiles plus tempfiles keyed by `file# + db_files`, the number waits
report), `ref/users.csv` and `ref/plans/<sql_id>.txt`
(DBMS_XPLAN.DISPLAY_CURSOR, DISPLAY_AWR fallback inside a PL/SQL block).
`-lite` reads ALL_ views and skips the datafiles. sql_ids are validated before
they reach the script.

`ref.LoadBundle(dir)` reads that layout into `ref.Bundle{Objects, Files,
Users, Plans}`; every file is optional, headers are case-insensitive, quoted
and BOM-tolerant, `*_objects.csv` / `datafiles_*.csv` are accepted too (the
raw lab exports), and a plan file without `Plan hash value` (aged-out cursor)
is dropped. `model.ApplyRef(m, b)` is a post-pass like `RedactBinds`: it only
adds names. It fills `Model.Objects`, `Files`, `Users` (only entries the
trace references, keyed by the trace's obj# / file# / uid), fills empty
`PlanLine.Object` with `owner.name[.subobject]`, sets `Statement.RefPlan` and
adds a `Diag.Notes` line. Lookups: `m.ObjectName`, `ObjectOwner`, `FileName`,
`UserName`, `WaitFile`. The document gets `objects[{id, owner, name,
subobject, type}]`, `files[{file, name, tablespace, type}]`, `users[{id,
name}]` (omitted without `-ref`; fact tables are unchanged) and `refPlan` on
statements. Text report: object names in "Wait detail by object", the user
name after `uid`, the DBMS_XPLAN text under the statement's plan. CSV:
`waits.csv` gets `object_name`, `file_name`; `plan_lines.csv` gets `owner`.
The pivot's `obj` and file-number `p1` groups print names. The UI maps
obj# / file# / user ids through `TraceDoc.objectName/fileName/userName` and
shows `refPlan` in a collapsible block under the plan tables.

**DBMS_XPLAN overlay** (`internal/ref/xplan.go`, `overlayXPlans` in
`internal/model/ref.go`). `ref.ParseXPlans(text)` is a Go port of the
visualizer's `dbmsXplanParser.ts`: per plan (one per `Plan hash value:` line)
the plan hash, the table rows (Id, Operation depth from its indent, Name,
Rows/E-Rows, Bytes, Cost, Starts, A-Rows, A-Time, Buffers, Reads, Writes,
OMem/1Mem/Used-Mem; columns are located from the header line, missing ones are
-1), the Predicate Information block (id -> access / filter / storage, wrapped
lines joined, quotes respected), the Query Block Name / Object Alias block and
the Note section. `ApplyRef` overlays a parsed plan on every STAT `Plan` of
the statement whose `PLH` equals its hash, matching `PlanLine.ID` to the Id:
`Access`, `Filter`, `Alias`, `QBlock`, and `ERows` where STAT has no `card`
(`card < 0`); the plan gets `XPlanMatched`. A different hash overlays nothing
(a `Diag.Notes` line says so). No measure changes. Outputs: the text report
prints a `Predicates (from ref bundle DBMS_XPLAN):` block under the plan
table; the document's plan lines carry `access/filter/alias/qblock/eRows`
(omitted when empty) and plans `xPlanMatched`; `PlanRows` (the visualizer
contract) adds `access_predicates`, `filter_predicates`, `object_alias`,
`qblock_name` and fills `cardinality` from `ERows`; `plan_lines.csv` gets
`access_predicates`, `filter_predicates`, `e_rows`. The UI plan table shows a
flag per row with predicates (click to expand the text) and a header hint
when overlaid. See `docs/REF-BUNDLE.md`.

**The names script and its pasted output** (`internal/report/refpaste.go`,
`internal/ref/paste.go`, `internal/engine/ref.go`, `web/src/lib/data/refimport.ts`,
`web/src/lib/views/RefImport.tsx`). `report.RefPasteScript(m, {Plans})`
(`refscript -paste`) writes one PL/SQL block over the same ids: they go in as
`sys.odcinumberlist` literals (<= 1000 per constructor), each part runs as
dynamic SQL with the list bound (`table(:ids)`), so a missing privilege fails
that part alone (DBA_ then ALL_ views; a `note` line says which), and every
row is printed by DBMS_OUTPUT as a tagged CSV line (`obj,` `file,` `user,`
`plan,` `note,` between `mtkprof-ref 1` and `mtkprof-ref end`).
`ref.ParsePaste(text)` reads those lines (anything else is ignored), else CSV /
TSV tables under header rows, into a `Bundle` with the notes and whether the
paste is complete; `ref.LoadBundle(file)` reads a saved output the same way
(`-ref names.txt`), `ref.WriteBundle` writes a bundle in the directory layout
and `Bundle.Merge` overlays one on another. The engine's session routes:
`GET api/ref` (`report.RefCountsOf` / `RefNamed`: the trace's ids per kind and
how many the applied bundle names, the session's latest ref job), `GET
api/ref/script?plans=`, and `POST api/ref/paste {text}`, which parses at once
(202 with what it read; 400 when it holds no name) and starts a ref job that
merges the paste into the kept bundle, stores and applies it as the other ref
jobs do (`commitRef`; requests hold `ss.use` shared, so the apply cannot run
inside the request). Every ref job applies what it stores to all open
sessions of the trace (same identity: another tab of the same files, opened
with other options), each under its own `use` lock with its own document and a
session event; `Server.refMu` orders the commits against the opens
(`refGen` per identity: a session whose build read an older bundle catches up
when it becomes ready, `catchUpRef`). The lib: `DataSource.refs` (a `RefImporter` on a
`RemoteSource`; null on a `LocalSource`), the store's `refImport` flag (kept by
`swapDoc`, so the dialog stays open across the reload the import causes),
`RefImportHost` mounted by both shells, `ImportNames` links in the views (the
CLI's way where the server answers 404: `mtkprof serve`, the standalone HTML),
and `shell/files.ts` (`setFileHost`: the desktop's native save / open dialogs
instead of a download and a file input). The dialog follows the job through
`GET api/ref` and shows the named counts.

### Server-side slicing (`internal/slice`, `web/src/lib/data/source.ts`)

`mtkprof serve -facts=false` (or `-slice`, which also works with facts) keeps the
parsed model after building the document instead of freeing it, and mounts
`slice.New(m).Handler()` under `/api/`. The endpoints read the fact rows through
`slice.FactSource` (`analyze.Facts` for calls and waits, plus bind values):
`memSource` over the model's tables, `diskSource` over the spill files of
`serve -spill` (next sections), same JSON either way. The document has no fact tables and is
flagged `slice: true`; the UI then asks the server for everything it used to
compute from the fact columns. The model is read-only after the build, so the
handlers run concurrently without locks; answers are JSON, CORS-open like
`/api/doc`, bounded, and cached by query (128 entries, < 4 MB each). A bad
parameter is a `400` with a plain-text reason. Common scope parameters: `from`,
`to` (`tim` µs; a row is in when its `[tim-ela, tim]` interval overlaps, as the
UI's window), `contexts` (comma separated ids; absent or empty = all; `-` = the
explicit empty set, no row: `analyze.Filter.NoContexts`, which the Files panel
sends for "None"), `stmt`, `event` (waits only) and
`idle=0|1` (waits, default 1). They map to `analyze.Filter` / `Matcher`, which
`analyze.Pivot` uses too.

| endpoint | answers | limits |
|---|---|---|
| `/api/pivot?fact=calls\|waits&by=dim[,dim]&measure=m[,m]&limit=N` | `analyze.Pivot` (rows, labels, extra, values, total, `groups`, `truncated`); `measure` sorts by the first and keeps only the listed measures | `limit` 1000 (max 100 000), 4 dims |
| `/api/timeline?bucket=µs` | CPU of top-level calls and wait time per event per bucket, spread over the buckets a call or wait covers and clamped to 100 % (`analyze.SpreadTimeline` = the UI's old `timeline()`); the UI folds it into classes / top events | default bucket = `TimelineBucket`; 400 above 100 000 buckets |
| `/api/calls?limit=&longest=` | the longest calls in scope (columns `id, stmt, kind, tim, e, c, r, line, dep, execNo, ctx`), total in scope, the longest N: the Timeline view | 20 000 calls, 100 longest |
| `/api/executions?stmt=&limit=&offset=&sort=` (+ scope) | executions of one statement (`analyze.Executions`; with a scope: those whose EXEC call is in scope, summing the fetches in scope: `EachExecutionIn`) with bind values, total, avg and slowest; `sort` = `file` (default) `e c waitEla r p cr fetches start` (largest first) | 5000 rows |
| `/api/executions/detail?stmt=&cursor=&execNo=` | one execution: parse / exec / fetch call sums, waits per event, binds, plan hash (A/B comparison and the bind panel) | |
| `/api/executions/trace?stmt=&cursor=&execNo=` | one execution's raw rows in trace order: own calls (PARSE right before the EXEC, EXEC, FETCHes), their recursive calls (`owner` = the own call they roll up to) and the waits of both; bounded reads over a spill (children are the deeper rows of the context right before the call, waits the context's rows between the previous same-depth call and the call); 50 000 children / 200 000 waits, then `truncated` (Execution Loom and Dialogue, see below) | |
| `/api/waits?event=\|stmt=&sort=ela\|tim&limit=` | wait rows with total and time in scope | 1000 rows |
| `/api/waits/hist?event=` | log2 histogram (24 bins, counts and sums) | |
| `/api/waits/scatter?event=&max=` | waits over time: the 2000 slowest plus an even sample (`analyze.ScatterWaits`), rows `[tim, ela, line, stmt, ctx]` | 50 000 points |
| `/api/waits/by?event=&by=stmt\|obj\|p1\|p2&limit=` | `analyze.WaitsBy` with real keys (the event inspector's tables) | |
| `/api/profile` | CPU of top-level calls and waits per event in scope (the ledger, the top bar, the Waits table; attached PX slaves whose coordinator is in scope left out, `analyze.PXOut`) and the scope's `responseUs` (Σ session spans, `analyze.ResponseOf`), `wallUs`, `sessions` | |
| `/api/statements` | `doc.stats.statements` over the scope (`from`, `to`, `contexts`; `idle` changes nothing): `{statements: [StmtStats]}`, one per statement in id order, the JSON of the document's entries, from `analyze.StatementsOn` (the call rows of the scope; a recursive call in scope counts in the links and `childUs` of its parent's statement whether or not the parent call is in scope; cursors, plans and errors follow the scope; equal to `Statements(m)` without parameters, model or spill). The Statements table of a file or session subset | one entry per statement |
| `/api/findings` | `doc.stats.findings` over the scope (`from`, `to`, `contexts`, `contexts=-`; `idle` changes nothing; `stmt` is a 400): `{findings: [Finding]}`, from `analyze.FindingsOnWith` with the thresholds of the document's findings (`Server.Thresholds`: `serve -findings-config`, the engine session's); equal to `doc.stats.findings` without parameters, model or spill. The Findings of a file, session or window selection | the rules' evidence caps |
| `/api/experiences?think=µs&sort=id\|response&limit=` (+ `contexts`) | `analyze.ExperiencesOn` (`experiences.go`, docs/DESIGN.md § User experiences): the user experiences of the sessions of the contexts, cut at `think` (default 1 s); the window and `idle` are not read. The UI's strip and list (`DataSource.experiences`, `views/Experiences.tsx`); the browser twin is `data/experiences.ts` (`experiences-case.json`) | one pass over calls and waits; 0.7 s for the 2.35 GB batch trace's spill (page cache) |
| `/api/stmt/roles` (+ scope) | wait time per statement and wait class (the bars of the Statements list); every wait, idle included, unless `idle=0` | |
| `/api/stmt/waits?stmt=1,2&max=` / `/api/stmt/spans?stmt=1,2&gap=µs` (+ scope) | top wait events of statements (with `maxLine` + `maxCtx`; idle waits count unless `idle=0`) / their merged call intervals (Overview notes, Lanes), over the rows in scope; `&phases=1` cuts the calls by phase instead: each interval also has `kind` (`parse`/`exec`/`fetch`/`close`/`other`, the dominant group by elapsed µs) and `us` (5 ints, µs per group in that order; the Lanes' phase coloring; `analyze.StmtPhasesOn` = `statementPhases` in `derive.ts`, shared case `web/src/lib/data/testdata/phases-case.json`); `/api/stmt/waitspans?stmt=1,2&gap=µs` (+ scope, `idle`) is the same for waits: stretches `{start, end, event, top: [[event, µs] ×≤3], restUs}` (a wait covers `[tim-ela, tim]`; `analyze.StmtWaitSpansOn` = `statementWaitSpans`, shared case `web/src/lib/data/testdata/waitspans-case.json`; the Lanes' optional wait strips) | 200 statements |
| `/api/io/map?limit=` (+ scope, `stmt`, `event`) | the physical I/O waits with a block address in scope (`analyze.IOMapOn`; the I/O map, view id `blocks`): an event is block I/O when its p1 is `file#` / `file number` and its p2 `block#` / `first dba` (`model.Event.IsBlockIO`, from the parameter names of V$EVENT_NAME or the WAIT lines, so unknown and RAC events classify themselves; `control file sequential read` counts, its p1 is a control file number). `cols` `tim, ela, event, file, block, blocks, obj, stmt, call, line, ctx, dep`, rows in trace order; `blocks` = p3 when the event's p3 is `blocks` / `block cnt` (`BlocksParam`) and positive, else 1; obj, stmt, call -1 when none. Above `limit` every k-th match is kept (the 1st, the (k+1)-th, ...), k = ceil(total/limit), and `sampled` is set; `total`, `files` (`{file, lo, hi, n}`: the block range `[lo, hi)`, hi = the largest block + blocks, sorted by file) and `events` (ids, sorted) are over all matches. Two passes over the waits (count, then keep), no list of all matches. `idle` is ignored: block I/O is never idle. TS twin: shared case `web/src/lib/data/testdata/iomap-case.json` (an excerpt of io_waits.trc, regenerated by `go test ./internal/analyze -run IOMapSharedCase -update-iomap-case`). `reads=1` (`analyze.IOMapWith`): the first pass also counts every block's reads (a `blockCounter`, below) and `reads` gives each row the reads of its most read block over the scope (0: a write whose blocks no read touched), `readsExact` false when the counter pruned | `limit` 20 000 (max 200 000) |
| `/api/io/hot?limit=&sort=rereads\|max\|us` (+ scope, `stmt`, `event`) | block reads per block over every block I/O wait in scope (`analyze.IOHotOn`): a multiblock read counts each block of `[block, block + blocks)` (blocks at most `MaxWaitBlocks` = 65,536 a wait). Pass 1: a `blockCounter` (`blockset.go`): a block's first read sets it in a `blockSet` (roaring-like: chunks of 65,536 blocks of one owner and file, a sorted `[]uint16` up to 1,024 offsets then an 8 KB bitmap; its size modelled in bytes, cap 64 MB), a re-read gets a counter (map, cap 1,000,000, then a Misra-Gries prune: the (cap/2 + 1)-th largest count is taken from every entry, `dec` sums it); the per-object (`o<obj>`, `t<file>` temp, `n<file>` no object) and per-(statement, file) numbers, their distinct blocks in a second `blockSet` with one owner each (cap 32 MB). The 65,536 most read blocks (read ≥ 2) are merged into runs of adjacent blocks; pass 2 recounts the runs exactly (reads per block, read and write waits, µs = each read's ela × its share of the blocks, first and last read, top 3 obj# of non-temp reads and statements by blocks). `exact` = no prune and no candidate cut; `bound` = the most reads a block in no run can have had (1 + dec, or the cut's count + dec); `distinctExact` = no set capped. TS twin `ioHotOf` (`data/iohot.ts`, `data/blockset.ts`) | `limit` 100 runs (max 2 000) |
| `/api/io/density?x=order\|time&xs=a.b.n,…&xbins=&p=key:file.lo.hi.n,…&ybins=` (+ scope, `stmt`, `event`) | every block I/O wait in scope counted into cells (`analyze.IODensityOn`): x = its index among the matches (order) or its midpoint `tim − ela/2` (time, clamped into the domain) over the `xs` segments (absent: `xbins` bins, default 200, over the matches); one panel per repeated `p` (the key selects the waits like the view's panels: `f<file>`, `o<obj>` non-temp, `t<file>` temp, `n<file>` no object, `rest` objects with no `o` panel; segments `[file, lo, hi, bins]`; absent: the first 64 files over their ranges with `ybins` bins, default 64, fewer when the grid would pass the cells limit). A wait counts in every y bin its blocks touch: waits + 1, blocks + its blocks in the bin, µs + ela × that share. `cells` `[panel, x, y, waits, blocks, us, event, eventWaits]` (the event with most waits, lower id on a tie), sorted; `panels` with the segments as binned (bins ≤ hi − lo; order bins ≤ b − a), `waits` binned and `out` (selected but outside every segment or x bin). One pass with `xs` and `p`, else a first pass for the domain and the files; memory = the cells with waits. TS twin `ioDensityOf` (`data/iodensity.ts`). Shared case of the three: `web/src/lib/data/testdata/ioblocks-case.json` (`go test ./internal/analyze -run IOBlocksSharedCase -update-ioblocks-case`) | 64 x segments, 4 000 x bins; 64 panels × 64 segments, 2 000 y bins each; 1,048,576 cells; blocks in [0, 2^40], x within ±2^53 |
| `/api/locks/waits?limit=` (+ scope) | the enqueue waits in scope (`analyze.LockWaitsOn`; the Timeline's lock queues): a wait is one when its event's p1 is `name\|mode` (`analyze.IsEnqueue`); each row is `{line, ctx, stmt, call, tim, ela, event, type, mode, id1, id2, obj}` with `type` / `mode` decoded from p1 (`analyze.EnqueueOf`), `id1` / `id2` = p2 / p3; rows by start, `limit` 20,000 by default and 200,000 at most; over it the longest are kept and `partial` is set; `total` and `us` are of all | spill: one scan of the waits |
| `/api/plan?stmt\|sql_id&plh&exec` | the rows of one STAT dump as `mtkprof plan` prints them (`report.PlanRow`; several plan hashes without `plh`: `{hash: rows}`); needs only the model | |
| `/api/exec/swarm?stmt=&limit=` (+ `from`, `to`, `contexts`) | every execution of one statement with its components (`analyze.ExecSwarmOn`, `execswarm.go`; the Swarm, § Swarm below): `rows` by start `{line, cursor, execNo, ctx, startTim, endTim, e, c, r, mis, w, ev, evUs}` (`w` = in-call wait µs per class in the order of `classes`, the waits of descendant calls rolled up; `ev` / `evUs` the largest wait event), and over **all** executions in scope `total`, `sumE`, `minE`, `maxE`, `medianE`, `p95E`, `tailN` / `tailE` (the slowest 5 %) and `decades` (executions per decade of elapsed). Above `limit` every k-th execution by start is kept and the 1,000 slowest all are, `step` = k. An execution is in scope when its EXEC is; `events` and `idle` are accepted and ignored. TS twin `swarmOf` (`data/swarm.ts`), shared case `web/src/lib/data/testdata/swarm-case.json` (`go test ./internal/analyze -run TestExecSwarmCaseCurrent -update-swarm-case`) | `limit` 20 000 (max 100 000); two passes over all calls and all waits |
| `/api/cursors/lives?stmt=&limit=` (+ `from`, `to`, `contexts`) | the cursor lives in scope (`analyze.CursorLivesOn`, `cursorlives.go`, docs/DESIGN.md § Cursor ledger): `{total, calls, partial, maxExecs, stmts: [{stmt, lives, noParse, soft, hard, execMiss, close: [4], open, parseUs, us}], rows: [{stmt, ctx, number, line, start, end, parse, execMiss, execs, fetches, r, parseUs, us, close}]}`. `stmts` counts every life in scope per statement; `rows` are the first `limit` by start (default 50,000, at most 200,000; `partial` when cut). `stmt` keeps one statement's lives; an event filter is a 400. The Timeline's *by cursor* (`DataSource.cursorLives`, `views/CursorLedger.tsx`) | |

Every row that carries a trace `line` also carries `ctx` (the context id; `/api/executions` rows and `executions/detail` have it too), so the UI maps it to the input file with `doc.fileOfCtx` and line links open the right file of a multi-file trace set. `stmt/spans` has no lines, hence no `ctx`.

**Line endpoints** (`Server.WithLines(lis)` adds them to `Handler()`; they need the line indexes, so the slice server alone does not serve them; the engine and `serve`'s slicing modes call it):

| endpoint | answers |
|---|---|
| `/api/lines?file&from&n[&annot=1]` | raw lines as `text/plain` (`X-Total-Lines`); with `annot=1` JSON `{from,total,lines:[{t,k}]}`, `k` = `trace.Kind.String()` from `trace.Classify`. A page that starts mid-file seeds the "inside SQL text" state from the 64 lines before it and from an `END OF STMT` seen before any `PARSING IN CURSOR` in the page; a statement longer than both is wrong until its `END OF STMT`. Bind value continuation lines and PARSE ERROR text come out as `unknown` |
| `/api/lines/at?file&tim` | `{line}`: first line whose call or wait has `tim >=` (binary search over the file's call rows, then waits, smaller line wins; past the end: the last record's line; 404 without rows) |
| `/api/at?file&line` | `{call,stmt,cursor,execNo,wait,bindSet,ctx,planLine,kind}`, -1 where absent; `kind` is the line's. WAIT line: its wait and attributed call; PARSING IN CURSOR / SQL text / END OF STMT: only the cursor; STAT: `planLine` (index into `Model.PlanLines`) and its cursor; BINDS block: the EXEC it is attached to; otherwise the last call at or before the line |
| `/api/search?file&q&regex&case&from&limit` | NDJSON `{line,col,text}` per matching line (first match, byte column, text cut at 400 bytes), then `{done,scanned,truncated}`; 4 MB chunks from the line-index checkpoint, `bytes.Index` (ASCII-folded for `case=0`) or `regexp` per line; `limit` 1000 (max 10 000); stops within a chunk of a cancel |
| `/api/lines/blocks?file&what=stat\|binds\|frame` | `{blocks:[[from,to]],bindLines?,texts?,truncated}`: the ranges the formatted Lines view folds, 1-based inclusive, sorted, at most 20 000 (`lines_blocks.go`). `stat`: every plan dump. `binds`: every BINDS block (`BINDS #N:` to its last line), with `bindLines` the `Bind#N` lines of each. `frame`: the framing lines folded quietly into the row above, as ranges to hide, for each PARSING IN CURSOR of the file the `=====` before it and its END OF STMT, each checked with `trace.Classifier` (at most 100 000; a client guess from the cursor line is wrong on `nasty_sql.trc`, END OF STMT inside the text); an engine without `frame` answers 400 and the view keeps those lines as rows. `frame` also answers `texts`: `[first text line, last text line, statement id]` of each statement that ends with an END OF STMT and whose model text is those lines line for line (the SQL bands of the formatted view; absent from an older engine, the text lines then stay rows) |
| `/api/lines/hot?file&min&limit` | `{hot:[{line,us,wait}],max,truncated}`: the call rows (`us` = the line's `e=`) and wait rows (`us` = ela, idle ones too) of the file with `us >= min` (µs, default 1000), at most `limit` (default 2000, max 20 000): the largest are kept (earlier line on a tie) and listed in line order, `truncated` when some were left out. `max` = the largest `us` of any call or wait row of the file (0 without rows), whatever `min` says (the formatted Lines view's bars used it as their linear scale until round 2; they are now a fixed log scale, 1 µs to 10 s, and the UI ignores it). One pass over the rows, a heap of `limit` (`lines_readable.go`) |
| `/api/lines/repeats?file&small` | `{folds:[{from,to,kind,n,us,max,…}],truncated}`: fold candidates for the readable Lines view's "Fold repeats", sorted by `from`, not overlapping, at most 20 000. One merged walk over the call and wait rows (`repeatWalk`). `run` (+`event`): 3 or more waits of one event in a row inside a wait block (consecutive non-idle waits of one cursor, no call between; an idle wait ends a block). `block` (+`by: [{event,n,us}]` by `us` desc): a wait block that still has more than 10 items after each run counts as one (then it has no run folds). `fetches` (+`rows,cr,p,idle`): 6 or more FETCH calls of one cursor each with `e < small`, only waits of that cursor with `ela < small` between them (idle included, summed in `idle`), no other call; the run/block folds inside it are dropped. `small` µs, default (and 0) = 1% of the file's time span (`tim` of the last row minus the first, at least 1). Memory is O(events + 10) per block or loop, not O(rows) |
| `/api/lines/delta?file&min&limit` | `{lines:[[line,us]],truncated}`: the lines of the file whose Δ, the `tim` minus the `tim` of the timed line before (calls, waits, PARSING IN CURSOR lines and XCTENDs in line order, a line in two tables once, `tim=0` neither a Δ nor a reference), is at least `min` µs (default 1000), at most `limit` (default 20 000, max 100 000): the largest are kept (earlier line on a tie), listed in line order. The Lines view's Δ filter (highlight or filter). One merge walk over the four sorted sources (`lines_delta.go`) |
| `/api/lines/events?file&ids&limit` | `{total,lines,matches,calls,runs:[[from,to]],truncated}`: the lines the event filter keeps in a file: the kept calls' lines with their waits and BINDS blocks, and a matching wait between calls with the line on either side (`lines_events.go`). `matches` = WAIT lines of the events, `calls` = calls they happened in; `runs` merged, in line order, at most `limit` (default 100 000), the earliest kept. `ids` required; an unknown one is a 400 |
| `/api/lines/stmts?file&ids&limit&union&bins` | The lines of a file that belong to a set of statements, by the same predicate as the per-line `s` id of `annot=2` pages (the Trace pane's highlight): default `{total,stmts:[{id,lines,runs:[[from,to]]}],truncated}` (one entry per requested id, in order; runs merged, in line order, at most `limit` (default 100 000, max 500 000) in all, the earliest kept; `lines` is the whole-file count); `union=1` `{total,lines,runs,truncated}` (the ids together, the statement filter); `bins=B` (1..2000, the layout of `lines/profile`) `{total,buckets,size,stmts:[{id,lines,counts}]}` (the map of the highlighted statements, no truncation). Built without reading the file: `lines_stmts.go` sweeps the call rows (a call's statement holds from its line to the next call row: annot2's "the call before" rule), the wait rows and the claims whose lines annot2 gives by kind (a cursor's PARSING IN CURSOR block read from its line to END OF STMT, a failed parse's PARSE ERROR line and text, the `=====` rule directly above a cursor's first line (the cursor's, not the call before's), a plan's STAT lines, a BINDS block to the call it is attached to: `bindOwner`'s rule resolved in one pass), into runs `(start, statement)` kept per file in the `Server` and rebuilt when the file grows or its rows change. Checked against annot=2 for every line of every fixture (`TestStmtMapMatchesAnnot`; the SQLT trace's first PL/SQL block has a `len=` its text does not reach, so the parser reads three PARSING IN CURSOR blocks as statement text and the model has no cursor for them: ~100 lines where annot=2 says the cursor before and the map the call before). 28 ms on the 112 k-line SQLT trace |
| `/api/gaps?top=&bin=` (+ `from`, `to`, `contexts`) | `analyze.GapsOn` (`gaps.go`, docs/DESIGN.md § Client gaps): the idle waits between calls in scope as an exact histogram of their length (`cells`: bin = `floor(10·log10(µs))` × kind and rows bucket of the call before × statement, with count, time, min and max), their idle events, the 50 statements with the most gap time and the `top` longest gaps (default 500, at most 5,000) with the WAIT line and the line of the call before. `bin` restricts only `top` to the gaps of one bin. `events` and `idle` are accepted and change nothing (a gap is an idle wait; the event filter does not narrow them). |

`FactSource` gained `RowsOfContext`, `CallAt` and `WaitAt` for this: a binary search reads single fixed-width spill records, it never scans. `at` assumes the calls of one file are adjacent rows in line order, which holds for the builder's output; a plan's file is inferred (see `files()` in `at.go`) because `Plan` has no context.

`internal/slice/slice_test.go` runs every endpoint through `httptest` on
`io_waits.trc` and compares with the in-process `analyze` results, and checks
that every bad parameter is a 400. Differences to the in-browser numbers: the
executions list leaves out PX slave calls (`analyze.Executions`); the activity
chart and the lane strips apply the context filter to the CPU as well (the
in-browser path never did); the Pivot's time and p1/obj labels are the Go ones
(`HH:MM:SS.mmm` in the trace's zone).

UI side: `web/src/lib/data/source.ts` defines `DataSource`, the questions the views
ask of the facts (`pivot`, `profile`, `timeline`, `calls`, `executions`,
`executionDetail`, `waitHist`, `waitScatter`, `waitTop`, `waitsBy`,
`stmtWaits`, `stmtRoles`, `stmtSpans`, `stmtMarks`), with a `Scope` (window, contexts, idle)
instead of row-filter closures. Each returns `T | Promise<T>`.
`LocalSource` runs the code the views always ran over the fact columns
(synchronously: standalone HTML and `serve` with facts behave exactly as
before); `RemoteSource` fetches `/api/*` (base URL = where the document came
from, `load.ts`), caches answers by URL and is attached to documents with
`slice && !facts`. `sourceOf(doc)` picks one; `useSourceQuery(source, key, run,
keep)` runs a method, aborts the request of a stale key (`AbortController`) and
keeps the previous answer on screen while the next loads (same `keep` string).
Views show `loading…` or the error; a document without facts and without a
server still gets the "no fact tables" notes. `pnpm dev` proxies `/api` to
`MTKPROF_API` (default `http://127.0.0.1:8048`). Compare documents are not
sliced.

#### Lines view (`web/src/lib/views/Lines.tsx`, desktop plan S5)

The raw trace as a full tab, in the shared library (the standalone app and the
desktop shell both mount `Lines`). It needs the line endpoints above, so the tab
exists only when the document has `slice` and the `linesApi` state is true
(`probeLinesApi`: one `GET /api/at?line=1` at load that must answer JSON;
`app/main.tsx` awaits it before the document opens so `#view=lines&file=&line=`
restores). Pieces:

- `data/lines.ts`: `fetchLinesAnnot`, `lineAt`, `objectsAt`, `search` (NDJSON read
  incrementally with `fetch` + `ReadableStream`, `onHit` per line, resolves with
  `{scanned, truncated, done}`; abort rejects with `AbortError`), `parseJump`
  (`1.5s`, `250ms`, `900us` = offset from the trace start, a bare number >= the first
  tim = absolute; with timestamps also a clock time `HH:MM:SS[.fff]` or
  `YYYY-MM-DD HH:MM:SS[.fff]` in the trace file's zone, `data/clock.ts`: a bare time is
  read on the start's day, or the next when that is where the trace is), `matchSpan`
  (the hit's byte column to a highlight range), `matchSpans` / `highlightRuns` (every
  match of the last search inside a row; the viewer wraps them in `<mark>`) and
  `linePermalink`.
- `data/linecache.ts` `PageCache`: pages of 2000 lines (the API's maximum) per file,
  LRU of 20, one request per page shared by all askers, prefetch of the neighbours,
  `keepOnly` aborts the requests of pages the user scrolled past. Kinds are kept as a
  `Uint8Array` per page.
- `components/LineViewer.tsx` + `data/scrollmap.ts`: **not** react-virtual. A 2.9 M
  line trace is 58 M px at 20 px a row and browsers stop scrolling an element near
  33 M px (Firefox 18 M), a 2 GB trace has tens of millions of lines. So the scroll
  bar covers at most 8 M px and maps linearly to the first visible line (exactly
  pixel per row below the cap); wheel and keys move by lines; the component renders
  a window of ~100 rows that shifts in steps of 20 lines and moves with a
  `transform`. No React state changes per line or per pixel; rows are memoised on
  `(line, text, kind, mark, selected, bookmark, window flags)`. Horizontal scroll is native (the
  gutter is `position: sticky`), the raw view's wrap mode only changes the row CSS (the formatted view's is the SQL band, below). react-virtual
  is used for the hit list (up to 10 000 hits).
- The formatted mode (`raw | formatted`, DESIGN § Formatted Lines view) is the same viewer with a row per line drawn as cells:
  `views/readableRows.ts` turns a line into a `ReadableCell` (lane, Δ, the Duration track, hot, the clock prefix, runs, the
  bracket), `data/readable.ts` `describeLine` into a `LineView` (operation, parts, bind chips, plan cells), `ReadableRow` in
  `LineViewer.tsx` draws them. Two pieces differ from the raw view. The **lane's identity is a sticky row**: the Statement
  column is a 14 px band on every row of the lane, and while the lane scrolls one row at the top of the view (the `.lv-head`
  overlay mechanism, which formatted mode replaces; raw mode keeps `.lv-head`) says its sql_id, the start of its SQL and
  `2.486 s here · exec 1 of 1`. **Δ is the unexplained gap** (`data/linetime.ts` `unexplainedGap` / `gapDelta`): where the line
  started (`tim` minus its own time) minus where the line with a time before it ended, never negative, blank under 50 µs;
  a pin, the raw view, the Δ filter and colour-by-Δ keep the `tim`-to-`tim` difference. The folds the mode adds (framing lines,
  inline BINDS, plan heads, Fold repeats) are global lists from the engine (`lines/blocks`, `lines/repeats`) merged by
  `data/folds.ts` (`mergeFolds`, linear), so a go-to far down lands on the right row before the pages arrive. A go-to centres
  on a whole row (`revealTop`). **SQL bands** (`SqlBand` in `data/lines.ts`: the text lines of a statement and its text from the
  document): the text lines are the rows of a band like a plan table (`TableBand` with `sql`); with Wrap long lines on, `frameFolds`
  folds each band into its first line (`Fold.sql`) and that row is drawn as the whole statement, pretty-printed by
  `data/sqlformat.ts` (`sql-formatter`, plsql dialect only, an LRU memo, the trace's own text on a throw or over 20,000 characters).
  It is the only tall row of the viewer, which keeps its grid of 20 px rows for everything it counts (scroll bar, keys, folds,
  go-to) and measures the layer only while a tall row is rendered (`offsetOf`, `topFromOffset`, `settle`, `tailTop` in
  `LineViewer.tsx`).
- **The pane's controls** (round 3, DESIGN § Formatted Lines view). The toolbar of `Lines.tsx` holds what is used while reading (the
  `raw | formatted` switch, the search and its Options menu, Hot spot ↑ ↓, Step, Go to, the input-file select) and the **state chips**
  (the Δ filter's, the pin, the time window group, the raw view's Highlighting chip: each only while it is not the default), then the
  Display and Side panel buttons. The settings live in the side panel's **Display tab** (`views/LinesDisplay.tsx`: the on / off settings as a grid of
  icon toggle buttons (`TogGrid`) over `useLinesPrefs`, the Δ filter's modes an icon segmented control, the bulk folds icon buttons, the lane colours and
  line colours labelled lists, the key to the formatted rows; formatted-only sections are not rendered in the raw view); the panel's head is
  `PanelHead` (`views/LinesPanel.tsx`: the tabs as icons `TAB_ICONS`, the active tab's name as the heading; the icons are `components/icons.tsx`);
  its tab is one of `PANEL_TABS` and `panelAfter` (`data/display.ts`) is the single rule the Display button, the Side panel button, the
  keys and the palette's "Side panel: …" commands open and close the panel by (`LinesUi.tab`, `lastTab`). `data/display.ts` also holds the
  Show toggles, the dim groups, the Δ modes, `displayBadge` (the Display button's badge) and `deltaChipParts` (the Δ chip's words, in two
  parts so a narrow bar can fold the second). The **statement picker** (`views/StatementPicker.tsx`, in the overview row of
  `views/ReadableOverview.tsx`) is a `ToolbarMenu` whose popover is a filter box over a react-virtual list; its rows and filter are
  `data/stmtpick.ts` (`pickRows`: the statements with a cursor in the file by elapsed time; `filterRows`; `sqlCut`, the SQL's start or the
  text around a match). Its open state is `LinesUi.picker`, so `L` and the palette command "Highlight or filter statements…" open it. The toolbar's
  label folds are the container queries `.tb-f1` … `.tb-f4` of `styles/lines.css` (thresholds measured there).
- **The highlight set and the statement filter** (round 3b, batch 4; DESIGN "Round 3b"). `LinesUi.hl` is an ordered `HlSet` (`data/hlset.ts`: each
  statement keeps the colour slot of `blocklayout.CATEGORICAL` it took when it was added; `hlTones`) and `LinesUi.filter` the filtered statement ids;
  both are per input file and live in the view's UI object, not in the store (the store's single `selection.stmt` stays the other views'; a different
  one arriving from elsewhere joins the set: `LinesUi.hlSeen`). Only highlighted statements have a colour: `readableRowsOf` gets the tones of the
  highlighted ones only (every other lane band is `NEUTRAL_LANE`), `LineViewer` gets `hlColors` (statement id → colour) and tints every line whose
  per-line `CachedLine.stmt` is in it (the `annot=2` ids: PARSING IN CURSOR block, calls, waits, BINDS, STAT, ERROR, whatever cursor number they went by). The picker is
  multi-select (`views/StatementPicker.tsx`: two toggle columns, tri-state select-all boxes, keys by `data/pickkeys.ts` `pickerKey`, a pure function whose
  mode says whom the keys are for while the filter box keeps the DOM focus). The filter's lines are `fetchStmtUnion` (`api/lines/stmts?union=1`), turned into
  folds by `data/stmtfilter.ts` (`runFolds`, which `Lines.tsx` also uses for the Δ filter's intersection: `linesInRuns`); the statements' time and
  share in the open file are `data/filestmts.ts` (`useFileStmts`: the document's table for one input file, `api/statements` of the file's contexts for a set).
- `components/colors.ts` `lineTone`: kind -> role colour (calls `cpu`, waits `userio`,
  cursor lines `sysio`, binds `network`, STAT/commit `commit`, lob/rpc `other`,
  errors `--s-critical`, framing lines dim); `lines.css` mixes it 55 % into the ink.
- **The line strip** (round 3b, batch 5): `components/LineStrip.tsx` (a canvas beside the viewer's scroll bar, `StripHost` in `Lines.tsx` gives it the visible range
  without re-rendering the view) draws the highlighted statements' lines over the whole file, each in its colour token, from one binned request per change of the highlight
  set, input file and snapshot (`fetchStmtBins`, `api/lines/stmts?bins=2000`; `Lines.tsx` joins the answer with the set's colours into `StripLayer`s), plus the selected
  line, the visible range, the time window and quiet ticks (bookmarks and hot spots at the start edge, search hits at the end edge). The pixel mapping is
  `data/linestrip.ts` (`stmtRows`: per pixel row the statements with a line in it, `stripeSpans`: how statements that share a row share the width, `stripMarks`,
  `lineAtY`); the old density layer (`lines/profile`, `fetchLineProfile`) is no longer asked for by the UI. **`m` / `M`, the Step menu's first row and the search scope
  "Highlighted statements"** step between and search within the highlighted statements' runs: `fetchStmtRuns` (`api/lines/stmts`, one request per change of the set),
  `data/stmtfilter.ts` `hlStops` (the start of each run of any highlighted statement, the first and last line), `hotStep` to step. They replaced `DataSource.stmtMarks`
  (the 5000 longest calls and the first 1000 waits of the app's selected statement), which the view now uses only for the picker button's call and wait counts of a lone
  highlighted statement. Opening the tab with a statement selected starts at its first line in the file (`stmtLineIn`).
- **Folds with a filter** (`data/folds.ts` `composeFilterFolds`): a line filter's folds (`runFolds`, `filterFolds`: each hides the lines between the kept runs) are laid
  together with the view's own folds by a linear merge: the view's folds inside a kept stretch stay (the statement filter keeps all of them, the Δ filter only the quiet ones:
  the framing, the binds' lines, the SQL bands), and where they overlap they become one fold that has the filter fold's look and `openKey` (opening it opens the filter's
  fold; `goTo` also opens the view's fold that hides the target under it).
- Click (or arrow keys) -> `api/at` (60 ms debounce) -> the breadcrumb (`LinesAt`: session ›
  statement › exec k of n with its neighbours › the line, then the wait event from the line's
  `nam='...'`, bind set, plan line; one Actions menu grouped by line, statement, execution,
  session) and the store: `pickStmt`, `selectExec`, `selectEvent`. Selecting from a click does not
  re-jump to the statement's first mark.
- Search box: literal/regex, case, "from here" (selected line + 1), the scope and the
  ready-made searches in its Options menu; Enter runs it, hits stream into a virtualized
  list in the side panel's Hits tab (flushed every 100 ms, the first at once, the first hit
  is selected), Esc or Cancel aborts, F3 / Shift+F3 step through the hits.
  Jump to time (`lines/at`). With a time window the toolbar has `Window ⇤ start / end ⇥ lines a–b`:
  `windowLineRange` (`data/windowlines.ts`) maps the window to the lines of the open file (`lines/at` of the
  start, and of the end + 1 unless the window reaches the file's last record), the viewer's `range` prop
  marks them in the gutter (`lv-win`, `lv-win-start` / `lv-win-end`), and the file picker adds " · in window"
  to the files whose time range overlaps it. Without a window the group is not shown (the toolbar is one row; nothing
  below it moves, the breadcrumb row and the viewer keep their size).
- Timeline to lines: a click on a lane block (`Lanes.tsx`, `data-stmt` / `data-start` / `data-end` on the bars;
  the bar is read at pointerdown because the captured pointer retargets the pointer-up) calls
  `pickBlock(stmt, start, end)`: window = the block's interval, `State.block` = the block, the statement is
  selected without leaving the Overview. `activeBlock(state)` is the block only while the window still equals
  it (any other window change drops it: `setWindow` clears it, `carryOver` drops it with its statement).
  Double-click opens the statement with the window kept. `WindowBar` (Overview timeline, Timeline tab) shows the window
  and its block; its Lines button picks `windowFiles` (the selected files overlapping the window, the block's
  statement's files first) and opens the Lines view at `lines/at` of the window start (`openLinesAt`). With a block
  it passes `keepSelection` (`LinesView.keep`): the view lands on the line without picking the statement there (often a
  recursive child), so the block's statement and its gutter marks stay; the toolbar's ⇤ start / end ⇥ do the same while the block is active.
  Zoom: `State.lanesZoom` is a stack of ranges (`zoomLanes`, `zoomOutLanes`, `resetLanesZoom`; reset by `setLoaded` / `setSide`,
  kept by `carryOver`), pushed by the WindowBar's Zoom button (`zoom` prop, Overview lanes only). `zoomedAxis` (`data/scale.ts`)
  turns the top range into the lanes' axis (+5 % each side, at least 50 µs, cut to `useAxis`); the statements, spans, phases,
  wait stretches and roles are then queried with that range as the window (`useScope` / `useScopedStatements` `window`
  override), so the rows are the range's top statements. Bars are cut to the axis (`data-start` / `data-end` keep the whole
  block), tick labels get microseconds under a 1 ms step, the strips keep their bucket clamp (coarse at depth). Not a filter.
- Bookmarks live in `State.bookmarks` (`addBookmark`, `removeBookmark`,
  `setBookmarks`; `{file, line, label}`); b, the toolbar button or a right-click on
  the line number toggles one; the second panel tab edits them. Not persisted here
  (the desktop shell stores them as annotations; a bookmark can carry a note, see
  below).
- Store: `view: 'lines'`, `linesApi`, `lineRefTarget` (`'drawer'` default, the desktop
  shell sets `'view'`), `linesView {file, line, seq}` (`openLinesAt(file, line)` bumps
  `seq`, which makes the view scroll and resolve the line; `setLinesLine` does not),
  `bookmarks`. `LineRef` opens the drawer, or the tab as `lineRefTarget` says; Shift
  flips it; the drawer has an "In Trace tab" button. What the view keeps while another
  tab is shown (position, query, hits, panel) lives in a `WeakMap` keyed by store and
  file, so switching tabs does not lose a search.
- The selected row shows Copy (its text) and Link (in `.lv-gut`, a fixed-width gutter that ends every row, sticky at the
  viewport's right edge: the row's text ends before it, so a long line is not laid under the buttons;
  `linePermalink`: the page URL +
  `#view=lines&file=&line=`, opened by the URL sync like any deep link; not offered where
  `lineRefTarget` is `'view'`, the desktop shell). `data/clipboard.ts` falls back to a
  hidden textarea on plain http.
- URL: `#view=lines&file=1&line=4711` (file only for a multi-file trace; clicking
  through lines replaces the history entry).

The Pivot view has a "Statement only" box (sql_id, datalist of the statements) and, for
waits, an "Event only" select: the `PivotState.stmt` / `event` filters, also set by an
applied configuration. A saved `PivotConfig` keeps its window as offsets and, when the
save form's "window by clock time" is ticked, also as `windowClock` (wall µs): applying
it to a trace with timestamps selects that clock window (cut to the trace; outside it
the window is dropped with a notice), otherwise the offsets apply. The field is
optional; the library file stays version 1. The Pivot controls are three groups (shape
pickers, "only" filters, saved / columns / CSV) that wrap as a whole, so a row never
breaks inside a group (checked at 1280, 1500 and 1920 px).

#### Notes and saved Pivot configurations (store additions, desktop plan S8/S9)

The lib keeps them in the store; persisting them is the shell's job (the desktop
app: per content identity in `annotations.json`, the library in `library.json`).
The standalone app keeps notes for the page lifetime and hides every affordance.

- `State.annotations: Annotation[]` (`data/annotations.ts`): notes on statements,
  executions and time windows, `{id, kind, note, created, updated, ...}`. A statement
  is named by a `StmtRef {sqlId, hash}` (FNV-1a of kind + text: ids are positions and
  do not survive another parse); `resolveStmt` matches sql_id + hash, else a unique
  sql_id. An execution adds `execNo` and `cursorLine` (execution numbers count per
  cursor; the cursor's trace line picks it, `execKey`). A window is `from`/`to` tim +
  optional `label`. Lines are the bookmarks: `Bookmark` gained `note?` and `updated?`
  (`setBookmarkNote`; `addBookmark` keeps a note). Actions `setAnnotations`,
  `addAnnotation` (an existing id is replaced), `updateAnnotation` (bumps `updated`),
  `removeAnnotation`; `setLoaded` clears them.
- `State.annotationsEnabled` (default false) shows the affordances: "✎ Add note" and
  the note box in `StatementDetail`, a ✎ column in its executions table, the window
  note chips and "Annotate window" in `Timeline`, "✎ Note" and the note per bookmark
  in `Lines` (gutter mark `lv-note`, note as tooltip). Notes that exist are shown
  regardless. Editor: `components/Note.tsx` (`NoteEditor`, `NoteBox`).
- File format and merge (pure, unit-tested): `annotationsFile` / `parseAnnotationsFile`
  (`{version: 1, identity, trace, exported, annotations}`, bookmarks as kind `line`),
  `mergeAnnotations` / `mergeBookmarks` (by id or line, the newer `updated` wins),
  `annotationsMarkdown` (grouped by kind, labels and times from the caller).
- Statement marks (DESIGN "Statement marks"): `State.marks: StmtMark[]` (`data/marks.ts`: `{stmt: StmtRef, color?,
  pinned?, updated}`, a mark with neither part is dropped by `patchMark`), actions `setMarks`, `pinStmt`, `colorStmt`,
  `cycleStmtColor`; `setLoaded` clears them. `docMarks(doc, marks)` resolves them to ids (`byId`, `pinned`, `colors`;
  memoised per document and list, `useDocMarks`). `pinnedFirst` orders the Statements list and the Trace picker.
  Controls: `components/StmtMark.tsx` (`StmtMarkControls`, the colour menu on the body, `MarkDot`, `PinIcon`), styles
  `styles/marks.css`, colours `--mk-*` in tokens.css. The Trace view adds the coloured statements of the shown file to
  `LinesUi.hl` with slot `MARKED` (`hlset.ts` `syncMarks`, against `LinesUi.marksSeen`) and passes their colours to
  `hlTones`. File: `annotationsFile(..., marks)` writes an optional `marks`, `parseAnnotationsFile` returns them
  (`cleanMarks`), `mergeMarks` (by statement, the newer `updated` wins). Persisted by the desktop shell with the notes
  (`desktop/src/workspace/annotations.ts` `loadMarks` / `saveMarks`), by the CLI page in localStorage
  (`state/marksPersist.ts` `persistMarksLocally`, key `marksKey(doc)`).
- Pivot: the view's configuration moved from component state into
  `State.pivot: PivotState {fact, by, sort per fact, limit, stmt, event, notice}`
  (`actions.setPivot`), so a store can save and apply it. `Store.getPivotConfig()`
  returns a `PivotConfig` (`data/pivotconfig.ts`) with stable keys: the window as
  offsets from the trace's first tim, contexts as `{session, module, action}`, the
  statement as a `StmtRef`, the event by name, the idle flag. `applyPivotConfig(cfg)`
  resolves it against the store's document (`resolvePivotConfig`), cuts the window
  to the span, switches to the Pivot view and returns what it dropped; the view
  shows that as a dismissable notice. `stmt`/`event` filter the pivot query
  (`PivotQuery.stmt/event`) and show as chips.
- `Session.library?: PivotLibrary` (external store: `subscribe`, `getSnapshot`,
  `save(name, cfg)`, optional `manage()`) feeds the Pivot view's "Saved" menu, shown
  when `State.libraryEnabled` and a library is present. `libraryFile`,
  `parseLibraryFile` (also reads `{library: {...}}` inside a bigger export),
  `mergeLibrary`, `describePivotConfig` are the file side.

#### Files panel (`web/src/lib/views/FilesPanel.tsx`, `data/fileset.ts`, `data/stmtstats.ts`, `data/scopedstmts.ts`)

For a document of several input files (`doc.multiFile`) the shell shows a collapsible left pane (`FilesPane`: panel, resize
handle, `PaneToggle side="start"`; open by default for several files, `State.filesOpen` remembers the choice) and a top-bar
entry (`FilesToggle`, "▤ 7 files": it only opens and closes the panel; a selection shows in the filter row, see below). A single-file document has
neither; a `TRACE CONTINUES IN FILE` chain that was followed lists its parts in `file.files`, so it counts as several
files. The Overview heading repeats the count. Below 64rem the panel stacks above the view (a short scrolling list, no resize
handle or edge tab; the top-bar chip opens and closes it) and the top bar drops its mini profile so the tabs and chips stay
on screen.

- **State.** `State.files: Set<number> | null` (null = all; a set of every file is normalised to null, an empty set shows
  nothing). `actions.setFiles` drops a context selection that falls outside the files. `Scope` gains `files`, and
  `scopeOf(state).contexts` is the **effective** context filter: the explicit selection (`setContexts`, the Sessions ticks)
  intersected with the contexts of the selected files (`doc.contexts[i].fileIdx`), memoised on identity. Everything that
  filters or queries by scope (`callFilter`, `waitFilter`, `scopeParams` -> `contexts=`, the views' cache keys through
  `ctxKey`) therefore follows the file selection without knowing about files. No file selected is an empty set: the
  remote source sends `contexts=-` for it (an empty `contexts=` means "all" to the server; `-` is the explicit empty set,
  `analyze.Filter.NoContexts`, accepted by every scoped endpoint). Hash: `#files=0,2`
  (`lib/shell/urlstate.ts`; indexes the trace does not have are ignored, none left = all).
- **The event filter.** `events=1,2` on every scoped endpoint (`analyze.Filter.Keep`, an `analyze.EventKeep` built by
  `KeepEvents` in one pass over the waits: a bit per call and per wait; the server keeps the last four sets). `/api/findings`
  ignores it, `/api/cut` answers 400. The semantics are in docs/DESIGN.md § The event filter; `TestEventFilterViewsAgree`
  holds every endpoint to them. The browser twin is `data/eventkeep.ts` (`eventKeep`), used by `callFilter` / `waitFilter`
  and the local source. In the UI it is `State.events` -> `Scope.events`; a view's query key is `scopeKey` / `waitScopeKey`
  (`data/scopedstmts.ts`), which hold all of the scope, never a key built by hand. Percentages need the profile's
  `responseUs` (`useResponseBase`). Hash: `#only=<event name>`, repeated for several; names the trace does not have are
  ignored.
- **Filter row.** `FilterBar` (`components/FilterBar.tsx`, `data/filters.ts`) renders directly after the top bar in both shells:
  `activeFilters(doc, state)` lists the global filters in force in the order files (`2 of 21 files · a.trc, b.trc +3`), sessions
  (`State.contexts`, named by `sessionLabel`), window (with `· block of <sql_id>` while `activeBlock`), the wait events filtered to (`State.events`) and hidden idle waits
  (`includeIdle === false`), and the component gives each chip a button that goes to where it is set (Files panel, Sessions,
  Overview, Waits) and a × (`setFiles(null)`, `setContexts(null)`, `setWindow(null)`, `setEvents(null)`, `toggleIdle`), plus *Clear all* for two or more.
  The element is always rendered, empty when nothing is filtered (`.filterbar:empty` has no padding or border): the shell grid
  has an `auto` track for it right after the top bar's. The top bar keeps only the `FilesToggle`.
- **The panel.** One row per `doc.file.files` entry, PX slave files indented under the coordinator file their contexts attach
  to (`fileTree`: most `Context.parent` votes, no coordinator = top level). Checkbox, name, size, lines, contexts, pid,
  instance, wall-clock span (with the date when the set runs over more than one day); chips `PX`, `Chain n/m` (files
  sharing `FileEntry.chain`), `Followed`, `Continued`, `Clock n` when the set has several tim clocks, and the database
  (else instance, else host) when the files differ in it (`setDiffers`); and the
  file's share of the set's response time (the response time of the file's own contexts, `scopeResponse`: a chain part counts
  its own rows, a PX slave file alone counts as its session and says in the tooltip that it runs in parallel with its
  coordinator) and of the non-idle wait time. The shares come from `stats.contexts` and one pass over the wait columns for
  the in-browser source (`localFileShares`) and from `api/profile?contexts=<the file's contexts>&idle=0` per file for a
  server (three at a time, cached by URL). Controls: All / None / Invert; click a name = only that file, ⌘/Ctrl-click
  toggles, Shift-click adds the rows in between (`clickFile`, pure and tested).
- **Statements of the scope.** `DataSource.statements(scope)`: the engine answers `GET api/statements?contexts=&from=&to=`
  (`{"statements": StmtStats[]}`, one per statement id; a 404 = older engine, remembered, answered `null`); the in-browser
  source computes the same objects from the fact columns (`scopedStatements`, the JavaScript twin of `analyze.Statements`;
  the idle toggle does not apply to calls, so `idle=` is not sent). `useScopedStatements(doc)` returns the whole-trace table
  while `scopeNarrows` is false (no request) and the scope's table when a window, contexts or files narrow it; without an
  answer (404, no facts) it returns the whole-trace table with a notice. Used by the Statements list ("n of m statements in
  scope", zero-call statements hidden), the statement detail and context headers, the Overview top statements, the lede and
  percentages (`scopeResponse`: Σ session spans of the scope), and, without the window, the Overview lanes
  and the Timeline lanes. The lists under a statement follow the same scope: `executions(stmt, scope)` (`api/executions` with
  `contexts`/`from`/`to`: an execution is in when its EXEC call is), `stmtWaits`, `stmtRoles` and `stmtSpans` (the matching
  `api/stmt/*`; in the browser the fact columns through the same call / wait filters), the Context header (first and last
  call, cursors, trace line come from the scoped `StmtStats`), and the plans (`StmtStats.plans` = dumps of the cursors in
  scope; the in-browser `scopedStatements` derives `cursors`, `plans` and `planHashes` as `analyze.StatementsOn` does). The
  lanes (Overview and Timeline) list statements with calls in scope only (none while the scope's table is on its way,
  `ScopedStatements.pending`); the Timeline folds the other statements of the scope into one lane. The top-bar tab counts read
  "13 of 59" (statements with calls in scope, events with waits in scope, sessions in scope) and the Overview "Trace" facts
  (statements, executions, calls, waits, rows, reads, errors, commits, lines) are the scope's. So are the findings
  (`DataSource.findings(scope)`, `useScopedFindings`: the engine's `api/findings`, or `data/findings.ts` over the fact columns;
  the heading reads "15 findings for 1 of 6 files"; the Overview ledger notes, the Statements finding counts and the
  statement Context follow; an engine that answers 404 leaves the whole set's with a notice). Not scoped, still whole trace:
  the notes under the facts.
- **Response time of the scope and shares of it** (`data/response.ts`: one definition for the Overview heading, ledger and lede,
  the top bar, the Statements list, the statement detail, the findings and the Files panel). The scope's response time is the sum
  over its sessions of each session's span (`scopeResponse`, the twin of `analyze.ResponseOf`; `api/profile` answers it as
  `responseUs` / `wallUs` / `sessions`, `responseOf` takes the answer or computes it): "Response time 5.330 s · 4 sessions ·
  wall 3.849 s" on `testdata/sets/workload`. A statement's response time is `elapsed + idleUs` (`StmtStats`); its share is
  measured against the scope's response time, so two sessions running it at once no longer exceed 100 % of their scope
  (`multisession_a` + `_b`: the sleeps 99 %). It is not capped: a call overlapping a window counts whole, so a share can still pass
  100 % with a window; the percentage then carries a tooltip. An idle wait inside a call (a `PL/SQL lock timer` in a sleep) is in
  the call's `e` only, not in `idleUs` (see the builder's wait attribution).
- **Other views.** Sessions groups the contexts by file (header row with the file's checkbox; contexts of unselected files are
  dimmed and cannot be ticked; the roll-ups count the selected files). The Lines view's file picker lists the selected files
  and moves to the first selected one when the selection changes (a deep link or bookmark to another file stays).
- **Time axis** (`selectionSpan` in `data/fileset.ts`, `useAxis` in `data/scopedstmts.ts`). With files or sessions selected, the
  Overview lanes (and their wait / CPU strips), the by-event / by-class chart and the Timeline view span the selection's own
  range: the min first tim to the max last tim of the selected files (`FileEntry`) or, with an explicit session selection, of
  those contexts (`stats.contexts`, within the selected files); a PX slave file alone is the slave's range, with its coordinator
  file the union; no times = the whole trace. An explicit time window narrows further (a brush inside the axis; a window outside
  the range is ignored). The minimap keeps the whole-set axis and shades the selection's range (`.minimap-sel`) beside the
  window's shade. Buckets are counted from the trace's start, so the chart / strips pick the bucket of the selection
  (`selectionBucket`, `pickBucket` of its span) raised until the whole trace fits in 20000 buckets (the engine refuses more
  than 100000) and show only the buckets inside the range.
- **Saved Pivot configurations.** `PivotConfig.files?: string[]` stores the file selection as file *names* (not indexes: they
  apply to another set); the save form shows "with file selection" when a subset of several files is selected, next to "window
  by clock time". Applying selects the files of that name (`State.files`; every file = no selection); names the set does not
  have are reported in the Pivot notice ("2 of 3 files (a.trc, b.trc)", or "file selection (...)" when none exist, selection
  unchanged). A configuration without `files` leaves the selection as it is; its session contexts are checked against the
  selection that stays (contexts outside the selected files are dropped with a note). Old library files load unchanged; a
  malformed or empty list is ignored.
- Desktop shell: `FilesPane`, `FilesPanel`, `FilesToggle`, `filesPanelOpen` and `useScopedStatements` are exported from
  `@lib`; the shell puts `FilesPane` first in its `.body` grid and adds `has-files` to `.shell` (see `app/App.tsx`).

### Memory and size

Targets (DESIGN § Inputs): 1 GB trace → HTML under 15 s and under 4 GB; 10 GB →
report and HTML in minutes. What the model costs and how it is kept small:

* Fact structs are laid out for size: `Call` 168 bytes (was ~290), `Wait` 88
  (~140), `Bind` 56 (~120). 64-bit measures first, then `int32` ids and line
  numbers (per file; 2 billion lines), then `uint8` codes. `WallUs` is not
  stored: `Model.CallWall` / `WaitWall` derive it from `tim` and the table of
  `*** timestamp` anchors (`Model.anchors`, found by (file, line)), identical
  to what the builder used to store (CSV `wall_us` and `Execution.WallUs` are
  byte-identical). `Bind.TypeName()` is derived from `Dty`; the unused
  `Call.LobType/Bytes/Op` were dropped; the parser no longer keeps the bind
  buffer address and interns `oacflg`/`fl2`; bind values are copied into 64 KB
  arena chunks (`Parser.str`) instead of one allocation each, and the parser
  reuses its `BindSet` buffer (so handlers must not keep `BindSet.Binds`).
* `BuildFiles` samples the file (whole file up to 8 MB, else 8 windows of 1 MB,
  +25 %) for the number of calls, waits and binds and pre-sizes the slices
  (`Builder.Reserve`, capped at 24 GB each). A wrong guess costs one
  append-growth step, which used to hold 2.25x the table for a moment and was
  most of the peak.
* `analyze.AllExecutions` builds the executions of all statements in two passes
  with exact sizes (one backing array for all `Fetches`), and the text report
  shares one copy between the executions tables and the findings
  (`FindingsExec`); the per-statement `analyze.Executions` is O(statements x
  calls). A FETCH belongs to the latest EXEC of its cursor, so both passes
  look the open execution up in arrays by cursor (two maps by cursor and exec
  number cost ~100 bytes an execution, 0.5 GB for 5.2M, until 2026-12-07).
* The calls waiting for a parent (`Builder.pendingDepth`: a PL/SQL loop holds
  every call it makes until the block ends) are ids in 16k-id chunks
  (`model.idQueue`), never copied while they grow.
* GC target 40 % (20 % with `-lowmem`; `GOGC` in the environment wins): the
  heap is a few huge pointer-free slices, so collecting early is cheap. No
  default memory limit (`GOMEMLIMIT`): measured 2026-12-07, it lowers no peak
  that is live data, and the aggregate builds no longer have garbage worth
  limiting (DEMO.md: `-aggregate` 195 MB at `GOGC` 10 and 20, 191 MB with
  `GOMEMLIMIT=150MiB`, 291 MB at `GOGC=100`).
* `-lowmem` = `model.Options.NoFacts`: bind values are not retained
  (`Binds`/`BindSets` empty, `Diag.BindMode` = none). Calls and waits stay:
  every aggregation (statements, profiles, executions, findings, pivot) reads
  them, so the numbers are identical (`TestNoFactsKeepsNumbers`). The
  aggregation-only mode (`-aggregate`, below) is what removes them.
* Hidden developer hooks: `MTKPROF_CPUPROFILE`, `MTKPROF_MEMPROFILE` (allocs at
  exit), `MTKPROF_HEAPPROFILE` (heap in use right after the build) and
  `MTKPROF_HEAPAT=6,11.5` with `MTKPROF_HEAPAT_DIR=dir` (heap in use 6 and 11.5 s
  after the start, `dir/heap-6.pb.gz`: during a build, where the peak is; any
  command, the engine too) write pprof files. With `GODEBUG=gctrace=1` they
  separate live data (the heap after each collection) from garbage.

Measured on this machine (16 cores, SSD, file cache warm; `/usr/bin/time -v`),
before = commit e705298:

| trace | command | before RSS / wall | after RSS / wall |
|---|---|---|---|
| big_loop (118 MB, 600k calls, 360k binds) | `report` | 540 MB / 1.04 s | 220 MB / 0.61 s |
| | `html` (document 20.1 → 11.5 MB, file 21.2 → 12.6 MB) | 607 MB / 1.15 s | 255 MB / 0.78 s |
| 1 GB (big_loop body x9) | `report` | 5.47 GB / 10.1 s | 2.05 GB / 6.0 s |
| | `report -lowmem` | | 1.58 GB / 5.6 s |
| | `html` (file 181.9 → 104.3 MB) | 5.67 GB / 10.6 s | 2.08 GB / 7.3 s |
| | `html -lowmem` (file 39.5 MB) | | 1.57 GB / 6.5 s |
| | `pivot -by stmt -lowmem` | | 0.93 GB / 3.3 s |
| 10 GB (x10 of the 1 GB file, 259M lines) | `report` | not run (~55 GB extrapolated) | 20.1 GB / 64 s |
| | `report -lowmem` | | 15.3 GB / 59 s |
| | `html` (file 1.03 GB) | | 20.7 GB / 74 s |

With `-aggregate` (same machine, same files, 18 GB baseline re-measured for the
10 GB row):

| trace | command | `report` RSS / wall | `report -aggregate` RSS / wall |
|---|---|---|---|
| big_loop (118 MB) | | 220 MB / 0.59 s | 116 MB / 0.43 s |
| 1 GB (x9) | | 2.05 GB / 5.8 s (`-lowmem` 1.58 GB / 5.5 s) | 116 MB / 3.2 s |
| 10 GB (x90, 262M lines, 54.6M calls) | | 18.0 GB / 60.8 s | 454 MB / 32.3 s |
| demo batch (DEMO.md: 2.35 GB, 15.4M calls under one PL/SQL block), 2026-12-07 | | 4.4-5.0 GB / 13.2-13.6 s (was 4.6-5.2 GB / 15.7-16.3 s) | 195 MB / 8.5 s (was 2.8 GB / 10.4 s: the pending calls) |

The 1 GB targets (HTML under 15 s and 4 GB) are met with room to spare. The
10 GB run finishes in about a minute but needs ~2 GB of RAM per GB of trace
for this bind-heavy shape (53M calls x 168 B plus executions and binds); a
trace with fewer, wider calls needs less. Cutting that further is what the
streaming `-aggregate` mode does (next section).

Parse speed on big_loop (bind heavy) went from 161 to 310 MB/s.

### Aggregation-only mode (`-aggregate`)

For traces whose calls and waits do not fit in memory (10 GB: 454 MB and 32 s instead of 18 GB and 61 s, table above).
`model.Options{Aggregate: true}` (implies `NoFacts`) keeps `Model.Calls`,
`Waits`, `Binds` and `BindSets` empty. The builder runs its normal call-stack
logic (waits attach to the next call of their cursor, `XCTEND` joins the
`log file sync` waits that follow it, a call's children are the pending deeper
calls, `Self*` = own minus children) and hands every fact to a `model.Sink`
the moment it is settled; `analyze.Accumulator` is the sink. What stays in
memory is the dimensions (statements, cursors, contexts, events, plans,
transactions, errors: small) plus the accumulators; what is open stays open:
the call being completed, the `XCTEND` that cursor-#0 waits can still join,
the recursive calls waiting for a parent (a PL/SQL block that runs for an
hour holds its children back until it ends; the demo batch of DEMO.md holds
15.4M) and the waits waiting for a call. The pending calls are what
`Sink.Child` needs of them (`model.ChildRec`: id, cursor, context, tim, e, c,
r, kind), kept per depth in 64 KB chunks (`model.childQueue`): a header byte
with the kind and same-as-before bits, then varints of what changed (id,
cursor, context and tim as differences to the previous record) and of e, c
and r: about 7 bytes a call. As a slice of 56-byte `ChildRec`s they were
0.86 GB for the demo batch, 1.9 GB while the slice grew, and the whole peak of
its aggregate and engine builds (2.8 GB; 0.2 GB since 2026-12-07).

The accumulator folds in two steps. A call is folded when complete: call
tables per statement and kind (count, misses, c, e, p, cr, cu, rows, self and
inclusive), first/last time, close types, hard-parse time, the session and time
bucket numbers, the call-kind counts, and (for `dep 0`) the top-level
quantities. The parts that depend on the parent (response time that excludes
calls nested in the same statement, recursive parent/child links, "has no
parent") are folded when the parent shows up (`Sink.Child`) or at the end for
orphans. Waits fold into the trace profile, the per-statement profile and wait
detail (by event and by obj#), the sessions, the time buckets and the idle
split of the findings. Executions (EXEC plus its FETCH calls; one open record
per cursor, since FETCH carries the number of the latest EXEC) fold into
per-statement count/min/avg/max, the slowest execution, the slowest
`max_evidence_rows`, the small-fetch totals and the plan hashes in order of
appearance; the elapsed time of every execution is kept (8 bytes each) for the
median of the outlier rule. `Statements`, `TraceProfile`, `StatementProfile`,
`PX`, `Contexts`, `Timeline`, `WaitsByEvent(m, nil)`, `WaitDetailEvents` /
`WaitDetailObjects`, `CallKinds`, `ExecSummaryOf` and the finding rules answer
from the aggregates when the model has them (`analyze.AggOf`), with the same
code for the rest (`profileOf`, the rule bodies) and the same ordering;
`TestAggregateMatchesFullModel` compares them with the full model on every
fixture and trace set, with default and eager thresholds, and the text report
test compares the reports line by line.

`analyze.TraceMinimap` (`stats.minimap`: 1024 buckets of top-level CPU and
wait µs per `Event.Class` over the whole span, PX slaves left out like
`TraceProfile`, so the sums equal the profile) is exact from the facts in a
full build; the accumulator keeps its own 100 µs cell grid (class per cell,
the timeline cells have none) and reduces it in `Finish`, a cell landing in
the bucket of its start (at most `ceil(100/bucketUs)` buckets early).

Details that make the numbers equal:

* Implicit cursors (used before their PARSING IN CURSOR) accumulate in a slot
  of their own (`-2-cursor`); when the builder adopts the cursor into the
  statement parsed later (`Sink.Adopt`) the slot is merged into the statement,
  edges included. Slots left over resolve to their (unknown) statement at the end.
* PX slave contexts are only known to be attached to a coordinator after the
  last file is read (`attachPX`). Each PX-flagged context accumulates in a
  shadow set; at the end the attached ones become `PXElapsed`/`PXCPU`/`PXSessions`
  and the PX totals, the others merge into the main set. The builder keeps the
  tim extent of every context's facts (`Model.aggExt`) for the matching.
* The time buckets need the bucket size, which depends on the whole span. The
  accumulator keeps 1 ms cells on an absolute grid from the first tim and
  coarsens by 10 above 20,000 cells (bounded memory for any span); the
  buckets of `BucketForSpan` are multiples of every cell size it can reach, so
  the buckets are exact when the first tim is the minimum (a monotonic
  trace). Files of one set whose tim clocks start apart, or spans beyond 16
  days, can move an event to the neighbouring bucket; a note says so.

What the report loses (and says in its header): the executions tables and
the BINDS sections (the `Executions: n, min, avg, max, slowest` summary line
stays), bind values everywhere (`NoFacts`), the evidence rows' call ids (they
point at nothing: `Call` is `None`; the executions of outlier and small-fetch
evidence are still identified by cursor line and exec number) and, in
documents, the fact tables and with them every drill-down that needs rows
(Pivot, Timeline details, event scatter, server-side slicing; `serve
-aggregate` serves the document only). `Transaction.Call` is `None`. The
per-execution finding rules (outliers, small fetches, plan changes) are
decided with the thresholds given when the model is built (`-findings-config`
is read before the trace). Everything else in the text report, the document
statistics and the findings equals the full model.

Memory is the dimensions plus the accumulators: independent of the number of
calls and waits except for 8 bytes per execution (`els`), about 7 bytes per
recursive call whose parent has not been seen and 88 bytes per wait that has
no call yet (cursor-#0 waits that no `XCTEND` claims accumulate until the file
ends). A trace whose size comes from many distinct statements (literal SQL)
still pays for each statement (~1 KB of accumulator plus its text).

### Spill mode (`serve -spill`)

`-aggregate` keeps a 10 GB trace in 0.5 GB but throws the rows away. `serve
-spill[=DIR]` builds the same aggregation-only model (so the memory during the
build is the same, and the document is the aggregate one plus `slice: true`) and
writes every call, wait and bind value to temporary files while the trace is
read; the slicing endpoints then answer by scanning those files. Memory stays at
the size of the dimensions and aggregates whatever the trace size; the price is
disk of about the size of the trace (1.0x for the bind-heavy big_loop shape) and
a scan per drill-down (seconds on 10 GB instead of milliseconds in memory).
`-lowmem` leaves the binds out, `-bind-values redact|none` applies to the
spilled values (the spill writes the redacted text, `none` spills no binds).
`-aggregate` and `-spill` together mean `-spill`. The directory is written
`-spill=DIR` (a bare word after `-spill` is a trace file); the default is
`os.TempDir()`.

**Writing** (`internal/slice/spill.go`, `pagedfile.go`, `layout.go`). The
builder feeds the first sink (the `Accumulator`) and, with `Options.NewTee`, a
second one, `Spill`, through a `teeSink`; `Options.SpillBinds` also decodes the
BINDS blocks and hands them to the tee as `model.BindSink`, and the EXEC call
carries its set id in `Call.BindSet`. Files, in the directory
`mtkprof-spill-<key>-<pid>-<random>` (`key` = hash of the paths, sizes and
mtimes of the trace files, `SpillKey`):

| file | contents |
|---|---|
| `calls.bin` | one 154-byte record per call, by call id: 14 int64 measures (tim, c, e, p, cr, cu, r, self*, wait/idle ela), 9 int32 ids and counts, 6 byte codes. Little endian, fixed width |
| `waits.bin` | 70 bytes per wait, by wait id |
| `bindsets.bin`, `binds.bin`, `bindvals.bin` | 21-byte set records (line, cursor, first bind, n), 45-byte bind records (type, lengths, flags, offset into the value heap), the value text |
| `calls.stmt`, `waits.stmt` | uint32 row numbers grouped by statement (the per-statement index), written when the build ends |

Not stored: the statement of a row (it is the statement of its cursor, which an
implicit cursor adopted later changes, so it is looked up at read time through
`Model.Cursors`), `Wait.Number`, `BindSet.Call`. Two things make a plain
append impossible, and `pagedFile` (a cache of 48 pages of 256 KB per file)
handles them: a wait settles when its call arrives, so waits reach the sink out
of id order (a wait of an idle session can wait for the next call of its cursor
for the rest of the trace), and a call's `Parent` / `Orphan` are only known when
the parent completes (`model.ChildRec` now carries the call id for that). Writes
to a page near the newest go to the cache; older ones (a PL/SQL block that ends
after 600k children) are queued, sorted and applied page by page when 256k are
queued or 8 MB of data, so a straggler never costs a page read. A randomised
test compares the file with a byte slice. The indexes need no extra pass over
the trace: the number of rows per cursor is counted while writing, the layout of
the statement index follows, and one sequential pass over each table places the
row numbers (1M rows per chunk, sorted, one write per statement and chunk).
Session contexts are opened in file order, so the rows of a context are one
range (kept per context while writing). Write errors (disk full) are kept and
reported when the build ends; `Spill.Close` removes the directory.

**Reading** (`disk.go`). `diskSource` implements `analyze.Facts`: `EachCall` /
`EachWait` visit the rows a `Scan` hint can match in row order, decoding into one
reused `model.Call` / `Wait` (with `ID` and `Statement` filled in), and the
caller's `Matcher` still decides. A scan of everything or of some contexts
(their row ranges) reads sequentially through a 1 MB window with `ReadAt`
(no mmap, which is not portable); a scan of one statement walks its posting
list and reads the rows through a 64 KB window (several statements: their lists
merged in memory up to 8M rows, else a full scan). At most two scans run at a
time, a canceled request stops its scan within 4096 rows. `CallKind` (the
Pivot's "call kind" of a wait) reads 4096-row windows of the call file through a
four-window cache. Bind values: three reads per set. The analyze queries behind
the endpoints were rewritten once over `Facts` (`PivotOn`, `SpreadTimelineOn`,
`TopCallsOn`, ..., the old names are wrappers over the model), so there is one
implementation of every query, and two changes keep their memory independent of
the data: `/api/executions` streams the statement's calls once
(`analyze.EachExecution`, one open execution per cursor), counts, sums, tracks
the slowest and keeps only the requested page (a heap of offset+limit; `offset +
limit` is capped at 100,000), and `ScatterWaitsOn` finds the strided waits of the
elapsed-time order with two passes (a histogram per elapsed value, then the
waits at the wanted ranks) instead of sorting every wait. Still proportional to
the data, as before: `stmt/spans` keeps the call intervals of the asked
statements (<= 200), the scatter histogram has one entry per distinct elapsed
time. The 8 bytes per line of the raw-line index (`trace.LineIndex`, behind
`/api/lines`) were 2 GB for a 10 GB trace, as much as everything else; it now
keeps the offset of every 64th line (32 MB) and reads forward from it.

**Lifecycle.** The directory is created before the trace is read (a bad
`-spill=DIR` fails at once), removed on exit, on a failed build and on
SIGINT / SIGTERM / SIGHUP (also during the build). On start, directories of the
same trace key whose process is gone (a crash or kill -9) are removed;
directories of live processes are left alone (two servers on one trace work).
`TestSpillMatchesModel` builds io_waits, basic_binds, bind_types, plsql_recursive,
cursor_cache, midtrace, errors, lobs, multisession (one file and a + b) and a PX
coordinator + slave set both ways (model tables, spill files) and requires the
same canonical JSON from ~200-700 requests each (every pivot dimension, scope
filter, statement and event, every execution in detail with binds);
`TestSpillAllFixtures` does the same for every fixture; further tests cover the
codecs, `pagedFile`, stale and removed directories, redacted binds and
cancellation.

Measured (this machine: 16 cores, NVMe, spill files in the page cache;
`/api/pivot?fact=calls&by=stmt`, `/api/executions?stmt=<busiest>` = 1000 rows
with binds; each answer computed once, the response cache makes a repeat ~6 ms):

| | big_loop (118 MB, 600k calls, 360k binds) | 1 GB (big_loop body x9, 5.40M calls) |
|---|---|---|
| start to serving (parse, indexes, document) | 0.8 s | 5.6 s |
| RSS at the end of the build / idle | 161 MB peak / 35 MB | 160 MB peak / 66 MB |
| RSS after pivot / executions / the whole request sequence | 36 / 37 / 41 MB | 67 / 68 / 71 MB |
| pivot calls by stmt | 38 ms | 290 ms (cold files: 750 ms) |
| executions of the busiest statement (default, `sort=e&limit=100`) | 28, 23 ms | 174, 174 ms |
| execution detail | 7 ms | 6 ms |
| waits by event / by call kind | 5 / 21 ms | 6 / 93 ms |
| timeline / calls / profile | 20 / 62 / 22 ms | 132 / 190 / 135 ms |
| spill files | 118 MB: calls 92.5, binds 23.3, indexes 2.4, waits 0.04 | 1,064 MB: calls 832, binds 210, indexes 21.6, waits 0.4 |
| `serve -facts=false` (model in memory) for comparison | ~300 MB RSS | 1.88 GB RSS; pivot 172 ms, executions 62 ms |

A 10 GB trace of this shape (not measured): ~10 GB of disk, ~0.2-0.5 GB RSS
(the aggregates: 454 MB at 10 GB with `-aggregate`), a full scan about ten times
the 1 GB column (a few seconds warm, bound by the disk when cold); statement
questions stay fast through the index.

### Engine mode (`mtkprof engine`)

The desktop app's sidecar (`cmd/mtkprof/engine.go`, `internal/engine`; plan
and decisions: `docs/PLAN-DESKTOP.md`). One process holds N open traces,
always built the way `serve -spill` builds (aggregation-only model, facts in
spill files), and keeps the spill as a persistent index cache. Every session
mounts the handlers of `serve -spill` at `/s/{id}/`, so its answers equal the
CLI's.

**Process contract**

| | |
|---|---|
| token | env `MTKPROF_TOKEN`, at least 32 bytes, else exit 2. Never a flag (argv is visible). |
| ready line | one JSON line on stdout once the listener is up: `{"ready":true,"addr":"127.0.0.1:41233","version":"…","protocol":1}`. Logs go to stderr. |
| exit | stdin EOF (parent gone) unless `-detach`; SIGINT/SIGTERM; `-idle-exit D` after D with no sessions and no requests. Sessions are closed, their cache entries stay. |
| `-listen` | default `127.0.0.1:0` (any free port) |
| `-cache DIR` | cache root, default `$MTKPROF_CACHE`, else `<os.UserCacheDir()>/mtkprof` |
| `-cache-cap SIZE` | LRU limit, default `20G` (suffixes K, M, G, T = powers of 1024) |
| `-allow-origin O,…` | CORS origins, exact match; none = no CORS headers |
| `-idle-exit D` | default 0 (never) |
| `-idle D` | close a ready session after D without a request on its `/s/{id}/` mount (a pending `api/doc` long poll counts) and without a running job of its own; same as `DELETE /engine/sessions/{id}` (a `session` event with state `closed`, one log line, the cache entry stays). Opening and live (`follow`) sessions never. Default 0 (never) |
| `-detach` | keep running when stdin closes |

GC is set to 20 % unless `GOGC` is set (every session is a spill build).

**Auth and CORS.** Every request except `GET /engine/health` needs
`Authorization: Bearer <token>` (constant-time compare, 401 `unauthorized`).
CORS headers (`Access-Control-Allow-Origin`, `Vary: Origin`) only for origins
in `-allow-origin`, never `*`; preflights are answered before the token
check. The event stream needs the header, so clients read it with `fetch`,
not `EventSource`.

**Routes.** The control plane (`routes` in `internal/engine/server.go`):
health, `events` (SSE), `prompts/{id}`, `sessions` (open, list, get, close),
`jobs` (list, cancel), `cache` (list, remove one, wipe), and `GET /planviz/`
(the built-in plan visualizer, a static page; § The built-in plan visualizer). `GET /engine/cache` is served from an in-memory listing (`cache_listing.go`) built by one scan and updated by the cache's own commits, removals and touches; it is trusted while the mtime of `<cache>/index` is the one it saw (and at least 50 ms old), so another process's `engine cache rm` is noticed on the next call. Per session
(`sessionRoutes` in `session.go`, mounted under `/s/{id}`): `api/doc`,
`api/report` (`internal/engine/report.go`), and the endpoints of
`internal/slice`: the 14 JSON ones (the 13 above and `api/plan`, `plan.go`)
and the line endpoints (`lines` incl. `annot=1`, `lines/at`, `lines/next`,
`lines/blocks`, `lines/profile`, `lines/hot`, `lines/repeats`, `lines/delta`, `lines/stmts`, `lines/events`, `at`, `search`,
mounted with `WithLines(co.Lines)`). Request and response
shapes, status codes and error codes are in `api/engine.openapi.yaml`
(protocol 1); `internal/engine/contract_test.go` walks `Server.Routes()` and
fails when a route is missing from the schema or the schema has a route the
engine does not serve (it also checks the protocol number and the schemas).
Change the YAML and the code together. Not built yet: ref, connections
(see `docs/PLAN-DESKTOP.md` § 2).

`api/report?format=text|json|csv|html` streams the CLI outputs of the
session's (aggregate) model: `report.Text` with the CLI's defaults (so no
executions tables, as `report -aggregate`), `report.JSON` without facts,
`report.ExportCSVZip` (same tables and bytes as `export`; calls, waits and
binds come from the spill through `report.CSVFacts` = `slice.FactSource`),
and the standalone HTML. `api/plan?stmt|sql_id&plh&exec` is `mtkprof plan`
(`report.SelectPlans`). `mtkprof serve` has the line endpoints and `plan` in
its slicing modes (`-spill`, `-facts=false`, `-slice`); plain `serve` keeps
the standalone `/api/lines`.

**Sessions, jobs, events, prompts**

* Session: one open trace set. `POST /engine/sessions {paths, options}`
  answers 202 `{session, job}`. States `opening → ready | failed`; `closed`
  only appears in the event of a `DELETE`. `identity` is the content identity
  of the files without options (the key annotations will use),
  `cacheIdentity` the cache entry, `hit` whether it opened without a parse,
  `rev` the document revision (1 for an opened trace; `?rev=` on `api/doc`
  is accepted and ignored there; it will increment when a reference bundle
  is applied; a live session counts its snapshots, see "Live sessions").
  `options.follow=true` makes a live session. Directories in `paths` are
  expanded as on the CLI, at most 1000 inputs. With `remote: {connection}`
  the `paths` are absolute paths on that ssh connection and the open is one
  job whose first phase is `fetch` (bytes, `done` and `total` over all the
  files; the job's `connection` is set): the files are copied resuming to
  `<cache>/remote/<connection>/<hash of the remote directory>/<basename>`,
  the chain parts they continue in next to them (`internal/remote/inputs`),
  and then the usual phases run on the copies, so `paths` of the session are
  the copies and `identity` and `cacheIdentity` those of their content. The
  session's `remote` field (`{connection, paths}`, the remote paths in
  request order, in `session.go`, not in a cache structure) says where it
  came from. A second open of the same remote file waits for the first
  one's copy (`copyLocks` in `session_remote.go`). `DELETE /engine/jobs/{id}`
  cancels in the fetch and leaves the partial copy for the next open. The
  documents built for the session (`docOptions`, the report routes, compare)
  carry `report.DocOptions.DisplayPaths` from `Session.display` (the copies'
  remote names, `user@host[:port]:/path`, set after the fetch), so a remote
  session's `file.path` is the remote name and never the cache's copy; the
  model, the caches and `SessionInfo.paths` are not touched.
  When the host cannot be reached at all (`remote.Unreachable`: refused,
  timed out, no route, no such host) and every file has a valid completeness
  marker (`<copy>.mtkprof-complete`, `internal/remote/copymark.go`, written by
  `remote.CopySet` when a copy reaches the size the host listed, after the sync,
  by write-then-rename; cleared before the copy is written to again), the fetch
  phase does not fetch: `openOffline` sets the job's phase `offline`, the
  session's `remote.offline`, `copiedAt` and `offlineError` (replaced under
  `Session.mu`, after the first answer) and a note, and finds the chain parts
  next to the copies with `inputs.LocalChain`. The files are then the same
  bytes as an online open's, so identity and cache entry are too. Otherwise the
  open fails with a `*remote.NoCopyError` that names the files without a
  complete copy. Any other failure fails as before.
* Remote peek (`peek_remote.go`, DESIGN § Peeking at remote files): `POST
  /engine/connections/{id}/peek {paths}` (ssh connections, at most 64 absolute
  paths) answers the `TracePeek` of `/engine/peek` plus `partial`, reading a
  large file's first and last 64 KiB with two ranged `Fetch` calls
  (`remote.FetchOptions.Length`; lib: SFTP `ReadAt`, cli: `dd`, docs/REMOTE.md
  § Remote commands) through `peek.Capped`, and a file of up to 128 KiB whole
  (the summary then equals `peek.File`'s). Per connection (`connection.peeks`):
  directory listings from one `Ls` each (20 s, 8 directories; `lsConnection`
  feeds them), summaries by path, size and time (5000, errors not kept), and a
  semaphore of four reads across requests; the requests' contexts end the
  reads. Row problems (a directory, a link, a file that cannot be read) are
  that row's `error`; a failure of the connection (`peekFatal`: cancelled
  prompt, refused login, rejected host key, unreachable host, handshake) fails
  the request with the usual 409/502. No cache format: nothing is persisted.
  A compressed file (`remote.IsCompressedName`) has `compressed` set: an
  `x.trc.gz` is read from its first 64 KiB through `peek.CappedGzip` (partial, no
  end), any other `.gz` and every `.zip` is answered from the listing alone.
* One login per ssh connection (`internal/remote/sshconn`, `login`): the first
  operation logs in (lib: `Connect`, cli: `Test`, which starts the ControlMaster),
  concurrent first operations wait for it and share its error; afterwards every
  operation runs at once. The askpass `Answerer` (`internal/remote/sshcli`)
  remembers a cancelled question for the rest of one ssh run. A path that goes
  through a `.zip` file of the host is refused in `remote.StatInput` (used by
  `CopySet`), by what a listing of the archive's path says.
* A session with archives (`Session.packed`) unpacks in its open job, phase
  `unpack`, to `unpack/` beside the index cache's directory; the files go when
  the session closes, and `unpack.Sweep` clears a crashed engine's at start.
  Until it has unpacked, `files`, `identity` and `cacheIdentity` are empty: a
  client reads the session again when the job is ready, before it looks up
  anything by identity (the desktop's `workspace.ts` does).
* Folder picker (`peek.go`, DESIGN § Opening a folder): `POST /engine/files
  {paths}` lists the requested files and the `*.trc` and `*.trc.gz` files directly in the
  requested folders (size, time; `dirs` says which paths are folders);
  `POST /engine/peek {paths}` answers a `TracePeek` per file from
  `internal/peek`: one sequential 4 MB-buffered pass that looks only at the
  prologue (`trace.ParseHeader`), lines starting `*** ` (`trace.ParseMarker`,
  the parser's own code), `PARSING IN CURSOR` / `PARSE ERROR` lines (their
  text is skipped by `len=`, so `***` inside SQL is not a marker), and the
  first `tim=` after each timed marker (the wall-clock anchor, as
  `model.Builder` sets it); the last `tim=` is read backwards from the end
  (up to 16 MB). Summaries are kept in memory by path, size and time (5000).
  An archive is unpacked for the pass and removed after it; its size is the
  archive's, and a zip's summary spans all its files.
* Job: a cancelable piece of work with its own `context.Context` (child of
  the engine's). Kind `open`; phases `unpack` (compressed inputs only: bytes
  of the archives) → `parse` (unit bytes, `done/total`, plus
  `lines` and `statements`; progress from `model.Options.OnProgress`) →
  `index` (persisting the entry; miss only) → `ready`. Finished jobs stay
  listed (last 100). On a cache hit the job goes straight to `ready`. The
  open of a remote session (`remote` on `POST /engine/sessions`) is the same
  job with `fetch` in front (unit bytes, `done/total` over the files, the
  job's `connection` set), and `localPaths` lists the copies.
* Events (`GET /engine/events`, SSE, `: mtkprof engine` comment first,
  keepalive comment every 15 s): `job`, `session`, `prompt`, `log`. A new
  subscriber gets the open prompts first; there is no replay of anything
  else, clients `GET` the lists after (re)connecting.
* Prompts: `internal/engine/prompts.go` is the one mechanism for asking the
  user a secret or a confirmation (`remote.Prompter`, `internal/remote`).
  `Ask` publishes a `prompt` event (`state: open`) and blocks until
  `POST /engine/prompts/{id}` with `{answer}` or `{cancel:true}`, or its
  context ends (`state: closed`). Nothing in an answer is logged. No caller
  yet; remote access (E7–E9) will be the first.
* Errors: `{"error":{"code","message"}}`; `bad_request` 400, `unauthorized`
  401, `not_found` 404, `conflict` 409, `cancelled` 409, `needs_prompt` 428,
  `internal` 500. The slice endpoints keep their plain-text 400s.

**Cancel mechanism (the cancel tee).** The builder has no context. `buildSession`
wraps the spill's tee sink in `cancelSink`: every 4096 facts it checks the
job context and, when cancelled, panics with `errCancelled`; `buildFiles`
recovers that (and any parser panic, as an error instead of taking the engine
down) and returns it. `OpenTrace` also checks the context before and after the
build, so a cancelled build is never committed: the build directory is
aborted and the session ends `failed` with `cancelled`. `DELETE
/engine/jobs/{id}` answers 202 and 409 when the job already finished.

#### Live sessions

`POST /engine/sessions {paths:[file], options:{follow:true, batchMs, batchMB}}`
follows a local growing file; `POST /engine/connections/{id}/follow {path,
options}` does it over the local mirror of a remote file that E7's follow job
writes (`<cache>/remote/<conn>/<name>`; the session waits until the job has
opened the mirror at its resume offset, `mirrorOnly:true` is the mirror
alone). Code: `internal/engine/live.go`, `internal/model/live.go`,
`internal/slice/spill_live.go`, `internal/trace/live.go`,
`internal/deepcopy`.

* **Not cached.** A growing file has no identity (`identity` and
  `cacheIdentity` are empty): the build spills into a temporary directory
  under `<cache>/live/` (`slice.NewSpill`, key `live`, so leftovers of a dead
  engine are removed by the next one) that `DELETE` removes. Reopen the file
  normally once it stops growing to get a cache entry.
* **Input.** One file, the builder `BuildFiles` uses for a single file
  (`model.NewLiveBuilder`), and the files it continues in. The parser reads a
  `tailReader` that never returns EOF: at the end of the file it polls (100
  ms, a quarter of `batchMs` if shorter) until more is written, so a line
  still being written waits for its newline (`tail -f` and the mirror deliver
  partial lines). A file that shrinks (truncated, replaced) fails the
  session; the end of a remote follow's mirror job fails it after the bytes
  the mirror wrote are parsed, with a last snapshot.
* **Chains.** When the current file has a `*** TRACE CONTINUES IN FILE x
  ***` marker (`(*Builder).ContinuesIn`) and the reader is at its end, it
  looks for x (`model.FindContinuation`, at most every 250 ms: the path in
  the marker, the same name next to the file, a `*.trc` there whose header
  names it; never a file of the chain already). Once x is there the reader
  returns EOF, the parser of the file ends (flushing its open records, as
  `BuildFiles` parses each file of a chain with its own parser), the
  builder takes `EndFile` and `ContinueLive(x)` (`NextFile` as a
  continuation, `Followed`; the first switch makes the build multi-file, so
  the header pid becomes `Context.Process`, also of the contexts so far),
  and a new parser reads x with its own line scan and line view. Snapshots
  take the current file's and the total statistics (`Snapshot(file,
  total, …)`), list every file and note the followed ones as `BuildFiles`
  does; a `log` and a `session` event go out at the switch. A remote
  follow (`liveSpec.follow`) starts a second follow job on the same
  connection for x's name in the remote file's directory (`runFollow` with
  `wait`: it polls `Stat` every 500 ms until the host has it); once that
  job has opened its local file, the first job is cancelled (its stream is
  closed, which stops `tail` on the host) and the reader waits until it has
  finished, reads what it wrote last, then switches. The session's end
  cancels the current and a pending mirror. `TestSnapshotOfChain`
  (`internal/model`: snapshots across the switch equal `BuildFiles` of the
  chain so far), `TestLiveFollowChain` (every slice and line endpoint of
  both files equals a normal open of the chain) and
  `TestLiveFollowRemoteChain` (lib transport: the first mirror is
  cancelled, the second cancelled by DELETE, nothing lingers on the host)
  cover it, on the real `midtrace_start` pair.
* **Chains backwards.** A followed file that starts with `*** TRACE
  CONTINUED FROM FILE x ***` is read after x. Oracle writes the marker
  after the header block and the `*** ...` session lines, before the first
  record, so before parsing the session waits until the start of the file
  is settled (`model.HeadSettled`: the marker, a non-blank line after the
  first blank one that is not `***`, or 64 KB) or has not grown for 500 ms
  (a marker written later than that is missed). x is found as `BuildFiles`
  finds it (`model.FindContinuation`: the path in the marker, that name
  next to the file, a `*.trc` there whose header names it; never a file of
  the chain), and so are the files x continues (at most 100). A remote
  follow (`liveSpec.earlier`, `remoteChainFile`) looks on the host (the
  marker path, the name in the remote file's directory, the newest `*.trc`
  files there, at most 64, by header name: their first KB is read) and
  fetches the file once (`remote.FetchFile`, claimed like a job's file, no
  job of its own) next to the mirror under its remote name. The build
  starts with the earliest file (`MarkFollowed`), the complete earlier
  files are read to their end (`live.queue`; no waiting, no marker lookup),
  then the followed file is tailed (`ContinueLive(path, followed=false)`),
  so the files are listed head to tail with the flags `BuildFiles` gives
  them and `ctx`/line links work. A file not found is logged and left out.
  `TestSnapshotOfChain` (backward: snapshots in the second file equal
  `BuildFiles` of it), `TestLiveFollowBackwardChain` (every endpoint equals
  a normal open of the followed file) and `TestLiveFollowRemoteChainBackward`
  (lib transport; the host copy of the first file is renamed, so it is
  found by its header; one mirror job; nothing lingers).
* **Snapshot point.** `bufio` calls `Read` only when no complete line is
  buffered, so inside `Read` every complete line has been delivered and the
  builder is between two records: that is where snapshots are taken, in the
  parser goroutine, with nothing to lock.
* **Snapshot** (`(*Builder).Snapshot`). The builder with its model and its
  first sink (the `analyze.Accumulator`) is deep-copied by reflection
  (`internal/deepcopy`: unexported fields, shared objects stay shared,
  strings and pointer-free blocks copied as blocks), the parser's open
  records (a cursor text, a PARSE ERROR text, a BINDS block:
  `Parser.Pending`) are handed to the copy, and the copy is finished
  (`EndFile`, `Finish`) as if the input ended there; the live builder goes
  on untouched. A new field of `Builder`, `Model` or the accumulator is
  copied automatically; one that must stay shared (a func, a channel) is
  shared, and an alias into the middle of another object (`openX` →
  `xbuf`) becomes a copy of its own, which the finishing code must not
  mind. `TestSnapshotEqualsPrefixBuild` (`internal/model`, ~150 cuts per
  fixture) and `TestLivePrefixesMatchOpen` (`internal/engine`, every slice
  and line endpoint at 7 cuts of 12 fixtures) prove a snapshot equals a
  normal open of the prefix, byte for byte.
* **Spill.** What the copy settles on finishing (the open XCTEND, the waits
  still looking for a call, the recursive calls still waiting for a parent)
  goes to a `slice.LiveOverlay` instead of the spill's sink: it writes those
  rows at their ids without counting them (the live build writes the same ids
  again when it settles them; a later parent clears an orphan mark), then
  `Source` writes the cached pages out (`pagedFile.sync`: no drop, no
  truncate) and returns a source over every row so far. Readers `ReadAt`
  the files while the build goes on writing; rows below a snapshot's counts
  only ever change to their settled values. The statement indexes are built
  at `Finish`, which a live build never reaches; a live spill
  (`SpillOptions.Live`) keeps a cursor index instead (`curIndex`,
  `calls.cur` / `waits.cur`): every row the build settles is appended to its
  cursor's list (the cursor of a settled row never changes, its statement
  can: an implicit cursor is adopted later). A cursor buffers up to 64k row
  numbers in memory, then writes them as a block; all buffers are written
  once they hold 1M ids together, so memory is bounded and nothing is
  rebuilt per snapshot. A snapshot's statement scan maps the statements to
  their cursors in its own model, adds the rows its overlay wrote (not
  settled, their cursor may still change), sorts and dedupes them below its
  row counts and reads those rows (more than 8M: a full scan, as for a
  finished spill). `TestLivePostings` (`internal/slice`, tiny buffers)
  checks at 25 cuts per fixture that the postings hold every row a full
  scan finds and that the scoped scan answers the same.
  Bind sets of the open BINDS block are left out of the copy (the next
  snapshot has them). The line index grows with the bytes read
  (`trace.LineScan`); each snapshot gets a view bounded by its line count.
* **Batches.** A snapshot is due when lines were added since the last one
  and `batchMs` (default 1000, 50..60000) has passed, or `batchMB` MiB of
  input (0 = off), never sooner than 3× the cost of the last snapshot
  (adaptive: a big state snapshots less often); the first one as soon as the
  reader has caught up with the file. Each swaps the session's handlers
  atomically (requests in flight finish on the snapshot they started on; old
  snapshots are garbage once unused), `rev++`, a `session` event
  `{state: live, rev}`, and job progress (`done` = bytes parsed).
* **States.** `opening` (until the first snapshot) → `live` → `failed` on a
  stream error (the last snapshot is still served) or `closed` by `DELETE`,
  which cancels the job (and a remote follow's mirror job), waits for the
  requests in flight and removes the spill. Job kind `live`, phase
  `follow`, ends `cancelled` on `DELETE`.
* **`api/doc`.** The latest snapshot, its revision in `X-Rev` and the
  session's state in `X-Live` (`live` while it follows; `failed` or
  `closed` once the follow has stopped: no newer revision will come; both
  exposed to CORS). `?rev=N`: when the latest revision is newer than N
  (or older: a restarted server counts from 1) the answer is immediate;
  otherwise it waits up to 25 s for the next snapshot or the end of the
  follow, and answers `200` with the document it has then: after a timeout
  the same `X-Rev` (never 304), after the end at once with `X-Live` not
  `live`. A DELETE ends a waiting poll at once (then 404 for the session's
  routes); `rev` that is not a number is a 400.
* **The UI follows it** (`web/src/lib/data/live.ts` `followLive`). The
  standalone shell starts it when `loadInitial`'s answer has `X-Rev` and
  `X-Live: live` (`follow -serve`; any `/s/{id}/` of a live engine session
  given as the server). One `GET api/doc?rev=<shown>` at a time: a new
  `X-Rev` is loaded (`fromRaw`, a new `RemoteSource`, so every view's
  `useSourceQuery` key refetches) and swapped in with `Store.swapDoc`
  (`carryOver`: view, window, contexts, files, selection, Pivot and Lines
  positions stay while their ids exist; ids only grow from one snapshot to
  the next) and `State.rev` increments (the Lines view's page cache drops
  its last, partial page: `PageCache.refresh`). A new source of the same
  server keeps the previous answer on screen until its own arrives
  (`DataSource.lineage`), so a refresh does not blank the views. The same
  revision is asked again at once (after a 1 s pause when it came back
  in under 1 s: a server without `X-Live` whose follow ended). Errors
  back off 1, 2, 5, 10, 30 s; 404/410, an answer without `X-Rev` or
  `X-Live` not `live` stop it (`State.live.state: ended`, the last
  snapshot stays). `State.live` drives `LiveBadge` ("live · rev N ·
  updated hh:mm:ss", pause/resume: `actions.setLivePaused` aborts the
  request on its way, nothing is asked until resumed). `loadInitial`
  retries a 409 (no snapshot yet) for up to 60 s. The desktop shell still
  reloads on `session` events (its own path); it can switch to
  `followLive` and mount `LiveBadge`. Unit tests: `live.test.ts`
  (revisions, pause, backoff, stop), `store.test.ts` (`swapDoc`),
  `linecache.test.ts` (`refresh`).
* **`mtkprof follow -serve`** (`cmd/mtkprof/fetch.go` `followServe`,
  `internal/engine/standalone.go`). The CLI runs an engine in-process
  (cache and live spill in a temporary directory, no token, no control
  plane): `FollowRemote(cl, path, local, options)` starts the follow job
  and the live session exactly as `POST /engine/connections/{id}/follow`
  does (`startRemoteFollow`, connection `""`; chain files next to `local`),
  and `SessionHandler(id)` serves the session's routes at the root, which
  the CLI mounts under `/api/` (GET and HEAD only) next to the UI at `/`.
  So its answers, `X-Rev` and the long poll are the engine's.
  `TestCLIFollowServe` (in-process SSH server, lib transport) follows the
  real `midtrace_start` pair through it.

Measured (`MTKPROF_BIG=… go test ./internal/engine -run LiveBig -v`; 100 MB
prefix of `big_loop.trc`): catch-up 1.3 s (one snapshot); a snapshot on
top of 100 MB costs 55-85 ms (deep copy ≈ 10-20 ms, finishing the copy
most of the rest, the document a few ms), far below the 1 s batch.
Latency from a write to a snapshot is ≤ poll (100 ms) + the rest of the
batch period + the snapshot; through the in-process SSH server on the lib
transport (500 ms SFTP poll) 0.2-1.0 s in `TestLiveFollowRemote`.

#### Persistent index cache

Code: `internal/engine/cache*.go`, `identity.go`; formats in
`internal/model/persist.go`, `internal/analyze/persist.go`,
`internal/slice/spill_persist.go`, `trace.LineIndex.Save`/`LoadLineIndex`, all
on the explicit binary helpers of `internal/binfmt` (not gob: unexported
fields, fragile type descriptors). The package comment of `cache.go` is the
API reference.

```
<cache>/index/<identity>/
  manifest.json                 written last
  dims.bin                      model.Encode: the model without the fact tables
  agg.bin                       analyze.Accumulator.Encode: what the document and text report are computed from
  calls.bin waits.bin bindsets.bin binds.bin bindvals.bin calls.stmt waits.stmt   the spill, unchanged layout
  spill.idx                     what the spill kept in memory: row counts, statement index layout, context row ranges
  lines-<i>.idx                 trace.LineIndex checkpoints of input file i (File.Files order)
```

Directories 0700, files 0600. An entry is built in `index/.build-<pid>-<random>`
and renamed into place after the manifest is written and every file synced;
`OpenCache` removes build directories of dead processes and entries without a
valid manifest, so a crash leaves nothing half-written. Several processes may
share a directory; the first commit of an identity wins.

**Identity.**

```
identity(file) = sha256(size ‖ first 1 MiB)                    size: 8 bytes little endian
identity(set)  = sha256(sorted file identities ‖ options)      options: format, bind mode, salt hash, thresholds hash, no-follow
```

A trace that was moved, renamed or fetched again hits the cache; order and
names of the files do not matter. Two files of equal size whose first MiB agree
but differ later collide: the price of not reading 2 GB to open from the cache.

| In the identity (a different value is a different entry) | Not in it |
|---|---|
| the input files' content identities | file names, paths, mtime |
| `CacheIndexFormat` | `-ref` bundle / `ApplyRef` (applied after every load; the model is stored before it, and it is not idempotent) |
| bind mode (`keep`, `redact`, `none`) | `-allow-origin`, `-cache-cap`, process flags |
| salt hash (`sha256("mtkprof-salt\0"+salt)`; the salt itself is never stored) | the plan-viz URL and other UI settings |
| sha256 of the finding thresholds (JSON; they shape the aggregates) | |
| no-follow (`CacheOpenOptions.NoFollow`: chain following off; the engine sessions always follow chains, so it is false there; `options.follow` of a session means live follow and is not this) | |

The identity without options (`engine.TraceIdentity`, the session's
`identity`) is what annotations will be keyed by. Live (`follow`) sessions
are not cached: a growing file has no stable identity.

**Validation.** `Lookup` reads `manifest.json` and requires: `indexFormat ==
CacheIndexFormat`; the directory name equals the manifest identity; the
identity recomputed from `inputs` and `options` equals the directory name;
at least one file; every file of the entry present with the recorded size.
Anything else removes the entry and is a miss. `Load` matches the entry's
source files to the paths the caller opened by content identity (so the
model shows the new paths and the line viewer reads the file where it is
now); a source that is not among them is read from its recorded path if it
still has its size, else `ErrCacheStale` and a rebuild. Any decoding error
is a miss too: the entry is removed and rebuilt, never a crash. Concurrent opens of one identity in a process wait for the first
build.

**LRU and pinning.** `lastUsed` is touched on every hit. After a build the
cache evicts least recently used entries until the total is at most
`-cache-cap`. Entries that a session has open (ref-counted by `Load`/`Close`)
and the entry just built are never evicted; `DELETE /engine/cache/{identity}`
answers 409 for an open one, `DELETE /engine/cache` skips them
(`{removed, skipped, bytes}`). The cap can therefore be exceeded while
sessions hold big entries. CLI for support, with no engine running:
`mtkprof engine cache ls|rm <identity-prefix>|wipe [-cache DIR]`.

**Format bumps.** An entry is a set of files whose formats are versioned
separately: `model.PersistVersion` (dims), `analyze.AccumPersistVersion`
(agg), `slice.SpillIdxVersion`, `trace.LineIndexVersion`, each checked in its
file header (`binfmt.ErrFormat` on mismatch). `CacheIndexFormat`
(`internal/engine/cache.go`) covers them as a whole and is part of the
identity and the manifest: bump it whenever any part changes, and old
entries are simply not found (they age out through the LRU or `engine cache
wipe`). `TestCacheIndexFormatCoversParts` fails when a part version changes without
`CacheIndexFormat` (update its expectation with the bump), and the
struct-shape guards (`TestAccumPersistCoversEveryField`,
`TestPersistCoversEveryField` in `internal/model`) fail when a field is added
without a bump. A change of meaning with the same shapes bumps
`CacheIndexFormat` alone. Current values are the constants' (2026-12-31: `CacheIndexFormat` 15, `PersistVersion` 6,
`AccumPersistVersion` 5, `SpillIdxVersion` 2). When this paragraph was written they were 5, 2, 3, 2 and
`LineIndexVersion` 1 (the bump to 5 alone: a WAIT line's obj#=4294967295, 23ai's "no object", is read as -1,
so a 23ai trace's waits and object aggregates changed; 3/3/2 before: in-call idle
waits count as in-call, so idle totals, `IdleEla` and the waits' `between` flag
changed meaning).

**Measured** (`big_loop.trc`, 118 MB, bind-heavy; `MTKPROF_BIG=… go test
./internal/engine -run Big -v`):

| | |
|---|---|
| first open (parse + persist) | ≈ 0.8 s |
| reopen from the cache | ≈ 32 ms, + 5 ms to build the document |
| RSS after reopen | ≈ 27 MB |
| entry size | ≈ the trace size (the spill dominates) |

`TestCacheRoundTrip` proves every slice endpoint answers byte-identically
from a persisted entry and from the in-memory source on every fixture;
`TestCacheHitAfterMoveAndRename`, `TestCacheOptionsAreSeparateEntries`,
`TestCacheEvictLRU`, `TestCacheManifestMismatchIsMiss`,
`TestCacheCrashLeavesNoHalfEntry` cover the rest.

#### Minimap

`stats.minimap` (`analyze.TraceMinimap`, `internal/analyze/minimap.go`) is
the overview strip of the UI: `{bucketUs, cpu[], waits{class: []}}`, at most
1024 equal buckets over the trace span (fewer when the span is shorter than
1024 µs). Attribution is by completion: a top-level call's whole CPU goes to
the bucket of its `tim`, a wait's whole elapsed time to the bucket of its
`tim`; nothing is spread. PX slaves attached to a coordinator are left out
like in `TraceProfile`, so Σ CPU equals the profile's CPU and Σ per class
equals the profile rows of that class. Both build modes produce it: exact
from the facts in a full build, from the accumulator's private cell grid
(100 µs cells) in an aggregate build, where an event can land up to one
bucket early. It is part of `agg.bin`, so a cache hit serves it without a
scan. Zoomed ranges ask `/api/timeline`.

### internal/analyze

* Resource profile (Millsap): CPU, each wait event, unaccounted-for, over any
  filter (whole file, one statement, one session, one time window).
* Response time of a scope (`response.go`, DESIGN § Correctness contract):
  `ResponseOf(m, Contexts(m), f)` = Σ over the scope's sessions of each
  session's span. `SessionsOf`: a session is a file chain (`FileEntry.Chain`)
  plus `Context.Process` (one per single file, one per pid of a trcsess
  file). A context spans `ContextStats.FirstTim` (start of its first call)
  to `LastTim`, clipped to its file's tim range (`contextSpan`); a session
  counts each run of consecutive selected contexts from its first to its
  last row, clipped to the window; `PXOut` leaves out PX slaves attached to a
  coordinator in scope. `Response{ResponseUs, WallUs, Sessions}`; `WallUs` is
  the old base (window, else the span of the files of the contexts, else the
  trace span). `TraceProfile` uses it as `TotalUs` (plus `responseUs`,
  `wallUs`, `sessions` in `doc.stats.profile`), so the text report, the
  statement percentages, `Compare`'s response time and the findings
  severities (`Findings`, `FindingsOn`, floored at the ledger's sum) share
  it; `ProfileOfOn` (`api/profile`) carries the scope's and leaves the PXOut
  rows out of its ledger, as `TraceProfile` does. A single-session trace's
  response time is its span (`TestResponseOfSingleSessionIsTheSpan` on every
  fixture). The UI twin is `web/src/lib/data/response.ts` `scopeResponse`
  (from `stats.contexts`, `data/ctxstats.ts`), checked against the Go answers
  in the findings fixtures.
* Statement table: tkprof-style call statistics + response-time ranking,
  with recursive children attached (nothing is lost when sorting).
* Executions: EXEC + following FETCHes grouped, with the bind set, rows,
  elapsed, waits — the unit for "why was *this* execution slow".
* Pivot (`pivot.go`): `Pivot(m, FactCalls|FactWaits, by, Filter)` groups the
  call or wait facts by dimensions and accumulates every measure. Dimension
  and measure ids, labels and semantics mirror `web/src/lib/views/Pivot.tsx`;
  `Filter` mirrors the UI's time-window / context / idle filters
  (`web/src/lib/state/store.ts`). Used by `mtkprof pivot`. The same file has
  `TimelineBucket` (bucket size of the timeline, shared with the JSON
  document) and `Contexts` (per session-context stats, as in the UI Sessions
  view, used by the report's SESSIONS section).

#### Comparison (`compare.go`)

`Compare(a, b *model.Model) Comparison` lines up two traces (B against A,
every delta is B - A): `Totals` (response time, CPU, in-call waits, idle,
unaccounted, parse/hard parse/execute/fetch counts, rows, disk/query/current
from the exclusive columns, statement and error counts), `Classes` (wait time
per event class), `Profile` (resource-profile components matched by name,
ranked by |delta|), `Statements` and `Events` (wait events matched by name,
ranked by |delta time|). Statements are keyed by sql_id; those without one
(commit, LOB, unknown, ...) by kind plus an FNV hash of the lower-cased,
whitespace-collapsed text; statements sharing a key in one trace are summed.
Each `StmtDelta` has `Status` `both|onlyA|onlyB`, per-side `StmtSide` numbers
(inclusive elapsed without think time, CPU, executions, per-execution elapsed,
parses, fetches, rows, disk/query/current, plan hashes from STAT dumps plus
EXEC `plh`), the deltas and `PlanChanged` (both sides know plan hashes and the
sets differ). The list is ranked by |delta elapsed|; `OnlyA()`, `OnlyB()` and
`Matched()` split it. `report.CompareText` (`mtkprof compare a b -n 30`) prints
it with the text report's helpers. `report.CompareDocument` is the JSON of
`html|serve|json a b -compare`: `{tool, version, format, compare:{a: Document,
b: Document, diff: Comparison}}`; `-compare` is explicit so it cannot clash with
other multi-file inputs, `serve` answers `/api/lines?side=a|b`. The UI loader
(`web/src/lib/data/load.ts`) detects `compare`, loads both `TraceDoc`s and the store
keeps `compare` + `side`; `doc` is the active side, so every view works on it
(`actions.setSide` maps the selected statement through the diff). The Compare
tab is `web/src/lib/views/Compare.tsx`; two executions of one statement are
compared in `web/src/lib/views/ExecCompare.tsx` (derived from the fact columns, no
Go involved).

#### User experiences (`experiences.go`)

`ExperiencesOn(ctx, m, src, f, thinkUs)` cuts every session (`SessionsOf`) of f's contexts at its oceans (docs/DESIGN.md
§ User experiences) in one pass over `src`'s calls and then its waits. The builder (`expBuilder`) keeps per session a
list of experiences by start; activity (a call, a non-idle wait) merges every experience less than `z` from it, so rows
may come in any order; think waits (idle-class, between calls) count in the experience they overlap, and those that
overlap none yet are kept (`expSession.keep`, about one per experience: the oceans' own waits) and placed at the end.
`Accumulator.WithExperiences(z)` runs the same builder inside an aggregation-only build, keyed by context (the sessions
are known only at the end; `regroup` merges the contexts of a session) and sealing experiences more than 1,024 behind
the newest to their top statements (`expOpen`); it is not persisted. `ExperiencesOf(m, z)` answers from the model's
facts, or from the build's segmentation when the threshold is its own (else nil). `Experiences.Scope(e)` is the
filter of one (window + session contexts), the input of `report -experience`, `brief`/`pivot -experience` and the UI's
`pickExperience`. Tests: boundaries read off basic_binds.trc, the threshold edge, scope profile = experience on every
fixture, aggregate = scan, sessions/PX/level 1/tim=0, and the TS twin's shared case.

#### Cursor lives (`cursorlives.go`)

`CursorLivesOn(ctx, m, src, f, limit)` cuts the calls into cursor lives (docs/DESIGN.md § Cursor ledger) in one pass
over `src`'s calls in trace order. The key is session (`SessionsOf`) and cursor number, so the scan hint is every
context of the sessions of f's contexts: a life that starts in one context and goes on in another (a module or action
change) stays one. Number 0 and XCTEND are skipped; a CLOSE ends the life on its key, a PARSE or another statement on
the number starts a new one. A finished life is counted into its statement's `CursorStmtStat` when it is in scope
(first call's context, `[start, end]` against the window, `stmt`) and offered to a max-heap of `limit` rows ordered
by (start, context, line), so memory is the open cursors plus `limit`. Lives still open at the end are reported in the
order their keys were first used, with `close` −1. `f.Keep` (the event filter) is not read; the handler refuses it.
`internal/slice/cursorlives.go` is the handler; `ParityQueries` has its queries, so the spill source and a cache
round trip answer the same. Tests: the four rows of docs/PLAN-VIEWS-2.md § 2, the close sequence of cursor_cache.trc,
the cuts on a hand-made model, and the TS twin's shared case (`web/src/lib/data/testdata/cursorlives-case.json`,
`-update-cursorlives-case`).

#### Findings (`findings.go`)

`Findings(m, Statements(m))` runs fixed rules and returns `[]Finding{Rule,
Title, Severity, Summary, Statement, ImpactUs, Evidence[]}`, most severe
first, then by impact. Evidence rows carry a printable label/value plus
statement / cursor / exec# / call / line ids for linking. Shown in the JSON
document (`stats.findings`), the text report (FINDINGS, after the statement
ranking) and on the UI Overview. Thresholds are the `analyze.Thresholds`
struct (`DefaultThresholds()`); `FindingsWith(m, stats, th)` takes custom ones
(`Findings` = defaults). `-findings-config file.json` (report, html, serve,
json; `-` = stdin) overlays a JSON object with any subset of the keys below
(unknown keys are an error listing the valid ones), `mtkprof findings-config`
prints the defaults, and the effective values are in `stats.findingsConfig`
(shown in a disclosure under the UI Findings). Pivot emits no findings.

`FindingsOn(ctx, m, src, f)` / `FindingsOnWith(..., th)` (`findings_on.go`) run the same rules over the rows of a scope
(window, contexts): the statement table is `StatementsOn`; one scan of the calls in scope collects the hard-parse time and
close types per statement, the top-level CPU and rows and the executions whose EXEC is in scope (as `AllExecutions` for a
model with facts, as the `Accumulator`'s execution aggregates for an aggregation-only one, so the evidence has the same
shape as that model's document); one scan of the waits in scope collects the think-time / in-call idle split (an idle wait's
call is read through `CallRows.CallAt`), the per-event time and the profile; commits are the transactions of the scope's
contexts in the window. The response time severities and shares are measured against is the scope's (`ResponseOf`: Σ
session spans; the ledger's sum when larger, as `Findings`). With an empty filter it
equals `FindingsWith` field for field, from the model and from a spill (`internal/slice/findings_test.go`, every fixture and
the multi-file sets, default thresholds and thresholds that make every rule fire); a file of a set gives the findings of the
file alone. `Finding.Scope` is `"set"` for a finding that is about the whole set and not narrowed (none of the ten rules is;
the UI tags such a finding "whole set"). The UI twin is `web/src/lib/data/findings.ts` (`scopedFindings`), checked against
documents and engine answers written by `internal/report` `TestFindingsDocsCurrent` (`-update-findings-docs` rewrites
`web/src/lib/data/testdata/findings-*.json.gz`; a rule change makes that test fail until they are rewritten and the TS rules
follow). JSON key per constant:

| Rule | Fires when | Constants |
|---|---|---|
| `outlier-executions` (per statement) | execution (EXEC + its FETCHes) > 3x the median and > 100 ms; needs >= 3 executions | `OutlierFactor` (`outlier_factor`), `OutlierMinUs` (`outlier_min_us`), `OutlierMinExecs` (`outlier_min_execs`) |
| `plan-change` (per statement) | > 1 plan hash from STAT dumps or EXEC `plh` (0 ignored) | serious when one plan's avg exec >= 3x another's and the statement took >= 100 ms (`outlier_factor`, `notable_min_us`) |
| `hard-parses` | PARSE `mis` per execution > 0.5 for a statement with > 10 executions, or trace-wide with >= 20 hard parses at that ratio (short traces where every statement runs once stay quiet) | `HardParseRatio` (`hard_parse_ratio`), `HardParseMinExecs` (`hard_parse_min_execs`), `HardParseMinTotal` (`hard_parse_min_total`) |
| `parse-per-exec` | PARSE calls per execution > 0.9 with > 10 executions | `ParseExecRatio` (`parse_exec_ratio`), `ParseExecMinExecs` (`parse_exec_min_execs`) |
| `hard-closes` | > 10 CLOSE type=0 of statements parsed >= 3 times whose closes are > 50 % type 0 | `HardCloseShare` (`hard_close_share`), `HardCloseMinParses` (`hard_close_min_parses`), `HardCloseMinCount` (`hard_close_min_count`) |
| `think-time` | idle waits *between* calls (SQL*Net message from client, ...) > 30 % of response time; idle waits inside a call's time window are excluded | `ThinkTimeShare` (`think_time_share`) |
| `in-call-idle` (always info) | idle waits inside calls (PL/SQL lock timer from `dbms_session.sleep`, PX dequeues) > 10 % of response time | `InCallIdleShare` (`in_call_idle_share`) |
| `small-fetches` (per statement) | executions with >= 3 fetches at < 20 rows per fetch, together > 100 fetches and > 1000 rows | `SmallFetchRows` (`small_fetch_rows`), `SmallFetchMinFetchesPerExec` (`small_fetch_min_fetches_per_exec`), `SmallFetchMinFetches` (`small_fetch_min_fetches`), `SmallFetchMinRows` (`small_fetch_min_rows`) |
| `commit-per-row` | > 10 read-write commits at > 0.5 commits per INSERT/UPDATE/DELETE/MERGE execution | `CommitPerDMLRatio` (`commit_per_dml_ratio`), `CommitMinCount` (`commit_min_count`) |
| `round-trips` | > 100 `SQL*Net message to client` at > 0.5 per row of top-level calls | `RoundTripsPerRow` (`round_trips_per_row`), `RoundTripsMin` (`round_trips_min`) |

Severity: time-based rules map their impact against the response time
(Σ session spans, `TraceProfile.TotalUs`; the ledger's sum when larger): serious >= 25 %
and >= 1 s, notable >= 5 % and >= 100 ms, else info (`SeriousShare` (`serious_share`),
`SeriousMinUs` (`serious_min_us`), `NotableShare` (`notable_share`), `NotableMinUs` (`notable_min_us`)). `hard-closes` and
`round-trips` are count-based (notable from 1,000, serious from 10,000: `notable_count`, `serious_count`). `max_evidence_rows` and `bind_preview_max` cap evidence rows per finding and the outlier bind preview.
Floors: `commit-per-row` and single-statement `hard-parses` are at least
notable; `plan-change` is notable or serious as above.

**Sessions stalled together** (`internal/analyze/costall.go`; the reference is
`docs/viz-concepts/session-lanes/validate.py`; not a finding: it failed its second pre-registered run, DESIGN
§ Session lanes). A session is stalling where a 1 ms bin with stall (non-idle waits, and unaccounted call time spread
over the parts of the call no wait or child covers) has at least `costall_share` of the `costall_window_ms` around
it in stall; a co-stall is `costall_min_sessions` sessions stalling at once, tested against `costall_rotations`
rotations of each session's stretches within its lifetime (`costall_gate`). Sessions are `SessionsOf` (attached PX slaves left out), each tim
clock on its own. Stall is kept per session in 1 ms bins of tim (integer µs, chunks of 4096 bins allocated where
there is stall), with the event of each bin's largest contribution for the evidence (a tie: the lower event id).
An aggregation-only build computes it from the sink as the facts settle (a call's waits and children arrive
before the call: `Accumulator.Wait`, `Child`, `Call`) and keeps only the result (`CoStalls`, persisted with the
aggregates); a model holding its facts computes it on first use (`CoStallsOf`, kept per model and thresholds
until the model is collected). The chance test uses its own splitmix64 with a fixed seed, so a set always gives
the same answer; it stops once every co-stall has been beaten `costall_gate` times (exact: none of them can be
reported any more), and above 4·10⁸ stretch boundaries × rotations it runs fewer rotations (at least 100) with
the gate scaled down with them. The result is `stats.stalls` of the document: per clock the number of
sessions in a stretch over time (`at`, `n`), drawn under the Timeline's session lanes with the K line, and every
co-stall (`found`) with its `beaten` count and verdict, which nothing shows (kept for `validate.py --go`). The
chance test still runs on every parse; it stops early when nothing can pass (the control sets: 14 and 111
rotations).

#### Client gaps (`gaps.go`)

`GapsOn(ctx, m, src, f, top, bin)` answers the Client gaps section of the Sessions view (docs/DESIGN.md § Client gaps)
in two passes over `src`, never nested (the disk source has two scan slots): the waits first, keeping for every gap
(`Between` and `Idle`, in f's window and contexts, not of a PX slave attached to a coordinator in scope) 16 bytes in a
chain per context, the idle events and a min-heap of the `top` longest; then the calls of those contexts, where the last
`dep=0` call on an earlier line settles each gap's kind, rows bucket and statement and adds it to its cell. Statements
beyond the 50 with the most gap time fold into id −1. `gapBin` compares against exact integer edges (`math/big`), since
`math.Log10` is not exact at them. The browser's twin is `data/gaps2.ts` (`gapsOf`, and the figure's arithmetic:
`spectrum`, `gapModes`, `gapAfter`, `gapMedians`, `caughtBy`, `gapAxis`, `gapBars`, `placeLabels`);
`web/src/lib/data/testdata/gaps-case.json` (written by `TestGapsCaseCurrent -update-gaps-case`) keeps the two equal.
The view is `views/ClientGaps.tsx` with `styles/clientgaps.css`; `DataSource.gaps` answers `null` for an engine without
the endpoint (404).

## Repository layout

```
cmd/mtkprof/        CLI (report, compare, pivot, json, html, serve, plan, refscript, findings-config, lint, export, engine); trace arguments are files and directories
internal/trace/     streaming parser (+ LineIndex with Save/Load; dump.go: optimizer (10053) dump tracking; kind.go: FileKind, SniffFile)
internal/opt/       the 10053 reader's model and scan (model.go is the data contract), digest, SQL pretty-printer; snapshots in testdata/snap
internal/model/     model + builder (+ persist.go: binary encoding of the dimension tables; ref.go: Event.IsBlockIO / BlocksParam;
                    optdump.go: the note for dumps in a 10046 file, DropOptFiles)
internal/analyze/   aggregations (+ the streaming Accumulator of the aggregation-only mode, its persistence, the minimap; the I/O map's iomap.go IOMapOn / IOMapWith, iohot.go IOHotOn, iodensity.go IODensityOn, blockset.go blockSet / blockCounter, ioevents.go IOEvents)
                    lockwaits.go: LockWaitsOn, IsEnqueue / EnqueueOf (the Timeline's lock queues)
internal/report/    text / json / csv renderers
internal/unpack/    compressed inputs (.trc.gz, .zip) to temporary plain files; packtest/ builds archives for the tests
internal/slice/     server-side slicing: in-memory and spill (disk, persistable) FactSources, the /api endpoints (iomap.go: /api/io/map, /api/io/hot, /api/io/density; locks.go: /api/locks/waits)
internal/slice/     server-side slicing: in-memory and spill (disk, persistable) FactSources, the /api endpoints (iomap.go: /api/io/map, /api/io/hot, /api/io/density)
                    cursorlives.go: /api/cursors/lives (analyze/cursorlives.go CursorLivesOn; the Timeline's by cursor)
internal/engine/    `mtkprof engine`: control plane (sessions, jobs, SSE events, prompts), persistent index cache, content identity
internal/binfmt/    explicit versioned binary reader/writer used by the persistence code
internal/remote/    remote-access plumbing shared by the engine and CLI subcommands (the Prompter interface)
internal/remote/db/ Oracle connection (go-ora): sessions, trace files, ADR fetch, DBMS_MONITOR, ref bundle
internal/ref/       embedded reference data (wait classes, command types, bind datatypes) + the reference-bundle loader
api/                engine.openapi.yaml (the engine protocol, checked by internal/engine/contract_test.go)
web/                Vite + TypeScript UI (web/vendor/ora-plan-core: vendored shared plan core)
  web/src/lib/      the UI library (views, components, data incl. ApiClient, state, styles); imported as @lib; never imports app/
  web/src/lib/views/ the views; the three of docs/PLAN-VIEWS.md: RowFlow.tsx, Dialogue.tsx (statement inspector), BlockMap.tsx (tab),
                    styled by styles/rowflow.css, dialogue.css, blockmap.css; Replay.tsx + replayDraw.ts (docs/PLAN-REPLAY.md), styles/replay.css; opt/ the 10053 view (OptView.tsx and its panels), styles/opt.css
  web/src/lib/data/ data code with its tests beside it: rowflow.ts, dialogue.ts, iomap.ts + blocklayout.ts for those views, replay.ts;
                    opt*.ts for the 10053 view (opt.ts mirrors internal/opt/model.go);
                    testdata/ the cases shared with Go (iomap-case.json, findings-*.json.gz, …)
                    lockqueue.ts (views/LockQueues.tsx, styles/lockqueues.css: the Timeline by lock), testdata/lockwaits-case.json
                    cursorlives.ts: the cursor ledger (views/CursorLedger.tsx, styles/cursorledger.css): the twin of CursorLivesOn, its lanes and marks
                    ClientGaps.tsx + data/gaps2.ts + styles/clientgaps.css: the client gaps of the Sessions view (internal/analyze/gaps.go, internal/slice/gaps.go: /api/gaps; testdata/gaps-case.json)
  web/dev/          dev harnesses outside the production build (opt.html: the 10053 view on a model and a trace of the repository)
  web/src/lib/shell/ the shell behaviour both front ends share (view table, tabs, keys, panes, inspector, URL hash, error boundary)
  web/src/app/      the standalone shell (App, TopBar, main) used by html and serve
testdata/           real 19c/21c/23ai fixtures (+ tkprof output as golden reference), generator scripts; opt/19c: the 10053 fixtures
docs/               this file, trace-format-19c.md, ROADMAP.md
internal/analyze/execswarm.go, internal/slice/execswarm.go    the Swarm: ExecSwarmOn and /api/exec/swarm
web/src/lib/views/Swarm.tsx, data/swarm.ts, styles/swarm.css  the Swarm of a statement's executions (docs/PLAN-VIEWS-2.md § 5), mounted in views/StatementDetail.tsx
```

### Shell module (`web/src/lib/shell`)

Two shells mount the lib's views: the standalone one in `web/src/app` (`mtkprof html`, `mtkprof serve`) and the desktop's
session shell (`desktop/src/workspace/session`). What a shell does around the views lives once, in `lib/shell`, and
both use it: the view table (`views.tsx`: `baseViews`, nine rows Compare 0, Overview 1, Trace 2, Statements 3, Waits 4,
I/O map I (id `blocks`), Timeline 5, Sessions 6, Pivot 7; `shownViews`, `currentView`; the desktop appends Notes 8 and Reports 9
as `tools` rows; `SessionViewDef.key` is a digit, a lower-case letter, or none: a row without one has no chord and no hint, the steps walk it),
the tab bar (`ViewTabs`: counts and key hints are props), the view chords (`viewKeys.ts`, `useViewKeys`: ⌘1 … ⌘7, ⌘0 and ⌘I,
⌥⌘← / ⌥⌘→ on macOS; Ctrl+digit, Ctrl+I, Ctrl+PageUp / PageDown elsewhere; a letter by `KeyboardEvent.code`, not from a text field), the side panes (`viewPanes.ts`, `filesRoom.ts`,
`useShellPanes`: the details pane only on Waits and Timeline, the Files panel open or folded per view with the user's choice
winning per view, and folded away while the details pane needs the room), the Esc chain (`useEscapeChain`), the wait-event
`Inspector`, the URL hash codec (`urlstate.ts`: `hashOf`, `apply`, `unresolved`, `startUrlSync`) and `ViewErrorBoundary`.
Rule: neither shell duplicates shell behaviour; a shell keeps only what is its own (the standalone's top bar, counts, theme
and info bar and its browser-history Back / Forward; the desktop's tabs, NavHistory, Tools menu, assistant, key-hint overlay).

## Build targets

```
GOOS=linux   GOARCH=amd64 go build ./cmd/mtkprof
GOOS=linux   GOARCH=arm64 go build ./cmd/mtkprof
GOOS=windows GOARCH=amd64 go build ./cmd/mtkprof
GOOS=aix     GOARCH=ppc64 go build ./cmd/mtkprof      # AIX 7.2+
GOOS=solaris GOARCH=amd64 go build ./cmd/mtkprof
```

### Cut (`internal/cut`, `internal/slice/cut.go`, `desktop/src/workspace/session/cut/`)

Decisions: DESIGN § Cut. `cut.New(model, facts, lineIndexes)` (facts: `slice.FactSource`, so an
engine session cuts from its spill) gives a `Cutter`; `Plan`, `Write` and `Check` take a
`Selection` (tim window, contexts, statement, executions, binds keep|mask|none, plans, provenance).

1. `selectFacts` (cut.go), three passes over the facts. Calls: the unit spans per process key
   (file, `Context.Process`): `(last line of a call of the process at depth <= d, line]` for every
   unit call in scope (a top-level call, or a call of the statement), widened by execution keys,
   merged; the tail of a process after its last kept call joins it. Calls again: kept = inside a
   span (the text pass decides a call line the same way), referenced cursors, each cursor's last
   kept call, BINDS blocks of kept EXECs outside the spans, the expected numbers (`Check`), the
   callers (a bitset carried up by `Parent`). Waits: kept when their call is (else by span); the
   ones decided against their span are per-file exception lines. Then the borrowed plans.
2. `walk` (text.go): the first file's prologue, the provenance lines, then every file with kept
   lines through a `lineReader` (jumps between spans through the line index when a file has one
   process). Records are classified with `trace.Classifier`, statement text by `len=`
   (`sqlText`, as the parser). Before a kept record `emitter.prepare` writes what it needs: a
   process switch, the session markers whose values differ (`fileIndex.latest`: the source's own
   marker lines, scanned once per file into `fileIndex`), and the cursor the line's `#n` stands for
   (`indexes.cursorAt`: the last instance of the number at or before the line, through a chain's
   earlier files) when the new file has another open (`restate`). After a break the emitter holds
   lines back until the first one with a `tim`: the generated timestamp gets its wall clock
   (`Model.CallWall` at that line) and the restated cursors that `tim`. Masked binds are rewritten
   by `maskState`. Both sinks get the same items: `planner` (pieces, head/tail samples, per-file
   runs of labels, capped at `MaxRuns`) and `writerSink`. The new file's lines end in `\r\n`
   when a source file's do (`Cutter.eol`), as a statement's `len=` may count those `\r`.
3. `Check` (plan.go) writes to a temporary file, `model.Build`s it and `compare`s per
   `stmtKeys` (sql_id, else hash value and text, else kind and text).

Routes (served with `WithLines`): `/api/cut` (`cut.Plan` + `bindsAllowed`), `/api/cut/check`,
`/api/cut/file` (a 500 before the first byte, else an aborted stream). `Server.CutSalt` is the
session's redaction salt. The desktop view: `CutView.tsx` (fetches, strip, map, side panel),
`cutlayout.ts` (the source scale with stretched ranges, the output column, label placement, row
labels; unit-tested), `cut.css`. Tests: `internal/cut/cut_test.go` (every fixture and set,
whole = source, the io_waits window), `internal/engine/cut_test.go` (routes, spill, redaction).

### Execution Loom (`web/src/lib/views/ExecLoom.tsx`, `data/loom.ts`, `data/exectrace.ts`)

A "Loom" mode of the A/B execution comparison (`ExecCompare`, Numbers | Loom): the two executions as cumulative
elapsed threads over matched work checkpoints (Start, [Parse], Execute, Fetch 1..n) instead of clock time, the
in-call waits of the selected phase by object (obj# of the WAIT line) and event, the call-level cr / cu / p counts,
and the wait records with line links. Spec and rules: `docs/implementing-new-ideas.md`.

- Data: `DataSource.executionTrace` returns the raw rows (`ExecTrace`): `LocalSource` from the fact columns
  (`executionTraceOf`: own calls by the `executionDetail` rule, children through `doc.childCalls`, waits through
  `waitsByCall`), `RemoteSource` from `api/executions/trace` (`internal/slice/exectrace.go`, own calls from
  `analyze.ExecutionCallsOn`, shared with `ExecutionDetailOn`). All derived numbers are computed once, in TS
  (`buildLoom`), so the sources only agree on rows; the slice parity queries include the route (spill = model).
  `null` = not available: a report without facts (`-aggregate`, the desktop's HTML export) or an engine without the
  route (404); the view says which.
- Basis: recorded inclusive `e` of the own EXEC and FETCH calls (PARSE on request; CLOSE, client time and
  between-call waits never), recursive calls inside it and not added again; waits of a phase are the in-call waits
  of the own call and its recursive calls, each once. Phases align by key; a phase one side lacks is "unmatched"
  (absent, not zero) and its checkpoint has no point. `rest` = e − c − waits (not measured; negative = does not
  reconcile, flagged). cr / cu / p stay call-level: never allocated to objects or waits.
- Whole execution: like `executionDetail`, the file / time scope does not apply (the header says so).
- Event colours: the read families (`db file sequential|scattered|parallel read`, `direct path read[ temp]`,
  `direct path write temp`) have fixed tokens (`--ev-*` in `styles/loom.css`); other events a shade of their wait
  class's role colour in event-id order, so a colour is stable for the document.

### Dialogue (`web/src/lib/views/Dialogue.tsx`, `data/dialogue.ts`)

A mode of one picked execution in the statement inspector (`Binds | Dialogue`, persisted as `mtkprof.exec.detail`;
two picked executions keep `ExecCompare`): the execution as a sequence diagram between Client, Server process and,
only when used, Disk, TEMP and Others. Plan: `docs/PLAN-VIEWS.md` § 5; mock-up `docs/viz-concepts/dialogue.png`.

- Data: the Loom's `executions/trace` rows (`DataSource.executionTrace`, same query key `loom:<stmt>:<cursor>:<execNo>`,
  so the two share the answer). `dialogueOf(doc, trace)` makes the steps and totals, `dialogueLayout` all geometry;
  the component only draws SVG and the popovers. `null` gives the Loom's "not available" text, `truncated` a note.
- Turns: one per own call in trace order (the PARSE right before the EXEC, the EXEC, its FETCHes). The CLOSE is not
  part of an execution trace, nor is the client gap before it: io_waits stmt 21 has 204 turns, not 205 calls, and
  stmt 15's gaps are 7.43 ms, not 7.5 ms. Recursive calls roll up into their own call (`owner`): `n` and `us` count
  one level down (dep + 1, the deeper ones are inside those), grouped by statement and call kind with each group's
  calls above 10× its median (groups of 3 or more), which shows a PL/SQL loop's first EXEC (io_waits stmts 18, 19:
  483 µs and 380 µs against 28 µs).
- Wait attribution, as `internal/model/builder.go` `attachWait`: a WAIT line belongs to the next call of its cursor and
  is `between` when its `tim` falls outside the call's `(tim - e, tim]` (without timestamps: when it is idle). A
  between wait of own call k is the client gap before turn k, whatever its class (the popover says when it is not
  idle, e.g. errors.trc's `log file sync`). A recursive call's between wait inside the own call's time is part of the
  call; outside it is the gap before the turn it precedes. The first turn's gap lies before the wall clock
  (`leadGapUs`: a note, not a segment of the bar).
- Lifelines of in-call waits: name contains `temp` → TEMP; class User I/O or System I/O → Disk; `SQL*Net message to
  client` / `more data to client` annotate the reply arrow; the rest (Application, Commit, Concurrency,
  Configuration, Other, other Network waits, idle waits inside a call such as `PL/SQL lock timer`) → Others. Read
  events (`read` as a word in the name) point back at the server; TEMP uses the Loom's `--ev-temp-w` / `--ev-temp`.
- Round trips: a new one starts after an idle between wait, so calls with none between them went together (SQL*Plus
  sends PARSE, EXEC and FETCH #1 in one) and the reply arrow follows the last call of each. With no WAIT lines in the
  trace at all the round trips are unknown and every call replies.
- Collapse: maximal runs of equal `(kind, rows)`; in a run of at least `minRun` (3) turns, a turn whose elapsed or gap
  exceeds `outlierX` (10) × the run's median (medians under `floorUs` = 10 µs count as 10 µs: timer noise on µs calls
  is no outlier) leaves it as its own step (`outlier` `ela` / `gap`); the rest become frames, so a run can give frame,
  turn, frame (pieces shorter than `minRun` stay turns). A frame draws one turn with the run's medians, side arrows
  and reply annotations summed ("× n in all") and its totals on the frame.
- Totals, the true-scale `ProfileBar` over the wall clock (the first call's `tim - e` to the last call's `tim`): CPU =
  Σ own calls' `c` (inclusive of recursive calls), in-call waits by `roleOfClass`, client gaps inside the wall,
  untimed = the rest clamped at 0 (a note when CPU, waits and gaps exceed the wall: CPU counted inside waits). Facts
  line: time to first row (end of the first FETCH with rows), round trips, the most frequent rows per fetch.
- Layout: 170 px per lifeline after a 100 px gutter (at least 520 px, horizontal scroll), a margin for the
  recursive-SQL label when no lifeline lies right of the server; activation height `8 + 10·log10(1 + e / 100 µs)` px;
  at most 300 steps drawn (a note says how many more) and 3 side arrows per lifeline and turn (the rest merged).
  Every mark is focusable: hover shows its popover, click or Enter pins it, Esc closes; popovers carry `LineRef`s
  (`doc.fileOfCtx(call.ctx)`), the recursive one `StmtLink`s.
- Tests: `data/dialogue.test.ts`: synthetic `ExecTrace`s for every rule; every execution of the
  `data/testdata/findings-*.json.gz` documents through `LocalSource.executionTrace`; § 1's io_waits numbers on
  `findings-io_waits.json.gz` (written with the others by `go test ./internal/report -run FindingsDocs
  -update-findings-docs`).

### Plan replay (`web/src/lib/views/Replay.tsx`, `views/replayDraw.ts`, `data/replay.ts`)

A third mode of one picked execution in the statement inspector (`Binds | Dialogue | Replay`, persisted as
`mtkprof.exec.detail`): the execution played back on its STAT plan. Plan: `docs/PLAN-REPLAY.md`; prototype
`docs/viz-concepts/plan-replay/` (its build script writes the page from four public fixtures).

- Data: the Loom's `executions/trace` rows (same query key) and the plan. `planOfExecution` takes the dump of the EXEC's
  cursor and plan hash written after the EXEC and before the cursor's next EXEC (`exact`); else the nearest dump of the
  plan hash, whose rows are not shown (`rowsKnown` false: STAT of another execution, the default `plan_stat`).
- Model (`buildReplay`, pure, µs from the EXEC's start; the PARSE before it is only a number): waits of the own EXEC
  and FETCHes; deeper ones are `recursive`. TEMP I/O → the line with the largest own `pw` (pw minus its children's; the
  obj# of a TEMP wait repeats the last object read), block I/O → the line with its `obj`, else only the block grid,
  `PX Deq: Execute Reply` → PX COORDINATOR, `SQL*Net message from client` → client. Segments: a wait; CPU between waits
  inside a call on the lines between the previous wait's line and the next one's (the root at the call's ends); a call
  with no wait on a line spreads its CPU over the lines by their STAT self time (≥ 3 %); recursive calls; client think
  time. Rows: the root follows the fetches (exact); a line with reads follows its blocks read; HASH JOIN its probe
  side's reads and TEMP reads; a blocking line (`BLOCKING`) outputs after its inputs are done (`doneAt`), along its TEMP
  reads after that; a pipelined line follows its first started child; a leaf without reads follows the fetches or, under
  a blocking line, runs from the EXEC to the first row. Chapters: runs of `read:<line>` (reads and the TEMP writes after
  them) and `back:<line>` (TEMP reads); runs under 4 % join the one before. Block grids: datafiles and TEMP, the
  distinct (file, block) of the block waits in order, a gap between files.
- Layout (`stageLayout`, `lanesLayout`, tested): cards in a left-to-right graph for at most 5 lines, depth 2, 3 leaves
  and 560 px; else rows in dump (DBMS_XPLAN) order with tree guides, the grids in a column to the right (the tree takes
  the width without them). Lanes: CPU, one per plan line, recursive SQL and other waits when there are any, client.
- Drawing (`ReplayScene`): canvas 2-D; the lanes are painted once into an offscreen canvas, the playhead per frame. Seek
  replays the blocks' state from the start without motion. At most 6 block flights start per frame and 240 row dots
  travel an edge over the execution. The frame loop runs while playing (and 1.2 s after, for what is in flight) and the
  figure is on screen; captions are written into the DOM by refs, not React state. Colours: `--c-cpu`; TEMP write /
  read `--c-userio` / `--c-sysio` (the Loom's two browns cannot be told apart in a grid of cells); objects `--ev-direct`,
  `--ev-scat`, `--c-commit`, `--c-concurrency`; client time `--c-idle`; fetch packets ink. Reduced motion: no autoplay;
  playing moves the playhead and counters without flights, dots or glow.

### I/O map (`web/src/lib/views/BlockMap.tsx`, `data/blocklayout.ts`, `data/iomap.ts`, `data/objnames.ts`, `data/iostats.ts`, `data/iohot.ts`, `data/iodensity.ts`, `data/densitylayout.ts`, `data/blockset.ts`)

The Blocks view until 2026-11-08 (round 2: `docs/PLAN-IOMAP.md`); the view id is still `blocks`, ⌘I / Ctrl+I opens it. A
full-bleed view (`full: true`) that draws every physical I/O wait with a block address at (I/O order or time, block number):
one panel per file (p1) or per object, marks as tall as the blocks they moved, the objects' block ranges as faint bands. Full
scans are diagonals, re-reads repeated hits, a sort spill a write stripe then a read stripe, a multipass hash join a sawtooth.

- Frame: a toolbar row (`I/O order | Time`, the Colour and Panels selects, the filter chips, zoom out / in / Reset, Display,
  the side panel button), a status row (counts, "showing 1 in k", the zoom's range with ‹ Out, Reset and "Use as time
  window", the zoom keys), the figure (navigator, legend, brackets, panels, the x axis and its title; it scrolls) and the
  side panel (`lines.css`'s `.lines-side` with icon tabs Objects, Statements, Distributions, Display). Settings persist as
  `mtkprof.blocks.{limit,color,axis,panels,packed,bands,names,side,sideTab}`.
- Zoom: `State.ioZoom` (`IOZoom`: `range` or null, `blocks` per panel key), `zoomIO(z, replace)`, `zoomOutIO`,
  `resetIOZoom`; `setWindow`, `pickBlock`, `showBlocks` and a new trace clear it. A drag's shape (`dragKind`) picks time,
  blocks (`rangesAt` on the panel's y scale) or both; the time of an order-axis stretch is `orderToTime`. ⌘/Ctrl + wheel
  (`scaleRange` at the pointer, steps within 700 ms replace one entry), `+` / `−` / `0` / ← → (`panRange`) on the window
  while no field has focus, a double-click is ‹ Out. The query's window is the zoom's range after 200 ms without a change
  (`useSettled`); meanwhile `rowsIn` draws the previous answer's rows inside it. The navigator draws the unzoomed answer
  (the last one seen for the scope and filter, else a 5,000-row query of its own) per 2 px over `timeExtent`, the zoom as a
  box (drag to pan, drag beside it for a new range, double-click resets).
- Names (`objnames.ts`): `objectNames` (bundle rows, then plan lines' `obj` / `object` with `typeOfOp`), `objInfo`
  (cached per document; a remote document finds bundle names one by one), `containerNames` (timestamp markers' `PDB1(3)`),
  `pdbOfCtx`, `objParts` / `objText` with `NameOpts` (schema, PDB, partition, obj#; `ObjName` greys the qualifiers).
- Colours (`colorRows(map, events, by, ColorCtx)`): event, object, type, schema, tablespace, file, statement, session (named
  categories ranked by rows, 14 hues then `--c-idle`; temp waits are a `temp` entry in the type and schema modes and keep
  their event colour in object mode; unknown names a `none` entry), latency and size (`bucketOf` on `LATENCY_BOUNDS` /
  `SIZE_BOUNDS`, ramps `--bm-lat-0..5`, `--bm-size-0..5`). `Coloring.entry` maps each row to its legend entry: the legend's
  highlight (and the side panel's object / statement highlight) is a per-row mask `drawBlockMap` paints over the others,
  which it draws at `DIM_ALPHA`.
- Panels and the y axis: `panelsOf(map, events, { by, packed, zoom })`; a panel has a key (`f12`, `o108609`, `t203`, `n12`,
  `rest`) and a `YScale` (segments of `[lo, hi)` of a file on px `[y0, y1]`): `linearY` (a range shorter than the panel at
  `MAX_PX_PER_BLOCK` is widened) or `packedY` over `touchedRuns` (merged runs, gaps under 1 % closed, at most `MAX_SEGS`;
  short runs raised to `MIN_SEG_PX`, the stack centred when it does not fill the panel). `yOf`, `ySpan` (a mark cut to its
  segment; null: not on this axis), `rangesAt`, `blockAtY`, `yTicks` (no two labels closer than 12 px).
- Side panel numbers (`iostats.ts`): `objectStats` (per object or temp file: waits, reads, writes, time, blocks, distinct
  blocks, reads per block, `seq` = share of waits starting within `SEQ_GAP` blocks after the previous one's end),
  `latencyHists` (log2 µs buckets, p50 / p95 / p99 by nearest rank), `sizeHists`; the Statements tab is `rereadOf`. These count
  the rows drawn; the Objects and Statements tabs use `IOHot.objects` / `stmts` instead (exact over every wait, "Exact") when
  `DataSource.ioHot` answered for the same scope (`exactObj`, `exactStmt` map them to the same shapes; distinct = blocks read).
- Hot blocks tab (`HotTab`): `DataSource.ioHot(scope, { limit: 100, sort })` (also asked while Objects or Statements shows), the
  runs with `ObjName` of their top object (temp runs "temp segments"), file and range, reads, re-reads, min–max per block and the
  peak, time, writes, first → last, the statements (`StmtLink`); `exact` / `bound` / `distinctExact` notes; the sort is persisted
  (`mtkprof.blocks.hotSort`). A click (`showRun`) sets a `blocks` focus (the mask keeps the rows that overlap the run) and zooms the
  run's panel (`f<file>`, else `t<file>` / `o<obj>` / `rest` / `n<file>`, read from the figure's panels through a ref) to the run
  with as much context again on each side, keeping the time zoom; the figure scrolls that panel to the centre.
- Density layer (`data/densitylayout.ts`, drawn by `drawBlockMap(…, { density, marks })` after the grid and the bands, before the
  marks): `densityRequest(panels, xs, k, total)` builds `DensityReq` from the layout (order: each `XScale` segment's rows × k as
  match indices, cut at total; time: the domain; each panel's `ys.segs`; bins = px / `CELL_PX` (4), the cell grown so the request
  stays inside the engine's limits, at most 64 panels); asked `QUERY_DELAY_MS` after the request key rests (`useSettled`), only while
  the map's own query is not loading; `densityLayer(d, panels, xs, k, measure, scale)` maps each cell to a rectangle by the ranges
  it covers (`xRangeOf`, `yRangeOf`; order positions / k on `xOfIndex`, blocks on `ySpan`) with `f` = `densityF` (√ or log of
  v / max over every panel); `cellAt` is the hover. An answer of another scope is not drawn on the order axis (its indices count
  from another start); on the time axis it is, while the next loads. `DensityKey` is the legend bar, `CellTip` the tooltip. Settings
  `mtkprof.blocks.{density,densityBy,densityScale,marks}`; colour `--bm-dens`.
- Colour mode `reread` (`READS_BOUNDS` 1, 2, 4, 8, 16 inclusive, ramp `--bm-rr-0..5`) reads `IOMap.reads` (the view asks
  `ioMap(…, { reads: true })` only in this mode); `rowsIn` keeps `reads` aligned with the rows it keeps.
- Data: `DataSource.ioMap(scope, limit, stmt?, event?)`: `RemoteSource` gets `api/io/map` (`scopeParams(scope, false)`,
  rows normalised to `IOMAP_COLS` if a future engine reorders `cols`; a 404 is `null`: an older engine), `LocalSource`
  runs `ioMapOf`, the twin of `analyze.IOMapOn` over the wait columns: the same classification (`isBlockIO` /
  `blocksParam` from the parameter names), the same window rule (`[tim-ela, tim]` overlaps), idle ignored, the same two
  passes and every-k-th sampling with `total`, `files` (`[lo, hi)`) and `events` over all matches. The shared case
  `web/src/lib/data/testdata/iomap-case.json` keeps them equal. The control file events (`control file sequential read` /
  `single write`) are not block I/O: their p1 is named file# but is a control file's number (`Event.IsFileP1` / `isFileP1`
  exclude them by name). The document's `ela` is an f64 column; its `obj` stays i32, which holds every "none": the model
  reads 23ai's obj#=4294967295 as -1. `null` without facts (`-aggregate`): the view says so.
- Scope: the store's window (or the zoom's range), contexts and files (`useScope`), plus an optional statement and event
  (`State.blocks`, the toolbar's chips); `limit` 5,000 / 20,000 (default) / 100,000 (Display tab).
- Derived (in `iomap.ts`): `extentsOf` (an object's block ranges in one file: the union of `[block, block + blocks)`,
  overlapping ranges merged, touching ones kept apart, so io_waits gives MTK_ORDERS 26 ranges / 496 blocks and MTK_CUST 45
  / 1,204, its extent counts); temp waits never count for an object (their obj# names the statement's object, not the
  blocks' owner); `rereadOf` (per statement or object and file: reads, writes, blocks moved, distinct blocks as the union
  of the ranges, reads per distinct block: stmt 22's temp reads 5,612 on 276 blocks = 20.3); `orderToTime` (a brushed
  stretch of rows as `{startTim: min(tim - ela), endTim: max(tim)}`).
- Layout (`blocklayout.ts`, unit-tested, no DOM): panels in file order, height clamp(60, 320, 40 + 40·log10(1 + hi − lo))
  px, 60 px under 16 waits; y = block within `[lo, hi]` with 4 px kept free at both ends; marks min 1 px tall (2 px under
  500 marks, 5 × 3 px under 16), 1 px wide (2 px at ≤ 2,000 rows, up to 3 px where a slot is wider), centred in their order
  slot. x is the order index by default: piecewise linear, the statement (or phase) runs narrower than 64 px widened to
  64 px and the rest sharing the width (`orderScale`; linear when nothing is short or the short ones would need half the
  width; the caption gives the largest factor, breaks are marked on the axis and as faint lines in the panels); or tim
  (`timeScale`, a mark spans its wait). Brackets: maximal runs of one statement (`stmtRuns`; a deeper recursive wait in the
  same context belongs to the run it sits in, and recursive waits right before a shallower statement of their context to
  that statement's run), shown when there are at most 12, with the phases (the contexts' actions) above them; above 12 the
  phases alone (at most 40). Labels go on up to three rows (`labelRows`). Colours (`colorRows`): by event (`eventTones`:
  User I/O reads `--c-userio` in shades, writes `--bm-write`, temp reads / writes `--bm-temp-r` / `--bm-temp-w`, other
  classes their role), by object or by statement (the categorical role hues by blocks / rows, 14 at most, then
  `--c-idle`); temp waits keep their event colour in object mode. `hitTest` finds the mark under the pointer.
- Drawing: one canvas per panel (`devicePixelRatio`, `ResizeObserver`, redrawn on a theme change: the store's toggle,
  `data-theme`, the system scheme), painted by `drawBlockMap` (grid, bands at 13 % with a solid ruler left of the plot,
  stretch boundaries, marks grouped by colour) with colours resolved from the tokens (`resolveVar`, `tokenShade`); an SVG
  overlay per panel for the brush, the crosshair and the hovered / pinned mark; axes, titles, brackets and the legend are
  DOM. Hover shows a tooltip, a click pins it as a popover (`usePopover`: Esc or a click outside closes it) with the
  `LineRef` (file from `doc.fileOfCtx(ctx)`) and the `StmtLink`; a drag zooms (above). The side panel's tabs count the
  rows drawn; sampled, they say "showing 1 in k" and mark scaled counts ≈. Empty states: no WAIT lines at all, no event with a
  block address, or "No physical I/O waits in scope: every read was a buffer cache hit" with the scope's chips.
- Budget (measured): `ioMapOf` over 1 M waits 12 ms; layout and paint calls of 20,000 marks 11 ms. 2026-11-08 on 400 k block waits
  (scans, a re-read spill, scattered reads; Node, M-series): `ioMapOf` 8 ms (77 ms with reads), `ioDensityOf` 83 ms (default) /
  112 ms (300 × 80 per file), `ioHotOf` 310 ms (the per-object and per-statement distinct sets cost most). The engine on
  `testdata/big` (spill): see HANDOFF § Measured budgets.
- Tests: `data/ioblocks.test.ts` (the shared case `ioblocks-case.json` for `ioHotOf`, `ioDensityOf` and the reads, `BlockSet`,
  `BlockCounter`, `densityParams`, `xBin`, odd waits), `data/densitylayout.test.ts` (every mark of io_waits on a cell that counts it,
  order and time axes, panels per file and object, sampled; the limits; paint order), `data/iomap.test.ts` (the shared case, `makeDoc` cases for classification, sampling, scope and the derived
  helpers, § 1's io_waits numbers on `findings-io_waits.json.gz`), `data/blocklayout.test.ts` (panels by file and object,
  linear and packed axes, marks, colour modes, brackets, hit test, zoom ranges, `drawBlockMap` with and without a
  highlight on a recording context), `data/objnames.test.ts`, `data/iostats.test.ts`, the store's zoom stack.
- Engine side: an engine session's model is aggregation-only (no waits), so `analyze.Accumulator` keeps the obj# and file#
  its waits named (`RefIDs`; `model.RefIDSource`, `Model.WaitRefIDs`) for `model.ApplyRef` and `report.RefQueries`
  (before, a bundle named only the plans' objects there, and the database fetch asked for no datafiles).

### The 10053 reader (`internal/opt`, `internal/trace/dump.go`, `web/src/lib/views/opt`)

Decisions: DESIGN § The 10053 reader. File format: `docs/trace-format-10053.md`. Approved mock-up:
`docs/mockups/10053-reader/` (its throwaway parser `tools/parse.mjs` is what the Go scan was ported from).

Pipeline for a 10053 file:

1. **Sniff** (`trace.SniffFile`, `internal/peek`): the file's kind, `10046`, `10053` (at least one dump and no 10046
   record) or `both`. A 10053 file takes the path below; a `both` file is a 10046 trace with a note; a trace set
   leaves its 10053-only files out (`model.DropOptFiles`, `model.OptInputs`).
2. **Scan** (`opt.ScanFile` / `opt.ScanReader`): one streaming pass gives `opt.File` (name, lines, release, version,
   `Tested`, `Records10046`, a `DumpInfo` per dump) and an `opt.Dump` per dump.
3. **Document or routes**: the document of a 10053 file (`api/doc`, the JSON the standalone HTML embeds, `mtkprof
   json`) is the document of an empty 10046 model plus one field, `opt` (`file`, and in a document made for a client
   without a server, `digest`: the dumps and the digest's lines). A session of an engine or of `serve` serves
   `GET api/opt/dump?i=N` (the `opt.Dump` as JSON) and `GET api/opt/text?i=N` (the lines `viewFrom..viewTo` of dump N,
   `text/plain`, joined by `\n`, no `\r`). The engine's session object gains `optSqlIds` for the desktop's "10053"
   mark. A shell that sees `doc.opt` shows the 10053 view and none of the 10046 views.
4. **Source** (`OptSource` in `data/opt.ts`): `file`, `dump(idx)`, `text(idx)`. Three implementations: HTTP (the apps),
   the report's document (standalone: a sparse text of the digest's lines) and memory (`memoryOptSource`, the tests and
   the dev harness).
5. **View** (`views/opt/OptView.tsx`): indexes the dump once (`indexDump`), builds the rows (`buildRows`), searches,
   dresses lines, shows the panels.

#### The scan (`internal/opt/scan.go`, `dump.go`, `outline.go`, `facts.go`, `landmark.go`)

- **One streaming pass, lagging stages.** Each line is read once into a ring of 16 lines. Four stages follow the read
  at fixed distances, so each sees the lines it needs ahead of it: the read stage (marks the lines of 10046 records
  and counts them), banner pass 1 (a rule line, a title, a rule line; needs one line ahead), banner pass 2 (a title
  with an underline of about its length; needs the roles of the two lines after) and the main stage (five lines
  behind the read). A flush at the end of the file runs them to the last line. What is kept of the text is the ring;
  everything else is the model, so **memory is proportional to the model, not to the file**.
- **Where a dump starts and ends.** A `Registered qb: X 0x… (PARSER)` line starts a dump (`opt.IsStart`; the same
  rule as `trace.IsDumpStart`), the `END SQL Statement Dump` banner ends it (`opt.IsEnd`). Further `(PARSER)` lines
  while the parser's query blocks are still running are part of the dump; one after they are over starts a new dump
  and marks the first `Truncated`. A file that ends inside a dump marks it `Truncated` too. A file of another
  version, an empty file or one with no dump gives a `Scan` without an error.
- **Views tile the file.** `ViewFrom..ViewTo` is what the reader shows for a dump: dump 1 starts at line 1 (the
  prologue is its node `file-header`), each dump runs to the line before the next one, so the lines after the END
  line (the adaptive plan's `AP: qesdp…` lines at the first execution) belong to the dump before them (node `after`).
  `From..End` is the dump itself. The test `checkInvariants` requires that the views tile the file.
- **A dump's state** (`dstate`): a stack of open outline nodes, one level number per node kind (a phase 1, a costing
  run 5, …): opening a node of level L closes the open nodes of level L and deeper, which is all the outline needs
  (it is parse.mjs's stack machine). Beside it the state machines of the facts: the statement as typed, the legend,
  the tables (the "Objects referenced in the statement" list and the costing runs' table lines, generated view names
  left out), the plan table with its query blocks and predicates, the peeked binds (other_xml's section, else Bind
  Info), the hints and the Hint Report, the `UNPARSED QUERY IS` statements, the altered parameters and `OPT_PARAM`
  ones, and the run header's repeat of the statement.
- **The 10046 records inside a dump** (an interleaved file): the read stage marks a line `skip` when it belongs to a
  10046 record (`PARSING IN CURSOR` through `END OF STMT`, a `BINDS #` block with its lines and quoted multi-line
  values, `PARSE`, `EXEC`, `FETCH`, `CLOSE`, `WAIT`, `STAT`, `XCTEND`, `ERROR`). A skipped line is outside the outline,
  the landmarks, the facts and the digest; its ranges are subtracted from the digest. `Records10046` counts them.
- **Memory and speed, measured** (`go test ./internal/opt -run Huge -v` and `-bench Scan`, 2026-11-11, on an Apple M4):
  200 dumps of the two-dump fixture back to back, 132 MB, 2,796,300 lines: 459 ms = 287 MB/s (the target is 100 MB/s,
  `BenchmarkScan`; the test that required it went 2026-12-25: under a parallel `go test ./...` it measured 100 MB/s on a
  machine that does 277 alone); one dump of 2,014,895 lines (99 MB, the size reported for a statement with a 120 s parse) in 344 ms = 288
  MB/s, with 27,313 nodes, 24,268 landmarks, 71,574 roles and 51,545 digest ranges, **24 MB** of heap held by the
  model (the test requires less than half the file size) and a 3.5 MB text digest written in 9.3 ms. Runs differ by a
  few per cent; the figure to quote is about 290 MB/s.

#### The model (`internal/opt/model.go`)

`model.go` is the data contract: the JSON of these types is what the engine serves, the standalone report embeds and
`data/opt.ts` mirrors (`data/opt.test.ts` reads `model.go` and fails when the two drift; a field may be added, never
renamed or removed, without the TypeScript twin in the same commit; `TestJSONShape` pins the Go side). Line numbers are
1-based file positions, a `Range` is inclusive.

| Part | What it is for |
|---|---|
| `File`, `DumpInfo` | the dump list (sql_id, `Nth` among the dumps of that sql_id, statement start, tables, `PlanHash`, run count, line counts, `Unplaced`, `Truncated`) and the 10046 mark's key (`SQLID`). `PlanHash` is the `plan_hash` of other_xml, which is the `plh` of the 10046 EXEC line; the dump header's `plan_hash_value` is another hash |
| `Dump.Tree` (`Node`) | the outline: kinds in `kinds.go` (`KindMeaning` gives each a line; the guide's `GUIDE_SECTIONS` covers the same list), the `from..to` of every node, nodes nest and siblings are in file order, with the fields each kind carries (a run's query block, number, verdict, `SameAs`, `BestJo`; a join order's tables, cost, `IsBest`; a table's `Best`; a join step's `Method`; `Result`, the right-hand text of the row) |
| `Landmarks` | key lines: `best-ap`, `best-jm`, `final-cost`, `aborted`, `verdict`, `refused`, `hint-error`, with a tone (`kept`, `rejected`, `problem`) |
| `Folds` | ranges the formatted text closes by default, with kind, label and line count |
| `Runs` | the costing runs, the same objects as the run nodes (`ID` links them) |
| `SQL` | the `UNPARSED QUERY IS` statements: line, label, text, `SameAs` (line of an identical earlier one), `Prev` (line of the previous statement in the file) |
| `Plan` | the plan table (`Cols`, the header's columns; `Rows`, with numbers as printed: `96K`, and `Extra`, the cells of the columns after Time), `QBs` and `Preds` by operation id |
| `Legend` | the trace's own list of abbreviations, per dump (the glossary) |
| `Banners`, `Roles` | what the formatted text dresses: a role per line (`bt` banner top, `bh` title, `bb` bottom, `uh` heading above an underline, `ul` the underline) |
| `Hints`, `Binds`, `BindLines`, `Altered` | hints with their flags and the Hint Report, the peeked binds, the lines that print a bind value (what redaction acts on), the altered parameters and fix controls |
| `Digest` | the line ranges the digest keeps, ascending, not overlapping |

**Node kinds** are the sections of the format (`kinds.go`): `dump`, `file-header`, `after`, four `phase-*`
(environment, transformations, costing, result), then under them `parser-qbs`, `preamble`, `opt-info`, `statement`,
`legend`, `params*`, `qt`, `cbqt`, `cbsec`, `tsec`, `registered`, `peeked-binds`, `spd`, `iteration`, `run`,
`final-query`, `run-head`, `base-stats`, `table`, `join-search`, `join-order`, `join-step`, `ap-search`, `final-cost`,
`stmt-dump`, `plan*`, `other-xml` with its parts, `state-dump*`, `qb-registry` and `hints`. The meaning of each is one
line in `kindMeaning`; a line in no section of the open phase counts in `Unplaced`.

#### How the parts are decided

- **Landmarks** (`classifyLandmark`, by the line's first bytes, no regular expressions): `Best:: AccessPath:` and
  `Best:: JoinMethod:` (kept); `Final cost for query block` (kept); `Join order aborted` (rejected); `XXX: Updated
  best state` (kept), `: Not update best state`, `: Will not use`, `: Will not merge` (rejected); an `atom_hint` with
  `err=` 1 to 9, `Syntax Error:` and `WARNING: SOME HINTS HAVE ERRORS` (problem); a line with the word `bypassed`
  (any case), `not valid since`, `Cannot`, `invalid because`, `validity checks failed` or `not performed` (rejected).
  The first rule that matches wins; the text is the line trimmed.
- **Iterations and verdicts.** `XXX: Starting iteration n, state space = …` opens an `iteration` node; the verdict
  line of the same prefix (`Updated best state` or `Not update best state`) closes it and is stored on it with its
  line and `Kept`. Searches nest (JPPD inside CVM): an iteration's `RunIDs` include the runs of the iterations inside
  it, and a run shows the verdict of the innermost iteration that holds it.
- **Costing runs.** `kkoqbc: optimizing query block X (#n)` to `kkoqbc: finish optimizing query block` is a `run`; runs
  are numbered in file order (`n of N`); a run costed after `Final query after transformations` (the Costing phase)
  is `Final`; `BestJo` is the `Best join order: N` of its Final cost, and the join order with that number has
  `IsBest`. `SameAs`: while a run's lines pass, a hash of its text (two 64-bit mixes and the line count) is kept with
  `0x…` numbers and the numbers after `addr=`, `in-use=` and `alloc=` replaced; a run with the key of an earlier run
  gets that run's number and a fold "same as run N".
- **Folds**, all closed by default, one per start line (the outer one wins): `params` (the default-value parameters,
  trimmed of blank lines), `state` (the optimizer state dump) with `fix` inside it (the fix controls), `ap` (an
  adaptive plan search), `same-run`, `stmt-again` (a run header's or statement dump's repeat of the statement text,
  compared with the statement as typed) and `same-sql` (an `UNPARSED QUERY IS` statement equal to an earlier one).
- **SQL versions.** Each `UNPARSED QUERY IS` header gives a label (what the header, or the line before it, calls
  it); the statement is the line after. `SameAs` and `Prev` link versions. `FormatSQL` / `FormatSQLLines`
  (`sqlfmt.go`) is a port of the mock-up's `sqlfmt.js` and of `data/optsql.ts`; `internal/opt/testdata/sqlfmt_golden.json`
  (made by `gen_sqlfmt_golden.mjs` from the JavaScript formatter) pins that Go prints what the browser prints.
- **The digest** (`Digest`, `WriteDigest`): a set of line ranges, accumulated as the lines pass. The parser's query
  blocks, the preamble, the altered and `OPT_PARAM` parameters, the peeked-binds sections, the plan, the query block
  registry, the hints and other_xml (without its one-line XML registry) are kept whole; so are each landmark with the
  lines indented deeper that follow it (the `Cost:` line after `Best::`, the four lines after `Final cost`), the
  iteration lines and the run's first and last lines. The text digest prints the sections of the model: sql_id and
  SQL as typed, altered parameters, peeked binds, the outline with `from`, `to` and line counts, landmark lines
  verbatim with their line numbers by kind, each SQL version pretty-printed (an identical one only named), the final
  plan (the trace's own lines when a line function is given, else rebuilt from the model), the hints. On the 15
  dumps of the fixtures it keeps 5.0 to 8.5 % of the lines (`TestDigestShare`, which fails above one third).
- **Redaction** (`TextOptions`): `-binds none` leaves the values of `Dump.Binds` out and says so; `-redact-binds`
  replaces `Binds[].value` through the function the CLI gives it (the type and the value); the standalone report's
  digest lines at `Dump.BindLines` are replaced the same way. The SQL text and predicates keep their literals.

#### The Search map (`internal/opt/outline.go`, `dump.go`; `data/searchmap.ts`, `searchmaplayout.ts`, `views/opt/SearchMapPanel.tsx`)

Decisions: DESIGN § Search map. The model carries the costs the drawing needs, as printed strings (`omitempty`, in
`opt.ts`'s `OptNode`, `OptRun` and `OPT_KEYS`, in the OpenAPI Node schema): a `table` node's `ref` (the section's
`NAME[ALIAS]`, the key a join order's first table is found by; the latest section costed before the order wins) and
`accCost` (its `Best:: AccessPath` cost, two lines down for an index path; none for a generated view); a `join-step`'s
`stepCost` (the `Cost:` of its `Best:: JoinMethod`); a `join-order`'s `posCosts` (the lines of its last `Best so far`
block); a run's `finalCost` (node and `Run`). An aborted order with no join step and one whose last step has no cost
are told apart by the existing children; in the fixtures every abort with steps is the second kind. The opt model is
not in the engine's cache, so no cache format changed.

`buildSearchMap` turns a run node into searches (a run can hold several join searches: order numbers restart),
orders and positions; numbers are parsed only to place marks. `layoutSearchMap` sizes columns (56 to 3 px, then the
plot scrolls; dots drop below 4 px; 2,000 orders of ten tables lay out in under 300 ms in the test). The panel
follows the run holding the selected line, keeps a picked run until the selection enters another, and a click on a
column calls `select(line, 'top')` (folds open). `TestSearchMapBestOrderCost` compares the winner's last best-so-far
cost with the printed final cost on every fixture present (271 runs; the 47 that differ are listed by name in the
test, so a new difference fails); `TestSearchMapFixture` keeps `web/src/lib/data/searchmap.fixture.json` (opt_two's
dump) in step with the scan: `go test ./internal/opt -run SearchMapFixture -update` rewrites it. The dev harness data
(`web/dev/opt-two.model.json`, `optsynth.ts`) predates these fields, so the dev harness map has no costs.

#### The parser's dump tracking (`internal/trace/dump.go`, `kind.go`)

The 10046 parser must not take a dump's lines for 10046 lines, so it tracks dumps with a three-state tracker
(`optTracker`: outside, in a dump, in the chatter after the END banner):

- A dump starts at a `Registered qb: <name> 0x<hex> (PARSER)` line seen outside a dump and ends at the `END SQL
  Statement Dump` banner (`IsDumpStart`, `IsDumpEnd`). `Stats.Dumps` lists them (`First`, `Last`, `SQLID`, `Cut`).
  A dump cut short by the end of the file, or by a `TRACE CONTINUES IN FILE` marker, has `Cut`.
- Inside a dump a line keeps the kind of a valid 10046 record, of a `*** ` marker or of the 21 `=` separator; every
  other line is `KindOpt` ("optimizer"). The bind lines of `Bind Info` look like a `BINDS` body, but only a real
  `BINDS #` header opens the parser's bind state, so they stay optimizer lines.
- After the END banner come up to a few hundred lines of adaptive-plan chatter (`AP: qesdp…`); they are `KindOpt` up
  to the next record, marker, separator or dump. After a first dump, the lines the event writes while the statement
  runs (`AP: …`, and `kkeCostToTime: …` with its two continuation lines before a STAT line) are optimizer lines
  wherever they sit between records.
- A trace without dumps pays one comparison per line; the 10046 golden tests pass unchanged.
- `Stats.FileKind()` and `trace.SniffFile` give the `FileKind`: `FileKind10046`, `FileKind10053`, `FileKindBoth`,
  `FileKindNone`. `SniffOptions.StopAtRecord` ends the read at the first 10046 record (enough to decide "10053 only":
  cheap for a 10046 trace, whose first record is near the start; a file whose first record precedes its first dump
  then reads as 10046), `MaxBytes` bounds the read.

#### File kind, peek, set exclusion, the interleaved note

- **Peek** (`internal/peek`): `Summary.Kind` is `"10046"`, `"10053"` or `"both"` (`""` for a background process
  trace), `OptDumps` counts the dumps and `OptSQLIDs` lists the sql_ids of the first `MaxOptDumps` (100) in file
  order. The folder picker reads them. Since the dump reader `Kind` can also be `"diag"`, with `Sections` (§ The dump
  reader).
- **An interleaved file** is a 10046 trace to the model: `model.FileEntry.Dumps` (`DumpRange`: first, last, sql_id,
  cut) keeps the ranges and `noteDumps` adds one note per file under the trace facts (`DumpNote`: "2 optimizer
  (10053) dumps in this file, lines 54-18356 and 18684-28072; not shown as 10053 yet", at most five ranges, then "and
  N more"; a set names the file). Persisted: `model.PersistVersion` 3 and **`engine.CacheIndexFormat` 8** (before, a
  session cached from such a file holds unknown-line counts and no note).
- **Sets**: `model.DropOptFiles` takes the files that hold only dumps out of a set that also has other files and returns
  one note per file ("opt_two.trc is a 10053 file; open it on its own"). A set of one file, or made only of 10053
  files, is returned as it is. Since the dump reader it takes out the files of diagnostic dumps only as well ("x.trc
  holds diagnostic dumps only; open it on its own").
- **The engine session of a 10053 file** is a session of its own kind; it is never part of a set, and the desktop opens
  it in its own tab.

#### The Go side around the scan (`internal/report/opt.go`, `internal/slice/opt.go`, `cmd/mtkprof/opt.go`, `internal/engine`)

- **The model of a 10053 file is empty.** `Model.OptOnly()` is true for a single file with dumps and none of the 10046
  record line kinds; the dumps are read by `internal/opt` from the file itself (`report.OptScan` returns nil for any
  other model: an ordinary trace, an interleaved one, a set; `report.OptScanView` with `explicit`, for a session opened
  with `view` 10053, scans any single file that holds a dump, so an interleaved file opens as 10053 on request: § The
  dump reader, the `view` option). So a 10053 session's dumps are never in the index cache;
  the cache holds the empty model, and the scan (about 290 MB/s on an Apple M4) runs when the session opens.
- **The document**: `report.DocOptions.Opt` (`report.OptInput`: the scan, a line function, `Digest`, the bind text
  options) adds the member `opt` (`OptDoc`: `file` and, with `Digest`, `digest.dumps` and `digest.lines`, runs of
  consecutive lines of the dumps' digest ranges). `Digest` is set for a client without a server (`html`, `json`, the
  default command, the engine's HTML and JSON exports).
- **The routes**: `slice.OptServer` serves `GET /api/opt/dump?i=N` and `GET /api/opt/text?i=N` (404 for a server of a file
  that is not a 10053 one, or an N out of range). It keeps the scan (made once) and the JSON of the dumps served, and
  reads the text through the file's line index, else through an `opt.LineReader` it makes on first use. `serve` and
  the engine's sessions mount it (`/s/{id}/api/opt/dump`, `/s/{id}/api/opt/text`; the plain-text 404 for a session that is not a
  10053 file, the JSON envelope for no such session); the engine adds both routes to the session's route list (OpenAPI).
  The routes ignore the session's bind mode: the dump's model and the text are the file's.
- **Sets**: `model.OptInputs` is `DropOptFiles` for the entry points that read a 10053 file as such (the CLI, the
  engine's sessions): a mixed set loses its 10053 files, a set of only 10053 files is cut to its first file, and each file
  left out is named in a note added to the document's notes. The engine's session object (`SessionInfo`) and its
  session events carry `optSqlIds`, set when the session is ready (the answer to `POST /engine/sessions`, in state
  `opening`, has none).
- **CLI**: `report`, `html`, `json`, the default command and `serve` read a 10053 file with `internal/opt`; `lint` lists
  its line kinds and dumps. A command with nothing to show for it fails with one line (`buildTrace`): "x.trc is a 10053
  file: nothing to pivot; mtkprof report prints its digest", with "nothing to export" (`export`), "no STAT plans to
  extract" (`plan`), "no object names to collect" (`refscript`) or "to look up" (`ref -db`), "no brief to make" (`brief`)
  and "nothing to compare" (`compare`) in the place of "nothing to pivot". `mtkprof mcp` given only 10053 files stops
  with "mcp: x.trc is a 10053 file; the assistant and MCP read 10046 traces only in this version".
- **Refusals in the engine** (`optRefusal`, `internal/engine`): the assistant, the brief and the comparison answer a
  10053 session with `bad_request` "x.trc is a 10053 file: …" (the assistant reads 10046 traces only in this
  version; a brief is made of 10046 traces only; it cannot be compared); `api/report?format=csv` with "x.trc is a 10053
  file: nothing to export as tables; format=text is its digest"; a session opened with `options.follow` on a local
  10053 file with "follow: x.trc is a 10053 file (optimizer trace); it cannot be followed live: open it without follow"
  (`startLive` sniffs the file, up to 64 MB, before it starts; a remote follow's mirror is not sniffed).
- **Bind redaction of the digest** uses the 10046 token (`model.RedactToken`, so a value gives the same token in either
  kind of report); a string value is hashed without the double quotes the 10053 prints around it, and its length is that of
  the unquoted value.

#### Why the client holds a dump's whole text

A dump is megabytes (4.7 MB for a ten-table join, 99 MB in the huge test). The first plan was routes for the outline,
the landmarks, pages of lines and search with counts per node. The contract replaced them with two routes and a client
that loads a dump's model and its whole text once: search, folds, dressing, the line map and every jump then run
without a round trip, and a keystroke in the search costs one pass over the text in the browser. The cost is the memory
of the dumps held: the open one and the one before it (`data/optcache.ts`, a least-recently-used cache of two per source,
the one place that keeps them; the sources keep nothing between calls), so switching back and forth between two dumps is
instant and a third is asked for again. The standalone report has
no server, so it holds the digest's lines only and the centre says what is missing.

#### The row model and search in the browser (`data/optrows.ts`, `optsearch.ts`, `optindex.ts`, `optdress.ts`)

- **Rows.** `buildRows(ix, text, {mode, closed, planText})` makes the rows of the open dump; every row is 20 px and keeps
  the line it stands for, so search, landmarks, bookmarks and the line map work on rows. Raw with every line present
  builds nothing: row k is line `viewFrom + k`. Otherwise one pass: a closed fold becomes a `fold` row (its first line,
  count and reason) and jumps over the range; the plan table becomes a `planhead`, `plancols`, `planop` and `planpred`
  rows; a banner or underline heading a `head` row; an `UNPARSED QUERY IS` statement the pretty-printed `sql` rows; a
  run of lines a digest does not hold a `gap` row ("1,234 lines not in this report (lines 2032-3265)"); the rest `line`
  rows. A line with no row of its own takes the row before it (`rowOf`).
- **Viewer** (`OptViewer.tsx`): a window of rows is rendered, moved in steps of 8 rows with 8 rows of overscan; a line
  longer than 4,000 characters is cut; the glossary card is a hover element. Rows are 20 px, and the scroll bar covers at
  most 8,000,000 px (`data/scrollmap.ts`, shared with the Lines viewer): a dump of more than 400,000 rows maps the scroll
  position to the first visible row, the rows are laid in a sticky layer, and a jump sets the scroll position and keeps the
  row it placed (`expected`) until the user scrolls. The plan band draws the extra columns of `Plan.Cols[7:]` (`PlanRow.Extra`:
  Pstart, Pstop; TQ, IN-OUT, PQ Distrib) after Time, left out when the band cannot keep 12 characters of the operation
  and 6 of the name beside them. `dressLine` gives a line its class and
  spans (the `GBP:` prefix, `Best::`, glossary terms, `name = value` keys).
- **Search** (`searchText`): literal or regular expression, case option, one pass over the lines the text has (120 ms
  after a keystroke); the hits are an ascending `Int32Array`, the outline's count on each node is two binary searches
  over the node's line range. On a digest the search reads the lines in the report only and says so.
- **Index** (`indexDump`): nodes with parent and depth, the node that starts at a line, the folds, landmarks and SQL
  versions by line, `pathOf(line)` (the chain of nodes that hold a line, by binary search per level; it feeds the
  where-am-I path, the guide and the outline's current node).
- **Plan table** (`internal/opt/facts.go`): the rule lines of the table have one `+` group for each column group (two in a
  plain plan, three with Pstart/Pstop or TQ/IN-OUT/PQ Distrib), so the table ends at the last of them and the query block
  and predicate sections after it are read; `PlanRow.Extra` holds the cells beyond the seven standard columns, one for each
  header column, `""` for an empty cell.
- **State kept while another tab is shown**: a `WeakMap` per source keeps the open dump, scroll position, folds
  opened or closed by hand, search, expanded outline nodes and tabs. Persisted settings: `mtkprof.opt.mode`
  (Formatted | Raw) and `mtkprof.opt.landmarks` (the switches).

#### The guide (`data/optguide.ts`)

`GUIDE_SECTIONS` (per node kind) and `GUIDE_LINES` (the first pattern that matches a line wins) hold the fixed
explanations; the glossary is the dump's own Legend plus a few terms the format reference names that the legend
leaves out (`TE`, `BJ`, `GBP`, `SPD`, `objn`). Each entry carries a `source`: a section of `docs/trace-format-10053.md`
or the Legend line of the trace. The source is data, not shown. No entry says anything about a trace's numbers; a kind
without an entry shows "No guide text for this kind of section". Ported from the mock-up's `guide.js`.

#### Tests

- **Snapshots** (`internal/opt/testdata/snap`): per fixture an outline (`*.outline.txt`), the landmark list
  (`*.landmarks.txt`) and the text digest (`*.digest.txt`); `TestSnapshot` compares and prints the first differing line.
  After an intended change: `go test ./internal/opt -run Snapshot -update`, then read the diff of the snapshot files.
- **Parity with the mock-up** (`parity_test.go`): the scan of the mock-up's `data/two.trc` against its `model.json`
  (527 nodes, 422 landmarks, 63 folds, 47 SQL versions, plans of 22 and 16 operations, node counts per kind). The
  deliberate differences are asserted with their reason in the test's header: the legend per dump, an iteration's
  runs including nested ones, `SQLStart` cut at 240 characters, banners in file order, tables including the costing runs'.
- **Self-consistency** (`checkInvariants`, run on every fixture by `TestAgree`, on every prefix and on every damaged
  file): the views tile the file, the outline nests and its siblings do not overlap, landmarks, folds, banners, roles,
  SQL, plan, hints, bind lines and digest ranges lie inside their dump's view, landmarks and digest ranges ascend, the
  runs are the run nodes, a run with a join search names a join order that exists, `File.Dumps` equals the dumps.
- **Prefixes** (`TestPrefixes`): every fixture cut at 199 evenly spaced lines: no panic, the last dump `Truncated`
  exactly when the cut is inside it, a complete dump equal to the full scan's, the digest writes. **Mutations**
  (`TestMutations`): 300 damaged copies (each with 1 to 40 lines dropped, repeated, swapped or replaced by lines that
  mean something to the scan) of the first and last 9,000 lines of three fixtures, same invariants. `TestFormatSQLRandom` keeps every token of 3,000 random statements.
- **Fixtures and the 10046 side**: `TestNo10053In10046` (no 10046 fixture holds a dump, and every `opt_*` one does),
  `TestInterleaved` (no landmark, digest line, node start or bind line is a 10046 record), `internal/trace` dump tests
  (start and end, `Bind Info` as optimizer lines, recursive records kept, chatter, cut, a growing file, every fixture),
  `internal/model` (`TestInterleavedFile`, `TestSetLeavesOutOptFiles`), `internal/golden`
  (`TestInterleavedFixtureIsCompared`: tkprof parity on `opt_interleaved`, 0 unknown lines), `internal/peek` (`TestPeekKind`
  across chunk boundaries), `cmd/mtkprof` (`lint`). The memory and speed test above (`TestHugeDump`) is a test too.
- **Browser side**: `web/src/lib/data/opt*.test.ts` (the Go/TS shape comparison, rows, search, index, outline, plan rows,
  SQL, guide) and `web/dev/opt.html`, a harness that mounts the view on the mock-up's model and trace
  (`pnpm --filter mtkprof-web dev`, then `/dev/opt.html`; `?digest=1`, `?dump=1&line=N`, `?old=1` for a 23.x file,
  `?trunc=1`, `?big=1` for a synthetic 100,000-line dump (`?big=2000000`: that many lines, to try the scroll map), `?theme=`).

#### Regenerating the fixtures

`testdata/gen/run_gen.sh opt` on the lab (the `dbmint-oracle-test` skill; it needs `dangerouslyDisableSandbox`) runs the
ten 10053-only scenarios `sc_opt_*.sql` (`opt_subq_binds`, `opt_two`, `opt_join8`, `opt_nostats_ds`, `opt_part`,
`opt_parallel`, `opt_dml`, `opt_setop`, `opt_altered`, `opt_unified`; no tkprof) and `opt_interleaved` (10046 and 10053
together, with tkprof); any of them by name. The script writes `out/<scenario>.trc` (the interleaved one also `.tkprof.txt` and
`.tkprof-noagg.txt`) next to itself on the lab host, `OUT`, default `testdata/gen/out`, and the logs to `out/log/`; it
copies nothing into the repository, so the copying is by hand: the ten 10053-only traces to `testdata/opt/19c/`, the
interleaved one and its tkprof output to `testdata/traces/19c/`. `opt_parallel` also copies the PX slave trace files of the
run to `out/opt_parallel_slave_pNNN.trc` and logs how many dumps each holds; none is kept. Every statement carries a tag from `_opt_tag.sql` (month, day, time to
the millisecond) so it is hard parsed and writes a dump on every run, which means **a regenerated fixture has new
sql_ids**: the snapshots change and need `-update` and a read of the diff. The generator creates its extra objects in
schema `MTK` idempotently (CREATE only, never DROP or TRUNCATE; `01_schema.sql`). The fixtures are: a statement with two
subqueries and binds (`opt_subq_binds`, 18,523 lines); two statements in one file, one with a bad hint (`opt_two`);
an eight-table join by `explain plan` (`opt_join8`); a table without statistics and dynamic sampling
(`opt_nostats_ds`); a partitioned table (`opt_part`); a parallel plan (`opt_parallel`, the coordinator's trace); three
DML statements (`opt_dml`); a `UNION ALL` with a `WITH` clause (`opt_setop`); altered optimizer parameters and an
`opt_param` hint (`opt_altered`); unified tracing, `trace[rdbms.SQL_Optimizer.*]` (`opt_unified`).

### The dump reader (`internal/diag`, `internal/trace/section.go`, `web/src/lib/views/diag`)

Decisions: DESIGN § Diagnostic dumps. Formats: `docs/trace-format-diag.md`. Plan, build contract and the dated log of
the build: `docs/PLAN-DIAG.md`. Mock-up (layout A approved): `docs/mockups/diag-reader/` (its throwaway parser
`tools/parse.mjs` found the totals check true on the 80 heaps of `diag_heap_sub` before the Go side existed).

Pipeline for a diag file:

1. **Sniff and parse** (`trace.SniffFile`, the parser, `internal/peek`): the parser's `sectionTracker` finds the
   sections and counts their lines as `diagnostic`; the file kind is `diag` when it has sections and neither 10046
   records nor optimizer dumps. The model keeps the sections per file (`model.FileEntry.Sections`).
2. **View** (`model.ResolveView`): the session's `view` option, or the default (`model.DefaultView`). For `diag`:
3. **Scan** (`diag.ScanFile` / `diag.ScanReader`): one streaming pass gives `diag.Scan` (`diag.File`, the whole top
   level, the marks and the session markers).
4. **Document or routes**: the document of a diag session is the document of an empty 10046 model plus **`dump`**
   (`file` always; `digest` in a document made for a client without a server). The member is `dump`, not `diag`:
   `doc.diag` is the parser's diagnostics. A server serves `api/diag/*` beside `api/lines` and `api/search`.
5. **Source** (`DiagSource`, `data/diag.ts`, `data/diagsource.ts`): HTTP over the routes (the apps), the document's
   digest (the standalone report: the outline to two levels and the readings it holds, no text), memory (tests and the
   dev harness).
6. **View** (`views/diag/DiagView.tsx`): the outline, the paged text, the reading behind *Reading | Text*, the guide.

#### The parser's sections (`internal/trace/section.go`, `kind.go`, `parser.go`)

The header comment of `section.go` is the reference; in short:

- **Eleven kinds**, each start verified on a 19c fixture: `heap` (`HEAP DUMP heap name=…`), `pga-summary` (`TOP 10 MEMORY
  USES FOR THIS PROCESS`), `pga-detail` (`Begin PGA memory detail dump`), `diagdump` (`dbkedDefDump(): Starting …`:
  errorstack, deadlock, incident), `procstate` (`PROCESS STATE`), `sysstate` (`SYSTEM STATE (level=N…)`), `hang`
  (`HANG ANALYSIS:`), `deadlock` (`DEADLOCK DETECTED ( ORA-00060 )`), `incident` (`[TOC00000]`), `px` (a `_px_trace` line),
  `sga-summary` (`Begin 4031 Diagnostic Information`, `Begin Heap Summary Statistics Dump`). A `pga-summary` also starts at the
  lines of a process over `pga_aggregate_limit` and at `ksm_4036_dump:`; a further such line starts a new one. `IsSectionStart` is
  the one rule the tracker, the sniffer and the stateless callers share.
- **Precedence**, as for the optimizer dumps: cursor text, `PARSE ERROR` text and the `BINDS` state first, then an
  optimizer dump, then a section. The tracker is called only for a line no record matched, or while a section is open.
  A section is ended by anything a primary format owns: a valid 10046 record or the 21-`=` separator, an optimizer dump's
  first line or a line its tracker claims, `TRACE CONTINUES IN FILE`, the end of the file. `*** ` markers and blank
  lines inside a section keep their kinds and do not end it; every other line is `KindDiag`.
- **A section absorbs every other start** (the process state and heap dumps inside an errorstack are parts of that
  section; reading them is `internal/diag`'s job), except a heap dump, which comes in runs and is split at each start.
- **Ends.** `procstate` ends at `END OF PROCESS STATE`, `sysstate` at `END OF SYSTEM STATE`, `pga-detail` at `End PGA
  memory detail dump` and its rule, `hang` at `END OF HANG ANALYSIS` and its rule (and, when a `HANG ANALYSIS DUMPS:`
  block follows, at that block's end and rule), `sga-summary` at its `End …` line and rule, `heap` at its line of 54 `*`. A kind without an end line (`diagdump`,
  `pga-summary`, `deadlock`, `incident`) runs to the first line of a primary format or the end of the file and is never
  `Cut`; a kind with one that stops first is `Cut`.
- **Heap runs**: the `*` rules between heaps are shared. After a heap's closing rule, the glue lines (more rules,
  `SUBHEAP n: desc=…`, `No stack allocations`, blanks, markers) belong to the heap before; the rule right above a
  `HEAP DUMP` line is the first line of that heap. So the heaps of a run are adjacent sections, one per `HEAP DUMP`.
- `=` rules outside a section stay `KindSeparator` (holding every separator of a 10046 trace back a line to see whether
  a start follows would cost the primary formats more than it is worth). `trace.MarkSections` gives a page's lines the
  section kind for the stateless classifier (`api/lines`).
- Left unknown on purpose: oradebug's wrapper lines, the caller's short stack before a system state, the
  `ksqdld_hdr_dump()` line before a deadlock graph, the latch directory before the first shared pool heap.

#### File kind, notes, sets, peek, the view (`internal/model/sections.go`, `view.go`, `optdump.go`, `internal/peek`)

- `Stats.FileKind()` / `trace.SniffFile` give `FileKindDiag` for a file with sections and no record or optimizer dump.
- **Notes**: `SectionNote` ("3 heap dumps in this file, lines 32-923, 924-1034 and 1035-1486"; of several kinds "5
  diagnostic dumps (2 heap dumps, 1 process state and 2 hang analyses), lines …"; at most five ranges). A diag
  session's document leaves these notes out (`withoutSectionNotes`): the reader shows the sections itself.
- **Sets**: `DropOptFiles` / `OptInputs` take out the files of `FileKind10053` and `FileKindDiag` alike; `AllDiag` lets
  a command refuse before it parses.
- **Persisted**: `FileEntry.Sections` (`SectionRange`: kind, first, last, cut), `model.PersistVersion` 4,
  `engine.CacheIndexFormat` **9**. A session cached before holds unknown-line counts for a file with sections.
- **Peek**: `Summary.Kind` `"diag"` and `Sections` (kind and count, in order of first appearance). The peek looks for
  section starts with `bytes.Index` on a few rare keys per chunk and only up to the first 10046 record or optimizer
  dump: searching every file halved its speed on 10046 traces (5.9 to 2.65 GB/s). So `Sections` is set for diag-only
  files; a 10046 trace's sections are found when it is parsed.
- **`view`** (`model.ParseView`, `DefaultView`, `ResolveView`, `ViewModel`): `10046`, `10053`, `diag`. Default: records →
  `10046`; `OptOnly` → `10053`; one file without dumps → `diag`; else `10046`. A view other than 10046 needs one file;
  `10053` needs a dump. `ViewModel` is the model a document is made of when a file with records is opened as 10053 or
  diag: the file facts and notes without the records (`Diagnostics` of the record kinds cleared).

#### The model (`internal/diag/model.go`)

`model.go` is the data contract (`TestJSONShape` pins it; `data/diag.ts` mirrors it and `data/diag.test.ts` reads the
Go file and fails when the two drift; a field may be added, never renamed or removed, without the twin in the same
commit). Lines are 1-based, ranges inclusive.

| Part | What it is for |
|---|---|
| `File` | name, lines, release, version, `Tested` (19.x), `Records10046` (record lines of a 10046 trace opened as diag), `Incident` (dump file, continued from, id, problem), the parser's `Sections`, `Unplaced` (lines outside the header and every section that are not blank, a marker, a rule or a record), `Outline` (the first `Cap` = 2,000 top-level nodes) and `OutlineTotal` |
| `Node` | `ID`, `Kind`, `Title`, `Sub`, `From`/`To`/`Lines`, `HasChildren` (known from the pass that found the node), per kind `N`, `Name`, `Depth`, `Size`, `Records`, `Cut`; `Reading` (the kind of its reading, absent when it has none); `Fold` (a reason, set on a part whose lines are bulk, never on a section) |
| `Outline` | the answer for children: `node`, `children` (at most 2,000), `more`, `next` |

- **Ids** are `kind:from-to:heading lines:rule set` (`heap:32-923:1:100`): stable across scans of the same file, so a
  client, a bookmark's path and a reading can name a node without the server holding it. `root` is the top level.
- **Node kinds**: top level only `header`, `other` (a run between sections), `trace10046` (a run that holds 10046
  records); a section, top level or nested, by its `trace.SectionKind` name; inside a section `title` (`----- X
  -----`), `banner` (a title framed by rules or underlined), `frame`, `process`, `so` (a state object), `chain`, `toc`,
  and the parts of a heap dump (`extents`, `extent`, `freelists`, `bucket`, `unpinned`, `permanent`, `subheaps`).

#### The outline rules (`internal/diag/rules.go`)

A *head* is a line (or a few) that starts a part. The children of a node are the heads found in its lines; a head's part
runs to the line before the next head of the same or a lower rank, or to its own end line where the kind has one. The
table in `rules.go` names the fixture line behind every rule:

| Rule | Matches | In |
|---|---|---|
| title | `----- Title -----` (3+ dashes each side), not a dash rule nor a column underline; a few titles nest under another (the cursor dumps) | diagnostic dump, deadlock, process and system state, PGA summary |
| banner | rule, title, rule (`=` on top: a part of its own; dashes only: a leaf), or a title over an underline of about its length | as titles |
| nested section | a section start inside another section (a process state in a diagnostic dump, a diagnostic dump in a deadlock), with its end line where the kind has one | diagnostic dump, deadlock |
| nested heap | `HEAP DUMP` inside a PGA summary (a sampled heap), a part of the banner it stands in | PGA summary |
| frame | `========== FRAME [n] (caller()+off -> callee()) ====` | diagnostic dump |
| process | `PROCESS <n>: <name>` | system state |
| state object | `SO: 0x…, type: name (n)`, nested by indentation | process and system state |
| chain, hang labels | `Chain N:`, the lines that name the parts of a hang analysis | hang analysis |
| summary | `Dumping the Process Summary` | system state |
| toc | `[TOCnnnnn]` up to `[TOCnnnnn-END]`, titled from the table of contents at the end of the file | incident |
| heap parts | `EXTENT n addr=…`, `FREE LISTS:` and its buckets, `UNPINNED RECREATABLE CHUNKS`, `PERMANENT CHUNKS:`, `N LARGEST SUB HEAPS` | heap |

Which rules apply depends on the node's kind (`ownProfile`) plus the profile of the scan that found it, so what a scan
of a parent finds in a node is what the scan of the node finds. **Folds**: `foldTable` (rules.go) lists the title
prefixes of the bulk parts with a reason each (`Binary Stack Dump`: the registers and memory of each frame; the
argument and register address dump; the process map; the fixed areas; compile-time constants; pinned buffer history
and block dumps; redo transport structures; SGA granule transfers; the DDE actions); only a `title`, `banner` or `toc`
part gets one.

#### Children and paths on demand (`scan.go`, `children.go`, `walk.go`, `path.go`)

- **The scan** is `trace.SniffReader` with a per-line hook (`SniffOptions.Line`): the sections are the parser's, the
  titles of the top level come from the same pass. What it holds is the model: a window of a few lines, one record per
  section start and per run between sections. In the same pass it collects the **marks** (`marks.go`: the sql_ids of
  `Current SQL Statement`, `Dump Cursor` and library handles' `SqlId=`; the `sid.serial` of the `*** SESSION ID`
  marker, session state objects, a system state's summary, blocker and waiter lines, a hang analysis's session pairs
  and a deadlock's waiting sessions; first-seen order, at most `MarkCap` = 300 each) and the `*** SESSION ID` markers
  (`SessionMarks`, at most 50,000; `SessionAt` says which session wrote a line). The scan is not cached: the index
  cache keeps the (empty) model, and the scan runs when a session opens.
- **`Reader.Children(id, after)`** reads only that node's lines through the line index (`Source`: `*trace.LineIndex`)
  and answers at most 2,000 children; the last 16 answers are kept. `children` of `root` pages the top level.
- **`Reader.Path(line)` / `PathTo(id)`** (`api/diag/path`): the chain of nodes from the top level down to the deepest
  node that holds a line, at most `PathDepth` = 16. The top node is found by binary search (the top level tiles the
  file); each level down reads the node it is in only from its start to the end of the child that holds the line, and
  keeps nothing but that child. The last 32 paths are kept. It lets a client name a line in a part it has not loaded
  (a heap nested in a PGA summary, a process of a system state).

#### The readings (`reading.go` and one file per kind)

`Reader.Reading(id)` dispatches on the node's kind (`ReadingKindOf`), scans the node's own lines once and keeps the
last 8 readings; nothing is persisted. The JSON of each starts with `kind` (`TestReadingJSONShape`); the TypeScript
twins are `data/diagreadings.ts` (`diagreadings.test.ts` compares).

| Reading | On a node of kind | Go type |
|---|---|---|
| `heap` | `heap` | `HeapReading` (`heap.go`) |
| `pga-summary`, `pga-detail` | `pga-summary`, `pga-detail` | `PGASummary`, `PGADetail` (`pga.go`) |
| `callstack` | `diagdump` (top level or nested, also the one in a deadlock), `incident`, and the incident's "Dump for incident" part (`toc`) | `CallStack` (`stack.go`) |
| `procstate` | `procstate` (also nested in a diagnostic dump), `process` of a system state | `ProcState` (`procstate.go`) |
| `sysstate` | `sysstate` | `SysState` (`sysstate.go`) |
| `hang` | `hang` | `HangReading` (`hang.go`) |
| `deadlock` | `deadlock` | `Deadlock` (`deadlock.go`) |
| `px` | `px` (all its runs), `px-run` (that one) | `PXReading` (`px.go`) |
| `sga-summary` | `sga-summary` (a section, or the 4031 block inside an incident) | `SGASummary` (`sga.go`) |

How the parts are decided:

- **SGA memory summary** (`sga.go`; outline `sgaoutline.go`, text `sgatext.go`). One pass; the tables are told apart by
  their titles. `Names` is the exact list (at most `SGARowCap` = 5,000), most bytes first. Two checks: `sga-names` (names
  and smaller allocations against the total memory of the reserved table; without that table against extents × granule
  size) and `sga-extents`. In an incident the 4031 block and the `ksm_4036_dump` block are heads of the table of
  contents part they stand in (`memory()`); `walker.nest` keeps the banners inside from closing them. `CallStack.Links`
  lists them first, and the text digest prints their reading (`deep`), however deep they are.
- **The error of a memory dump** (`memErrorAbove`): the nearest ORA-04031, 04030 or 04036 line at most 40 lines above
  the block, or inside it; a block that starts with a `pga_aggregate_limit` line does not look above, where the error of
  the block before stands.
- **Heap.** One pass over the chunk lines (`Chunk <addr> sz=<bytes> <type> "<comment>"`); the free lists, the reserved
  free lists and the permanent chunks are counted apart. **The checks**: the chunks of the extents against `Total heap
  size`, the free-list chunks against `Total free space`, the perm chunks under `PERMANENT CHUNKS:` against `Permanent
  space`, the reserved free lists against `Total of all reserved free space` where printed; each `match`, `differ`
  (with the difference) or `none` with a reason (`HeapFlags`: PDB-filtered, sampled, no extents, cut; memory contents
  are skipped and counted). **Types**: free, freeable, freeableU, recreate, perm, lastchk, R-free, R-freeable,
  R-stopper, mfreeable; the shared pool's `recr<P|U><C|T|R><nnn>` family is one type `recr` with the printed ones as
  variants. **Comments**: the 15 characters between the quotes, trimmed, grouped by the part before `^`
  (`KGLH0^80b2c0e9`; `Suffixes` counts the folded ones); the largest `CommentCap` = 300, the rest in `OtherComments`.
  **Sub-heaps** from the `ds` line after a descriptor chunk, the `ds=0x…` of the chunks, and the `N LARGEST SUB
  HEAPS` block (at most 100); `Run` lists the heaps of the same dump run (at most 400) for the heap tree, `ParentNode`
  links a parent's own dump. `RunLabel` is the oradebug command before the run when the file has one (no fixture does).
  `Reader.HeapLines` (`api/diag/reading/lines`) gives the chunk lines of one comment group and type, 2,000 per answer.
- **PGA.** The dump's tables read as tables, with each size as printed and in bytes (`PGASize`); rows bounded at 5,000
  per table. The summary carries a note that its figures are rounded and nothing is checked.
- **Call stack.** Seven parts, each found by the dump's own `----- Title -----` and read once (the first wins: a nested
  process state repeats some titles): the start line, the error (`ORA-` lines, `<error barrier>` lines, `about to
  signal`, an incident's problem key), the current statement and sql_id, the PL/SQL call stack, the frames, the cursors
  (`Dump Cursor sql_id=…` with the statement's first line and `Bind Info` values; 100 cursors, 32 binds each), the
  nested dumps. **Frames have two sources and both are always read**: the `FRAME [n]` headers of the Binary Stack Dump
  and the `Call Stack Trace` table (wrapped names joined); the list is the binary one when there is one, and the reading
  says which (`FramesSource`) and whether the table agrees (`TableAgrees`; they agree on every fixture). **The dump's
  own frames** (`stackrules.go`) are the leading frames named `ksedst*`, `ksedmp`, `dbkedDef*`, `dbk*` or `dbg*`; the
  first other frame and all after it are the process's (`ksqdld_hdr_dump`, which asked for a deadlock's dump, stays the
  process's). A short stack of a system state or hang analysis drops the signal handler's entries through
  `__sighandler`.
- **Process state.** Read by the state object lines (`SO: 0x…, type: …`) at any indentation and their `owner:` links,
  which give the tree and which session an object belongs to; the tree ends at the first `=` rule or titled `----- X
  -----` line after it (the cursor dumps that follow are not part of it). **A session's statement**: the session object
  prints only `sql: 0x…`, the address of a library handle; the session holds a library object lock on that handle,
  whose text prints `SqlId=` and the statement, and the reading matches the two. A dump that prints no child state
  objects (a system state of level 1) has no such lock and gives the address alone. `psql:` is the previous statement.
  Holds: enqueues (held `mode:` or requested `req:`), transactions with their Block List rows, DML locks, library
  object locks and pins; waits: the current wait stack, `Not in wait`, the blocker and waiter lines, the wait history.
  Each list is bounded and counted.
- **System state.** The `Process Summary` gives one row per process (pid, name, ospid, sid.serial, the event,
  `Cmd:`, `Blocked by`, `Final Blocker`), completed from each `PROCESS n` body by the process state parser (user,
  module, action, program, time in wait, the direct blockers, the statement where the level prints library locks:
  2, 258 and 266; level 1 does not). **Blockers are taken as the dump names them**, from the summary and the bodies,
  never inferred: each session is the child of its first direct blocker (others in `alsoBlockedBy`), the roots are the
  final blockers, a blocker not in the dump is `foreign`, a cycle is cut where it closes. **Idle** is the event's class
  Idle in `internal/ref/data/event_name_19c.csv` (the 10046 side's reference), or a process without a session; an
  unknown event is not idle. The summary and the bodies are written at different moments, so a process can wait for
  another event in its body (`bodyEvent`, and a note). Bounds: 3,000 rows plus the rows of blocked and blocking
  sessions beyond them, 300 tree nodes. The caller's stack and the oradebug command are read from the lines before the
  section.
- **Hang analysis.** The header, the "most likely" list with signatures, each chain's sessions in the order printed
  (the first waits, each next one blocks the one before; the signature lists the events the other way round), the
  node tables, the extra and dumps blocks. **`current sql_id` is not a sql_id and not a hash value**: it is the high 32
  bits of the sql_id's 64-bit number (bytes 9 to 12 of the statement's `FullHashValue`); the hash value (`hv=` of a
  10046 trace) is the low 32 bits. The field is `sqlIdHigh`; `diag.SQLIDParts` splits a sql_id to match it
  (`TestHangSqlIDHigh`).
- **Deadlock.** The graph's rows by the header's column positions (each cell goes to the column whose right edge is
  nearest its end; empty cells are absent), the cycle followed from the victim, the sessions' blocks, `Rows waited on`,
  the nested diagnostic dump's node. The victim is the session of the `*** SESSION ID` marker in force at the section:
  only the session that got ORA-00060 writes the graph.

#### The digest and redaction (`digest.go`, `readingtext.go`, `stacktext.go`, `blocktext.go`, `redact.go`)

- **`Reader.Digest`**: every top-level node with its children (at most `DigestChildren` = 100, the rest counted), and
  the readings of those nodes that have one, by node id: at most `DigestReadings` = 200, under `DigestReadingBytes` = 8
  MB of JSON, `readingsOmitted` counts the rest. A heap nested deeper is not in it.
- **`WriteDigest`** (the text report): the facts, the outline to two levels with lines and counts, and each reading as
  text with shorter lists than the reading's (15 comments of a heap, 5 when the file has more than 12 heaps; 8
  sub-heaps; 20 frames; 8 cursors of 6 binds; 150 process rows, idle background processes left out and counted; 60
  tree nodes; 12 chains of 12 sessions), each saying what it left out.
- **Redaction** (`TextOptions`, `report.DiagBindText`): `-binds none` drops the cursors' bind values, `-redact-binds`
  replaces them with the 10046 token (`model.RedactToken`, a string hashed without its quotes); in the text digest and
  in the readings of `dump.digest`. The routes serve the file as it is; statement text keeps its literals.

#### The Go side around it (`internal/report/diag.go`, `internal/slice/diag.go`, `internal/engine`, `cmd/mtkprof/view.go`)

- **Document**: `report.DiagInput` (`NewDiagInput`: the reader, whether to make the digest, the bind options) adds the
  member `dump` (`DiagDoc`: `file`, and `digest` for `html`, `json`, the default command and the engine's HTML and JSON
  exports). The rest is the document of the empty model (`ViewModel`).
- **Routes** (`slice.DiagServer`, mounted by `serve` and by each engine session at `/s/{id}/api/diag/…`; the envelope
  `{"error": {code, message}}`; 404 "not a diag session" for any other session):

  | Route | Answer |
  |---|---|
  | `GET api/diag/file` | `diag.File` |
  | `GET api/diag/outline?node=ID[&after=N]` | `{node, children, more, next}`; `node=root` is the top level |
  | `GET api/diag/reading?node=ID` | the reading, `{kind, …}`; 404 for a node whose kind has none or an id that is not a node, 400 without `node` |
  | `GET api/diag/reading/lines?node=ID&comment=TEXT[&type=T][&after=N]` | the chunk lines of a heap reading's group: `{node, lines, more, next, total}` |
  | `GET api/diag/path?line=N` or `?node=ID` | `{nodes: […]}`; 400 without either or with a bad number, 404 for a line outside the file or an id that is not a node |

  The scan is made once per server; the lines are read through the session's line index.
- **Engine session**: `options.view` on `POST /engine/sessions` (refused with `bad_request`: a view other than 10046
  on a set, `view` 10053 or diag with `follow`, a bad value; `10053` on a file without a dump fails the open). The
  session object and its events carry `view` (the one asked for while opening, the resolved one once ready) and, for
  a diag session once ready, `diagSqlIds` and `diagSessions` (the scan's marks). The OpenAPI schemas are `DiagDoc`,
  `DiagFile`, `DiagNode`, `DiagOutline`, `DiagReading` with `DiagHeapReading`, `DiagPGASummary`, `DiagPGADetail`,
  `DiagCallStack`, `DiagProcState`, `DiagSysState`, `DiagHangReading`, `DiagDeadlock`, `DiagPX`, `DiagSGASummary` and their parts; all additive,
  `engine.Protocol` 1.
- **Refusals** (`viewRefusal`): the assistant, the brief and the comparison answer a diag session with "x.trc is open
  as a diag file (diagnostic dumps): …"; `api/report?format=csv` with "… nothing to export as tables; format=text is
  its digest"; a local follow of a diag-only file with "follow: x.trc holds diagnostic dumps only; it cannot be
  followed live: open it without follow". `mtkprof mcp` and the assistant's `open_trace` refuse files of diagnostic
  dumps only (`model.AllDiag`).
- **CLI** (`view.go`): `-view` on `report`, `html`, `json`, the default command and `serve`; `openView` resolves it and
  opens the scan (with the line index when the text or the digest is needed). `pivot`, `export`, `plan`, `refscript`,
  `ref -db`, `brief` and `compare` stop with "x.trc is a diag file (diagnostic dumps, no SQL trace records): nothing to
  pivot; mtkprof report prints its digest" (`diagRefusal`). `lint` prints the line kind `diagnostic` and the sections
  (`sections: N (diagnostic dumps)`, then range and kind).

#### The browser side (`web/src/lib/data/diag*.ts`, `views/diag`)

- **Data**: `diag.ts` (the model's twin, `DiagSource`, the memory source), `diagsource.ts` (`diagSourceOf`: a document
  with `dump.digest` is read from itself, else the routes; one source object per document), `diagreadings.ts` (the
  readings' twins), `diagoutline.ts` (the outline store), `diagfold.ts`, `diagguide.ts`, `diagmarks.ts`, `diagheap.ts`
  and `diagstack.ts` (what the heap, call stack and process screens compute from their answers), `diagdoc.ts` (the
  words for what a file holds), `diagsynth.ts` (a synthetic file of millions of lines made on demand).
- **Outline store** (`outlineStoreOf(source)`): the top level from `file`, and the children of every node opened,
  asked for when it is (pages of 2,000, a "N of M shown · load more" row). A file with at most three top-level
  nodes that have children opens them at the start; *Expand* opens three levels, asking for what is not loaded.
  `pathAt(line)` is the where-am-I path over what is loaded; where a line lies in a part not loaded, `fetchDeep`
  asks `api/diag/path`. The outline is not virtualised.
- **Viewer**: `components/LineViewer.tsx` over the page cache of `data/linecache.ts` (`api/lines`, 40 pages kept) and
  the scroll map, as the Lines view; rows are lines, never re-rendered. **Folds** (`diagfold.ts`): a loaded node with a
  `fold` reason is closed in Text, laid into the viewer's fold mechanism (`data/folds.ts`); a part that would hide
  fewer than 3 lines is not folded. **Search** (`useDiagSearch.ts`): `api/search` on the server (RE2), at most 10,000
  hits, counted on the loaded outline nodes. The line map draws the top-level nodes as bands, hits, bookmarks and the
  chunk lines of a heap row selected in a reading.
- **Readings** (`views/diag/readings`): `registry.ts` maps a reading kind to a component; `index.ts` registers them
  (`heap.tsx`, `pga.tsx`, `callstack.tsx`, `procstate.tsx`, `sysstate.tsx`, `hang.tsx`, `deadlock.tsx`, `px.tsx`, `sga.tsx`; the blocker
  tree of a system state and the chains of a hang analysis share `blockers.tsx`). `ReadingHost.tsx` fetches the reading and keeps the answers per source; a kind without a component
  says "This version has no view for this reading" and Text stays the way to read the node.
- **State kept while another tab is shown**: a `WeakMap` per source holds the selection, the selected node, the mode,
  the search, the left tab, the folds and the scroll position; the outline store and the readings' own state (a heap
  table's tab, sorts and selected row) are kept per source too. **Persisted**: `mtkprof.diag.mode` (*Reading | Text*,
  Reading to begin with), `mtkprof.diag.panes` (the side panels' widths and whether each is shown) and
  `mtkprof.diag.sysstate.showIdle` (the system state's idle background processes, hidden to begin with).
- **The shell**: `views/diag/DiagTab.tsx` puts the view in a tab (the document's notes with their buttons above it,
  the tab's bookmarks on file 0, `State.dumpGo` requests to show a node or line); `shell/views.tsx` gives a document
  with `dump` the one view *Dump* (key 1) and none of the 10046 views; `components/DumpMark.tsx` has the *dump* mark
  of a 10046 view and the *10046* link of a reading (`OptLinks.toDump`, `toTrace`, `openAs`). The desktop side
  (`desktop/src/workspace/optTabs.ts`, `workspace.ts`) is in `desktop/README.md`.

#### Tests

- **Snapshots** (`internal/diag/testdata/snap`): per fixture the outline (`*.outline.txt`), the readings
  (`*.readings.json.txt`) and the text digest (`*.digest.txt`); `go test ./internal/diag -run Snapshot -update`
  rewrites them (`TestSnapshots`, `TestDigestSnapshots`, `TestReadingSnapshots`), then read the diff.
- **The totals test** (`TestHeapTotals`): every check of every heap of every fixture is `match` or `none` with a
  reason, never `differ`. **`heapdump_analyzer`** (`TestHeapdumpAnalyzer`): its output, committed beside each heap
  fixture as `<fixture>.hda.txt` (`testdata/diag/README.md` says how it was made), agrees with the reading on every
  (heap, type, comment) group; the shared pool dump's output is compared when the ignored file is present.
  `TestHeapdumpAnalyzerNegative` shows the comparison finds a difference.
- **Invariants** (`TestInvariants` and per reading): the top level tiles the file, children lie inside their parent in
  file order without overlap, ids are unique and resolve, ids are stable (`TestIDsStable`); each reading's numbers add
  up. **Prefixes and mutations** (`TestPrefixes`, `TestMutations` and one pair per reading): cut and damaged fixtures,
  no panic, the same invariants. **Shapes**: `TestJSONShape`, `TestReadingJSONShape`, `TestStackJSONShape`.
- **The primary formats**: `TestFixtureKindsUnchanged` (`internal/trace`: the lint output of the 116 earlier fixtures
  equals `internal/trace/testdata/fixture_kinds_before.txt`, made before sections existed), the section tests (starts, ends,
  precedence, heap runs, cut at `TRACE CONTINUES IN FILE`, a growing file, prefixes, `FuzzSections`),
  `TestDiagInTraceFixtureIsCompared` (`internal/golden`: tkprof parity on `diag_in_10046`, zero unknown lines,
  29,371 before), `TestClassifyMatchesParser`, `internal/model` (`TestDiagOnlyFileOpensAsBefore`,
  `TestSetLeavesOutDiagFiles`), `internal/peek` (`TestPeekSections`, `TestPeekSectionAcrossChunks`).
- **Around it**: `internal/slice` (`TestDiagServerReadings`, `TestDiagServerPath`), `internal/engine` (`TestDiagSession`,
  `TestViewOption`, `TestViewRefusals`, `TestDiagMarks`, the contract test with the five routes), `cmd/mtkprof`
  (`TestDiagReportEveryFixture`, `TestViewFlag`, `TestDiagRefusals`, `TestDiagRedaction`, `lint`).
- **Speed** (`perf_test.go`, skipped with `-short` and under the race detector): `TestThroughput` (the fixtures 12
  times over, at least 200 MB/s), `TestBigFixtures` (the ignored `testdata/big/diag`: invariants, scan speed, memory
  held, the children of the largest node), `TestChildrenSpeed`, `TestReadingSpeed`, and a speed test per reading.
- **Browser side**: `web/src/lib/data/diag*.test.ts` (the Go/TS shape comparisons, source, outline store, folds, guide,
  marks, heap), `views/diag/*.render.test.ts`, and the harness `web/dev/diag.html` (`pnpm --filter mtkprof-web dev`,
  then `/dev/diag.html`; a real fixture, `diag_errorstack_l2`; `?digest=1` the standalone report's source, `?big=1` a
  synthetic file of 5,000,000 lines, `?node=ID&line=N`, `?old=1` a 23.x file, `?theme=`).

#### Regenerating the fixtures

`testdata/gen/run_gen.sh diag` on the lab (the `dbmint-oracle-test` skill; `dangerouslyDisableSandbox`) runs the
scenarios `sc_diag_*.sql` (helpers `_diag_*.sql`; `01_schema.sql` has the package `mtk_diag_mem`), or any by name.
Not in the default run. `diag_hang`, `diag_hang_event` and `diag_sysstate` start three MTK sessions that wait in a
chain on row locks (about 20 s) while a SYSDBA session takes the dump; `diag_deadlock` runs two sessions and keeps the
trace that holds the graph; `diag_pga_detail` dumps another process; `diag_in_10046` and `diag_in_10046_l3` also run
tkprof. `diag_oom` runs a local SYSDBA session under `ulimit -d` and **writes an incident to the lab's ADR**
(ORA-06544, not the ORA-04030 it aims at); ask before running it. `diag_heap_shared` (the shared pool, about 31 MB) is
not in the group and writes to `out/big/`. The script copies nothing into the repository: the small files go to
`testdata/diag/19c/` (`diag_in_10046` and its tkprof output to `testdata/traces/19c/`), the large ones to the ignored
`testdata/big/diag/`, and `heapdump_analyzer` is run by hand on each heap fixture (`testdata/diag/README.md`). A
regenerated fixture changes the snapshots.

#### Speed and memory, measured

On an Apple M4 (2026-11-18, `docs/PLAN-DIAG.md` § Log): the scan 1.0 to 2.1 GB/s on every fixture including the 32.7 MB
shared pool dump, 0.3 MB allocated (with the marks, 1.3 to 1.9 GB/s on the big fixtures); children of a 357,000-line
node 28 ms, of a 100,000-line node 2 ms; the heap reading of the 357,000-line shared pool heap 43 ms, the chunk lines
of a comment of 26,000 chunks 33 ms, the largest committed heap (17,000 lines) 1 ms; a call stack of 115,000 lines 13
ms, a process state of 7,000 lines 1 ms; the system state of level 266 (83,000 lines) 16 ms, 5,000 synthetic
processes (45,000 lines) 14 ms, 40,000 (360,000 lines) 46 ms; the path of a line reads 24,000 lines for the first 10
processes of a 20,000-process dump (its summary is 20,000 lines). The 10046 parser on 1.2 GB of traces without
sections: 668-671 MB/s before and after (`BenchmarkParseFile`). A fresh open of a 1 GB system state was not measured
(no such file).

### Swarm (`web/src/lib/views/Swarm.tsx`, `data/swarm.ts`, `styles/swarm.css`, `internal/analyze/execswarm.go`)

The executions of one statement as dots on a log axis of their elapsed time (docs/DESIGN.md § Swarm), in the
statement inspector's executions section behind `List | Swarm`.

- **Engine** (`analyze.ExecSwarmOn(ctx, m, facts, filter, stmt, opts)`): pass 1 scans every call (`Scan{}`, whatever
  the scope). An EXEC of the statement in scope (window and contexts through the filter's matcher; attached PX slaves
  left out) starts an execution, a FETCH of the same cursor and `execNo` joins the cursor's latest one
  (`EachExecutionIn`'s rule). A child call comes before its parent in the fact table, so a call with in-call waits
  (`Call.WaitEla` > 0) that is not the statement's own waits in `pending[parent]`, with the descendants it collected,
  until the parent is scanned; when that is a call of an execution they all become its `owner`s. Pass 2 scans every
  wait: an in-call wait (not `Between`, `ela` > 0) of an owned call adds to its execution per event. Then: the classes
  with time (named by `ClassOf`, sorted) are the columns of `w`, the rows sort by (start, EXEC call id), the figures
  are taken over all rows, and above the limit the rows are thinned (every k-th by start, k = ceil(total / limit),
  plus the slowest 1,000). Memory: one row per execution and one map entry per call with waits under it.
  `internal/slice/execswarm.go` is the handler (`stmt` required, `limit` 1 to 100,000); the spill parity queries are in
  `ParityQueries`.
- **Browser twin** (`swarmOf(doc, stmt, scope, opts?)`): the same two passes over `doc.calls` and `doc.waits`;
  `LocalSource.execSwarm` answers with it, `RemoteSource.execSwarm` asks the engine (a 404 from an older engine is
  `null`: the view says it is not available). `swarm-case.json` keeps the two equal on four trace sets.
- **Derived in `data/swarm.ts`** (all unit-tested, no DOM): `components` / `dominant` / `unaccounted` (a row's time
  per colour role and the largest), `swarmRoles` (each row's role and the legend: executions per role and the event
  most often their largest wait), `swarmStats` (the header's numbers and the decades from the first that has one),
  `swarmNegative`, `swarmRange` (count, elapsed and share of a range by elapsed or by start), `sampleNote`.
- **Layout** (`swarmLayout`): the axis is whole decades around the rows (`swarmAxis`); x = `logX(e)` snapped to
  columns one dot and 1 px wide; the dots of a column stack about the centre line in start order. The radius is the
  largest of 3, 2 and 1.5 px at which every column fits `maxHeight`; at 1.5 px a column that still does not fit is one
  bar of the full height with its rows counted per role (`overflow`), and `counts` holds one label per run of adjacent
  bars (runs under `SWARM_COUNT_GAP` px apart share one). Σ dots + Σ bar counts = rows. `swarmTimeLayout` is Over
  time: x = start on the scope's axis (the rows' own extent when one starts outside it), y = `logX(e)` upwards, one
  tim clock. `hitDot` finds the dot under a point; `swarmBrush` / `swarmBrushPx` turn a drag into a range and back;
  `swarmOrder` is the order the arrow keys walk.
- **View**: a canvas for the bars and dots (redrawn on `useThemeTick()`; colours from `cssColor(role)`, the
  unaccounted dots with an `--ink-3` edge, a hard parse a ring) under an SVG with the axis, the median and p95 marks,
  the counts per decade, the rings of the open, picked and hovered executions and the range. The SVG takes the
  pointer: a click opens the execution and pins its figures (`usePopover`; elapsed, CPU, waits per class, unaccounted,
  the largest event, rows, start, a `LineRef` to the EXEC), shift-click picks it for A | B, a drag is a range.
  `StatementDetail.tsx`'s `Executions` owns the selection: a swarm row the list does not hold (over the engine a long
  list is its slowest 5,000) becomes an `Execution` made of the row (`execOfRow`), which is all the binds, Dialogue,
  Replay and comparison requests need (cursor and `execNo`).
- **Tests**: `internal/analyze/execswarm_test.go` (the lock set's figures, roll-up, scope, sampling, the shared
  case), `internal/slice/execswarm_test.go` (model against spill, the parameters), `data/swarm.test.ts` (the twin,
  the acceptance numbers on `findings-lock_episodes_big`, components, layout, time layout, brush and keys).
### Object map (`web/src/lib/views/ObjectMatrix.tsx`, `data/objmatrix.ts`, `styles/objmatrix.css`)

The second pane of Statements (`Statements.tsx` is the switch, `mtkprof.stmt.pane`). Lib only: it reads `doc.plans` and
`doc.planLines`, which every document carries, so there is no endpoint and no source method.

- `objMatrix(doc, scope)`: the dumps of the contexts in scope (not the window), each through `rowFlow` for self time;
  every line with an object becomes a record (object key, path of `pathOf`, statement, plan). Index lines are folded
  into their table by plan evidence (`tableOfIndexLine`), dictionary objects are marked, rows are sorted by self time.
  It returns the rows (`ObjRow`: `cells` with the folded indexes, `own` without, `children`, `uses`), the links (join:
  the lowest common ancestor of two object lines is a join; feed: a SEQUENCE under a DML line) and the totals with the
  share of the lines that name no object.
- `objGraph(m, { max, dictionary })` picks the nodes (the rows, at most `GRAPH_MAX`) and the edges between them and
  places them with `springLayout` (seeded, deterministic, unit square); `graphLayout(g, { width })` turns that into
  pixels: discs, name labels on the free side, edge labels clear of nodes. `ringOf` and `arcPath` draw a node's ring.
- The view draws the SVG (nodes and edges are buttons), the matrix (`table.om-tbl`, a button per cell) and the pane
  on the right (`MapSummary`, `RowDetail`, `CellDetail`, `EdgeDetail`). Its links: `StmtLink`, `LineRef`, and *Row flow*
  through `actions.openPlanFlow` (`State.planGo`, taken by `Plans` in `StatementDetail.tsx`; `data/planpick.ts` says
  which dumps the plan sections show and which is picked).
- `splitOp` (operation and object of a plan line, without the partition range) is in `data/objnames.ts`, shared with
  SQL heat.
- Tests: `data/objmatrix.test.ts` (the figures of `docs/PLAN-VIEWS-2.md` §2 on `findings-workload.json.gz`, io_waits'
  hash join, the rules on hand-built plans, the layout), `data/objnames.test.ts` (`splitOp`).

Repository layout, in addition to the lines above: `web/src/lib/views/ObjectMatrix.tsx` (the Objects pane of
Statements), `web/src/lib/data/objmatrix.ts` (+ `objmatrix.test.ts`), `web/src/lib/styles/objmatrix.css`.
