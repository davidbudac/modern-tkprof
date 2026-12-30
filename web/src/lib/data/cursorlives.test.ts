import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { TraceDoc } from './doc'
import { CallKind, type RawDocument } from './types'
import { makeDoc } from './testdoc'
import { LocalSource, RemoteSource, queryView, type DataSource } from './source'
import type { ApiClient } from './client'
import {
  cursorLivesOf, ledgerLanes, ledgerLayout, ledgerQueryKeys, ledgerSum, parseNote, topKind, LEDGER_GLYPH, LEDGER_LIMIT, LEDGER_ROWS, LEDGER_SLOT,
  type CursorLife, type CursorLives, type LedgerLane,
} from './cursorlives'

// The twin of internal/analyze CursorLivesOn: testdata/cursorlives-case.json holds its answers for trace sets of the findings
// documents (go test ./internal/analyze -run TestCursorLivesCaseCurrent -update-cursorlives-case rewrites it).
const dir = fileURLToPath(new URL('./testdata/', import.meta.url))
const loadDoc = (name: string) => TraceDoc.fromRaw((JSON.parse(gunzipSync(readFileSync(`${dir}findings-${name}.json.gz`)).toString('utf8')) as { doc: RawDocument }).doc)
interface Run { limit: number; stmt?: number; contexts: number[] | null; from: number; to: number; expect: CursorLives }
const cases = JSON.parse(readFileSync(`${dir}cursorlives-case.json`, 'utf8')) as Record<string, Run[]>
const scopeOf = (r: Run) => ({
  window: r.from || r.to ? { startTim: r.from || -Infinity, endTim: r.to || Infinity } : null,
  contexts: r.contexts ? new Set(r.contexts) : null,
})
const all = { window: null, contexts: null }
const sqlId = (doc: TraceDoc, id: string) => doc.statements.findIndex((s) => s.sqlId === id)

describe('cursorLivesOf equals analyze.CursorLivesOn', () => {
  for (const [name, runs] of Object.entries(cases)) {
    it(name, async () => {
      const doc = await loadDoc(name)
      for (const r of runs) {
        expect(cursorLivesOf(doc, scopeOf(r), { stmt: r.stmt, limit: r.limit }), `${name} limit ${r.limit} stmt ${r.stmt} contexts ${r.contexts} window ${r.from}-${r.to}`).toEqual(r.expect)
      }
    })
  }
})

// docs/PLAN-VIEWS-2.md § 2, Cursor ledger
describe('the acceptance numbers', () => {
  const table: [string, { lives: number; parse: number; hard: number; miss: number; close: number[]; open: number; most: string[]; mostLives: number }][] = [
    ['cursor_cache', { lives: 46, parse: 45, hard: 3, miss: 3, close: [8, 3, 0, 34], open: 1, most: ['b1v4pxf9jszu1', 'cj8rvwsf0srvp'], mostLives: 20 }],
    ['plan_change', { lives: 26, parse: 25, hard: 12, miss: 10, close: [16, 5, 0, 4], open: 1, most: ['70qh8zxg4kk69'], mostLives: 10 }],
    ['pinx_worker_w01', { lives: 4768, parse: 32, hard: 5, miss: 5, close: [0, 0, 0, 4768], open: 0, most: ['8ggw94h7mvxd7'], mostLives: 1195 }],
    ['workload', { lives: 343, parse: 130, hard: 75, miss: 32, close: [50, 36, 0, 253], open: 4, most: ['5zdrtngrc21tb'], mostLives: 55 }],
  ]
  for (const [name, want] of table) {
    it(name, async () => {
      const doc = await loadDoc(name)
      const l = cursorLivesOf(doc, all, { limit: LEDGER_LIMIT })
      const t = ledgerSum(l.stmts)
      expect({ lives: l.total, rows: l.rows.length, partial: l.partial, maxExecs: l.maxExecs }).toEqual({ lives: want.lives, rows: want.lives, partial: false, maxExecs: 1 })
      expect({ lives: t.lives, parse: t.soft + t.hard, hard: t.hard, miss: t.execMiss, close: t.close, open: t.open })
        .toEqual({ lives: want.lives, parse: want.parse, hard: want.hard, miss: want.miss, close: want.close, open: want.open })
      const top = Math.max(...l.stmts.map((s) => s.lives))
      expect(top).toBe(want.mostLives)
      expect(l.stmts.filter((s) => s.lives === top).map((s) => doc.statements[s.stmt].sqlId).sort()).toEqual(want.most)
    })
  }
  it('cursor_cache: the closes of the two statements run 20 times read 0, 0, 1, then 3', async () => {
    const doc = await loadDoc('cursor_cache')
    expect(doc.calls.n).toBe(219)
    for (const id of ['b1v4pxf9jszu1', 'cj8rvwsf0srvp']) {
      const l = cursorLivesOf(doc, all, { stmt: sqlId(doc, id), limit: LEDGER_LIMIT })
      expect(l.rows.map((r) => r.close)).toEqual([0, 0, 1, ...new Array(17).fill(3)])
      expect(l.rows.map((r) => r.parse)).toEqual([2, ...new Array(19).fill(1)])
      expect(l.stmts).toHaveLength(1)
      expect(l.total).toBe(20)
    }
  })
})

const P = CallKind.parse, E = CallKind.exec, F = CallKind.fetch, C = CallKind.close

describe('the cuts', () => {
  // cursors 2.. : #7 of statement 0, #7 again of statement 1 (a new PARSING IN CURSOR section), #7 of the other file's session
  const doc = () => makeDoc([
    { ctx: 0, stmt: 0, cursor: 2, kind: P, tim: 110, e: 10, mis: 1 },   // 1  life A: hard parse
    { ctx: 0, stmt: 0, cursor: 2, kind: E, tim: 130, e: 5, mis: 1 },    // 2
    { ctx: 0, stmt: 0, cursor: 2, kind: F, tim: 150, e: 5, r: 3 },      // 3
    { ctx: 0, stmt: 0, cursor: 2, kind: C, tim: 160, e: 1, type: 1 },   // 4
    { ctx: 0, stmt: 0, cursor: 2, kind: E, tim: 210, e: 10 },           // 5  life B: no PARSE call
    { ctx: 1, stmt: 0, cursor: 2, kind: E, tim: 230, e: 10 },           // 6  ... on in the session's next context
    { ctx: 1, stmt: 0, cursor: 2, kind: C, tim: 240, e: 1, type: 3 },   // 7
    { ctx: 1, stmt: 0, cursor: 2, kind: P, tim: 310, e: 10 },           // 8  life C: never closed ...
    { ctx: 1, stmt: 0, cursor: 2, kind: P, tim: 410, e: 10 },           // 9  life D: ... it was parsed again
    { ctx: 1, stmt: 1, cursor: 3, kind: E, tim: 510, e: 10 },           // 10 life E: another statement on the number
    { ctx: 1, stmt: 1, cursor: 0, kind: CallKind.xctend, tim: 515, e: 0 }, // 11 no cursor number: in no life
    { ctx: 3, stmt: 1, cursor: 4, kind: P, tim: 120, e: 20 },           // 12 life F: #7 of another session
    { ctx: 3, stmt: 1, cursor: 4, kind: C, tim: 600, e: 1, type: 0 },   // 13
  ], { cursors: [{ number: 7, statement: 0, context: 0 }, { number: 7, statement: 1, context: 1 }, { number: 7, statement: 1, context: 3 }] })

  it('a CLOSE, a PARSE and another statement on the number cut; a context of the same session does not', async () => {
    const l = cursorLivesOf(await doc(), all, { limit: 100 })
    expect(l.rows.map((r) => [r.line, r.stmt, r.ctx, r.start, r.end, r.parse, r.close])).toEqual([
      [1, 0, 0, 100, 160, 2, 1], [12, 1, 3, 100, 600, 1, 0], [5, 0, 0, 200, 240, 0, 3], [8, 0, 1, 300, 310, 1, -1], [9, 0, 1, 400, 410, 1, -1], [10, 1, 1, 500, 510, 0, -1],
    ])
    expect(l.rows[0]).toMatchObject({ number: 7, execMiss: 1, execs: 1, fetches: 1, r: 3, parseUs: 10, us: 11 })
    expect(l.rows[2]).toMatchObject({ execs: 2, us: 21 })
    expect({ total: l.total, calls: l.calls, maxExecs: l.maxExecs, partial: l.partial }).toEqual({ total: 6, calls: 12, maxExecs: 2, partial: false })
    expect(l.stmts).toEqual([
      { stmt: 0, lives: 4, noParse: 1, soft: 2, hard: 1, execMiss: 1, close: [0, 1, 0, 1], open: 2, parseUs: 30, us: 32 },
      { stmt: 1, lives: 2, noParse: 1, soft: 1, hard: 0, execMiss: 0, close: [1, 0, 0, 0], open: 1, parseUs: 20, us: 11 },
    ])
  })
  it('the scope picks whole lives; the limit keeps the first by start', async () => {
    const d = await doc()
    const lines = (l: CursorLives) => l.rows.map((r) => r.line)
    expect(lines(cursorLivesOf(d, { window: null, contexts: new Set([0]) }, { limit: 100 }))).toEqual([1, 5]) // life B whole, though it ends in context 1
    expect(lines(cursorLivesOf(d, { window: null, contexts: new Set([1]) }, { limit: 100 }))).toEqual([8, 9, 10])
    expect(lines(cursorLivesOf(d, { window: null, contexts: new Set([3]) }, { limit: 100 }))).toEqual([12])
    expect(cursorLivesOf(d, { window: null, contexts: new Set() }, { limit: 100 }).total).toBe(0)
    expect(lines(cursorLivesOf(d, { window: { startTim: 240, endTim: 300 }, contexts: null }, { limit: 100 }))).toEqual([12, 5, 8])
    expect(lines(cursorLivesOf(d, all, { stmt: 1, limit: 100 }))).toEqual([12, 10])
    const p = cursorLivesOf(d, all, { limit: 2 })
    expect(lines(p)).toEqual([1, 12])
    expect({ partial: p.partial, total: p.total, lives: ledgerSum(p.stmts).lives }).toEqual({ partial: true, total: 6, lives: 6 })
  })
})

const life = (stmt: number, start: number, end: number, x: Partial<CursorLife> = {}): CursorLife =>
  ({ stmt, ctx: 0, number: 1, line: start, start, end, parse: 1, execMiss: 0, execs: 1, fetches: 0, r: 0, parseUs: 0, us: end - start, close: 3, ...x })
const answer = (rows: CursorLife[]): CursorLives => {
  const d = [...rows].sort((a, b) => a.start - b.start || a.ctx - b.ctx || a.line - b.line)
  const by = new Map<number, CursorLife[]>()
  for (const r of d) by.set(r.stmt, [...(by.get(r.stmt) ?? []), r])
  const stmts = [...by].sort((a, b) => a[0] - b[0]).map(([stmt, ls]) => ({
    stmt, lives: ls.length, noParse: ls.filter((l) => l.parse === 0).length, soft: ls.filter((l) => l.parse === 1).length, hard: ls.filter((l) => l.parse === 2).length,
    execMiss: ls.reduce((a, l) => a + l.execMiss, 0), close: [0, 1, 2, 3].map((t) => ls.filter((l) => l.close === t).length) as [number, number, number, number],
    open: ls.filter((l) => l.close < 0).length, parseUs: 0, us: 0,
  }))
  return { total: d.length, calls: 0, partial: false, maxExecs: 1, stmts, rows: d }
}

describe('ledgerLanes', () => {
  // statement 0: 3 lives from 300; 1: 1 hard life at 100; 2: 2 lives from 200, both hard; 3: 1 life at 50
  const l = answer([life(0, 300, 310), life(0, 320, 330), life(0, 340, 350), life(1, 100, 110, { parse: 2 }), life(2, 200, 210, { parse: 2 }), life(2, 220, 230, { parse: 2 }), life(3, 50, 60)])
  it('the statements with the most lives get a lane, the rest share one; by first life, by lives, by hard parses', () => {
    const t = ledgerLanes(l, { max: 2, order: 'time' })
    expect(t.lanes.map((x) => x.stmt)).toEqual([2, 0]) // the two with the most lives, by their first life
    expect(t.rest).toMatchObject({ key: 'rest', stmt: -1, stat: { lives: 2, soft: 1, hard: 1 } })
    expect(t.rest!.members.map((s) => s.stmt)).toEqual([1, 3])
    expect(t.rest!.lives.map((x) => x.start)).toEqual([50, 100])
    expect({ from: t.from, to: t.to, other: t.otherLives }).toEqual({ from: 50, to: 350, other: 0 })
    expect(ledgerLanes(l, { max: 2, order: 'lives' }).lanes.map((x) => x.stmt)).toEqual([0, 2])
    expect(ledgerLanes(l, { max: 2, order: 'hard' }).lanes.map((x) => x.stmt)).toEqual([2, 1])
    const every = ledgerLanes(l, { max: 40, order: 'time' })
    expect(every.lanes.map((x) => x.stmt)).toEqual([3, 1, 2, 0])
    expect(every.rest).toBeNull()
    // every life is in exactly one lane
    for (const x of [t, every]) expect([...x.lanes, ...(x.rest ? [x.rest] : [])].reduce((a, lane) => a + lane.lives.length, 0)).toBe(7)
  })
  it('a partial answer: the counts are the exact ones, a statement without rows comes last', () => {
    const p: CursorLives = { ...l, partial: true, rows: l.rows.slice(0, 3) } // lives at 50, 100, 200
    const t = ledgerLanes(p, { max: 40, order: 'time' })
    expect(t.lanes.map((x) => [x.stmt, x.stat.lives, x.lives.length])).toEqual([[3, 1, 1], [1, 1, 1], [2, 2, 1], [0, 3, 0]])
  })
  it('the clock drawn is the one with the most sessions, not the most lives; the others\' lives and sessions are counted', () => {
    // clock 0: one session (contexts 0 and 1) with five lives; clock 1: two sessions (contexts 5, 6) with one life each
    const rows = [life(0, 10, 20), life(0, 30, 40), life(0, 50, 60, { ctx: 1 }), life(0, 70, 80), life(1, 90, 100), life(0, 9e9, 9e9 + 10, { ctx: 5 }), life(1, 9e9 + 20, 9e9 + 30, { ctx: 6 })]
    const o = { max: 40, order: 'time' as const, clockOf: (ctx: number) => (ctx >= 5 ? 1 : 0), sessionOf: (ctx: number) => (ctx <= 1 ? 0 : ctx) }
    const t = ledgerLanes(answer(rows), o)
    expect({ clock: t.clock, lives: t.otherLives, sessions: t.otherSessions, from: t.from, to: t.to }).toEqual({ clock: 1, lives: 5, sessions: 1, from: 9e9, to: 9e9 + 30 })
    expect(t.lanes.map((x) => [x.stmt, x.stat.lives, x.lives.length])).toEqual([[0, 5, 1], [1, 2, 1]])
    // a tie in sessions: the lowest clock, as sessionLanes() chooses
    const tie = ledgerLanes(answer(rows.slice(0, 6)), o)
    expect({ clock: tie.clock, lives: tie.otherLives, sessions: tie.otherSessions }).toEqual({ clock: 0, lives: 1, sessions: 1 })
    // without sessionOf a context counts as a session: contexts 0 and 1 against 5 and 6, a tie
    expect(ledgerLanes(answer(rows), { ...o, sessionOf: undefined }).clock).toBe(0)
  })
  it('only the lives of one tim clock are drawn', () => {
    const two = answer([life(0, 10, 20), life(0, 30, 40), life(0, 9e9, 9e9 + 10, { ctx: 5 }), life(1, 9e9 + 20, 9e9 + 30, { ctx: 5 }), life(1, 50, 60)])
    const t = ledgerLanes(two, { max: 40, order: 'time', clockOf: (ctx) => (ctx === 5 ? 1 : 0) })
    expect({ clock: t.clock, other: t.otherLives, sessions: t.otherSessions, from: t.from, to: t.to }).toEqual({ clock: 0, other: 2, sessions: 1, from: 10, to: 60 })
    expect(t.lanes.map((x) => [x.stmt, x.stat.lives, x.lives.length])).toEqual([[0, 3, 2], [1, 2, 1]]) // the counts stay those of all
    expect(ledgerLanes(two, { max: 40, order: 'time', clockOf: () => 0 }).otherLives).toBe(0)
  })
})

describe('ledgerLayout', () => {
  const lane = (lives: CursorLife[]): LedgerLane => ledgerLanes(answer(lives), { max: 1, order: 'lives' }).lanes[0]
  const lay = (lives: CursorLife[], from: number, to: number, width: number) => ledgerLayout([lane(lives)], { from, to, width })[0]

  it('a life alone is its own mark, at least a glyph wide; lives with room stay apart', () => {
    const m = lay([life(0, 0, 500), life(0, 2000, 2001), life(0, 4000, 4000)], 0, 10000, 1000)
    expect(m.marks.map((x) => [x.x0, x.x1, x.n, x.row])).toEqual([[0, 50, 1, 0], [200, 200 + LEDGER_GLYPH, 1, 0], [400, 400 + LEDGER_GLYPH, 1, 0]])
    expect(m.rows).toBe(1)
  })
  it('lives that start within a slot of the mark before them join it; the cell splits as the axis narrows', () => {
    const lives = [life(0, 1000, 1010, { parse: 2, close: 0, execMiss: 1 }), life(0, 1020, 1030, { close: 1 }), life(0, 1100, 1110, { parse: 0 }), life(0, 5000, 5010, { close: -1 })]
    const wide = lay(lives, 0, 10000, 1000)
    expect(wide.marks.map((x) => [x.n, x.from, x.to])).toEqual([[3, 1000, 1110], [1, 5000, 5010]])
    expect(wide.marks[0]).toMatchObject({ x0: 100, x1: 100 + LEDGER_GLYPH, parse: [1, 1, 1], execMiss: 1, close: [1, 1, 0, 1], open: 0 })
    expect(wide.marks[1]).toMatchObject({ parse: [0, 1, 0], close: [0, 0, 0, 0], open: 1 })
    const near = lay(lives, 1000, 1200, 1000) // 5 px a µs
    expect(near.marks.map((x) => [x.n, x.x0, x.x1])).toEqual([[1, 0, 50], [1, 100, 150], [1, 500, 550]])
    // just inside and just outside the slot
    const k = 1000 / 10000
    expect(lay([life(0, 0, 0), life(0, (LEDGER_SLOT - 1) / k, (LEDGER_SLOT - 1) / k)], 0, 10000, 1000).marks).toHaveLength(1)
    expect(lay([life(0, 0, 0), life(0, LEDGER_SLOT / k, LEDGER_SLOT / k)], 0, 10000, 1000).marks).toHaveLength(2)
  })
  it('every life is in exactly one mark and the counts are conserved (pinx_worker_w01, 4,768 lives)', async () => {
    const doc = await loadDoc('pinx_worker_w01')
    const l = cursorLivesOf(doc, all, { limit: LEDGER_LIMIT })
    const t = ledgerLanes(l, { max: 3, order: 'time' })
    const lanes = [...t.lanes, t.rest!]
    for (const width of [300, 900, 2400]) {
      const out = ledgerLayout(lanes, { from: t.from, to: t.to, width })
      let n = 0
      out.forEach((x, i) => {
        const s = lanes[i].stat
        const sum = (f: (m: (typeof x.marks)[number]) => number) => x.marks.reduce((a, m) => a + f(m), 0)
        expect(sum((m) => m.n)).toBe(s.lives)
        expect(sum((m) => m.lives.length)).toBe(s.lives)
        expect([0, 1, 2].map((p) => sum((m) => m.parse[p]))).toEqual([s.noParse, s.soft, s.hard])
        expect([0, 1, 2, 3].map((c) => sum((m) => m.close[c]))).toEqual(s.close)
        expect(sum((m) => m.open)).toBe(s.open)
        expect(sum((m) => m.execMiss)).toBe(s.execMiss)
        expect(x.marks.length).toBeLessThanOrEqual(width / LEDGER_SLOT + 2)
        for (const m of x.marks) expect(m.x1 - m.x0).toBeGreaterThanOrEqual(LEDGER_GLYPH)
        n += sum((m) => m.n)
      })
      expect(n).toBe(4768)
    }
    // the lane of the statement with the most lives: nothing but no-parse starts and type 3 closes, as the trace reads
    const commit = t.lanes.find((x) => doc.statements[x.stmt].sqlId === '8ggw94h7mvxd7') ?? t.rest!
    const marks = ledgerLayout([commit], { from: t.from, to: t.to, width: 900 })[0].marks
    expect(marks.filter((m) => topKind(m.parse) === 0 && topKind(m.close, m.open) === 3).length).toBeGreaterThanOrEqual(marks.length - 2)
  })
  it('marks that overlap in time are stacked, three sub-rows at most', () => {
    const a = life(0, 0, 5000), b = life(0, 1000, 6000, { ctx: 1 }), c = life(0, 2000, 7000, { ctx: 2 }), d = life(0, 3000, 8000, { ctx: 3 }), e = life(0, 9000, 9500)
    const m = lay([a, b, c, d, e], 0, 10000, 1000)
    expect(m.marks.map((x) => x.row)).toEqual([0, 1, 2, 0, 0]) // the fourth shares the row that frees up first
    expect(m.rows).toBe(LEDGER_ROWS)
    expect(lay([a, e], 0, 10000, 1000).rows).toBe(1)
  })
  it('lives outside the axis are left out, one across an edge is cut there; no axis, no marks', () => {
    const lives = [life(0, 0, 100), life(0, 900, 2500), life(0, 5000, 9000), life(0, 9500, 9600)]
    const m = lay(lives, 1000, 6000, 500) // 0.1 px a µs
    expect(m.marks.map((x) => [x.n, x.x0, x.x1])).toEqual([[1, -10, 150], [1, 400, 500 + LEDGER_GLYPH]])
    // cells of short lives side by side stay in one row: a cell is as wide as its lives, not a glyph past its last one
    const dense = lay(Array.from({ length: 200 }, (_, i) => life(0, i * 50, i * 50 + 1)), 0, 10000, 1000) // one every 5 px
    expect(dense.rows).toBe(1)
    expect(dense.marks.every((x, i) => i === 0 || x.x0 >= dense.marks[i - 1].x1)).toBe(true)
    expect(dense.marks.map((x) => x.n).slice(0, 3)).toEqual([4, 4, 4])
    // a short life at the end of the axis keeps its whole glyph on it
    expect(lay([life(0, 0, 10), life(0, 9990, 10000, { close: -1 })], 0, 10000, 1000).marks.map((x) => [x.x0, x.x1])).toEqual([[0, LEDGER_GLYPH], [1000 - LEDGER_GLYPH, 1000]])
    expect(lay(lives, 0, 0, 500).marks).toEqual([])
    expect(lay(lives, 0, 100, 0)).toEqual({ marks: [], rows: 1 })
  })
  it('topKind: the kind of most lives, the first on a tie, -1 when the extra count has it', () => {
    expect(topKind([1, 5, 2])).toBe(1)
    expect(topKind([2, 2, 0])).toBe(0)
    expect(topKind([0, 0, 0, 3], 1)).toBe(3)
    expect(topKind([0, 1, 0, 0], 1)).toBe(-1)
    expect(topKind([0, 0, 0, 0], 1)).toBe(-1)
  })
})

describe('DataSource.cursorLives', () => {
  const fakeClient = (answer: (url: string) => Response) => {
    const fetch = vi.fn(async (url: string) => answer(url))
    return { client: { base: '', fetch } as unknown as ApiClient, fetch }
  }
  const scope = (x: Partial<{ window: { startTim: number; endTim: number } | null; contexts: Set<number> | null; events: Set<number> | null }> = {}) =>
    ({ window: null, files: null, contexts: null, events: null, includeIdle: true, ...x })

  it('LocalSource cuts the lives from the fact columns, null without facts', async () => {
    const doc = await loadDoc('cursor_cache')
    expect(new LocalSource(doc).cursorLives(scope(), { limit: LEDGER_LIMIT })).toEqual(cursorLivesOf(doc, all, { limit: LEDGER_LIMIT }))
    Object.defineProperty(doc, 'hasFacts', { value: false })
    expect(new LocalSource(doc).cursorLives(scope(), { limit: LEDGER_LIMIT })).toBeNull()
  })
  it('RemoteSource asks api/cursors/lives with the window and the contexts (not the events); 404 is "not available", asked once', async () => {
    const doc = await loadDoc('cursor_cache')
    const answer = cursorLivesOf(doc, all, { limit: 3 })
    const ok = fakeClient(() => new Response(JSON.stringify(answer)))
    const r = await new RemoteSource(doc, ok.client).cursorLives(scope({ window: { startTim: 5, endTim: 9 }, contexts: new Set([0]), events: new Set([1]) }), { stmt: 2, limit: 3 })
    expect(r).toEqual(answer)
    const url = new URL(ok.fetch.mock.calls[0][0], 'http://x')
    expect(url.pathname).toBe('/api/cursors/lives')
    expect(Object.fromEntries(url.searchParams)).toEqual({ limit: '3', stmt: '2', from: '5', to: '9', contexts: '0' })
    const old = fakeClient(() => new Response('404 page not found', { status: 404 }))
    const src = new RemoteSource(doc, old.client)
    expect(await src.cursorLives(scope(), { limit: 10 })).toBeNull()
    expect(await src.cursorLives(scope({ contexts: new Set([0]) }), { limit: 10 })).toBeNull()
    expect(old.fetch).toHaveBeenCalledTimes(1)
    const bad = fakeClient(() => new Response('boom', { status: 500 }))
    await expect(new RemoteSource(doc, bad.client).cursorLives(scope(), { limit: 10 })).rejects.toThrow(/boom/)
  })
})

describe('the words and the query keys', () => {
  it('parseNote says only what was recorded: re-execution only with an EXEC (cursor_cache.trc line 34 is a life of a CLOSE alone)', async () => {
    const doc = await loadDoc('cursor_cache')
    const lone = cursorLivesOf(doc, all, { limit: LEDGER_LIMIT }).rows.find((r) => r.line === 34)!
    expect(lone).toMatchObject({ parse: 0, execs: 0, fetches: 0, close: 1 })
    expect(parseNote(lone)).toBe('no PARSE call in this life')
    expect(parseNote({ parse: 0, execs: 1 })).toMatch(/^no PARSE call in this life: the cursor was executed without one/)
    expect(parseNote({ parse: 1, execs: 1 })).toBe('soft parse')
    expect(parseNote({ parse: 2, execs: 0 })).toBe('hard parse')
  })
  it('an answer for every statement is not kept under one statement\'s filter; another window\'s is kept, flagged stale', () => {
    const src = {} as DataSource
    const allStmts = ledgerQueryKeys('w1', null), one = ledgerQueryKeys('w1', 5), oneLater = ledgerQueryKeys('w2', 5)
    expect(new Set([allStmts.key, one.key, oneLater.key]).size).toBe(3)
    const slot = { source: src, key: allStmts.key, keep: allStmts.keep, data: 'all', settled: true }
    expect(queryView(slot, src, one.key, one.keep)).toMatchObject({ data: undefined, loading: true })      // "only this": nothing of the others shown
    const back = { source: src, key: one.key, keep: one.keep, data: 'one', settled: true }
    expect(queryView(back, src, allStmts.key, allStmts.keep)).toMatchObject({ data: undefined, loading: true }) // and the reverse
    expect(queryView(back, src, oneLater.key, oneLater.keep)).toEqual({ data: 'one', loading: true, error: null, stale: true }) // a new window: kept, stale
    expect(queryView(back, src, one.key, one.keep)).toMatchObject({ data: 'one', loading: false, stale: false })
  })
})
