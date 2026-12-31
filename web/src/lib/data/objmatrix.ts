// The object map (views/ObjectMatrix.tsx): the objects the row-source plans name, how each is reached, and which the plans
// join. Everything is read from the STAT dumps in the document (`doc.plans`, `doc.planLines`), which every kind of document
// carries, so there is one implementation and no endpoint. The matrix (object × access path), the graph's nodes and edges and
// its whole layout (the seeded spring layout, then the picture in px) are computed here, so they are unit-tested without a DOM.
//
// What a plan dump can and cannot say: a dump covers the executions before it, so the time window is not applied; its times
// are the row sources' (sampled, inclusive), turned into self values as Row flow does; dumps are summed, not deduplicated.
// An edge says the plans join the row sources of two objects, not that a predicate links the two tables.
import type { TraceDoc } from './doc'
import type { ID, Plan } from './types'
import type { Scope } from '../state/store'
import { rowFlow, type FlowNode } from './rowflow'
import { splitOp, typeOfOp } from './objnames'
import { fmtDur, fmtInt } from './format'

/** How a plan line reaches its object. */
export type Path = 'full' | 'rowid' | 'iunique' | 'irange' | 'dml' | 'other'
/** The matrix's columns, in this order. */
export const PATHS: readonly Path[] = ['full', 'rowid', 'iunique', 'irange', 'dml', 'other']
export const PATH_LABEL: Record<Path, string> = { full: 'full scan', rowid: 'by rowid', iunique: 'index unique', irange: 'index range', dml: 'DML', other: 'other' }

const INDEX_OP = /^(INDEX|BITMAP INDEX|DOMAIN INDEX)\b/
const BY_ROWID = /^(TABLE|MAT_VIEW(?: REWRITE)?) ACCESS BY .*ROWID/
const FULL = /^(TABLE|MAT_VIEW(?: REWRITE)?) ACCESS\b.* FULL\b/
const DML = /^(LOAD |INSERT|UPDATE|DELETE|MERGE(?! JOIN)|MULTI-TABLE INSERT|DIRECT LOAD INTO)/
const JOIN = /^(NESTED LOOPS|HASH JOIN|MERGE JOIN)/
const NESTED = /^NESTED LOOPS\b/
const BY_INDEX_ROWID = / ACCESS BY (LOCAL |GLOBAL )?INDEX ROWID/
/** between an index line and the table access it feeds (as SQL heat's `UP_TO_TABLE`) */
const BETWEEN = /^(BITMAP (CONVERSION|AND|OR|MERGE|MINUS|KEY ITERATION)|INLIST ITERATOR|PARTITION |SORT CLUSTER BY ROWID|PX BLOCK ITERATOR)/

/**
 * The access path of an operation: `full` (TABLE ACCESS … FULL, MAT_VIEW ACCESS FULL, an index's FAST FULL SCAN), `rowid`
 * (TABLE ACCESS BY … ROWID), `iunique` (INDEX UNIQUE SCAN), `irange` (every other index scan: RANGE, SKIP, FULL, MIN/MAX, a
 * bitmap index), `dml` (LOAD, INSERT, UPDATE, DELETE, MERGE; not MERGE JOIN), else `other` (SEQUENCE, TABLE ACCESS CLUSTER, …).
 */
export function pathOf(op: string): Path {
  const o = op.trim().toUpperCase()
  if (INDEX_OP.test(o)) return o.includes(' UNIQUE SCAN') ? 'iunique' : o.includes(' FAST FULL SCAN') ? 'full' : 'irange'
  if (BY_ROWID.test(o)) return 'rowid'
  if (FULL.test(o)) return 'full'
  if (DML.test(o)) return 'dml'
  return 'other'
}

/** One statement's lines in a cell (or in an object's row), summed over its dumps. */
export interface ObjUse {
  stmt: ID
  /** the dump with the most self time on these lines (the latest of equals): the one "Row flow" opens */
  plan: ID
  /** that dump's cursor: its file is the line's (`doc.fileOfCursor`) */
  cursor: ID
  /** the trace line of that dump's line with the most self time */
  line: number
  /** the operations, as the plans write them (without the object) */
  ops: string[]
  lines: number
  dumps: number
  rows: number
  cr: number
  selfUs: number
}

export interface ObjCell {
  /** distinct statements, in id order */
  stmts: ID[]
  lines: number
  /** Σ A-Rows of the lines */
  rows: number
  /** Σ self consistent gets, physical reads, physical writes (line minus its children, clamped at 0 per line) */
  cr: number
  pr: number
  pw: number
  selfUs: number
  /** the distinct operations, sorted */
  ops: string[]
  /** per statement, most self time first */
  uses: ObjUse[]
}

export type ObjCells = Partial<Record<Path, ObjCell>>

export interface ObjRow {
  /** what makes two lines the same object: `OWNER.NAME` with a reference bundle, else the name */
  key: string
  /** the first obj# the plans give it (0: none) */
  obj: number
  name: string
  /** the bundle's; '' without one (a plan line does not say) */
  owner: string
  /** the bundle's OBJECT_TYPE, else TABLE / INDEX / SEQUENCE … read off the operations; '' when they do not say */
  type: string
  kind: 'table' | 'index' | 'other'
  /** a data dictionary object: owner SYS; without an owner, a name with `$`, or touched only by recursive SQL parsed by SYS */
  dict: boolean
  /** the indexes folded under this table, most self time first */
  children: ObjRow[]
  /** the object's own lines */
  own: ObjCells
  /** own lines and the children's: the folded row */
  cells: ObjCells
  /** of `cells` */
  selfUs: number
  stmts: ID[]
  lines: number
  /** per statement over every path, most self time first */
  uses: ObjUse[]
  /** the same four of `own`: the row when its indexes are rows of their own (the row's values when it has none) */
  ownTotals: Pick<ObjRow, 'selfUs' | 'stmts' | 'lines' | 'uses'>
  /** a folded index: the other tables the plans also show it feeding (it is listed under the first by name) */
  also?: string[]
}

/** A statement's part in an edge: the dump (the latest) and the join line (a feed: the SEQUENCE line). */
export interface EdgeUse { stmt: ID; plan: ID; cursor: ID; line: number; op: string }

/** `a`, `b` index the rows (a join: a < b, the row with more self time first; a feed: the sequence, then the table it feeds). */
export interface ObjLink { a: number; b: number; kind: 'join' | 'feed'; stmts: ID[]; methods: Record<string, number>; uses: EdgeUse[] }

export interface ObjMatrix {
  /** the top-level rows (a table with its indexes folded in, a sequence, an index no plan ties to a table), most self time first */
  rows: ObjRow[]
  /** joins and sequence feeds between the rows */
  links: ObjLink[]
  /** the lines that name no object: what the matrix does not cover */
  noObject: { lines: number; selfUs: number; share: number; top: { op: string; selfUs: number }[] }
  /** plan dumps in scope, and in the whole document */
  dumps: number
  allDumps: number
  /** distinct statements of the dumps */
  stmts: number
  lines: number
  /** Σ self time of all lines */
  selfUs: number
  /** distinct objects (folded indexes included) */
  objects: number
  /** lines Row flow leaves out of a dump's tree (a repeated id, a parent that is not in the dump): not counted anywhere above */
  skipped: number
  /** some line carries row-source statistics; without them the cells count statements and lines only */
  hasStats: boolean
  /** the scope has a time window, which is not applied */
  unscopedWindow: boolean
}

interface Rec { plan: Plan; node: FlowNode; op: string; path: Path; key: string }
interface Obj { key: string; obj: number; name: string; owner: string; refType: string; recs: Rec[] }

const emptyCell = (): ObjCell => ({ stmts: [], lines: 0, rows: 0, cr: 0, pr: 0, pw: 0, selfUs: 0, ops: [], uses: [] })

/** The cells of some lines: per path, the sums and the per-statement uses. */
function cellsOf(recs: readonly Rec[]): ObjCells {
  const by = new Map<Path, Rec[]>()
  for (const r of recs) { const l = by.get(r.path); if (l) l.push(r); else by.set(r.path, [r]) }
  const out: ObjCells = {}
  for (const p of PATHS) { const l = by.get(p); if (l) out[p] = cellOf(l) }
  return out
}

function cellOf(recs: readonly Rec[]): ObjCell {
  const c = emptyCell()
  const ops = new Set<string>()
  for (const r of recs) {
    c.lines++; c.rows += r.node.rows; c.cr += r.node.selfCr; c.pr += r.node.selfPr; c.pw += r.node.selfPw; c.selfUs += r.node.selfUs
    ops.add(r.op)
  }
  c.ops = [...ops].sort()
  c.uses = usesOf(recs)
  c.stmts = c.uses.map((u) => u.stmt).sort((a, b) => a - b)
  return c
}

/** Per statement: the sums over its dumps, and the dump and line to open. */
function usesOf(recs: readonly Rec[]): ObjUse[] {
  const by = new Map<ID, Rec[]>()
  for (const r of recs) { const l = by.get(r.plan.statement); if (l) l.push(r); else by.set(r.plan.statement, [r]) }
  const out: ObjUse[] = []
  for (const [stmt, l] of by) {
    const perPlan = new Map<ID, { us: number; best: Rec }>()
    const ops = new Set<string>()
    let rows = 0, cr = 0, selfUs = 0
    for (const r of l) {
      rows += r.node.rows; cr += r.node.selfCr; selfUs += r.node.selfUs; ops.add(r.op)
      const p = perPlan.get(r.plan.id)
      if (!p) perPlan.set(r.plan.id, { us: r.node.selfUs, best: r })
      else { p.us += r.node.selfUs; if (r.node.selfUs > p.best.node.selfUs) p.best = r }
    }
    let pick: { id: ID; us: number; best: Rec } | null = null
    for (const [id, p] of perPlan) if (!pick || p.us > pick.us || (p.us === pick.us && id > pick.id)) pick = { id, ...p }
    out.push({ stmt, plan: pick!.id, cursor: pick!.best.plan.cursor, line: pick!.best.node.line.line, ops: [...ops].sort(), lines: l.length, dumps: perPlan.size, rows, cr, selfUs })
  }
  return out.sort((a, b) => b.selfUs - a.selfUs || b.rows - a.rows || a.stmt - b.stmt)
}

/** The table an index line feeds, by what the plan shows: its access by rowid, an UPDATE or DELETE, or the table of a batched nested loop. */
function tableOfIndexLine(x: FlowNode, rec: Map<FlowNode, Rec>): Rec | null {
  let p = x.parent
  while (p && p.index >= 0 && BETWEEN.test(p.line.op.toUpperCase())) p = p.parent
  const up = p ? rec.get(p) : undefined
  if (up && (up.path === 'rowid' || /^(UPDATE|DELETE)/.test(up.op))) return up
  // NESTED LOOPS (NESTED LOOPS (outer, this index), TABLE ACCESS BY INDEX ROWID t): the batched nested loop, where the rowids
  // go to t one level up. Only that shape: both joins are nested loops, the index is the inner side of the inner one and a
  // scan that gives rowids (not a fast full scan), and t is read by index rowid with no row source of its own under it.
  const nl = x.parent, top = nl?.parent, own = rec.get(x)
  if (nl && top && own && nl.index >= 0 && top.index >= 0 && NESTED.test(nl.line.op.toUpperCase()) && NESTED.test(top.line.op.toUpperCase())
    && nl.children.length === 2 && nl.children[1] === x && top.children.length === 2 && top.children[0] === nl && (own.path === 'irange' || own.path === 'iunique')) {
    const inner = top.children[1], t = rec.get(inner)
    if (t && t.path === 'rowid' && BY_INDEX_ROWID.test(t.op) && inner.children.length === 0) return t
  }
  return null
}

/** Two decimals, and no "-0.00". */
const fx2 = (v: number): string => { const t = v.toFixed(2); return t === '-0.00' ? '0.00' : t }

const kindOf = (type: string, recs: readonly Rec[]): ObjRow['kind'] => {
  if (type.startsWith('INDEX')) return 'index'
  if (type.startsWith('TABLE') || type === 'MATERIALIZED VIEW' || type === 'CLUSTER') return 'table'
  if (type) return 'other'
  if (recs.some((r) => r.path === 'dml' || r.path === 'rowid' || (r.path === 'full' && !INDEX_OP.test(r.op)))) return 'table'
  return recs.length > 0 && recs.every((r) => INDEX_OP.test(r.op)) ? 'index' : 'other'
}

const byName = (a: { name: string; key: string }, b: { name: string; key: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0)

/** Recursive SQL parsed by SYS: the Statements list's "no SYS" test. */
const sysRecursive = (doc: TraceDoc, id: ID): boolean => {
  const s = doc.statements[id]
  return !!s && s.parsingUserId === 0 && s.minDepth > 0
}

/**
 * The object matrix of the plan dumps in scope: the dumps of cursors whose session context is in the scope's files and
 * contexts. The time window is not applied (`unscopedWindow`), nor the event filter.
 *
 * A line's self values are Row flow's (`rowFlow`: the line minus its children, clamped at 0). Its object is the reference
 * bundle's row for its obj#, else the name in its operation (`splitOp`, which drops a partition suffix), else `obj# N`. An
 * index is folded under the table the plans show it feeding (`tableOfIndexLine`; several tables: the first by name, the
 * others in `also`); an index no plan ties to a table stays its own row. The bundle has no index-to-table relation, so the
 * plans are the only evidence.
 */
export function objMatrix(doc: TraceDoc, scope: Pick<Scope, 'contexts' | 'window'>): ObjMatrix {
  const inScope = (p: Plan) => !scope.contexts || scope.contexts.has(doc.cursors[p.cursor]?.context ?? -1)
  const objs = new Map<string, Obj>()
  const loose = new Map<string, number>() // operation → self time of the lines without an object
  const dumps: { plan: Plan; recs: Rec[]; recOf: Map<FlowNode, Rec> }[] = []
  const stmts = new Set<ID>()
  let lines = 0, selfUs = 0, skipped = 0, hasStats = false, looseLines = 0, looseUs = 0
  for (const plan of doc.plans) {
    if (!inScope(plan)) continue
    stmts.add(plan.statement)
    const all = doc.planLines.slice(plan.first, plan.first + plan.n)
    const flow = rowFlow(all)
    hasStats ||= flow.hasStats
    const recs: Rec[] = [], recOf = new Map<FlowNode, Rec>()
    let n = 0
    for (const node of flow.nodes) {
      if (node.index < 0) continue // the statement line Row flow adds over several top-level row sources
      n++
      const l = node.line
      const { op, obj: named } = splitOp(l)
      const ref = l.obj > 0 ? doc.refObject(l.obj) : undefined
      const name = ref?.name ?? (named || (l.obj > 0 ? `obj# ${l.obj}` : ''))
      selfUs += node.selfUs
      if (!name) { looseLines++; looseUs += node.selfUs; loose.set(op, (loose.get(op) ?? 0) + node.selfUs); continue }
      const key = ref?.owner ? `${ref.owner}.${ref.name}` : name
      const rec: Rec = { plan, node, op, path: pathOf(op), key }
      let o = objs.get(key)
      if (!o) objs.set(key, (o = { key, obj: l.obj > 0 ? l.obj : 0, name, owner: ref?.owner ?? '', refType: ref?.type ?? '', recs: [] }))
      else if (!o.obj && l.obj > 0) o.obj = l.obj
      o.recs.push(rec)
      recs.push(rec); recOf.set(node, rec)
    }
    lines += n
    skipped += all.length - n
    dumps.push({ plan, recs, recOf })
  }

  // index → table, by the plans
  const evidence = new Map<string, Set<string>>()
  for (const d of dumps) {
    for (const r of d.recs) {
      if (!INDEX_OP.test(r.op)) continue
      const t = tableOfIndexLine(r.node, d.recOf)
      if (!t || t.key === r.key) continue
      const s = evidence.get(r.key)
      if (s) s.add(t.key); else evidence.set(r.key, new Set([t.key]))
    }
  }
  // The type the bundle gives, else the one the operations say: a table when any line reads it as one (an
  // index-organized table is read by INDEX operations too).
  const typeOf = (o: Obj): string => {
    if (o.refType) return o.refType
    const types = o.recs.map((r) => typeOfOp(r.op) ?? '').filter((t) => t !== '')
    return types.find((t) => !t.startsWith('INDEX')) ?? types[0] ?? ''
  }
  const parentOf = new Map<string, string>()
  const also = new Map<string, string[]>()
  for (const [ix, tables] of evidence) {
    const o = objs.get(ix)!
    if (kindOf(typeOf(o), o.recs) !== 'index') continue // an object the plans also read as a table is not folded
    const sorted = [...tables].map((k) => objs.get(k)!).sort(byName)
    parentOf.set(ix, sorted[0].key)
    if (sorted.length > 1) also.set(ix, sorted.slice(1).map((t) => t.name))
  }

  const rowOf = (o: Obj, kids: Obj[]): ObjRow => {
    const type = typeOf(o)
    const children = kids.map((k) => rowOf(k, [])).sort((a, b) => b.selfUs - a.selfUs || byName(a, b))
    const own = cellsOf(o.recs)
    const allRecs = kids.length ? [...o.recs, ...kids.flatMap((k) => k.recs)] : o.recs
    const cells = kids.length ? cellsOf(allRecs) : own
    const totals = (recs: readonly Rec[]): ObjRow['ownTotals'] => ({
      selfUs: recs.reduce((a, r) => a + r.node.selfUs, 0), stmts: [...new Set(recs.map((r) => r.plan.statement))].sort((a, b) => a - b), lines: recs.length, uses: usesOf(recs),
    })
    const all = totals(allRecs), st = all.stmts
    const row: ObjRow = {
      key: o.key, obj: o.obj, name: o.name, owner: o.owner, type, kind: kindOf(type, o.recs), dict: false, children, own, cells,
      ...all, ownTotals: kids.length ? totals(o.recs) : all,
    }
    row.dict = o.owner ? o.owner === 'SYS' : o.name.includes('$') || st.every((id) => sysRecursive(doc, id))
    const more = also.get(o.key)
    if (more) row.also = more
    return row
  }
  const kidsOf = new Map<string, Obj[]>()
  for (const [ix, t] of parentOf) { const l = kidsOf.get(t); if (l) l.push(objs.get(ix)!); else kidsOf.set(t, [objs.get(ix)!]) }
  const rows: ObjRow[] = []
  for (const o of objs.values()) if (!parentOf.has(o.key)) rows.push(rowOf(o, kidsOf.get(o.key) ?? []))
  rows.sort((a, b) => b.selfUs - a.selfUs || b.lines - a.lines || byName(a, b))
  for (const r of rows) for (const c of r.children) c.dict = r.dict // an index goes with its table

  // joins and feeds between the top-level rows
  const top = new Map<string, number>()
  rows.forEach((r, i) => { top.set(r.key, i); for (const c of r.children) top.set(c.key, i) })
  const edges = new Map<string, { a: number; b: number; kind: ObjLink['kind']; by: Map<ID, { ops: Set<string>; use: EdgeUse }> }>()
  const note = (a: number, b: number, kind: ObjLink['kind'], plan: Plan, at: FlowNode, op: string) => {
    const k = `${kind}:${a}:${b}`
    let e = edges.get(k)
    if (!e) edges.set(k, (e = { a, b, kind, by: new Map() }))
    const s = e.by.get(plan.statement)
    const use: EdgeUse = { stmt: plan.statement, plan: plan.id, cursor: plan.cursor, line: at.line.line, op }
    if (!s) e.by.set(plan.statement, { ops: new Set([op]), use })
    else { s.ops.add(op); if (plan.id > s.use.plan) s.use = use }
  }
  for (const d of dumps) {
    const rs = d.recs
    for (let i = 0; i < rs.length; i++) {
      const ta = top.get(rs[i].key)!
      for (let j = i + 1; j < rs.length; j++) {
        const tb = top.get(rs[j].key)!
        if (ta === tb) continue
        const at = lca(rs[i].node, rs[j].node)
        if (!at || at.index < 0) continue
        const op = splitOp(at.line).op
        if (JOIN.test(op)) note(Math.min(ta, tb), Math.max(ta, tb), 'join', d.plan, at, op)
      }
      if (rs[i].op === 'SEQUENCE') {
        let p = rs[i].node.parent
        while (p && !(d.recOf.get(p)?.path === 'dml')) p = p.parent
        const t = p ? top.get(d.recOf.get(p)!.key)! : -1
        if (t >= 0 && t !== ta) note(ta, t, 'feed', d.plan, rs[i].node, rs[i].op)
      }
    }
  }
  const links: ObjLink[] = [...edges.values()].map((e) => {
    const methods: Record<string, number> = {}
    if (e.kind === 'join') for (const s of e.by.values()) for (const op of s.ops) methods[op] = (methods[op] ?? 0) + 1
    const uses = [...e.by.values()].map((s) => s.use).sort((x, y) => x.stmt - y.stmt)
    return { a: e.a, b: e.b, kind: e.kind, stmts: uses.map((u) => u.stmt), methods, uses }
  }).sort((x, y) => (x.kind === y.kind ? 0 : x.kind === 'join' ? -1 : 1) || x.a - y.a || x.b - y.b)

  const topOps = [...loose].map(([op, us]) => ({ op, selfUs: us })).sort((a, b) => b.selfUs - a.selfUs || (a.op < b.op ? -1 : 1)).slice(0, 4)
  return {
    rows, links,
    noObject: { lines: looseLines, selfUs: looseUs, share: selfUs > 0 ? looseUs / selfUs : 0, top: topOps },
    dumps: dumps.length, allDumps: doc.plans.length, stmts: stmts.size, lines, selfUs, objects: objs.size, skipped, hasStats,
    unscopedWindow: !!scope.window,
  }
}

/** The lowest common ancestor of two lines of one dump (null: none). */
function lca(a: FlowNode, b: FlowNode): FlowNode | null {
  let x: FlowNode | null = a, y: FlowNode | null = b
  while (x && y && x !== y) {
    if (x.depth > y.depth) x = x.parent
    else if (y.depth > x.depth) y = y.parent
    else { x = x.parent; y = y.parent }
  }
  return x && x === y ? x : null
}

/** `OWNER.NAME`, or the name. */
export const objLabel = (r: Pick<ObjRow, 'owner' | 'name'>): string => (r.owner ? `${r.owner}.${r.name}` : r.name)

/** What an object is, in a word: "table", "index", "sequence", "materialized view"; "object" when the plans do not say. */
export const kindWord = (r: Pick<ObjRow, 'kind' | 'type'>): string => (r.kind === 'other' ? (r.type ? r.type.toLowerCase() : 'object') : r.kind)

/** The first words of a cell's operations, lower case: a DML cell's "delete, load, update". */
export const opVerbs = (c: Pick<ObjCell, 'ops'>): string[] => [...new Set(c.ops.map((o) => o.split(' ')[0].toLowerCase()))].sort()

/** The dictionary rows as one line: how many objects (folded indexes included), tables, statements and how much self time. */
export function dictSummary(m: Pick<ObjMatrix, 'rows'>): { objects: number; tables: number; folded: number; rows: number; stmts: number; selfUs: number } {
  const st = new Set<ID>()
  let objects = 0, tables = 0, folded = 0, rows = 0, selfUs = 0
  for (const r of m.rows) {
    if (!r.dict) continue
    rows++; objects += 1 + r.children.length; folded += r.children.length; if (r.kind === 'table') tables++
    selfUs += r.selfUs
    for (const s of r.stmts) st.add(s)
  }
  return { objects, tables, folded, rows, stmts: st.size, selfUs }
}

// ---- the graph ---------------------------------------------------------------------------------------------------------

/** `a`, `b` index the graph's nodes. */
export interface ObjEdge extends Omit<ObjLink, 'a' | 'b'> { a: number; b: number }
export interface ObjNode {
  row: ObjRow
  /** in the unit square */
  x: number
  y: number
  /** relative to the largest disc (1), which holds the most self time: √ of the self time, not under `R_MIN` */
  r: number
}
export interface ObjGraph {
  nodes: ObjNode[]
  edges: ObjEdge[]
  /** rows left out: beyond `max`, by self time */
  hidden: number
}

export const GRAPH_MAX = 24
/** the smallest disc, relative to the largest */
export const R_MIN = 0.16

/** mulberry32: floats in [0, 1) */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * A spring layout of `n` nodes in the unit square, the same for the same input (generator seeded with 7): 600 steps of
 * repulsion between all nodes, a pull to the centre and springs on the links (`k`: a join 2, a feed 1), cooling linearly;
 * then the principal axis is turned horizontal and the picture scaled to the box (a nearly straight chain stays flat rather
 * than having its noise stretched to the full height), and mirrored so node 0 is in the left half.
 */
export function springLayout(n: number, links: readonly { a: number; b: number; k: number }[]): { x: number; y: number }[] {
  if (n === 0) return []
  if (n === 1) return [{ x: 0.5, y: 0.5 }]
  const rnd = mulberry32(7)
  const px = new Float64Array(n), py = new Float64Array(n), fx = new Float64Array(n), fy = new Float64Array(n)
  for (let i = 0; i < n; i++) { px[i] = rnd(); py[i] = rnd() }
  const STEPS = 600, REST = 0.35
  for (let step = 0; step < STEPS; step++) {
    for (let i = 0; i < n; i++) { fx[i] = -0.15 * (px[i] - 0.5); fy[i] = -0.15 * (py[i] - 0.5) }
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const dx = px[i] - px[j], dy = py[i] - py[j]
        const r2 = Math.max(1e-6, dx * dx + dy * dy)
        const ux = (0.06 * dx) / r2, uy = (0.06 * dy) / r2
        fx[i] += ux; fy[i] += uy; fx[j] -= ux; fy[j] -= uy
      }
    }
    for (const l of links) {
      const vx = px[l.b] - px[l.a], vy = py[l.b] - py[l.a]
      const dist = Math.max(1e-6, Math.hypot(vx, vy))
      const f = (l.k * (dist - REST)) / dist
      fx[l.a] += f * vx; fy[l.a] += f * vy; fx[l.b] -= f * vx; fy[l.b] -= f * vy
    }
    const h = 0.02 * (1 - step / STEPS)
    for (let i = 0; i < n; i++) { px[i] += fx[i] * h; py[i] += fy[i] * h }
  }
  // principal axis horizontal
  let mx = 0, my = 0
  for (let i = 0; i < n; i++) { mx += px[i]; my += py[i] }
  mx /= n; my /= n
  let sxx = 0, syy = 0, sxy = 0
  for (let i = 0; i < n; i++) { const dx = px[i] - mx, dy = py[i] - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy }
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy), cos = Math.cos(th), sin = Math.sin(th)
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
  for (let i = 0; i < n; i++) {
    const dx = px[i] - mx, dy = py[i] - my
    px[i] = dx * cos + dy * sin; py[i] = -dx * sin + dy * cos
    x0 = Math.min(x0, px[i]); x1 = Math.max(x1, px[i]); y0 = Math.min(y0, py[i]); y1 = Math.max(y1, py[i])
  }
  const spanX = x1 - x0, spanY = Math.max(y1 - y0, 0.25 * spanX), midY = (y0 + y1) / 2
  const out: { x: number; y: number }[] = []
  for (let i = 0; i < n; i++) out.push({ x: spanX > 0 ? (px[i] - x0) / spanX : 0.5, y: spanY > 0 ? 0.5 + (py[i] - midY) / spanY : 0.5 })
  if (out[0].x > 0.5) for (const p of out) p.x = 1 - p.x
  const round = (v: number) => Math.round(v * 1e4) / 1e4
  return out.map((p) => ({ x: round(p.x), y: round(p.y) }))
}

/**
 * The graph over the matrix: its top-level rows as nodes (the `max` with the most self time; dictionary objects only when
 * asked for), the joins and feeds between those, and the spring layout. The node with the most self time is on the left.
 */
export function objGraph(m: Pick<ObjMatrix, 'rows' | 'links'>, o: { max?: number; dictionary?: boolean } = {}): ObjGraph {
  const max = o.max ?? GRAPH_MAX
  const idx: number[] = []
  let hidden = 0
  m.rows.forEach((r, i) => { if (!o.dictionary && r.dict) return; if (idx.length < max) idx.push(i); else hidden++ })
  const at = new Map(idx.map((i, k) => [i, k]))
  const edges: ObjEdge[] = []
  for (const l of m.links) {
    const a = at.get(l.a), b = at.get(l.b)
    if (a !== undefined && b !== undefined) edges.push({ ...l, a, b })
  }
  const pos = springLayout(idx.length, edges.map((e) => ({ a: e.a, b: e.b, k: e.kind === 'join' ? 2 : 1 })))
  const top = idx.reduce((a, i) => Math.max(a, m.rows[i].selfUs), 0)
  const nodes = idx.map((i, k) => ({ row: m.rows[i], x: pos[k].x, y: pos[k].y, r: top > 0 ? Math.max(R_MIN, Math.sqrt(m.rows[i].selfUs / top)) : 0.5 }))
  return { nodes, edges, hidden }
}

// ---- the picture ---------------------------------------------------------------------------------------------------------

export interface Rect { x: number; y: number; w: number; h: number }
export interface GraphNodeBox {
  node: number
  cx: number
  cy: number
  r: number
  /** the ring's thickness */
  ring: number
  /** two lines under the disc (above it when its edges go down), centred on it */
  label: Rect
  name: string
  sub: string
}
export interface GraphEdgeBox {
  edge: number
  /** from disc edge to disc edge */
  x1: number
  y1: number
  x2: number
  y2: number
  width: number
  /** the methods ("HASH JOIN × 2"), a feed: "feeds"; centred in `label` (null: no room was looked for, see `GRAPH_LABELLED_EDGES`) */
  text: string
  label: Rect | null
}
export interface GraphLayout { width: number; height: number; nodes: GraphNodeBox[]; edges: GraphEdgeBox[] }

/** every edge is labelled up to this many; above it the labels would cover the picture and the view labels the selected ones */
export const GRAPH_LABELLED_EDGES = 10
const NAME_CH = 7.3, SUB_CH = 5.9, LABEL_H = 30, GAP = 6, PAD = 10, EDGE_MIN = 56

/** "HASH JOIN × 2 · NESTED LOOPS OUTER × 1" (the first two methods, then "…"); a feed: "feeds". */
export function edgeText(e: Pick<ObjEdge, 'kind' | 'methods'>): string {
  if (e.kind === 'feed') return 'feeds'
  const ms = Object.entries(e.methods).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  return ms.slice(0, 2).map(([op, n]) => `${op} × ${n}`).join(' · ') + (ms.length > 2 ? ' …' : '')
}

/** A node's second label line: its self time and statements. */
export const nodeSub = (r: Pick<ObjRow, 'selfUs' | 'stmts'>): string => `${fmtDur(r.selfUs)} · ${fmtInt(r.stmts.length)} stmt${r.stmts.length === 1 ? '' : 's'}`

const overlap = (a: Rect, b: Rect, gap = 0): boolean => a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap

/** The segment (x1, y1)-(x2, y2) passes through the rectangle (Liang-Barsky). */
export function segHitsRect(x1: number, y1: number, x2: number, y2: number, r: Rect): boolean {
  const dx = x2 - x1, dy = y2 - y1
  let t0 = 0, t1 = 1
  for (const [p, q] of [[-dx, x1 - r.x], [dx, r.x + r.w - x1], [-dy, y1 - r.y], [dy, r.y + r.h - y1]]) {
    if (p === 0) { if (q < 0) return false; continue }
    const t = q / p
    if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t } else { if (t < t0) return false; if (t < t1) t1 = t }
  }
  return true
}

/** What a node takes: its disc and its label. */
export const nodeRect = (b: Pick<GraphNodeBox, 'cx' | 'cy' | 'r' | 'label'>): Rect => {
  const x0 = Math.min(b.cx - b.r, b.label.x), x1 = Math.max(b.cx + b.r, b.label.x + b.label.w)
  const y0 = Math.min(b.cy - b.r, b.label.y), y1 = Math.max(b.cy + b.r, b.label.y + b.label.h)
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

/**
 * The graph in px for a figure `width` wide: discs (the largest `rMax`, by the node count), a two-line label under each
 * (above it when its edges leave downwards, so they do not cross the letters), the edges from disc to disc and their labels.
 * Nodes are pushed apart until no disc or label covers another and two joined discs are `EDGE_MIN` px apart (the figure
 * grows taller when they do not fit), so up to `GRAPH_MAX` nodes stay readable; an edge's label is put where it covers no node.
 */
export function graphLayout(g: ObjGraph, o: { width: number }): GraphLayout {
  const n = g.nodes.length
  const width = Math.max(320, Math.floor(o.width))
  const rMax = n <= 4 ? 46 : n <= 10 ? 36 : 26
  let height = n <= 1 ? 150 : n <= 4 ? 250 : n <= 10 ? 340 : 440
  const base = g.nodes.map((nd, i) => {
    const r = Math.max(6, Math.round(nd.r * rMax))
    const name = objLabel(nd.row), sub = nodeSub(nd.row)
    const lw = Math.ceil(Math.max(name.length * NAME_CH, sub.length * SUB_CH)) + 6
    // where the node's edges go, in the figure's proportions: mostly down → the label goes above the disc
    let down = 0, deg = 0
    for (const e of g.edges) {
      if (e.a !== i && e.b !== i) continue
      const z = g.nodes[e.a === i ? e.b : e.a]
      const dx = (z.x - nd.x) * width, dy = (z.y - nd.y) * height
      down += dy / Math.max(1, Math.hypot(dx, dy)); deg++
    }
    return { node: i, r, ring: Math.max(3, Math.round(r * 0.3)), name, sub, lw, hw: Math.max(r, lw / 2), above: deg > 0 && down / deg > 0.25 }
  })
  let boxes: GraphNodeBox[] = []
  for (let attempt = 0; ; attempt++) {
    const top = (i: number) => PAD + base[i].r + (base[i].above ? LABEL_H : 0), bottom = (i: number) => height - PAD - base[i].r - (base[i].above ? 0 : LABEL_H)
    const cx = base.map((b, i) => PAD + b.hw + g.nodes[i].x * Math.max(0, width - 2 * PAD - 2 * b.hw))
    const cy = base.map((_, i) => top(i) + g.nodes[i].y * Math.max(0, bottom(i) - top(i)))
    const rect = (i: number): Rect => ({ x: cx[i] - base[i].hw, y: cy[i] - base[i].r - (base[i].above ? LABEL_H : 0), w: 2 * base[i].hw, h: 2 * base[i].r + LABEL_H })
    const clamp = (i: number) => {
      const b = base[i]
      cx[i] = Math.min(Math.max(cx[i], PAD + b.hw), Math.max(PAD + b.hw, width - PAD - b.hw))
      cy[i] = Math.min(Math.max(cy[i], top(i)), Math.max(top(i), bottom(i)))
    }
    let clean = false
    for (let pass = 0; pass < 400 && !clean; pass++) {
      clean = true
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          const a = rect(i), b = rect(j)
          if (!overlap(a, b, GAP)) continue
          clean = false
          const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) + GAP
          const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) + GAP
          // along the axis that needs the smaller move; the earlier node (more self time) goes left / up on a tie
          if (ox <= oy) { const d = cx[i] <= cx[j] ? -1 : 1; cx[i] += (d * ox) / 2; cx[j] -= (d * ox) / 2 }
          else { const d = cy[i] <= cy[j] ? -1 : 1; cy[i] += (d * oy) / 2; cy[j] -= (d * oy) / 2 }
          clamp(i); clamp(j)
        }
      }
      // two joined discs keep room for the edge between them
      for (const e of g.edges) {
        const dx = cx[e.b] - cx[e.a], dy = cy[e.b] - cy[e.a], d = Math.hypot(dx, dy)
        const need = base[e.a].r + base[e.b].r + EDGE_MIN
        if (d >= need - 0.5) continue
        clean = false
        const ux = d > 0 ? dx / d : 1, uy = d > 0 ? dy / d : 0, push = (need - d) / 2
        cx[e.a] -= ux * push; cy[e.a] -= uy * push; cx[e.b] += ux * push; cy[e.b] += uy * push
        clamp(e.a); clamp(e.b)
      }
    }
    // a label that edges cross goes to the other side of its disc when fewer cross it there and nothing is in the way
    const labelAt = (i: number, above: boolean): Rect => ({ x: cx[i] - base[i].lw / 2, y: above ? cy[i] - base[i].r - LABEL_H : cy[i] + base[i].r + 3, w: base[i].lw, h: LABEL_H - 3 })
    const crossed = (i: number, above: boolean) => { const r = labelAt(i, above); return g.edges.reduce((c, e) => c + (segHitsRect(cx[e.a], cy[e.a], cx[e.b], cy[e.b], r) ? 1 : 0), 0) }
    for (let i = 0; i < n; i++) {
      const now = crossed(i, base[i].above)
      if (now === 0 || crossed(i, !base[i].above) >= now) continue
      const to = labelAt(i, !base[i].above)
      if (to.y < 2 || to.y + to.h > height - 2) continue
      let free = true
      for (let j = 0; j < n && free; j++) if (j !== i && overlap(to, rect(j), 2)) free = false
      if (free) base[i].above = !base[i].above
    }
    boxes = base.map((b, i) => {
      const l = labelAt(i, b.above)
      return { node: i, cx: Math.round(cx[i]), cy: Math.round(cy[i]), r: b.r, ring: b.ring, name: b.name, sub: b.sub, label: { x: Math.round(l.x), y: Math.round(l.y), w: l.w, h: l.h } }
    })
    if (clean || attempt >= 6) break
    height += 90
  }
  const taken: Rect[] = boxes.map(nodeRect)
  const labelled = g.edges.length <= GRAPH_LABELLED_EDGES
  const edges: GraphEdgeBox[] = g.edges.map((e, k) => {
    const a = boxes[e.a], b = boxes[e.b]
    const dx = b.cx - a.cx, dy = b.cy - a.cy, d = Math.max(1, Math.hypot(dx, dy))
    const x1 = a.cx + (dx / d) * a.r, y1 = a.cy + (dy / d) * a.r, x2 = b.cx - (dx / d) * b.r, y2 = b.cy - (dy / d) * b.r
    const text = edgeText(e)
    const w = Math.ceil(text.length * SUB_CH) + 10, h = 16
    let label: Rect | null = null, clear = false
    if (labelled) {
      for (const t of [0.5, 0.36, 0.64, 0.24, 0.76]) {
        const c: Rect = { x: Math.round(x1 + (x2 - x1) * t - w / 2), y: Math.round(y1 + (y2 - y1) * t - h / 2), w, h }
        if (!label) label = c // the middle, when nothing better is found
        if (c.x >= 0 && c.x + c.w <= width && !taken.some((r) => overlap(c, r, 2))) { label = c; clear = true; break }
      }
      // nothing clear: the middle, kept inside the figure (the SVG clips what is outside)
      if (label && !clear) label = { ...label, x: Math.max(0, Math.min(label.x, width - w)), y: Math.max(0, Math.min(label.y, height - h)) }
      taken.push(label!)
    }
    return { edge: k, x1, y1, x2, y2, width: e.kind === 'feed' ? 1.5 : Math.min(12, 2 * e.stmts.length), text, label }
  })
  return { width, height, nodes: boxes, edges }
}

/** A node's ring: the access paths of its row by self time (by lines when the plans carry no times), as fractions of the turn from 12 o'clock. */
export function ringOf(row: Pick<ObjRow, 'cells'>): { path: Path; from: number; to: number }[] {
  const val = (p: Path, k: 'selfUs' | 'lines') => row.cells[p]?.[k] ?? 0
  const k: 'selfUs' | 'lines' = PATHS.some((p) => val(p, 'selfUs') > 0) ? 'selfUs' : 'lines'
  const total = PATHS.reduce((a, p) => a + val(p, k), 0)
  const out: { path: Path; from: number; to: number }[] = []
  let at = 0
  for (const p of PATHS) {
    const v = val(p, k)
    if (v <= 0 || total <= 0) continue
    out.push({ path: p, from: at / total, to: (at + v) / total })
    at += v
  }
  return out
}

/** The SVG path of an arc of radius `r` around (cx, cy) from turn fraction `from` to `to` (0 = 12 o'clock, clockwise); a whole turn is two half arcs. */
export function arcPath(cx: number, cy: number, r: number, from: number, to: number): string {
  const pt = (f: number) => { const a = 2 * Math.PI * f - Math.PI / 2; return `${fx2(cx + r * Math.cos(a))} ${fx2(cy + r * Math.sin(a))}` }
  if (to - from >= 0.9999) return `M ${pt(0)} A ${r} ${r} 0 1 1 ${pt(0.5)} A ${r} ${r} 0 1 1 ${pt(1)}`
  return `M ${pt(from)} A ${r} ${r} 0 ${to - from > 0.5 ? 1 : 0} 1 ${pt(to)}`
}
