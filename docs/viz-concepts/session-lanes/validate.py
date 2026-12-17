#!/usr/bin/env python3 -I
"""Out-of-sample check of the co-stall rule, thresholds frozen at the mock-up's (W 25 ms, share 10 %, K 3).

    mtkprof export -o /tmp/pool testdata/big/demo/pool
    mtkprof json -facts=false -o /tmp/pool.json testdata/big/demo/pool
    python3 -I docs/viz-concepts/session-lanes/validate.py /tmp/pool /tmp/pool.json
    validate.py <export dir> <doc.json> --truth lk_holder [--control]     # the planted lock episodes (README)
    validate.py <export dir> <doc.json> --truth lb_holder --go            # ... judged on the Go rule's co-stalls

--go takes the co-stalls and their verdicts from the document's stats.stalls (the rule as shipped,
internal/analyze/costall.go; the document must come from `mtkprof json`) instead of this script's, and judges
them against the same ground truth (the common-cause test still uses this script's stall bins).

Differences from extract.py (the mock-up): a session is a process of the set as in analyze.SessionsOf (the
contexts of one chain with the same process), not a context; PX slave contexts attached to a coordinator are
left out (their work is the coordinator's); the chance test rotates each session's stalling stretches within
the session's own lifetime (first to last row), not over the whole span, so a short session cannot be moved
to a time when it did not exist.

The gate (frozen 2026-12-16, before the lock-episode sets existed): a co-stall is reported when the widest
co-stall of a rotation is at least as wide in fewer than GATE of the 1000 rotations. That compares each
co-stall with the widest of each rotation (a max statistic), so under chance the whole set gets a gated
co-stall in about GATE / 1000 of runs, not GATE / 1000 of its co-stalls.

--truth NAME reads planted lock episodes from the holder's trace (the file whose name contains NAME): from
the end of each EXEC of the holder's UPDATE of MTK_HOT (the tag mtk_lock_hold does not survive: PL/SQL strips
comments from its static SQL) to the holder's next XCTEND. An episode counts
when at least K other sessions are in `enq: TX - row lock contention` at once inside it. Verdict (README):
counted episodes overlapped (within W) by a gated co-stall: at least 80 %; gated co-stalls outside every
episode: none, except one with a common cause (one wait event the top cause of at least K of its sessions,
such as log file sync; listed, not counted); with --control, none without a common cause.
"""
import collections, csv, json, os, random, sys

BIN = 1000                 # µs
W, SHARE, K = 25, 0.10, 3  # frozen before looking at these sets
GAP = 2
SHUFFLES = 1000
GATE = 10                  # a co-stall is reported when beaten in fewer than GATE of SHUFFLES rotations


def main():
    args = sys.argv[1:]
    truth = args[args.index('--truth') + 1] if '--truth' in args else None
    control = '--control' in args
    use_go = '--go' in args
    src, docp = [a for i, a in enumerate(args) if not a.startswith('--') and (i == 0 or args[i - 1] != '--truth')][:2]
    rd = lambda n: list(csv.DictReader(open(os.path.join(src, n))))
    cs, ws = rd('calls.csv'), rd('waits.csv')
    doc = json.load(open(docp))
    files, ctxs = doc['file']['files'], doc['contexts']
    sess_of, keys = {}, {}
    for c in ctxs:
        if c.get('px') and c.get('parent', -1) >= 0:
            continue  # an attached PX slave: its coordinator's work
        f = files[c.get('fileIdx', 0)]
        k = (f['chain'], c.get('process', ''))
        sess_of[str(c['id'])] = keys.setdefault(k, len(keys))
    n = len(keys)
    label = {v: f"{files[[f['chain'] for f in files].index(k[0])]['name']}" for k, v in keys.items()}
    rows = [r for r in cs + ws if r['context_id'] in sess_of]
    t0 = min(int(r['tim']) - int(r['ela_us']) for r in rows)
    t1 = max(int(r['tim']) for r in rows)
    span = t1 - t0
    nb = span // BIN + 1
    rel = lambda tim: int(tim) - t0

    own_waits, children = collections.defaultdict(list), collections.defaultdict(list)
    for w in ws:
        if w['call_id'] and w['between_calls'] != '1':  # in-call waits only (fixed 2026-12-17: a between-call wait is outside the call)
            e = int(w['ela_us'])
            own_waits[w['call_id']].append((rel(w['tim']) - e, rel(w['tim'])))
    for c in cs:
        if c['parent_call_id'] and c['kind'] != 'XCTEND':
            children[c['parent_call_id']].append((rel(c['tim']) - int(c['ela_us']), rel(c['tim'])))
    stall = [[0.0] * nb for _ in range(n)]
    cause = [collections.defaultdict(collections.Counter) for _ in range(n)]
    life = [[nb, 0] for _ in range(n)]

    def spread(s, a, b, per_us, what):
        a, b = max(a, 0), min(b, span)
        x, i = a, a // BIN
        while x < b:
            e = min(b, (i + 1) * BIN)
            v = (e - x) * per_us
            stall[s][i] += v
            cause[s][i][what] += v
            x, i = e, i + 1

    def uncovered(a, b, cover):
        parts, cur = [], a
        for x, y in sorted(cover):
            if x > cur:
                parts.append((cur, min(x, b)))
            cur = max(cur, y)
            if cur >= b:
                break
        if b > cur:
            parts.append((cur, b))
        return [(x, y) for x, y in parts if y > x]

    for r in rows:
        s = sess_of[r['context_id']]
        end = rel(r['tim'])
        life[s][0] = min(life[s][0], max(0, (end - int(r['ela_us'])) // BIN))
        life[s][1] = max(life[s][1], end // BIN + 1)
    for w in ws:
        if w['context_id'] not in sess_of or w['idle'] == '1' or int(w['ela_us']) == 0:
            continue
        e, end = int(w['ela_us']), rel(w['tim'])
        spread(sess_of[w['context_id']], end - e, end, 1.0, w['event'])
    for c in cs:
        if c['context_id'] not in sess_of or c['kind'] == 'XCTEND':
            continue
        se, sc = int(c['self_ela_us'] or 0), int(c['self_cpu_us'] or 0)
        end = rel(c['tim'])
        start = end - int(c['ela_us'])
        ow = own_waits.get(c['call_id'], [])
        parts = uncovered(start, end, ow + children.get(c['call_id'], []))
        free = sum(y - x for x, y in parts)
        un = max(0, se - sc - sum(y - x for x, y in ow))
        if free > 0 and un > 0:
            for x, y in parts:
                spread(sess_of[c['context_id']], x, y, un / free, 'unaccounted')

    def stretches(bins):
        half, pre = W // 2, [0.0]
        for v in bins:
            pre.append(pre[-1] + v)
        res = []
        for i in range(nb):
            a, b = max(0, i - half), min(nb, i - half + W)
            if bins[i] > 0 and pre[b] - pre[a] >= SHARE * W * BIN:
                if res and res[-1][1] >= i - GAP:
                    res[-1][1] = i + 1
                else:
                    res.append([i, i + 1])
        return [tuple(r) for r in res]

    def costalls(per):
        ev = []
        for s, ss in enumerate(per):
            for a, b in ss:
                ev += [(a, 1, s), (b, -1, s)]
        ev.sort(key=lambda x: (x[0], x[1]))
        inside, res, cur = set(), [], None
        for t, d, s in ev:
            (inside.add if d > 0 else inside.discard)(s)
            if len(inside) >= K and cur is None:
                cur = t
            elif cur is not None and len(inside) < K:
                res.append((cur, t))
                cur = None
        return res

    def rotate(ss, lo, hi, off):
        L = max(1, hi - lo)
        res = []
        for a, b in ss:
            a2, b2 = lo + (a - lo + off) % L, lo + (b - lo + off) % L
            res += [(a2, b2)] if b2 > a2 else [(a2, hi), (lo, b2)]
        return res

    per = [stretches(stall[s]) for s in range(n)]
    obs = costalls(per)
    rng = random.Random(7)
    beat, any_hit, counts = [0] * len(obs), 0, []
    for _ in range(SHUFFLES):
        got = costalls([rotate(per[s], life[s][0], life[s][1], rng.randrange(max(1, life[s][1] - life[s][0]))) for s in range(n)])
        any_hit += bool(got)
        counts.append(len(got))
        widest = max((b - a for a, b in got), default=0)
        for i, (a, b) in enumerate(obs):
            beat[i] += widest >= b - a

    # concurrency: sessions alive per bin
    alive = [0] * (nb + 1)
    for lo, hi in life:
        alive[lo] += 1
        alive[hi] -= 1
    run, mx, area = 0, 0, 0
    for v in alive[:nb]:
        run += v
        mx, area = max(mx, run), area + run
    stalling = sum(1 for ss in per if ss)
    print(f"{src}: {n} sessions over {span / 1e6:.3f} s; alive at once: mean {area / nb:.1f}, max {mx}; "
          f"stall {sum(map(sum, stall)) / 1e6:.3f} s; sessions with a stalling stretch: {stalling}")
    print(f"rule W {W} ms, share {SHARE}, K {K}: {len(obs)} co-stall(s); rotations within lifetimes with any co-stall: "
          f"{any_hit}/{SHUFFLES} (mean {sum(counts) / SHUFFLES:.2f} per rotation)")
    gated = [beat[i] < GATE for i in range(len(obs))]
    if use_go:
        st = (doc.get('stats') or {}).get('stalls') or {}
        clk = max(st.get('clocks') or [], key=lambda c: c['sessions'], default=None)
        if clk is None:
            sys.exit('--go: the document has no stats.stalls')
        obs = [((x['from'] - t0) // BIN, (x['to'] - t0) // BIN) for x in clk['found']]
        gated = [x['reported'] for x in clk['found']]
        beat = [x['beaten'] for x in clk['found']]
        print(f"rule as shipped (stats.stalls, clock {clk['clock']}): {len(obs)} co-stall(s), {sum(gated)} reported, "
              f"{clk['ran']} of {clk['rotations']} rotations run, gate {clk['gate']}")
    for i, (a, b) in enumerate(obs):
        lo, hi = a - W // 2, b + W // 2
        inn = [s for s, ss in enumerate(per) if any(x < hi and y > lo for x, y in ss)]
        print(f"  #{i + 1} +{a / 1000:.3f} s, {b - a} ms, {len(inn)} sessions; widest at least this wide in {beat[i]}/{SHUFFLES} rotations"
              + ("  GATED" if gated[i] else ""))
        for s in inn:
            tot = collections.Counter()
            for j in range(max(0, lo), min(nb, hi)):
                tot.update(cause[s][j])
            top = ', '.join(f"{k} {v / 1000:.1f} ms" for k, v in tot.most_common(3))
            print(f"     {label[s]}: {top}")
    print(f"gate: beaten in fewer than {GATE}/{SHUFFLES} rotations: {sum(gated)} gated co-stall(s)")
    if truth is None:
        return

    # the planted episodes: the holder's tagged UPDATE to its next commit
    stmts = {r['statement_id']: r['sql_text'] for r in rd('statements.csv')}
    hold_files = [i for i, f in enumerate(files) if truth in f['name']]
    if not hold_files:
        sys.exit(f"no file with {truth!r} in its name")
    hold_ctx = {str(c['id']) for c in ctxs if c.get('fileIdx', 0) in hold_files}
    hold_sess = {sess_of[c] for c in hold_ctx if c in sess_of}
    hc = sorted((c for c in cs if c['context_id'] in hold_ctx), key=lambda c: int(c['tim']))
    episodes = []
    for j, c in enumerate(hc):
        # PL/SQL strips the comment tag from its static SQL: the holder's only UPDATE is the one of MTK_HOT
        if c['kind'] == 'EXEC' and stmts.get(c['statement_id'], '').upper().startswith('UPDATE MTK_HOT'):
            rel_end = next((rel(x['tim']) for x in hc[j + 1:] if x['kind'] == 'XCTEND'), None)
            if rel_end is not None:
                episodes.append((rel(c['tim']), rel_end))
    tx = [(sess_of[w['context_id']], rel(w['tim']) - int(w['ela_us']), rel(w['tim'])) for w in ws
          if w['event'] == 'enq: TX - row lock contention' and w['context_id'] in sess_of and sess_of[w['context_id']] not in hold_sess]

    def most_at_once(a, b):
        ev = []
        for s, x, y in tx:
            x, y = max(x, a), min(y, b)
            if y > x:
                ev += [(x, 1, s), (y, -1, s)]
        ev.sort(key=lambda e: (e[0], e[1]))
        cnt, best = collections.Counter(), 0
        for _, d, s in ev:
            cnt[s] += d
            best = max(best, sum(1 for v in cnt.values() if v > 0))
        return best

    def overlaps(i, a, b):  # co-stall i (ms bins) and an episode (µs), within W
        x, y = obs[i]
        return x < b / BIN + W and y > a / BIN - W

    print(f"truth: {len(episodes)} planted episode(s) in {', '.join(files[i]['name'] for i in hold_files)}")
    counted, found = 0, 0
    for a, b in episodes:
        waiters = most_at_once(a, b)
        hits = [i for i in range(len(obs)) if overlaps(i, a, b)]
        hit_g = [i for i in hits if gated[i]]
        counts = waiters >= K
        counted += counts
        found += counts and bool(hit_g)
        print(f"  episode +{a / 1e6:.3f} s, held {(b - a) / 1000:.0f} ms, {waiters} waiter(s) at once"
              f"{' (counted)' if counts else ''}; co-stalls {', '.join(f'#{i + 1}' + ('*' if gated[i] else '') for i in hits) or 'none'}")
    def common_cause(i):  # an event that is the top cause of at least K of the co-stall's sessions ('unaccounted' is none)
        a, b = obs[i]
        lo, hi = a - W // 2, b + W // 2
        tops = collections.Counter()
        for s, ss in enumerate(per):
            if any(x < hi and y > lo for x, y in ss):
                tot = collections.Counter()
                for j in range(max(0, lo), min(nb, hi)):
                    tot.update(cause[s][j])
                if tot:
                    tops[tot.most_common(1)[0][0]] += 1
        ev, k = tops.most_common(1)[0] if tops else ('', 0)
        return ev if k >= K and ev != 'unaccounted' else None

    loose = [i for i in range(len(obs)) if gated[i] and not any(overlaps(i, a, b) for a, b in episodes)]
    shared = {i: common_cause(i) for i in loose}
    outside = [i for i in loose if not shared[i]]
    print(f"recall: {found}/{counted} counted episodes with a gated co-stall; gated co-stalls outside an episode: "
          f"{', '.join(f'#{i + 1}' + (f' (common cause: {shared[i]})' if shared[i] else '') for i in loose) or 'none'}")
    if control:
        ok = not outside
        print(f"verdict (control): {'PASS' if ok else 'FAIL'}: {len(outside)} gated co-stall(s) without a common cause, want 0")
    else:
        ok = counted > 0 and found >= 0.8 * counted and not outside
        print(f"verdict: {'PASS' if ok else 'FAIL'}: recall {found}/{counted} (want at least 80 %), {len(outside)} outside (want 0)")


if __name__ == '__main__':
    main()
