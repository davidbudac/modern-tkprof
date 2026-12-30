#!/usr/bin/env python3.12
"""Queue concept: TX row lock waits grouped by locked resource.

Input: CSV export of testdata/sets/lock_episodes_big
  bin/mtkprof export testdata/sets/lock_episodes_big/*.trc -o <dir>
  python3.12 extract.py <dir> && python3.12 build.py
"""
import json, sys
from pathlib import Path
import pandas as pd

src = Path(sys.argv[1])
rd = lambda n: pd.read_csv(src / n)
waits, calls, ctx = rd('waits.csv'), rd('calls.csv'), rd('contexts.csv')

sess = dict(zip(ctx.context_id, ctx.session_id.astype(str)))
label = {str(r.session_id): r.client_id.replace('mtk_client_lb_', '') for r in ctx.itertuples()}

w = waits[waits.event == 'enq: TX - row lock contention'].copy()
w['s'] = w.tim - w.ela_us
w['sid'] = w.context_id.map(sess)
t0 = int(waits.tim.min())
x = calls[calls.kind == 'XCTEND']
commits = sorted((int(r.tim) - t0, label[sess[r.context_id]]) for r in x.itertuples())

def p1dec(p1):
    p1 = int(p1)
    return chr(p1 >> 24) + chr(p1 >> 16 & 255), p1 & 0xffff
kinds = sorted({p1dec(v) for v in w.p1})

res = []
for (p2, p3), g in w.groupby(['p2', 'p3']):
    bars = []
    for r in g.sort_values('s').itertuples():
        s, e = int(r.s) - t0, int(r.tim) - t0
        before = [c for c in commits if c[0] <= e]
        last = before[-1] if before else None
        bars.append(dict(w=label[r.sid], s=s, e=e, d=int(r.ela_us),
                         lag=None if last is None else e - last[0],
                         by=None if last is None else last[1],
                         at=None if last is None else last[0],
                         in2ms=any(0 <= e - c[0] <= 2000 for c in commits)))
    ev = sorted([(b['s'], 1) for b in bars] + [(b['e'], -1) for b in bars])
    depth = mx = 0
    for _, d in ev:
        depth += d
        mx = max(mx, depth)
    res.append(dict(name=f'TX {int(p2) >> 16}.{int(p2) & 0xffff}.{int(p3)}', bars=bars,
                    waiters=len({b['w'] for b in bars}), waits=len(bars), maxdepth=mx,
                    total=sum(b['d'] for b in bars),
                    s=min(b['s'] for b in bars), e=max(b['e'] for b in bars)))
res.sort(key=lambda r: r['s'])

top = sorted(res, key=lambda r: (-r['waiters'], -r['total']))[:3]
zoom = []
for r in top:
    b = r['bars']                      # arrival order
    rel = sorted(v['e'] for v in b)
    gaps = [q - p for p, q in zip(rel, rel[1:])]
    lo, hi = r['s'], r['e']
    # waiters that wake before the previous waiter has ended its own transaction
    early = pairs = 0
    for p, q in zip(b, b[1:]):
        own = [c[0] for c in commits if c[1] == p['w'] and c[0] >= p['e']]
        pairs += 1
        early += bool(own) and q['e'] < own[0]
    zoom.append(dict(
        name=r['name'], bars=b, s=lo, e=hi, total=r['total'],
        spread=b[-1]['s'] - b[0]['s'], relspread=rel[-1] - rel[0],
        gapmin=min(gaps), gapmax=max(gaps),
        fifo=[v['e'] for v in b] == rel,
        in2ms=sum(v['in2ms'] for v in b),
        lastby=sorted({v['by'] for v in b}),
        lagmin=min(v['lag'] for v in b), lagmax=max(v['lag'] for v in b),
        firstlag=b[0]['lag'], firstby=b[0]['by'], early=early, pairs=pairs,
        commits=[c for c in commits if lo <= c[0] <= hi + 1000]))

for z in zoom:
    first = min(b['e'] for b in z['bars'])
    last = max(b['e'] for b in z['bars'])
    hc = max(c[0] for c in commits if c[1] == 'holder' and c[0] <= first)
    z['holdercommit'] = hc
    z['lasttail'] = last - hc
    members = {b['w'] for b in z['bars']}
    # short re-queues: members that wait again, on another resource, while the queue drains
    again = [(r['name'], b['w'], b['d']) for r in res if r['name'] != z['name']
             for b in r['bars'] if b['w'] in members and first <= b['s'] <= last + 1000]
    z['again'] = again
    # does each waiter commit after its own release and before the queue is done?
    z['own'] = [min((c[0] for c in commits if c[1] == b['w'] and c[0] >= b['e']), default=None) for b in z['bars']]
out = dict(res=res, zoom=zoom, commits=commits, kinds=kinds,
           labels=sorted(set(label.values()), key=lambda l: (l[0] != 'h', len(l), l)),
           nwaits=len(w), total=int(w.ela_us.sum()), nsess=int(w.sid.nunique()),
           ntraced=int(ctx.session_id.nunique()), t1=int(waits.tim.max()) - t0)
Path(__file__).with_name('data.json').write_text(json.dumps(out, separators=(',', ':')))

q = [r for r in res if r['waiters'] >= 2]
print(len(res), 'resources;', len(q), 'queues;', len(res) - len(q), 'single;', kinds)
print('waits', len(w), w.ela_us.sum() / 1e6)
for r in res:
    print(f"{r['name']:18} {r['s']/1e6:9.4f} {r['e']/1e6:9.4f} n={r['waiters']} waits={r['waits']} d={r['maxdepth']} tot={r['total']/1e6:.4f}",
          ' '.join(b['w'] for b in r['bars'])[:60], '| woke after', sorted({b['by'] for b in r['bars']}),
          'commit@', sorted({round(b['at']/1e6, 4) for b in r['bars'] if b['at'] is not None})[:4],
          'lag', max(b['lag'] or 0 for b in r['bars']))
for z in zoom:
    print({k: v for k, v in z.items() if k not in ('bars', 'commits', 'own')})
    rel = sorted(b['e'] for b in z['bars'])
    print(' gaps', [b - a for a, b in zip(rel, rel[1:])])
    for b in z['bars']:
        print('  ', b['w'], (b['s'] - z['s']) / 1e3, (b['e'] - z['s']) / 1e3, b['d'] / 1e3, b['by'], b['lag'])
    print(' commits', [((c - z['s']) / 1e3, n) for c, n in z['commits']])
