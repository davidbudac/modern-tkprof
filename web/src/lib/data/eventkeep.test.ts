import { describe, expect, it } from 'vitest'
import { callFilter, createStore, waitFilter, type Scope } from '../state/store'
import { apply, hashOf } from '../shell/urlstate'
import { activeFilters } from './filters'
import { eventKeep } from './eventkeep'
import { responseOf } from './response'
import { rankStatements, filterStatements } from './stmtsearch'
import { LocalSource } from './source'
import { intersectRuns } from './stmtfilter'
import { makeDoc, type CallSpec, type WaitSpec } from './testdoc'
import { describePivotConfig, pivotConfigOf } from './pivotconfig'
import { CallKind, type Event } from './types'

const X = CallKind.exec, F = CallKind.fetch
const ev = (id: number, name: string, idle = false): Event => ({ id, name, class: idle ? 'Idle' : 'User I/O', p1Name: '', p2Name: '', p3Name: '', idle })
const events = [ev(0, 'db file sequential read'), ev(1, 'direct path read'), ev(2, 'SQL*Net message from client', true)]
const calls: CallSpec[] = [
  { ctx: 0, stmt: 0, kind: X, e: 100, c: 40, selfE: 80, selfC: 35, tim: 1200, waitEla: 30 }, // waits for event 1; its recursive call for event 0
  { ctx: 0, stmt: 1, kind: X, e: 20, c: 5, tim: 1190, parent: 0, dep: 1, waitEla: 8 },
  { ctx: 0, stmt: 0, kind: F, e: 50, c: 30, tim: 1300, waitEla: 15, idleEla: 500 }, // both events
  { ctx: 1, stmt: 1, kind: X, e: 200, c: 150, tim: 2000 }, // no wait
]
const waits: WaitSpec[] = [
  { ctx: 0, stmt: 1, event: 0, ela: 8, tim: 1185, call: 1, dep: 1 },
  { ctx: 0, stmt: 0, event: 1, ela: 30, tim: 1195, call: 0 },
  { ctx: 0, stmt: 0, event: 0, ela: 10, tim: 1280, call: 2 },
  { ctx: 0, stmt: 0, event: 1, ela: 5, tim: 1290, call: 2 },
  { ctx: 0, stmt: 0, event: 2, ela: 500, tim: 1800, flags: 3 }, // between calls
]
const docOf = () => makeDoc(calls, { waits, events })
const scope = (ids: number[], extra: Partial<Scope> = {}): Scope => ({ window: null, files: null, contexts: null, events: new Set(ids), includeIdle: true, ...extra })
const kept = (n: number, f: (i: number) => boolean) => Array.from({ length: n }, (_, i) => i).filter(f)

describe('the event filter over the fact columns', () => {
  it('keeps the calls an event happened in with all their waits, and a wait between calls only for itself', async () => {
    const doc = await docOf()
    const rows = (ids: number[]) => { const k = eventKeep(doc, new Set(ids)); return [kept(4, k.call), kept(5, k.wait)] }
    expect(rows([0])).toEqual([[1, 2], [0, 2, 3]]) // the recursive call is kept, its parent is not
    expect(rows([1])).toEqual([[0, 2], [1, 2, 3]])
    expect(rows([2])).toEqual([[], [4]]) // keeps no call
    expect(rows([0, 2])).toEqual([[1, 2], [0, 2, 3, 4]])
  })

  it('counts the same rows in the profile, the statements and the store\'s predicates', async () => {
    const doc = await docOf()
    const src = new LocalSource(doc)
    const sc = scope([0])
    const p = (await src.profile(sc))!
    expect(p.cpuUs).toBe(35) // 5 + 30
    expect(p.events.map((e) => [e.key, e.count, e.sum]).sort()).toEqual([[0, 2, 18], [1, 1, 5]])
    expect(responseOf(doc, sc, p).responseUs).toBe(70) // 20 + 50, the own time of both calls
    expect(responseOf(doc, sc).responseUs).toBe(0) // not the trace's while the profile is on its way
    const st = (await src.statements(sc))!
    expect(st.map((s) => [s.allCalls.count, s.elapsed, s.cpu, s.waitUs, s.idleUs, s.executions])).toEqual([[1, 50, 30, 15, 0, 1], [1, 20, 5, 8, 0, 1]]) // (the kept FETCH counts its execution)
    expect(kept(4, callFilter({ doc, ...sc })!)).toEqual([1, 2])
    expect(kept(5, waitFilter({ doc, ...sc })!)).toEqual([0, 2, 3])
  })

  it('counts a kept call without its recursive children, which count only when kept too', async () => {
    const doc = await docOf()
    const st = (await new LocalSource(doc).statements(scope([1])))!
    expect(st[0].elapsed).toBe(130) // 80 + 50: not the 20 µs below the exec
    expect(st[1].allCalls.count).toBe(0)
  })

  it('lists a statement that has only waits between its calls', async () => {
    const doc = await docOf()
    const src = new LocalSource(doc)
    const sc = scope([2])
    const st = (await src.statements(sc))!
    expect(st[0].allCalls.count).toBe(0)
    expect(st[0].idleUs).toBe(500)
    const list = (byEvent: boolean) => filterStatements(doc, rankStatements(st, 'resp', true), { narrowed: true, byEvent, hideSys: false, q: '' }).map((s) => s.id)
    expect(list(true)).toEqual([0])
    expect(list(false)).toEqual([])
    expect(responseOf(doc, sc, await src.profile(sc)).responseUs).toBe(500)
  })

  it('narrows further with the window', async () => {
    const doc = await docOf()
    const st = (await new LocalSource(doc).statements(scope([0], { window: { startTim: 1250, endTim: 1350 } })))!
    expect(st.map((s) => s.allCalls.count)).toEqual([1, 0])
  })
})

describe('the event filter in the store', () => {
  it('adds and takes out events, survives a link and a saved pivot, and is a chip', async () => {
    const doc = await docOf()
    const store = createStore()
    store.setLoaded({ doc, compare: null })
    store.actions.toggleEvent(0)
    expect(activeFilters(doc, store.getState())).toMatchObject([{ kind: 'events', label: 'Event', text: 'db file sequential read' }])
    store.actions.toggleEvent(2)
    expect([...store.getState().events!].sort()).toEqual([0, 2])
    expect(activeFilters(doc, store.getState())[0].label).toBe('Events')

    const hash = hashOf(doc, store.getState())
    const other = createStore()
    other.setLoaded({ doc, compare: null })
    apply(other, doc, hash)
    expect([...other.getState().events!].sort()).toEqual([0, 2])
    apply(other, doc, '#only=no+such+event')
    expect(other.getState().events).toBeNull()

    const cfg = pivotConfigOf(store.getState())
    expect(cfg.events).toEqual(['db file sequential read', 'SQL*Net message from client'])
    expect(describePivotConfig(cfg)).toContain('only db file sequential read, SQL*Net message from client')
    other.applyPivotConfig(cfg)
    expect([...other.getState().events!].sort()).toEqual([0, 2])

    store.actions.toggleEvent(0)
    store.actions.toggleEvent(2)
    expect(store.getState().events).toBeNull() // the last one out removes the filter
  })
})

describe('intersectRuns', () => {
  it('keeps the lines in both lists', () => {
    expect(intersectRuns([[1, 5], [8, 8], [10, 20]], [[3, 8], [12, 13], [15, 30]])).toEqual([[3, 5], [8, 8], [12, 13], [15, 20]])
    expect(intersectRuns([[1, 5]], [[6, 9]])).toEqual([])
    expect(intersectRuns([], [[6, 9]])).toEqual([])
  })
})
