import json, os, sys, io, contextlib
src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'validate.py')).read()
a = "        widest = max((b - a for a, b in got), default=0)\n"
assert src.count(a) == 1
src = src.replace(a, a + "        WIDEST.append(widest)\n")
a = """        print(f"verdict: {'PASS' if ok else 'FAIL'}: recall {found}/{counted} (want at least 80 %), {len(outside)} outside (want 0)")\n"""
assert src.count(a) == 1
src = src.replace(a, a + "    DUMP.update(locals())\n")
src = src.replace("if __name__ == '__main__':\n    main()", "")
g = {'WIDEST': [], 'DUMP': {}, '__name__': 'x'}
exec(compile(src, 'validate.py', 'exec'), g)
X = sys.argv[1] if len(sys.argv) > 1 else '/tmp/lk'  # mtkprof export -o X <set>; mtkprof json -facts=false -o X.json <set>
sys.argv = ['v', X, X + '.json', '--truth', 'mtk_lk_holder']
with contextlib.redirect_stdout(io.StringIO()):
    g['main']()
d, W = g['DUMP'], g['WIDEST']
lo, hi = 20550, 21850  # ms from the first row: the 1.0 s episode
names = {}
for s, nm in d['label'].items():
    names[s] = 'holder' if 'holder' in nm else nm.split('_lk_')[1].replace('.trc', '')
waits = {}
for w in d['ws']:
    c = w['context_id']
    if c not in d['sess_of'] or w['idle'] == '1' or int(w['ela_us']) == 0:
        continue
    e, end = int(w['ela_us']), d['rel'](w['tim'])
    a, b = (end - e) / 1000, end / 1000
    if b > lo and a < hi:
        waits.setdefault(d['sess_of'][c], []).append([round(max(a, lo), 2), round(min(b, hi), 2), w['event']])
out = {'lo': lo, 'hi': hi, 'W': 25, 'K': 3, 'sessions': []}
order = sorted(names, key=lambda s: (names[s] != 'holder', names[s]))
for s in order:
    out['sessions'].append({'name': names[s], 'waits': waits.get(s, []),
                            'stretches': [[a, b] for a, b in d['per'][s] if b > lo and a < hi]})
ep = [e for e in d['episodes'] if e[1] / 1000 > lo and e[0] / 1000 < hi][0]
out['lock'] = [ep[0] / 1000, ep[1] / 1000]
out['costalls'] = [{'n': i + 1, 'a': a, 'b': b, 'beat': d['beat'][i], 'gated': d['gated'][i]} for i, (a, b) in enumerate(d['obs'])]
cnt = []
for t in range(lo, hi):
    cnt.append(sum(1 for ss in d['per'] if any(x <= t < y for x, y in ss)))
out['count'] = cnt
out['widest'] = W
json.dump(out, open('costall.json', 'w'))
print('sessions', [ (x['name'], len(x['waits']), len(x['stretches'])) for x in out['sessions']])
print('lock', out['lock'], 'costalls in window', [c for c in out['costalls'] if c['b'] > lo and c['a'] < hi])
import collections
print('max count', max(cnt), 'widest per rotation: max', max(W), 'p99', sorted(W)[989], 'median', sorted(W)[500], 'zeros', W.count(0))
