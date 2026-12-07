# mtkprof and the Method R tools

Written 2026-12-07. mtkprof as of `main` after v0.9.1. Method R as of Workbench 26.1.5 (released
2026-10-26) and Method R Trace 21.2. Every claim about Method R cites a page on method-r.com (list at
the end, `[n]`). Anything not found there is marked *not verified*. The books (*Optimizing Oracle
Performance*, *The Method R Guide to Mastering Oracle Trace Data*) were not read for this document.
Their method is summarised from the product pages and manual pages that cite them.

## Summary

- **Method R Workbench** is a commercial Java desktop application with command-line utilities for
  10046 traces [2]:
  - `mrprof`: the profiler. It writes an HTML "receipt for response time".
  - `mrskew`: a query engine over trace lines that takes Perl expressions.
  - `mrcrop`: cuts a trace down to one user experience, with seven algorithms.
  - `mrwhen`, `mrkey`, `mr1011`: helpers.

  It costs $5,000 per user per year [3]. The method comes first: scope the trace to exactly one user
  experience, then account for 100% of that duration [2][8].
- **mtkprof** is free (Apache-2.0). It is a static Go binary plus an Electron app. It turns a trace set
  into a dimensional model whose numbers match tkprof. On top of that model it adds:
  - an interactive UI;
  - server-side slicing for traces of several GB;
  - fetching over ssh and from the database, and following a growing trace;
  - readers for 10053 traces and diagnostic dumps;
  - an MCP server.
- **What both do:** a Millsap resource profile with unaccounted-for time, recursive SQL, idle time
  between calls, several files as one input, STAT plans, CSV output.
- **Where Method R is stronger:**
  - scoping: finding and cutting out single user experiences;
  - ad hoc questions: any expression over any line attribute, bind values included, across thousands
    of files;
  - handling large numbers of files;
  - written explanation of what the numbers mean.
- **Where mtkprof is stronger:**
  - interactive drill-down;
  - very large single files;
  - checked tkprof parity;
  - plans;
  - PX;
  - fetching and live follow;
  - 10053 traces and dumps;
  - AI clients (MCP);
  - platforms, including AIX and Solaris database hosts;
  - cost.
- **Gaps worth closing, in order:**
  1. Segmenting a trace into user experiences ("islands").
  2. A `where` expression and more pivot dimensions: bind value, duration bucket, p3, file, line.
  3. A profile split the way mrprof splits it: CPU per call kind; unaccounted-for time inside calls
     separate from between calls; a skew histogram per row.
  4. A CLI `cut`, with cropping algorithms and one file per experience.
  5. A per-file inventory for folders of hundreds or thousands of traces.

## Method R today

- **Company.** method-r.com describes Method R, LLC as "Cary Millsap's independent Oracle®
  performance consulting practice" [1]. The 2026 Workbench release notes record:
  - "Updated ownership from Method R Corporation to Method R, LLC" (item 8851);
  - Check for Updates now going to carymillsap.com (item 8806) [6].

  The manual pages still name Jeff Holt and Cary Millsap as authors [7][8]. Jeff Holt's current role:
  *not verified*.
- **Products.** Method R Workbench and Method R Trace [9].
  - The store sells only Workbench: "1 user · 1 year – macOS · Windows · Linux, $5,000 USD". PDFs of
    *Tracing Oracle* and *Mastering Oracle Trace Data* are included [3].
  - Training is a pre-recorded online course, *Mastering Oracle Trace Data*, which requires a Workbench
    licence [24].
  - *Mastering Oracle Trace Data* (3rd edition, 2019) is by Millsap and Holt [23].
- **Releases** [6]:
  - 9.5.2.0 on 2024-09-15;
  - nothing for 21 months, then 9.5.3.2 to 9.5.7.4 (2026-06-22 to 2026-08-31);
  - 26.1.5 on 2026-10-26. It adopted year.release.build numbering (item 8947) and added a response-time
    summary at the head of the report (item 8950).
- **Downloads.** 26.1.5 is built for Windows x86_64, macOS arm64 and x86_64, and Linux x86_64 and
  aarch64 [4].
- **Architecture.** "a 64-bit Java application and a set of utilities that can be executed from the
  Workbench application or from an operating system command line" [2]. mrskew evaluates Perl and ships
  a partial Perl distribution [7]. mrprof and mrcrop take JVM options [8][10]. mrprofk appears to be
  native: a release note fixes "ld to fail to load mrprofk on macOS arm64" [6].
- **Current utilities**, from the manual page list [5]:

  | Utility | What it does |
  |---|---|
  | `mrprof` | the profiler |
  | `mrprofk` | its kernel; not run directly [22] |
  | `mrskew` | skew analyzer |
  | `mrcrop` | cropping, with subcommands `bytes`, `datetime`, `experience`, `island`, `linerange`, `sqlid`, `transaction` |
  | `mrkey` | feeds one mrskew report into the next [19] |
  | `mrwhen` | converts `tim` values to ISO 8601 [20] |
  | `mr1011` | converts traces older than 11.1 to the 11.1 format [21] |

  Retired or not found:
  - `mrls`: removed in 9.4.1.0 (2024); the application does its work now [11].
  - `mrtim`: "obsolete and no longer shipped", replaced by mrwhen in 9.0 [12]. This and `mrnl` come
    from search excerpts only.
  - `mrnl.rc`: deprecated [12].
  - `mrtrim`, `mrcallrm`: not in the current documentation.
  - `mrask`: not found anywhere.
- **Method R Trace** is a SQL Developer extension [15]. On each *Run Script* it:
  1. turns tracing on;
  2. runs the script;
  3. turns tracing off;
  4. extracts that run's lines, with their cursor definitions and plans;
  5. copies them to the workstation.

  It needs database objects (a `METHODR` user) [15][16]. The latest release notes are for 21.2, for
  SQL Developer 21.2, dated 2021-08-09 [16]. It is not in the store [3]. Whether it is still sold:
  *not verified*.

## Feature matrix

"WB" is Method R Workbench 26.1.5 and the tools that come with it. "mt" is mtkprof on `main`.

| Area | Method R (WB) | mtkprof (mt) |
|---|---|---|
| Trace versions | 10046 from 11.1 on; older traces through `mr1011` [2][21]; Oracle 23c WAIT lines since 9.4.1.0, CLIENT IP / CONNECTION ID since 9.2.5.8 [11] | 10046 19c, 21c and 23ai, tested with tkprof parity; 12c "should work, untested"; older versions not claimed |
| Compressed input, encodings | `.trc.gz`, `.trc.bz2`; `--encoding` (libiconv) [8] | plain files only (gzip only inside the ssh transport) |
| Huge single files | No throughput figures published. Vendor claim: "For some trace files it's over 100,000 times faster than Oracle's tkprof" [2]. Fixed: >2 GB files with mrskew/mrwhen on Windows (9.4.3.1) [11]. JVM heap via `MR_JVM_OPTS` [8] | ~350 MB/s parse; 1 GB to HTML in ~7 s. `-aggregate`: 10 GB in ~0.5 GB. `serve -spill`: 1 GB fully drillable in 66 MB RSS |
| Many files | Made for it [2][14]: a files pane over thousands of files, with sortable CPU, LIO, PIO, response-time, rows and trace-level columns, tags and Move to Trash. 8.1 loaded "over 5,000 trace files (about 5GB) in just over five minutes". mrskew reads any number of files, with file lists in rc files [7]. mrprof and mrcrop take directories and `-R`; `mrprof --workers`; the profiler is multi-threaded since 9.0 [8][10][13] | Files and directories form one trace set (each file's sessions become contexts). Split chains are followed. The desktop folder picker reads each file quickly: times, sessions, size, kind. No per-file profile columns. Thousands of files: not measured |
| Profile model | A "receipt for response time": each row is calls × mean duration, and R = t1 − t0 of the file. CPU split by call type ("CPU: FETCH dbcalls"). "Unaccounted-for between calls" and "unaccounted-for within dbcalls". Synthetic calls name the gaps, for example tracing switched off mid-run. Every row has a skew pictogram [8][17] | Response time is the sum of session spans. The profile has CPU, each wait event, idle time between calls, and one unaccounted-for remainder (`internal/analyze/analyze.go`). Available per trace, per statement and per window |
| Recursive SQL | A cursor "grove", *Profile by Caller*, parent and child links [2][17]. `--patch-negative-counts` repairs parent counts [8]. mrskew avoids double counting with the default `--where1='$dep==$depmin'` [7] | Call hierarchy with self and inclusive time. tkprof-style exclusive table with an inclusive toggle. Recursive statements and their context |
| Idle between calls | `SQL*Net message from client` belongs to the experience; `--thinktime` marks the long ones as "oceans" between islands [7][18] | Between-call waits go to the call and statement of the cursor the WAIT line names. Pivot dimensions `between` and `idle`; a think-time finding |
| Scoping to one experience | The core rule: "The duration your trace file explains must match the duration of the end-user experience you want to diagnose" [8]. `$island_id`, `--thinktime`; cropping by island, EXPERIENCE ID, transaction (XCTEND), sql_id, line range, date-time, byte range [10][18] | Time window (brushing, `-window`); session and file filters; Cut by window, sessions or one statement (desktop only). No automatic segmentation |
| Ad hoc query, filter and group | mrskew [7]: `--name` (regex on call names), `--where` (any Perl expression), `--group` (any expression), `--select` (any numeric expression), `--sort`, `--top`, `--csv`, rc files. About 60 variables, including `@bind`, `$p1..$p3`, `$file`, `$line`, `$exec_id`, `$parse_id`, `$island_id`, `$ssqlid`, `$tim0`/`$tim1`, `$uafbc`. "More than 40 prepackaged actions" [2] | Pivot (UI, CLI, MCP): calls or waits by up to 4 of 14 call or 16 wait dimensions, fixed measures. Filters: window, contexts, statement, event, idle (`internal/analyze/pivot.go`). CSV; saved pivots on the desktop. No free expressions; no bind-value, line, p3 or duration-bucket dimensions |
| Histograms | A power-of-ten duration histogram per profile row (mrprof). mrskew bucket rc files: `p10`, `disk`, `ssd`; `first-read-only.rc` prices re-reads of a block [7][17] | Log-scale histogram per wait event. I/O map: latency histograms with p50, p95 and p99; re-reads; hot blocks. No histogram of call durations |
| Thresholds and highlights | `prof.xml` thresholds: LIO per row, PIO per LIO, rows per fetch, executions per parse, misses, distinct texts. `cdefs.xml` event subtypes with a Perl qualifier and a latency tolerance, for example scattered reads by p3 [8] | Findings with configurable thresholds: outliers, plan change, parse churn, hard closes, think time, small fetches, commit per DML, round trips per row. No latency tolerance per event |
| Time and timeline | `mrwhen` converts `tim` to ISO 8601; `$time0`/`$time1` in mrskew [7][20]. No timeline chart documented | Activity timeline and swimlanes; a brushed window that every view follows; a time-bucket dimension |
| Binds | `@bind` / `$bind[i]` in mrskew, for example the bind set that accounts for the most time [7]. Per-execution binds in mrprof: *not verified* | Binds per execution in the executions table; outliers shown with their binds; execution A vs B; redaction (`-redact-binds`, salt) |
| Plans (STAT) | *Profile by Execution Plan*, then per row source: self and inclusive duration, rows, LIO, PIO, cost, size, cardinality. Plans and statements force-matched by default [8][17] | STAT plans per plan hash and per execution; Row flow, SQL heat, Replay; plan advisor; DBMS_XPLAN overlay and object names from a reference bundle; plan JSON and a plan-viz link |
| Literal SQL | `$ssql`/`$ssqlid` (text with literals, IN lists and comments removed); `distinct-texts.rc`; `--force-match-statement-texts` on by default [7][8] | None: statements by sql_id; Compare falls back to whitespace-normalised text |
| PX | Not documented. mrskew can list the files that hold PX events [7] | Slave traces attached to their query coordinator; slave time reported per statement and kept out of the QC's response time |
| Several sessions in one file | mrprof writes a `trcsess` script to split such files [8] | Read as session contexts directly, trcsess output included |
| Making new trace files | mrcrop: 7 algorithms; batch output, one file per experience; output name patterns; finds the earlier files of a moved chain [10][18] | Cut (desktop): window, sessions or one statement; whole executions; cursor text and plans borrowed from outside the cut; bind masking; a re-parse check; joins files like trcsess. No CLI |
| Output formats | HTML5 (self-contained "shareable"), text, CSV, an intermediate XML; 8 number locales [2][8] | Text; self-contained interactive HTML; served UI; JSON document; CSV tables; plan JSON; Markdown brief for an LLM (`brief`) |
| UI | Java app: files pane, actions pane, output pane with command history [2][14]. HTML reports with English advisory text: "It's like having the Method R team in my browser!" (a customer quote) [2] | React UI (Overview, Statements, Waits, I/O map, Timeline, Sessions, Pivot, Compare, Trace lines), in the binary, as standalone HTML and in the Electron app. Facts only, no advice, by decision (DESIGN § Outputs) |
| Automation | "Most functions are also executable through a command line API" [2]. Layered rc files; `mrkey` chains reports without hard-coded keys [19]; exit codes | Every number in the UI is also in the CLI; engine HTTP API (`api/engine.openapi.yaml`); MCP; JSON and CSV |
| Comparing traces | Side-by-side profiles are mentioned [2]; no diff tool documented | `compare` (text) and the Compare tab: totals, profiles, statement deltas, plan changes. Execution A vs B |
| Getting traces | Copy them over "Method R Trace, FTP, or NFS"; Workbench can also be installed on the database server [2]. Method R Trace fetches per SQL Developer script [15] | `fetch` over ssh (resumes) or from the database (`V$DIAG_TRACE_FILE_CONTENTS`); `trace` turns SQL trace on or off for a session; desktop connections; a tracing cheat sheet |
| Live follow | None documented | `follow` (tail over ssh), optionally with a live report |
| 10053, dumps | No; 10046 only [2] | 10053 reader; dump reader (best effort) |
| AI, MCP | None found on method-r.com | `mtkprof mcp` (stdio) and the desktop assistant; binds masked by default |
| Platforms | macOS arm64/x86_64, Windows x86_64, Linux x86_64/aarch64 [4]; Java and bundled Perl | One static binary: Linux amd64/arm64, Windows amd64, macOS, AIX ppc64, Solaris amd64. A `-lite` build for database hosts. Desktop builds for macOS, Linux and Windows (Windows installer built, not yet tried) |
| Price, licence | $5,000 per user per year; license key required [3][4] | Apache-2.0, free |

## Where Method R is stronger

- **Scoping is the method.** mrprof's manual starts from scope [8]: a profile is only right when the
  file covers exactly the experience. mrcrop gives seven ways to get there and writes one
  self-contained file per experience [10][18].

  mtkprof's headline number, "Time in trace", is the span of the sessions. A trace from a connection
  pool, or a long batch, mixes many experiences, and mtkprof has no tool that separates them.
- **mrskew answers questions a fixed pivot cannot.** Examples from its manual page [7]:
  - reads between 10 and 100 ms grouped by block count;
  - the bind value of `Bind#3` that costs the most;
  - every EXEC with a library cache miss, by file and line;
  - FETCHes with a buffer hit ratio under 40%.

  All of these run across a directory of files and can be saved as rc files and chained with mrkey.
  The trade-off: users must write Perl, and the manual has a security section about running it [7].
- **Large numbers of files.** The files pane shows profile totals for every file and helps decide
  which file to open next [2][14]. mtkprof's picker shows times and sessions, not cost.
- **Explanation.** Every relevant profile row gets a paragraph of advisory text [17], backed by books
  and a course [3][23][24]. mtkprof states facts only, by design. Its explanation is the AI assistant,
  through MCP.
- **Highlighting tuned to the hardware.** Event subtypes (for example scattered reads by block count)
  each get a latency tolerance [8]. mtkprof's findings have thresholds, but none per event.
- **Input tolerance:**
  - gz and bz2 input; encodings;
  - traces older than 11.1, through `mr1011`;
  - `--fix-tim-values` and `--patch-negative-counts` for known Oracle instrumentation bugs;
  - `--stash` for WAIT lines whose call is missing [8].
- **Literal SQL** is merged by default, so a statement repeated with different literals shows as one
  [8].
- **Track record.** The profiler goes back to the Hotsos Profiler of 2003; the copyright on mrprof
  dates from 2001 [2][8].

## Where mtkprof is stronger

- **Interactive drill-down from one model:**
  - a timeline window that every view follows;
  - a statements workbench with executions and binds;
  - waits by object and file, and the I/O map;
  - Row flow, SQL heat, Dialogue and Replay;
  - raw trace lines linked from every row.

  mrprof writes a fixed HTML report. Going further means writing more mrskew commands.
- **Very large single files.** Published figures and modes for 1 to 10 GB (`-aggregate`, `serve
  -spill`, the engine's index cache). Method R publishes no numbers for single large files.
- **tkprof parity as a test.** Call statistics, misses and wait tables match tkprof on 72 fixtures
  (19c, 21c, 23ai; `internal/golden`). Method R's claim is about accounting for time ("100.0% of your
  response time, with no gaps or overlaps" [2]), not about agreeing with tkprof.
- **Plans:**
  - views centred on actual versus estimated rows;
  - DBMS_XPLAN predicates and object names from a reference bundle;
  - a plan advisor and a plan-viz link.
- **Trace sets:**
  - PX slaves attached to their coordinator;
  - split chains followed from either end;
  - several sessions in one file read without trcsess.
- **Getting traces:** fetch over ssh or SQL, live follow, turning trace on for a session. Method R
  Trace covers only SQL Developer scripts, and its last release is from 2021 [16].
- **Compare:** two traces, or two executions of one statement.
- **Other inputs:** 10053 traces and diagnostic dumps.
- **AI:** an MCP server, and a desktop assistant on the same numbers.
- **Platforms:** runs on AIX and Solaris database hosts, with no Java.
- **Licence:** Apache-2.0 and free, against $5,000 per user per year.
- **Caveats on mtkprof's side:**
  - the README calls the project "Early";
  - 12c is untested;
  - the Windows desktop installer has not been tried.

## Gaps mtkprof could close

Ordered by value to a trace analyst, weighed against cost. Each fits the existing layers: the
`internal/analyze` aggregations and pivot, `internal/slice` (server-side scans for `-spill`), the
engine routes plus `api/engine.openapi.yaml` (the contract test; `pnpm gen:api` for the desktop), the
CLI in `cmd/mtkprof`, the UI in `web/src/lib`, and the MCP tools in `internal/assist`.

### 1. User-experience segmentation ("islands")

**Addressed 2026-12-07** (docs/DESIGN.md § User experiences): `internal/analyze/experiences.go`, `report` USER
EXPERIENCES / `-experience ID` / `-think`, `brief` and `pivot -experience`, `/api/experiences`, the Overview and
Timeline strip and the Sessions list (a click scopes the app to one). Differences from the sketch below: an ocean is
any stretch of at least Z with no call and no wait but for the client (an idle wait between calls; untraced time and
level-1 call gaps count too), cut per session (process of a file chain), not per context; the pivot dimension, the
`mtkprof experiences` command with its histogram, the MCP tool, the other boundaries and *Cut this experience* are
still open.

**Why it matters.** It is the step Method R treats as a precondition. Without it:

- a pooled or batch trace yields one blended profile;
- the user's slow click is buried in it;
- "which of these 10,000 requests were slow" cannot be answered.

**Sketch:**
- New `internal/analyze/experiences.go`. Per session context, cut the call stream at "oceans": a
  between-call `SQL*Net message from client` wait with `ela ≥ Z` (default 1 s, Method R's default
  [18]).
- Alternative boundaries:
  - `xct`: each XCTEND;
  - a change of module, action or client id;
  - an EXPERIENCE ID line, if found in real traces. Where Oracle writes it is *not verified*, and
    mtkprof's parser has no such marker today.
- Each experience: id (its first line), context, start, end, duration, CPU, wait and idle time, calls,
  top statement, module and action.
- It needs only facts the model already has (`Wait.Between`, event, `tim`, `ela`; call `tim`/`e`), so
  no persisted format changes. It runs on `-spill` as one sequential scan in `internal/slice`.
- Surfaces:
  - a pivot dimension `island` (with `-island-z`);
  - `mtkprof experiences <trace...> [-z 1s] [-by island|xct|module]`, which lists the durations
    with a power-of-ten histogram of their count;
  - a table in the UI (Sessions, or a panel beside the timeline). A click makes the experience the
    window, so every view follows; *Cut this experience* goes with it;
  - an MCP `experiences` tool.
- The response-time contract does not change: an experience is a window.

### 2. A `where` expression and the missing pivot dimensions

**Why it matters.** Most mrskew answers are one filter plus one grouping away. mtkprof's pivot has the
facts but not the vocabulary.

**Sketch:**
- **New dimensions** in `callDims`/`waitDims`:
  - `bind:n`: the n-th bind value of the call's execution. Honour `-lowmem` and redaction; the
    redaction token still groups equal values;
  - `bucket`: the duration bucket of `e`/`ela`, `p10` by default, with `disk` and `ssd` scales;
  - `p3`;
  - `file`;
  - `line`, high cardinality, so use it with `-top`;
  - `xct` (transaction);
  - `island` (gap 1);
  - `shape` (gap 6).
- **Quantile measures:** p50, p95 and p99 of `e`/`ela`.
- **A `where` predicate:**
  - a small typed expression language over the row's fields, for example
    `ela >= 10ms && p3 > 1 && event =~ "read"`. Hand-written, or a pure-Go library such as
    `expr-lang/expr`; no cgo;
  - compiled once into a predicate on the fact row and carried by `analyze.Filter`;
  - evaluated in the `internal/slice` scans for spill;
  - exposed as a CLI flag (`pivot -where`), an engine/OpenAPI query parameter (additive, no protocol
    bump), a filter box in Pivot with parse errors shown, and an argument of the MCP `pivot` tool.
- **No arbitrary code.** Unlike Perl in mrskew, the language has no side effects, so the MCP path
  stays safe.

### 3. A profile closer to mrprof's

**Why it matters.** The profile is the first table in both tools. Two splits change the next step:

- **CPU per call kind:** parse CPU points to cursor handling; fetch CPU points to the plan.
- **Unaccounted-for, split:**
  - inside calls (e − c − in-call waits): CPU queueing, timer granularity;
  - between calls with no wait: untraced client time, or tracing switched off.

**Sketch:**
- In `profileOf`:
  - CPU rows per kind of top-level call, which add up to today's CPU;
  - unaccounted-for split into "within calls" (the sum over top-level calls) and "between calls"
    (the rest);
  - any between-call interval with no wait and over a threshold becomes a named "gap" row, with its
    line.
- A power-of-ten histogram per row: a sparkline in the Overview ledger, a column in the text report.
- Check whether this changes `internal/analyze/persist.go`. If it does, bump its version and
  `engine.CacheIndexFormat`, and update the JSON document format if `ProfileRow` meanings change.
- Golden parity is unaffected: tkprof has no profile.

### 4. `mtkprof cut` on the command line, with cropping algorithms

**Why it matters.** Method R's workflow ends in a clean file per experience, to profile and to send to
someone. mtkprof's cut engine (`internal/cut`, `api/cut`, the re-parse check) already does the hard
part, but only the desktop drives it.

**Sketch:**
- Command:

  ```
  mtkprof cut <trace...> -o out.trc
      [-window a,b | -from/-to wall clock]
      [-contexts ids] [-sql_id X] [-lines a-b] [-xct n]
      [-island-z 1s [-each -o 'dir/%b-%l.trc']]
      [-whole-execs] [-bind-values keep|redact|none] [-check]
  ```

- `-each` loops over the experiences from gap 1.
- Tests: the existing cut check, run on the fixtures.

### 5. A file inventory for large numbers of files

**Why it matters.** With hundreds or thousands of trace files (a logon trigger, a connection pool,
ADR), the first question is which file to open. Workbench's files pane answers it with profile totals
[2][14].

**Sketch:**
- `mtkprof ls <dir|files...> [-R] [-csv] [-sort rt] [@list.txt]`. Per file: sessions, module and
  action, from and to, response time, CPU, top-level calls, LIO, PIO, rows, what was traced (waits,
  binds, plan_stat), errors.
- Each file goes through the `-aggregate` builder in a goroutine pool, so memory stays bounded.
- Results are kept in the engine's index cache, keyed by content as sessions are. The desktop folder
  picker shows the same sortable columns after a first pass; *Open selected as one trace set* is
  already there.
- `@list.txt` avoids argv limits (Method R's reason for file lists in rc files [7]).

### 6. Grouping statements that differ only in literals

**Why it matters.** Literal SQL shows as hundreds of statements, each run once and each under every
threshold. mrprof merges them by default [8]; mtkprof's hard-parse finding only hints at it.

**Sketch:**
- A normaliser that removes literals and comments, collapses IN lists and whitespace, and gives a
  `shape` id per statement. Compute it at analysis time from the SQL text, so the cache format stays.
- Surfaces:
  - a *Group by shape* toggle in Statements;
  - the pivot dimension `shape`;
  - a finding: "N statements differ only by literals, X s";
  - Compare matching on shape when sql_ids differ.

### 7. Smaller items

- **Read `.gz`/`.bz2` directly.** Both are in Go's standard library. The line index and spill need
  byte offsets, so decompress into the cache on open.
- **A latency tolerance per event and block count** in `findings-config` (event pattern, p3 range,
  tolerance), shown as a highlight on the event's mean and in the I/O map.
- **Checks for `tim` drift and negative counts**, reported by `lint`, like mrprof's `--trace=d` and
  `--patch-negative-counts` [8].
- Low priority:
  - number locale formats;
  - traces older than 11.1. Method R covers that niche with mr1011; mtkprof's fixtures start at 19c.

**Not worth copying:**
- Perl, or any other arbitrary code, in filters: security, and the MCP exposure.
- Advice written into the report. DESIGN § Outputs decides on facts only; the assistant is the place
  for narrative.

## Sources

Method R (all retrieved 2026-12-07):

1. Method R home page, https://method-r.com/
2. Method R Workbench, https://method-r.com/software/workbench/
3. Method R Store, https://method-r.com/store/
4. Workbench downloads, https://method-r.com/software/workbench/downloads/
5. Workbench documentation (manual page list), https://method-r.com/software/workbench/documentation
6. Workbench release notes, page 1 (26.1.5 to 9.4.5.0, with post dates), https://method-r.com/cat/release-notes/workbench/
7. mrskew manual page, https://method-r.com/software/workbench/man/mrskew.pdf
8. mrprof manual page, https://method-r.com/software/workbench/man/mrprof.pdf
9. Software overview, https://method-r.com/software
10. mrcrop manual page, https://method-r.com/software/workbench/man/mrcrop.pdf
11. Workbench release notes, page 2 (9.2.3.0 to 9.4.4.14), https://method-r.com/cat/release-notes/workbench/page/2/
12. Workbench 9.0.0.66 release notes (mrtim obsolete) and the methodradmin archive (mrnl.rc deprecated), https://method-r.com/2020/06/30/workbench-9-0-0/ and https://method-r.com/author/methodradmin/page/5/ (search excerpts only)
13. Workbench 9.0 announcement, https://method-r.com/2020/07/01/workbench-9-0-0-2/
14. Workbench release announcements (8.0, 8.1, 9.x; the 9.4 article), https://method-r.com/cat/release-announcements/workbench and https://method-r.com/2024/02/22/method-r-workbench-9-4/
15. Method R Trace, https://method-r.com/software/trace
16. Method R Trace release notes, https://method-r.com/cat/release-notes/trace/
17. Sample mrprof report, https://method-r.com/software/workbench/mrprof/sample-file-demo.html
18. mrcrop island manual page, https://method-r.com/software/workbench/man/mrcrop-island.pdf
19. mrkey manual page, https://method-r.com/software/workbench/man/mrkey.pdf
20. mrwhen manual page, https://method-r.com/software/workbench/man/mrwhen.pdf
21. mr1011 manual page, https://method-r.com/software/workbench/man/mr1011.pdf
22. mrprofk manual page, https://method-r.com/software/workbench/man/mrprofk.pdf
23. *Mastering Oracle Trace Data*, 3rd edition, https://method-r.com/library/books/motd/
24. *Mastering Oracle Trace Data* course, https://method-r.com/training/motd/

mtkprof: `README.md`, `docs/DESIGN.md`, `docs/HANDOFF.md`, `docs/ROADMAP.md`, `docs/MCP.md`,
`docs/DESKTOP.md`, `cmd/mtkprof/main.go` (usage), `internal/analyze/analyze.go` (profile),
`internal/analyze/pivot.go` (dimensions, measures, filters), `internal/model/builder.go` (wait
attribution), `Makefile` (release targets).

**Not verified:**
- Jeff Holt's current role.
- Whether Method R Trace is still sold.
- Whether mrprof shows binds per execution.
- How Method R handles PX traces.
- Method R's throughput on single files over a few GB.
- Where Oracle writes the EXPERIENCE ID line that mrcrop and mrskew read.
- The existence of `mrask`, `mrtrim` and `mrcallrm`.
- The book texts themselves.
