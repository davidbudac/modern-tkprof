import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TraceDoc } from '../data/doc'
import type { StmtMark } from '../data/marks'
import { createStore } from './store'
import { marksKey, persistMarksLocally } from './marksPersist'

const docOf = (path: string, files?: string[]) => ({ file: { path, traceFile: path, files: files?.map((p, idx) => ({ idx, path: p, name: p })) } }) as unknown as TraceDoc
const mark: StmtMark = { stmt: { sqlId: 'abc', hash: '01234567' }, pinned: true, color: 'lime', updated: 5 }

describe('persistMarksLocally (the CLI page)', () => {
  let saved: PropertyDescriptor | undefined
  const mem = new Map<string, string>()
  beforeEach(() => {
    mem.clear()
    saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) },
    })
  })
  afterEach(() => { if (saved) Object.defineProperty(globalThis, 'localStorage', saved); else delete (globalThis as { localStorage?: unknown }).localStorage })

  it('keys a trace by its path, a set by its files', () => {
    expect(marksKey(docOf('/t/a.trc'))).toBe('mtkprof.marks:/t/a.trc')
    expect(marksKey(docOf('/t/a.trc', ['/t/a.trc', '/t/b.trc']))).toBe('mtkprof.marks:/t/a.trc\n/t/b.trc')
  })

  it('saves the marks as they change and loads them when the trace opens again', () => {
    const s1 = createStore()
    const off = persistMarksLocally(s1)
    s1.setState({ doc: docOf('/t/a.trc') })
    s1.actions.setMarks([mark])
    expect(JSON.parse(mem.get('mtkprof.marks:/t/a.trc')!)).toEqual([mark])
    off()

    const s2 = createStore()
    persistMarksLocally(s2)
    s2.setState({ doc: docOf('/t/a.trc') })
    expect(s2.getState().marks).toEqual([mark])
    // another trace has its own (none), and taking the last mark away removes the entry
    s2.setState({ doc: docOf('/t/b.trc') })
    expect(s2.getState().marks).toEqual([])
    s2.setState({ doc: docOf('/t/a.trc') })
    s2.actions.setMarks([])
    expect(mem.has('mtkprof.marks:/t/a.trc')).toBe(false)
  })

  it('reads only valid marks from storage', () => {
    mem.set('mtkprof.marks:/t/a.trc', JSON.stringify([mark, { stmt: { sqlId: 'x' } }, 'junk']))
    const s = createStore()
    persistMarksLocally(s)
    s.setState({ doc: docOf('/t/a.trc') })
    expect(s.getState().marks).toEqual([mark])
    mem.set('mtkprof.marks:/t/c.trc', '{not json')
    s.setState({ doc: docOf('/t/c.trc') })
    expect(s.getState().marks).toEqual([])
  })
})

describe('store mark actions', () => {
  it('pins (taking a colour), recolours, cycles and unpins', () => {
    const s = createStore()
    const ref = { sqlId: 'abc', hash: '01234567' }
    s.actions.pinStmt(ref)
    expect(s.getState().marks[0]).toMatchObject({ pinned: true, color: 'cyan' })
    s.actions.colorStmt(ref, 'navy')
    expect(s.getState().marks[0].color).toBe('navy')
    s.actions.cycleStmtColor(ref)
    expect(s.getState().marks[0].color).toBe('maroon')
    s.actions.cycleStmtColor(ref)
    expect(s.getState().marks[0].color).toBeUndefined()
    s.actions.pinStmt(ref)
    expect(s.getState().marks).toEqual([])
    // c on a statement without a colour takes the next free one, not the first
    const other = { sqlId: 'def', hash: '89abcdef' }
    s.actions.colorStmt(ref, 'cyan')
    s.actions.cycleStmtColor(other)
    expect(s.getState().marks[1].color).toBe('magenta')
  })
})
