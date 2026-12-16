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

Decision: the session lanes are built, and the co-stall finding is not. A finding would have to report only the
co-stalls that beat the chance test, for example those beaten in fewer than 1 % of rotations. That test was chosen
after seeing the pool set, so it needs its own out-of-sample set: a lab run of real lock contention.

## Open before building

- K, W and the share are tuned on one set. They need a second set: the `workload` set with PX, `multisession_a/_b`,
  and a lab run of real lock contention (`run_gen.sh`).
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
cd /tmp && node <repo>/docs/viz-concepts/session-lanes/shoot.mjs <repo>/docs/viz-concepts/session-lanes/session-lanes.html /tmp/shot
```

`data.json` and `session-lanes.html` are generated and ignored. The page loads the IBM Plex fonts from
`web/src/lib/fonts`. `shoot.mjs` uses the Playwright of the `deck-to-pptx` skill with the installed headless
Chromium 1248.
