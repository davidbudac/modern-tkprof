# Round 5 of visualisation concepts (2026-12-30)

Five mock-ups on real fixture data; nothing is built in the app. Each folder holds `extract.py` (reads an
`mtkprof export` directory, writes `data.json`), `template.html`, `build.py` (writes the page) and light and dark
screenshots. `base.css` is shared; `node shoot.mjs <page.html> <out-prefix>` takes the screenshots (it needs a
Playwright install: adjust its import path).

| # | Concept | Fixture | What the data said |
|---|---------|---------|--------------------|
| 1 | Queue (`1-queue/`): one row per locked resource, waiters stacked | `testdata/sets/lock_episodes_big` | 123 waits, 36.4 s, 42 resources, 18 with a queue; every queue drains within 1.29 ms. The overview is sparse (a sorted table with a bar would do); the trace cannot tell a hand-off from wake-up latency. |
| 2 | Swarm (`2-swarm/`): every execution a dot on a log time axis | `testdata/big/demo/pool` | Strongest. `cgnsmq2n9mbub` is two populations (30 under 1 ms, 51 over 100 ms in row lock waits); the inserts keep 61 to 69 % of their time in the slowest 5 %. PARSE has exec_no 0 and must be merged into the execution it precedes; waits of child calls belong to the caller. |
| 3 | Client rhythm (`3-client-rhythm/`): spectrum of the gaps between calls | `io_waits.trc`, `think_time.trc` | Modes are clear (200 gaps at 1.52 ms = 96 % of gap time). On a large private trace rows per fetch explains the gap (rank correlation 0.82) better than the statement; the per-statement table adds little. think_time: a 1 s cut catches 3 of 6 pauses, any cut in 542 µs to 203 ms catches all. |
| 4 | Object map (`4-object-map/`): tables as a graph from the plans | `testdata/sets/workload` | Weak on this fixture: 3 tables, 1 join edge, and 87 % of plan self time is on lines naming no object. The access-path matrix under it is the useful part (6 statements full-scan MTK_ORDERS for 400,062 rows). |
| 5 | Cursor ledger (`5-cursor-ledger/`): every cursor life, parse to close | `cursor_cache.trc`, `plan_change.trc`, `pinx_worker_w01.trc`, workload orders session | Shows the session cursor cache taking over (closes 0, 0, 1, then 3) and literal SQL. No life has more than one EXEC, and much hard-parse cost sits on the EXEC that reports the miss. |

Checked and dropped before drawing: bind values over time (fixtures only show a rising sequence), aligned diff of
two runs (loops make the alignment arbitrary), rows-delivered curves (two usable executions), estimated against
actual rows (misestimated lines hold 2 % of time), time against work per execution (few distinct work values),
slowdown under concurrency (confounded by lock waits; asserts a pattern without a null).

Observed on the way, not traced to engine code:
- plan lines of `TABLE ACCESS BY LOCAL INDEX ROWID … PARTITION: KEY` export `object_name` = `KEY`;
- a between-call wait's `call_id` is the next call by line in the small fixtures but in only 37 % of the gaps of a
  large private trace (it often points at a later CLOSE of the same cursor);
- idle `PL/SQL lock timer` waits carry the obj# of earlier I/O (150 ms on MTK_ORDERS in the workload set);
- `owner` on plan lines and `object_name` on waits are empty in these exports.

Implementation plan: `docs/PLAN-VIEWS-2.md`. Its acceptance numbers, recomputed on committed fixtures under the
app's definitions, are in `acceptance.md` here (`2-swarm/acceptance.py` prints the Swarm ones).
