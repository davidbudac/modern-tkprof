"""usage: python3.12 extract.py <mtkprof export dir>   -> data.json next to this file.
Rebuild the export with: bin/mtkprof export testdata/big/demo/pool/*.trc -o <dir>"""
import json, os, sys
import numpy as np, pandas as pd

d = sys.argv[1]
calls = pd.read_csv(f'{d}/calls.csv')
waits = pd.read_csv(f'{d}/waits.csv')
stmts = pd.read_csv(f'{d}/statements.csv')
ncur = calls.cursor_id[calls.kind == 'PARSE'].nunique()

# One execution = the calls sharing (cursor_id, exec_no); cursor_id is unique across the files of a set.
# The PARSE (exec_no 0) is counted with the cursor's first execution.
x = calls[calls.kind.isin(['PARSE', 'EXEC', 'FETCH'])].copy()
first = x[x.kind != 'PARSE'].groupby('cursor_id').exec_no.min()
parse = x.kind == 'PARSE'
x.loc[parse, 'exec_no'] = x.cursor_id[parse].map(first).fillna(0).astype(int)
assert x.groupby(['cursor_id', 'exec_no']).statement_id.nunique().max() == 1

# ela_us and cpu_us include recursive calls, waits are a call's own: add the descendants' waits.
parent = {int(a): int(b) for a, b in zip(calls.call_id, calls.parent_call_id) if not np.isnan(b)}
w = waits[(waits.between_calls == 0) & waits.call_id.notna()].copy()
w['role_cls'] = np.where((w.idle == 1) | (w.wait_class == 'Idle'), 'Idle', w.wait_class)
own = {}
for cid, cls, ev, us in zip(w.call_id, w.role_cls, w.event, w.ela_us):
    own.setdefault(int(cid), []).append((cls, ev, us))
inc = {}
for cid, lst in own.items():
    a = cid
    while a is not None:
        inc.setdefault(a, []).extend(lst)
        a = parent.get(a)

ROLE = {'User I/O': 'userio', 'System I/O': 'sysio', 'Commit': 'commit', 'Concurrency': 'concurrency',
        'Network': 'network', 'Idle': 'idle'}  # as web/src/lib/components/colors.ts: the rest is "other"
ex = []
for key, g in x.groupby(['cursor_id', 'exec_no'], sort=False):
    ela, cpu = int(g.ela_us.sum()), int(g.cpu_us.sum())
    ev = {}
    for cid in g.call_id:
        for cls, name, us in inc.get(cid, []):
            ev[(cls, name)] = ev.get((cls, name), 0) + us
    wt = sum(ev.values())
    off = max(0, ela - cpu - wt)
    top = max(ev.items(), key=lambda kv: kv[1]) if ev else None
    role, name = 'cpu', 'CPU'
    best = cpu
    if top and top[1] > best:
        best, name = top[1], top[0][1]
        role = ROLE.get(top[0][0], 'other')
    if off > best:
        best, name, role = off, 'not accounted for', 'off'
    g2 = g.sort_values('tim')
    start = int((g2.tim - g2.ela_us).min())
    ex.append(dict(sql_id=g.sql_id.iloc[0], sid=int(g.statement_id.iloc[0]), ela=ela, cpu=cpu, wait=wt, role=role, ev=name,
                   start=start, depth=int(g.depth.iloc[0]), calls=[int(c) for c in g.call_id]))
e = pd.DataFrame(ex)
t0 = int((calls.tim - calls.ela_us).min())
span = (int(calls.tim.max()) - t0) / 1e6
e['t'] = (e.start - t0) / 1e6

st = e.groupby('sql_id').ela.agg(n='size', total='sum', med='median', max='max')
st['p99'] = e.groupby('sql_id').ela.quantile(.99)
st = st[(st.n >= 20) & (st.index != 'unknown')].sort_values('total', ascending=False)
shown = st.head(12)

def tail_share(v, frac):
    v = np.sort(v)[::-1]
    k = max(1, int(np.ceil(len(v) * frac)))
    return float(v[:k].sum() / v.sum()), k

def bursts(t, gap=1.0):
    """groups of start times separated by more than gap seconds"""
    out = []
    for v in sorted(t):
        if out and v - out[-1][1] <= gap:
            out[-1][1] = v; out[-1][2] += 1
        else:
            out.append([v, v, 1])
    return out

rows = []
for sid, r in shown.iterrows():
    z = e[e.sql_id == sid].sort_values('t')
    text = ' '.join(str(stmts[stmts.sql_id == sid].sql_text.iloc[0]).split())
    s1, k1 = tail_share(z.ela.values, .01)
    s5, k5 = tail_share(z.ela.values, .05)
    slow = z[z.ela > 10 * r.med]
    rows.append(dict(
        sql_id=sid, text=text, n=int(r.n), total=int(r.total), med=float(r.med), p99=float(r.p99), max=int(r['max']),
        ratio=float(r['max'] / r.med), share1=s1, k1=k1, share5=s5, k5=k5, depth=int(z.depth.iloc[0]),
        slow_n=int(len(slow)), slow_share=float(slow.ela.sum() / r.total), slow_bursts=bursts(slow.t),
        slow_ev=slow.ev.value_counts().to_dict(), fast_ev=z[z.ela <= 10 * r.med].ev.value_counts().to_dict(),
        # [elapsed us, role, start s]
        d=[[int(a), b, round(float(c), 3)] for a, b, c in zip(z.ela, z.role, z.t)],
    ))
tails = [r['sql_id'] for r in sorted(rows, key=lambda r: -r['ratio'])[:2]]

# the slow executions (over 10 x median) of the two tail statements: is one's time inside the other's?
def slow_of(sid):
    r = st.loc[sid]
    return e[(e.sql_id == sid) & (e.ela > 10 * r.med)].sort_values('t')
def inside(a, b):
    "does a call of execution b descend from a call of execution a"
    for c in b:
        while c is not None:
            if c in a:
                return True
            c = parent.get(c)
    return False
A, B = slow_of(tails[0]), slow_of(tails[1])
nest = []
for _, p_ in pd.concat([A, B]).iterrows():
    for _, c_ in pd.concat([A, B]).iterrows():
        if p_.sql_id != c_.sql_id and inside(set(p_.calls), c_.calls):
            nest.append(dict(outer=p_.sql_id, outer_us=int(p_.ela), inner=c_.sql_id, inner_us=int(c_.ela), t=float(p_.t)))
contexts = pd.read_csv(f'{d}/contexts.csv')
meta = dict(files=int(contexts.process.nunique()), span=span,
            executions=int(len(e)), eligible=int(len(st)), shown_total=int(shown.total.sum()), eligible_total=int(st.total.sum()), tails=tails, nest=nest)
out = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data.json')
json.dump(dict(meta=meta, rows=rows), open(out, 'w'), separators=(',', ':'))
print(json.dumps(meta))
for r in rows:
    print(r['sql_id'], r['n'], 'med %.0f p99 %.0f max %d x%.0f s1 %.2f(%d) s5 %.2f(%d)' % (r['med'], r['p99'], r['max'], r['ratio'], r['share1'], r['k1'], r['share5'], r['k5']),
          'slow', r['slow_n'], '%.2f' % r['slow_share'], [(round(a, 2), round(b, 2), n) for a, b, n in r['slow_bursts']][:12], r['slow_ev'], 'fast', dict(list(r['fast_ev'].items())[:3]), r['text'][:60])
for n in nest: print('nest', n)
for r in rows:
    if r['sql_id'] in tails: print(r['sql_id'], [(round(t, 2), v) for v, _, t in r['d'] if v > 10 * r['med']])
print('cgn roles', pd.Series([(b) for a, b, c in rows[1]['d']]).value_counts().to_dict(), sorted(a for a, b, c in rows[1]['d'])[:40:4])
print('size', os.path.getsize(out))
