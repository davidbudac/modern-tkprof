# Five more views: implementation plan (Swarm, Client rhythm, Queue, Cursor ledger, Object map)

Written 2026-12-30 from round 5 of the concept study (`docs/viz-concepts/round5/`: five mock-ups on real
fixture data, the user asked for all five). **Implemented 2026-12-31** (v0.13.0; installers from v0.13.1): § 11 is the status table, with
the commits and where the code differs from this plan; the decisions as built are in `docs/DESIGN.md` (a section
per view).

Before starting: `CLAUDE.md`, `docs/HANDOFF.md`, `docs/ARCHITECTURE.md` §§ "Server-side slicing",
"Trace sets", "Shell module", `desktop/CLAUDE.md`, and `docs/PLAN-VIEWS.md` (the plan of the first
three views: its § 2 rules still hold and its § 9 shows how such a plan drifts). Paths and line numbers
below were checked at `ef5804a` (after v0.12.0); re-check them.

The mock-ups are the visual reference, not the specification: where this text and a picture differ,
this text is right (the definitions were changed to match the app's, § 2).

| view | mock-up | prototype rules |
|---|---|---|
| Swarm | `round5/2-swarm/swarm-light.png` | `2-swarm/acceptance.py` (the app's definition), `extract.py` (the mock-up's) |
| Client rhythm | `round5/3-client-rhythm/rhythm-light.png` | `3-client-rhythm/extract.py` |
| Queue | `round5/1-queue/queue-light.png` | `1-queue/extract.py` |
| Cursor ledger | `round5/5-cursor-ledger/cursors-light.png` | `5-cursor-ledger/extract.py` |
| Object map | `round5/4-object-map/objects-light.png` (graph and matrix) | `4-object-map/extract.py` |

Every number in § 2 comes from `docs/viz-concepts/round5/acceptance.md`, which names the file and
rule behind each.

## 1. What is being built

| view | where it lives (recommended, § 10) | data | engine work |
|---|---|---|---|
| **Swarm** | statement inspector, a `List \| Swarm` toggle on the executions | new `GET /s/{id}/api/exec/swarm` | yes |
| **Client rhythm** | Sessions view, a "Client gaps" section above the experience list | new `GET /s/{id}/api/gaps` | yes |
| **Queue** | Timeline, a third mode `by lock` beside `by statement \| by session` | new `GET /s/{id}/api/locks/waits`, `doc.transactions` | yes |
| **Cursor ledger** | Timeline, a fourth mode `by cursor` | new `GET /s/{id}/api/cursors/lives` | yes |
| **Object map** | Statements view, a `Statements \| Objects` toggle on the list | `doc.plans`, `doc.planLines` (in the document in every mode) | no |

No new tab: the tab bar and the chords stay as they are, and the assistant's view lists
(`internal/assist/tools_show.go`, `tools_state.go`, `system_prompt.md`) need no change.

**Swarm.** Every execution of one statement is a dot on a log elapsed axis, coloured by what took
most of its time. The executions list shows an average and a sortable column; the swarm shows the
shape: one population or two, how long the tail is, and what the slow ones waited for. A second
mode puts the same dots on the time axis (y = log elapsed) to show whether the slow ones cluster.

**Client rhythm.** The pauses between database calls (`SQL*Net message from client` between
calls) as a spectrum by length on a log axis, bars sized by the time they hold, coloured by the
rows of the call the client had just been answered. Modes separate network round trips from
application work from a person thinking. The think-time cut of the user experiences (`thinkUs`)
is a marker on this axis that can be dragged.

**Queue.** One row per locked resource (an enqueue: lock type and its two ids), each waiting
session a bar from the start of its wait to its end, stacked by arrival. A queue shows as a
staircase that ends together. It answers which resources had a queue, how deep, how long, and in
what order the waiters were released.

**Cursor ledger.** One lane per statement, each cursor life a segment from its first call to its
CLOSE: a hard parse, a soft parse or no parse call at its start, the close type at its end. It
shows the session cursor cache taking over, literal SQL parsed hard each time, and PL/SQL
re-executing with no parse call.

**Object map.** Two parts over the same data. The **graph**: one node per table (its indexes
folded into it) or sequence, sized by plan self time and ringed by access path, joined by an edge
where plans join the two tables. The **matrix** under it: one row per table, one column per
access path (full scan, by rowid, index unique, index range, DML, other), each cell the
statements that touch the object that way with their rows, consistent gets and self time. The
user asked for both (2026-12-30) knowing the graph is thin on the fixtures.

## 2. Acceptance numbers

Definitions were aligned with the app, so some differ from the mock-ups. The views must reproduce
these in both shells.

### Swarm: `testdata/sets/lock_episodes_big`, statement `d9hwy62gq06du`

`UPDATE MTK_HOT SET N = N + 1 WHERE ID = :B1`, recursive (depth 1), 11 sessions.

| what | value |
|---|---|
| executions (EXEC + its FETCHes; PARSE and CLOSE are not part) | 932 |
| total elapsed | 36,514,970 µs |
| min / median / p95 / max | 28 / 43 / 298,706 / 1,163,517 µs |
| under 1 ms / 1 to 10 ms / 10 to 100 ms / 100 ms and over | 830 / 6 / 16 / 80 |
| slowest 5 % (47 executions) hold | 79.6 % of the elapsed |
| largest component: CPU / Other waits (the row lock) / unaccounted / User I/O | 827 / 100 / 4 / 1 |
| executions with negative unaccounted (kept, § 5) | 123 |
| the set: executions / most of one statement (`bj3vuf8xjj7px`, COMMIT) | 5,633 / 1,859 |

Median = mean of the two middle values (`internal/analyze/findings.go` `median()`); p95 = nearest
rank (`web/src/lib/data/iostats.ts` `quantile()`).

A second, flat case for contrast: `bj3vuf8xjj7px` (1,859 executions, 1,360 to 15,437 µs, all
Commit, slowest 5 % hold 11.8 %). The mock-up's numbers (`cgnsmq2n9mbub`, 30 / 51) are from
`testdata/big/demo/pool`, which is not committed: do not test against them.

No statement with 20 or more executions is top-level in the lock or workload sets, so the Swarm
must work for recursive statements.

### Client rhythm: `io_waits.trc`, `think_time.trc`

Bin = `floor(10 · log10(µs))`.

| what | io_waits | think_time |
|---|---|---|
| gaps / total | 328 / 318,664 µs | 26 / 10,023,212 µs |
| mode 1 | bins 17 to 25: 128 gaps, 59 to 339 µs, median 71 µs, 3.7 % of gap time, median rows 15 | bins 20 to 27: 20 gaps, 120 to 542 µs, 0.05 % |
| mode 2 | bins 31 to 34: 200 gaps, 1,457 to 3,120 µs, median 1,516.5 µs, 96.3 %, all after a FETCH of 500 rows (`52nzchs09dgn1`) | bins 53 to 57: 3 gaps, 202,832 / 303,574 / 503,306 µs, 10.1 % |
| mode 3 | | bins 63 to 66: 3 gaps, 2,003,112 / 3,002,736 / 4,003,074 µs, 89.9 % |
| gaps after a FETCH / an EXEC / no earlier call | 316 / 11 / 1 | |
| cut at 1 s catches | | 3 of the 6 pauses; a cut above 542 µs and up to 202,832 µs catches all 6 |

In both fixtures the wait's own `call` differs from the call before it in every gap (it is the
next call on that cursor number): § 6 says what to use.

### Queue: `testdata/sets/lock_episodes_big`

| what | value |
|---|---|
| enqueue waits / total | 123 / 36,443,068 µs, all `enq: TX - row lock contention`, mode 6, `p1` = 1415053318 |
| resources (`p2`, `p3`) / with 2 or more waiting sessions | 42 / 18 |
| waiters per resource : resources | 1:24, 2:3, 3:4, 5:2, 6:2, 7:1, 8:3, 9:2, 10:1 |
| deepest: `TX 9.1.26468` | 10 waiters, 3,305,916 µs, 79246880437 to 79247331796 |
| most expensive: `TX 5.32.25930` | 9 waiters, 7,525,564 µs, 79229360359 to 79230524825 |
| third: `TX 4.7.22193` | 9 waiters, 4,745,848 µs; then `TX 10.26.21562`, 8 waiters, 5,339,208 µs |
| longest single wait | 1,163,376 µs, on `TX 5.32.25930` |
| last release minus first release, largest over the 18 queues | 1,286 µs (`TX 4.7.22193`) |
| release order in the three deepest | the arrival order |
| clocks | one: the 11 files' `wall − tim` lie within 703 µs (over every wait; 460 µs over the files' first stamps and 698 µs over first and last, which the test asserts) |

### Cursor ledger

| fixture | calls | lives | with a PARSE | hard PARSE | EXEC with `mis` > 0 | closes 0 / 1 / 2 / 3 | never closed | most lives |
|---|---|---|---|---|---|---|---|---|
| `cursor_cache.trc` | 219 | 46 | 45 | 3 | 3 | 8 / 3 / 0 / 34 | 1 | `b1v4pxf9jszu1`, `cj8rvwsf0srvp`: 20 each |
| `plan_change.trc` | 95 | 26 | 25 | 12 | 10 | 16 / 5 / 0 / 4 | 1 | `70qh8zxg4kk69`: 10 |
| `pinx_worker_w01.trc` | 13,156 | 4,768 | 32 | 5 | 5 | 0 / 0 / 0 / 4,768 | 0 | `8ggw94h7mvxd7`: 1,195 |
| `testdata/sets/workload` | | 343 | 130 | 75 | 32 | 50 / 36 / 0 / 253 | 4 | `5zdrtngrc21tb`: 55 |

In `cursor_cache.trc` the closes of `b1v4pxf9jszu1` and of `cj8rvwsf0srvp` read 0, 0, 1, then 3.
No life in any fixture has more than one EXEC, and no fixture has a close of type 2.

### Object map: `testdata/sets/workload`

| object | path | statements | rows | cr (self) | self time |
|---|---|---|---|---|---|
| MTK_ORDERS | DML (DELETE, LOAD, UPDATE) | 3 | 1 | 54 | 30,382 µs |
| MTK_ORDERS | full scan | 6 | 400,062 | 3,435 | 24,500 µs |
| MTK_ORDERS | by rowid | 23 | 259 | 259 | 645 µs |
| MTK_ORDERS | index range (indexes folded in) | 24 | 266 | 14 | 176 µs |
| MTK_ORDERS | index unique | 1 | 1 | 2 | 15 µs |
| MTK_AUDIT | DML (LOAD) | 1 | 0 | 32 | 10,874 µs |
| MTK_CUST | full scan | 1 | 20,000 | 1,212 | 5,680 µs |
| MTK_CUST | index unique / index range / by rowid | 1 / 2 / 2 | 2 / 43 / 42 | 4 / 5 / 4 | 28 / 22 / 20 µs |
| MTK_SEQ | other (SEQUENCE) | 2 | 2 | 3 | 2,041 µs |

Also: 479 plan lines in 93 dumps of 57 statements; 301 lines name no object; plan self time
604,841 µs, of which 523,268 µs (86.5 %) is on lines that name no object; 44 object names, 4 of
them the application's. Dumps are summed, not deduplicated.

The graph on the same set: 4 nodes (MTK_ORDERS, MTK_CUST, MTK_AUDIT, the sequence MTK_SEQ), 1 join
edge (MTK_CUST to MTK_ORDERS, from 2 statements), 2 sequence feeds; MTK_AUDIT has no edge.

## 3. Rules that apply to all five

`docs/PLAN-VIEWS.md` § 2 applies unchanged (tests, typecheck, screenshots in both themes and both
shells, built UI committed, docs with the code, no new npm packages, custom SVG or canvas and no
ECharts custom series, colours from the tokens, every mark links to its trace line, nothing
hover-only, explicit empty and degraded states, layout math in the data module). In addition:

- **Both sources.** In an engine session the document has no call or wait columns (`slice: true`);
  they exist only for `LocalSource` (standalone report). Each of the four endpoint views gets a
  `DataSource` method (`web/src/lib/data/source.ts:135-204`) with two implementations that return
  the same shape: a TS function over `doc.calls` / `doc.waits`, and a `RemoteSource` call. A 404
  from an older engine returns `null` and sets a flag, as `ioHot` does (`source.ts:799-850`). A
  document without facts (`-facts=false`, `-aggregate`) gets a written "not available" callout
  (copy the one in `SessionLanes.tsx` ≈ 122).
- **Go and TS twins share a case.** One JSON case per endpoint in `web/src/lib/data/testdata/`,
  written by a Go test flag (`-update-<name>-case`, as `iomap-case.json`) and read by both tests.
- **Engine recipe**, per endpoint:
  1. an `internal/analyze` function over `analyze.Facts` (`EachCall` / `EachWait`, `f.Scan()`,
     `f.Matcher()`), so memory and spill sessions both work;
  2. handler and route in `internal/slice` (`routes()`, `slice.go:203-227`);
  3. a query in `ParityQueries` (`internal/slice/parity.go:20`: `TestSpillMatchesModel`,
     `TestCacheRoundTrip`);
  4. path and schemas in `api/engine.openapi.yaml`;
  5. `internal/engine/contract_test.go`: raise the route count (52 today, and its message) and add
     the new response types to the map in `TestContractSchemas` (types left out of that map are
     not checked against the yaml);
  6. `go test ./internal/engine ./internal/slice`; new tests call `t.Parallel()`;
  7. `cd desktop && pnpm gen:api`, commit `desktop/src/engine/api.d.ts`;
  8. `make web`, rebuild Go, commit `internal/ui/dist/index.html`;
  9. the endpoint table in ARCHITECTURE § "Server-side slicing".
  A new GET is additive: `engine.Protocol` stays 1.
- **No cache-format bump.** Everything is computed at request time from the facts. If a package
  turns out to need a new persisted field, stop and re-plan: that means `PersistVersion`,
  `CacheIndexFormat` (15) and `TestCacheIndexFormatCoversParts`.
- **Scope.** Requests carry `scopeParams(scope, …)` (`source.ts:526`); the query key holds
  everything the request reads (`scopeKey` / `waitScopeKey`, `data/scopedstmts.ts`), fetched with
  `useSourceQuery`. A view that does not apply the event filter (`events`) says so on the figure,
  as `Sessions.tsx:57` does. The Object map reads the document and is scoped only by files and
  contexts (§ 9).
- **Clocks.** `tim` of two files compares only when their `FileEntry.clock` is equal; tims are not
  shifted. A view with a time axis over several sessions draws the clock with the most sessions
  and names the others, as `sessionLanes()` does.
- **Verifying.** The `verify-mtkprof` skill runs a prebuilt engine: after a Go change run
  `pnpm build:engine` in `desktop/` first. Sub-toggles are reached with `--click <css>`; both
  `--theme light` and `--theme dark`. The standalone shell: `bin/mtkprof serve <trace>` in a
  browser. Add a recipe per view to `.claude/skills/verify-mtkprof/features/analysis-views.md`.
- **Private traces.** `testdata/big/` is not committed: no test may read it and no SQL text or data
  from it goes into code, tests, docs or screenshots.
- **No claims the trace cannot support.** The views draw what was recorded. No view names a
  blocker, a root cause or an "anomaly" by rule (the co-stall finding failed its second
  pre-registered run; DESIGN § Session lanes).

## 4. Package G: groundwork

Small, lib only, no visible change. One commit.

1. **`makeDoc()`** (`web/src/lib/data/testdoc.ts:40`) fixes `execNo` 0, `type` 0, `plh` 0,
   `cursor` = statement, `line` = index + 1, and leaves `plans`, `planLines`, `transactions` empty.
   Add optional `execNo`, `cursor`, `type`, `plh`, `line` to `CallSpec`, and `plans`, `planLines`,
   `transactions`, extra statements and cursors to the options. Defaults unchanged, so existing
   tests do not move.
2. **Real test documents.** Add `lock_episodes_big` and, if missing, `workload`, `think_time`,
   `cursor_cache` to `sets` in `internal/report/findings_docs_test.go` (≈ 50) and run
   `go test ./internal/report -update-findings-docs`; they become
   `web/src/lib/data/testdata/findings-<name>.json.gz` (loading pattern:
   `sessionlanes.test.ts:12-15`). Check the size of the lock document before committing; if it is
   over about 1 MB, use `lock_episodes` (7 files; same statement: 194 executions, 176 under 1 ms,
   14 over 100 ms) for the TS tests and keep the big set for the Go tests.
3. **Log axis.** There is no shared log axis outside ECharts. Add `web/src/lib/data/logscale.ts`
   with a test: `logBin(us) = floor(10·log10(us))` (0 for values under 1 µs), `binRange(bin)`,
   `logTicks(minUs, maxUs)` (decades, with 2 and 5 when under two decades are shown, labels through
   the existing duration formatter), `logX(us, minUs, maxUs, width)`. Swarm and Client rhythm use
   it.
4. **Class of a wait for colour.** `roleOfClass` (`components/colors.ts:15`) folds Application
   into `other`, so a row lock wait is "Other waits". Keep that (one mapping for the whole app);
   the views name the largest event in their tooltips and legends (the user's decision, § 10).

Done when: `pnpm test`, `pnpm typecheck`, `go test ./internal/report` pass.

## 5. Package S: Swarm

### S1 Definition

- An **execution** is what the executions list shows: one EXEC and the FETCH calls of the same
  cursor and `execNo` (`derive.ts:96-116`, Go `ExecutionsOn`, `analyze.go:579`). `execNo` is not
  unique across cursors: the identity is (cursor, execNo). PARSE and CLOSE are not part of it, so
  the swarm's elapsed equals the list's `e`.
- **Components** of an execution, in µs: CPU = `c`; one value per wait class = the in-call waits
  (not flagged between) of its calls **and of all their descendant calls** (`e` and `c` include
  the children, `waitEla` does not, so the children's waits must be rolled up through `parent`);
  unaccounted = `e − c − Σ waits`, kept when negative.
- **Largest component** = the largest of CPU, each role (classes folded with `roleOfClass`) and
  unaccounted when positive. Computed in TS from the components, so both sources agree.
- A hard parse is shown as a ring on the dot when the EXEC has `mis` > 0 (the preceding PARSE is
  not part of the execution).

### S2 Engine: `GET /s/{id}/api/exec/swarm?stmt=<id>&limit=` + scope

`analyze.ExecSwarmOn(f Facts, stmt, limit)`: one pass over the calls of the statement and their
descendants and one over their waits, rolled up per (cursor, execNo). `EachExecutionIn` streams in
completion order and skips attached PX slaves: keep that behaviour and sort by start.

```
ExecSwarm {
  total: int            // executions in scope
  step: int             // 1, or k when every k-th by start was kept
  classes: [string]     // wait classes that occur, in the order of the columns of w
  rows: [{ line, cursor, execNo, ctx, startTim, endTim, e, c, r, mis, w: [int] }]
  sumE: int; minE: int; maxE: int      // over all executions, not only the returned ones
}
```

`limit` defaults to 20,000 and is capped at 100,000. Above it, keep every k-th execution by start
**and** the 1,000 slowest, and return `step` = k; the figure then says "1 in k shown, the slowest
1,000 all shown". The existing list cannot be reused: over the engine it is the slowest 5,000 of a
statement (`source.ts:673-684`), a biased sample, and it has no components.

### S3 Data: `web/src/lib/data/swarm.ts` + test

```ts
export interface SwarmDot { i: number; x: number; y: number; r: number; role: Role }
export interface SwarmLayout { dots: SwarmDot[]; overflow: { x: number; n: number }[]; height: number; ticks: LogTick[] }
export function swarmOf(doc: TraceDoc, stmt: ID, scope: Scope): ExecSwarm        // the local twin of S2
export function dominant(row: ExecSwarmRow, classes: string[]): { role: Role; us: number; event?: string }
export function swarmLayout(s: ExecSwarm, o: { width: number; maxHeight: number; r: number }): SwarmLayout
export function swarmStats(s: ExecSwarm): { n; sumE; median; p95; max; tailShare; decades: number[] }
```

Layout is deterministic, no force simulation: x = `logX(e)` snapped to columns one dot wide; dots
in a column stack symmetrically about the centre line in start order; when a column is taller than
`maxHeight` the radius steps down (3, 2, 1.5 px) for the whole figure, and at 1.5 px the surplus
becomes an `overflow` bar with its count written. `tailShare` = share of elapsed in the slowest
5 % (`ceil`). `decades` = executions per decade of elapsed, written under the axis (§ 2: 830 / 6 /
16 / 80), so the two populations are readable without judging dot density.

No rule decides "two populations": the counts per decade and the tail share are written, the
reader judges.

### S4 Component: `web/src/lib/views/Swarm.tsx` + `styles/swarm.css`

- Mounted in the executions section of `StatementDetail.tsx` behind a `List | Swarm` segment
  (persisted in localStorage like `mtkprof.exec.detail`, line 286), and a jump button beside the
  existing ones (lines 108-127).
- Canvas for the dots (redraw on `useThemeTick()`, as `BlockMap.tsx:496`), an SVG overlay for the
  axis, the selection ring and the brush. Hit-testing is a lookup in `SwarmLayout.dots`.
- Header line: executions, median, p95, max, "slowest 5 % hold N %". Legend: the roles present,
  with their execution counts.
- `Distribution | Over time` segment: the second mode plots x = start (the scope's time axis,
  `useAxis`), y = `logX(e)` turned vertical; one clock only (§ 3).
- Click a dot: select that execution (the same selection the list uses, so Binds / Dialogue /
  Replay follow). Shift-click a second: the existing A/B comparison. Drag on the axis: a range
  with its count, sum and share written; `Esc` clears (through `useEscapeChain`).
- Tooltip (pinned on click, not hover-only): elapsed, CPU, the waits by class, the largest event,
  rows, `LineRef` to the EXEC.

### S5 Tests and done-when

Go: `ExecSwarmOn` on `lock_episodes_big` gives § 2's numbers; spill parity; the shared case.
TS: `swarmOf` = the case; layout (no two dots overlap, overflow counted, radius steps); a child's
wait lands on its caller; negative unaccounted kept; `step` > 1 keeps the slowest.
Done when § 2's Swarm table is reproduced in both shells, light and dark, and `bj3vuf8xjj7px`
shows one tight group.

## 6. Package C: Client rhythm

### C1 Definition

- A **gap** is a wait flagged between **and** idle (`waits.flags` values 1 and 2; model
  `Wait.Between`, `Wait.Idle`, `model.go:251-252`). In the fixtures these are all
  `SQL*Net message from client`; other idle between-call events (`PL/SQL lock timer` is in-call,
  `SQL*Net message from dblink` could occur) are kept and named in the legend.
- The **call before the gap** is the last depth-0 call that ends before the wait, by line, in the
  same context. **Do not use the wait's `call`**: a between-call wait is attached to the next call
  on its cursor number (`builder.go:750, 794-818`), often a later CLOSE, and −1 when the number
  was re-parsed.
- Each gap carries: length, end `tim`, context, line, and of the call before it the kind,
  statement and rows (`r`).

### C2 Engine: `GET /s/{id}/api/gaps?top=` + scope

`analyze.GapsOn(f Facts, top)`: per context, merge calls and waits by line
(`FactSource.RowsOfContext`, or `EachCall` + `EachWait` sorted per context), remember the last
depth-0 call.

```
Gaps {
  n: int; us: int                         // all gaps in scope
  cells: [{ bin, kind, rowsBucket, stmt, n, us }]   // sparse; exact over all gaps
  stmts: [int]                            // the 50 statements with the most gap time; others are stmt -1
  top: [{ line, ctx, tim, ela, kind, stmt, r, prevLine }]   // the longest gaps, default 500, max 5,000
}
```

`bin` = `logBin(ela)`. `rowsBucket`: 0 = no rows, 1 = 1, 2 = 2 to 10, 3 = 11 to 100, 4 = 101 to
1,000, 5 = more, −1 = no earlier call. The cells make the histogram exact for any trace size; no
sampling.

### C3 Data: `web/src/lib/data/gaps2.ts` (`gaps.ts` exists and is the Lines view's) + test

```ts
export function gapsOf(doc: TraceDoc, scope: Scope, top: number): Gaps            // local twin
export type GapColour = 'rows' | 'kind' | 'stmt'
export function spectrum(g: Gaps, colour: GapColour): { bins: { bin: number; n: number; us: number; parts: { key: number; n: number; us: number }[] }[]; minBin: number; maxBin: number }
export function gapModes(g: Gaps): { fromBin: number; toBin: number; n: number; us: number; share: number }[]
export function caughtBy(g: Gaps, thinkUs: number): { n: number; us: number }     // gaps at or above the cut
```

`gapModes` is the mock-up's rule (`extract.py` `modes()`): smooth the count histogram 1-2-1, cut
where a valley is under half of the lower neighbouring peak. It only labels the figure ("200 gaps,
1.46 to 3.12 ms, 96.3 %"); nothing else depends on it.

### C4 Component: `web/src/lib/views/ClientGaps.tsx` + `styles/clientgaps.css`

- Mounted in `Sessions.tsx` above `ExperienceList` (line 210), collapsed to its header line when
  there are fewer than 20 gaps.
- SVG. Two aligned rows on one log axis: bar height = time held per bin (the default, because a
  few long pauses outweigh thousands of short ones), and under it the count per bin as a thin
  strip. `Time | Count` swaps which is large.
- Colour: rows of the call before (the default: on a large private trace rows per fetch explained
  the gap length better than the statement did, rank correlation 0.82), or call kind, or
  statement (the 50 of `stmts`, `eventshades`-style ranks, the rest grey).
- The mode labels sit above the peaks with count, range and share of gap time.
- **The think-time cut** is a vertical marker at `thinkUs` (store, line 136). Dragging it calls
  the existing action (line 365), so the experience list and strip recompute. Beside it:
  "N gaps, T at or above the cut". This replaces guessing the cut: in `think_time.trc` the default
  1 s sits inside the pauses.
- Under the figure: the longest gaps (`top`) in a `DataTable`: length, when, the call before
  (kind, rows, `StmtLink`), `LineRef`. The per-statement table of the mock-up is left out (it
  added little).
- Clicking a bin restricts the table to that bin. No global filter is changed.

### C5 Tests and done-when

Go: `GapsOn` on `io_waits.trc` and `think_time.trc` gives § 2; the call before a gap is never the
wait's `call` in those fixtures; a gap with no earlier call gets bucket −1; spill parity; shared
case. TS: `gapsOf` = the case; `gapModes` on both fixtures; `caughtBy` at 1 s = 3 gaps and at
1 ms = 6 on `think_time`.
Done when § 2's table is reproduced in both shells and dragging the cut from 1 s to 100 ms on
`think_time.trc` changes "gaps at or above the cut" from 3 to 6 and the experience list recomputes.

## 7. Package Q: Queue

### Q1 Definition

- An **enqueue wait** is a wait whose event's first parameter is named `name|mode` (the names
  come with the events; classify by parameter name, as the I/O map does, not by an event list:
  `internal/ref/data/event_name_19c.csv` lines 303, 309).
- **Decode.** `type` = the two characters `p1 >>> 24` and `(p1 >>> 16) & 0xff`; `mode` =
  `p1 & 0xffff`. In JS use `>>>` or division: `p1` can exceed 2³¹. For `TX`: the resource is shown
  as `TX usn.slot.wrap` with usn = `p2 >>> 16`, slot = `p2 & 0xffff`, wrap = `p3`. For `TM`: `p2`
  is an object number (resolve with `objText`, `data/objnames.ts`), `p3` 0 or the partition. Any
  other type: `TYPE p2.p3`, with the parameter names from the event in the tooltip. Only TX mode 6
  occurs in the fixtures (others seen in all of testdata: KO, CR, PS, SQ, RO, FB, HW; no TM), so
  TM and a mode-4 TX get synthetic unit cases. There is no existing decoder for 10046 waits
  (`readable.ts:273` prints the mode only); put one in Go and one in TS, tested on the same case.
- A **resource** is (type, p2, p3). A **queue** is a resource with waits of two or more sessions
  that overlap in time. A wait covers `[tim − ela, tim]`.
- Mode names for the legend: 1 null, 2 row share, 3 row exclusive, 4 share, 5 share row
  exclusive, 6 exclusive.

### Q2 Engine: `GET /s/{id}/api/locks/waits?limit=` + scope

`/api/waits` cannot serve this: 1,000 rows at most, no filter by class, and `events=` is the
event filter, which also keeps the other waits of the same calls (`keep.go:61`).

```
LockWaits {
  total: int; us: int; partial: bool
  rows: [{ line, ctx, stmt, call, tim, ela, event, type, mode, id1, id2, obj }]   // by start; limit 20,000, max 200,000
}
```

`partial` when over the limit: then the rows are the longest ones and the figure says so. The
grouping into resources is done in TS for both sources.

### Q3 Data: `web/src/lib/data/lockqueue.ts` + test

```ts
export interface LockResource {
  key: string; label: string; type: string; id1: number; id2: number; obj: number
  waits: LockWait[]                 // by start
  sessions: number; us: number; from: number; to: number; longest: number
  depth: number                     // most waits open at once
  drainUs: number                   // last release − first release of the final group, −1 for one waiter
  inOrder: boolean | null           // released in arrival order (null for one waiter)
}
export function lockWaitsOf(doc: TraceDoc, scope: Scope, limit: number): LockWaits      // local twin
export function lockResources(w: LockWaits, doc: TraceDoc): { clock: number; otherClocks: number; resources: LockResource[] }
export function queueLayout(r: LockResource[], o: { from: number; to: number; width: number; rowH: number }): …
```

Only the clock with the most enqueue waits is drawn; `otherClocks` is written on the figure.

### Q4 Component: `web/src/lib/views/LockQueues.tsx` + `styles/lockqueues.css`

- Mounted in `Timeline.tsx` at line 199 as a third value of `timelineBy` (`store.ts:123`):
  `by statement | by session | by lock`. Today the segment is drawn only for more than one session
  (`manySessions`, `Timeline.tsx:43, 186`): change that so the segment is drawn whenever it has two
  or more values, with `by session` still needing more than one session, `by lock` needing enqueue
  waits (ask the endpoint once; cache per scope) and `by cursor` (§ 8) always there. A
  single-session trace then shows `by statement | by cursor`, plus `by lock` when it has enqueue
  waits. A stored value the trace cannot show falls back to `by statement`. It shares the Minimap, the window bar and the
  experience strip above it. `EventDetail.tsx` gets a "Lock queues" link in its Facts for an
  enqueue event, as it has an I/O map link at line 105 for block I/O.
- The mock-up's overview was sparse (a queue lasts a second in a minute of trace). So the layout
  is a **table with a figure column**, sorted by total wait: resource, mode, sessions, waits,
  total, longest, drain, "in order", and a strip on the shared time axis with one thin bar per
  wait. The row of a queue expands to the **staircase**: its own time range, one bar per waiter
  stacked by arrival, labelled with the session (`sessionLabel`), the statement (`StmtLink`) and
  the wait (`LineRef`), and the releases as ticks with the gaps between them written.
- In the expanded row, the commits and rollbacks of the other sessions in that range
  (`doc.transactions`: `tim`, `context`, `rollback`, `line`) are drawn as ticks on a line above
  the staircase, labelled with their session. **The view does not name a holder**: the trace does
  not record who held the lock, and a commit just before the first release is a candidate, no
  more. The caption says so, and says that the gap between a commit and a release is the lock
  hand-off plus the waiter's wake-up, which the trace cannot separate.
- Colours: one hue per lock type from the role of the event's class; mode as the bar's pattern
  only when more than one mode occurs. Drag on a strip sets the global window, as the lanes do
  (`SessionLanes.tsx:95-120`).
- A trace of one session still gets the table (every resource has one waiter); the staircase and
  the drain columns are then empty and the header says "one session: waits only".

### Q5 Tests and done-when

Go: the decoder; `LockWaitsOn` on `lock_episodes_big` = 123 waits, 36,443,068 µs; spill parity;
shared case. TS: 42 resources, 18 queues, the distribution of § 2, drain 1,286 µs, order; TM and
mode-4 synthetic cases; a `p1` above 2³¹; two clocks.
Done when § 2's Queue table is reproduced in both shells and expanding `TX 9.1.26468` shows ten
bars whose ends lie within the 1,286 µs bound of § 2.

## 8. Package L: Cursor ledger

### L1 Definition

- A **life** is cut by the ledger itself; the model's cursor id is not a life (a CLOSE marks the
  cursor closed but a cached cursor that is used again without a PARSING IN CURSOR section stays
  on the same id). Rule, per **session** and cursor **number** (this said "per context"; a module or action
  change opens a new context in the middle of a life and § 2's numbers need the session: § 11), calls in line order, cursor number 0
  (the synthetic commit, rollback, lob and rpc cursors) and XCTEND left out: a life ends at a
  CLOSE; a new life also starts at a PARSE, and when the statement on the number changes.
- A life carries: statement, context, number, first line, start (`tim − e` of its first call), end
  (`tim` of its CLOSE, or of its last call when never closed), `parse`: 0 none, 1 soft, 2 hard
  (PARSE `mis` > 0), `execMiss` (an EXEC with `mis` > 0), EXEC and FETCH counts, rows, elapsed of
  the PARSE and of the rest, `close`: −1 never, else the CLOSE's `type` (0 hard close, 1 put into
  the session cursor cache, 2 put there replacing another, 3 already cached; `Call.Type`,
  `model.go:227`, meaningful on CLOSE calls only).
- Hard parses are counted on PARSE calls only, as `StmtStats.hardParses` does
  (`stmts_on.go:122`): 19c usually repeats the miss on the first EXEC. The EXEC miss is drawn as
  its own mark because much of the hard-parse cost sits in that EXEC.

### L2 Engine: `GET /s/{id}/api/cursors/lives?stmt=&limit=` + scope

`/api/calls` has no cursor, `mis` or close type and returns the 20,000 longest calls only.

```
CursorLives {
  total: int; partial: bool
  stmts: [{ stmt, lives, noParse, soft, hard, execMiss, close: [int;4], open, parseUs, us }]   // exact, all statements in scope
  rows: [{ stmt, ctx, number, line, start, end, parse, execMiss, execs, fetches, r, parseUs, us, close }]   // by start; limit 50,000, max 200,000
}
```

With `stmt=` only that statement's lives are returned (the inspector's link). Over the limit the
rows are the first by start and `partial` is true; `stmts` stays exact.

### L3 Data: `web/src/lib/data/cursorlives.ts` + test

```ts
export function cursorLivesOf(doc: TraceDoc, scope: Scope, o: { stmt?: ID; limit: number }): CursorLives   // local twin
export function ledgerLanes(l: CursorLives, o: { max: number; order: 'lives' | 'hard' | 'time' }): Lane[]
export function ledgerLayout(lanes: Lane[], o: { from: number; to: number; width: number }): …
```

Lanes: one per statement, the `max` (default 40) with the most lives or hard parses, the rest in
one "N other statements" lane. Within a lane, lives narrower than 2 px merge into a density cell
(count, share hard, share by close type), so 4,768 lives of one session stay readable; the cell
splits as the window narrows. Many statements with one hard-parsed life each (literal SQL) end in
the "other" lane: its cell shows the hard share, and the lane expands to the list.

### L4 Component: `web/src/lib/views/CursorLedger.tsx` + `styles/cursorledger.css`

- Mounted in `Timeline.tsx` as the fourth value of `timelineBy`: `by cursor`, shown for every
  10046 trace including a single session (§ 7 Q4 has the segment's rule). One clock (§ 3);
  for several sessions the lanes are still per statement, and a tooltip names the sessions.
- SVG per lane (canvas if a lane exceeds 5,000 marks). A life: a bar from start to end at low
  contrast; its start cap: hollow for no parse, filled light for soft, filled dark with a tick for
  hard; a small diamond on an EXEC miss; its end cap by close type: square (0 hard close), notch
  (1 / 2 put into the cache), dot (3 already cached), open (never closed). Shapes carry the
  meaning; colour only repeats it.
- Left of each lane: `StmtLink`, lives, and the three parse counts. Right: the closes by type as
  four numbers.
- A summary line: lives, PARSE calls, hard, "no parse call" share, closes by type; and the note
  "no life has more than one execution" when that is true (it is in every fixture).
- Links in: the statement inspector's parse row and the findings `hard-parses`, `parse-per-exec`,
  `hard-closes` (`data/findings.ts:200, 333+`) get "show in cursor ledger", which sets
  `timelineBy` and a statement filter. Click a life: `LineRef` to its first call; drag: the
  window.

### L5 Tests and done-when

Go: `CursorLivesOn` gives § 2's four rows; number re-use across statements; a life never closed;
spill parity; shared case. TS: twin = case; the close sequence 0, 0, 1, 3 of `b1v4pxf9jszu1`;
density cells conserve counts.
Done when § 2's table is reproduced in both shells; `cursor_cache.trc` shows the caps changing
from square to notch to dot along the two 20-life lanes; `pinx_worker_w01.trc` (4,768 lives)
draws without delay and reads as hollow starts and dot ends.

## 9. Package O: Object map (graph and matrix)

Lib only. Both parts ship together. Expect the graph to be small on most traces (the workload set:
4 nodes, 1 join edge) and 86.5 % of that set's plan self time to be on lines that name no object:
the view writes that share on the figure rather than hiding it.

### O1 Definition

- Input: every plan dump in scope: `doc.plans` whose cursor's context is in the scope's files and
  contexts, lines `doc.planLines.slice(p.first, p.first + p.n)`. **The time window is not
  applied** (a dump covers the executions before it); the header says "all plan dumps of the
  selected sessions".
- Self values per line from `rowFlow(lines)` (`data/rowflow.ts:74`): `selfUs`, `selfCr`, `selfPr`,
  `selfPw`, clamped at 0. Dumps are summed, not deduplicated (93 dumps of 57 statements in the
  workload set); the statement count is of distinct statements.
- **Path** of a line from its operation (`extract.py` `path_of`): `full` (TABLE ACCESS … FULL,
  INDEX FAST FULL SCAN, MAT_VIEW ACCESS FULL), `rowid` (TABLE ACCESS BY … ROWID), `iunique`
  (INDEX UNIQUE SCAN), `irange` (INDEX RANGE / SKIP / FULL SCAN), `dml` (LOAD, INSERT, UPDATE,
  DELETE, MERGE), `other`.
- **Object of a line**: `objInfo` / `objParts` (`data/objnames.ts:103-146`: reference bundle, then
  the plan line's name, then `obj# N`). An index folds under its table by evidence from the
  plans, as the mock-up did (`extract.py` lines 28-41): an INDEX line whose parent line is a
  TABLE ACCESS BY … ROWID, UPDATE or DELETE of table T belongs to T (when the plans name several
  tables for one index, the first by name, and the cell's tooltip lists the others); the
  reference bundle, when it names the index's table, wins. An index with neither stays its own
  row. § 2's table is folded this way; the workload set has no bundle. Lines with no object are summed into one "no object" footer row with its
  share of self time, so the reader sees how much of the plan time the matrix does not cover.
- **The partition suffix.** `Builder.Stat` (`builder.go:929-957`) and its TS twin `parseStat`
  (`readable.ts:176-177`) take the last word of the operation as the object, so
  `… T_PART PARTITION: KEY KEY` (an invented name) gives the object `KEY`. Only private traces show it (3,101 lines);
  no committed fixture does. For this view: move the private `splitOp` of `sqlheat.ts:734-747`
  (it strips ` PARTITION: \S+(?: \S+)?$`) into `objnames.ts`, export it, use it here and in SQL
  heat, and unit-test it with single hand-written STAT lines (allowed for single-line tests).
  The two parsers are left as they are (§ 10, the user's decision).

### O2 Data: `web/src/lib/data/objmatrix.ts` + test

```ts
export type Path = 'full' | 'rowid' | 'iunique' | 'irange' | 'dml' | 'other'
export interface ObjCell { stmts: ID[]; lines: number; rows: number; cr: number; pr: number; pw: number; selfUs: number; ops: string[] }
export interface ObjRow { obj: number; name: string; owner: string; kind: 'table' | 'index' | 'other'; children: ObjRow[]; cells: Partial<Record<Path, ObjCell>>; selfUs: number }
export function objMatrix(doc: TraceDoc, scope: Scope): { rows: ObjRow[]; noObject: { lines: number; selfUs: number; share: number; top: { op: string; selfUs: number }[] }; dumps: number; stmts: number; unscopedWindow: boolean }

export interface ObjEdge { a: number; b: number; kind: 'join' | 'feed'; stmts: ID[]; methods: Record<string, number> }   // indexes into nodes
export interface ObjGraph { nodes: { row: ObjRow; x: number; y: number; r: number }[]; edges: ObjEdge[]; hidden: number }
export function objGraph(m: ReturnType<typeof objMatrix>, doc: TraceDoc, o: { max: number; dictionary: boolean }): ObjGraph
```

Graph rules (the mock-up's, `extract.py` lines 52-137):
- **Nodes**: the matrix's top-level rows (tables with their indexes folded in, sequences), the
  `max` (default 24) with the most self time; `hidden` counts the rest. Dictionary objects only
  when asked for.
- **Join edge** between two nodes: in one plan dump, the lowest common ancestor of a line of each
  is a join operation (`NESTED LOOPS`, `HASH JOIN`, `MERGE JOIN`, by prefix). The edge carries the
  distinct statements and the join methods with their counts. Two lines of the same node make no
  edge.
- **Feed edge**: a `SEQUENCE` line under a DML line of table T (walk up to the first DML line with
  an object) is "sequence feeds T", drawn dashed; it is not a join.
- **Layout**: deterministic, no library. A spring layout with a fixed-seed generator (a small
  `mulberry32`, seed 7): 600 steps of repulsion between all nodes, a pull to the centre, and
  springs on the edges (joins twice as stiff as feeds), cooling linearly; then rotate the
  principal axis to horizontal, scale to the box, and mirror so the node with the most self time
  is on the left. The same input gives the same picture. Positions are in the unit square;
  `r` = `sqrt(selfUs)` scaled, with a minimum. Unit-test: stable output, no overlapping nodes for
  up to 24, the largest on the left.

### O3 Component: `web/src/lib/views/ObjectMatrix.tsx` + `styles/objmatrix.css`

- Mounted in `Statements.tsx` behind a `Statements | Objects` segment over the list (persisted in
  localStorage); the inspector pane then shows the selected cell, node or edge.
- **Graph** on top, SVG: a node is a disc sized by self time with a ring whose segments are the
  access paths by self time (the matrix's column colours), labelled with the object name and its
  self time; a join edge's width is its statement count, labelled with the methods ("HASH JOIN
  × 2"); feeds dashed. Selecting a node selects its matrix row and the reverse; selecting an edge
  lists its statements in the inspector with the join line (`StmtLink`, open with Row flow).
  With fewer than two nodes the graph is replaced by one line saying so; with no edges it still
  draws the nodes and says "no joins between these objects in the plan dumps". The caption gives
  the share of plan self time on lines that name no object.
- **Matrix** under it: DOM table, no chart. Rows sorted by self time; dictionary objects (owner SYS, or without a
  bundle a name containing `$`) collapsed into "N dictionary objects" unless asked for. A cell:
  the statement count, rows, and a bar for self time on one scale across the matrix; a full-scan
  cell with many rows from several statements is the signal (6 statements, 400,062 rows on
  MTK_ORDERS).
- Selecting a cell lists its statements in the inspector: `StmtLink`, the plan line's operation,
  rows, cr, self time, and a link that opens the statement with Row flow on that plan.
- The footer row "no object": lines, self time, share, the four largest operations.
- Waits by object are not added: idle waits can carry the obj# of earlier I/O (150 ms on
  MTK_ORDERS in the workload set), and the I/O map and Pivot already answer it.

### O4 Tests and done-when

TS: `objMatrix` on the workload document = § 2's table (with and without folding indexes);
`splitOp` cases; the clamped self values; a statement with two dumps counted once; `objGraph` on
the same document = 4 nodes, 1 join edge, 2 feeds; a synthetic three-table plan (two joins, one
self-join that makes no edge); layout stability.
Done when § 2's Object map table and graph figures are reproduced in both shells, light and dark.

## 10. Decisions taken here, and open ones

Copy the taken ones into `docs/DESIGN.md` when implemented.

Taken:
- **No new tabs.** Each view goes where its question is asked: one statement's executions in the
  inspector, the time-axis lanes in the Timeline, client pauses beside the experiences, objects
  beside the statements.
- **The app's execution, not the mock-up's.** PARSE is not merged into the execution; the hard
  parse is a mark. The swarm's elapsed equals the executions list's.
- **Child waits roll up to the caller** in the Swarm's components, because elapsed and CPU do.
- **Exact histograms on the server** for the gaps; deterministic every-k-th plus the slowest for
  the swarm; first-by-start with exact per-statement totals for the ledger.
- **No holder is named in the Queue**; other sessions' commits are drawn as candidates.
- **No rule calls a distribution bimodal or a queue abnormal.** Counts per decade, tail share,
  depth and drain are written; the reader judges.

Answered by the user (2026-12-30):
- **Graph and matrix together** in the Object map package.
- **The `KEY` object name is fixed on the display side only** (the shared `splitOp`); the parsers,
  golden output and caches are not touched. Exports and the Trace view keep showing `KEY`.
- **Row lock waits stay "Other waits"**: no new colour role for the Application class.
- **No new lab fixture for the Swarm**: the lock set is the acceptance case.

Open (routine: decide from the app's patterns):
- Whether `by lock` and `by cursor` persist per tab like `timelineBy` does today (in memory) or in
  the URL hash (`shell/urlstate.ts` would need a key).
- A swarm row per statement in the Statements list (a sparkline column) once the endpoint exists.
- The limits (20,000 / 50,000 rows) against a real large trace: measure before changing.

## 11. Order, commits, status

Each row is one commit on `main` (engine and UI in the same commit when the UI needs the engine;
built UI and `api.d.ts` included), pushed, with a dated bullet in `docs/HANDOFF.md` under
"Five more views". Run `scripts/ci-local.sh --strict` before the last push. Docs per package:
DESIGN (a section per view), ARCHITECTURE (endpoint table, a paragraph per view, repository
layout), DESKTOP § Views, ROADMAP, the verify recipes, `site/docs.html` (publishing the site is a
separate step: ask).

| # | package | state | commit | notes |
|---|---|---|---|---|
| 1 | G groundwork | done 2026-12-30 | `e2a5084` | `logscale.ts`, `makeDoc` options, four test documents |
| 2 | S Swarm | done 2026-12-31 | `cad4868`, fixes `8f839d7` | the answer carries the figures of all executions (median, p95, tail, decades) and each row its largest wait event; a column that does not fit is a whole bar; the event filter is not applied |
| 3 | C Client rhythm | done 2026-12-31 | `4281d15`, fixes `58afb19` | `Gaps` also carries the events and min/max per cell; the request takes `bin`; gaps of attached PX slaves are left out; the mock-up's per-statement table is not built |
| 4 | Q Queue | done 2026-12-31 | `66136bd`, fixes `0379c10` | every row opens, not only a queue's; a queue is two or more **sessions**; the candidates (commits of non-waiters) are also listed in words; no holder is named |
| 5 | L Cursor ledger | done 2026-12-31 | `edee3ae`, fixes `997a64e` | a life is cut per session and cursor number, not per context (L1); marks merge by room (a 16 px slot), not under 2 px |
| 6 | O Object map | done 2026-12-31 | `c7bd94c`, fixes `997abfd` | index folding by plan evidence only (the bundle has no index → table relation); a second dictionary rule (recursive SQL parsed by SYS); *Row flow* shows the asked dump whatever the window leaves |

Merged in `f8a615e` (56 session routes; the time window is whole µs in the store, so a document and the engine
select the same rows) and `aeea777` (built UI). Each package was built by one agent in its own worktree, read by
an independent reviewer, and its findings fixed in the second commit of its row; what was declined is in
`docs/HANDOFF.md` § Five more views.

Swarm first (the strongest picture), then Client rhythm (it improves the experiences' cut), then
the two Timeline modes, then the Object map (no engine work, the least new information). The packages
after G are independent: any can be dropped or reordered.

## 12. Seen on the way (not part of this plan)

- A between-call wait's `call` is the next call on its cursor number, not the call the client was
  answered by (§ 6). Views that show "the call a gap belongs to" should be checked for it.
- Idle `PL/SQL lock timer` waits carry the obj# of earlier I/O.
- `owner` on plan lines and `object_name` on waits are empty in `mtkprof export` without a
  reference bundle.
- ARCHITECTURE § Persistent index cache said `CacheIndexFormat` 5; the code says 15 (corrected 2026-12-31).
- The assistant's view lists do not name the I/O map.

## 13. Later

A whole-trace swarm (one lane per
statement); a queue view fed by a holder's own trace (matching commits to releases was tried in
an earlier round and dropped: no null to test it against); ledger lanes grouped by literal-SQL family.
