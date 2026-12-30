import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { TraceDoc } from './doc'
import { CallKind, type RawDocument } from './types'
import { makeDoc } from './testdoc'

describe('makeDoc', () => {
  it('keeps its defaults: line = index + 1, cursor = statement, execNo, type and plh 0, no plans, no transactions', async () => {
    const d = await makeDoc([{ ctx: 0, stmt: 0, kind: 2, e: 5 }, { ctx: 1, stmt: 1, kind: 3, e: 7 }], { waits: [{ ctx: 0, stmt: 1, event: 0, ela: 3, tim: 9, idle: true }] })
    const c = d.calls, w = d.waits
    expect([...c.line]).toEqual([1, 2])
    expect([...c.cursor]).toEqual([0, 1])
    expect([c.execNo[1], c.type[1], c.plh[1], c.mis[1], c.parent[1], c.dep[1]]).toEqual([0, 0, 0, 0, -1, 0])
    expect([w.line[0], w.cursor[0], w.call[0], w.p1[0], w.p2[0], w.p3[0], w.obj[0], w.flags[0]]).toEqual([1, 1, -1, 0, 0, 0, -1, 2])
    expect(d.statements.map((s) => s.id)).toEqual([0, 1])
    expect(d.cursors).toEqual([{ id: 0, context: 0 }, { id: 1, context: 0 }])
    expect([d.plans, d.planLines, d.transactions]).toEqual([[], [], []])
    expect(d.stats.statements).toHaveLength(2)
  })

  it('takes the line, cursor, execNo, type, plh, mis, parent and depth of a call', async () => {
    const d = await makeDoc([
      { ctx: 0, stmt: 0, kind: 2, e: 50, line: 10, cursor: 2, execNo: 3, plh: 777, mis: 1 },
      { ctx: 0, stmt: 1, kind: 2, e: 20, line: 8, parent: 0, dep: 1 },
      { ctx: 0, stmt: 0, kind: 4, e: 1, line: 12, cursor: 2, type: 3 },
    ], { cursors: [{}] })
    const c = d.calls
    expect([...c.line]).toEqual([10, 8, 12])
    expect([...c.cursor]).toEqual([2, 1, 2])
    expect([c.execNo[0], c.plh[0], c.mis[0]]).toEqual([3, 777, 1])
    expect([c.parent[1], c.dep[1]]).toEqual([0, 1])
    expect(c.type[2]).toBe(3)
  })

  it('takes the parameters, the object, the call, the cursor and the flags of a wait', async () => {
    const d = await makeDoc([{ ctx: 0, stmt: 0, kind: 2, e: 50 }], {
      waits: [
        { ctx: 0, stmt: 0, event: 0, ela: 30, tim: 100, p1: 1415053318, p2: 589825, p3: 26468, obj: 73201, call: 0, line: 7, dep: 1 },
        { ctx: 0, stmt: 0, event: 1, ela: 900, tim: 1100, between: true, idle: true, cursor: 5 },
        { ctx: 0, stmt: 0, event: 1, ela: 4, tim: 1200, between: true },
        { ctx: 0, stmt: 0, event: 1, ela: 4, tim: 1300, between: true, idle: true, flags: 0 },
      ],
    })
    const w = d.waits
    expect([w.p1[0], w.p2[0], w.p3[0], w.obj[0], w.call[0], w.line[0], w.dep[0], w.flags[0]]).toEqual([1415053318, 589825, 26468, 73201, 0, 7, 1, 0])
    expect([...w.flags]).toEqual([0, 3, 1, 0]) // 1 between calls, 2 idle; `flags` wins
    expect([w.cursor[0], w.cursor[1]]).toEqual([0, 5])
  })

  it('adds statements and cursors after 0 and 1, each cursor in its statement\'s list', async () => {
    const d = await makeDoc([], { statements: [{ sqlId: 'abc' }, { text: 'commit', minDepth: 1 }], cursors: [{ statement: 2, number: 7 }, { statement: 2, number: 7, context: 1 }, { closed: true }] })
    expect(d.statements.map((s) => [s.id, s.sqlId, s.text, s.cursors])).toEqual([[0, 'sql0', 'select 0', [0, 4]], [1, 'sql1', 'select 1', [1]], [2, 'abc', 'select 2', [2, 3]], [3, 'sql3', 'commit', []]])
    expect(d.cursors.slice(2).map((c) => [c.id, c.number, c.statement, c.context, c.closed])).toEqual([[2, 7, 2, 0, false], [3, 7, 2, 1, false], [4, 4, 0, 0, true]])
    expect(d.stats.statements.map((s) => s.id)).toEqual([0, 1, 2, 3])
    expect(d.callsByStmt.offsets).toHaveLength(5)
    expect(d.fileOfStmt(2)).toBe(0)
  })

  it('counts the lines of each plan and numbers them', async () => {
    const d = await makeDoc([], {
      plans: [{ statement: 1, planHash: 42 }, { cursor: 1 }, {}],
      planLines: [
        { op: 'SORT AGGREGATE', timeUs: 30 },
        { op: 'TABLE ACCESS FULL', object: 'T', obj: 9, parentId: 1, depth: 1, rows: 5, cr: 12, timeUs: 25 },
        { plan: 1, op: 'INDEX UNIQUE SCAN', object: 'T_PK', id: 4 },
      ],
    })
    expect(d.plans.map((p) => [p.id, p.statement, p.cursor, p.planHash, p.first, p.n])).toEqual([[0, 1, 0, 42, 0, 2], [1, 0, 1, 0, 2, 1], [2, 0, 0, 0, 0, 0]])
    expect(d.planLines.map((l) => [l.plan, l.id, l.parentId, l.depth, l.object, l.hasStats])).toEqual([[0, 1, 0, 0, '', true], [0, 2, 1, 1, 'T', true], [1, 4, 0, 0, 'T_PK', true]])
    expect(d.plansOf(1).map((p) => p.id)).toEqual([0])
  })

  it('makes transactions: commits of context 0 unless told', async () => {
    const d = await makeDoc([], { transactions: [{ tim: 500 }, { tim: 900, rollback: 1, context: 3, line: 40, call: 2 }] })
    expect(d.transactions).toEqual([
      { id: 0, line: 1, rollback: 0, readOnly: 0, tim: 500, wallUs: 0, call: -1, context: 0 },
      { id: 1, line: 40, rollback: 1, readOnly: 0, tim: 900, wallUs: 0, call: 2, context: 3 },
    ])
  })
})

// The documents the five views of docs/PLAN-VIEWS-2.md are tested on (internal/report/findings_docs_test.go writes them): they
// carry the call and wait columns, as a standalone report does. The figures are § 2's.
describe('the real documents', () => {
  const load = async (name: string) => {
    const raw = JSON.parse(gunzipSync(readFileSync(fileURLToPath(new URL(`./testdata/findings-${name}.json.gz`, import.meta.url)))).toString('utf8'))
    return TraceDoc.fromRaw(raw.doc as RawDocument)
  }
  /** count and time of the waits between calls that are idle: the client's gaps */
  const gaps = (d: TraceDoc) => {
    let n = 0, us = 0
    for (let i = 0; i < d.waits.n; i++) if ((d.waits.flags[i] & 3) === 3) { n++; us += d.waits.ela[i] }
    return [n, us]
  }

  it('lock_episodes_big: 11 files, the enqueue waits with their parameters, the commits', async () => {
    const d = await load('lock_episodes_big')
    expect(d.hasFacts && !d.slice).toBe(true)
    expect(d.file.files).toHaveLength(11)
    const w = d.waits
    let n = 0, us = 0
    const res = new Set<string>()
    for (let i = 0; i < w.n; i++) if (d.events[w.event[i]].p1Name === 'name|mode') { n++; us += w.ela[i]; res.add(`${w.p1[i]}:${w.p2[i]}:${w.p3[i]}`); expect(w.p1[i]).toBe(1415053318) }
    expect([n, us, res.size]).toEqual([123, 36_443_068, 42])
    expect(d.statements.find((s) => s.sqlId === 'd9hwy62gq06du')?.text).toContain('MTK_HOT')
    expect(d.transactions.length).toBeGreaterThan(1000)
  })

  it('io_waits and think_time: the gaps', async () => {
    expect(gaps(await load('io_waits'))).toEqual([328, 318_664])
    expect(gaps(await load('think_time'))).toEqual([26, 10_023_212])
  })

  it('cursor_cache, plan_change and pinx_worker_w01: the calls with their close types', async () => {
    const closes = (d: TraceDoc) => {
      const by = [0, 0, 0, 0]
      for (let i = 0; i < d.calls.n; i++) if (d.calls.kind[i] === CallKind.close) by[d.calls.type[i]]++
      return by
    }
    const cc = await load('cursor_cache'), pc = await load('plan_change'), pw = await load('pinx_worker_w01')
    expect([cc.calls.n, pc.calls.n, pw.calls.n]).toEqual([219, 95, 13_156])
    expect(closes(cc)).toEqual([8, 3, 0, 34])
    expect(closes(pc)).toEqual([16, 5, 0, 4])
    expect(closes(pw)).toEqual([0, 0, 0, 4768])
  })

  it('workload: the plan lines of the object map', async () => {
    const d = await load('workload')
    expect([d.planLines.length, d.plans.length]).toEqual([479, 93])
    expect(d.planLines.filter((l) => !l.object).length).toBe(301)
  })
})
