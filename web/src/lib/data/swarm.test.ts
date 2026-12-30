import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { TraceDoc } from './doc'
import { CallKind, type RawDocument } from './types'
import { makeDoc, type CallSpec, type WaitSpec } from './testdoc'
import { roleOfClass } from '../components/colors'
import { sourceOf } from './source'
import {
  components, dominant, hitDot, sampleNote, swarmAxis, swarmDecade, swarmLayout, swarmOf, swarmPitch, swarmRange, swarmRoles, swarmStats, swarmTimeLayout, unaccounted,
  clockWallOffset, drawnNote, swarmColumnX, swarmPicks, swarmNegative, swarmUsAt, SWARM_COUNT_GAP, swarmBrush, swarmBrushPx, swarmOrder, SWARM_RADII, type ExecSwarm, type ExecSwarmRow,
} from './swarm'

// The twin of internal/analyze ExecSwarmOn: testdata/swarm-case.json holds its answers for some statements of the findings
// documents' trace sets (go test ./internal/analyze -run TestExecSwarmCaseCurrent -update-swarm-case rewrites it).
const dir = fileURLToPath(new URL('./testdata/', import.meta.url))
const loadDoc = (name: string) => TraceDoc.fromRaw((JSON.parse(gunzipSync(readFileSync(`${dir}findings-${name}.json.gz`)).toString('utf8')) as { doc: RawDocument }).doc)
interface Run { sqlId: string; stmt: number; contexts: number[] | null; from: number; to: number; limit: number; slowest: number; expect: ExecSwarm }
const cases = JSON.parse(readFileSync(`${dir}swarm-case.json`, 'utf8')) as Record<string, Run[]>
const all = { window: null, contexts: null }

describe('swarmOf equals analyze.ExecSwarmOn', () => {
  for (const [name, runs] of Object.entries(cases)) {
    it(name, async () => {
      const doc = await loadDoc(name)
      for (const r of runs) {
        expect(doc.statements[r.stmt].sqlId).toBe(r.sqlId)
        const scope = { window: r.from || r.to ? { startTim: r.from, endTim: r.to } : null, contexts: r.contexts ? new Set(r.contexts) : null }
        expect(swarmOf(doc, r.stmt, scope, { limit: r.limit, slowest: r.slowest }), `${name} ${r.sqlId} contexts ${r.contexts} window ${r.from}..${r.to} limit ${r.limit}`).toEqual(r.expect)
      }
    })
  }
})

// docs/PLAN-VIEWS-2.md § 2, Swarm: testdata/sets/lock_episodes_big
describe('the acceptance numbers of the lock set', () => {
  it('d9hwy62gq06du: 932 executions, two populations, the tail and the largest components', async () => {
    const doc = await loadDoc('lock_episodes_big')
    const stmt = doc.statements.find((s) => s.sqlId === 'd9hwy62gq06du')!
    expect(doc.stats.statements[stmt.id].minDepth).toBe(1) // recursive: the swarm is not for top-level statements only
    const s = swarmOf(doc, stmt.id, all)
    const st = swarmStats(s)
    expect([st.n, s.rows.length, s.step, st.sumE]).toEqual([932, 932, 1, 36_514_970])
    expect([st.min, st.median, st.p95, st.max]).toEqual([28, 43, 298_706, 1_163_517])
    // under 1 ms / 1 to 10 ms / 10 to 100 ms / 100 ms and over
    const under = (us: number) => st.decades.filter((d) => d.toUs <= us).reduce((a, d) => a + d.n, 0)
    expect([under(1000), under(10_000) - under(1000), under(100_000) - under(10_000), st.n - under(100_000)]).toEqual([830, 6, 16, 80])
    expect(st.decades[0].fromUs).toBe(10)
    expect(st.tailN).toBe(47)
    expect((100 * st.tailShare).toFixed(1)).toBe('79.6')
    const { roles, legend } = swarmRoles(s, (ev) => roleOfClass(doc.events[ev].class, doc.events[ev].idle))
    expect(legend.map((l) => [l.role, l.n])).toEqual([['cpu', 827], ['userio', 1], ['other', 100], ['unaccounted', 4]])
    // the 100 "Other waits" are the row lock: the legend names the event
    const other = legend.find((l) => l.role === 'other')!
    expect([doc.events[other.event].name, other.eventN]).toEqual(['enq: TX - row lock contention', 100])
    expect(roles).toHaveLength(932)
    expect(s.rows.filter((r) => unaccounted(r) < 0)).toHaveLength(123) // kept, not clamped
    expect(swarmNegative(s)).toBe(123)
    // the executions list's elapsed, one for one
    const calls = doc.calls
    let e = 0, n = 0
    for (let i = 0; i < calls.n; i++) if (calls.stmt[i] === stmt.id && (calls.kind[i] === CallKind.exec || calls.kind[i] === CallKind.fetch)) { e += calls.e[i]; if (calls.kind[i] === CallKind.exec) n++ }
    expect([n, e]).toEqual([932, 36_514_970])
  })

  it('the set has 5,633 executions, 1,859 of one statement; the COMMIT is one tight group', async () => {
    const doc = await loadDoc('lock_episodes_big')
    const totals = doc.statements.map((s) => swarmOf(doc, s.id, all).total)
    expect(totals.reduce((a, b) => a + b, 0)).toBe(5633)
    expect(Math.max(...totals)).toBe(1859)
    const stmt = doc.statements.find((s) => s.sqlId === 'bj3vuf8xjj7px')!
    const s = swarmOf(doc, stmt.id, all)
    const st = swarmStats(s)
    expect([st.n, st.min, st.max]).toEqual([1859, 1360, 15_437])
    expect((100 * st.tailShare).toFixed(1)).toBe('11.8')
    expect(new Set(s.rows.map((r) => dominant(r, s.classes).role))).toEqual(new Set(['commit']))
    expect(st.decades.map((d) => d.n)).toEqual([1841, 18]) // 1 to 10 ms, 10 to 100 ms: one group
  })
})

const none = -1
const ev = [
  { id: 0, name: 'db file sequential read', class: 'User I/O', p1Name: '', p2Name: '', p3Name: '', idle: false },
  { id: 1, name: 'enq: TX - row lock contention', class: 'Application', p1Name: '', p2Name: '', p3Name: '', idle: false },
  { id: 2, name: 'PL/SQL lock timer', class: 'Idle', p1Name: '', p2Name: '', p3Name: '', idle: true },
]
const call = (c: Partial<CallSpec> & { kind: number; e: number }): CallSpec => ({ ctx: 0, stmt: 0, parent: none, ...c })
const wait = (w: Partial<WaitSpec> & { call: number; event: number; ela: number }): WaitSpec => ({ ctx: 0, stmt: 0, tim: 0, ...w })

// the cases of internal/analyze/execswarm_test.go TestExecSwarmRollUp, TestExecSwarmScope and TestExecSwarmSampled
describe('the components of an execution', () => {
  it("a child's wait lands on its caller, at any depth; a PARSE's and a wait between calls do not; the rest may be negative", async () => {
    const doc = await makeDoc([
      call({ stmt: 1, cursor: 5, kind: CallKind.exec, e: 40, c: 5, tim: 140, parent: 2, execNo: 1, waitEla: 30 }), // 0: a grandchild waits 30 on the lock
      call({ stmt: 1, cursor: 6, kind: CallKind.parse, e: 9, c: 1, tim: 150, parent: 2, waitEla: 8 }), // 1: a child PARSE with a read
      call({ stmt: 1, cursor: 6, kind: CallKind.exec, e: 60, c: 10, tim: 160, parent: 4, execNo: 1 }), // 2: child of the EXEC below
      call({ cursor: 1, kind: CallKind.parse, e: 20, c: 20, tim: 90, waitEla: 7 }), // 3: the statement's own PARSE: not part
      call({ cursor: 1, kind: CallKind.exec, e: 100, c: 30, tim: 200, execNo: 1, r: 1, mis: 1 }), // 4
      call({ cursor: 1, kind: CallKind.fetch, e: 50, c: 70, tim: 260, execNo: 1, waitEla: 4, r: 2 }), // 5: more CPU than elapsed
      call({ cursor: 2, kind: CallKind.exec, e: 10, c: 2, tim: 300, parent: 7, execNo: 1, waitEla: 6 }), // 6: the statement inside itself
      call({ cursor: 3, kind: CallKind.exec, e: 30, c: 3, tim: 320, execNo: 1 }), // 7
      call({ cursor: 4, kind: CallKind.exec, e: 500, c: 1, tim: 900, execNo: 1, ctx: 2 }), // 8: a PX slave's: left out
    ], {
      events: ev,
      waits: [
        wait({ call: 0, event: 1, ela: 30 }), wait({ call: 1, event: 0, ela: 8 }), wait({ call: 3, event: 0, ela: 7 }), wait({ call: 5, event: 2, ela: 4, idle: true }),
        wait({ call: 5, event: 0, ela: 1000, between: true }), wait({ call: 6, event: 0, ela: 6 }), wait({ call: none, event: 0, ela: 99 }),
      ],
    })
    const s = swarmOf(doc, 0, all)
    expect(s.classes).toEqual(['Application', 'Idle', 'User I/O'])
    expect(s.rows.map((r) => [r.e, r.c, r.w, r.ev, r.r, r.mis])).toEqual([
      [150, 100, [30, 4, 8], 1, 3, 1], // EXEC + FETCH; the grandchild's lock wait, the child PARSE's read, its own idle-class wait
      [10, 2, [0, 0, 6], 0, 0, 0], // the inner execution
      [30, 3, [0, 0, 6], 0, 0, 0], // the outer one, with the inner's wait
    ])
    expect([s.total, s.sumE, s.minE, s.maxE, s.medianE, s.tailN, s.tailE]).toEqual([3, 190, 10, 150, 30, 1, 150])
    expect(unaccounted(s.rows[0])).toBe(8)
    expect(components(s.rows[0], s.classes)).toEqual([{ role: 'cpu', us: 100 }, { role: 'userio', us: 8 }, { role: 'other', us: 30 }, { role: 'idle', us: 4 }, { role: 'unaccounted', us: 8 }])
    expect(dominant(s.rows[0], s.classes)).toEqual({ role: 'cpu', us: 100 })
    expect(dominant(s.rows[2], s.classes)).toEqual({ role: 'unaccounted', us: 21 })

    const neg = swarmOf(await makeDoc([call({ kind: CallKind.exec, e: 10, c: 9, tim: 100, execNo: 1, waitEla: 5 })], { events: ev, waits: [wait({ call: 0, event: 0, ela: 5 })] }), 0, all)
    expect(unaccounted(neg.rows[0])).toBe(-4)
    expect(dominant(neg.rows[0], neg.classes)).toEqual({ role: 'cpu', us: 9 }) // a negative rest is no component
  })

  it('the first of equal components wins in the role order; an execution with no time has none', () => {
    expect(dominant({ e: 20, c: 10, w: [10] }, ['User I/O'])).toEqual({ role: 'cpu', us: 10 })
    expect(dominant({ e: 30, c: 0, w: [10, 10, 10] }, ['Application', 'Commit', 'Other'])).toEqual({ role: 'other', us: 20 }) // two classes fold into Other waits
    expect(dominant({ e: 0, c: 0, w: [] }, [])).toEqual({ role: 'unaccounted', us: 0 })
  })

  it('an execution is in when its EXEC is; its components follow its calls out of the scope', async () => {
    const doc = await makeDoc([
      call({ stmt: 1, cursor: 5, kind: CallKind.exec, e: 5, c: 1, tim: 55, parent: 1, execNo: 1, waitEla: 4, ctx: 1 }), // a child in another context
      call({ cursor: 1, kind: CallKind.exec, e: 50, c: 10, tim: 100, execNo: 1 }),
      call({ cursor: 1, kind: CallKind.fetch, e: 20, c: 5, tim: 400, execNo: 1 }), // after the window
      call({ cursor: 1, kind: CallKind.exec, e: 30, c: 10, tim: 500, execNo: 2 }),
      call({ cursor: 2, kind: CallKind.exec, e: 7, c: 7, tim: 90, execNo: 1, ctx: 1 }),
    ], { events: ev, waits: [wait({ call: 0, event: 0, ela: 4, ctx: 1 })] })
    const s = swarmOf(doc, 0, { window: { startTim: 60, endTim: 200 }, contexts: new Set([0]) })
    expect([s.total, s.rows[0].e, s.rows[0].w]).toEqual([1, 50, [4]])
    const empty = swarmOf(doc, 0, { window: null, contexts: new Set() })
    expect(empty).toEqual({ total: 0, step: 1, classes: [], rows: [], sumE: 0, minE: 0, maxE: 0, medianE: 0, p95E: 0, tailN: 0, tailE: 0, decades: [] })
    expect(swarmOf(doc, 0, all).rows.map((r) => r.e)).toEqual([70, 7, 30])
  })

  it('above the limit every k-th by start is kept and the slowest all are; the numbers stay those of all', async () => {
    const calls = Array.from({ length: 1000 }, (_, i) => call({ cursor: 1, kind: CallKind.exec, e: i % 100 === 37 ? 50_000 + i : 100 + (i % 7), c: 1, tim: 1_000_000 + 100_000 * i, execNo: i + 1 }))
    const doc = await makeDoc(calls)
    const full = swarmOf(doc, 0, all), s = swarmOf(doc, 0, all, { limit: 100, slowest: 10 })
    expect([full.step, full.rows.length, s.step, s.rows.length]).toEqual([1, 1000, 10, 110])
    expect(s.rows.filter((r) => r.e >= 50_000)).toHaveLength(10)
    expect(s.rows.filter((r) => r.e < 50_000).every((r) => (r.execNo - 1) % 10 === 0)).toBe(true)
    expect({ ...s, rows: [], step: 1 }).toEqual({ ...full, rows: [] })
    expect(sampleNote(s)).toBe('1 in 10 shown, the slowest 1,000 all shown')
    expect(sampleNote(full)).toBe('')
    // a range of a sample is the sample's
    expect(swarmRange(s, 'e', 50_000, Infinity)).toEqual({ n: 10, sumE: 10 * 50_000 + 37 * 10 + 100 * 45, share: (10 * 50_000 + 37 * 10 + 100 * 45) / full.sumE })
    expect(swarmRange(full, 'time', 0, 1_000_000 + 100_000 * 10).n).toBe(11)
  })
})

const row = (e: number, startTim = 0, ctx = 0): ExecSwarmRow => ({ line: 1, cursor: 0, execNo: 1, ctx, startTim, endTim: startTim + e, e, c: e, r: 0, mis: 0, w: [], ev: -1, evUs: 0 })
const swarm = (rows: ExecSwarmRow[]): ExecSwarm => {
  const es = rows.map((r) => r.e).sort((a, b) => a - b)
  return { total: rows.length, step: 1, classes: [], rows, sumE: es.reduce((a, b) => a + b, 0), minE: es[0] ?? 0, maxE: es[es.length - 1] ?? 0, medianE: 0, p95E: 0, tailN: 0, tailE: 0, decades: [] }
}

describe('swarmLayout', () => {
  it('snaps the dots to columns one dot wide and stacks a column about the centre line in start order', () => {
    const s = swarm([row(100, 3), row(100, 1), row(100, 2), row(5000, 4)].sort((a, b) => a.startTim - b.startTim))
    const l = swarmLayout(s, { width: 700, maxHeight: 140 })
    expect([l.lo, l.hi, l.r]).toEqual([100, 10_000, 3])
    expect(l.ticks.map((t) => [t.label, Math.round(t.x)])).toEqual([['100 µs', 0], ['1 ms', 350], ['10 ms', 700]])
    const pitch = swarmPitch(3)
    expect(l.dots.map((d) => [d.i, d.x, d.y - l.height / 2])).toEqual([[0, pitch / 2, -pitch], [1, pitch / 2, 0], [2, pitch / 2, pitch], [3, expect.any(Number), 0]])
    expect(l.height).toBe(3 * pitch)
    expect(l.overflow).toEqual([])
    // the 5 ms dot sits in the column its place on the axis falls in
    const x = (700 * Math.log10(50)) / 2
    expect(l.dots[3].x).toBe((Math.floor(x / pitch) + 0.5) * pitch)
    expect(hitDot(l.dots, l.dots[3].x + 2, l.height / 2 + 1)).toBe(3)
    expect(hitDot(l.dots, 300, l.height / 2)).toBe(-1)
  })

  it('no two dots overlap, at every radius', () => {
    for (const n of [40, 400, 4000]) {
      const rows = Array.from({ length: n }, (_, i) => row(Math.round(30 * 1.01 ** (i % 700)) + (i % 13), i))
      const l = swarmLayout(swarm(rows), { width: 640, maxHeight: 120 })
      const at = new Set(l.dots.map((d) => `${d.x}:${d.y}`))
      expect(at.size).toBe(l.dots.length)
      const byCol = new Map<number, number[]>()
      for (const d of l.dots) byCol.set(d.x, [...(byCol.get(d.x) ?? []), d.y])
      const pitch = swarmPitch(l.r)
      const xs = [...byCol.keys()].sort((a, b) => a - b)
      for (let k = 1; k < xs.length; k++) expect(xs[k] - xs[k - 1]).toBeGreaterThanOrEqual(pitch - 1e-9) // columns a dot and 1 px apart
      for (const ys of byCol.values()) {
        ys.sort((a, b) => a - b)
        for (let k = 1; k < ys.length; k++) expect(ys[k] - ys[k - 1]).toBeCloseTo(pitch, 9)
        expect(ys[0]).toBeGreaterThanOrEqual(l.r - 1e-9)
        expect(ys[ys.length - 1]).toBeLessThanOrEqual(l.height - l.r + 1e-9)
      }
      expect(l.dots.length + l.overflow.reduce((a, b) => a + b.n, 0)).toBe(n)
    }
  })

  it('steps the radius down when a column is taller than the figure, and at the smallest turns the columns that still do not fit into counted bars', () => {
    // `n` executions of 40 µs or (every other one, with `two`) 42 µs, which is the next column at the smallest radius, and a slow one
    const tight = (n: number, two = false) => swarm(Array.from({ length: n }, (_, i) => row(two && i % 2 ? 42 : 40, i)).concat([row(90_000, n)]))
    expect(swarmLayout(tight(10), { width: 600, maxHeight: 84 }).r).toBe(3) // 12 dots of 7 px fit
    expect(swarmLayout(tight(14), { width: 600, maxHeight: 84 }).r).toBe(2) // 16 of 5 px
    const three = swarmLayout(tight(20), { width: 600, maxHeight: 84 })
    expect([three.r, three.overflow.length]).toEqual([1.5, 0]) // 21 of 4 px
    expect(SWARM_RADII[SWARM_RADII.length - 1]).toBe(1.5)
    const s = tight(900, true)
    const roles = s.rows.map((_, i) => (i % 3 === 0 ? 'cpu' : 'other') as 'cpu' | 'other')
    const l = swarmLayout(s, { width: 600, maxHeight: 84 }, roles)
    expect(l.r).toBe(1.5)
    expect(l.overflow.map((b) => b.n)).toEqual([450, 450])
    expect(l.dots.map((d) => d.i)).toEqual([900]) // the slow one is a dot
    expect(l.height).toBe(21 * swarmPitch(1.5))
    for (const b of l.overflow) {
      expect(b.n).toBeGreaterThan(21)
      expect([b.y, b.h]).toEqual([0, l.height])
      expect(b.parts.reduce((a, p) => a + p.n, 0)).toBe(b.n)
      expect(b.parts.map((p) => p.role)).toEqual(['cpu', 'other'])
      // the bar's range holds its rows
      expect(swarmRange(s, 'e', b.fromUs, b.toUs).n).toBe(b.n)
    }
    // one count per run of adjacent bars: their total, over their middle
    expect(l.overflow[1].x - l.overflow[0].x).toBe(swarmPitch(1.5))
    expect(l.counts).toEqual([{ x: (l.overflow[0].x + l.overflow[1].x) / 2, n: 900 }])
    // runs of bars so near that their counts would run into each other share one: their total, over the middle of them all
    const near = swarmLayout(swarm([40, 44, 4000].flatMap((e, k) => Array.from({ length: 100 }, (_, i) => row(e, k * 100 + i))).concat([row(90_000, 300)])), { width: 600, maxHeight: 84 })
    expect(near.overflow.map((b) => [b.x, b.n])).toEqual([[90, 100], [98, 100], [390, 100]]) // columns 22, 24 and 97 of 4 px
    expect(near.counts).toEqual([{ x: 94, n: 200 }, { x: 390, n: 100 }])
    expect(98 - 90).toBeLessThan(SWARM_COUNT_GAP)
    // a caller's cap on the radius
    expect(swarmLayout(tight(10), { width: 600, maxHeight: 84, r: 2 }).r).toBe(2)
  })

  it('the axis is whole decades around the rows, one decade at least', () => {
    expect(swarmAxis({ minE: 28, maxE: 1_163_517 })).toEqual({ lo: 10, hi: 10_000_000 })
    expect(swarmAxis({ minE: 1360, maxE: 15_437 })).toEqual({ lo: 1000, hi: 100_000 })
    expect(swarmAxis({ minE: 0, maxE: 0 })).toEqual({ lo: 1, hi: 10 })
    expect(swarmAxis({ minE: 100, maxE: 100 })).toEqual({ lo: 100, hi: 1000 })
    expect([0, 9, 10, 99, 100, 1e6].map(swarmDecade)).toEqual([0, 0, 1, 1, 2, 6])
    expect(swarmLayout(swarm([]), { width: 300, maxHeight: 100 })).toMatchObject({ dots: [], overflow: [], counts: [] })
  })
})

describe('swarmTimeLayout', () => {
  it('puts the start on the time axis and the elapsed on a vertical log axis', () => {
    const s = swarm([row(100, 1000), row(10_000, 1500), row(1000, 2000)])
    const l = swarmTimeLayout(s, { width: 400, height: 150, r: 2, base: 1000, span: 2000 }, () => 0)
    expect(l.dots.map((d) => [d.i, d.x, d.y])).toEqual([[0, 0, 150], [1, 100, 50], [2, 200, 100]])
    expect([l.base, l.span, l.clock, l.otherClocks]).toEqual([1000, 2000, 0, 0])
    // the slowest (10 ms) is under the end of the axis, not on it
    expect(l.ticks.filter((t) => t.major).map((t) => [t.label, t.y])).toEqual([['100 µs', 150], ['1 ms', 100], ['10 ms', 50], ['100 ms', 0]])
  })

  it('draws one clock, the one with the most sessions, and counts the rest; rows off the axis get their own extent', () => {
    const s = swarm([row(100, 5000, 0), row(100, 9_000_000, 1), row(100, 9_000_500, 2), row(100, 9_001_000, 3)])
    const l = swarmTimeLayout(s, { width: 400, height: 100, r: 2, base: 1000, span: 9000 }, (ctx) => (ctx > 0 ? 1 : 0))
    expect([l.clock, l.otherClocks, l.dots.map((d) => d.i), [...l.plotted]]).toEqual([1, 1, [1, 2, 3], [1, 2, 3]])
    expect([l.base, l.span]).toEqual([9_000_000, 1000])
    expect(l.dots.map((d) => d.x)).toEqual([0, 200, 400])
  })
})

describe('the brush and the keys', () => {
  const a = { lo: 10, hi: 10_000, base: 1000, span: 2000 }
  it('a drag gives the values under its ends, an edge of the axis everything beyond it', () => {
    expect(swarmUsAt(100, 10, 10_000, 300)).toBeCloseTo(100, 6)
    expect(swarmBrush('e', a, 300, 200, 100)).toEqual({ from: expect.closeTo(100, 6), to: expect.closeTo(1000, 6) })
    expect(swarmBrush('e', a, 300, -5, 320)).toEqual({ from: 0, to: Infinity })
    expect(swarmBrush('time', a, 400, 100, 300)).toEqual({ from: 1500, to: 2500 })
    expect(swarmBrush('time', a, 400, 0, 400)).toEqual({ from: -Infinity, to: Infinity })
  })
  it('a range goes back to the pixels it was dragged over', () => {
    for (const by of ['e', 'time'] as const) {
      for (const [x0, x1] of [[0, 300], [40, 120], [299, 300]]) {
        const px = swarmBrushPx(by, a, 300, swarmBrush(by, a, 300, x0, x1))
        expect(px.x0).toBeCloseTo(x0, 6)
        expect(px.x1).toBeCloseTo(x1, 6)
      }
    }
  })
  it('a range dragged over all of the axis holds every row, also the ones clamped at its ends', () => {
    const s = swarm([row(0), row(5), row(10_000), row(50_000)])
    const r = swarmBrush('e', a, 300, 0, 300)
    expect(swarmRange(s, 'e', r.from, r.to).n).toBe(4)
  })
  it('the arrow keys walk the rows by elapsed, or by start', () => {
    const s = swarm([row(30, 5), row(10, 9), row(30, 1), row(20, 7)])
    expect(swarmOrder(s, 'e')).toEqual([1, 3, 0, 2])
    expect(swarmOrder(s, 'time')).toEqual([2, 0, 3, 1])
  })
})

describe('review fixes', () => {
  it('the clock is chosen by its sessions, not its executions; a range and the keys are about the plotted rows', () => {
    // clock 0: one session with five executions; clock 1: two sessions with one each
    const s = swarm([...Array.from({ length: 5 }, (_, i) => row(100, 1000 + i, 0)), row(100, 500, 1), row(100, 600, 2)])
    const o = { width: 400, height: 100, r: 2, base: 0, span: 2000 }
    const l = swarmTimeLayout(s, o, (ctx) => (ctx > 0 ? 1 : 0))
    expect([l.clock, l.otherClocks, [...l.plotted]]).toEqual([1, 5, [5, 6]])
    // contexts 1 and 2 of one session: one session a clock, the lower clock number
    expect(swarmTimeLayout(s, o, (ctx) => (ctx > 0 ? 1 : 0), undefined, (ctx) => (ctx > 0 ? 9 : 0)).clock).toBe(0)
    // a drag over the whole axis: the two plotted, not the five hidden with them
    const all = swarmBrush('time', { lo: l.lo, hi: l.hi, base: l.base, span: l.span }, 400, 0, 400)
    expect(swarmRange(s, 'time', all.from, all.to).n).toBe(7)
    expect(swarmRange(s, 'time', all.from, all.to, l.plotted)).toEqual({ n: 2, sumE: 200, share: 200 / 700 })
    expect(swarmOrder(s, 'time')).toHaveLength(7)
    expect(swarmOrder(s, 'time', l.plotted)).toEqual([5, 6])
    expect(swarmOrder(s, 'e', null)).toHaveLength(7)
  })

  it('a call with 150,000 waited descendants does not pass the argument limit', async () => {
    const n = 150_000
    // the children (each with one wait) come before their parent, a PL/SQL block under the statement's EXEC
    const calls: CallSpec[] = Array.from({ length: n }, (_, i) => call({ stmt: 1, cursor: 2, kind: CallKind.exec, e: 1, tim: 10 + i, parent: n, waitEla: 1 }))
    calls.push(call({ stmt: 1, cursor: 3, kind: CallKind.exec, e: n, tim: 10 + n, parent: n + 1 }))
    calls.push(call({ stmt: 0, cursor: 1, kind: CallKind.exec, e: 2 * n, tim: 20 + n, execNo: 1 }))
    const doc = await makeDoc(calls, { events: ev, waits: Array.from({ length: n }, (_, i) => wait({ call: i, event: 0, ela: 1, stmt: 1 })) })
    const s = swarmOf(doc, 0, all)
    expect(s.rows).toHaveLength(1)
    expect(s.rows[0].w.reduce((a, b) => a + b, 0)).toBe(n)
  })

  it('the median of an even count truncates towards zero, as Go does', async () => {
    const doc = await makeDoc([call({ cursor: 1, kind: CallKind.exec, e: -1, tim: 100, execNo: 1 }), call({ cursor: 1, kind: CallKind.exec, e: 0, tim: 200, execNo: 2 })])
    expect(swarmOf(doc, 0, all).medianE).toBe(0)
  })

  it('the slowest is under the end of the axis: the decade it starts has a width', () => {
    expect(swarmAxis({ minE: 90, maxE: 100 })).toEqual({ lo: 10, hi: 1000 })
    expect(swarmAxis({ minE: 10, maxE: 99 })).toEqual({ lo: 10, hi: 100 })
    const l = swarmLayout(swarm([row(90), row(100)]), { width: 300, maxHeight: 100 })
    expect([l.lo, l.hi]).toEqual([10, 1000])
    expect(l.dots.map((d) => d.x)).toEqual([143.5, 150.5]) // 100 µs in the first column of its decade (150 px to 300 px)
  })

  it('a row index the answer does not have has no place', () => {
    const s = swarm([row(40), row(4000)])
    const l = swarmLayout(s, { width: 300, maxHeight: 100 })
    expect(swarmColumnX(s, l, 300, 1)).toBe(l.dots[1].x)
    expect(swarmColumnX(s, l, 300, 2)).toBeNull()
    expect(swarmColumnX(s, l, 300, -1)).toBeNull()
  })

  it('the first shift-click takes the open execution along', () => {
    expect(swarmPicks([], '1:1', '1:2')).toEqual(['1:1', '1:2']) // click A, shift-click B: A | B
    expect(swarmPicks([], null, '1:2')).toEqual(['1:2'])
    expect(swarmPicks([], '1:2', '1:2')).toEqual(['1:2'])
    expect(swarmPicks(['1:1'], '1:1', '1:2')).toEqual(['1:2'])
    expect(swarmPicks(['1:1', '1:2'], '1:3', '1:2')).toEqual(['1:2']) // unpick
  })

  it('counts made of a sample say so', () => {
    expect(drawnNote({ step: 1, rows: [row(1)] })).toBe('')
    expect(drawnNote({ step: 3, rows: Array.from({ length: 20_500 }, () => row(1)) })).toBe('of the 20,500 drawn')
  })

  it("a tim's wall clock is its own clock's", async () => {
    const files = [{ clock: 0, firstTim: 1000, firstWallUs: 0 }, { clock: 0, firstTim: 2000, firstWallUs: 52_000 }, { clock: 1, firstTim: 900_000, firstWallUs: 60_000 }, { firstTim: 5, firstWallUs: 7 }]
    expect(clockWallOffset(files, 0)).toBe(50_000)
    expect(clockWallOffset(files, 1)).toBe(-840_000)
    expect(clockWallOffset(files, 2, 11)).toBe(11)
    expect(clockWallOffset([], 0)).toBe(0)
    const doc = await loadDoc('lock_episodes_big') // one clock: the document's offset
    expect(clockWallOffset(doc.file.files ?? [], 0)).toBe(doc.wallOffsetUs)
  })

  it('with an event filter the list holds fewer executions than the Swarm; the list without it holds every one, as a call the detail can read', async () => {
    const doc = await loadDoc('lock_episodes_big')
    const source = sourceOf(doc)
    const stmt = doc.statements.findIndex((x) => x.sqlId === 'd9hwy62gq06du')
    const lock = doc.events.findIndex((e) => e.name === 'enq: TX - row lock contention')
    const scope = { window: null, files: null, contexts: null, events: new Set([lock]), includeIdle: true }
    const swarmRows = (await source.execSwarm(stmt, scope))!.rows
    expect(swarmRows).toHaveLength(932) // the filter does not narrow the Swarm
    const key = (e: { cursor: number; execNo: number }) => `${e.cursor}:${e.execNo}`
    const filtered = new Set((await source.executions(stmt, scope)).rows.map(key))
    expect(filtered.size).toBeLessThan(932)
    const real = new Map((await source.executions(stmt, { ...scope, events: null })).rows.map((e) => [key(e), e]))
    for (const r of swarmRows) {
      const e = real.get(key(r))!
      expect(e.exec).toBeGreaterThanOrEqual(0)
      expect([e.line, e.e]).toEqual([r.line, r.e])
    }
    const off = swarmRows.find((r) => !filtered.has(key(r)))!
    const d = await source.executionDetail(stmt, real.get(key(off))!)
    expect([d.line, d.exec.e + d.fetch.e]).toEqual([off.line, off.e]) // the detail adds the PARSE before the EXEC to its total
  })
})
