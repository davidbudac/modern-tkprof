# Round 5 acceptance numbers

Exports: the CSVs already in `/private/tmp/claude-501/-Users-davidbudac-claude-projects-modern-tkprof/eb8f5bf3-cdbc-407f-97e4-aa1bd1d7398e/scratchpad/r5/<name>` (not regenerated, `make build` not run). All `tim` in µs.

## Part 1: Swarm, app definition

Script: `/Users/davidbudac/claude_projects/modern-tkprof/docs/viz-concepts/round5/2-swarm/acceptance.py <export dir>` (rules in its docstring): EXEC+FETCH keyed (contexts.process, cursor_id, exec_no; cursor_id is already unique across the export, so process is only a safeguard: the workload set has 20 traces but 12 distinct process values), e/c inclusive, waits with between_calls=0 of the calls and all descendants, by wait class (in-call `PL/SQL lock timer` and `PX Deq` are class Idle). median = mean of the two middle values (internal/analyze/findings.go median()); p95 = nearest rank (web/src/lib/data/iostats.ts quantile()).
Check: waits.csv sums by between_calls=0 / =1 equal calls.wait_ela_us / idle_ela_us for every call (lockbig, workload, io_waits, think_time). Every group has exactly one EXEC, no FETCH-only group, no EXEC/FETCH with exec_no 0.

### lockbig (testdata/sets/lock_episodes_big)

executions 5633; statements with executions 41; statements with >= 20: 4; most executions of one statement 1859; fetch-only groups 0; negative unaccounted 2276 (most negative -5982 us); orphan EXEC/FETCH rows 0

Times in us.

| sql_id | SQL (first 50) | depth | execs | total e | min | median | p95 | max | slowest 5 %: n, share | e < 1 ms | e >= 100 ms | dominant component | neg. unacc. |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| d9hwy62gq06du | `UPDATE MTK_HOT SET N = N + 1 WHERE ID = :B1` | recursive (depth 1) | 932 | 36514970 | 28 | 43 | 298706 | 1163517 | 47, 79.6% | 830 | 80 | CPU 827, Application 100, unaccounted 4, User I/O 1 | 123 |
| bj3vuf8xjj7px | `COMMIT WRITE IMMEDIATE WAIT` | recursive (depth 1) | 1859 | 7160203 | 1360 | 3487 | 7279 | 15437 | 93, 11.8% | 0 | 0 | Commit 1859 | 1466 |
| b4n2a98cqgj12 | `SELECT NAME FROM MTK_CUST WHERE ID = MOD(:B2 * 37 ` | recursive (depth 1) | 1835 | 86606 | 21 | 32 | 96 | 1054 | 92, 15.8% | 1834 | 0 | CPU 1825, unaccounted 10 | 608 |
| a9gftaq4r4357 | `UPDATE MTK_HOT SET N = N + 1 WHERE ID = 100 + :B1` | recursive (depth 1) | 927 | 48460 | 28 | 41 | 85 | 1620 | 47, 19.8% | 925 | 0 | CPU 921, unaccounted 5, User I/O 1 | 60 |

| sql_id | empty gap | sparse gap (<= 2 % inside) |
|---|---|---|
| d9hwy62gq06du | 0.37 dec, 1328..3106 us, 832 below / 100 above | 2.33 dec, 123..26196 us, 821 below / 94 above, 17 inside |
| bj3vuf8xjj7px | 0.00 dec, 2798..2830 us, 571 below / 1288 above | 0.04 dec, 4901..5383 us, 1574 below / 248 above, 37 inside |
| b4n2a98cqgj12 | 0.02 dec, 26..27 us, 206 below / 1629 above | 0.06 dec, 47..54 us, 1266 below / 533 above, 36 inside |
| a9gftaq4r4357 | 0.01 dec, 35..36 us, 122 below / 805 above | 0.03 dec, 60..64 us, 801 below / 108 above, 18 inside |

### workload (testdata/sets/workload)

executions 336; statements with executions 80; statements with >= 20: 7; most executions of one statement 55; fetch-only groups 0; negative unaccounted 63 (most negative -3463 us); orphan EXEC/FETCH rows 20

Times in us.

| sql_id | SQL (first 50) | depth | execs | total e | min | median | p95 | max | slowest 5 %: n, share | e < 1 ms | e >= 100 ms | dominant component | neg. unacc. |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| a4r2fwpb5gmr0 | `INSERT INTO MTK_ORDERS (ID, CUST_ID, ORDER_DATE, A` | recursive (depth 1) | 25 | 52423 | 282 | 359 | 567 | 43773 | 2, 84.6% | 24 | 0 | CPU 22, unaccounted 3 | 4 |
| 7jf4xk7vfxp28 | `INSERT INTO MTK_AUDIT (ID, TABLE_NAME, ROW_ID, CUS` | recursive (depth 2) | 25 | 29856 | 159 | 200 | 426 | 24884 | 2, 84.8% | 24 | 0 | CPU 22, unaccounted 3 | 4 |
| fzssn8wa0z0af | `SELECT ID, AMOUNT, STATUS FROM MTK_ORDERS WHERE CU` | recursive (depth 1) | 25 | 3889 | 83 | 117 | 156 | 1084 | 2, 31.9% | 24 | 0 | CPU 16, unaccounted 9 | 5 |
| 5zdrtngrc21tb | `SELECT NVL(MAX(AMOUNT), 0) FROM MTK_CUST WHERE ID ` | recursive (depth 1,3) | 55 | 2638 | 28 | 40 | 77 | 448 | 3, 23.2% | 55 | 0 | CPU 49, unaccounted 6 | 7 |
| bbsmfmjq4zc0s | `UPDATE MTK_ORDERS SET STATUS = 'WLX' WHERE ID = :B` | recursive (depth 1) | 25 | 2335 | 40 | 48 | 72 | 1164 | 2, 52.9% | 24 | 0 | CPU 22, unaccounted 3 | 0 |
| 4wxkvdpnfytjf | `SELECT COUNT(*) FROM MTK_ORDERS WHERE CUST_ID = :B` | recursive (depth 1) | 30 | 1848 | 28 | 30 | 76 | 778 | 2, 46.2% | 30 | 0 | CPU 29, unaccounted 1 | 2 |
| 8ggw94h7mvxd7 | `COMMIT` | recursive (depth 1) | 25 | 1286 | 27 | 35 | 146 | 176 | 2, 25.0% | 25 | 0 | CPU 22, unaccounted 3 | 1 |

| sql_id | empty gap | sparse gap (<= 2 % inside) |
|---|---|---|
| a4r2fwpb5gmr0 | 0.03 dec, 292..310 us, 6 below / 19 above | 0.03 dec, 292..310 us, 6 below / 19 above |
| 7jf4xk7vfxp28 | 0.03 dec, 165..175 us, 5 below / 20 above | 0.03 dec, 165..175 us, 5 below / 20 above |
| fzssn8wa0z0af | 0.04 dec, 98..107 us, 7 below / 18 above | 0.04 dec, 98..107 us, 7 below / 18 above |
| 5zdrtngrc21tb | 0.08 dec, 54..65 us, 49 below / 6 above | 0.13 dec, 48..65 us, 48 below / 6 above, 1 inside |
| bbsmfmjq4zc0s | 0.03 dec, 49..53 us, 20 below / 5 above | 0.03 dec, 49..53 us, 20 below / 5 above |
| 4wxkvdpnfytjf | 0.06 dec, 34..39 us, 21 below / 9 above | 0.06 dec, 34..39 us, 21 below / 9 above |
| 8ggw94h7mvxd7 | 0.12 dec, 40..53 us, 20 below / 5 above | 0.12 dec, 40..53 us, 20 below / 5 above |

### Which statement shows what

**FLAG: no statement with 20 or more executions is top-level (depth 0) in lockbig or workload.** All are recursive (called from PL/SQL). A headline restricted to top-level statements would be empty on both sets.

Both (a) and (b): `d9hwy62gq06du`, `UPDATE MTK_HOT SET N = N + 1 WHERE ID = :B1`, lockbig, depth 1, 932 executions.

| Evidence | Value |
|---|---|
| e < 1 ms | 830 |
| 1 ms <= e < 10 ms | 6 |
| 10 ms <= e < 100 ms | 16 |
| e >= 100 ms | 80 |
| widest interval holding <= 2 % of executions | 123..26196 µs, 2.33 decades, 17 inside (1.8 %) |
| widest completely empty interval (>= 10 % each side) | only 0.37 decades (1328..3106 µs) |
| slowest 5 % (47 executions) | 79.6 % of 36.515 s |
| dominant component | CPU 827, Application 100, unaccounted 4, User I/O 1 |

So (a) holds as "few executions in a decade" (6 between 1 and 10 ms), not as an empty decade.

**Other fixtures that also show two populations** (scan of every `testdata/traces/{19c,21c,23ai}/*.trc(.gz)` and every set, at least 5 executions each side, window >= 1 decade holding <= 2 %; script `/private/tmp/claude-501/-Users-davidbudac-claude-projects-modern-tkprof/eb8f5bf3-cdbc-407f-97e4-aa1bd1d7398e/scratchpad/r5/scan2.py`, scratchpad only):

| fixture | statement | execs | <1 ms / 1-10 / 10-100 / >=100 ms | slowest 5 % share | widest sparse window |
|---|---|---|---|---|---|
| lockbig | d9hwy62gq06du | 932 | 830 / 6 / 16 / 80 | 79.6 % | 2.67 dec, 149..70207 µs, 826 below, 88 above, 18 inside |
| set lock_episodes | d9hwy62gq06du | 194 | 176 / 2 / 2 / 14 | 86.5 % | 2.16 dec, 445..64990 µs, 176 below, 15 above, 3 inside |
| 19c pinx_worker* (6 traces) | 8ggw94h7mvxd7 COMMIT, depth 2 | about 1190 | nearly all < 1 ms | 29..43 % (no long tail) | 1.1..1.3 dec, 38..880 µs region, only 23 above |

(The floor here is 5 executions a side, unlike the script's max(5, 10 %) printed above, which hides small slow populations; hence lockbig reads 2.33 dec there and 2.67 here.) lockbig is the best choice: most executions on the slow side (88 to 94) and a long tail too. set lock_episodes is a good smaller second fixture, with the higher tail share.
Tail share > 50 % without two populations of 5 or more: 2sxqgx5hx76qr (set lock_episodes, 86.2 %), the workload inserts (85 %), 21c plsql_recursive audit insert (74 %), 19c pinx_worker c1a8kv5yb4741 (71 %); each has at most a few slow executions. Best depth-0 tail: cursor_cache `b1v4pxf9jszu1` (20 execs; 23ai 68 %, 19c 48 %).

### Executions and the 5000 limit

| set | total executions | most of one statement |
|---|---|---|
| lockbig | 5633 | 1859 (COMMIT WRITE IMMEDIATE WAIT) |
| workload | 336 | 55 |
| largest found in any committed fixture | | 1980 (set lock_episodes_big_ctl); 19c pinx_worker traces about 1200 |

`slice.MaxExecutions = 5000` (internal/slice/slice.go:63, :736) is the maximum `limit` of one page of one statement's executions (default 1000, with offset). No committed statement reaches 5000; lockbig's total exceeds it, its largest statement does not. The default page of 1000 is exceeded (COMMIT 1859, the SELECT 1835).

### Dominant component under the app's colour roles

The app folds wait classes into roles (web/src/lib/components/colors.ts roleOfClass): `Application` displays as "Other waits". Folding classes into roles before choosing the maximum changes no execution's dominant component in either set. lockbig: CPU 3633, Commit 1859, Other waits 100, unaccounted 28, Idle 11, User I/O 2. workload: CPU 256, unaccounted 51, Idle 21, User I/O 4, Concurrency 3, Other waits 1. d9hwy62gq06du: CPU 827, Other waits 100, unaccounted 4, User I/O 1.

## Part 2: the other four mock-ups

Each `extract.py` was copied to `/private/tmp/claude-501/-Users-davidbudac-claude-projects-modern-tkprof/eb8f5bf3-cdbc-407f-97e4-aa1bd1d7398e/scratchpad/r5/acc/<n>/` and re-run; **all four data.json are equal (json compare) to the committed ones**. Extra numbers: `/private/tmp/claude-501/-Users-davidbudac-claude-projects-modern-tkprof/eb8f5bf3-cdbc-407f-97e4-aa1bd1d7398e/scratchpad/r5/acc/extra.py`, `/private/tmp/claude-501/-Users-davidbudac-claude-projects-modern-tkprof/eb8f5bf3-cdbc-407f-97e4-aa1bd1d7398e/scratchpad/r5/acc/extra2.py` (scratchpad only, will be wiped with it).

### 1 Queue (lockbig; waits.csv, calls.csv, contexts.csv)

| Number | Value | Rule |
|---|---|---|
| enqueue waits, total | 123, 36.443068 s | event = `enq: TX - row lock contention`; it is the only `enq:` event in the export |
| class, placement | Application; all in-call, in EXEC calls at depth 1; obj 184928 | waits.csv |
| key decode | p1: `chr(p1>>24)+chr(p1>>16 & 255)`, mode = `p1 & 0xffff`; resource = (p2, p3), shown `TX {p2>>16}.{p2&0xffff}.{p3}` (usn.slot.sequence) | extract.py p1dec; events.csv p-names |
| lock modes | only TX mode 6 (p1 = 1415053318 on all 123) | |
| resources | 42 | distinct (p2,p3) |
| with >= 2 waiters | 18 (24 single) | waiters = distinct sessions on the resource |
| waiters per resource (count of resources) | 1:24, 2:3, 3:4, 5:2, 6:2, 7:1, 8:3, 9:2, 10:1 | |
| longest single wait | 1163376 µs, TX 5.32.25930, session w2, tim 79229360359..79230523735 | max ela_us |
| "drains within 1.29 ms" | max 1286 µs (TX 4.7.22193) over all 18 queues | last wait end minus first wait end (`relspread`; the script prints it for the top 3 only, checked here for all 18) |
| other measure, not the README one | up to 1350 µs from the holder's commit to the last release (`lasttail`) | XCTEND tim |
| gaps between successive releases, top 3 | 63..317 µs; release order = arrival order | |

Top three by waiters (ties broken by total wait):

| resource | waiters | waits | total wait µs | first wait start tim | last wait end tim |
|---|---|---|---|---|---|
| TX 9.1.26468 | 10 | 10 | 3305916 | 79246880437 | 79247331796 |
| TX 5.32.25930 | 9 | 9 | 7525564 | 79229360359 | 79230524825 |
| TX 4.7.22193 | 9 | 9 | 4745848 | 79216836451 | 79217727848 |

Top three by total wait:

| resource | waiters | waits | total wait µs | first wait start tim | last wait end tim |
|---|---|---|---|---|---|
| TX 5.32.25930 | 9 | 9 | 7525564 | 79229360359 | 79230524825 |
| TX 10.26.21562 | 8 | 8 | 5339208 | 79251853129 | 79252823390 |
| TX 4.7.22193 | 9 | 9 | 4745848 | 79216836451 | 79217727848 |

t0 for relative times in the mock-up = min waits.tim = 79196405903.

**One clock:** yes in practice. 11 processes; `wall_us - tim` over all waits of all files lies within a 703 µs band (1797442033673831..1797442033674534), and each single file already varies by 240..700 µs inside it. So order events by `tim`, not `wall_us` (release gaps are 63..317 µs).

### 3 Client rhythm (io_waits, think_time; waits.csv, calls.csv)

Gap = `SQL*Net message from client` with between_calls=1 (that is every such wait in both). "Previous call" = last depth-0 call by `line` before the wait. Bin = floor(10*log10(µs)). Modes = histogram smoothed 1-2-1, cut where the valley between two peaks is below half the lower peak (extract.py modes()).

| fixture | gaps | total µs | depth-0 call time µs |
|---|---|---|---|
| io_waits | 328 | 318664 | 6127259 |
| think_time | 26 | 10023212 | 98859 |

| fixture | bins (µs range) | n | min..max µs | median µs | time µs | share of gap time | median rows of prev call |
|---|---|---|---|---|---|---|---|
| io_waits | 17..25 (50..398) | 128 | 59..339 | 71 | 11800 | 3.7 % | 15 |
| io_waits | 31..34 (1259..3162) | 200 | 1457..3120 | 1516.5 | 306864 | 96.3 % | 500 |
| think_time | 20..27 (100..631) | 20 | 120..542 | 176.5 | 4578 | 0.05 % | 1 |
| think_time | 53..57 (0.2..0.63 s) | 3 | 202832..503306 | 303574 | 1009712 | 10.1 % | 1 |
| think_time | 63..66 (2..5 s) | 3 | 2003112..4003074 | 3002736 | 9008922 | 89.9 % | 4 |

"200 gaps at 1.52 ms" is the mode median (the single fullest bin, 1259..1585 µs, holds 185 gaps, 87.9 %).

think_time gaps >= 500 µs:

| µs | wait line | previous call, rows | previous statement |
|---|---|---|---|
| 4003074 | 308 | FETCH, 5 | think_report |
| 3002736 | 121 | FETCH, 0 | think_search_orders |
| 2003112 | 180 | FETCH, 4 | think_open_orders |
| 503306 | 507 | EXEC, 1 | insert into mtk_orders |
| 303574 | 93 | FETCH, 5 | think_search |
| 202832 | 155 | FETCH, 0 | think_open_cust |
| 542 | 587 | EXEC, 0 | commit |

A 1 s cut catches 3 of the 6 pauses; any threshold above 542 µs and up to 202832 µs catches exactly the 6 (the list has 7 because it starts at 500).

io_waits: 316 gaps follow a FETCH (11 follow an EXEC, 1 has no previous call). Main mode: all 200 follow a FETCH of 500 rows (all statement 52nzchs09dgn1). Short mode: 116 of 128 follow a FETCH (rows 15: 100, 1: 8, 0: 5, 4: 3).

| fixture | previous call differs from waits.call_id | call_id = next depth-0 call by line | call_id kinds |
|---|---|---|---|
| io_waits | 327 of 327 with a previous call (100 %) | 328 of 328 | FETCH 308, CLOSE 20 |
| think_time | 25 of 25 (100 %) | 26 of 26 | CLOSE 17, FETCH 9 |

README claims from a large private trace (37 %, rank correlation 0.82): not checkable on committed fixtures.

### 4 Object map (workload; plan_lines.csv, waits.csv)

Self time = time_us minus direct children's, clamped at 0 per line. Access bucket (extract.py path_of): full, rowid, iunique, irange, dml (LOAD/UPDATE/DELETE/INSERT/MERGE), other. cr = own cr (line minus children), clamped at 0 per cell. statements = distinct statement_id.

What the mock-up draws (template.html, matrix): application objects only, one row per table or sequence with its indexes as child rows, cells = the object's own lines per bucket. Per application table with indexes folded in (data.json `nodes[].total`):

| object | bucket | statements | rows | cr | self µs |
|---|---|---|---|---|---|
| MTK_ORDERS | dml (DELETE, LOAD, UPDATE) | 3 | 1 | 54 | 30382 |
| MTK_ORDERS | full | 6 | 400062 | 3435 | 24500 |
| MTK_ORDERS | rowid | 23 | 259 | 259 | 645 |
| MTK_ORDERS | irange | 24 | 266 | 14 | 176 |
| MTK_ORDERS | iunique | 1 | 1 | 2 | 15 |
| MTK_AUDIT | dml (LOAD) | 1 | 0 | 32 | 10874 |
| MTK_CUST | full | 1 | 20000 | 1212 | 5680 |
| MTK_CUST | iunique | 1 | 2 | 4 | 28 |
| MTK_CUST | irange | 2 | 43 | 5 | 22 |
| MTK_CUST | rowid | 2 | 42 | 4 | 20 |
| MTK_SEQ | other (SEQUENCE) | 2 | 2 | 3 | 2041 |

All objects, object x bucket, top 10 by self time, raw names (indexes not folded), dictionary included; 50 cells in all:

| object | bucket | statements | rows | cr | self µs |
|---|---|---|---|---|---|
| MTK_ORDERS | dml | 3 | 1 | 54 | 30382 |
| MTK_ORDERS | full | 6 | 400062 | 3435 | 24500 |
| MTK_AUDIT | dml | 1 | 0 | 32 | 10874 |
| MTK_CUST | full | 1 | 20000 | 1212 | 5680 |
| MTK_SEQ | other | 2 | 2 | 3 | 2041 |
| I_EXP_HEAD$ | iunique | 1 | 2 | 4 | 1515 |
| I_PROCEDUREJAVA$ | irange | 2 | 0 | 2 | 1514 |
| I_PROCEDUREINFO1 | irange | 1 | 1 | 3 | 1031 |
| MTK_ORDERS | rowid | 23 | 259 | 259 | 645 |
| COL_GROUP_USAGE$ | dml | 1 | 0 | 1 | 460 |

By raw operation string, top 10 (56 cells):

| object | operation | statements | rows | cr | self µs |
|---|---|---|---|---|---|
| MTK_ORDERS | LOAD TABLE CONVENTIONAL | 1 | 1 | 53 | 29173 |
| MTK_ORDERS | TABLE ACCESS FULL | 6 | 400062 | 3435 | 24500 |
| MTK_AUDIT | LOAD TABLE CONVENTIONAL | 1 | 0 | 32 | 10874 |
| MTK_CUST | TABLE ACCESS FULL | 1 | 20000 | 1212 | 5680 |
| MTK_SEQ | SEQUENCE | 2 | 2 | 3 | 2041 |
| I_EXP_HEAD$ | INDEX UNIQUE SCAN | 1 | 2 | 4 | 1515 |
| I_PROCEDUREJAVA$ | INDEX RANGE SCAN (MIN/MAX) | 1 | 0 | 1 | 1511 |
| MTK_ORDERS | DELETE | 1 | 0 | 1 | 1198 |
| I_PROCEDUREINFO1 | INDEX RANGE SCAN DESCENDING | 1 | 1 | 3 | 1031 |
| MTK_ORDERS | TABLE ACCESS BY INDEX ROWID BATCHED | 23 | 259 | 259 | 645 |

| Number | Value |
|---|---|
| distinct object names | 44 (application: MTK_ORDERS, MTK_CUST, MTK_AUDIT, MTK_SEQ plus 3 MTK indexes; dictionary: 37, of which 18 tables and 2 loose indexes) |
| application nodes after folding indexes | 3 tables + 1 sequence; 1 join edge (MTK_CUST - MTK_ORDERS, statements 31 and 84); 2 sequence feeds |
| plan lines | 479, of which 301 name no object |
| plan self time | 604841 µs; on lines naming no object 523268 µs = 86.5 % (README "87 %": rounds, confirmed) |
| largest no-object operations µs | PX COORDINATOR 127603, HASH GROUP BY 126037, PX BLOCK ITERATOR 106588, BUFFER SORT 55059 |
| plan dumps | 93 plan_id for 57 statements (58 statement+plan_hash). Dumps are not deduplicated: rows, cr and self time are summed over all plan_id |
| full scans of MTK_ORDERS | 6 statements, 400062 rows (100003, 100003, 100002, 100002, 27, 25) |
| artefact names | none in workload, and no `KEY` in any committed fixture export. The README's `KEY` observation is not reproducible here |
| stale obj# | idle waits carry 150043 µs on MTK_ORDERS (excluded from object waits) |
| empty columns | plan_lines.owner, waits.object_name |

Dictionary = name contains `$` or starts `I_` (owner is empty), so IM_DOMAIN_UK and PK_COL_GROUP_USAGE$ follow that name test only.

### 5 Cursor ledger (calls.csv, cursors.csv, contexts.csv)

Life rule: calls (XCTEND excluded) in call_id order on one cursor_number; a life ends at CLOSE; a new life also starts at a PARSE or when statement_id changes on that handle. workload = the module `mtk_wl_orders` session only (one process, 22604). Counts below are over the full trace, not the mock-up's window (data.json `lives` holds only the first 400 calls for long traces, and for workload only statements run twice or more).

| fixture | calls | lives | with PARSE | PARSE calls, hard (mis>0) | EXEC with mis>0 | close 0 / 1 / 2 / 3 | never closed | EXEC-less lives | max EXEC in a life | statement with most lives |
|---|---|---|---|---|---|---|---|---|---|---|
| cursor_cache | 219 | 46 | 45 | 45, 3 | 3 | 8 / 3 / 0 / 34 | 1 (06nvwn223659v) | 1 | 1 | b1v4pxf9jszu1 and cj8rvwsf0srvp, 20 each |
| plan_change | 95 | 26 | 25 | 25, 12 | 10 | 16 / 5 / 0 / 4 | 1 (06nvwn223659v) | 1 | 1 | 70qh8zxg4kk69, 10 |
| pinx_worker_w01 | 13156 | 4768 | 32 | 32, 5 | 5 | 0 / 0 / 0 / 4768 | 0 | 0 | 1 | 8ggw94h7mvxd7 (COMMIT), 1195 |
| workload, orders session | 514 | 182 | 35 | 35, 30 | 24 | 21 / 2 / 0 / 158 | 1 (06nvwn223659v) | 2 | 1 | fzssn8wa0z0af, a4r2fwpb5gmr0, 7jf4xk7vfxp28, 25 each (with 5zdrtngrc21tb, bbsmfmjq4zc0s, 8ggw94h7mvxd7) |
| workload, whole set (extra; 12 distinct processes) | | 343 | 130 | 130, 75 | 32 | 50 / 36 / 0 / 253 | 4 | | 1 | 5zdrtngrc21tb, 55 |

No life has an EXEC miss without a hard PARSE (execMissNoParse 0). The b1v4 and cj8 close sequence in cursor_cache is 0, 0, 1, then 3 (README confirmed).

## README check

| README figure | Result |
|---|---|
| Queue: 123 waits, 36.4 s, 42 resources, 18 queues, drain <= 1.29 ms | confirmed |
| Swarm: cgnsmq2n9mbub 30 / 51, inserts 61..69 % | not checkable (testdata/big, not read) |
| Rhythm: 200 gaps at 1.52 ms = 96 %; think_time 3 of 6; 542 µs..203 ms | confirmed (think_time.trc) |
| Rhythm: correlation 0.82 | not checkable (private trace) |
| Object map: 3 tables, 1 join edge, 87 %, 6 statements, 400,062 rows | confirmed (plus 1 sequence node) |
| Ledger: closes 0,0,1,3; no life with more than one EXEC | confirmed |
| Observed: `KEY` object_name | not reproducible on committed fixtures |
