// The cursor ledger (the Timeline's "by cursor"): every cursor life from its first call to its CLOSE, one lane per statement.
// A life is cut here, not taken from the document: a document cursor is one PARSING IN CURSOR section to the next on a cursor
// number, and a cursor the session keeps (the session cursor cache, PL/SQL) is closed and used again under one section many
// times. Per session (`sessionsOf`) and cursor number, over the calls in trace order: a life ends at a CLOSE; a new one also
// starts at a PARSE and when the statement on the number changes; XCTEND and cursor number 0 (the pseudo cursors of commit,
// rollback, LOB and RPC calls) belong to none.
// cursorLivesOf is the twin of analyze.CursorLivesOn (internal/analyze/cursorlives.go, /api/cursors/lives); the shared case
// web/src/lib/data/testdata/cursorlives-case.json keeps the two identical. The lanes and their marks (ledgerLanes,
// ledgerLayout) are computed here for both sources.
import type { TraceDoc } from './doc'
import { CallKind, type ID } from './types'
import type { Scope } from '../state/store'
import { sessionsOf } from './response'

/** One life of a cursor: the calls on one cursor number of a session from the first to the CLOSE. */
export interface CursorLife {
  stmt: ID
  /** the context of its first call */
  ctx: ID
  /** the cursor number (#n) */
  number: number
  /** the trace line of its first call */
  line: number
  /** tim − e of its first call, and tim of its CLOSE (of its last call when never closed) */
  start: number
  end: number
  /** 0 no PARSE call, 1 soft, 2 hard (the PARSE's mis > 0) */
  parse: number
  /** EXEC calls with mis > 0 (19c repeats the miss of a hard PARSE on the first EXEC) */
  execMiss: number
  execs: number
  fetches: number
  /** rows of its calls */
  r: number
  /** elapsed of the PARSE (its recursive SQL included), and of the other calls */
  parseUs: number
  us: number
  /** -1 never closed, else the CLOSE's type: 0 hard close, 1 put into the session cursor cache, 2 put there in place of another, 3 it was already there */
  close: number
}

/** The lives of one statement counted (all of them, whatever the row limit). */
export interface CursorStmtStat {
  stmt: ID
  lives: number
  /** lives without a PARSE call, with a PARSE that found the cursor, with one that missed */
  noParse: number
  soft: number
  hard: number
  /** EXEC calls with mis > 0 */
  execMiss: number
  /** lives by the type of their CLOSE (0 to 3), and those never closed */
  close: [number, number, number, number]
  open: number
  parseUs: number
  us: number
}

/** The answer of /api/cursors/lives. */
export interface CursorLives {
  /** lives in scope, and their calls */
  total: number
  calls: number
  /** `rows` holds only the first `limit` lives by start; the other fields are of all */
  partial: boolean
  /** the most EXEC calls of one life */
  maxExecs: number
  /** by statement id */
  stmts: CursorStmtStat[]
  /** by start, then context and line */
  rows: CursorLife[]
}

/** The lives a source returns at most (the server's default; its maximum is 200,000). */
export const LEDGER_LIMIT = 50000

const zeroStat = (stmt: ID): CursorStmtStat => ({ stmt, lives: 0, noParse: 0, soft: 0, hard: 0, execMiss: 0, close: [0, 0, 0, 0], open: 0, parseUs: 0, us: 0 })

function addLife(s: CursorStmtStat, l: CursorLife): void {
  s.lives++
  if (l.parse === 0) s.noParse++
  else if (l.parse === 1) s.soft++
  else s.hard++
  s.execMiss += l.execMiss
  if (l.close < 0) s.open++
  else s.close[l.close]++
  s.parseUs += l.parseUs
  s.us += l.us
}

const byStart = (a: CursorLife, b: CursorLife) => a.start - b.start || a.ctx - b.ctx || a.line - b.line

/**
 * The cursor lives in scope from the document's call columns: the lives whose first call is of one of the scope's contexts,
 * that overlap its window (`[start, end]`) and, with `stmt`, are that statement's. A life is cut from all the calls of its
 * session, so a scope never cuts one in two; the event filter is not applied. `rows` are the first `limit` by start.
 */
export function cursorLivesOf(doc: TraceDoc, scope: Pick<Scope, 'window' | 'contexts'>, o: { stmt?: ID; limit: number }): CursorLives {
  const out: CursorLives = { total: 0, calls: 0, partial: false, maxExecs: 0, stmts: [], rows: [] }
  const ctxs = scope.contexts
  if (ctxs && ctxs.size === 0) return out
  const c = doc.calls, w = scope.window
  const { of } = sessionsOf(doc)
  let sessions: Set<number> | null = null
  if (ctxs) { sessions = new Set(); for (const id of ctxs) if (id >= 0 && id < of.length) sessions.add(of[id]) }
  const stats = new Map<ID, CursorStmtStat>()
  const rows: CursorLife[] = []
  const done = (l: CursorLife, calls: number) => {
    if (ctxs && !ctxs.has(l.ctx)) return
    if (w && (l.start > w.endTim || l.end < w.startTim)) return
    if (o.stmt !== undefined && l.stmt !== o.stmt) return
    out.total++
    out.calls += calls
    if (l.execs > out.maxExecs) out.maxExecs = l.execs
    let s = stats.get(l.stmt)
    if (!s) stats.set(l.stmt, (s = zeroStat(l.stmt)))
    addLife(s, l)
    rows.push(l)
  }
  const open = new Map<string, { l: CursorLife; calls: number }>() // in order of first use
  for (let i = 0; i < c.n; i++) {
    if (c.flags[i] & 2) continue // XCTEND
    const cur = doc.cursors[c.cursor[i]]
    const ctx = c.ctx[i]
    if (!cur || !cur.number || ctx < 0 || ctx >= of.length) continue
    if (sessions && !sessions.has(of[ctx])) continue
    const k = `${of[ctx]}:${cur.number}`
    let o2 = open.get(k)
    if (!o2) open.set(k, (o2 = { l: null as unknown as CursorLife, calls: 0 }))
    const kind = c.kind[i], stmt = c.stmt[i]
    if (o2.calls > 0 && (kind === CallKind.parse || o2.l.stmt !== stmt)) { done(o2.l, o2.calls); o2.calls = 0 }
    if (o2.calls === 0) o2.l = { stmt, ctx, number: cur.number, line: c.line[i], start: c.tim[i] - c.e[i], end: 0, parse: 0, execMiss: 0, execs: 0, fetches: 0, r: 0, parseUs: 0, us: 0, close: -1 }
    const l = o2.l
    o2.calls++
    l.end = c.tim[i]
    l.r += c.r[i]
    if (kind === CallKind.parse) { l.parse = c.mis[i] > 0 ? 2 : 1; l.parseUs += c.e[i] }
    else {
      if (kind === CallKind.exec) { l.execs++; if (c.mis[i] > 0) l.execMiss++ }
      else if (kind === CallKind.fetch) l.fetches++
      l.us += c.e[i]
    }
    if (kind === CallKind.close) { l.close = Math.min(c.type[i], 3); done(l, o2.calls); o2.calls = 0 }
  }
  for (const o2 of open.values()) if (o2.calls > 0) done(o2.l, o2.calls)
  rows.sort(byStart)
  out.partial = rows.length > o.limit
  out.rows = out.partial ? rows.slice(0, o.limit) : rows
  out.stmts = [...stats.values()].sort((a, b) => a.stmt - b.stmt)
  return out
}

/** The statements' counts added up: the ledger's summary line. */
export function ledgerSum(stmts: readonly CursorStmtStat[]): CursorStmtStat {
  const t = zeroStat(-1)
  for (const s of stmts) {
    t.lives += s.lives; t.noParse += s.noParse; t.soft += s.soft; t.hard += s.hard; t.execMiss += s.execMiss; t.open += s.open
    for (let i = 0; i < 4; i++) t.close[i] += s.close[i]
    t.parseUs += s.parseUs; t.us += s.us
  }
  return t
}

// ---- lanes -----------------------------------------------------------------------

/** How the lanes are picked and ordered: the statements with the most lives or hard parses first, or (those with the most lives) by their first life. */
export type LedgerOrder = 'time' | 'lives' | 'hard'

export interface LedgerLane {
  /** `s<statement id>`, `rest` for the lane of the other statements */
  key: string
  /** the statement, -1 for the rest lane */
  stmt: ID
  /** the counts of all its lives in scope (exact; the rest lane: of its statements together) */
  stat: CursorStmtStat
  /** its lives among the rows, by start: what the lane draws */
  lives: CursorLife[]
  /** the rest lane: its statements, most lives first */
  members: CursorStmtStat[]
}

export interface Ledger {
  lanes: LedgerLane[]
  /** the statements past `max`, in one lane; null when every statement has its own */
  rest: LedgerLane | null
  /** the tim clock of the lives drawn (`FileEntry.clock`); the lives among the rows on other clocks, left out of the lanes, and their sessions */
  clock: number
  otherLives: number
  otherSessions: number
  /** the first start and the last end of the lives drawn (0, 0 when there are none) */
  from: number
  to: number
}

/**
 * One lane per statement for the `max` statements with the most lives (order `hard`: the most hard parses), the others in one
 * "rest" lane. Order `time` lists the lanes by their first life, the others by rank. The lanes' counts are the answer's exact
 * `stmts`; their lives are the answer's rows (the first by start when it is partial). With `clockOf` (a context's tim clock)
 * only the lives of one clock are drawn, since the tims of two clocks do not compare: the clock with the most sessions among
 * the rows (`sessionOf`: a context's session; absent, a context counts as one), the lowest clock on a tie, as `sessionLanes()`
 * chooses (docs/PLAN-VIEWS-2.md § 3). The lives and the sessions of the other clocks are counted, to be named on the figure.
 */
export function ledgerLanes(l: CursorLives, o: { max: number; order: LedgerOrder; clockOf?: (ctx: ID) => number; sessionOf?: (ctx: ID) => number }): Ledger {
  let clock = 0, otherLives = 0, otherSessions = 0
  let rows = l.rows
  if (o.clockOf) {
    const per = new Map<number, Set<number>>() // clock -> its sessions with a life among the rows
    for (const r of rows) {
      const k = o.clockOf(r.ctx)
      let ss = per.get(k)
      if (!ss) per.set(k, (ss = new Set()))
      ss.add(o.sessionOf ? o.sessionOf(r.ctx) : r.ctx)
    }
    let most = -1
    for (const [k, ss] of [...per].sort((a, b) => a[0] - b[0])) if (ss.size > most) { clock = k; most = ss.size }
    if (per.size > 1) {
      rows = rows.filter((r) => o.clockOf!(r.ctx) === clock)
      otherLives = l.rows.length - rows.length
      for (const [k, ss] of per) if (k !== clock) otherSessions += ss.size
    }
  }
  const lives = new Map<ID, CursorLife[]>()
  let from = 0, to = 0
  for (const r of rows) {
    let a = lives.get(r.stmt)
    if (!a) lives.set(r.stmt, (a = []))
    a.push(r)
    if (!from || r.start < from) from = r.start
    if (r.end > to) to = r.end
  }
  const firstOf = (s: CursorStmtStat) => lives.get(s.stmt)?.[0]?.start ?? Infinity
  const rank = o.order === 'hard'
    ? (a: CursorStmtStat, b: CursorStmtStat) => b.hard - a.hard || b.lives - a.lives || a.stmt - b.stmt
    : (a: CursorStmtStat, b: CursorStmtStat) => b.lives - a.lives || b.hard - a.hard || a.stmt - b.stmt
  const ranked = [...l.stmts].sort(rank)
  const own = ranked.slice(0, Math.max(0, o.max))
  if (o.order === 'time') own.sort((a, b) => firstOf(a) - firstOf(b) || a.stmt - b.stmt)
  const lanes = own.map((s): LedgerLane => ({ key: `s${s.stmt}`, stmt: s.stmt, stat: s, lives: lives.get(s.stmt) ?? [], members: [] }))
  const left = ranked.slice(own.length)
  let rest: LedgerLane | null = null
  if (left.length > 0) {
    const all: CursorLife[] = []
    for (const s of left) { const a = lives.get(s.stmt); if (a) for (const r of a) all.push(r) }
    rest = { key: 'rest', stmt: -1, stat: ledgerSum(left), lives: all.sort(byStart), members: left }
  }
  return { lanes, rest, clock, otherLives, otherSessions, from, to }
}

// ---- layout ----------------------------------------------------------------------

/** The least width of a mark, px: a start cap and an end cap side by side. */
export const LEDGER_GLYPH = 14
/** A life that starts within this many px of the mark before it joins that mark (a density cell). */
export const LEDGER_SLOT = 16
/** Sub-rows of a lane at most: lives that overlap in time (several sessions, several cursors of one statement) are stacked. */
export const LEDGER_ROWS = 3

/** A mark of a lane: one life, or (`n` > 1) a density cell of the lives that start within one slot. */
export interface LedgerMark {
  /** px from the axis start: the first life's start, and the mark's right edge (the last end, at least `x0 + LEDGER_GLYPH`) */
  x0: number
  x1: number
  /** the sub-row, 0 on top */
  row: number
  n: number
  /** its lives, by start */
  lives: CursorLife[]
  /** the tim range of its lives */
  from: number
  to: number
  /** lives by parse: none, soft, hard */
  parse: [number, number, number]
  execMiss: number
  /** lives by close type 0 to 3, and those never closed */
  close: [number, number, number, number]
  open: number
}

export interface LaneLayout {
  marks: LedgerMark[]
  /** sub-rows in use, at least 1 */
  rows: number
}

function markOf(l: CursorLife, x0: number, x1: number): LedgerMark {
  const m: LedgerMark = { x0, x1, row: 0, n: 0, lives: [], from: l.start, to: l.end, parse: [0, 0, 0], execMiss: 0, close: [0, 0, 0, 0], open: 0 }
  join(m, l, x1)
  return m
}

function join(m: LedgerMark, l: CursorLife, x1: number): void {
  m.n++
  m.lives.push(l)
  if (l.end > m.to) m.to = l.end
  if (x1 > m.x1) m.x1 = x1
  m.parse[l.parse]++
  m.execMiss += l.execMiss
  if (l.close < 0) m.open++
  else m.close[l.close]++
}

/**
 * The marks of each lane on an axis of `width` px over the tims `[from, to]`. A life is drawn from its start to its end, at least
 * `LEDGER_GLYPH` px wide so that its two caps stand side by side; a life that starts within `LEDGER_SLOT` px of the start of the
 * mark before it joins that mark, which then is a density cell (counts by parse and by close) as wide as its lives. So a lane has at most
 * `width / LEDGER_SLOT + 1` marks however many lives it holds, every life is in exactly one mark, and a cell splits as the
 * axis narrows. A mark that would overlap the one before it goes to the next sub-row (`LEDGER_ROWS` at most; past that it
 * shares the row that frees up first). Lives outside the axis are left out; one that crosses an edge is cut there, and a
 * short one at the end of the axis keeps its glyph on it.
 */
export function ledgerLayout(lanes: readonly LedgerLane[], o: { from: number; to: number; width: number }): LaneLayout[] {
  const span = o.to - o.from
  if (!(span > 0) || !(o.width > 0)) return lanes.map(() => ({ marks: [], rows: 1 }))
  const k = o.width / span
  const lo = -LEDGER_GLYPH, hi = o.width + LEDGER_GLYPH // a cap past an edge is not drawn
  return lanes.map((lane) => {
    const marks: LedgerMark[] = []
    const right: number[] = [] // per sub-row: the right edge of its last mark
    let last: LedgerMark | null = null
    for (const l of lane.lives) {
      if (l.end < o.from || l.start > o.to) continue
      const xe = (l.end - o.from) * k
      let x0 = Math.max(lo, (l.start - o.from) * k)
      if (xe <= o.width && x0 > o.width - LEDGER_GLYPH) x0 = Math.max(0, o.width - LEDGER_GLYPH) // it ends on the axis: its glyph stays on it too
      const x1 = Math.min(hi, Math.max(xe, x0 + LEDGER_GLYPH))
      if (last && x0 < last.x0 + LEDGER_SLOT) {
        join(last, l, Math.min(hi, xe)) // by its own end: a cell is as wide as its lives, so cells in a row do not overlap
        right[last.row] = Math.max(right[last.row], last.x1)
        continue
      }
      last = markOf(l, x0, x1)
      let row = right.findIndex((r) => r <= x0)
      if (row < 0) {
        if (right.length < LEDGER_ROWS) row = right.length
        else { row = 0; for (let i = 1; i < right.length; i++) if (right[i] < right[row]) row = i }
      }
      last.row = row
      right[row] = Math.max(right[row] ?? -Infinity, x1)
      marks.push(last)
    }
    return { marks, rows: Math.max(1, right.length) }
  })
}

/** The kind most of a mark's lives have: of `counts` the index with the most, the first on a tie; `extra` counts as index -1. */
export function topKind(counts: readonly number[], extra = 0): number {
  let top = -1, most = extra
  counts.forEach((n, i) => { if (n > most) { top = i; most = n } })
  return top
}

/** What a CLOSE of a type did with the cursor. */
export const closeTypeLabel = ['hard close', 'put into the session cursor cache', 'put into the session cursor cache in place of another', 'already in the session cursor cache']
/** What the PARSE of a life was. */
export const parseLabel = ['no PARSE call', 'soft parse', 'hard parse']

/**
 * How a life's parse reads in words, from what the trace recorded and no more: a life without a PARSE call is said to have
 * been executed without one only when it has an EXEC (a life can be a CLOSE alone: the cursor was opened before the trace).
 */
export function parseNote(l: Pick<CursorLife, 'parse' | 'execs'>): string {
  if (l.parse > 0) return parseLabel[l.parse]
  return l.execs > 0 ? 'no PARSE call in this life: the cursor was executed without one (it was still open or in the session cursor cache)' : 'no PARSE call in this life'
}

/**
 * The ledger's query key and its retention key (`useSourceQuery`'s `keep`). The key holds everything the answer depends on.
 * The retention key names the statement filter: while the answer for another window or selection loads, the previous one of
 * the same filter stays (flagged stale, the view dims it), but an answer for every statement is never shown under one
 * statement's filter, nor the reverse.
 */
export function ledgerQueryKeys(scopeKey: string, stmt: ID | null): { key: string; keep: string } {
  return { key: `ledger:${scopeKey}:${stmt ?? ''}`, keep: `ledger:${stmt ?? ''}` }
}
