"""Object map: tables, indexes and joins as the trace's row-source plans show them.
usage: python3.12 extract.py <export dir>   -> data.json next to this file; then python3.12 build.py
export:  bin/mtkprof export testdata/sets/workload/*.trc -o <export dir>"""
import json, sys, itertools
from pathlib import Path
import numpy as np
import pandas as pd

src = Path(sys.argv[1])
p = pd.read_csv(src / 'plan_lines.csv')
w = pd.read_csv(src / 'waits.csv', low_memory=False)

# self time = line - direct children, clamped at 0 (time_us is inclusive)
kid = p.groupby(['plan_id', 'parent_id'])['time_us'].sum().to_dict()
p['self_us'] = [max(0, t - kid.get((a, b), 0)) for a, b, t in zip(p.plan_id, p.id, p.time_us)]
p['object_name'] = p.object_name.fillna('')

def path_of(op):
    if op.startswith('TABLE ACCESS') and op.endswith('FULL'): return 'full'
    if op.startswith('TABLE ACCESS BY') and 'ROWID' in op: return 'rowid'
    if op.startswith('INDEX'): return 'iunique' if 'UNIQUE' in op else 'irange'
    if op.startswith(('LOAD', 'UPDATE', 'DELETE', 'INSERT', 'MERGE')): return 'dml'
    return 'other'
p['path'] = p.operation.map(path_of)

plans = {pid: {r.id: r for r in g.itertuples()} for pid, g in p.groupby('plan_id')}

# index -> table: the INDEX line's parent is an access by rowid (or UPDATE/DELETE) of table T
evidence = {}
for lines in plans.values():
    for r in lines.values():
        par = lines.get(r.parent_id)
        if r.path in ('irange', 'iunique') and r.object_name and par is not None and par.object_name \
           and (par.path == 'rowid' or par.operation.startswith(('UPDATE', 'DELETE'))):
            evidence.setdefault(r.object_name, {}).setdefault(par.object_name, set()).add(
                'rowid' if par.path == 'rowid' else 'dml')
index_of = {i: sorted(t)[0] for i, t in evidence.items()}
ambiguous = {i: sorted(t) for i, t in evidence.items() if len(t) > 1}

names = sorted(set(p.object_name) - {''})
node_of = {n: index_of.get(n, n) for n in names}

owners = p[p.object_name != ''].groupby('object_name').owner.apply(lambda s: set(s.dropna())).to_dict()
def dictionary(n):
    if owners.get(n): return owners[n] <= {'SYS'}
    return '$' in n or n.startswith('I_')
def kind(n):
    ops = set(p[p.object_name == n].operation)
    if ops == {'SEQUENCE'}: return 'sequence'
    if all(o.startswith('INDEX') for o in ops): return 'index'
    return 'table'

# joins: lowest common ancestor of two object lines of one plan dump is a join operation
def chain(lines, i):
    out = []
    while i in lines:
        out.append(i); i = lines[i].parent_id
    return out
JOINS = ('NESTED LOOPS', 'HASH JOIN', 'MERGE JOIN')
edges = {}
for lines in plans.values():
    objs = [r for r in lines.values() if r.object_name]
    for a, b in itertools.combinations(objs, 2):
        na, nb = node_of[a.object_name], node_of[b.object_name]
        if na == nb: continue
        ca, cb = chain(lines, a.id), set(chain(lines, b.id))
        lca = next((i for i in ca if i in cb), None)
        if lca is None or not lines[lca].operation.startswith(JOINS): continue
        edges.setdefault(tuple(sorted((na, nb))), {}).setdefault(int(lines[lca].statement_id), set()).add(lines[lca].operation)

# sequence under a DML line: "NEXTVAL for the insert into T" (not a join)
feeds = {}
for lines in plans.values():
    for r in lines.values():
        if r.operation == 'SEQUENCE' and r.object_name:
            i = r.parent_id
            while i in lines and not (lines[i].path == 'dml' and lines[i].object_name):
                i = lines[i].parent_id
            if i in lines:
                feeds.setdefault((r.object_name, lines[i].object_name), set()).add(int(r.statement_id))

# waits by object: idle and network waits carry a stale obj#, so they are not the object's
obj_name = p[p.object_name != ''].drop_duplicates('obj').set_index('obj').object_name.to_dict()
ow = w[(w.obj > 0) & ~w.wait_class.isin(['Idle', 'Network'])]
wait_by_name = ow.assign(n=ow.obj.map(obj_name)).groupby('n').ela_us.sum().to_dict()
stale = w[(w.obj > 0) & w.wait_class.isin(['Idle', 'Network'])]
stale_us = stale.assign(n=stale.obj.map(obj_name)).groupby('n').ela_us.sum().to_dict()

PATHS = ['full', 'irange', 'iunique', 'rowid', 'dml', 'other']
def cells(sel):
    out = {}
    for path, g in sel.groupby('path'):
        out[path] = dict(st=int(g.statement_id.nunique()), rows=int(g.rows.sum()), us=int(g.self_us.sum()),
                         ops=sorted({o.split()[0] for o in g.operation}) if path == 'dml' else [],
                         cr=int(max(0, sum(r.cr - sum(c.cr for c in plans[r.plan_id].values() if c.parent_id == r.id) for r in g.itertuples()))))
    return out

nodes = []
for n in sorted(set(node_of.values())):
    idx = sorted(i for i, t in index_of.items() if t == n)
    sel = p[p.object_name.isin([n] + idx)]
    access = sel[sel.path.isin(['full', 'rowid']) | ((sel.path.isin(['irange', 'iunique'])) & (kind(n) == 'index'))]
    nodes.append(dict(
        name=n, kind=kind(n), dict=dictionary(n),
        us=int(sel.self_us.sum()), st=int(sel.statement_id.nunique()), rows=int(access.rows.sum()),
        wait_us=int(sum(wait_by_name.get(x, 0) for x in [n] + idx)),
        own=cells(p[p.object_name == n]), total=cells(sel),
        indexes=[dict(name=i, evidence=sorted(evidence[i][n]), us=int(p[p.object_name == i].self_us.sum()),
                      st=int(p[p.object_name == i].statement_id.nunique()), own=cells(p[p.object_name == i]),
                      wait_us=int(wait_by_name.get(i, 0))) for i in idx]))
byname = {n['name']: n for n in nodes}

app = [n['name'] for n in nodes if not n['dict']]
E = [dict(a=a, b=b, st=len(s), methods=pd.Series([m for v in s.values() for m in v]).value_counts().to_dict(),
          statements=sorted(s), dict=byname[a]['dict'] and byname[b]['dict'],
          cross=byname[a]['dict'] != byname[b]['dict']) for (a, b), s in sorted(edges.items())]
F = [dict(seq=s, table=t, st=len(v)) for (s, t), v in sorted(feeds.items())]

# deterministic spring layout of the application nodes (fixed seed), unit square
rng = np.random.default_rng(7)
pos = rng.random((len(app), 2))
links = [(app.index(e['a']), app.index(e['b']), 2.0) for e in E if e['a'] in app and e['b'] in app] + \
        [(app.index(f['seq']), app.index(f['table']), 1.0) for f in F if f['seq'] in app and f['table'] in app]
for step in range(600):
    d = pos[:, None, :] - pos[None, :, :]
    r = np.linalg.norm(d, axis=2) + np.eye(len(app))
    f = (d / r[..., None] * (0.06 / r)[..., None]).sum(1) - 0.15 * (pos - 0.5)
    for i, j, k in links:
        v = pos[j] - pos[i]; dist = np.linalg.norm(v)
        f[i] += k * v * (dist - 0.35) / dist; f[j] -= k * v * (dist - 0.35) / dist
    pos += f * 0.02 * (1 - step / 600)
# principal axis horizontal, then stretch to the box
c = pos - pos.mean(0)
_, _, vt = np.linalg.svd(c); c = c @ vt.T
span = np.ptp(c, axis=0); c = (c - c.min(0)) / np.where(span == 0, 1, span)
biggest = max(app, key=lambda n: byname[n]['us'])
if c[app.index(biggest), 0] > 0.5: c[:, 0] = 1 - c[:, 0]
for n, (x, y) in zip(app, c): byname[n]['x'], byname[n]['y'] = round(float(x), 4), round(float(y), 4)

obj_lines = p[p.object_name != '']
other = p[p.object_name == ''].groupby('operation').self_us.sum().sort_values(ascending=False)
d = [n for n in nodes if n['dict']]
per_stmt_full = obj_lines[obj_lines.path == 'full'].groupby(['object_name', 'statement_id']).rows.sum()
data = dict(
    fixture=src.name, nodes=nodes, edges=E, feeds=F,
    totals=dict(
        plan_lines=len(p), dumps=int(p.plan_id.nunique()), statements=int(p.statement_id.nunique()),
        all_self_us=int(p.self_us.sum()), obj_self_us=int(obj_lines.self_us.sum()),
        app_self_us=int(sum(n['us'] for n in nodes if not n['dict'])),
        other_ops=[[k, int(v)] for k, v in other.head(4).items()],
        dict_objects=int(sum(1 + len(n['indexes']) for n in d)), dict_tables=sum(n['kind'] == 'table' for n in d),
        dict_loose_indexes=sum(n['kind'] == 'index' for n in d),
        dict_us=int(sum(n['us'] for n in d)), dict_wait_us=int(sum(n['wait_us'] for n in d)),
        dict_st=int(obj_lines[obj_lines.object_name.map(lambda n: byname[node_of[n]]['dict'])].statement_id.nunique()),
        app_wait_us=int(sum(n['wait_us'] for n in nodes if not n['dict'])),
        stale_us={k: int(v) for k, v in stale_us.items()},
        top_full={k: sorted([int(x) for x in per_stmt_full.loc[k]], reverse=True) for k in per_stmt_full.index.get_level_values(0).unique() if not dictionary(k)},
        ambiguous=ambiguous))
Path(__file__).with_name('data.json').write_text(json.dumps(data, indent=1, sort_keys=True))
t = data['totals']
print({k: t[k] for k in t})
for n in nodes:
    if not n['dict']: print(n['name'], n['kind'], n['us'], n['st'], n['rows'], n['wait_us'], n['total'], [(i['name'], i['evidence']) for i in n['indexes']])
print(E); print(F)
