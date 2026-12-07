import { describe, expect, it } from 'vitest'
import { annotationsFile, annotationsMarkdown, parseAnnotationsFile, stmtRef } from './annotations'
import {
  MARK_COLORS, cleanMarks, cycleColor, docMarks, markOf, mergeMarks, nextColor, patchMark, pinMark, pinnedFirst, type StmtMark,
} from './marks'
import type { Statement } from './types'

const st = (id: number, sqlId: string, text: string): Statement =>
  ({ id, kind: 0, sqlId, hashValue: 0, text, len: text.length, commandType: 3, commandName: 'SELECT', parsingUserId: 0, privilegeUserId: 0, minDepth: 0, firstLine: 1, cursors: [] })

const a = st(0, 'aaa', 'select 1 from dual'), b = st(1, 'bbb', 'select 2 from dual'), c = st(2, 'ccc', 'select 3 from dual')
const ra = stmtRef(a), rb = stmtRef(b), rc = stmtRef(c)

describe('patchMark / pinMark', () => {
  it('pins without a colour by taking the first free colour, keeps a colour already set, and unpins keeping the colour', () => {
    let l = pinMark([], ra, true, 10)
    expect(l).toEqual([{ stmt: ra, pinned: true, color: 'cyan', updated: 10 }])
    l = pinMark(l, rb, true, 11)
    expect(markOf(l, rb)?.color).toBe('magenta')
    l = patchMark(l, rc, { color: 'navy' }, 12)
    l = pinMark(l, rc, true, 13)
    expect(markOf(l, rc)).toEqual({ stmt: rc, color: 'navy', pinned: true, updated: 13 })
    l = pinMark(l, ra, false, 14)
    expect(markOf(l, ra)).toEqual({ stmt: ra, color: 'cyan', updated: 14 })
  })
  it('drops a mark left with neither a pin nor a colour', () => {
    let l = patchMark([], ra, { color: 'lime' }, 1)
    expect(l).toHaveLength(1)
    l = patchMark(l, ra, { color: undefined }, 2)
    expect(l).toEqual([])
    expect(patchMark([], ra, { pinned: false })).toEqual([])
  })
  it('never moves `updated` backwards (a clock step back still makes the edit the newer one)', () => {
    const l = patchMark([{ stmt: ra, color: 'lime', updated: 100 }], ra, { color: 'brown' }, 50)
    expect(l[0].updated).toBe(101)
  })
})

describe('colours', () => {
  it('next colour: the first unused, then the least used', () => {
    expect(nextColor([])).toBe('cyan')
    const all: StmtMark[] = MARK_COLORS.map((color, i) => ({ stmt: { sqlId: `s${i}`, hash: 'h' }, color, updated: 0 }))
    expect(nextColor(all)).toBe('cyan')
    expect(nextColor([...all, { stmt: { sqlId: 'x', hash: 'h' }, color: 'cyan', updated: 0 }])).toBe('magenta')
  })
  it('cycles through the palette and none, both ways', () => {
    expect(cycleColor(undefined)).toBe('cyan')
    expect(cycleColor('cyan')).toBe('magenta')
    expect(cycleColor('maroon')).toBeUndefined()
    expect(cycleColor(undefined, -1)).toBe('maroon')
    expect(cycleColor('cyan', -1)).toBeUndefined()
  })
})

describe('docMarks', () => {
  it('resolves marks to statement ids by sql_id and text (else a unique sql_id), memoised per list', () => {
    const doc = { statements: [a, b, c] }
    const list: StmtMark[] = [
      { stmt: rb, pinned: true, color: 'lime', updated: 1 },
      { stmt: { sqlId: 'ccc', hash: 'ffffffff' }, color: 'brown', updated: 2 }, // re-parsed text, the only ccc
      { stmt: { sqlId: 'zzz', hash: 'ffffffff' }, pinned: true, updated: 3 }, // not in this trace
    ]
    const m = docMarks(doc, list)
    expect([...m.pinned]).toEqual([1])
    expect([...m.colors]).toEqual([[1, 'lime'], [2, 'brown']])
    expect(docMarks(doc, list)).toBe(m)
    expect(docMarks(doc, []).byId.size).toBe(0)
  })
})

describe('pinnedFirst', () => {
  it('puts the pinned rows first, each group in its own order, and returns the rows themselves when none is pinned', () => {
    const rows = [5, 3, 9, 1, 7]
    expect(pinnedFirst(rows, (r) => r === 9 || r === 1)).toEqual([9, 1, 5, 3, 7])
    expect(pinnedFirst(rows, () => false)).toBe(rows)
  })
})

describe('merge and files', () => {
  it('merges by statement, the newer mark wins', () => {
    const cur: StmtMark[] = [{ stmt: ra, color: 'cyan', updated: 5 }, { stmt: rb, pinned: true, updated: 9 }]
    const inc: StmtMark[] = [{ stmt: ra, color: 'lime', updated: 6 }, { stmt: rb, color: 'navy', updated: 3 }, { stmt: rc, pinned: true, updated: 1 }]
    expect(mergeMarks(cur, inc)).toEqual([{ stmt: ra, color: 'lime', updated: 6 }, { stmt: rb, pinned: true, updated: 9 }, { stmt: rc, pinned: true, updated: 1 }])
  })
  it('cleans untrusted marks: unknown colours and fields go, empty marks and bad refs are skipped', () => {
    const r = cleanMarks([
      { stmt: ra, color: 'cyan', pinned: true, updated: 1, extra: 'x' },
      { stmt: rb, color: 'purple', updated: 2 }, // unknown colour, nothing left
      { stmt: rc, color: 'purple', pinned: true, updated: 3 },
      { stmt: { sqlId: 'x' }, pinned: true },
      'nope',
    ])
    expect(r.marks).toEqual([{ stmt: ra, color: 'cyan', pinned: true, updated: 1 }, { stmt: rc, pinned: true, updated: 3 }])
    expect(r.skipped).toBe(3)
    expect(cleanMarks(undefined)).toEqual({ marks: [], skipped: 0 })
  })
  it('round-trips through the annotations file, which stays version 1 and reads files without marks', () => {
    const marks: StmtMark[] = [{ stmt: ra, color: 'magenta', pinned: true, updated: 7 }]
    const f = annotationsFile('id', 'x.trc', [], [], new Date('2026-12-07T10:00:00Z'), marks)
    expect(f.version).toBe(1)
    const back = parseAnnotationsFile(JSON.stringify(f))
    expect(back.marks).toEqual(marks)
    expect(back.skipped).toBe(0)
    expect('marks' in annotationsFile('id', 'x.trc', [], [])).toBe(false)
    expect(parseAnnotationsFile(JSON.stringify({ version: 1, identity: 'x', trace: 't', annotations: [] })).marks).toEqual([])
    const md = annotationsMarkdown(f, { stmtLabel: (r) => `\`${r.sqlId}\`` })
    expect(md).toContain('## Pinned and coloured statements\n\n- `aaa` · pinned · magenta')
  })
})
