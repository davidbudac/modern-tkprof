// Where the views get fact-level answers from.
//
//   LocalSource   the fact columns held by the browser (standalone HTML, `serve` with facts):
//                 every method answers synchronously, exactly as the views used to compute it.
//   RemoteSource  `mtkprof serve -facts=false` (document.slice): the Go server answers the same
//                 questions from /api/* (internal/slice), so the browser never holds the facts.
//
// A method returns `T | Promise<T>`; `useSourceQuery` runs it, cancels stale requests and keeps
// the screen on the previous answer while the next one is on its way.
import { useEffect, useMemo, useRef, useState } from 'react'
import type { TraceDoc } from './doc'
import type { Finding, ID, StmtStats } from './types'
import { CallKind, NONE } from './types'
import { callFilter, waitFilter, type Scope } from '../state/store'
import type { ApiClient } from './client'
import { groupBy, logHistogram, type Agg } from './groupby'
import {
  executions as localExecutions, bindsOf, statementRoleUs, statementWaits, statementSpans, statementPhases, statementWaitSpans, timelineRaw, topLevelCpu, waitsByEvent, NROLES,
  type BindRow, type Execution, type PhaseSpan2, type WaitSpan2, type ScopeProfile, type Span2, type StmtWait, type TimelineRaw,
} from './derive'
import type { KindGroup } from './callkinds'
import { executionTraceOf, type ExecTrace } from './exectrace'
import { pivotDims, pivotMeasures, runPivot, type Fact } from './pivot'
import { roleOfClass, roleOrder } from '../components/colors'
import { scopedStatements } from './stmtstats'
import { scopedFindings } from './findings'
import { pxOut, responseOf, scopeResponse, sessionsOf, wallSpanUs, type ScopeResponse } from './response'
import { BETWEEN, eventKeep, eventsKey } from './eventkeep'
import { ioMapOf, normalizeIOMap, type IOMap, type IOMapOpts } from './iomap'
import { ioHotOf, type IOHot, type IOHotOpts } from './iohot'
import { densityParams, ioDensityOf, type DensityReq, type IODensity } from './iodensity'
import { engineRefImporter, type RefImporter } from './refimport'
import { experiencesOf, longestExperiences, type Experiences } from './experiences'
import { lockWaitsOf, type LockWaits } from './lockqueue'
import { swarmOf, SWARM_LIMIT, type ExecSwarm } from './swarm'
import { cursorLivesOf, type CursorLives } from './cursorlives'
import { gapsOf, type Gaps } from './gaps2'

export type Maybe<T> = T | Promise<T>

// ---- result shapes -------------------------------------------------------------

export interface PivotQuery {
  fact: Fact
  /** one or two dimension ids */
  by: string[]
  scope: Scope
  /** measure id the rows are sorted by (descending) */
  sort: string
  /** at most this many rows (Infinity = all groups) */
  limit: number
  /** only the rows of this statement / (waits) this event */
  stmt?: ID
  event?: ID
}

export interface PivotRowData {
  /** raw key per dimension (a statement id, an event id, ...; negative = none) */
  keys: number[]
  labels: string[]
  /** the descriptive column of dimensions that have one ("" otherwise) */
  extra: string[]
  /** one value per measure of the fact, in `pivotMeasures(fact)` order */
  values: number[]
}

export interface PivotData {
  rows: PivotRowData[]
  total: number[]
  /** fact rows in scope */
  facts: number
  /** groups before the row limit */
  groups: number
}

/** A call as the Timeline view draws it. */
export interface Bar { id: number; stmt: ID; kind: number; tim: number; e: number; c: number; r: number; line: number; dep: number; execNo: number
  /** input file of a multi-file trace when known (else take the statement's) */
  file?: number }

export interface CallsPicked {
  /** calls with a time stamp in scope */
  total: number
  /** `bars` holds only the longest ones */
  sampled: boolean
  bars: Bar[]
  /** the longest calls, longest first */
  longest: Bar[]
}

export interface ExecPage {
  /** executions of the statement */
  total: number
  avgE: number
  slowest: { execNo: number; e: number } | null
  rows: Execution[]
  /** `rows` are the slowest of `total`, not all of them */
  partial: boolean
}

export interface CallPart { calls: number; c: number; e: number; p: number; cr: number; cu: number; r: number }

/** One execution taken apart: the PARSE before its EXEC, the EXEC, its FETCHes. */
export interface ExecDetail {
  plh: number
  parse: CallPart
  exec: CallPart
  fetch: CallPart
  total: CallPart
  /** over the parse, exec and fetch calls */
  waits: { event: ID; count: number; us: number }[]
  /** waits attached to the EXEC call itself */
  execWaits: number
  binds: BindRow[]
  /** trace line of the BINDS block (0 = none) */
  bindLine: number
  /** trace line of the EXEC */
  line: number
}

/** The trace lines of a statement's calls and waits (gutter marks of the Lines view), in file order, bounded: `partial` = more exist. */
export interface StmtMarks {
  calls: { line: number; file: number }[]
  waits: { line: number; file: number }[]
  partial: boolean
  /** how many calls and waits the statement has in all, past the bounds below (what the highlight chip says) */
  totalCalls: number
  totalWaits: number
}
export const MARK_CALLS = 5000
export const MARK_WAITS = 1000

export interface WaitHist { count: number; us: number; counts: number[]; sums: number[] }
export interface ScatterPoint { tim: number; ela: number; line: number; stmt: ID; file?: number }
export interface ScatterData { total: number; points: ScatterPoint[] }
export interface WaitRow { tim: number; ela: number; line: number; stmt: ID; file?: number }
export interface KeyAgg { key: number; count: number; sum: number }

export interface DataSource {
  readonly remote: boolean
  /**
   * Sources of successive documents of one trace (a live session's snapshots, served by one server) share it: while the
   * new source's answer loads, `useSourceQuery` keeps showing the old one's. undefined = no relation.
   */
  readonly lineage?: unknown
  /** fact-level questions can be answered (facts in the document, or a server behind it) */
  readonly ready: boolean
  pivot(q: PivotQuery, signal?: AbortSignal): Maybe<PivotData>
  /** CPU of top-level calls and waits per event; null = not available (use the document's stats) */
  profile(scope: Scope, signal?: AbortSignal): Maybe<ScopeProfile | null>
  timeline(bucketUs: number, scope: Scope, signal?: AbortSignal): Maybe<TimelineRaw | null>
  calls(scope: Scope, signal?: AbortSignal): Maybe<CallsPicked>
  /** the executions of a statement whose EXEC call is in scope (window and contexts) */
  executions(stmt: ID, scope: Scope, signal?: AbortSignal): Maybe<ExecPage>
  executionDetail(stmt: ID, ex: Execution, signal?: AbortSignal): Maybe<ExecDetail>
  /** one execution's own calls, recursive children and waits in trace order (the Execution Loom); null = not available (no facts, or an engine without `api/executions/trace`) */
  executionTrace(stmt: ID, ex: Execution, signal?: AbortSignal): Maybe<ExecTrace | null>
  waitHist(event: ID, scope: Scope, signal?: AbortSignal): Maybe<WaitHist>
  waitScatter(event: ID, scope: Scope, signal?: AbortSignal): Maybe<ScatterData>
  waitTop(event: ID, scope: Scope, limit: number, signal?: AbortSignal): Maybe<WaitRow[]>
  waitsBy(event: ID, scope: Scope, by: 'stmt' | 'obj' | 'p1', limit: number, signal?: AbortSignal): Maybe<KeyAgg[]>
  /** top wait events of statements over the waits in scope (the idle toggle does not apply: idle waits count) */
  stmtWaits(stmts: ID[], max: number, scope: Scope, signal?: AbortSignal): Maybe<Map<ID, StmtWait[]>>
  /** wait time per statement and color role over the waits in scope (row = statement, column = roleOrder index); null = not available */
  stmtRoles(scope: Scope, signal?: AbortSignal): Maybe<Float64Array | null>
  /** merged call intervals of statements over the calls in scope */
  stmtSpans(stmts: ID[], gapUs: number, scope: Scope, signal?: AbortSignal): Maybe<Map<ID, Span2[]>>
  /** call intervals of statements cut by phase (PARSE / EXEC / FETCH / CLOSE / other), over the calls in scope; see `statementPhases` */
  stmtPhases(stmts: ID[], gapUs: number, scope: Scope, signal?: AbortSignal): Maybe<Map<ID, PhaseSpan2[]>>
  /** stretches of statements' waits with their dominant events over the waits in scope (the scope's idle toggle applies); see `statementWaitSpans` */
  stmtWaitSpans(stmts: ID[], gapUs: number, scope: Scope, signal?: AbortSignal): Maybe<Map<ID, WaitSpan2[]>>
  /** the trace lines of one statement's calls and waits; null = not available */
  stmtMarks(stmt: ID, signal?: AbortSignal): Maybe<StmtMarks | null>
  /**
   * Statement statistics over the calls in scope (window and contexts), one per statement id in id order, zero numbers when a
   * statement has no call in scope; null = not available (no facts, or an engine without `api/statements`): use `doc.stats.statements`.
   */
  statements(scope: Scope, signal?: AbortSignal): Maybe<StmtStats[] | null>
  /**
   * The findings over the rows in scope (window and contexts; the idle toggle does not apply), most severe first; null = not
   * available (no facts, or an engine without `api/findings`): use `doc.stats.findings`.
   */
  findings(scope: Scope, signal?: AbortSignal): Maybe<Finding[] | null>
  /**
   * The physical I/O waits with a block address in scope (window and contexts; idle changes nothing), at most `limit` rows
   * (every k-th above it), optionally of one statement / event: the Blocks view. null = not available (no facts, or an
   * engine without `api/io/map`).
   */
  ioMap(scope: Scope, limit: number, stmt?: ID, event?: ID, signal?: AbortSignal, opts?: Pick<IOMapOpts, 'reads'>): Maybe<IOMap | null>
  /**
   * Block reads per block over every block I/O wait in scope: the hottest runs of blocks and the exact numbers per object and
   * statement (the I/O map's Hot blocks tab and side panel). null = not available (no facts, or an engine without `api/io/hot`).
   */
  ioHot(scope: Scope, opts: Pick<IOHotOpts, 'limit' | 'sort'>, stmt?: ID, event?: ID, signal?: AbortSignal): Maybe<IOHot | null>
  /** Every block I/O wait in scope counted into the cells of the I/O map's panels (the density layer). null = not available. */
  ioDensity(scope: Scope, req: DensityReq, stmt?: ID, event?: ID, signal?: AbortSignal): Maybe<IODensity | null>
  /**
   * The user experiences of the sessions of `contexts` (null = all) cut at `thinkUs` of think time, the longest
   * `EXP_LIMIT` in `list` (count, responseUs and sessions are those of all; the window does not apply). null = not
   * available (no facts, or an engine without `api/experiences`).
   */
  experiences(thinkUs: number, contexts: ReadonlySet<ID> | null, signal?: AbortSignal): Maybe<Experiences | null>
  /**
   * Every execution of a statement in scope (window and contexts; the event filter and the idle toggle do not apply) with its
   * time taken apart, by start; above `SWARM_LIMIT` rows every k-th and the slowest (the statement inspector's Swarm). null =
   * not available (no facts, or an engine without `api/exec/swarm`).
   */
  execSwarm(stmt: ID, scope: Scope, signal?: AbortSignal): Maybe<ExecSwarm | null>
  /**
   * The cursor lives in scope (window and contexts; the event filter and idle do not apply), each from its first call to its
   * CLOSE, at most `limit` rows (the first by start), optionally of one statement: the Timeline's cursor ledger. null = not
   * available (no facts, or an engine without `api/cursors/lives`).
   */
  cursorLives(scope: Scope, o: { stmt?: ID; limit: number }, signal?: AbortSignal): Maybe<CursorLives | null>
  /**
   * The client gaps in scope (window and contexts; the event filter and the idle toggle do not apply): the idle waits between
   * calls counted by length and by the call before each, and the `top` longest, of every bin or of `bin` only (data/gaps2.ts).
   * null = not available (no facts, or an engine without `api/gaps`).
   */
  gaps(scope: Scope, top: number, bin?: number, signal?: AbortSignal): Maybe<Gaps | null>
  /**
   * Where names from the names script go (data/refimport.ts): the server behind the document; null = none (a document
   * on its own). A server without the routes (`mtkprof serve`, an older engine) answers its calls with a 404.
   */
  readonly refs: RefImporter | null
  /**
   * The enqueue waits in scope (window, contexts, event filter) with the lock each names, by start; above `limit` the longest
   * (`partial`): the Timeline's lock queues. null = not available (no facts, or an engine without `api/locks/waits`).
   */
  lockWaits(scope: Scope, limit: number, signal?: AbortSignal): Maybe<LockWaits | null>
}

// ---- registry ----------------------------------------------------------------

const sources = new WeakMap<TraceDoc, DataSource>()

/** The source of a document: the server behind it when it has one, else its own fact columns. */
export function sourceOf(doc: TraceDoc): DataSource {
  let s = sources.get(doc)
  if (!s) { s = new LocalSource(doc); sources.set(doc, s) }
  return s
}

/** The server behind `client` answers the fact-level questions of `doc` (a document served with the slicing API). */
export function attachRemote(doc: TraceDoc, client: ApiClient): void {
  sources.set(doc, new RemoteSource(doc, client))
}

// ---- LocalSource ---------------------------------------------------------------

const MAX_BARS = 20000
const MAX_DOTS = 20000
export const KEEP_SLOWEST = 2000

/** At most `cap` of the indices: the slowest waits are always kept, the rest evenly strided. */
function sampleWaits(ids: number[], ela: ArrayLike<number>, cap: number): number[] {
  if (ids.length <= cap) return ids
  const byEla = [...ids].sort((a, b) => ela[b] - ela[a])
  const keep = byEla.slice(0, KEEP_SLOWEST)
  const rest = byEla.slice(KEEP_SLOWEST)
  const stride = rest.length / (cap - KEEP_SLOWEST)
  for (let k = 0; k < cap - KEEP_SLOWEST; k++) keep.push(rest[Math.floor(k * stride)])
  return keep
}

const zeroPart = (): CallPart => ({ calls: 0, c: 0, e: 0, p: 0, cr: 0, cu: 0, r: 0 })

export class LocalSource implements DataSource {
  readonly remote = false
  readonly refs = null
  private dims: Partial<Record<Fact, ReturnType<typeof pivotDims>>> = {}
  constructor(private readonly doc: TraceDoc) {}

  get ready(): boolean { return this.doc.hasFacts }

  private cf(scope: Scope) { return callFilter({ doc: this.doc, ...scope }) }
  private wf(scope: Scope) { return waitFilter({ doc: this.doc, ...scope }) }

  pivot(q: PivotQuery): PivotData {
    const doc = this.doc
    const dims = (this.dims[q.fact] ??= pivotDims(doc, q.fact))
    const d1 = dims.find((d) => d.id === q.by[0]) ?? dims[0]
    const d2 = q.by[1] && q.by[1] !== d1.id ? dims.find((d) => d.id === q.by[1]) ?? null : null
    let filter = q.fact === 'calls' ? this.cf(q.scope) : this.wf(q.scope)
    if (q.stmt !== undefined || q.event !== undefined) {
      const base = filter, stmt = q.stmt, event = q.event
      const stmtCol = q.fact === 'calls' ? doc.calls.stmt : doc.waits.stmt
      filter = (i) => (stmt === undefined || stmtCol[i] === stmt) && (event === undefined || q.fact !== 'waits' || doc.waits.event[i] === event) && (!base || base(i))
    }
    const res = runPivot(doc, q.fact, filter, d1, d2, !!q.scope.events)
    const measures = pivotMeasures(q.fact)
    const sortM = measures.find((m) => m.id === q.sort) ?? measures[1]
    const t = res.total
    const sorted = [...res.groups].sort((a, b) => sortM.value(b.acc, t) - sortM.value(a.acc, t))
    const rows = (Number.isFinite(q.limit) ? sorted.slice(0, q.limit) : sorted).map((g): PivotRowData => ({
      keys: d2 ? [g.k1, g.k2] : [g.k1],
      labels: d2 ? [d1.name(g.k1), d2.name(g.k2)] : [d1.name(g.k1)],
      extra: d2 ? [d1.extra?.get(g.k1) ?? '', d2.extra?.get(g.k2) ?? ''] : [d1.extra?.get(g.k1) ?? ''],
      values: measures.map((m) => m.value(g.acc, t)),
    }))
    return { rows, total: measures.map((m) => m.value(t, t)), facts: res.rows, groups: res.groups.length }
  }

  profile(scope: Scope): ScopeProfile | null {
    const doc = this.doc
    if (!doc.hasFacts) return null
    // attached PX slaves whose coordinator is in scope are left out, as from the base (analyze.PXOut)
    const out = pxOut(doc, scope)
    const cf = this.cf(scope), wf = this.wf(scope)
    const calls = (i: number) => (!cf || cf(i)) && !out(doc.calls.ctx[i])
    const waits = (i: number) => (!wf || wf(i)) && !out(doc.waits.ctx[i])
    const p = { cpuUs: topLevelCpu(doc, calls, !!scope.events), events: waitsByEvent(doc, waits) }
    return { ...p, ...(scope.events ? this.keptResponse(scope, p, calls, (i) => !out(doc.waits.ctx[i])) : scopeResponse(doc, scope)) }
  }

  /** The response time with an event filter (`analyze.ProfileOfOn`): the own time of the kept calls and the kept waits between calls, or the ledger's sum when larger. */
  private keptResponse(scope: Scope, p: Pick<ScopeProfile, 'cpuUs' | 'events'>, calls: (i: number) => boolean, ours: (i: number) => boolean): ScopeResponse {
    const doc = this.doc, c = doc.calls, w = doc.waits
    const { of } = sessionsOf(doc)
    const seen = new Set<number>()
    const wf = this.wf({ ...scope, includeIdle: true })
    let us = 0
    for (let i = 0; i < c.n; i++) if (calls(i)) { us += c.selfE[i]; seen.add(of[c.ctx[i]]) }
    for (let i = 0; i < w.n; i++) {
      if (!ours(i) || (wf && !wf(i))) continue
      if (w.flags[i] & BETWEEN || w.call[i] < 0) us += w.ela[i]
      seen.add(of[w.ctx[i]])
    }
    const ledger = p.events.reduce((a, e) => a + e.sum, p.cpuUs)
    return { responseUs: Math.max(us, ledger), wallUs: wallSpanUs(doc, scope), sessions: seen.size }
  }

  // CPU and waits follow the scope's window and contexts, as the server's `api/timeline` (the session lanes draw one session each)
  timeline(bucketUs: number, scope: Scope): TimelineRaw | null {
    return this.doc.hasFacts ? timelineRaw(this.doc, bucketUs, this.cf(scope), this.wf(scope), !!scope.events) : null
  }

  calls(scope: Scope): CallsPicked {
    const doc = this.doc
    const c = doc.calls
    const cf = this.cf(scope)
    const idx: number[] = []
    for (let i = 0; i < c.n; i++) {
      if (!c.tim[i]) continue
      if (cf && !cf(i)) continue
      idx.push(i)
    }
    const total = idx.length
    let keep = idx
    let sampled = false
    if (total > MAX_BARS) {
      sampled = true
      const es = new Float64Array(total)
      for (let k = 0; k < total; k++) es[k] = c.e[idx[k]]
      es.sort()
      const threshold = es[total - MAX_BARS]
      const above: number[] = [], equal: number[] = []
      for (const i of idx) {
        const e = c.e[i]
        if (e > threshold) above.push(i)
        else if (e === threshold) equal.push(i)
      }
      keep = above.concat(equal.slice(0, MAX_BARS - above.length))
    }
    // longest calls in the window (from the unsampled set)
    const longest = idx.length <= 20 ? idx.slice() : (() => {
      const es = new Float64Array(total)
      for (let k = 0; k < total; k++) es[k] = c.e[idx[k]]
      const sorted = es.slice().sort()
      const th = sorted[total - 20]
      return idx.filter((i) => c.e[i] >= th)
    })()
    longest.sort((a, b) => c.e[b] - c.e[a])
    const bar = (i: number): Bar => ({ id: i, stmt: c.stmt[i], kind: c.kind[i], tim: c.tim[i], e: c.e[i], c: c.c[i], r: c.r[i], line: c.line[i], dep: c.dep[i], execNo: c.execNo[i], file: this.doc.fileOfCtx(c.ctx[i]) })
    return { total, sampled, bars: keep.map(bar), longest: longest.slice(0, 20).map(bar) }
  }

  executions(stmt: ID, scope: Scope): ExecPage {
    const rows = localExecutions(this.doc, stmt, this.cf({ ...scope, events: null }), scope.events ? eventKeep(this.doc, scope.events).call : undefined)
    let sum = 0, slow: Execution | null = null
    for (const e of rows) { sum += e.e; if (!slow || e.e > slow.e) slow = e }
    return { total: rows.length, avgE: rows.length ? sum / rows.length : 0, slowest: slow ? { execNo: slow.execNo, e: slow.e } : null, rows, partial: false }
  }

  /** The calls of one execution: the PARSE just before its EXEC on the same cursor, the EXEC, and its FETCHes. */
  executionDetail(stmt: ID, ex: Execution): ExecDetail {
    const doc = this.doc
    const c = doc.calls
    const ids = doc.callsByStmt.get(c.stmt[ex.exec])
    const calls: number[] = []
    const at = ids.indexOf(ex.exec)
    for (let k = at - 1; k >= 0; k--) {
      const i = ids[k]
      if (c.cursor[i] !== ex.cursor) continue
      if (c.kind[i] === CallKind.parse) calls.push(i)
      break // the nearest earlier call of this cursor: a parse belongs to this execution, anything else to the previous one
    }
    calls.push(ex.exec)
    for (let k = at + 1; k < ids.length; k++) {
      const i = ids[k]
      if (c.cursor[i] !== ex.cursor) continue
      if (c.kind[i] !== CallKind.fetch || c.execNo[i] !== ex.execNo) { if (c.kind[i] === CallKind.exec || c.kind[i] === CallKind.close || c.kind[i] === CallKind.parse) break; continue }
      calls.push(i)
    }
    const d: ExecDetail = {
      plh: c.plh[ex.exec], parse: zeroPart(), exec: zeroPart(), fetch: zeroPart(), total: zeroPart(), waits: [],
      execWaits: doc.waitsByCall.get(ex.exec).length, binds: bindsOf(doc, ex.bindSet),
      bindLine: ex.bindSet !== NONE ? doc.bindSets.line[ex.bindSet] : 0, line: c.line[ex.exec],
    }
    const byEvent = new Map<number, { event: ID; count: number; us: number }>()
    const add = (part: CallPart, i: number) => {
      part.calls++; part.c += c.c[i]; part.e += c.e[i]; part.p += c.p[i]; part.cr += c.cr[i]; part.cu += c.cu[i]; part.r += c.r[i]
    }
    for (const i of calls) {
      add(c.kind[i] === CallKind.parse ? d.parse : c.kind[i] === CallKind.exec ? d.exec : d.fetch, i)
      add(d.total, i)
      for (const w of doc.waitsByCall.get(i)) {
        const ev = doc.waits.event[w]
        const a = byEvent.get(ev) ?? { event: ev, count: 0, us: 0 }
        a.count++; a.us += doc.waits.ela[w]
        byEvent.set(ev, a)
      }
    }
    d.waits = [...byEvent.values()]
    void stmt
    return d
  }

  executionTrace(_stmt: ID, ex: Execution): ExecTrace | null {
    return this.doc.hasFacts ? executionTraceOf(this.doc, ex.exec) : null
  }

  waitHist(event: ID, scope: Scope): WaitHist {
    const w = this.doc.waits
    const wf = this.wf(scope)
    const els: number[] = []
    let us = 0
    for (let i = 0; i < w.n; i++) if (w.event[i] === event && (!wf || wf(i))) { els.push(w.ela[i]); us += w.ela[i] }
    const h = logHistogram(els)
    return { count: els.length, us, counts: h.counts, sums: h.sums }
  }

  waitScatter(event: ID, scope: Scope): ScatterData {
    const w = this.doc.waits
    const wf = this.wf(scope)
    const ids: number[] = []
    for (let i = 0; i < w.n; i++) if (w.event[i] === event && w.tim[i] && (!wf || wf(i))) ids.push(i)
    const dots = sampleWaits(ids, w.ela, MAX_DOTS)
    return { total: ids.length, points: dots.map((i) => ({ tim: w.tim[i], ela: w.ela[i], line: w.line[i], stmt: w.stmt[i], file: this.doc.fileOfCtx(w.ctx[i]) })) }
  }

  private waitIds(event: ID, scope: Scope): number[] {
    const w = this.doc.waits
    const wf = this.wf(scope)
    const ids: number[] = []
    for (let i = 0; i < w.n; i++) if (w.event[i] === event && (!wf || wf(i))) ids.push(i)
    return ids
  }

  waitTop(event: ID, scope: Scope, limit: number): WaitRow[] {
    const w = this.doc.waits
    return this.waitIds(event, scope).sort((a, b) => w.ela[b] - w.ela[a]).slice(0, limit)
      .map((i) => ({ tim: w.tim[i], ela: w.ela[i], line: w.line[i], stmt: w.stmt[i], file: this.doc.fileOfCtx(w.ctx[i]) }))
  }

  waitsBy(event: ID, scope: Scope, by: 'stmt' | 'obj' | 'p1', limit: number): KeyAgg[] {
    const w = this.doc.waits
    const ids = this.waitIds(event, scope)
    const key = by === 'stmt' ? (k: number) => w.stmt[ids[k]]
      : by === 'obj' ? (k: number) => { const o = w.obj[ids[k]]; return o > 0 ? o : NaN }
      : (k: number) => w.p1[ids[k]]
    return groupBy({ n: ids.length, key, value: (k) => w.ela[ids[k]] }).slice(0, limit).map((a: Agg) => ({ key: a.key, count: a.count, sum: a.sum }))
  }

  // these three count idle waits whatever the idle toggle says, as the server does without `idle=`
  stmtWaits(stmts: ID[], max: number, scope: Scope): Map<ID, StmtWait[]> {
    const keep = this.wf({ ...scope, includeIdle: true })
    return new Map(stmts.map((s) => [s, statementWaits(this.doc, s, max, keep)]))
  }

  stmtRoles(scope: Scope): Float64Array | null { return this.doc.hasFacts ? statementRoleUs(this.doc, this.wf({ ...scope, includeIdle: true })) : null }

  stmtSpans(stmts: ID[], gapUs: number, scope: Scope): Map<ID, Span2[]> {
    const keep = this.cf(scope)
    return new Map(stmts.map((s) => [s, this.doc.hasFacts ? statementSpans(this.doc, s, gapUs, keep) : []]))
  }

  stmtPhases(stmts: ID[], gapUs: number, scope: Scope): Map<ID, PhaseSpan2[]> {
    const keep = this.cf(scope)
    return new Map(stmts.map((s) => [s, this.doc.hasFacts ? statementPhases(this.doc, s, gapUs, keep) : []]))
  }

  stmtWaitSpans(stmts: ID[], gapUs: number, scope: Scope): Map<ID, WaitSpan2[]> {
    const keep = this.wf(scope)
    return new Map(stmts.map((s) => [s, this.doc.hasFacts ? statementWaitSpans(this.doc, s, gapUs, keep) : []]))
  }

  stmtMarks(stmt: ID): StmtMarks | null {
    const doc = this.doc
    if (!doc.hasFacts) return null
    const c = doc.calls, w = doc.waits
    const cs = doc.callsByStmt.get(stmt), ws = doc.waitsByStmt.get(stmt)
    const calls = Array.from(cs.subarray(0, MARK_CALLS), (i) => ({ line: c.line[i], file: doc.fileOfCtx(c.ctx[i]) }))
    const waits = Array.from(ws.subarray(0, MARK_WAITS), (i) => ({ line: w.line[i], file: doc.fileOfCtx(w.ctx[i]) }))
    return { calls, waits, partial: cs.length > MARK_CALLS || ws.length > MARK_WAITS, totalCalls: cs.length, totalWaits: ws.length }
  }

  statements(scope: Scope): StmtStats[] | null {
    return this.doc.hasFacts ? scopedStatements(this.doc, scope) : null
  }

  private lastFindings: { key: string; out: Finding[] } | null = null
  findings(scope: Scope): Finding[] | null {
    if (!this.doc.hasFacts) return null
    const key = `${scope.window ? `${scope.window.startTim}:${scope.window.endTim}` : ''}|${scope.contexts ? [...scope.contexts].sort((a, b) => a - b).join(',') : '*'}`
    if (this.lastFindings?.key !== key) this.lastFindings = { key, out: scopedFindings(this.doc, scope) } // the views asking for one scope share it
    return this.lastFindings.out
  }

  ioMap(scope: Scope, limit: number, stmt?: ID, event?: ID, _signal?: AbortSignal, opts?: Pick<IOMapOpts, 'reads'>): IOMap | null {
    return this.doc.hasFacts ? ioMapOf(this.doc, scope, limit, stmt, event, opts) : null
  }

  ioHot(scope: Scope, opts: Pick<IOHotOpts, 'limit' | 'sort'>, stmt?: ID, event?: ID): IOHot | null {
    return this.doc.hasFacts ? ioHotOf(this.doc, scope, opts, stmt, event) : null
  }

  ioDensity(scope: Scope, req: DensityReq, stmt?: ID, event?: ID): IODensity | null {
    return this.doc.hasFacts ? ioDensityOf(this.doc, scope, req, stmt, event) : null
  }

  private lastExp: { key: string; out: Experiences } | null = null
  experiences(thinkUs: number, contexts: ReadonlySet<ID> | null): Experiences | null {
    if (!this.doc.hasFacts) return null
    const key = `${thinkUs}|${contexts ? [...contexts].sort((a, b) => a - b).join(',') : '*'}`
    if (this.lastExp?.key !== key) this.lastExp = { key, out: longestExperiences(experiencesOf(this.doc, thinkUs, contexts), EXP_LIMIT) }
    return this.lastExp.out
  }

  lockWaits(scope: Scope, limit: number): LockWaits | null {
    return this.doc.hasFacts ? lockWaitsOf(this.doc, scope, limit) : null
  }
  execSwarm(stmt: ID, scope: Scope): ExecSwarm | null {
    return this.doc.hasFacts ? swarmOf(this.doc, stmt, scope) : null
  }
  cursorLives(scope: Scope, o: { stmt?: ID; limit: number }): CursorLives | null {
    return this.doc.hasFacts ? cursorLivesOf(this.doc, scope, o) : null
  }
  private lastGaps: { key: string; out: Gaps }[] = []
  gaps(scope: Scope, top: number, bin?: number): Gaps | null {
    if (!this.doc.hasFacts) return null
    const key = `${scope.window ? `${scope.window.startTim}:${scope.window.endTim}` : ''}|${scope.contexts ? [...scope.contexts].sort((a, b) => a - b).join(',') : '*'}|${top}|${bin ?? -1}`
    let hit = this.lastGaps.find((x) => x.key === key)
    if (!hit) { // the figure and its table ask for the same scope, one with a bin
      hit = { key, out: gapsOf(this.doc, scope, top, bin ?? -1) }
      this.lastGaps = [hit, ...this.lastGaps].slice(0, 2)
    }
    return hit.out
  }
}

/** the experiences a source lists at most (the longest): a strip draws no more, a list shows fewer */
export const EXP_LIMIT = 5000

// ---- RemoteSource --------------------------------------------------------------

type Params = Record<string, string | number | undefined>

/** An answer other than 2xx; `status` tells a missing endpoint (404, an older engine) from a failure. */
export class HttpError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

function scopeParams(scope: Scope, waits: boolean): Params {
  const p: Params = {}
  if (scope.window) { p.from = Math.floor(scope.window.startTim); p.to = Math.ceil(scope.window.endTim) }
  if (scope.contexts && scope.contexts.size === 0) p.contexts = '-' // no context selected: an empty `contexts=` means "all" to the server, `-` is the empty set
  else if (scope.contexts) p.contexts = [...scope.contexts].sort((a, b) => a - b).join(',')
  if (scope.events) p.events = eventsKey(scope.events)
  if (waits) p.idle = scope.includeIdle ? 1 : 0
  return p
}

const MAX_CACHE = 200

/** A request of `RemoteSource.get` on its way, shared by the callers asking the same URL meanwhile. */
interface InFlight { promise: Promise<unknown>; controller: AbortController; waiters: number }

const abortError = () => new DOMException('The operation was aborted.', 'AbortError')

export class RemoteSource implements DataSource {
  readonly remote = true
  readonly ready = true
  private readonly cache = new Map<string, unknown>()
  /** requests on their way by URL (see `get`) */
  private readonly inflight = new Map<string, InFlight>()
  /** the server answered 404 to `api/statements`: it is an older engine, do not ask again */
  private noStatements = false
  /** the same for `api/findings` */
  private noFindings = false
  /** the same for `api/io/map`, `api/io/hot`, `api/io/density` */
  private noIOMap = false
  private noIOHot = false
  private noIODensity = false
  private noExperiences = false
  private noLockWaits = false
  /** the same for `api/exec/swarm` */
  private noExecSwarm = false
  /** the same for `api/cursors/lives` */
  private noCursorLives = false
  private noGaps = false

  readonly refs: RefImporter

  /** `client` is the server root, e.g. `http://127.0.0.1:8046` or `.../s/1`; the queries are `/api/<path>`. */
  constructor(private readonly doc: TraceDoc, private readonly client: ApiClient) {
    this.refs = engineRefImporter(client)
  }

  /** the documents of one server are revisions of one trace */
  get lineage(): unknown { return this.client }

  /**
   * GET base+path?params as JSON; answers are cached by URL, a cancelled request leaves nothing behind. Concurrent identical
   * requests share one transport call (several views ask the same `roles`, `findings`, ... on a scope change): each caller
   * joins it as a waiter, its abort only removes it, and the shared request is aborted when no waiter is left.
   */
  private async get<T>(path: string, params: Params, signal?: AbortSignal, extra: [string, string][] = []): Promise<T> {
    const q = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v))
    for (const [k, v] of extra) q.append(k, v)
    const qs = q.toString()
    const key = `/api/${path}${qs ? `?${qs}` : ''}`
    if (this.cache.has(key)) {
      const v = this.cache.get(key) as T
      this.cache.delete(key); this.cache.set(key, v) // most recently used last
      return v
    }
    if (signal?.aborted) throw abortError()
    let f = this.inflight.get(key)
    if (!f) {
      const controller = new AbortController()
      const entry: InFlight = { controller, waiters: 0, promise: Promise.resolve() }
      entry.promise = (async () => {
        try {
          const res = await this.client.fetch(key, { signal: controller.signal, headers: { accept: 'application/json' } })
          if (!res.ok) throw new HttpError(`${path}: ${(await res.text()).trim() || res.statusText}`, res.status)
          const v: unknown = await res.json()
          this.cache.set(key, v)
          if (this.cache.size > MAX_CACHE) this.cache.delete(this.cache.keys().next().value as string)
          return v
        } finally {
          // settled (or failed): the next caller gets the cache or a new request, never this one's failure
          if (this.inflight.get(key) === entry) this.inflight.delete(key)
        }
      })()
      this.inflight.set(key, entry)
      f = entry
    }
    return (await this.join(key, f, signal)) as T
  }

  /** One caller waiting on a shared request: its abort rejects its own wait and aborts the request when it was the last. */
  private join(key: string, f: InFlight, signal?: AbortSignal): Promise<unknown> {
    f.waiters++
    if (!signal) return f.promise // a caller that cannot cancel keeps the request alive
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        reject(abortError())
        if (--f.waiters > 0) return
        if (this.inflight.get(key) === f) this.inflight.delete(key) // a new caller starts afresh rather than join an aborted request
        f.controller.abort()
      }
      signal.addEventListener('abort', onAbort, { once: true })
      f.promise.then(
        (v) => { signal.removeEventListener('abort', onAbort); resolve(v) },
        (err: unknown) => { signal.removeEventListener('abort', onAbort); reject(err) },
      )
    })
  }

  async pivot(q: PivotQuery, signal?: AbortSignal): Promise<PivotData> {
    const measures = pivotMeasures(q.fact)
    const sort = measures.some((m) => m.id === q.sort) ? q.sort : measures[1].id
    const r = await this.get<{ measures: { id: string }[]; rows: { keys: number[]; labels: string[]; extra: string[]; values: number[] }[]; total: number[]; facts: number; groups: number }>('pivot', {
      fact: q.fact, by: q.by.join(','), measure: [sort, ...measures.map((m) => m.id).filter((id) => id !== sort)].join(','),
      limit: Number.isFinite(q.limit) ? q.limit : 100000, stmt: q.stmt, event: q.event, ...scopeParams(q.scope, q.fact === 'waits'),
    }, signal)
    // the server lists the measures in the order asked for; the views want pivotMeasures() order
    const at = measures.map((m) => r.measures.findIndex((x) => x.id === m.id))
    const order = (v: number[]) => at.map((k) => v[k])
    return { rows: r.rows.map((x) => ({ keys: x.keys, labels: x.labels, extra: x.extra, values: order(x.values) })), total: order(r.total), facts: r.facts, groups: r.groups }
  }

  async profile(scope: Scope, signal?: AbortSignal): Promise<ScopeProfile> {
    const r = await this.get<{ cpuUs: number; events: { event: number; count: number; us: number; minUs: number; maxUs: number }[]; responseUs?: number; wallUs?: number; sessions?: number }>('profile', scopeParams(scope, true), signal)
    return {
      cpuUs: r.cpuUs, events: r.events.map((e) => ({ key: e.event, count: e.count, sum: e.us, min: e.minUs, max: e.maxUs, extra: new Float64Array(0) })),
      ...responseOf(this.doc, scope, r), // an engine before responseUs: the same numbers computed here
    }
  }

  async timeline(bucketUs: number, scope: Scope, signal?: AbortSignal): Promise<TimelineRaw | null> {
    if (bucketUs <= 0 || this.doc.spanUs() <= 0) return null
    const r = await this.get<{ n: number; firstTim: number; cpu: number[]; events: { event: number; us: number[] }[] }>('timeline', { bucket: bucketUs, ...scopeParams(scope, true) }, signal)
    const perEvent: (Float64Array | undefined)[] = new Array(this.doc.events.length)
    const totals = new Float64Array(this.doc.events.length)
    for (const e of r.events) {
      const us = Float64Array.from(e.us)
      perEvent[e.event] = us
      let t = 0
      for (let b = 0; b < us.length; b++) t += us[b]
      totals[e.event] = t
    }
    return { bucketUs, starts: Array.from({ length: r.n }, (_, i) => r.firstTim + i * bucketUs), cpu: Float64Array.from(r.cpu), perEvent, totals }
  }

  async calls(scope: Scope, signal?: AbortSignal): Promise<CallsPicked> {
    const r = await this.get<{ total: number; sampled: boolean; cols: string[]; rows: number[][]; longest: number[] }>('calls', { limit: MAX_BARS, longest: 20, ...scopeParams(scope, false) }, signal)
    const at = (name: string) => r.cols.indexOf(name)
    const [iId, iStmt, iKind, iTim, iE, iC, iR, iLine, iDep, iExec, iCtx] = ['id', 'stmt', 'kind', 'tim', 'e', 'c', 'r', 'line', 'dep', 'execNo', 'ctx'].map(at)
    const bars = r.rows.map((x): Bar => ({ id: x[iId], stmt: x[iStmt], kind: x[iKind], tim: x[iTim], e: x[iE], c: x[iC], r: x[iR], line: x[iLine], dep: x[iDep], execNo: x[iExec], file: iCtx >= 0 ? this.doc.fileOfCtx(x[iCtx]) : undefined }))
    const byId = new Map(bars.map((b) => [b.id, b]))
    return { total: r.total, sampled: r.sampled, bars, longest: r.longest.map((id) => byId.get(id)).filter((b): b is Bar => !!b) }
  }

  async executions(stmt: ID, scope: Scope, signal?: AbortSignal): Promise<ExecPage> {
    type Page = { total: number; avgE: number; slowest: { execNo: number; e: number } | null; rows: Execution[] }
    const cap = 5000
    const sp = scopeParams(scope, false)
    let r = await this.get<Page>('executions', { stmt, limit: cap, sort: 'file', ...sp }, signal)
    let partial = false
    if (r.total > r.rows.length) { // too many to list: the slowest ones
      r = await this.get<Page>('executions', { stmt, limit: cap, sort: 'e', ...sp }, signal)
      partial = true
    }
    return { total: r.total, avgE: r.avgE, slowest: r.slowest ? { execNo: r.slowest.execNo, e: r.slowest.e } : null, rows: r.rows, partial }
  }

  async executionDetail(stmt: ID, ex: Execution, signal?: AbortSignal): Promise<ExecDetail> {
    const r = await this.get<Omit<ExecDetail, 'exec'> & { execPart: CallPart; planHash?: number }>('executions/detail', { stmt, cursor: ex.cursor, execNo: ex.execNo }, signal)
    return { plh: r.planHash ?? r.plh, parse: r.parse, exec: r.execPart, fetch: r.fetch, total: r.total, waits: r.waits, execWaits: r.execWaits, binds: r.binds, bindLine: r.bindLine, line: r.line }
  }

  async executionTrace(stmt: ID, ex: Execution, signal?: AbortSignal): Promise<ExecTrace | null> {
    try {
      return await this.get<ExecTrace>('executions/trace', { stmt, cursor: ex.cursor, execNo: ex.execNo }, signal)
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) return null // an engine older than the route
      throw e
    }
  }

  waitHist(event: ID, scope: Scope, signal?: AbortSignal): Promise<WaitHist> {
    return this.get<WaitHist>('waits/hist', { event, ...scopeParams(scope, true) }, signal)
  }

  async waitScatter(event: ID, scope: Scope, signal?: AbortSignal): Promise<ScatterData> {
    const r = await this.get<{ total: number; rows: number[][] }>('waits/scatter', { event, max: MAX_DOTS, ...scopeParams(scope, true) }, signal)
    return { total: r.total, points: r.rows.map((x) => ({ tim: x[0], ela: x[1], line: x[2], stmt: x[3], file: x.length > 4 ? this.doc.fileOfCtx(x[4]) : undefined })) }
  }

  async waitTop(event: ID, scope: Scope, limit: number, signal?: AbortSignal): Promise<WaitRow[]> {
    const r = await this.get<{ rows: { tim: number; ela: number; line: number; stmt: number; ctx?: number }[] }>('waits', { event, limit, sort: 'ela', ...scopeParams(scope, true) }, signal)
    return r.rows.map((x) => ({ tim: x.tim, ela: x.ela, line: x.line, stmt: x.stmt, file: x.ctx !== undefined ? this.doc.fileOfCtx(x.ctx) : undefined }))
  }

  async waitsBy(event: ID, scope: Scope, by: 'stmt' | 'obj' | 'p1', limit: number, signal?: AbortSignal): Promise<KeyAgg[]> {
    const r = await this.get<{ rows: { key: number; count: number; us: number }[] }>('waits/by', { event, by, limit, ...scopeParams(scope, true) }, signal)
    return r.rows.map((x) => ({ key: x.key, count: x.count, sum: x.us }))
  }

  async stmtWaits(stmts: ID[], max: number, scope: Scope, signal?: AbortSignal): Promise<Map<ID, StmtWait[]>> {
    const out = new Map<ID, StmtWait[]>()
    if (stmts.length === 0) return out
    const r = await this.get<{ waits: Record<string, { event: number; us: number; count: number; maxUs: number; obj: number; maxLine: number; maxCtx?: number }[]> }>('stmt/waits', { stmt: stmts.join(','), max, ...scopeParams(scope, false) }, signal)
    for (const s of stmts) {
      out.set(s, (r.waits[String(s)] ?? []).map((w) => {
        const ev = this.doc.events[w.event]
        return { event: w.event, name: ev?.name ?? '?', role: roleOfClass(ev?.class ?? '', ev?.idle ?? false), us: w.us, count: w.count, maxUs: w.maxUs, obj: w.obj > 0 ? w.obj : -1, maxLine: w.maxLine, maxFile: w.maxCtx !== undefined ? this.doc.fileOfCtx(w.maxCtx) : undefined }
      }))
    }
    return out
  }

  async stmtRoles(scope: Scope, signal?: AbortSignal): Promise<Float64Array> {
    const r = await this.get<{ classes: string[]; rows: [number, number, number][] }>('stmt/roles', scopeParams(scope, false), signal)
    const roleIdx = r.classes.map((cl) => roleOrder.indexOf(roleOfClass(cl, cl === 'Idle')))
    const t = new Float64Array(this.doc.statements.length * NROLES)
    for (const [s, cl, us] of r.rows) if (s >= 0 && s < this.doc.statements.length) t[s * NROLES + roleIdx[cl]] += us
    return t
  }

  async stmtSpans(stmts: ID[], gapUs: number, scope: Scope, signal?: AbortSignal): Promise<Map<ID, Span2[]>> {
    const out = new Map<ID, Span2[]>()
    if (stmts.length === 0) return out
    const r = await this.get<{ spans: Record<string, { start: number; end: number }[]> }>('stmt/spans', { stmt: stmts.join(','), gap: Math.max(0, Math.floor(gapUs)), ...scopeParams(scope, false) }, signal)
    for (const s of stmts) out.set(s, r.spans[String(s)] ?? [])
    return out
  }

  async stmtPhases(stmts: ID[], gapUs: number, scope: Scope, signal?: AbortSignal): Promise<Map<ID, PhaseSpan2[]>> {
    const out = new Map<ID, PhaseSpan2[]>()
    if (stmts.length === 0) return out
    const r = await this.get<{ spans: Record<string, { start: number; end: number; kind: KindGroup; us: number[] }[]> }>('stmt/spans', { stmt: stmts.join(','), gap: Math.max(0, Math.floor(gapUs)), phases: 1, ...scopeParams(scope, false) }, signal)
    for (const s of stmts) out.set(s, r.spans[String(s)] ?? [])
    return out
  }

  async stmtWaitSpans(stmts: ID[], gapUs: number, scope: Scope, signal?: AbortSignal): Promise<Map<ID, WaitSpan2[]>> {
    const out = new Map<ID, WaitSpan2[]>()
    if (stmts.length === 0) return out
    const r = await this.get<{ spans: Record<string, WaitSpan2[]> }>('stmt/waitspans', { stmt: stmts.join(','), gap: Math.max(0, Math.floor(gapUs)), ...scopeParams(scope, true) }, signal)
    for (const s of stmts) out.set(s, r.spans[String(s)] ?? [])
    return out
  }

  async stmtMarks(stmt: ID, signal?: AbortSignal): Promise<StmtMarks> {
    const [c, w] = await Promise.all([
      this.get<{ total: number; cols: string[]; rows: number[][] }>('calls', { stmt, limit: MARK_CALLS, longest: 0 }, signal),
      this.get<{ total: number; rows: { line: number; ctx: number }[] }>('waits', { stmt, limit: MARK_WAITS, sort: 'tim' }, signal),
    ])
    const iLine = c.cols.indexOf('line'), iCtx = c.cols.indexOf('ctx')
    return {
      calls: c.rows.map((x) => ({ line: x[iLine], file: iCtx >= 0 ? this.doc.fileOfCtx(x[iCtx]) : 0 })),
      waits: w.rows.map((x) => ({ line: x.line, file: this.doc.fileOfCtx(x.ctx) })),
      partial: c.total > c.rows.length || w.total > w.rows.length,
      totalCalls: c.total, totalWaits: w.total,
    }
  }

  async statements(scope: Scope, signal?: AbortSignal): Promise<StmtStats[] | null> {
    if (this.noStatements) return null
    try {
      const r = await this.get<{ statements: StmtStats[] }>('statements', scopeParams(scope, false), signal)
      return r.statements
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) { this.noStatements = true; return null }
      throw err
    }
  }

  async findings(scope: Scope, signal?: AbortSignal): Promise<Finding[] | null> {
    if (this.noFindings) return null
    try {
      return (await this.get<{ findings: Finding[] }>('findings', scopeParams(scope, false), signal)).findings
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) { this.noFindings = true; return null }
      throw err
    }
  }

  async ioMap(scope: Scope, limit: number, stmt?: ID, event?: ID, signal?: AbortSignal, opts?: Pick<IOMapOpts, 'reads'>): Promise<IOMap | null> {
    if (this.noIOMap) return null
    try {
      return normalizeIOMap(await this.get<IOMap>('io/map', { limit: Math.max(1, Math.floor(limit)), stmt, event, reads: opts?.reads ? 1 : undefined, ...scopeParams(scope, false) }, signal))
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) { this.noIOMap = true; return null }
      throw err
    }
  }

  async ioHot(scope: Scope, opts: Pick<IOHotOpts, 'limit' | 'sort'>, stmt?: ID, event?: ID, signal?: AbortSignal): Promise<IOHot | null> {
    if (this.noIOHot) return null
    try {
      return await this.get<IOHot>('io/hot', { limit: opts.limit, sort: opts.sort, stmt, event, ...scopeParams(scope, false) }, signal)
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) { this.noIOHot = true; return null }
      throw err
    }
  }

  async ioDensity(scope: Scope, req: DensityReq, stmt?: ID, event?: ID, signal?: AbortSignal): Promise<IODensity | null> {
    if (this.noIODensity) return null
    try {
      return await this.get<IODensity>('io/density', { stmt, event, ...scopeParams(scope, false) }, signal, densityParams(req))
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) { this.noIODensity = true; return null }
      throw err
    }
  }

  async experiences(thinkUs: number, contexts: ReadonlySet<ID> | null, signal?: AbortSignal): Promise<Experiences | null> {
    if (this.noExperiences) return null
    try {
      const p: Params = { think: Math.max(1, Math.floor(thinkUs)), sort: 'response', limit: EXP_LIMIT }
      if (contexts && contexts.size === 0) p.contexts = '-'
      else if (contexts) p.contexts = [...contexts].sort((a, b) => a - b).join(',')
      return await this.get<Experiences>('experiences', p, signal)
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) { this.noExperiences = true; return null }
      throw err
    }
  }

  async lockWaits(scope: Scope, limit: number, signal?: AbortSignal): Promise<LockWaits | null> {
    if (this.noLockWaits) return null
    try {
      return await this.get<LockWaits>('locks/waits', { limit: Math.max(1, Math.floor(limit)), ...scopeParams(scope, true) }, signal)
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) { this.noLockWaits = true; return null }
      throw err
    }
  }
  async execSwarm(stmt: ID, scope: Scope, signal?: AbortSignal): Promise<ExecSwarm | null> {
    if (this.noExecSwarm) return null
    try {
      // the swarm does not apply the event filter: it is not sent, so one answer serves every filter
      return await this.get<ExecSwarm>('exec/swarm', { stmt, limit: SWARM_LIMIT, ...scopeParams({ ...scope, events: null }, false) }, signal)
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) { this.noExecSwarm = true; return null }
      throw err
    }
  }
  async cursorLives(scope: Scope, o: { stmt?: ID; limit: number }, signal?: AbortSignal): Promise<CursorLives | null> {
    if (this.noCursorLives) return null
    try {
      const { events: _events, ...p } = scopeParams(scope, false) // the event filter does not apply: a life is whole or not there
      return await this.get<CursorLives>('cursors/lives', { limit: Math.max(1, Math.floor(o.limit)), stmt: o.stmt, ...p }, signal)
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) { this.noCursorLives = true; return null }
      throw err
    }
  }
  async gaps(scope: Scope, top: number, bin?: number, signal?: AbortSignal): Promise<Gaps | null> {
    if (this.noGaps) return null
    try {
      // the event filter does not narrow the gaps: left out, so one answer serves with and without it
      return await this.get<Gaps>('gaps', { top: Math.max(1, Math.floor(top)), bin, ...scopeParams({ ...scope, events: null }, false) }, signal)
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) { this.noGaps = true; return null }
      throw err
    }
  }

}

// ---- hook ----------------------------------------------------------------------

export interface QueryState<T> {
  data: T | undefined
  /** an answer is on its way (`data` is then the previous answer when `keep` matches, else undefined) */
  loading: boolean
  error: string | null
  /**
   * `data` is the answer of another key (retained by a matching `keep` while this key loads): a view must not label it with
   * the current scope or statement. A live refresh of the same key (a new source of the same lineage) is not stale.
   */
  stale: boolean
}

/** The last answer `useSourceQuery` received, and what it was the answer to. */
export interface QuerySlot<T> {
  source: DataSource
  key: string
  keep?: string
  data?: T
  error?: string
  /** an answer (data or error) arrived; the initial slot of a mount has none */
  settled?: boolean
}

/**
 * What a query shows for `key` given the last answer `st` (pure; `useSourceQuery`'s selection): the answer itself when it is
 * this key's of this source; while this key loads, the previous answer when it is related (same source, or a source of the
 * same lineage) and has the same key or the same `keep` string, flagged `stale` when it is another key's; else nothing.
 */
export function queryView<T>(st: QuerySlot<T>, source: DataSource, key: string, keep?: string): QueryState<T> {
  if (st.settled && st.source === source && st.key === key) return { data: st.data, loading: false, error: st.error ?? null, stale: false }
  const related = st.source === source || (source.lineage !== undefined && st.source.lineage === source.lineage)
  const sameShape = related && ((keep !== undefined && st.keep === keep) || st.key === key)
  const data = sameShape ? st.data : undefined
  return { data, loading: true, error: null, stale: data !== undefined && st.key !== key }
}

/**
 * Starts `run` for `key` and hands its answer to `land` unless the returned cancel was called first (then the request is
 * aborted and a late answer or failure is dropped). `useSourceQuery`'s effect.
 */
export function startQuery<T>(source: DataSource, key: string, keep: string | undefined, run: (signal: AbortSignal) => Maybe<T>, land: (st: QuerySlot<T>) => void): () => void {
  const ac = new AbortController()
  Promise.resolve(run(ac.signal)).then(
    (data) => { if (!ac.signal.aborted) land({ source, key, keep, data, settled: true }) },
    (err: unknown) => { if (!ac.signal.aborted && !(err instanceof DOMException && err.name === 'AbortError')) land({ source, key, keep, error: err instanceof Error ? err.message : String(err), settled: true }) },
  )
  return () => ac.abort()
}

const NO_SIGNAL = new AbortController().signal

/**
 * Runs `run` for the current `key` (put everything it reads in the key). A local source answers in
 * the same render; a remote one in the background: the request of a stale key is aborted, and with
 * the same `keep` string the previous answer stays visible (`stale: true`) while the next one loads. A new
 * source of the same lineage (a live session's next document) keeps the previous answer of the same key or
 * `keep` too, so a refresh does not blank the view. Numbers that describe a scope take no `keep` (or a `keep`
 * naming what they describe, e.g. the statement id) so that another scope's are never shown as this one's.
 */
export function useSourceQuery<T>(source: DataSource, key: string, run: (signal: AbortSignal) => Maybe<T>, keep?: string): QueryState<T> {
  const runRef = useRef(run)
  runRef.current = run
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const local = useMemo(() => (source.remote ? undefined : { value: runRef.current(NO_SIGNAL) as T }), [source, key])
  const [st, setSt] = useState<QuerySlot<T>>({ source, key })
  useEffect(() => {
    if (!source.remote) return
    return startQuery(source, key, keep, (signal) => runRef.current(signal), setSt)
  }, [source, key, keep])
  if (local) return { data: local.value, loading: false, error: null, stale: false }
  return queryView(st, source, key, keep)
}
