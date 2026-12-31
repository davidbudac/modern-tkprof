import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { TraceDoc } from './doc'
import type { PlanLine, RawDocument, RefObject } from './types'
import { makeDoc } from './testdoc'
import { effectiveContexts } from './fileset'
import {
  arcPath, dictSummary, edgeText, graphLayout, GRAPH_LABELLED_EDGES, GRAPH_MAX, kindWord, nodeRect, objGraph, objLabel, objMatrix, opVerbs, pathOf, PATHS, R_MIN,
  ringOf, segHitsRect, springLayout, type ObjCell, type ObjGraph, type ObjMatrix, type ObjRow, type Path, type Rect,
} from './objmatrix'

const load = async (name: string, objects?: RefObject[]) => {
  const raw = JSON.parse(gunzipSync(readFileSync(fileURLToPath(new URL(`./testdata/findings-${name}.json.gz`, import.meta.url)))).toString('utf8'))
  return TraceDoc.fromRaw((objects ? { ...raw.doc, objects } : raw.doc) as RawDocument)
}
const all = { contexts: null, window: null }
const row = (m: ObjMatrix, name: string): ObjRow => {
  for (const r of m.rows) { if (r.name === name) return r; for (const c of r.children) if (c.name === name) return c }
  throw new Error(`no row ${name}`)
}
/** statements, rows, cr (self), self time */
const nums = (c: ObjCell | undefined) => (c ? [c.stmts.length, c.rows, c.cr, c.selfUs] : null)
const cells = (r: ObjRow, which: 'cells' | 'own' = 'cells') => Object.fromEntries(PATHS.filter((p) => r[which][p]).map((p) => [p, nums(r[which][p])]))
const L = (id: number, parentId: number, op: string, object = '', o: Partial<PlanLine> = {}): Partial<PlanLine> => ({ id, parentId, op, object, obj: object ? 1000 + object.length * 7 + object.charCodeAt(object.length - 1) : 0, ...o })

describe('the access path of an operation', () => {
  it.each<[string, Path]>([
    ['TABLE ACCESS FULL', 'full'], ['TABLE ACCESS STORAGE FULL', 'full'], ['TABLE ACCESS INMEMORY FULL', 'full'], ['MAT_VIEW ACCESS FULL', 'full'],
    ['INDEX FAST FULL SCAN', 'full'], ['INDEX SAMPLE FAST FULL SCAN', 'full'],
    ['TABLE ACCESS BY INDEX ROWID', 'rowid'], ['TABLE ACCESS BY INDEX ROWID BATCHED', 'rowid'], ['TABLE ACCESS BY LOCAL INDEX ROWID', 'rowid'], ['TABLE ACCESS BY USER ROWID', 'rowid'],
    ['INDEX UNIQUE SCAN', 'iunique'],
    ['INDEX RANGE SCAN', 'irange'], ['INDEX RANGE SCAN DESCENDING', 'irange'], ['INDEX SKIP SCAN', 'irange'], ['INDEX FULL SCAN', 'irange'], ['INDEX FULL SCAN (MIN/MAX)', 'irange'],
    ['BITMAP INDEX SINGLE VALUE', 'irange'],
    ['LOAD TABLE CONVENTIONAL', 'dml'], ['LOAD AS SELECT', 'dml'], ['INSERT', 'dml'], ['UPDATE', 'dml'], ['DELETE', 'dml'], ['MERGE', 'dml'],
    ['MERGE JOIN', 'other'], ['MERGE JOIN CARTESIAN', 'other'], ['SEQUENCE', 'other'], ['TABLE ACCESS CLUSTER', 'other'], ['HASH JOIN', 'other'], ['SORT AGGREGATE', 'other'],
  ])('%s is %s', (op, path) => { expect(pathOf(op)).toBe(path) })
})

// docs/PLAN-VIEWS-2.md § 2 "Object map": testdata/sets/workload (docs/viz-concepts/round5/acceptance.md § 4 names the rule behind each number)
describe('the object matrix of the workload set', () => {
  it('counts the dumps, the lines and what names no object', async () => {
    const m = objMatrix(await load('workload'), all)
    expect([m.lines, m.dumps, m.allDumps, m.stmts, m.skipped, m.hasStats]).toEqual([479, 93, 93, 57, 0, true])
    expect(m.selfUs).toBe(604_841)
    expect(m.noObject.lines).toBe(301)
    expect(m.noObject.selfUs).toBe(523_268)
    expect((100 * m.noObject.share).toFixed(1)).toBe('86.5')
    expect(m.noObject.top).toEqual([
      { op: 'PX COORDINATOR', selfUs: 127_603 }, { op: 'HASH GROUP BY', selfUs: 126_037 }, { op: 'PX BLOCK ITERATOR', selfUs: 106_588 }, { op: 'BUFFER SORT', selfUs: 55_059 },
    ])
    expect(m.unscopedWindow).toBe(false)
  })

  it('gives the table of the plan with the indexes folded in: statements, rows, cr, self time', async () => {
    const m = objMatrix(await load('workload'), all)
    expect(cells(row(m, 'MTK_ORDERS'))).toEqual({
      dml: [3, 1, 54, 30_382], full: [6, 400_062, 3_435, 24_500], rowid: [23, 259, 259, 645], irange: [24, 266, 14, 176], iunique: [1, 1, 2, 15],
    })
    expect(opVerbs(row(m, 'MTK_ORDERS').cells.dml!)).toEqual(['delete', 'load', 'update'])
    expect(cells(row(m, 'MTK_AUDIT'))).toEqual({ dml: [1, 0, 32, 10_874] })
    expect(opVerbs(row(m, 'MTK_AUDIT').cells.dml!)).toEqual(['load'])
    expect(cells(row(m, 'MTK_CUST'))).toEqual({ full: [1, 20_000, 1_212, 5_680], iunique: [1, 2, 4, 28], irange: [2, 43, 5, 22], rowid: [2, 42, 4, 20] })
    expect(cells(row(m, 'MTK_SEQ'))).toEqual({ other: [2, 2, 3, 2_041] })
    expect(row(m, 'MTK_SEQ').cells.other!.ops).toEqual(['SEQUENCE'])
    // the six full scans of MTK_ORDERS, per statement
    expect(row(m, 'MTK_ORDERS').cells.full!.uses.map((u) => u.rows).sort((a, b) => b - a)).toEqual([100_003, 100_003, 100_002, 100_002, 27, 25])
  })

  it('keeps each object\'s own lines: the table without its indexes, each index on its own', async () => {
    const m = objMatrix(await load('workload'), all)
    const orders = row(m, 'MTK_ORDERS')
    expect(cells(orders, 'own')).toEqual({ dml: [3, 1, 54, 30_382], full: [6, 400_062, 3_435, 24_500], rowid: [23, 259, 259, 645] })
    expect(orders.children.map((c) => c.name)).toEqual(['MTK_ORDERS_CUST_IX', 'MTK_ORDERS_PK']) // most self time first
    expect(cells(row(m, 'MTK_ORDERS_CUST_IX'))).toEqual({ irange: [24, 266, 14, 176] })
    expect(cells(row(m, 'MTK_ORDERS_PK'))).toEqual({ iunique: [1, 1, 2, 15] })
    expect(cells(row(m, 'MTK_CUST'), 'own')).toEqual({ full: [1, 20_000, 1_212, 5_680], rowid: [2, 42, 4, 20] })
    expect(cells(row(m, 'MTK_CUST_PK'))).toEqual({ iunique: [1, 2, 4, 28], irange: [2, 43, 5, 22] })
    for (const r of m.rows) for (const c of r.children) { expect(c.kind).toBe('index'); expect(c.cells).toBe(c.own); expect(c.children).toEqual([]) }
    // a row's total and statements are of the folded row
    expect([orders.selfUs, orders.stmts.length, orders.lines]).toEqual([55_718, 31, orders.uses.reduce((a, u) => a + u.lines, 0)])
    expect(orders.selfUs).toBe(PATHS.reduce((a, p) => a + (orders.cells[p]?.selfUs ?? 0), 0))
  })

  it('a table\'s own totals leave its indexes out: what "own rows" shows', async () => {
    const m = objMatrix(await load('workload'), all)
    const o = row(m, 'MTK_ORDERS')
    expect([o.selfUs, o.stmts.length, o.uses.length]).toEqual([55_718, 31, 31])
    expect([o.ownTotals.selfUs, o.ownTotals.stmts.length, o.ownTotals.uses.length]).toEqual([55_527, 30, 30])
    // the own cells and the own totals are of the same lines
    const cellsUs = (c: ObjRow['own']) => PATHS.reduce((a, p) => a + (c[p]?.selfUs ?? 0), 0)
    for (const r of m.rows) {
      expect(cellsUs(r.own), r.name).toBe(r.ownTotals.selfUs)
      expect(cellsUs(r.cells), r.name).toBe(r.selfUs)
      expect(r.ownTotals.selfUs + r.children.reduce((a, c) => a + c.selfUs, 0), r.name).toBe(r.selfUs)
      for (const c of r.children) expect([c.ownTotals.selfUs, c.ownTotals.stmts, c.ownTotals.uses]).toEqual([c.selfUs, c.stmts, c.uses]) // an index has no rows under it
      if (r.children.length === 0) expect(r.ownTotals.selfUs).toBe(r.selfUs)
    }
  })

  it('names 44 objects, four of them the application\'s, and keeps the dictionary apart', async () => {
    const m = objMatrix(await load('workload'), all)
    expect(m.objects).toBe(44)
    const app = m.rows.filter((r) => !r.dict)
    expect(app.map((r) => [r.name, r.kind, kindWord(r)])).toEqual([['MTK_ORDERS', 'table', 'table'], ['MTK_AUDIT', 'table', 'table'], ['MTK_CUST', 'table', 'table'], ['MTK_SEQ', 'other', 'sequence']])
    expect(app.reduce((a, r) => a + r.children.length, 0)).toBe(3)
    // 37 dictionary names: 18 tables, their 17 indexes, and two indexes no plan ties to a table (no `$` in their names: only recursive SQL parsed by SYS reads them)
    expect(dictSummary(m)).toEqual({ objects: 37, tables: 18, folded: 17, rows: 20, stmts: 22, selfUs: 7_190 })
    expect(m.rows.filter((r) => r.dict && r.kind === 'index').map((r) => r.name).sort()).toEqual(['I_OBJ5', 'I_USER#'])
    for (const r of m.rows) for (const c of r.children) expect(c.dict).toBe(r.dict)
    // rows are in order of self time
    for (let i = 1; i < m.rows.length; i++) expect(m.rows[i - 1].selfUs).toBeGreaterThanOrEqual(m.rows[i].selfUs)
  })

  it('draws 4 nodes, 1 join edge from 2 statements and 2 sequence feeds; MTK_AUDIT is joined to nothing', async () => {
    const doc = await load('workload')
    const m = objMatrix(doc, all)
    const g = objGraph(m)
    expect(g.nodes.map((n) => n.row.name)).toEqual(['MTK_ORDERS', 'MTK_AUDIT', 'MTK_CUST', 'MTK_SEQ'])
    expect(g.hidden).toBe(0)
    const name = (i: number) => g.nodes[i].row.name
    const joins = g.edges.filter((e) => e.kind === 'join'), feeds = g.edges.filter((e) => e.kind === 'feed')
    expect(joins.map((e) => [name(e.a), name(e.b), e.stmts.length, e.methods])).toEqual([['MTK_ORDERS', 'MTK_CUST', 2, { 'HASH JOIN': 1, 'NESTED LOOPS OUTER': 1 }]])
    expect(joins[0].uses.map((u) => [doc.statements[u.stmt].sqlId, u.op])).toEqual([['24an7g8b1j44h', 'NESTED LOOPS OUTER'], ['7stbd5dvg5quq', 'HASH JOIN']])
    expect(feeds.map((e) => [name(e.a), name(e.b), e.stmts.length, e.methods]).sort()).toEqual([['MTK_SEQ', 'MTK_AUDIT', 1, {}], ['MTK_SEQ', 'MTK_ORDERS', 1, {}]])
    expect(g.edges.some((e) => e.kind === 'join' && (name(e.a) === 'MTK_AUDIT' || name(e.b) === 'MTK_AUDIT'))).toBe(false)
    // the largest disc is 1 and on the left, the others √ of their share, not under the minimum
    expect(g.nodes[0].r).toBe(1)
    expect(g.nodes[0].x).toBeLessThanOrEqual(0.5)
    expect(g.nodes[1].r).toBeCloseTo(Math.sqrt(10_874 / 55_718), 6)
    for (const n of g.nodes) { expect(n.r).toBeGreaterThanOrEqual(R_MIN); expect(n.x).toBeGreaterThanOrEqual(0); expect(n.x).toBeLessThanOrEqual(1); expect(n.y).toBeGreaterThanOrEqual(0); expect(n.y).toBeLessThanOrEqual(1) }
    // with the dictionary: the 24 rows, and the joins of the recursive SQL
    const gd = objGraph(m, { dictionary: true })
    expect([gd.nodes.length, gd.hidden]).toEqual([24, 0])
    expect(gd.edges.filter((e) => e.kind === 'join').length).toBe(10)
    expect(objGraph(m, { dictionary: true, max: 5 })).toMatchObject({ hidden: 19 })
  })

  it('is narrowed by files and sessions, not by the time window', async () => {
    const doc = await load('workload')
    const report = (doc.file.files ?? []).findIndex((f) => f.name.endsWith('mtk_wl_report.trc'))
    expect(report).toBeGreaterThanOrEqual(0)
    const contexts = effectiveContexts(doc, new Set([report]), null)
    const m = objMatrix(doc, { contexts, window: { startTim: 1, endTim: 2 } })
    expect(m.unscopedWindow).toBe(true)
    expect(m.allDumps).toBe(93)
    expect(m.dumps).toBe(doc.plans.filter((p) => doc.fileOfCursor(p.cursor) === report).length)
    expect(m.dumps).toBeGreaterThan(0)
    expect(m.dumps).toBeLessThan(93)
    expect(row(m, 'MTK_ORDERS').cells.dml).toBeUndefined() // the DML ran in other sessions
    expect(objMatrix(doc, { contexts: new Set(), window: null })).toMatchObject({ dumps: 0, lines: 0, rows: [], links: [] })
  })

  it('takes owner, name and type from a reference bundle, and the dictionary from the owner', async () => {
    const doc = await load('workload', [
      { id: 108611, owner: 'MTK', name: 'MTK_ORDERS', type: 'TABLE' }, { id: 108613, owner: 'MTK', name: 'MTK_ORDERS_CUST_IX', type: 'INDEX' },
      { id: 108621, owner: 'MTK', name: 'MTK_SEQ', type: 'SEQUENCE' }, { id: 18, owner: 'SYS', name: 'OBJ$', type: 'TABLE' }, { id: 100, owner: 'APP', name: 'SEQ$', type: 'TABLE' },
    ])
    const m = objMatrix(doc, all)
    const orders = row(m, 'MTK_ORDERS')
    expect([orders.key, orders.owner, objLabel(orders), orders.type, orders.dict]).toEqual(['MTK.MTK_ORDERS', 'MTK', 'MTK.MTK_ORDERS', 'TABLE', false])
    expect(orders.children.map((c) => c.key)).toEqual(['MTK.MTK_ORDERS_CUST_IX', 'MTK_ORDERS_PK']) // one named by the bundle, one by the plan
    expect(row(m, 'OBJ$').dict).toBe(true)
    expect(row(m, 'SEQ$').dict).toBe(false) // the bundle says whose it is: the `$` does not decide
    expect(kindWord(row(m, 'MTK_SEQ'))).toBe('sequence')
    expect(cells(orders)).toMatchObject({ full: [6, 400_062, 3_435, 24_500] })
  })
})

describe('the object matrix of other documents', () => {
  it('io_waits: a hash join of MTK_CUST and MTK_ORDERS', async () => {
    const doc = await load('io_waits')
    const m = objMatrix(doc, all)
    const g = objGraph(m)
    expect(g.nodes.map((n) => n.row.name).sort()).toEqual(['MTK_CUST', 'MTK_ORDERS'])
    expect(g.edges.map((e) => [e.kind, e.methods])).toEqual([['join', { 'HASH JOIN': 1 }]])
    expect(doc.statements[g.edges[0].stmts[0]].sqlId).toBe('7r10y07tqpg98')
    expect(graphLayout(g, { width: 900 }).nodes.length).toBe(2)
  })

  it('a document without plan dumps: nothing, and no graph', async () => {
    const m = objMatrix(await makeDoc([]), all)
    expect(m).toMatchObject({ rows: [], links: [], dumps: 0, allDumps: 0, lines: 0, selfUs: 0, objects: 0, hasStats: false, noObject: { lines: 0, selfUs: 0, share: 0, top: [] } })
    expect(objGraph(m)).toEqual({ nodes: [], edges: [], hidden: 0 })
  })
})

describe('the rules, on hand-built plans', () => {
  it('self values are clamped at 0 per line and summed over the dumps; a statement with two dumps counts once', async () => {
    const doc = await makeDoc([], {
      statements: [{}],
      plans: [{ id: 0, statement: 2, line: 10 }, { id: 1, statement: 2, line: 50 }, { id: 2, statement: 1, line: 90 }],
      planLines: [
        // dump 0: the parent reports less time and fewer gets than its child (sampled timings)
        { plan: 0, ...L(1, 0, 'SORT AGGREGATE', '', { timeUs: 100, cr: 5, rows: 1, line: 10 }) },
        { plan: 0, ...L(2, 1, 'TABLE ACCESS FULL', 'T_A', { timeUs: 400, cr: 9, pr: 3, rows: 70, line: 11 }) },
        // dump 1 of the same statement
        { plan: 1, ...L(1, 0, 'SORT AGGREGATE', '', { timeUs: 900, cr: 20, rows: 1, line: 50 }) },
        { plan: 1, ...L(2, 1, 'TABLE ACCESS FULL', 'T_A', { timeUs: 600, cr: 20, pr: 1, pw: 2, rows: 30, line: 51 }) },
        // another statement
        { plan: 2, ...L(1, 0, 'TABLE ACCESS FULL', 'T_A', { timeUs: 50, cr: 2, rows: 4, line: 90 }) },
      ],
    })
    const m = objMatrix(doc, all)
    expect([m.dumps, m.stmts, m.lines, m.objects]).toEqual([3, 2, 5, 1])
    expect(m.selfUs).toBe(0 + 400 + 300 + 600 + 50)
    expect(m.noObject).toEqual({ lines: 2, selfUs: 300, share: 300 / 1350, top: [{ op: 'SORT AGGREGATE', selfUs: 300 }] })
    const c = row(m, 'T_A').cells.full!
    expect([c.stmts, c.lines, c.rows, c.cr, c.pr, c.pw, c.selfUs, c.ops]).toEqual([[1, 2], 3, 104, 31, 4, 2, 1050, ['TABLE ACCESS FULL']])
    // per statement: the sums, and the dump with the most self time and its line
    expect(c.uses).toEqual([
      { stmt: 2, plan: 1, cursor: 0, line: 51, ops: ['TABLE ACCESS FULL'], lines: 2, dumps: 2, rows: 100, cr: 29, selfUs: 1000 },
      { stmt: 1, plan: 2, cursor: 0, line: 90, ops: ['TABLE ACCESS FULL'], lines: 1, dumps: 1, rows: 4, cr: 2, selfUs: 50 },
    ])
  })

  it('three tables: two joins make three edges, a self-join none; the index of a join\'s inner table is its table', async () => {
    const doc = await makeDoc([], {
      plans: [{ id: 0, statement: 1 }],
      planLines: [
        L(1, 0, 'HASH JOIN'),
        L(2, 1, 'NESTED LOOPS'),
        L(3, 2, 'TABLE ACCESS FULL', 'T_A', { timeUs: 30 }),
        L(4, 2, 'TABLE ACCESS BY INDEX ROWID', 'T_B', { timeUs: 20, pos: 2 }),
        L(5, 4, 'INDEX UNIQUE SCAN', 'T_B_PK', { timeUs: 5 }),
        L(6, 1, 'HASH JOIN', '', { pos: 2 }),
        L(7, 6, 'TABLE ACCESS FULL', 'T_C', { timeUs: 9 }),
        L(8, 6, 'TABLE ACCESS FULL', 'T_C', { timeUs: 9, pos: 2 }),
      ],
    })
    const m = objMatrix(doc, all)
    expect(m.rows.map((r) => [r.name, r.children.map((c) => c.name)])).toEqual([['T_A', []], ['T_B', ['T_B_PK']], ['T_C', []]]) // self time 30, 15 + 5, 18
    const name = (i: number) => m.rows[i].name
    expect(m.links.map((l) => [l.kind, name(l.a), name(l.b), l.methods, l.stmts])).toEqual([
      ['join', 'T_A', 'T_B', { 'NESTED LOOPS': 1 }, [1]],
      ['join', 'T_A', 'T_C', { 'HASH JOIN': 1 }, [1]],
      ['join', 'T_B', 'T_C', { 'HASH JOIN': 1 }, [1]],
    ])
    expect(edgeText(m.links[1])).toBe('HASH JOIN × 1')
  })

  it('folds an index by what the plans show: by rowid, UPDATE and DELETE, a batched nested loop, through a bitmap conversion', async () => {
    const doc = await makeDoc([], {
      plans: [{ id: 0, statement: 1 }, { id: 1, statement: 1 }, { id: 2, statement: 1 }, { id: 3, statement: 1 }, { id: 4, statement: 1 }],
      planLines: [
        // NESTED LOOPS (NESTED LOOPS (outer, index), TABLE ACCESS BY INDEX ROWID): the index is the inner table's
        { plan: 0, ...L(1, 0, 'NESTED LOOPS') }, { plan: 0, ...L(2, 1, 'NESTED LOOPS') }, { plan: 0, ...L(3, 2, 'TABLE ACCESS FULL', 'T_A') },
        { plan: 0, ...L(4, 2, 'INDEX RANGE SCAN', 'T_B_IX', { pos: 2 }) }, { plan: 0, ...L(5, 1, 'TABLE ACCESS BY INDEX ROWID', 'T_B', { pos: 2 }) },
        { plan: 1, ...L(1, 0, 'UPDATE', 'T_U') }, { plan: 1, ...L(2, 1, 'INDEX UNIQUE SCAN', 'T_U_PK') },
        { plan: 2, ...L(1, 0, 'DELETE', 'T_D') }, { plan: 2, ...L(2, 1, 'INDEX RANGE SCAN', 'T_D_IX') },
        { plan: 3, ...L(1, 0, 'TABLE ACCESS BY INDEX ROWID BATCHED', 'T_E') }, { plan: 3, ...L(2, 1, 'BITMAP CONVERSION TO ROWIDS') }, { plan: 3, ...L(3, 2, 'BITMAP INDEX SINGLE VALUE', 'T_E_BIX') },
        // an index-only scan: no table in sight, the index stays its own row; a fast full scan of it is a full scan
        { plan: 4, ...L(1, 0, 'SORT AGGREGATE') }, { plan: 4, ...L(2, 1, 'INDEX FAST FULL SCAN', 'T_F_IX') },
      ],
    })
    const m = objMatrix(doc, all)
    const kids = Object.fromEntries(m.rows.map((r) => [r.name, r.children.map((c) => c.name)]))
    expect(kids).toEqual({ T_A: [], T_B: ['T_B_IX'], T_U: ['T_U_PK'], T_D: ['T_D_IX'], T_E: ['T_E_BIX'], T_F_IX: [] })
    expect([row(m, 'T_F_IX').kind, Object.keys(row(m, 'T_F_IX').cells)]).toEqual(['index', ['full']])
    // the batched loop is one join of T_A and T_B, not one of the index and its own table
    expect(m.links.map((l) => [m.rows[l.a].name, m.rows[l.b].name, l.methods]).map(([a, b, x]) => [[a, b].sort().join('-'), x])).toEqual([['T_A-T_B', { 'NESTED LOOPS': 1 }]])
  })

  it('only the batched nested loop gives an index to the table one level up: not another join method, not a table with its own index', async () => {
    const doc = await makeDoc([], {
      plans: [{ id: 0, statement: 1 }, { id: 1, statement: 1 }, { id: 2, statement: 1 }, { id: 3, statement: 1 }],
      planLines: [
        // HASH JOIN (HASH JOIN (A, INDEX FAST FULL SCAN B_IX), TABLE ACCESS BY INDEX ROWID C): B_IX is a row source of its own
        { plan: 0, ...L(1, 0, 'HASH JOIN') }, { plan: 0, ...L(2, 1, 'HASH JOIN') }, { plan: 0, ...L(3, 2, 'TABLE ACCESS FULL', 'T_A', { timeUs: 9 }) },
        { plan: 0, ...L(4, 2, 'INDEX FAST FULL SCAN', 'T_B_IX', { pos: 2, timeUs: 5 }) }, { plan: 0, ...L(5, 1, 'TABLE ACCESS BY INDEX ROWID', 'T_C', { pos: 2, timeUs: 3 }) },
        // nested loops, but the table one level up has its own index: T_D_IX is not what gives its rowids
        { plan: 1, ...L(1, 0, 'NESTED LOOPS') }, { plan: 1, ...L(2, 1, 'NESTED LOOPS') }, { plan: 1, ...L(3, 2, 'TABLE ACCESS FULL', 'T_A') },
        { plan: 1, ...L(4, 2, 'INDEX RANGE SCAN', 'T_D_IX', { pos: 2 }) }, { plan: 1, ...L(5, 1, 'TABLE ACCESS BY INDEX ROWID', 'T_E', { pos: 2 }) }, { plan: 1, ...L(6, 5, 'INDEX UNIQUE SCAN', 'T_E_PK') },
        // nested loops with the index on the outer side, and a fast full scan on the inner side: neither gives the rowids
        { plan: 2, ...L(1, 0, 'NESTED LOOPS') }, { plan: 2, ...L(2, 1, 'NESTED LOOPS') }, { plan: 2, ...L(3, 2, 'INDEX RANGE SCAN', 'T_F_IX') },
        { plan: 2, ...L(4, 2, 'INDEX FAST FULL SCAN', 'T_G_IX', { pos: 2 }) }, { plan: 2, ...L(5, 1, 'TABLE ACCESS BY INDEX ROWID', 'T_H', { pos: 2 }) },
        // the shape of the batched loop with hash joins: a range scan is a row source there, not the rowids of the table above
        { plan: 3, ...L(1, 0, 'HASH JOIN') }, { plan: 3, ...L(2, 1, 'HASH JOIN') }, { plan: 3, ...L(3, 2, 'TABLE ACCESS FULL', 'T_A') },
        { plan: 3, ...L(4, 2, 'INDEX RANGE SCAN', 'T_I_IX', { pos: 2 }) }, { plan: 3, ...L(5, 1, 'TABLE ACCESS BY INDEX ROWID', 'T_J', { pos: 2 }) },
      ],
    })
    const m = objMatrix(doc, all)
    const kids = Object.fromEntries(m.rows.map((r) => [r.name, r.children.map((c) => c.name)]))
    expect(kids).toEqual({ T_A: [], T_B_IX: [], T_C: [], T_D_IX: [], T_E: ['T_E_PK'], T_F_IX: [], T_G_IX: [], T_H: [], T_I_IX: [], T_J: [] })
    // the first plan: three nodes and the three joins between them
    const pairs = m.links.filter((l) => l.kind === 'join').map((l) => [m.rows[l.a].name, m.rows[l.b].name].sort().join('-'))
    for (const p of ['T_A-T_B_IX', 'T_A-T_C', 'T_B_IX-T_C']) expect(pairs, p).toContain(p)
  })

  it('an index the plans show under two tables goes to the first by name and names the other; one read as a table too is not folded', async () => {
    const doc = await makeDoc([], {
      plans: [{ id: 0, statement: 1 }, { id: 1, statement: 1 }, { id: 2, statement: 1 }],
      planLines: [
        { plan: 0, ...L(1, 0, 'TABLE ACCESS BY INDEX ROWID', 'T_Z') }, { plan: 0, ...L(2, 1, 'INDEX RANGE SCAN', 'SHARED_IX') },
        { plan: 1, ...L(1, 0, 'TABLE ACCESS BY INDEX ROWID', 'T_M') }, { plan: 1, ...L(2, 1, 'INDEX RANGE SCAN', 'SHARED_IX') },
        // an index-organised table: read by an index scan under an access by rowid, and by a full scan of its own
        { plan: 2, ...L(1, 0, 'TABLE ACCESS BY INDEX ROWID', 'T_Z') }, { plan: 2, ...L(2, 1, 'INDEX UNIQUE SCAN', 'T_IOT') }, { plan: 2, ...L(3, 0, 'TABLE ACCESS FULL', 'T_IOT', { pos: 2 }) },
      ],
    })
    const m = objMatrix(doc, all)
    expect(row(m, 'T_M').children.map((c) => [c.name, c.also])).toEqual([['SHARED_IX', ['T_Z']]])
    expect(row(m, 'T_Z').children).toEqual([])
    expect(m.rows.map((r) => r.name)).toContain('T_IOT')
  })

  it('a sequence under a DML line feeds that table; a MERGE JOIN is a join, not DML', async () => {
    const doc = await makeDoc([], {
      plans: [{ id: 0, statement: 0 }, { id: 1, statement: 1 }],
      planLines: [
        { plan: 0, ...L(1, 0, 'LOAD TABLE CONVENTIONAL', 'T_LOG', { timeUs: 50 }) }, { plan: 0, ...L(2, 1, 'COUNT') }, { plan: 0, ...L(3, 2, 'SEQUENCE', 'T_SEQ', { timeUs: 7 }) },
        { plan: 1, ...L(1, 0, 'MERGE JOIN') }, { plan: 1, ...L(2, 1, 'TABLE ACCESS FULL', 'T_LOG') }, { plan: 1, ...L(3, 1, 'TABLE ACCESS FULL', 'T_X', { pos: 2 }) },
      ],
    })
    const m = objMatrix(doc, all)
    const name = (i: number) => m.rows[i].name
    expect(m.links.map((l) => [l.kind, name(l.a), name(l.b), l.methods, l.uses.map((u) => u.op)])).toEqual([
      ['join', 'T_LOG', 'T_X', { 'MERGE JOIN': 1 }, ['MERGE JOIN']],
      ['feed', 'T_SEQ', 'T_LOG', {}, ['SEQUENCE']],
    ])
    expect(edgeText(m.links[1])).toBe('feeds')
    expect(m.noObject.top.map((t) => t.op)).toEqual(['COUNT', 'MERGE JOIN'])
  })

  it('reads a partitioned line through splitOp, takes an obj# without a name as `obj# N`, and leaves out what Row flow leaves out', async () => {
    const doc = await makeDoc([], {
      plans: [{ id: 0, statement: 1 }, { id: 1, statement: 1 }],
      planLines: [
        { plan: 0, ...L(1, 0, 'PARTITION RANGE ITERATOR PARTITION: KEY', 'KEY'), obj: 0 },
        { plan: 0, ...L(2, 1, 'TABLE ACCESS FULL T_PART PARTITION: KEY', 'KEY'), obj: 77001 },
        { plan: 0, ...L(3, 1, 'TABLE ACCESS FULL', ''), obj: 77002, pos: 2 },
        // a repeated id: Row flow stops there, two lines are left out
        { plan: 1, ...L(1, 0, 'TABLE ACCESS FULL', 'T_A') }, { plan: 1, ...L(1, 0, 'TABLE ACCESS FULL', 'T_B') }, { plan: 1, ...L(2, 1, 'INDEX RANGE SCAN', 'T_B_IX') },
      ],
    })
    const m = objMatrix(doc, all)
    expect(m.rows.map((r) => [r.name, r.obj]).sort()).toEqual([['T_A', expect.any(Number)], ['T_PART', 77001], ['obj# 77002', 77002]])
    expect(m.noObject.top.map((t) => t.op)).toEqual(['PARTITION RANGE ITERATOR'])
    expect([m.lines, m.skipped]).toEqual([4, 2])
  })

  it('plan dumps without row-source statistics: paths and statements, no times', async () => {
    const doc = await makeDoc([], { plans: [{ id: 0, statement: 1 }], planLines: [L(1, 0, 'TABLE ACCESS FULL', 'T_A', { hasStats: false, rows: 5 }), L(2, 0, 'TABLE ACCESS FULL', 'T_B', { hasStats: false, pos: 2 })] })
    const m = objMatrix(doc, all)
    expect([m.hasStats, m.selfUs, m.rows.length]).toEqual([false, 0, 2])
    // the STAT line's cnt is still there without statistics: the rows are counted, gets and times are 0
    expect(row(m, 'T_A').cells.full).toMatchObject({ rows: 5, cr: 0, selfUs: 0, stmts: [1] })
    const g = objGraph(m)
    expect(g.nodes.map((n) => n.r)).toEqual([0.5, 0.5])
    expect(ringOf(m.rows[0])).toEqual([{ path: 'full', from: 0, to: 1 }]) // by lines when there are no times
  })
})

const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
/** `n` tables in a chain of joins, the first with the most self time. */
const chain = (n: number): ObjGraph => {
  const rows = Array.from({ length: n }, (_, i) => ({ key: `T${i}`, obj: i + 1, name: `TABLE_NUMBER_${i}`, owner: '', type: 'TABLE', kind: 'table', dict: false, children: [], own: {}, cells: {}, selfUs: 1000 * (n - i) ** 2, stmts: [i], lines: 1, uses: [] })) as unknown as ObjRow[]
  const links = Array.from({ length: n - 1 }, (_, i) => ({ a: i, b: i + 1, kind: 'join' as const, stmts: [i], methods: { 'HASH JOIN': 1 }, uses: [] }))
  return objGraph({ rows, links })
}

describe('the graph layout', () => {
  it('is the same for the same input, in the unit square, with node 0 in the left half', () => {
    for (const n of [2, 3, 5, 12, 24]) {
      const links = Array.from({ length: n - 1 }, (_, i) => ({ a: i, b: i + 1, k: i % 2 ? 1 : 2 }))
      const a = springLayout(n, links), b = springLayout(n, links)
      expect(a).toEqual(b)
      expect(a.length).toBe(n)
      for (const p of a) { expect(p.x).toBeGreaterThanOrEqual(0); expect(p.x).toBeLessThanOrEqual(1); expect(p.y).toBeGreaterThanOrEqual(0); expect(p.y).toBeLessThanOrEqual(1) }
      expect(a[0].x).toBeLessThanOrEqual(0.5)
      // the principal axis is horizontal: the picture spans the whole width
      expect(Math.min(...a.map((p) => p.x))).toBe(0)
      expect(Math.max(...a.map((p) => p.x))).toBe(1)
    }
    expect(springLayout(0, [])).toEqual([])
    expect(springLayout(1, [])).toEqual([{ x: 0.5, y: 0.5 }])
    expect(springLayout(2, [])).toEqual([{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }])
    // a pinned value: the generator and the 600 steps did not change
    expect(springLayout(4, [{ a: 0, b: 2, k: 2 }, { a: 3, b: 0, k: 1 }, { a: 3, b: 1, k: 1 }])).toEqual([{ x: 0.2346, y: 0.0342 }, { x: 1, y: 0.9352 }, { x: 0, y: 1 }, { x: 0.6811, y: 0 }])
  })

  it('two linked nodes end nearer each other than two that are not', () => {
    const p = springLayout(4, [{ a: 0, b: 1, k: 2 }])
    const d = (i: number, j: number) => Math.hypot(p[i].x - p[j].x, p[i].y - p[j].y)
    expect(d(0, 1)).toBeLessThan(d(2, 3))
  })

  it('keeps the largest `max` rows and reindexes the edges', () => {
    const g = chain(30)
    expect([g.nodes.length, g.hidden, g.edges.length]).toEqual([GRAPH_MAX, 6, GRAPH_MAX - 1])
    expect(g.nodes[0].row.name).toBe('TABLE_NUMBER_0')
    for (const e of g.edges) { expect(e.a).toBeLessThan(GRAPH_MAX); expect(e.b).toBeLessThan(GRAPH_MAX) }
  })

  it.each([[2, 700], [4, 520], [9, 900], [16, 640], [24, 1000], [24, 620]])('%d nodes in %d px: no disc or label covers another, all inside the figure', (n, width) => {
    const g = chain(n)
    const l = graphLayout(g, { width })
    expect(l.width).toBe(width)
    expect(l.nodes.length).toBe(n)
    const rects = l.nodes.map(nodeRect)
    for (let i = 0; i < n; i++) {
      expect(rects[i].x).toBeGreaterThanOrEqual(0); expect(rects[i].x + rects[i].w).toBeLessThanOrEqual(width)
      expect(rects[i].y).toBeGreaterThanOrEqual(0); expect(rects[i].y + rects[i].h).toBeLessThanOrEqual(l.height)
      for (let j = i + 1; j < n; j++) expect(overlaps(rects[i], rects[j]), `${i} and ${j}`).toBe(false)
    }
    // the largest disc is the first node's; an edge runs from disc to disc
    expect(Math.max(...l.nodes.map((b) => b.r))).toBe(l.nodes[0].r)
    for (const e of l.edges) {
      const a = l.nodes[g.edges[e.edge].a]
      expect(Math.hypot(e.x1 - a.cx, e.y1 - a.cy)).toBeCloseTo(a.r, 0)
    }
    expect(graphLayout(g, { width })).toEqual(l)
  })

  it('labels every edge up to a count, clear of the nodes, and none above it', () => {
    const few = chain(5), lf = graphLayout(few, { width: 900 })
    const rects = lf.nodes.map(nodeRect)
    for (const e of lf.edges) {
      expect(e.text).toBe('HASH JOIN × 1')
      expect(e.label).not.toBeNull()
      for (const r of rects) expect(overlaps(e.label!, r)).toBe(false)
    }
    const many = chain(GRAPH_LABELLED_EDGES + 2)
    expect(graphLayout(many, { width: 900 }).edges.every((e) => e.label === null)).toBe(true)
    expect(edgeText({ kind: 'join', methods: { 'NESTED LOOPS': 1, 'HASH JOIN': 3, 'MERGE JOIN': 1 } })).toBe('HASH JOIN × 3 · MERGE JOIN × 1 …')
  })

  it('keeps every edge label inside the figure, also the one it finds no clear place for', async () => {
    const g = objGraph(objMatrix(await load('workload'), all))
    for (const width of [320, 420, 520, 640, 800, 1000, 1400]) {
      const l = graphLayout(g, { width })
      for (const e of l.edges) {
        expect(e.label, `${width}`).not.toBeNull()
        expect(e.label!.x, `${width} ${e.text}`).toBeGreaterThanOrEqual(0)
        expect(e.label!.x + e.label!.w, `${width} ${e.text}`).toBeLessThanOrEqual(Math.max(width, e.label!.w))
        expect(e.label!.y, `${width} ${e.text}`).toBeGreaterThanOrEqual(0)
        expect(e.label!.y + e.label!.h, `${width} ${e.text}`).toBeLessThanOrEqual(l.height)
      }
    }
  })

  it('the workload graph at the width of the view', async () => {
    const g = objGraph(objMatrix(await load('workload'), all))
    const l = graphLayout(g, { width: 1000 })
    expect(l.height).toBe(250)
    expect(l.nodes.map((b) => [b.name, b.sub])).toEqual([['MTK_ORDERS', '55.7 ms · 31 stmts'], ['MTK_AUDIT', '10.9 ms · 1 stmt'], ['MTK_CUST', '5.75 ms · 4 stmts'], ['MTK_SEQ', '2.04 ms · 2 stmts']])
    expect(l.edges.map((e) => [e.text, e.width])).toEqual([['HASH JOIN × 1 · NESTED LOOPS OUTER × 1', 4], ['feeds', 1.5], ['feeds', 1.5]])
    expect(l.nodes[0].cx).toBeLessThan(500)
  })
})

describe('the drawing helpers', () => {
  it('a ring is the paths by self time, from 12 o\'clock in column order', async () => {
    const m = objMatrix(await load('workload'), all)
    const ring = ringOf(row(m, 'MTK_ORDERS'))
    expect(ring.map((a) => a.path)).toEqual(['full', 'rowid', 'iunique', 'irange', 'dml'])
    expect(ring[0].from).toBe(0)
    expect(ring[0].to).toBeCloseTo(24_500 / 55_718, 9)
    expect(ring[ring.length - 1].to).toBeCloseTo(1, 9)
    for (let i = 1; i < ring.length; i++) expect(ring[i].from).toBeCloseTo(ring[i - 1].to, 12)
    expect(ringOf(row(m, 'MTK_AUDIT'))).toEqual([{ path: 'dml', from: 0, to: 1 }])
    expect(ringOf({ cells: {} })).toEqual([])
  })

  it('an arc is an SVG path; a whole turn is two half arcs', () => {
    expect(arcPath(100, 100, 10, 0, 0.25)).toBe('M 100.00 90.00 A 10 10 0 0 1 110.00 100.00')
    expect(arcPath(100, 100, 10, 0.25, 1)).toBe('M 110.00 100.00 A 10 10 0 1 1 100.00 90.00')
    expect(arcPath(0, 0, 5, 0, 1)).toBe('M 0.00 -5.00 A 5 5 0 1 1 0.00 5.00 A 5 5 0 1 1 0.00 -5.00')
  })

  it('a segment hits a rectangle it passes through, starts in or touches', () => {
    const r = { x: 10, y: 10, w: 20, h: 10 }
    expect(segHitsRect(0, 15, 40, 15, r)).toBe(true)
    expect(segHitsRect(15, 12, 16, 13, r)).toBe(true)
    expect(segHitsRect(0, 0, 40, 40, r)).toBe(true)
    expect(segHitsRect(0, 0, 5, 40, r)).toBe(false)
    expect(segHitsRect(0, 25, 40, 25, r)).toBe(false)
    expect(segHitsRect(0, 15, 5, 15, r)).toBe(false)
  })
})
