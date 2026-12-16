#!/usr/bin/env python3 -I
"""Out-of-sample check of the co-stall rule, thresholds frozen at the mock-up's (W 25 ms, share 10 %, K 3).

    mtkprof export -o /tmp/pool testdata/big/demo/pool
    mtkprof json -facts=false -o /tmp/pool.json testdata/big/demo/pool
    python3 -I docs/viz-concepts/session-lanes/validate.py /tmp/pool /tmp/pool.json

Differences from extract.py (the mock-up): a session is a process of the set as in analyze.SessionsOf (the
contexts of one chain with the same process), not a context; PX slave contexts attached to a coordinator are
left out (their work is the coordinator's); the chance test rotates each session's stalling stretches within
the session's own lifetime (first to last row), not over the whole span, so a short session cannot be moved
to a time when it did not exist.
"""
import collections, csv, json, os, random, sys

BIN = 1000                 # µs
W, SHARE, K = 25, 0.10, 3  # frozen before looking at these sets
GAP = 2
SHUFFLES = 1000


def main():
    src, docp = sys.argv[1], sys.argv[2]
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
        if w['call_id']:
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
    for i, (a, b) in enumerate(obs):
        lo, hi = a - W // 2, b + W // 2
        inn = [s for s, ss in enumerate(per) if any(x < hi and y > lo for x, y in ss)]
        print(f"  #{i + 1} +{a / 1000:.3f} s, {b - a} ms, {len(inn)} sessions; widest at least this wide in {beat[i]}/{SHUFFLES} rotations")
        for s in inn:
            tot = collections.Counter()
            for j in range(max(0, lo), min(nb, hi)):
                tot.update(cause[s][j])
            top = ', '.join(f"{k} {v / 1000:.1f} ms" for k, v in tot.most_common(3))
            print(f"     {label[s]}: {top}")


if __name__ == '__main__':
    main()
