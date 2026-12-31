import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { TraceDoc } from './doc'
import { CallKind, type RawDocument } from './types'
import { binRange, logBin, logX } from './logscale'
import { makeDoc } from './testdoc'
import { LocalSource } from './source'
import {
  binRows, caughtBy, cutLabel, FOLD_UNDER, gapAfter, gapClockOffsetUs, gapsOpen, stmtColour, STMT_SHADES, gapAxis, gapBars, gapMedians, gapModes, gapsOf, placeLabels, roundCut, rowsBucket, shareLabel, spectrum, stepCut, usAtX,
  GAP_STMTS, MIN_BAR, NO_CALL, NO_CALL_STMT, OTHER_STMT, type GapRow, type Gaps,
} from './gaps2'

// The twin of internal/analyze GapsOn: testdata/gaps-case.json holds its answers for trace sets of the findings documents
// (go test ./internal/analyze -run TestGapsCaseCurrent -update-gaps-case rewrites it), and durations with their bins.
const dir = fileURLToPath(new URL('./testdata/', import.meta.url))
const loadDoc = (name: string) => TraceDoc.fromRaw((JSON.parse(gunzipSync(readFileSync(`${dir}findings-${name}.json.gz`)).toString('utf8')) as { doc: RawDocument }).doc)
interface Run { contexts: number[] | null; from: number; to: number; top: number; bin: number; expect: Gaps }
const shared = JSON.parse(readFileSync(`${dir}gaps-case.json`, 'utf8')) as { bins: [number, number][]; sets: Record<string, Run[]> }
const scopeOf = (r: Pick<Run, 'contexts' | 'from' | 'to'>) => ({
  window: r.from || r.to ? { startTim: r.from || -Infinity, endTim: r.to || Infinity } : null, contexts: r.contexts ? new Set(r.contexts) : null,
})
const all = { window: null, contexts: null }
const pct = (part: number, digits = 1) => Number((100 * part).toFixed(digits))

describe('gapsOf equals analyze.GapsOn', () => {
  for (const [name, runs] of Object.entries(shared.sets)) {
    it(name, async () => {
      const doc = await loadDoc(name)
      for (const r of runs) expect(gapsOf(doc, scopeOf(r), r.top, r.bin), `${name} contexts ${r.contexts} from ${r.from} to ${r.to} top ${r.top} bin ${r.bin}`).toEqual(r.expect)
    })
  }
  it('exercises a window, a context subset, a single bin, several events and a PX slave left out', () => {
    const runs = Object.values(shared.sets).flat()
    expect(runs.some((r) => r.from > 0 && r.expect.n > 0)).toBe(true)
    expect(runs.some((r) => r.bin >= 0 && r.expect.top.length > 0 && r.expect.top.length < r.expect.n)).toBe(true)
    expect(shared.sets.workload[0].expect.events.length).toBeGreaterThan(1)
    // parallel: the slave's context alone has gaps, the whole set leaves them to its coordinator
    const [whole, , , slave] = shared.sets.parallel
    expect(slave.expect.n).toBeGreaterThan(0)
    expect(whole.expect.events.map((e) => e.event)).not.toContain(slave.expect.events[0].event)
  })
  it('has none for an empty context set or a document without facts', async () => {
    const doc = await loadDoc('think_time')
    expect(gapsOf(doc, { window: null, contexts: new Set() })).toEqual({ n: 0, us: 0, cells: [], stmts: [], events: [], top: [] })
    Object.assign(doc, { hasFacts: false })
    expect(new LocalSource(doc).gaps({ window: null, files: null, contexts: null, events: null, includeIdle: true }, 500)).toBeNull()
  })
})

describe('logBin equals the engine\'s bin', () => {
  it('for the powers of ten and both sides of every bin edge up to 10^15', () => {
    expect(shared.bins.length).toBeGreaterThan(250)
    for (const [us, bin] of shared.bins) expect(logBin(us), `${us} µs`).toBe(bin)
  })
  it('for every gap of the shared case', () => {
    for (const runs of Object.values(shared.sets)) for (const r of runs) for (const c of r.expect.cells) {
      expect(logBin(c.min)).toBe(c.bin)
      expect(logBin(c.max)).toBe(c.bin)
    }
  })
})

// docs/PLAN-VIEWS-2.md § 2, Client rhythm
describe('the gaps of io_waits.trc', () => {
  const g = shared.sets.io_waits[0].expect
  it('are 328 in two modes', () => {
    expect([g.n, g.us]).toEqual([328, 318_664])
    const modes = gapModes(g)
    expect(modes.map((m) => [m.fromBin, m.toBin, m.n, m.minUs, m.maxUs, pct(m.share)])).toEqual([[17, 25, 128, 59, 339, 3.7], [31, 34, 200, 1457, 3120, 96.3]])
    expect(modes.map((m) => gapMedians(g, m))).toEqual([{ us: 71, rows: 15 }, { us: 1516.5, rows: 500 }])
  })
  it('follow a FETCH (316), an EXEC (11) or no call (1); the long mode all a FETCH of 500 rows of one statement', async () => {
    const sp = spectrum(g, 'kind')
    expect(sp.keys.map((k) => [k.key, k.n])).toEqual([[CallKind.exec, 11], [CallKind.fetch, 316], [NO_CALL, 1]])
    const [short, long] = gapModes(g)
    const doc = await loadDoc('io_waits')
    const after = gapAfter(g, long)!
    expect([after.kind, after.n, doc.statements[after.stmt].sqlId]).toEqual([CallKind.fetch, 200, '52nzchs09dgn1'])
    expect(g.cells.filter((c) => c.bin >= long.fromBin).every((c) => c.rowsBucket === rowsBucket(500))).toBe(true)
    // the short mode: 116 of 128 after a FETCH, 102 of them (80 %) of one statement
    const first = gapAfter(g, short)!
    expect([first.kind, first.n, doc.statements[first.stmt].sqlId]).toEqual([CallKind.fetch, 102, '64y0jakbjfvm9'])
  })
  it('have the same bins whatever the colouring', () => {
    const rows = spectrum(g, 'rows'), stmt = spectrum(g, 'stmt')
    expect([rows.minBin, rows.maxBin, rows.bins.length]).toEqual([17, 34, 18])
    expect(rows.bins.map((b) => [b.n, b.us])).toEqual(stmt.bins.map((b) => [b.n, b.us]))
    for (const sp of [rows, stmt]) {
      expect(sp.keys.reduce((n, k) => n + k.n, 0)).toBe(328)
      for (const b of sp.bins) expect(b.parts.reduce((n, p) => n + p.n, 0)).toBe(b.n)
    }
    expect(rows.bins.filter((b) => b.n === 0).map((b) => b.bin)).toEqual([26, 27, 28, 29, 30]) // the empty bins between the modes are there
    expect(rows.keys.map((k) => k.key)).toEqual([0, 1, 2, 3, 4, NO_CALL])
    expect(stmt.keys[0].key).toBe(g.stmts[0]) // most gap time first
    expect(stmt.keys[stmt.keys.length - 1].key).toBe(NO_CALL_STMT)
  })
})

describe('the gaps of think_time.trc', () => {
  const g = shared.sets.think_time[0].expect
  it('are 26 in three modes', () => {
    expect([g.n, g.us]).toEqual([26, 10_023_212])
    const modes = gapModes(g)
    expect(modes.map((m) => [m.fromBin, m.toBin, m.n, m.minUs, m.maxUs])).toEqual([[20, 27, 20, 120, 542], [53, 57, 3, 202_832, 503_306], [63, 66, 3, 2_003_112, 4_003_074]])
    expect([pct(modes[0].share, 2), pct(modes[1].share), pct(modes[2].share)]).toEqual([0.05, 10.1, 89.9])
    expect(gapMedians(g, modes[1])).toEqual({ us: 303_574, rows: 1 })
    expect(gapMedians(g, modes[2])).toEqual({ us: 3_002_736, rows: 4 })
    // the middle mode: two after a FETCH (of two statements) and one after an EXEC: the commonest kind, no one statement
    expect(gapAfter(g, modes[1])).toEqual({ kind: CallKind.fetch, stmt: -1, n: 2 })
    expect(gapAfter(g, modes[2])).toEqual({ kind: CallKind.fetch, stmt: -1, n: 3 })
  })
  it('a cut at 1 s catches 3 of the 6 pauses, one above 542 µs and up to 202,832 µs all 6', () => {
    expect(caughtBy(g, 1_000_000)).toEqual({ n: 3, us: 9_008_922, exact: true })
    for (const cut of [1000, 543, 100_000, 202_832]) expect(caughtBy(g, cut)).toEqual({ n: 6, us: 10_018_634, exact: true })
    expect(caughtBy(g, 542).n).toBe(7)
    expect(caughtBy(g, 202_833).n).toBe(5)
    expect(caughtBy(g, 5_000_000)).toEqual({ n: 0, us: 0, exact: true })
  })
})

describe('caughtBy without every gap listed', () => {
  const full = shared.sets.io_waits[0].expect
  const g: Gaps = { ...full, top: full.top.slice(0, 20) } // the 20 longest: 3,120 down to 1,577 µs
  it('is exact above the shortest listed gap and where the cut falls between cells', () => {
    expect(g.top[19].ela).toBe(1577)
    expect(caughtBy(g, 2000)).toEqual(caughtBy(full, 2000))
    expect(caughtBy(g, 2000).exact).toBe(true)
    expect(caughtBy(g, 1000)).toEqual({ ...caughtBy(full, 1000), exact: true }) // between the modes: whole cells
    expect(caughtBy(g, 1)).toEqual({ n: 328, us: 318_664, exact: true })
  })
  it('estimates inside a cell and says so', () => {
    const c = caughtBy(g, 1500), exact = caughtBy(full, 1500)
    expect(c.exact).toBe(false)
    expect(Math.abs(c.n - exact.n)).toBeLessThan(60)
    expect(c.n).toBeGreaterThan(20)
    expect(c.n).toBeLessThan(200)
  })
  it('never counts fewer than the listed gaps at or above the cut', () => {
    // one gap of 1,000 µs and 500 of 1,100 µs in one cell, the 500 listed: a cut at 1,100 µs catches the 500, not none
    const row = (line: number, ela: number): GapRow => ({ line, ctx: 0, tim: line * 10_000, ela, event: 0, kind: CallKind.fetch, stmt: 0, r: 1, prevLine: line - 1 })
    const cells = [{ bin: 30, kind: CallKind.fetch, rowsBucket: 1, stmt: 0, n: 501, us: 551_000, min: 1000, max: 1100 }]
    const top = Array.from({ length: 500 }, (_, k) => row(k + 2, 1100))
    expect(caughtBy({ n: 501, cells, top }, 1100)).toEqual({ n: 500, us: 550_000, exact: true }) // the one left is 1,000 µs long: the time left says so
    expect(caughtBy({ n: 501, cells, top }, 1000)).toEqual({ n: 501, us: 551_000, exact: true })
    expect(caughtBy({ n: 501, cells, top }, 1101)).toEqual({ n: 0, us: 0, exact: true })
    // 400 of them listed: the 100 not listed are 1,100 µs at most, and one of the 101 left is shorter
    const some = caughtBy({ n: 501, cells, top: top.slice(0, 400) }, 1100)
    expect(some.exact).toBe(false)
    expect(some.n).toBeGreaterThanOrEqual(400)
    expect(some.n).toBeLessThanOrEqual(501)
    expect(some.us).toBeGreaterThanOrEqual(440_000)
  })
  it('is a number for gaps of 0 µs', () => {
    const row = (line: number, ela: number): GapRow => ({ line, ctx: 0, tim: line * 10, ela, event: 0, kind: CallKind.exec, stmt: 0, r: 0, prevLine: line - 1 })
    const cells = [{ bin: 0, kind: CallKind.exec, rowsBucket: 0, stmt: 0, n: 6, us: 3, min: 0, max: 1 }] // three of 0 µs, three of 1 µs
    const c = caughtBy({ n: 6, cells, top: [row(2, 1)] }, 1)
    expect(Number.isFinite(c.n) && Number.isFinite(c.us)).toBe(true)
    expect(c.n).toBeGreaterThanOrEqual(1)
    expect(c.n).toBeLessThanOrEqual(6)
    expect(c.us).toBeLessThanOrEqual(3)
    expect(c.exact).toBe(false)
    expect(caughtBy({ n: 6, cells, top: [] }, 1).n).toBeLessThanOrEqual(6)
  })
})

describe('what the view decides', () => {
  it('reads a gap on the clock of its own file', () => {
    // two files on two clocks: the second's tim values are far from the first's
    const doc = {
      wallOffsetUs: 1_000_000,
      file: { files: [{ clock: 0, firstWallUs: 1_500_000, firstTim: 500_000 }, { clock: 1, firstWallUs: 90_000_000, firstTim: 40_000_000 }, { clock: 1, firstWallUs: 0, firstTim: 0 }, { clock: 2, firstWallUs: 0, firstTim: 7 }] },
      fileOfCtx: (c: number) => [0, 1, 2, 3][c] ?? 0,
    } as unknown as TraceDoc
    expect([0, 1, 2, 3].map((c) => gapClockOffsetUs(doc, c))).toEqual([1_000_000, 50_000_000, 50_000_000, 0]) // a file without a stamp reads its clock's; a clock without one has none
    expect(gapClockOffsetUs({ wallOffsetUs: 42, file: {}, fileOfCtx: () => 0 } as unknown as TraceDoc, 0)).toBe(42) // one file: the document's
  })
  it('shows the figure from 20 gaps whatever was hidden before', () => {
    expect([gapsOpen(FOLD_UNDER, false), gapsOpen(328, false), gapsOpen(FOLD_UNDER - 1, false), gapsOpen(7, true)]).toEqual([true, true, false, true])
  })
  it('gives no two statements one colour', () => {
    const hues = 7, seen = new Set<string>()
    for (let k = 0; k < hues * STMT_SHADES; k++) { const c = stmtColour(k, hues)!; seen.add(`${c.hue}/${c.shade}`); expect(c.shade).toBeLessThan(STMT_SHADES) }
    expect(seen.size).toBe(28)
    expect([stmtColour(28, hues), stmtColour(49, hues), stmtColour(-1, hues)]).toEqual([null, null, null])
    expect(stmtColour(22, hues)).not.toEqual(stmtColour(29, hues))
  })
  it('lists a bin from the answer asked for, and says when it is not there', () => {
    const g = shared.sets.io_waits[0].expect, short: Gaps = { ...g, top: g.top.slice(0, 20) }
    const bin = 31, n = g.cells.filter((c) => c.bin === bin).reduce((k, c) => k + c.n, 0)
    const own = g.top.filter((r) => logBin(r.ela) === bin)
    expect(n).toBe(own.length)
    const answer: Gaps = { ...g, top: own }
    expect(binRows(short, bin, { data: answer, loading: false, stale: false, error: null })).toEqual({ rows: own, n, state: 'listed' })
    // while it is asked, and when it failed: the gaps of the bin among the longest of all, never "no gap"
    const among = short.top.filter((r) => logBin(r.ela) === bin)
    expect(among.length).toBeLessThan(n)
    expect(binRows(short, bin, { data: null, loading: true, stale: false, error: null })).toEqual({ rows: among, n, state: 'loading' })
    expect(binRows(short, bin, { data: answer, loading: true, stale: true, error: null }).state).toBe('loading')
    expect(binRows(short, bin, { data: null, loading: false, stale: false, error: 'HTTP 500' })).toEqual({ rows: among, n, state: 'error' })
    expect(binRows(g, bin, { data: null, loading: true, stale: false, error: null })).toEqual({ rows: own, n, state: 'listed' }) // every gap is listed: nothing to wait for
  })
})

describe('gapModes', () => {
  const cell = (bin: number, n: number) => ({ bin, kind: 3, rowsBucket: 1, stmt: 0, n, us: n * 10, min: binRange(bin)[0], max: binRange(bin)[0] })
  it('keeps one mode where the valley is not under half of the lower peak', () => {
    const g = { cells: [cell(10, 10), cell(11, 6), cell(12, 10)], us: 260 }
    expect(gapModes(g).map((m) => [m.fromBin, m.toBin, m.n])).toEqual([[10, 12, 26]])
  })
  it('cuts at a deep valley, and a lone bin is a mode', () => {
    const g = { cells: [cell(10, 10), cell(12, 1), cell(14, 10), cell(40, 1)], us: 220 }
    expect(gapModes(g).map((m) => [m.fromBin, m.toBin, m.n])).toEqual([[10, 10, 10], [12, 14, 11], [40, 40, 1]])
    expect(gapModes({ cells: [cell(7, 1)], us: 10 })).toEqual([{ fromBin: 7, toBin: 7, n: 1, us: 10, share: 1, minUs: binRange(7)[0], maxUs: binRange(7)[0] }])
    expect(gapModes({ cells: [], us: 0 })).toEqual([])
  })
})

describe('gapsOf on a hand-built document', () => {
  const gap = (ctx: number, line: number, ela: number) => ({ ctx, stmt: 0, event: 0, ela, tim: line * 100, line, between: true, idle: true })
  it('folds the statements past the 50 with the most gap time into -1', async () => {
    const n = GAP_STMTS + 10
    const calls = Array.from({ length: n }, (_, i) => ({ ctx: 0, stmt: i, kind: CallKind.fetch, e: 1, r: 1, line: 10 * (i + 1) }))
    const waits = calls.map((c, i) => gap(0, c.line + 1, 1000 + i))
    const doc = await makeDoc(calls, { waits, statements: Array.from({ length: n - 2 }, () => ({})) })
    const g = gapsOf(doc, all, 5)
    expect(g.stmts.length).toBe(GAP_STMTS)
    expect([g.stmts[0], g.stmts[GAP_STMTS - 1]]).toEqual([n - 1, 10])
    const rest = g.cells.filter((c) => c.stmt === -1)
    expect(rest.reduce((s, c) => s + c.n, 0)).toBe(10)
    expect(rest.every((c) => c.kind === CallKind.fetch && c.rowsBucket === 1)).toBe(true)
    expect(g.top[0].stmt).toBe(n - 1) // a row keeps its statement
    const sp = spectrum(g, 'stmt')
    expect(sp.keys[sp.keys.length - 1]).toEqual({ key: OTHER_STMT, n: 10, us: 10_045 })
  })
  it('takes the last depth-0 call of the same context, lists equal gaps in trace order', async () => {
    const doc = await makeDoc([
      { ctx: 0, stmt: 0, kind: CallKind.exec, e: 1, line: 10 },
      { ctx: 0, stmt: 1, kind: CallKind.fetch, e: 1, r: 7, line: 14, dep: 1 },
      { ctx: 0, stmt: 0, kind: CallKind.fetch, e: 1, r: 20, line: 15 },
      { ctx: 1, stmt: 1, kind: CallKind.close, e: 1, line: 40 },
    ], { waits: [gap(0, 5, 100), gap(0, 12, 1000), { ctx: 0, stmt: 0, event: 0, ela: 800, tim: 1, line: 16, idle: true }, gap(0, 17, 1000), gap(1, 30, 50)] })
    const g = gapsOf(doc, all, 3)
    expect(g.n).toBe(4)
    expect(g.top.map((r) => [r.line, r.kind, r.r, r.prevLine])).toEqual([[12, CallKind.exec, 0, 10], [17, CallKind.fetch, 20, 15], [5, -1, 0, 0]])
    expect(g.cells.filter((c) => c.kind < 0).map((c) => [c.n, c.rowsBucket, c.stmt])).toEqual([[1, -1, -1], [1, -1, -1]])
    expect(gapMedians(g, { fromBin: 0, toBin: 99, n: 4 })).toBeNull() // 3 of the 4 are listed
  })
})

describe('the layout', () => {
  const g = shared.sets.think_time[0].expect
  const sp = spectrum(g, 'rows')
  it('puts the axis on whole decades around the gaps and the cut', () => {
    expect(gapAxis(sp, 1_000_000)).toMatchObject({ minUs: 100, maxUs: 10_000_000 })
    expect(gapAxis(sp, 20_000_000)).toMatchObject({ minUs: 100, maxUs: 100_000_000 })
    expect(gapAxis(sp, 5)).toMatchObject({ minUs: 1, maxUs: 10_000_000 })
    expect(gapAxis({ minBin: 0, maxBin: -1 }, 1_000_000)).toMatchObject({ minUs: 1_000_000, maxUs: 10_000_000 })
    expect(gapAxis(sp, 1_000_000).ticks.map((t) => t.label)).toEqual(['100 µs', '1 ms', '10 ms', '100 ms', '1 s', '10 s'])
  })
  it('draws a bar per bin with gaps, stacked to its height, never under the minimum', () => {
    const axis = gapAxis(sp, 1_000_000)
    const { bars, max, ticks } = gapBars(sp, axis, 1000, 200, 'us')
    expect(bars.length).toBe(sp.bins.filter((b) => b.n > 0).length)
    expect(max).toBe(6_000_000) // 4,003,074 µs in the fullest bin, steps of 2 s
    expect(ticks.map((t) => t.v)).toEqual([0, 2_000_000, 4_000_000, 6_000_000])
    expect(ticks.map((t) => Math.round(t.y))).toEqual([200, 133, 67, 0])
    for (const b of bars) {
      expect(b.h).toBeGreaterThanOrEqual(MIN_BAR)
      expect(b.y + b.h).toBeCloseTo(200, 9)
      expect(b.segs.reduce((h, s) => h + s.h, 0)).toBeCloseTo(b.h, 9)
      expect(b.segs[b.segs.length - 1].y).toBeCloseTo(b.y, 9)
      const [from, to] = binRange(b.bin)
      expect(b.x).toBeCloseTo(logX(from, axis.minUs, axis.maxUs, 1000), 9)
      expect(b.x + b.w).toBeLessThan(logX(to, axis.minUs, axis.maxUs, 1000))
    }
    const tallest = bars.reduce((a, b) => (b.h > a.h ? b : a))
    expect(tallest.bin).toBe(66)
    expect(tallest.h).toBeCloseTo((200 * 4_003_074) / 6_000_000, 9)
    expect(bars[0].h).toBe(MIN_BAR) // 137 µs against seconds
    // by count: the fullest bin holds 6
    const byN = gapBars(sp, axis, 1000, 40, 'n')
    expect(byN.max).toBe(6)
    expect(byN.ticks.map((t) => t.v)).toEqual([0, 2, 4, 6])
    expect(byN.bars.reduce((a, b) => (b.h > a.h ? b : a)).h).toBe(40)
    expect(gapBars(spectrum({ cells: [], stmts: [] }, 'rows'), axis, 1000, 40, 'n')).toEqual({ bars: [], max: 1, ticks: [{ v: 0, y: 40 }, { v: 1, y: 0 }] })
  })
  it('turns a place on the axis into a round cut and back', () => {
    const axis = { minUs: 100, maxUs: 10_000_000 }
    for (const us of [100, 1500, 100_000, 1_000_000, 9_999_999]) expect(usAtX(logX(us, axis.minUs, axis.maxUs, 800), axis, 800)).toBeCloseTo(us, 3)
    expect(usAtX(-5, axis, 800)).toBe(100)
    expect(usAtX(900, axis, 800)).toBeCloseTo(10_000_000, 3)
    expect(roundCut(usAtX(logX(100_000, axis.minUs, axis.maxUs, 800) + 0.6, axis, 800))).toBe(100_000) // a pixel off still lands on 100 ms
    expect([0, 0.4, 7, 104_999, 105_000, 1_234_567, 999_999].map(roundCut)).toEqual([1, 1, 7, 100_000, 110_000, 1_200_000, 1_000_000])
    expect([stepCut(1_000_000, -1), stepCut(1_000_000, 1), stepCut(1, -1), stepCut(1, 1), stepCut(100, 1), stepCut(110_000, 1), stepCut(110_000, -1)]).toEqual([800_000, 1_200_000, 1, 2, 120, 120_000, 100_000])
    for (const us of [1, 2, 8, 10, 100_000, 800_000, 1_000_000, 2_500_000]) { expect(stepCut(stepCut(us, 1), -1)).toBe(us); if (us > 1) expect(stepCut(stepCut(us, -1), 1)).toBe(us) }
    let us = 1_000_000; for (let k = 0; k < 10; k++) us = stepCut(us, -1)
    expect(us).toBe(100_000) // ten steps a decade
    expect([1_000_000, 1_200_000, 110_000, 100_000, 1500, 790, 60_000_000].map(cutLabel)).toEqual(['1 s', '1.2 s', '110 ms', '100 ms', '1.5 ms', '790 µs', '1 min'])
    expect([0.963, 0.037, 0.000457, 0, 1].map(shareLabel)).toEqual(['96.3 %', '3.7 %', '0.05 %', '0.0 %', '100.0 %'])
  })
  it('keeps labels inside the plot and off each other', () => {
    expect(placeLabels([{ x: 100, w: 80 }, { x: 400, w: 80 }], 600)).toEqual([{ left: 60, row: 0 }, { left: 360, row: 0 }])
    expect(placeLabels([{ x: 100, w: 150 }, { x: 180, w: 150 }, { x: 260, w: 150 }, { x: 420, w: 100 }], 600)).toEqual([
      { left: 25, row: 0 }, { left: 105, row: 1 }, { left: 185, row: 2 }, { left: 370, row: 0 },
    ])
    expect(placeLabels([{ x: 5, w: 100 }, { x: 595, w: 100 }], 600)).toEqual([{ left: 0, row: 0 }, { left: 500, row: 0 }])
    expect(placeLabels([{ x: 300, w: 100 }, { x: 100, w: 100 }], 600)).toEqual([{ left: 250, row: 0 }, { left: 50, row: 0 }]) // answers in the order given
  })
})
