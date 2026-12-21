# The parallel execution trace (`_px_trace`, 19c)

What a session writes with `alter session set "_px_trace" = high, all` (or `"_px_trace" = 'compilation','execution',
'messaging'`), verified on the dbmint lab (19.27, single instance, 2 CPUs). Line numbers are those of the fixtures in
`testdata/diag/19c/px_trace_*.trc`; they are made by `testdata/gen/run_gen.sh px_trace`. `internal/diag/px.go` reads it.

`_px_trace` is a hidden parameter: Oracle documents it only in support notes, and its text changes between releases.
Set it for one session, on advice of Oracle Support in production.

## Lines

```
2026-12-21 11:11:25.077*:PX_Messaging:kxfp.c@12362:kxfpgsg(): 	threads reduced from 16 to 8 due to not enough slaves
reason_code = 354, reason: DOP downgrade due to insufficient number of processes
```

- Header: time to the millisecond, `*`, component (`PX_Granule`, `PX_Messaging`, `PX_Scheduler`, `PX_Control`,
  `PX_Queuing`, `PX_Blackbox`, ...), C file and line, function with an optional argument (`(begin)`, `(end)`), message.
  The message can be empty and stand on the following lines, usually indented by a tab.
- **It is a stream, not a dump.** With event 10046 on, 10046 records stand between the lines, and a separator can cut a
  message in two (`px_trace_10046`). There is no end line. tkprof ignores the lines.
- The coordinator writes to its session's trace file, each parallel execution server to its own.

## A statement in the coordinator's file

| What | Line | Fixture |
|---|---|---|
| queueing | `Statement is queuable? NO` (or `YES`) | downgrade:41 |
| start | `qerpxStart(): start parallelizer pxid:1 rwsrid:1` | downgrade:42 |
| statement, plan facts | `Starting SQL statement dump` ... `END SQL Statement Dump`: user, module, action, sql_id, text, `dop_reason`, `dop` | downgrade:44-138 |
| the instance's limits | under `mxslv` / `tgsl`: `parallel_max_servers`, `parallel_servers_target` | downgrade |
| object | name, objn, extents, blocks | downgrade:155 |
| degree asked | `threads requested = 16 (from kxfrComputeThread())` | downgrade:253 |
| servers found | `got 8 servers (sync), errors=0x0 returning` | downgrade:677 |
| reduction | `threads reduced from 16 to 8 due to not enough slaves`, then `reason_code = 354, reason: ...` | downgrade:678 |
| servers | `Acquired 8 slaves on 1 instances ... #set=2 qser=...`, then `P00W set 1 inst 1 spid 810653` | downgrade:848 |
| degree obtained | `actual num slaves alloc'd = 4` (per set); `DOP downgraded to 4(reason_code = 354)` | downgrade:5909, 5943 |
| granules made | `gg:... nbgra:`, with the blocks in `dist:... size:` | downgrade |
| granule given | with the execute message (`Sending execute to tqid:D slvno:S`, `sz:`) or on request (`gnum: slvno:`, `sz:`) | downgrade |
| a server reports | `<-- granule`, `ready`, `started`, `input`, `done` with `pxid: dfo: slv:` | downgrade:6246 |
| release | `Release Slave ... server=1.39 pname=P013`; `all slaves released qser=...`; message statistics | downgrade |

Details that a reader has to know:

- **The statement is printed at every execution, but not for a second parallelizer of the same statement**
  (`px_trace_trees`: pxid 2 starts, and pxid 1 runs inside it).
- **The plan hash is printed as a signed number** with its hexadecimal value in brackets: read that one.
- **A reduction can come twice**, once per server set: 16 to 8 for the first set, 8 to 0 for the second. The 8 servers are then
  split into two sets of 4 (`rebalancing`), so the degree is 4.
- **No server at all**: `serial - no slave alloc'd for 1st server set`, `DOP downgraded to 0`. `all slaves released` comes *before*
  these lines (`px_trace_serial`:512, 522, 533).
- **Refused** (`parallel_min_percent`): `DOP trace -- num slaves alloc'd < min required (got 4, min=80% of 16 slaves, ...)`. The
  statement fails with ORA-12827; the trace does not print the error.
- **The time in the statement queue is not printed.** It is the gap between `Statement is queuable? YES` and the start of the
  parallelizer (5,306 ms in `px_trace_queue`).
- **`ready` is not the end of a scan.** A server whose DFO has to wait for its consumer reports it before it gets any granule
  (`px_trace_join`); `done` is its end. A DFO that only consumes rows reports `done` rarely, as the coordinator stops first.

## The PX Blackbox

`Begin of PX Blackbox (sql id: ...)` ... `End of PX Blackbox` between rules of `=`: a buffer in memory with the last trace lines,
printed when the servers are released. **It repeats lines that are printed above it**, so a count over the file counts them twice;
in a server's file it also holds lines of earlier statements. mtkprof leaves it out, except that a server's file names its
coordinator (`QC inst=1 spid=...`) only there.

## What the trace does not say

It shows the work of **scans**: how many granules and blocks each server got. It does not say how many rows a server that joins, sorts
or aggregates received, nor the time each one worked. For skew there: `V$PQ_TQSTAT` right after the statement, or event 10046 in the
servers' traces.

## Checked

For every run that ended, the granules handed out equal the granules made, and their blocks equal those of the scanned objects
(`TestPXRuns`: 11 of 11). The file of server P010 gives the same 12 granules and 1,619 blocks as its row in the coordinator's file
(`TestPXServerFile`).

## Not verified

RAC (servers on several instances), block-range against partition granules of other gtypes, In-Memory affinity, Auto DOP's own lines,
a downgrade by the resource manager or by a user profile (other reason codes), releases other than 19c. The reason is always shown
in Oracle's own words, so an unknown code is still readable.
