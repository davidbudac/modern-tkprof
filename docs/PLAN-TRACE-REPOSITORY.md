# The trace repository, a third client: plan

Written 2027-01-01, rewritten the same day for a separate app. The user's direction: trace analytics, where a trace
file is merely a source of data, is a product of its own. Built into mtkprof it would clash with what mtkprof is for:
one trace, where did the time go, a binary copied next to the file like `tkprof`.

So there are two products on one engine:

- **mtkprof** stays the analyzer of a trace. It gains three small things that fit its goal: statement shapes, an
  inventory of files (`mtkprof ls`) and an export (`mtkprof extract`).
- **mtkrepo** (working name) is the new client: many traces, one dataset. It reads extracts, keeps them in a
  repository, answers questions across traces, and hands a trace to mtkprof for the detail.

The contract between them is a file: the **extract**. Neither product reads the other's directories.

It subsumes gap 5 of `docs/COMPARE-METHOD-R.md` (the file inventory, in mtkprof) and needs gap 6 (statements that differ
only in literals, in mtkprof).

Nothing here is decided. § Decisions needed lists what the user has to settle; the rest are the implementer's
recommendations. When they are settled they move to `docs/DESIGN.md`.

## What mtkrepo answers

1. **Which traces do I have**, and which is worth opening (when, where, who, how much time, what was traced).
2. **How did one statement behave across traces**: time, LIO, rows per execution over wall-clock time, with its plan
   hash per trace.
3. **What changed between two groups of traces** (baseline against candidate): per statement, per wait event, per
   profile component.
4. **Where does the time of all of them go**: top statements, events, modules over a selection.
5. **Any grouping of the above**: a pivot over traces.

Every row leads back to its evidence: the trace opens in mtkprof, at that statement.

## Terms

- **Extract**: the aggregates of one trace in one file, written by mtkprof's engine code. Never calls, waits or bind
  values. Not a Cut: a cut is a smaller trace file, an extract holds no trace lines.
- **Repository**: a directory of extracts, owned by mtkrepo. Portable: it can be copied, zipped and merged; it needs
  neither the trace files nor mtkprof's index cache to be read.
- **Member**: one trace in a repository, what `mtkprof report <file>` would build from one named file: the file, the
  files it continues in, and the PX slave traces the existing set logic attaches. Its key is the content identity
  without build options (`engine.TraceIdentity`), so a moved, renamed or re-fetched trace is the same member.

## The boundary

| | mtkprof | mtkrepo |
|---|---|---|
| Unit of work | one trace set | a repository |
| Go | `cmd/mtkprof`, `internal/engine`, all of today's packages; new `internal/extract` | `cmd/mtkrepo`, `internal/tracerepo`; imports `internal/extract` |
| UI | `web/src/app`, `desktop/` | `repository/` (new pnpm package); components from `web/src/lib` |
| API | `api/engine.openapi.yaml`, unchanged but for one report format | `api/repo.openapi.yaml`, its own protocol number and contract test |
| On disk | the index cache | repository directories |
| Hands over | an extract file; `mtkrepo add <paths>` (optional menu item) | `mtkprof open <paths>` |

Rules that keep it a boundary:

- `internal/tracerepo` takes extracts, never a model. `cmd/mtkrepo add` given trace files turns them into extracts
  first, through `internal/extract` (the code `mtkprof extract` runs, in-process, same version), so the numbers cannot
  differ and no mtkprof install is needed.
- `cmd/mtkprof` and `internal/engine` do not import `internal/tracerepo`; mtkprof never reads or writes a repository.
  A test walks the import graph and fails otherwise.
- mtkprof's engine protocol, `CacheIndexFormat` and persisted structs do not change.
- One module, one version, one tag for all three clients; a lib or extract change and its adaptation in mtkrepo go in
  the same commit (the rule the desktop already has).

## The extract

- **Derived from the aggregation-only model** (`-aggregate`, or `dims.bin` + `agg.bin` of a cache entry: no parse). No
  new pass over the trace, no new numbers: every value is one the report of that trace already prints. It holds:
  - *trace*: identity, source paths (and the remote origin), sizes, kind (10046, 10053, both, diag, none), Oracle
    version, instance, node, database name and id, containers, wall-clock from and to, span, response time and its
    profile rows (CPU, each wait event, idle, unaccounted), top-level calls, LIO, PIO, rows, errors, sessions, what was
    traced (waits, binds, plan statistics), findings per severity, notes of the build (truncated, unresolved chain,
    clock unknown), the thresholds hash, engine version;
  - *contexts*: session, module, action, service, client id, container, with their `ContextStats`;
  - *statements*: the match key (`analyze.StmtKey`: the sql_id, else kind plus a hash of the normalised text), the
    shape id (gap 6), sql_id, hash value, command, parsing user id, text, the measures of `StmtStats` (calls by kind,
    elapsed, self elapsed, CPU, waits, idle, executions, parses, hard parses, fetches, rows, disk, query, current,
    errors, PX time), the plan hashes with their execution counts, first and last wall clock, and the executions'
    elapsed as min, p50, p95, max (from `execAgg.els`, which the outlier rule already keeps);
  - *events*: per event count, time, max; per statement and event the same.
- **Format**: `<name>.extract.json.gz`. JSON with a `format` number, additive only: a reader ignores fields it does not
  know and reads a missing one as zero, so an old extract stays readable without a decoder per version and can be
  looked at with `zcat`. It is a public contract between two products from the first release.
- **A file that is not a SQL trace gets an extract with the trace part only** (a 10053 file, a dump file, a background
  process trace), so an inventory lists everything in a directory and says what it is.
- **No facts, no bind values.** It does hold SQL text with its literals, module, action, client id and host names:
  sharing an extract shares those. `-sql full|preview|none` (default `full`) for the text.

## What mtkprof gains

- **Shape** (gap 6): the normaliser in `internal/analyze`, `shape` as a pivot dimension, *Group by shape* in Statements.
- **`mtkprof ls <dir|files...|@list.txt> [-R] [-sort rt] [-csv]`** (gap 5): the inventory of files, one row per member,
  from extracts built in a pool of workers and kept in the cache (`<cache>/extracts/`, evictable) so a second listing
  is instant.
- **`mtkprof extract <trace...> [-o file|dir] [-sql ...] [-j N]`**: one extract per member. Also `format=extract` on
  the session's `api/report` route (additive), so the desktop can export one from an open tab. The lite binary has
  both commands: on a database host, `mtkprof-lite extract $ORACLE_BASE/diag/.../trace -o out/`, carry `out/` home.

That is all. No repository code, no new view, no new page.

## mtkrepo

### Storage

- `extracts/<identity>.json.gz`: the members, as received. Never edited. Written by write-then-rename.
- `index.bin`: the columns of all extracts (`internal/binfmt`), for queries. Derived, versioned freely, rebuilt
  whenever its version, or the listing of `extracts/`, differs. No compatibility burden.
- `tags.json`: what the user adds to members (tags, a note, group membership), keyed by identity.
- `repo.json`: format, name, created. `lock`: the CLI and the app's server may write one repository.
- Not a database engine: pure Go, no cgo, AIX and Solaris builds, as for mtkprof. SQL over the data is served by
  export (`mtkrepo export`: CSV tables first, Parquet if a pure-Go writer passes `make release`).

### Rules

- **Statements match across traces by `StmtKey`**, as Compare does, and group by **shape** above it.
- **Trace dimensions**: database, instance, node, version, container, day and hour of the wall clock, tag, group; from
  the contexts: service, module, action, client id. `key=value` tags become dimensions of their own.
- **Sums are honest about overlap.** Two members holding the same session over the same time (a trcsess output next to
  its sources, a trace added while it grew and again later) would count twice: the add notes "overlaps member X", the
  traces table shows it, and the views say when a selection contains overlapping members. No automatic exclusion in
  the first version.
- **Order in time is the wall clock of the trace**; a member without a wall-clock anchor is ordered by its file's
  modification time and marked.
- **Facts only**, as in mtkprof (DESIGN § Outputs): numbers and differences, no advice.

### Queries

All over the index, all with the same filter (tags, groups, trace dimensions, a wall-clock range, a statement or shape):

| | rows | notes |
|---|---|---|
| traces | one per member | the inventory; sortable by every trace field |
| statements | one per statement or shape | Σ over the selected members, traces it occurs in, per-execution values, plan hashes seen |
| statement history | one per member, for one statement | per-execution elapsed, CPU, LIO, PIO, rows; p50/p95 of its executions; plan hash; a change of plan hash between neighbours is marked |
| compare groups | one per statement, event and profile row | group A against group B; per-execution values compared as the median over each group's members; new, missing, plan changed. Two groups of one member each give `analyze.Compare`'s numbers |
| pivot | any | facts `traces`, `statements`, `events`, `stmtEvents`, `contexts`; the dimensions above plus statement, shape, command, plan hash, event, wait class; measures as sums, per execution, and as median / p95 / max over members |

### Surfaces

- **CLI** (`cmd/mtkrepo`), repository from `-repo DIR`, else `$MTKREPO`, else the default one:
  ```
  mtkrepo add <extracts|traces|dirs|@list.txt> [-R] [-tag t,...] [-as-set] [-sql full|preview|none] [-j N]
  mtkrepo ls | info | rm <identity|tag> | tag <identity...> -add t -rm t | rebuild
  mtkrepo stmts [-by shape] [-where tag=...] [-top N]
  mtkrepo stmt <sql_id|shape>                          # the history of one statement
  mtkrepo compare -a tag=baseline -b tag=after
  mtkrepo pivot -fact statements -by db,shape -measure ePerExec.p95
  mtkrepo export -o dir [-parquet]
  mtkrepo merge <other repo>    mtkrepo locate <dir>   # find moved sources by identity
  mtkrepo open <identity> [-stmt key]                  # hand the member to mtkprof
  mtkrepo serve [-listen addr]                         # the app, in a browser
  ```
  `add` skips members already present and reports per file. Every number the UI shows is reachable from the CLI, as
  in mtkprof.
- **The app's UI** (`repository/`, Vite + React + TypeScript, built into `internal/repoui/dist` and embedded in the
  binary like `internal/ui/dist`): views Traces, Statements, History, Compare, Pivot. It uses the lib's tokens and
  themes, `DataTable`, `Chart`, the formatters and the filter row; the lib's trace views (Pivot included) are bound to
  a `TraceDoc` and the session store and are not reused. `mtkrepo serve` serves it with the routes of
  `api/repo.openapi.yaml`, token-protected like the engine.
- **Its desktop shell** (`repository/electron/`): the same UI in an app of its own, with native dialogs, drag and drop
  of folders, a file association for `.extract.json.gz`, its own installer and update feed. Last batch.
- **Hand-overs**: *Open in mtkprof* on a row runs `mtkprof open <source paths>` (found as `mtkprof open` finds the
  desktop: an environment variable, the install locations, PATH); the server only opens source paths of members, never
  a path from the request. A member whose source is gone says where it was and offers *Locate*. The other way, the
  mtkprof desktop gets one optional menu item, *Send to mtkrepo*, which runs `mtkrepo add <paths>` when the binary is
  found.
- **MCP**: `mtkrepo mcp` with `traces`, `statements`, `statement`, `compare`, `pivot`, after the HTTP routes.

## Correctness contract

- An extract's numbers equal the report's for that trace: for every fixture, its totals, profile, statements and events
  are compared with `report.JSON` of the aggregate model (`internal/extract`, golden-style, all versions).
- An extract built from a cache entry equals the one built from a fresh parse; `mtkprof extract` and `mtkrepo add` of
  the same trace give the same bytes but for the source paths.
- A repository of one member answers `statements` with that trace's statement table, and `compare` of two one-member
  groups equals `analyze.Compare` of the two traces.
- A cross-trace fixture is real: one workload traced several times on the dbmint lab with a known plan change and a
  known slowdown between runs (`testdata/gen/run_gen.sh`, the `dbmint-oracle-test` skill); the history and the compare
  tests assert on it. No hand-written traces.

## Budgets (targets; measured values go to HANDOFF § Measured budgets)

| | target |
|---|---|
| extract from trace files | the aggregate build's throughput per worker (300 MB/s measured for one); 1,000 files of 10 MB under 30 s with 4 workers |
| extract from a cache entry or an open session | < 50 ms |
| extract size | < 100 KB for a trace with 1,000 statements |
| index load | 1,000 members < 200 ms; 10,000 < 2 s |
| any query on 1,000 members | < 300 ms |
| memory of an open repository | < 300 MB at 10,000 members |

If the index misses them at 10,000 members, the statement text moves to a table of its own keyed by `StmtKey`.

## Batches

In mtkprof:

1. **Shape** (gap 6, its own commit). Useful without the rest.
2. **Extract**: `internal/extract` (schema, builder, JSON codec), the equality tests on every fixture,
   `mtkprof extract`, `mtkprof ls` with its cache, `format=extract` on `api/report`. Closes gap 5. mtkprof's part ends
   here.

mtkrepo:

3. **Store**: `internal/tracerepo`, `cmd/mtkrepo` with `add`, `ls`, `rm`, `tag`, `info`, `rebuild`, `merge`, `locate`;
   the index and its rebuild rule; the lock; overlap detection; the import-graph test; `mtkrepo-<os>-<arch>` in
   `make release` and `scripts/ci-local.sh`.
4. **Queries**: statements, history, compare, pivot, export, `open`; the lab fixture; budgets measured.
5. **HTTP**: `mtkrepo serve`, `api/repo.openapi.yaml`, its contract test, the generated TypeScript types.
6. **UI, inventory**: the `repository/` package, Traces, add by path, tags, *Open in mtkprof*, *Locate*. Screenshots.
7. **UI, analysis**: Statements, History, Compare, Pivot. Screenshots. From here mtkrepo is usable as a binary with a
   browser UI on every platform.
8. **Desktop shell**: first move what both shells need out of `desktop/electron` (sidecar lifecycle, store, window
   state, updates, log; about 3,000 lines there today, not all generic) into a workspace package, with the mtkprof
   app's smoke test unchanged; then `repository/electron`, installers, signing and notarization, an update feed of its
   own, its leg of the release script.
9. **After use on real traces**, in no order: MCP; findings across traces (plan changed between traces, a statement far
   above its own median, a statement new in the latest trace); Parquet; adding from an ssh host; watching a directory;
   *Send to mtkrepo* in the mtkprof desktop.
10. Docs with each batch: DESIGN, ARCHITECTURE, README, the site, HANDOFF, release notes; `CLAUDE.md` ("one engine,
    two clients" becomes three) in batch 3.

## Decisions needed

1. **The name** of the app and its binary. `mtkrepo` is a working name.
2. **When the installer comes.** Recommended: last (batch 8); until then mtkrepo is a binary whose `serve` opens the
   app in a browser. The alternative, the Electron app from batch 6, costs the shell work before any view exists.
3. **One version and one tag for all three clients.** Recommended: yes, as today for two. It means an mtkprof release
   also releases mtkrepo.
4. **What a directory adds.** Recommended: one member per file (with its chain and its PX slaves), because the use is
   many sessions of one application; `-as-set` makes the arguments one member.
5. **One repository or several.** Recommended: several, each a directory, one default
   (`<os.UserConfigDir()>/mtkrepo/default`).
6. **SQL text in an extract.** Recommended: full, with `-sql preview|none` to leave it out.
7. **How the binaries are installed.** Recommended: `install.sh` takes the name (`sh -s mtkrepo`); mtkprof's install
   does not bring mtkrepo.

## Not in this plan

- Cross-trace queries on calls, waits or bind values (the facts stay in the trace, read by mtkprof).
- A server for several users; a repository is a directory, shared by copying or by a shared folder.
- Connecting to a database (AWR, ASH), or fetching traces: mtkprof fetches, mtkrepo reads what it is given.
- The `where` expression, quantiles and new dimensions of mtkprof's Pivot (gap 2): planned separately.

## To verify before or in batch 3

- How a directory argument groups PX slaves with their coordinator today (`model.BuildFiles`, `px.go`), since it
  defines what a member is when a directory is added file by file.
- That every extract field is present in a cache entry's `dims.bin` + `agg.bin` (no parse needed), `execAgg.els`
  included.
- What the content identity (size and the first MiB) means for members: a trace added while Oracle was still writing
  it and added again later has another size, so it becomes a second member holding the same session. The overlap rule
  catches it; decide whether the later extract replaces the earlier one (same first MiB, same `Trace file` header,
  larger).
- The extract's JSON decode cost, which sets the time of a full index rebuild.
- The update feed: the mtkprof app reads `latest.json` of the repository's latest GitHub release
  (`desktop/electron/updates.ts`); a second app in the same release needs a feed file of its own name, and neither app
  may take the other's.
- How much of `desktop/electron` moves to a shared package without changing the mtkprof app (batch 8 is sized then).

## Log
