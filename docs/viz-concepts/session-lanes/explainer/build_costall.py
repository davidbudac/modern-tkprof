import json, math, html
d = json.load(open('costall.json'))
T0 = d['lock'][0]                      # ms: the holder takes the lock
lo, hi = d['lo'] - T0, d['hi'] - T0
LW, PW = 58, 650                       # label column, plot width (viewBox units)
X = lambda t: LW + (t - T0 - lo) / (hi - lo) * PW
esc = html.escape
lane_h, top = 26, 34
S = d['sessions']
cs = {c['n']: c for c in d['costalls']}
c7, c5, c6 = cs[7], cs[5], cs[6]
color = lambda ev: 'var(--c-lock)' if ev.startswith('enq') else 'var(--c-lfs)' if ev == 'log file sync' else 'var(--c-other)'
H1 = top + len(S) * lane_h + 26
o = [f'<svg viewBox="0 0 720 {H1}" role="img" aria-label="Seven sessions around a one-second row lock">']
# co-stall bands across the lanes
def band(c, strong, label, sub):
    x1, x2 = X(c['a']), max(X(c['b']), X(c['a']) + 2)
    o.append(f'<rect x="{x1:.1f}" y="{top - 4}" width="{x2 - x1:.1f}" height="{len(S) * lane_h + 4}" class="{"band strong" if strong else "band"}"><title>{esc(label)} {esc(sub)}</title></rect>')
band(c7, True, 'co-stall #7:', f"{c7['b'] - c7['a']} ms, reported")
band(c5, False, 'co-stall #5:', f"{c5['b'] - c5['a']} ms, not reported")
band(c6, False, 'co-stall #6:', f"{c6['b'] - c6['a']} ms, not reported")
o.append(f'<text x="{(X(c7["a"]) + X(c7["b"])) / 2:.1f}" y="{top - 20}" text-anchor="middle" class="lab strong-t">#7 · {c7["b"] - c7["a"]} ms · reported</text>')
o.append(f'<text x="{(X(c7["a"]) + X(c7["b"])) / 2:.1f}" y="{top - 8}" text-anchor="middle" class="lab">3 sessions stalled at once, then up to 7</text>')
o.append(f'<text x="{X(c5["a"]):.1f}" y="{top - 8}" text-anchor="middle" class="lab">#5</text>')
o.append(f'<text x="{X(c6["a"]):.1f}" y="{top - 8}" text-anchor="middle" class="lab">#6</text>')
for i, s in enumerate(S):
    y = top + i * lane_h
    o.append(f'<line x1="{LW}" x2="{LW + PW}" y1="{y + lane_h:.1f}" y2="{y + lane_h:.1f}" class="grid"/>')
    o.append(f'<text x="{LW - 8}" y="{y + lane_h / 2 + 4:.1f}" text-anchor="end" class="name">{esc(s["name"])}</text>')
    for a, b in s['stretches']:
        o.append(f'<rect x="{X(a):.1f}" y="{y + 3}" width="{max(1.5, X(b) - X(a)):.1f}" height="{lane_h - 6}" rx="2" class="stretch"><title>{esc(s["name"])}: stalling stretch, {b - a} ms</title></rect>')
    if s['name'] == 'holder':
        x1, x2 = X(d['lock'][0]), X(d['lock'][1])
        o.append(f'<rect x="{x1:.1f}" y="{y + 3}" width="{x2 - x1:.1f}" height="{lane_h - 6}" rx="3" class="hold"><title>holder: keeps the row locked from UPDATE to COMMIT, {d["lock"][1] - d["lock"][0]:.0f} ms (idle for itself: it sleeps)</title></rect>')
        o.append(f'<text x="{x1 + 6:.1f}" y="{y + lane_h / 2 + 4:.1f}" class="lab in">holds the row lock: UPDATE … COMMIT (1.0 s)</text>')
    for a, b, ev in s['waits']:
        w = max(2.0, X(b) - X(a))
        o.append(f'<rect x="{X(a):.1f}" y="{y + 7}" width="{w:.1f}" height="{lane_h - 14}" rx="2" fill="{color(ev)}"><title>{esc(s["name"])}: {esc(ev)}, {b - a:.1f} ms</title></rect>')
    if s['name'] == 'w4':
        a = s['waits'][0][0]
        o.append(f'<text x="{X(a) + 6:.1f}" y="{y + lane_h / 2 + 4:.1f}" class="lab on">enq: TX – waits for the holder’s row</text>')
    if s['name'] == 'w1':
        a, b, _ = s['waits'][2]
        o.append(f'<text x="{X(b) + 5:.1f}" y="{y + lane_h / 2 + 4:.1f}" class="lab">log file sync (a commit), {b - a:.0f} ms</text>')
ya = top + len(S) * lane_h
for t in range(0, 1001, 200):
    o.append(f'<line x1="{X(t + T0):.1f}" x2="{X(t + T0):.1f}" y1="{ya}" y2="{ya + 4}" class="axis"/><text x="{X(t + T0):.1f}" y="{ya + 16}" text-anchor="middle" class="tick">{t} ms</text>')
o.append('</svg>')
lanes = '\n'.join(o)

# sessions stalled at once
cnt = d['count']
H2, py0, ph = 112, 10, 78
Y = lambda v: py0 + ph - v / 7 * ph
o = [f'<svg viewBox="0 0 720 {H2}" role="img" aria-label="Sessions stalled at once">']
for v in (0, 3, 7):
    o.append(f'<text x="{LW - 8}" y="{Y(v) + 4:.1f}" text-anchor="end" class="tick">{v}</text>')
o.append(f'<line x1="{LW}" x2="{LW + PW}" y1="{Y(0):.1f}" y2="{Y(0):.1f}" class="axis"/>')
pts, prev = [], None
for i, v in enumerate(cnt + [cnt[-1]]):
    t = d['lo'] + i
    if v != prev:
        if prev is not None:
            pts.append(f'{X(t):.1f},{Y(prev):.1f}')
        pts.append(f'{X(t):.1f},{Y(v):.1f}')
        prev = v
pts.append(f'{X(d["hi"]):.1f},{Y(prev):.1f}')
o.append(f'<polygon points="{X(d["lo"]):.1f},{Y(0):.1f} {" ".join(pts)} {X(d["hi"]):.1f},{Y(0):.1f}" class="area"/>')
o.append(f'<polyline points="{" ".join(pts)}" class="cline"/>')
for c in (c5, c6, c7):
    x1, x2 = X(c['a']), max(X(c['b']), X(c['a']) + 2)
    o.append(f'<rect x="{x1:.1f}" y="{Y(7):.1f}" width="{x2 - x1:.1f}" height="{ph:.1f}" class="{"band strong" if c["gated"] else "band"}"><title>co-stall #{c["n"]}: {c["b"] - c["a"]} ms</title></rect>')
o.append(f'<line x1="{LW}" x2="{LW + PW}" y1="{Y(3):.1f}" y2="{Y(3):.1f}" class="k"/>')
o.append(f'<text x="{LW + 6}" y="{Y(3) - 5:.1f}" class="lab">K = 3: a co-stall while the line is at or above</text>')
o.append('</svg>')
count = '\n'.join(o)

# chance test: rotations whose widest co-stall is at least x wide
W = d['widest']
N = len(W)
XM = 380
H3, qy0, qh = 176, 30, 108
XX = lambda x: LW + x / XM * PW
YL = lambda n: qy0 + qh - (math.log10(n) / 3) * qh if n >= 1 else qy0 + qh + 16  # 1..1000 on a log scale, 0 below it
o = [f'<svg viewBox="0 0 720 {H3}" role="img" aria-label="Chance test: rotations whose widest co-stall is at least this wide">']
for n, lab in ((1000, '1000'), (100, '100'), (10, '10'), (1, '1'), (0, '0')):
    o.append(f'<line x1="{LW}" x2="{LW + PW}" y1="{YL(n):.1f}" y2="{YL(n):.1f}" class="grid"/><text x="{LW - 8}" y="{YL(n) + 4:.1f}" text-anchor="end" class="tick">{lab}</text>')
for x in range(0, XM + 1, 50):
    o.append(f'<text x="{XX(x):.1f}" y="{qy0 + qh + 34}" text-anchor="middle" class="tick">{x} ms</text>')
sw = sorted(W)
pts = []
for x in range(0, XM + 1):
    n = sum(1 for w in sw if w >= x)
    pts.append((x, n))
path, prev = [], None
for x, n in pts:
    if prev is None:
        path.append(f'{XX(x):.1f},{YL(n):.1f}')
    elif n != prev:
        path.append(f'{XX(x):.1f},{YL(prev):.1f}')
        path.append(f'{XX(x):.1f},{YL(n):.1f}')
    prev = n
path.append(f'{XX(XM):.1f},{YL(prev):.1f}')
o.append(f'<polyline points="{" ".join(path)}" class="surv"/>')
o.append(f'<line x1="{LW}" x2="{LW + PW}" y1="{YL(10):.1f}" y2="{YL(10):.1f}" class="k"/>')
o.append(f'<text x="{LW + PW}" y="{YL(10) - 5:.1f}" text-anchor="end" class="lab">gate: reported only below 10 of 1000</text>')
for c, dx, anchor in ((c5, 8, 'start'), (c6, 8, 'start'), (c7, -8, 'end')):
    w, b = c['b'] - c['a'], c['beat']
    cx, cy = XX(w), YL(b)
    o.append(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="5" class="{"dot strong" if c["gated"] else "dot"}"><title>co-stall #{c["n"]}: {w} ms; {b} of 1000 rotations had one at least as wide</title></circle>')
    if c['gated']:
        o.append(f'<text x="{LW + PW:.1f}" y="{cy - 24:.1f}" text-anchor="end" class="lab strong-t">#{c["n"]}: {w} ms</text>')
        o.append(f'<text x="{LW + PW:.1f}" y="{cy - 10:.1f}" text-anchor="end" class="lab strong-t">{b} of 1000 → reported</text>')
    else:
        o.append(f'<text x="{cx + dx:.1f}" y="{cy - 8:.1f}" text-anchor="{anchor}" class="lab">#{c["n"]}: {w} ms, beaten in {b} of 1000</text>')
o.append(f'<text x="{XX(max(W)) - 6:.1f}" y="{YL(1) + 12:.1f}" text-anchor="end" class="lab">widest in all 1000 rotations: {max(W)} ms</text>')
o.append('</svg>')
chance = '\n'.join(o)

page = f'''<!doctype html><html><head><meta charset="utf-8"><style>
.cv {{ --c-lock: #6a4ce2; --c-lfs: #f47230; --c-other: color-mix(in srgb, var(--foreground) 45%, transparent);
  --tint: color-mix(in srgb, var(--foreground) 7%, transparent); --tint2: color-mix(in srgb, var(--foreground) 16%, transparent);
  font-size: 13px; line-height: 1.45; }}
@media (prefers-color-scheme: dark) {{ .cv {{ --c-lock: #9887ef; --c-lfs: #e76624; }} }}
:root[data-theme="dark"] .cv, .dark .cv {{ --c-lock: #9887ef; --c-lfs: #e76624; }}
.cv p {{ margin: 0 0 10px; }}
.cv .lead {{ font-size: 14px; }}
.cv .steps {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; margin: 4px 0 18px; }}
.cv .step {{ background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 10px 12px; }}
.cv .step b {{ display: block; margin-bottom: 2px; }}
.cv .step span {{ color: var(--muted-foreground); font-size: 12px; }}
.cv h4 {{ margin: 16px 0 2px; font-size: 13px; font-weight: 600; }}
.cv .sub {{ color: var(--muted-foreground); font-size: 12px; margin: 0 0 6px; }}
.cv svg {{ width: 100%; height: auto; display: block; overflow: visible; }}
.cv .legend {{ display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 12px; color: var(--muted-foreground); margin: 2px 0 6px; }}
.cv .legend i {{ display: inline-block; width: 12px; height: 10px; border-radius: 2px; margin-right: 5px; vertical-align: -1px; }}
.cv .name {{ font: 12px var(--font-mono); fill: var(--foreground); }}
.cv .tick {{ font-size: 11px; fill: var(--muted-foreground); }}
.cv .lab {{ font-size: 11px; fill: var(--muted-foreground); }}
.cv .lab.in {{ fill: var(--foreground); }}
.cv .lab.on {{ fill: #fff; }}
@media (prefers-color-scheme: dark) {{ .cv .lab.on {{ fill: #141414; }} }}
:root[data-theme="dark"] .cv .lab.on, .dark .cv .lab.on {{ fill: #141414; }}
.cv .strong-t {{ fill: var(--foreground); font-weight: 600; }}
.cv .grid {{ stroke: var(--border); stroke-width: 1; }}
.cv .axis {{ stroke: var(--muted-foreground); stroke-width: 1; }}
.cv .stretch {{ fill: var(--tint2); }}
.cv .hold {{ fill: none; stroke: var(--foreground); stroke-width: 1.2; stroke-dasharray: 4 3; }}
.cv .band {{ fill: var(--tint); stroke: var(--muted-foreground); stroke-width: .8; stroke-dasharray: 2 2; }}
.cv .band.strong {{ fill: var(--tint2); stroke: var(--foreground); stroke-dasharray: none; }}
.cv .area {{ fill: var(--tint); }}
.cv .cline {{ fill: none; stroke: var(--foreground); stroke-width: 1.5; }}
.cv .k {{ stroke: var(--foreground); stroke-width: 1; stroke-dasharray: 5 4; }}
.cv .surv {{ fill: none; stroke: var(--foreground); stroke-width: 2; }}
.cv .dot {{ fill: var(--background); stroke: var(--foreground); stroke-width: 2; }}
.cv .dot.strong {{ fill: var(--foreground); }}
</style></head><body><div class="cv">
<p class="lead"><b>A co-stall is a moment when at least 3 sessions are stuck at the same time.</b> Many sessions waiting together hints at one shared cause, such as a lock or the log writer. One session waiting alone does not.</p>
<div class="steps">
<div class="step"><b>1 · Stall</b><span>time a session spends in a non-idle wait (lock, commit, I/O) or in unaccounted call time</span></div>
<div class="step"><b>2 · Stalling stretch</b><span>where at least 10 % of the surrounding 25 ms is stall</span></div>
<div class="step"><b>3 · Co-stall</b><span>at least K = 3 sessions in a stalling stretch at the same moment</span></div>
<div class="step"><b>4 · Chance test</b><span>slide each session’s stretches to a random point of its own life, 1000 times; report a co-stall only if fewer than 10 shuffles give one as wide</span></div>
</div>
<h4>Seven sessions around a one-second row lock</h4>
<p class="sub">Real trace data: testdata/sets/lock_episodes, the 1.0 s lock. The holder updates a row and keeps it 1 s before committing; workers that touch that row wait for it.</p>
<div class="legend"><span><i style="background:var(--c-lock)"></i>enq: TX – row lock wait</span><span><i style="background:var(--c-lfs)"></i>log file sync (commit)</span><span><i style="background:var(--tint2)"></i>stalling stretch</span><span><i style="border:1px dashed var(--foreground)"></i>co-stall (dashed: not reported)</span></div>
{lanes}
<h4>Sessions stalled at once</h4>
<p class="sub">#5 and #6 are coincidences: two lock waiters plus a 5–6 ms commit in a third session make 3 for a few ms. From 660 ms, three sessions wait for the same row: co-stall #7.</p>
{count}
<h4>Chance test: could #7 happen by luck?</h4>
<p class="sub">Rotations (of 1000, log scale) whose widest co-stall is at least this wide. Short co-stalls happen in almost every shuffle. None of the 1000 had one as wide as #7.</p>
{chance}
</div></body></html>'''
open('costall.html', 'w').write(page)
print(len(page))
