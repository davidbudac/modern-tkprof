# Demo: hundreds of small traces, then one huge one

Two real traces from the lab (dbmint, Oracle 19.27, PDB1), made for showing mtkprof to people. Both are generated, not
committed: they live in `testdata/big/demo/` (gitignored). Measured 2026-12-07 on the Linux workstation (16 cores, 78 GB)
unless noted.

## Make them

```
# in the VM (see the dbmint-oracle-test skill): copy testdata/gen to ~/mtk_gen first
./run_gen.sh demo_pool      # 300 short sessions -> out/demo/pool/*.trc, out/demo/pool_merged.trc (trcsess) + tkprof
./run_gen.sh demo_batch     # one session, 4.6 M iterations -> out/demo/batch.trc (2.35 GB) + tkprof (timed)

# on the workstation
mtkprof fetch oracle@dbmint:2200 /home/oracle/mtk_gen/out/demo/batch.trc -o testdata/big/demo
rsync -az -e 'ssh -p 2200' oracle@dbmint:mtk_gen/out/demo/pool oracle@dbmint:mtk_gen/out/demo/pool_merged.trc testdata/big/demo/
```

`DEMO_SESSIONS`, `DEMO_PARALLEL` and `DEMO_ITER` change the sizes (`run_gen.sh` header). Both scenarios only touch
schema MTK and delete their rows at the end; the batch is read-mostly because the lab is a Data Guard primary (an
audit row every 50 iterations). The pool takes 40 s, the batch 5.5 min.

## Part 1: 300 small files (show this first)

A web application that connects per request: 300 sessions, ten at a time, each one request (browse 60 %, order 30 %,
report 10 %), each its own trace of 9 to 160 KB (4 MB in all), all with client id `mtk_client_demo_pool`. Every order
updates the same row and holds it for 0.3 s (`dbms_session.sleep` inside the transaction), so concurrent orders queue.

The point: no single file shows the problem. One file holds at most one wait of up to 300 ms; together they hold
84 `enq: TX - row lock contention` waits, 18 s, **32.7 % of the response time**, second only to the 0.3 s sleeps that
cause it (`PL/SQL lock timer`, 48.9 %, idle).

The old way: `trcsess output=merged.trc clientid=… *.trc`, then tkprof on the merged file (both done by
`run_gen.sh`, `pool_merged.tkprof.txt`): per-statement tables, no profile of the whole, the header of each file gone.

With mtkprof:

1. Desktop: *Open folder…* → `testdata/big/demo/pool` → the picker lists the 300 files (peek: session, module, size)
   → open all → one tab, one trace set. Or the CLI: `mtkprof serve testdata/big/demo/pool/*.trc`.
2. Overview: the response-time profile of all 300 sessions (sum of their spans): the row lock is the top non-idle
   component; the timeline shows the sessions overlapping; the statement ledger has the sleep first (49 %) and the
   `update /* demo_order_hot */` second (32.9 %, 90 executions, nearly all of it the lock wait).
3. Sessions / Files: 300 sessions, each one file; select a few to scope every view to them.
4. The merged file gives the same profile (`mtkprof report testdata/big/demo/pool_merged.trc`): mtkprof does not need
   trcsess, and keeps what trcsess drops (each file's header: database, instance, process).

| | |
|---|---|
| engine (desktop) fresh open of the 300 files | 0.59 s |
| engine reopen from its cache | 0.15 s |
| `mtkprof report pool/*.trc` (CLI) | 0.16 s, 50 MB RSS |

## Part 2: one 2.35 GB trace

A nightly batch: one session, a PL/SQL loop of 4.6 million iterations (a customer lookup with a bind every iteration,
the customer's orders every 10th, an audit insert every 50th, a commit every 1,000th, a 2 s pause and a new
`ACTION` every 250,000th). 2,349,892,271 bytes, 51.9 million lines, 15.4 million calls, 5.2 million bind sets, 313 s
of trace time. The numbers match tkprof (recursive executes 5,156,635; fetches 5,060,001).

| | |
|---|---|
| tkprof in the VM (no profile, no binds) | 7 s |
| `mtkprof fetch` over SSH (gzip, resumable) | 11.9 s, 18 MB RSS |
| `mtkprof report` (CLI, everything in memory) | 13.4 s (parse 8.3 s), 4.4-5.0 GB peak RSS (was 16.1 s, 4.7 GB) |
| `mtkprof report -aggregate` | 8.5 s, 0.20 GB peak RSS (was 10.6 s, 2.8 GB) |
| engine (desktop) fresh open, index cache written (2.7 GB on disk) | 15-20 s, 0.22 GB peak RSS, 71 MB after (was 17-25 s, 2.8 GB, 90 MB) |
| engine reopen from its cache | 0.31 s, 135 MB RSS |
| a pivot (waits by event) on the open trace | 5 ms |

What to show: the open's progress bar, then the Overview (CPU 88 %, the 18 two-second pauses as idle), the Timeline's
18 actions, the Trace view scrolling anywhere in 52 million lines, a search over the whole file, the statement with
4.6 million executions and its bind values; close the tab and reopen it (0.3 s).

**Seen while measuring** (and fixed the same day): the fresh open peaked at 2.8 GB RSS, far above the 146 MB measured
for a 2 GB file before (HANDOFF § Measured budgets), and `-aggregate` at 2.8 GB too. It was live data, not garbage
(`GODEBUG=gctrace=1`: the heap after each collection grew to 1.6 GB; a heap profile during the open: 96 % in
`model.(*Builder).completeCall`): the builder's queue of recursive calls waiting for their parent, 56 bytes a call in
a growing slice. The whole batch is one PL/SQL block, so all 15.4 million calls wait until its EXEC line at the end of
the file (the 2 GB file before was `big_loop.trc` ×17: 17 blocks of 0.6 million). GC settings only trimmed it (`GOGC=10`
1.9 GB, `GOMEMLIMIT=1200MiB` 1.8 GB, `GOGC=100` 3.5 GB). The queue is now varint-encoded in chunks, about 7 bytes a
call (ARCHITECTURE § Aggregation-only mode); the report, the document and the cache files are byte-identical. The full
`report` keeps every call (15.4M × 168 B = 2.6 GB) and every execution (5.2M × 200 B = 1.0 GB) by design; its peak varies
with the collector's timing. Timings vary by a few seconds on this machine, shared with other work.
