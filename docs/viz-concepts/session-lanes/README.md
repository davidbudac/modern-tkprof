# Session lanes and the co-stall finding (mock-up, 2026-12-16)

Mock-up of two additions for trace sets of concurrent sessions. Neither is built.

1. **Session lanes:** a *Sessions* mode of the Timeline, one lane per session on the set's clock. Each lane shows
   where the time went outside idle waits: CPU, call time beyond CPU with no wait (unaccounted), and waits by class.
   A *Sessions stalling* strip under the lanes counts the sessions stalling at each moment.
2. **Co-stall finding:** *Sessions stalled together*, a findings rule for moments when at least K sessions stall in
   the same window. Each co-stall is tested against chance.

Data: `testdata/traces/19c/pinx_worker_w01, _w06, _w11, _w16, _w21.trc`, five of 24 PINX job workers traced at the
same time for 25 s. Pictures: `session-lanes-light.png`, `session-lanes-dark.png`.

## The rule as prototyped

- **Stall:** a session's non-idle waits (`[tim-ela, tim]`), plus each call's unaccounted time (self elapsed minus
  self CPU minus its own waits). The unaccounted time is spread evenly over the parts of the call that neither its
  waits nor its child calls cover. Kept in 1 ms bins per session.
- **Stalling:** the W = 25 ms around a bin hold at least 10 % of W (2.5 ms) of stall, and the bin has some.
  Stalling bins less than 2 ms apart join.
- **Co-stall:** a stretch where at least K = 3 sessions are stalling. A co-stall's sessions are those stalling within
  W/2 of it.
- **Chance:** each session's stalling stretches are rotated by an independent random offset, 1,000 times. Reported
  per co-stall: how many rotations give a co-stall at least as wide. Reported for the whole rule: how many give any.

On pinx: 3 co-stalls, each with 4 of 5 sessions. **0 of 1,000** rotations give any co-stall of 3 sessions. With K = 2,
10–16 % of rotations give one, which is why K = 2 is too low here.

Sensitivity: #2 and #3 appear at every setting tried (W 10, 25 or 50 ms; share 0.1 or 0.2; and a first per-bin rule).
#1 appears at W 25/share 0.1 and W 10/share 0.2, but not at W 25/share 0.2 or W 50/share 0.1. It was also missed by
the per-bin rule, because the sessions lost their time a few ms apart. The thresholds were chosen on this set after
seeing it, so the 0 / 1,000 is not an out-of-sample test. `extract.py <dir> <out> W SHARE K` reruns with other values.

| # | offset | what (facts from the rows) |
|---|---|---|
| 1 | +2.785 s | Call time beyond CPU with no wait: W1 6.8 ms and W6 7.2 ms in the hot query `5wrhf4jjs6mhs` (EXEC/FETCH up to 7.4 ms elapsed with 0.1–0.7 ms CPU), W11 3.4 ms in the hot query, W21 2.9 ms in the hot query's FETCH and the INSERT `c1a8kv5yb4741`. |
| 2 | +4.574 s | `enq: SQ - contention` on sequence obj 141255 in W11, W16 and W21 (17 + 7.1 + 12 ms). All three waits start inside W1's `UPDATE seq$` (dep 3, hard parse; PARSE + EXEC + CLOSE run from +4.5687 to +4.5864 s) and end 0.3–1.7 ms after it. |
| 3 | +7.658 s | INSERT `c1a8kv5yb4741`: `enq: TX` in W6 and W11 (same TX 8.1.19089), `enq: FB` (same block), `enq: HW`, and `db file parallel read` in W1 and W16. At the first TX wait (+7.6522 s), none of W1, W16 or W21 had run DML since its last commit (+7.6389, +7.6383, +7.6437 s). |

The *Reading* lines under the zoom panels are interpretation for this page. They are not app text, since the app
states facts only.

## Validation (2026-12-16): the finding is held

The rule was run on two more sets with its thresholds frozen (25 ms, 10 %, K 3), by `validate.py`. That script
corrects two things in `extract.py`. A session is a process of the set (`analyze.SessionsOf`), and attached PX
slaves are left out. The chance test also rotates each session's stretches within that session's own lifetime,
so a short session is never moved to a time when it did not exist.

| set | sessions | alive at once | stall | co-stalls | rotations with any co-stall | co-stalls beating chance |
| --- | --- | --- | --- | --- | --- | --- |
| pinx_worker (tuning set) | 5 | 5 | 0.87 s of 125 s | 3 | 0 / 1000 | 3 (0 / 1000 each) |
| `testdata/sets/workload` | 6 (+8 PX) | mean 1.4, max 5 | 0.17 s | 0 | 0 / 1000 | – |
| `testdata/big/demo/pool` | 300 | mean 1.5, max 6 | 23.1 s of 55 s | 75 | 1000 / 1000, mean 88 | 1: #2, 14 / 1000 |

On the pool set the rule fails as a finding. About 42 % of the sessions' time there is stall, mostly
`enq: TX - row lock contention`, log file sync and unaccounted time. Three sessions stall at once by chance more
often than they did in fact: 88 co-stalls per rotation against 75 observed. Only one co-stall is rarer than chance:
+0.116 s, 180 ms, 7 sessions, in `library cache load lock` and `cursor: pin S wait on X` while the pool's
sessions start and parse at once (beaten in 14 of 1000 rotations).

Decision at the time: the session lanes are built, and the co-stall finding is not. A finding would have to
report only the co-stalls that beat the chance test, for example those beaten in fewer than 1 % of rotations. That
test was chosen after seeing the pool set, so it needed its own out-of-sample set, which the next section is.

## Out-of-sample run: planted lock episodes (pre-registered 2026-12-16)

Written and committed before the traces existed. The pool set already holds row-lock contention: there, the
order sessions queue on one row all the time, so a rotation cannot tell the queue from chance. What this run
adds is a ground truth and room for the chance test to work.

**Scenario** (`run_gen.sh lock_episodes`, `sc_lock_holder.sql`, `sc_lock_worker.sql`; level 8, 19c lab, 2 CPUs):
- Six long-lived workers (connected 0.4 s apart, loops starting 0.15 s apart from +4 s, until +33 s). Each turn
  looks up a customer, updates a row and commits with `commit write immediate wait`, then thinks for 0.1 s +
  0.02 s × worker + up to 0.25 s. In about 35 % of turns the update is on the shared row (`MTK_HOT` id 1); otherwise
  it is on the worker's own row.
- One holder. From each planned offset, it updates the shared row, keeps the transaction open (a sleep) and
  commits. The offsets are +8, +10.5, +13, +15.5, +18, +20.5, +23, +25.5, +28 and +30.5 s. The holds are 0.08, 0.50,
  0.15, 1.00, 0.30, 0.08, 0.70, 0.20, 0.40 and 0.12 s.
- A control run follows. It is the same except that each session's "shared" update is on a row of its own, so
  nothing waits on another session's row.

**Ground truth** (`validate.py --truth mtk_lk_holder`): an episode runs from the end of the holder's
`mtk_lock_hold` EXEC to its next XCTEND. It counts when at least K = 3 workers are in
`enq: TX - row lock contention` at once inside it. At roughly 7 hits on the shared row per second, the 0.08 to
0.2 s holds should rarely gather 3 waiters, 0.3 s is borderline, and 0.4 s and longer should.

**Rule and gate, frozen:** W 25 ms, share 10 %, K 3. A co-stall is reported when the widest co-stall of a
rotation (each session's stretches rotated within its lifetime, 1000 rotations) is at least as wide in fewer
than 10 of them. This is a max statistic: under chance a whole set gets a reported co-stall in about 1 % of
runs, not 1 % of its co-stalls (pool's 75 would not give about one by chance).

**Pass, all three:**
1. At least 80 % of the counted episodes are overlapped (within W) by a reported co-stall.
2. No reported co-stall falls outside every episode. The exception is one with a common cause, where one wait
   event (log file sync, for example) is the top cause of at least K of its sessions; that is a real shared
   stall and is listed, not counted.
3. In the control run, no reported co-stall without a common cause.

The run is made once. It is regenerated only if the scenario misfired (no `enq: TX` waits in the hot run, a
session that did not run, waits in the control), never because of the rule's output, and a regeneration is
recorded here. A pass shows that the gated rule finds planted episodes among independent work. It does not show
that it handles a pool-shaped sustained queue.

### Result (2026-12-16): both verdicts pass, on 2 counted episodes

The run was made once (`testdata/sets/lock_episodes`, `lock_episodes_ctl`, 7 files each, 19:18 to 19:19:43 UTC). It
did not misfire: the hot run has 18 `enq: TX - row lock contention` waits, the control has none, every session ran,
and the holder committed 10 times.

One harness fix came after the first run: PL/SQL strips comments from its static SQL, so the `mtk_lock_hold` tag
never reached the trace and the first run found no episodes. `validate.py` now takes the holder's UPDATE of
`MTK_HOT`, its only UPDATE. The episode definition, the rule, the gate and the criteria are unchanged. The rule's
co-stalls had already been printed when the fix was made.

| episode (from the first row) | held | waiters at once | co-stalls overlapping (* = reported) |
| --- | --- | --- | --- |
| +13.2 s | 80 ms | 0 | none |
| +15.7 s | 500 ms | 2 | #1, #2, #3 |
| +18.2 s | 150 ms | 2 | #4 |
| +20.7 s | 1001 ms | 5 (counted) | #5, #6, #7* (349 ms, 7 sessions, 0 / 1000) |
| +23.2 s | 301 ms | 1 | none |
| +25.7 s | 80 ms | 0 | none |
| +28.2 s | 700 ms | 4 (counted) | #8* (308 ms, 7 sessions, 0 / 1000) |
| +30.7 s | 200 ms | 1 | #9 |
| +33.2 s | 400 ms | 2 | #10, #11, #12 |
| +35.7 s | 120 ms | 0 | none |

- Hot run: recall 2 / 2, no reported co-stall outside an episode. **PASS.**
- Control: 1 co-stall (2 ms, log file sync, 587 / 1000), none reported. **PASS.**
- Without the gate the rule finds 12 co-stalls in the hot run, with a co-stall in 997 of 1000 rotations (7 per rotation
  on average). The other 10 are 4 to 9 ms wide: one or two lock waiters and, at the same moment, one or two sessions
  in a log file sync. The gate is what makes the rule usable.
- The power is low: two counted episodes. The workers updated the shared row 6.4 times a second (184 of 550 updates
  in 28.8 s), so a 400 or 500 ms hold expected 2.6 to 3.2 arrivals, at the threshold; both got 2. Four real lock
  episodes (150 to 500 ms, 1 or 2 waiters) are not reported, as K = 3 says. The gate compares widths, so the
  narrowest co-stall it would report on this set is not known: somewhere between 9 ms (the widest unreported) and
  308 ms (the narrowest reported).
- The common-cause exception was not needed: no reported co-stall fell outside an episode.
- The other sets under the gate: pinx reports its 3 co-stalls (0 / 1000; #2 has a common cause, `enq: SQ`), workload
  none, pool none (rerun with the committed script: 75 co-stalls, 0 reported).

A finding built on this rule needs the gate, a bound on the cost of the chance test (1000 rotations), and a TypeScript
twin. It is not built yet.

## Open before building

- K, W and the share were tuned on pinx; with the gate they passed the planted-episode run above (two counted
  episodes). A larger run (more episodes at 3+ waiters) would raise the power; a pool-shaped standing queue is
  still not reported by design.
- The chance test costs 1,000 sweeps over the stretches. That is cheap here (5 sessions, 25 s); it needs a bound for
  hundreds of sessions.
- Unaccounted time inside a call has no position, so spreading it evenly is an assumption. In a long call it can
  place the stall in the wrong co-stall.
- The holder bracket (#2) is shown as spans only, with no causal claim. Matching wait releases to calls was dropped
  in round 3 (2026-11-19) for lack of data and of a chance test. Here it appears only inside a co-stall that has
  already passed one.
- Findings rules have a TypeScript twin (`data/findings.ts`) and shared test documents.

## Rebuilding

```
mtkprof export -o /tmp/pinx testdata/traces/19c/pinx_worker_w{01,06,11,16,21}.trc
python3 -I docs/viz-concepts/session-lanes/extract.py /tmp/pinx docs/viz-concepts/session-lanes/data.json
python3 -I docs/viz-concepts/session-lanes/build.py        # -> session-lanes.html (open in a browser)
mtkprof json -facts=false -o /tmp/pool.json testdata/big/demo/pool && mtkprof export -o /tmp/pool testdata/big/demo/pool
python3 -I docs/viz-concepts/session-lanes/validate.py /tmp/pool /tmp/pool.json   # the validation above
mtkprof export -o /tmp/lk testdata/sets/lock_episodes && mtkprof json -facts=false -o /tmp/lk.json testdata/sets/lock_episodes
python3 -I docs/viz-concepts/session-lanes/validate.py /tmp/lk /tmp/lk.json --truth mtk_lk_holder   # --truth mtk_lkc_holder --control for the control
cd /tmp && node <repo>/docs/viz-concepts/session-lanes/shoot.mjs <repo>/docs/viz-concepts/session-lanes/session-lanes.html /tmp/shot
```

`data.json` and `session-lanes.html` are generated and ignored. The page loads the IBM Plex fonts from
`web/src/lib/fonts`. `shoot.mjs` uses the Playwright of the `deck-to-pptx` skill with the installed headless
Chromium 1248.

**Explainer** (`explainer/costall.html`, 2026-12-17): what a co-stall is, drawn on the 1.0 s episode of
`lock_episodes` (the lanes around it, the count of sessions stalling with the K line, the chance test's survival
curve with the gate). Rebuilt from the export of the set, in `explainer/`:
`python3 -I dump_costall.py /tmp/lk && python3 -I build_costall.py` (window and co-stall numbers are fixed in the scripts).

## The Go rule (2026-12-17)

`internal/analyze/costall.go` (built as the finding `sessions-stalled-together` with bands across the lanes, both taken out after the second run below; the strip under the session lanes stays).
While porting it, `validate.py` turned out to subtract a call's between-call waits (attributed to it but outside its
window) from its unaccounted time; fixed (in-call waits only). That moves pool from 75 to 74 co-stalls and changes
nothing else on the sets here.

| set | co-stalls (Go / validate.py) | reported, Go | validate.py |
|---|---|---|---|
| lock_episodes | 12 / 12 | 350 ms (0 / 1000), 309 ms (2 / 1000) | 349 ms (0), 308 ms (0) |
| lock_episodes_ctl | 1 / 1 (3 ms, not reported; the test stops after 14 rotations) | none | none |
| workload | 0 / 0 | none | none |
| pinx_worker | 3 / 3 | all three (0 / 1000) | all three |
| pool | 75 / 74 | **#2: +0.115 s, 181 ms, 7 sessions (5 / 1000)** | none (#2 at 14 / 1000) |

Bins are absolute 1 ms of tim in Go (validate.py counts them from the set's first row), so widths differ by a bin. The
chance test draws other numbers (splitmix64, seed 7): pool's #2 is beaten in 5 of 1000 rotations there against 14 in
validate.py, on either side of the gate of 10. Its stall is unaccounted time 232 ms, library cache load lock 175 ms,
cursor: pin S wait on X 41 ms: sessions parsing at once at the start of the pool. The seed is not tuned to either answer.

## Second out-of-sample run: more episodes (pre-registered 2026-12-17)

Written and committed before the sets exist. The first run counted two episodes; this one is meant to count
about ten.

**Scenario** (`./run_gen.sh lock_episodes_big`, `sc_lock_holder.sql` / `sc_lock_worker.sql` with schedule `big`):
the same holder and workers as the first run, with

- 24 episodes, at 8.0 s and then every 2.5 s to 65.5 s after the common start, held 0.06, 0.40, 0.15, 0.90,
  0.25, 0.08, 0.60, 0.20, 1.20, 0.10, 0.35, 0.05, 0.75, 0.30, 0.12, 0.50, 0.18, 1.00, 0.07, 0.45, 0.22, 0.80,
  0.10, 0.65 s;
- 10 workers (rows 101-110, control rows 201-210), each updating the shared row in 50 % of its turns, from
  4 + 0.15·w s to 69 s;
- the control the same with each worker on its own second row and the holder on row 99.

**Ground truth and verdict:** unchanged from the first run (an episode counts when 3 or more other sessions are
in `enq: TX - row lock contention` at once inside it; recall at least 80 % of the counted episodes; no reported
co-stall outside every episode but one with a common cause; in the control none without a common cause).

**The rule judged:** the Go rule as shipped in `294c260` at its defaults (W 25 ms, share 10 %, K 3, 1000
rotations, gate 10), read from `mtkprof json -facts=false` (`stats.stalls`), with
`validate.py <export> <doc.json> --truth mtk_lb_holder --go` (control: `--truth mtk_lbc_holder --control --go`).
`validate.py` without `--go` is reported beside it, not judged.

**If it fails:** the finding is taken out of the release (the strip stays) and the result is written here.

### Result (2026-12-17): FAIL, the finding is taken out

`testdata/sets/lock_episodes_big` (11 files, 1.7 MB) and `_ctl`; 123 `enq: TX - row lock contention` waits in the
hot run, none in the control, 24 commits of the holder. 15 of the 24 episodes count (3 to 10 waiters at once).

- **Hot run: FAIL.** The rule finds 38 co-stalls and reports 2: 1063 ms, 11 sessions (beaten in 1 of 1000
  rotations) in the 1.2 s episode and 895 ms, 10 sessions (2 of 1000) in the 1.0 s episode. Recall 2 / 15 against
  80 %. Nothing is reported outside an episode. `validate.py` without `--go` reports the same two (0 and 5 of 1000).
- **Control: PASS.** 18 co-stalls, none reported; the test stops after 111 rotations.
- **Why:** the chance test rotates the set's own stalling stretches, and here most of them are the planted lock
  waits. Rotated, they still overlap: 116 co-stalls per rotation on average against 38 observed, and the widest of
  a rotation is often several hundred ms. Co-stalls of 735, 714, 562 and 432 ms with all 11 sessions in them were
  each beaten in 10 or more rotations. The more episodes a set has, the wider chance looks and the less is reported:
  the first run passed because it had two countable episodes. The narrowest reportable width here lies between
  735 and 895 ms.
- **Done, as pre-registered:** no finding and no bands across the lanes. The strip of sessions stalling (the count
  and the K line) stays under the session lanes; it states the count, not a verdict. `stats.stalls` still carries
  every co-stall with its rotation count, so a later round can be judged with `--go` without a new cache format.

A next round would need another null (one that does not grow with the episodes it is meant to find, such as
rotating each session's stalls only against sessions outside the co-stall, or a baseline from stretches of the set
with no co-stall) and a new pre-registered run; the gate and K stay frozen until then.

## Video (2026-12-21)

`video/session-lanes.mp4` (60 s): the lanes and the strip in the real app (`mtkprof serve`) on `lock_episodes_big` and
its control. The pink bands are drawn by the video from the holder's raw trace (`video/truth.py`: UPDATE to COMMIT, and
the workers' lock waits). All 15 holds with 3 or more waiters reach the line; the control is at 3 or more for 34 ms,
the hot run for 6,038 ms. The strip's peak in a hold is its lock waiters or up to 2 more, as it counts every stall.
`video/record.mjs` records it from two running servers (arguments in its header).
