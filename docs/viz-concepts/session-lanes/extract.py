#!/usr/bin/env python3 -I
"""Session lanes and the co-stall finding: data.json for template.html, from an `mtkprof export` of a trace set.

    mtkprof export -o /tmp/pinx testdata/traces/19c/pinx_worker_w{01,06,11,16,21}.trc
    python3 -I docs/viz-concepts/session-lanes/extract.py /tmp/pinx docs/viz-concepts/session-lanes/data.json

Stall: a session's time that goes neither to CPU nor to an idle wait, i.e. its non-idle waits ([tim-ela, tim])
and its calls' unaccounted time (self elapsed - self CPU - own waits), the latter spread evenly over the parts
of the call that neither its waits nor its child calls cover. Kept per session in 1 ms bins.

Co-stall: a session is *stalling* at bin i when the W ms window centred on i holds at least SHARE x W of its stall
(and bin i has some). A co-stall is a stretch where at least K sessions are stalling; the sessions *in* it are those
stalling anywhere within W/2 of it. Chance: every session's stalling stretches are rotated by an independent random
offset over the span, SHUFFLES times; reported per co-stall is in how many rotations some co-stall is at least as
wide, and in how many there is any co-stall at all.
"""
import collections, csv, json, os, random, sys

BIN = 1000                 # µs
W, SHARE, K = 25, 0.10, 3  # window (bins), share of it, sessions
GAP = 2                    # bins: stalling bins this close join
SHUFFLES = 1000
NB_OVERVIEW = 1000         # buckets of the whole-span lanes
ZOOM_HALF = 26_000         # µs either side of a co-stall's centre

ROLE = {'User I/O': 'userio', 'System I/O': 'sysio', 'Commit': 'commit', 'Concurrency': 'concurrency', 'Network': 'network', 'Idle': 'idle'}
role_of = lambda cls, idle: 'idle' if idle else ROLE.get(cls, 'other')


def enq(p1, p2, p3):
    p1 = int(p1)
    name = chr((p1 >> 24) & 0xff) + chr((p1 >> 16) & 0xff)
    return {'name': name, 'mode': p1 & 0xffff, 'p2': int(p2), 'p3': int(p3)}


def main():
    global W, SHARE, K
    src, out = sys.argv[1], sys.argv[2]
    if len(sys.argv) > 5:  # optional overrides: W (ms) SHARE K
        W, SHARE, K = int(sys.argv[3]), float(sys.argv[4]), int(sys.argv[5])
    rd = lambda n: list(csv.DictReader(open(os.path.join(src, n))))
    cs, ws, ctxs, txs = rd('calls.csv'), rd('waits.csv'), rd('contexts.csv'), rd('transactions.csv')
    stmts = {r['statement_id']: r for r in rd('statements.csv')}
    first = min(cs + ws, key=lambda r: int(r['tim']))
    t0, wall0 = int(first['tim']), int(first['wall_us'])
    t1 = max(int(r['tim']) for r in cs + ws)
    span = t1 - t0
    nb = span // BIN + 1
    rel = lambda tim: int(tim) - t0

    sessions = [{'ctx': c['context_id'], 'label': c['action'] or c['session_id'], 'sid': c['session_id'], 'pid': c['process'],
                 'module': c['module']} for c in ctxs]
    sidx = {s['ctx']: i for i, s in enumerate(sessions)}

    # ---- rows per session ---------------------------------------------------------------
    own_waits = collections.defaultdict(list)
    children = collections.defaultdict(list)
    for w in ws:
        if w['call_id']:
            e = int(w['ela_us'])
            own_waits[w['call_id']].append((rel(w['tim']) - e, rel(w['tim'])))
    for c in cs:
        if c['parent_call_id'] and c['kind'] != 'XCTEND':
            children[c['parent_call_id']].append((rel(c['tim']) - int(c['ela_us']), rel(c['tim'])))

    # pieces: (ctx, start, end, kind, weight per µs) ; kind = 'cpu' | 'unacc' | role
    stall = collections.defaultdict(lambda: [0.0] * nb)
    cause = collections.defaultdict(lambda: collections.defaultdict(collections.Counter))
    ov = collections.defaultdict(lambda: collections.defaultdict(lambda: [0.0] * NB_OVERVIEW))


    def spread(ctx, a, b, per_us, kind, label):
        a, b = max(a, 0), min(b, span)
        if b <= a or per_us <= 0:
            return
        # 1 ms stall bins
        if kind != 'cpu':
            x, i = a, a // BIN
            while x < b:
                e = min(b, (i + 1) * BIN)
                v = (e - x) * per_us
                stall[ctx][i] += v
                cause[ctx][i][label] += v
                x, i = e, i + 1
        # overview buckets: bucket j is [j*span//N, (j+1)*span//N), integer bounds
        x = a
        j = min(x * NB_OVERVIEW // span, NB_OVERVIEW - 1)
        while x < b and j < NB_OVERVIEW:
            e = min(b, (j + 1) * span // NB_OVERVIEW)
            if e > x:
                ov[ctx][kind][j] += (e - x) * per_us
                x = e
            j += 1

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

    for w in ws:
        e = int(w['ela_us'])
        if w['idle'] == '1' or e == 0:
            continue
        end = rel(w['tim'])
        spread(w['context_id'], end - e, end, 1.0, role_of(w['wait_class'], False), w['event'])
    for c in cs:
        if c['kind'] == 'XCTEND':
            continue
        se, sc = int(c['self_ela_us'] or 0), int(c['self_cpu_us'] or 0)
        end = rel(c['tim'])
        start = end - int(c['ela_us'])
        ow = own_waits.get(c['call_id'], [])
        parts = uncovered(start, end, ow + children.get(c['call_id'], []))
        free = sum(y - x for x, y in parts)
        if free <= 0:
            continue
        un = max(0, se - sc - sum(y - x for x, y in ow))
        cpu = min(sc, free)
        for x, y in parts:
            spread(c['context_id'], x, y, cpu / free, 'cpu', 'cpu')
            spread(c['context_id'], x, y, un / free, 'unacc', 'unaccounted')

    # ---- stalling stretches and co-stalls -------------------------------------------------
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
        for ctx, ss in per.items():
            for a, b in ss:
                ev += [(a, 1, ctx), (b, -1, ctx)]
        ev.sort(key=lambda x: (x[0], x[1]))
        inside, res, cur = set(), [], None
        for t, d, ctx in ev:
            (inside.add if d > 0 else inside.discard)(ctx)
            if len(inside) >= K and cur is None:
                cur = t
            elif cur is not None and len(inside) < K:
                res.append((cur, t)); cur = None
        return res

    def rotate(ss, off):
        res = []
        for a, b in ss:
            a2, b2 = (a + off) % nb, (b + off) % nb
            res += [(a2, b2)] if b2 > a2 else [(a2, nb), (0, b2)]
        return res

    per = {s['ctx']: stretches(stall[s['ctx']]) for s in sessions}
    obs = costalls(per)
    rng = random.Random(7)
    beat, any_hit = [0] * len(obs), 0
    for _ in range(SHUFFLES):
        got = costalls({ctx: rotate(ss, rng.randrange(nb)) for ctx, ss in per.items()})
        any_hit += bool(got)
        widest = max((b - a for a, b in got), default=0)
        for i, (a, b) in enumerate(obs):
            beat[i] += widest >= b - a

    # ---- describe each co-stall --------------------------------------------------------------
    res_us = 0
    for s in sessions:
        rows = [r for r in cs + ws if r['context_id'] == s['ctx']]
        s['first'] = min(rel(r['tim']) for r in rows)
        s['last'] = max(rel(r['tim']) for r in rows)
        res_us += s['last'] - s['first']
        s['stallUs'] = round(sum(stall[s['ctx']]))
        s['stretches'] = [[a * BIN, b * BIN] for a, b in per[s['ctx']]]

    min_dep = collections.defaultdict(lambda: 99)
    for c in cs:
        if c['kind'] != 'XCTEND':
            min_dep[c['context_id']] = min(min_dep[c['context_id']], int(c['depth']))
    min_dep = {k: str(v) for k, v in min_dep.items()}
    found = []
    for n, ((a, b), bt) in enumerate(zip(obs, beat), 1):
        lo, hi = a - W // 2, b + W // 2
        involved = [ctx for ctx, ss in per.items() if any(x < hi and y > lo for x, y in ss)]
        mid = (a + b) * BIN // 2
        zlo, zhi = mid - ZOOM_HALF, mid + ZOOM_HALF
        detail = []
        total = 0.0
        for ctx in involved:
            why = collections.Counter()
            for i in range(max(0, lo), min(nb, hi)):
                why.update(cause[ctx][i])
            total += sum(why.values())
            detail.append({'session': sidx[ctx], 'stallUs': round(sum(why.values())),
                           'by': [[k, round(v)] for k, v in why.most_common()]})
        # calls and waits of every session in the zoom window
        zoom = []
        for s in sessions:
            calls = []
            for c in cs:
                if c['context_id'] != s['ctx'] or c['kind'] == 'XCTEND':
                    continue
                end = rel(c['tim']); st = end - int(c['ela_us'])
                if end < zlo or st > zhi:
                    continue
                sse = int(c['self_ela_us'] or 0); ssc = int(c['self_cpu_us'] or 0)
                ownw = sum(y - x for x, y in own_waits.get(c['call_id'], []))
                calls.append({'s': st, 'e': end, 'kind': c['kind'], 'sql': c['sql_id'], 'stmt': c['statement_id'], 'dep': int(c['depth']),
                              'ela': int(c['ela_us']), 'cpu': int(c['cpu_us']), 'selfEla': sse, 'selfCpu': ssc,
                              'unacc': max(0, sse - ssc - ownw), 'mis': int(c['misses'] or 0), 'line': int(c['line'])})
            waits = []
            for w in ws:
                if w['context_id'] != s['ctx']:
                    continue
                end = rel(w['tim']); e = int(w['ela_us']); st = end - e
                if end < zlo or st > zhi:
                    continue
                x = {'s': st, 'e': end, 'event': w['event'], 'role': role_of(w['wait_class'], w['idle'] == '1'), 'ela': e,
                     'p1': w['p1'], 'p2': w['p2'], 'p3': w['p3'], 'obj': w['obj'], 'line': int(w['line'])}
                if w['event'].startswith('enq:'):
                    x['enq'] = enq(w['p1'], w['p2'], w['p3'])
                waits.append(x)
            zoom.append({'calls': calls, 'waits': waits})
        # TX enqueue waits: per other session, its last commit before the first TX wait starts, and the top-level
        # DML (INSERT/UPDATE/DELETE/MERGE EXEC) it ran or was running between that commit and that start
        txw = [(i, w) for i, r in enumerate(zoom) for w in r['waits'] if w.get('enq', {}).get('name') == 'TX']
        txopen = None
        if txw:
            ts = min(w['s'] for _, w in txw)
            waiting = {i for i, _ in txw}
            txopen = {'at': ts, 'sessions': []}
            for s in sessions:
                if sidx[s['ctx']] in waiting:
                    continue
                last = max((rel(x['tim']) for x in txs if x['context_id'] == s['ctx'] and rel(x['tim']) <= ts), default=None)
                dml = [c for c in cs if c['context_id'] == s['ctx'] and c['kind'] == 'EXEC' and c['depth'] == min_dep[s['ctx']]
                       and stmts.get(c['statement_id'], {}).get('command') in ('INSERT', 'UPDATE', 'DELETE', 'MERGE')
                       and rel(c['tim']) - int(c['ela_us']) <= ts and (last is None or rel(c['tim']) > last)]
                txopen['sessions'].append({'session': sidx[s['ctx']], 'lastCommit': last, 'dml': len(dml)})
        found.append({'n': n, 'txOpen': txopen, 'from': a * BIN, 'to': b * BIN, 'win': [lo * BIN, hi * BIN], 'zoom': [zlo, zhi],
                      'sessions': [sidx[c] for c in involved], 'stallUs': round(total), 'detail': detail,
                      'widerAtRandom': bt, 'rows': zoom})

    sql = {k: {'sql_id': r['sql_id'], 'text': r['sql_text'][:120], 'depth': int(r['min_depth'])} for k, r in stmts.items()}
    doc = {'t0': t0, 'wall0': wall0, 'span': span, 'responseUs': res_us, 'bin': BIN,
           'rule': {'W': W * BIN, 'share': SHARE, 'K': K, 'shuffles': SHUFFLES, 'anyAtRandom': any_hit},
           'sessions': sessions, 'overview': {'n': NB_OVERVIEW, 'by': {s['ctx']: {k: [round(v) for v in arr] for k, arr in ov[s['ctx']].items()} for s in sessions}},
           'costalls': found, 'statements': sql}
    json.dump(doc, open(out, 'w'), separators=(',', ':'))
    print(f'span {span/1e6:.3f} s, response {res_us/1e6:.3f} s, {len(found)} co-stalls, any at random {any_hit}/{SHUFFLES}')
    for f in found:
        print(f"  #{f['n']} {f['from']/1e6:.3f}-{f['to']/1e6:.3f} s  sessions {[sessions[i]['label'] for i in f['sessions']]}  "
              f"stall {f['stallUs']/1000:.1f} ms  wider at random {f['widerAtRandom']}/{SHUFFLES}")
        for d in f['detail']:
            print('     ', sessions[d['session']]['label'], d['stallUs'], d['by'][:4])


if __name__ == '__main__':
    main()
