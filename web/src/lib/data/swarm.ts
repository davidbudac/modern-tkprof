// The Swarm (views/Swarm.tsx): every execution of one statement as a dot on a log elapsed axis, coloured by what took most of
// its time. The answer of /api/exec/swarm and its twin over the fact columns, what the view derives from the rows (the largest
// component, the header's numbers, a range's sum) and the layout of the two figures.
//
// swarmOf is the twin of analyze.ExecSwarmOn (internal/analyze/execswarm.go): the same executions (an EXEC in scope and the
// FETCHes of its cursor and execNo that are; attached PX slaves left out; the event filter and the idle toggle do not apply),
// the same components (CPU, the in-call waits of its calls and of all their descendants per wait class), the same order (start,
// then the EXEC's place) and the same sample above the limit (every k-th by start and the slowest). The shared case
// web/src/lib/data/testdata/swarm-case.json keeps the two identical.
import { roleOfClass, roleOrder, type Role } from '../components/colors'
import type { TraceDoc } from './doc'
import { fmtDur } from './format'
import { logTicks, logX, type LogTick } from './logscale'
import { CallKind, NONE, type ID } from './types'
import type { Scope } from '../state/store'

/** Rows of one answer: above the limit every k-th execution by start is kept, and the slowest `SWARM_SLOWEST` all are (`analyze.DefaultSwarmRows`, `SwarmSlowest`). */
export const SWARM_LIMIT = 20000
export const SWARM_SLOWEST = 1000

/** One execution (`analyze.ExecSwarmRow`): an EXEC and its FETCHes, what the executions list shows, with its time taken apart. */
export interface ExecSwarmRow {
  /** trace line of the EXEC, in the file of `ctx` */
  line: number
  cursor: ID
  execNo: number
  ctx: ID
  startTim: number
  endTim: number
  e: number
  c: number
  r: number
  /** of the EXEC: above 0 it was parsed hard at execution */
  mis: number
  /** in-call wait µs of its calls and their descendants per wait class, in the order of `ExecSwarm.classes` */
  w: number[]
  /** the event with the most of that wait time, -1 without a wait */
  ev: ID
  evUs: number
}

/** `analyze.ExecSwarm`: the numbers beside `rows` are over all executions in scope, not only the returned ones. */
export interface ExecSwarm {
  total: number
  /** 1, or k when every k-th execution by start was kept (and the slowest `SWARM_SLOWEST`) */
  step: number
  /** the wait classes with time, by name: the columns of a row's `w` */
  classes: string[]
  /** by start */
  rows: ExecSwarmRow[]
  sumE: number
  minE: number
  maxE: number
  /** the mean of the two middle values, rounded down */
  medianE: number
  /** nearest rank */
  p95E: number
  /** the slowest 5 %, rounded up, and their elapsed */
  tailN: number
  tailE: number
  /** executions with 10^d ≤ e < 10^(d+1) µs at index d (index 0 also holds what is under 1 µs) */
  decades: number[]
}

/** The decade of an elapsed time: the largest d with 10^d ≤ us, 0 under 10 µs (`analyze.SwarmDecade`). */
export function swarmDecade(us: number): number {
  let d = 0
  for (let p = 10; us >= p && d < 18; p *= 10) d++
  return d
}

/** 10^d for a whole d ≥ 0, by multiplication (exact). */
function pow10(d: number): number {
  let p = 1
  for (let i = 0; i < d; i++) p *= 10
  return p
}

/** The wait class a pivot groups an event under (`analyze.ClassOf`). */
const classOf = (ev: { class: string; idle: boolean }): string => (ev.idle ? 'Idle' : ev.class || 'unknown')

/**
 * The executions of statement `stmt` in scope (window and contexts) taken apart: the twin of `analyze.ExecSwarmOn`. A child comes
 * before its parent in the call table, so the descendants with waits wait under their parent's index until it is reached.
 */
export function swarmOf(doc: TraceDoc, stmt: ID, scope: Pick<Scope, 'window' | 'contexts'>, opts: { limit?: number; slowest?: number } = {}): ExecSwarm {
  const limit = opts.limit && opts.limit > 0 ? opts.limit : SWARM_LIMIT
  const slowest = opts.slowest && opts.slowest > 0 ? opts.slowest : SWARM_SLOWEST
  const c = doc.calls, w = doc.waits
  const win = scope.window, ctxs = scope.contexts
  const pxChild = (ctx: ID) => { const x = doc.contexts[ctx]; return !!(x?.px && x.parent != null && x.parent >= 0) }
  type Exec = { row: ExecSwarmRow; exec: number; evs: Map<ID, number> | null }
  let xs: Exec[] = []
  const open = new Map<ID, number>() // cursor -> its latest execution; only that one can still get fetches
  const owner = new Map<number, number[]>() // call with in-call waits -> the executions it counts in
  const pending = new Map<number, number[]>() // parent call -> descendants with in-call waits
  const own = (call: number, i: number) => { const l = owner.get(call); if (!l) owner.set(call, [i]); else if (!l.includes(i)) l.push(i) }
  for (let i = 0; i < c.n; i++) {
    const desc = pending.get(i)
    if (desc) pending.delete(i)
    let at = -1
    if (c.stmt[i] === stmt && !pxChild(c.ctx[i]) && !(win && (c.tim[i] - c.e[i] > win.endTim || c.tim[i] < win.startTim)) && !(ctxs && !ctxs.has(c.ctx[i]))) {
      if (c.kind[i] === CallKind.exec) {
        at = xs.length
        xs.push({ exec: i, evs: null, row: { line: c.line[i], cursor: c.cursor[i], execNo: c.execNo[i], ctx: c.ctx[i], startTim: c.tim[i] - c.e[i], endTim: c.tim[i], e: c.e[i], c: c.c[i], r: c.r[i], mis: c.mis[i], w: [], ev: NONE, evUs: 0 } })
        open.set(c.cursor[i], at)
      } else if (c.kind[i] === CallKind.fetch) {
        const j = open.get(c.cursor[i])
        if (j !== undefined && xs[j].row.execNo === c.execNo[i]) {
          at = j
          const r = xs[j].row
          r.e += c.e[i]; r.c += c.c[i]; r.r += c.r[i]
          if (c.tim[i] > r.endTim) r.endTim = c.tim[i]
        }
      }
    }
    const waited = c.waitEla[i] > 0
    if (at >= 0) {
      if (waited) own(i, at)
      if (desc) for (const d of desc) own(d, at)
    }
    const parent = c.parent[i]
    if (parent >= 0 && (waited || desc?.length)) {
      const p = pending.get(parent) ?? []
      if (desc) for (const d of desc) p.push(d) // not push(...desc): a call with very many waited descendants passes the argument limit
      if (waited) p.push(i)
      pending.set(parent, p)
    }
  }
  if (owner.size > 0) {
    for (let i = 0; i < w.n; i++) {
      if (w.flags[i] & 1 || !(w.ela[i] > 0) || w.event[i] < 0 || w.event[i] >= doc.events.length) continue
      const of = owner.get(w.call[i])
      if (!of) continue
      for (const j of of) { const evs = (xs[j].evs ??= new Map()); evs.set(w.event[i], (evs.get(w.event[i]) ?? 0) + w.ela[i]) }
    }
  }

  const out: ExecSwarm = { total: xs.length, step: 1, classes: [], rows: [], sumE: 0, minE: 0, maxE: 0, medianE: 0, p95E: 0, tailN: 0, tailE: 0, decades: [] }
  const n = xs.length
  if (n === 0) return out
  const seen = new Set<string>()
  for (const x of xs) if (x.evs) for (const ev of x.evs.keys()) seen.add(classOf(doc.events[ev]))
  out.classes = [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const col = new Map(out.classes.map((name, k) => [name, k]))

  xs.sort((a, b) => a.row.startTim - b.row.startTim || a.exec - b.exec)
  const es = new Float64Array(n)
  xs.forEach((x, i) => {
    es[i] = x.row.e
    out.sumE += x.row.e
    const d = swarmDecade(x.row.e)
    while (out.decades.length <= d) out.decades.push(0)
    out.decades[d]++
  })
  es.sort()
  out.minE = es[0]; out.maxE = es[n - 1]
  out.medianE = n % 2 === 1 ? es[(n - 1) / 2] : Math.trunc((es[n / 2 - 1] + es[n / 2]) / 2) + 0 // Go's integer division: towards zero (and no -0)
  out.p95E = es[Math.ceil((95 * n) / 100) - 1]
  out.tailN = Math.ceil(n / 20)
  for (let i = n - out.tailN; i < n; i++) out.tailE += es[i]

  if (n > limit) {
    out.step = Math.ceil(n / limit)
    const keep = new Uint8Array(n)
    for (let i = 0; i < n; i += out.step) keep[i] = 1
    const slow = Array.from({ length: n }, (_, i) => i).sort((a, b) => xs[b].row.e - xs[a].row.e || a - b) // largest first; equal ones by start
    for (const i of slow.slice(0, slowest)) keep[i] = 1
    xs = xs.filter((_, i) => keep[i])
  }
  out.rows = xs.map((x) => {
    const r = x.row
    r.w = out.classes.map(() => 0)
    // the largest event, the lowest id of equals
    if (x.evs) for (const [ev, us] of [...x.evs].sort((a, b) => a[0] - b[0])) {
      r.w[col.get(classOf(doc.events[ev]))!] += us
      if (us > r.evUs) { r.ev = ev; r.evUs = us }
    }
    return r
  })
  return out
}

// ---- what the view derives from the rows ---------------------------------------

/** What is left of a row's elapsed after its CPU and waits: negative when the parts measure more than the whole. */
export function unaccounted(row: Pick<ExecSwarmRow, 'e' | 'c' | 'w'>): number {
  let left = row.e - row.c
  for (const v of row.w) left -= v
  return left
}

/** The rows whose CPU and waits measure more than their elapsed: their unaccounted time is negative, and kept so. */
export function swarmNegative(s: Pick<ExecSwarm, 'rows'>): number {
  let n = 0
  for (const r of s.rows) if (unaccounted(r) < 0) n++
  return n
}

/** A row's time per colour role, in `roleOrder` (the wait classes folded with `roleOfClass`; `unaccounted` may be negative). */
export function components(row: Pick<ExecSwarmRow, 'e' | 'c' | 'w'>, classes: readonly string[]): { role: Role; us: number }[] {
  const us = new Map<Role, number>([['cpu', row.c]])
  classes.forEach((cls, k) => { const role = roleOfClass(cls, false); us.set(role, (us.get(role) ?? 0) + (row.w[k] ?? 0)) })
  us.set('unaccounted', unaccounted(row))
  return roleOrder.filter((r) => us.has(r)).map((role) => ({ role, us: us.get(role)! }))
}

/**
 * The largest component of a row: CPU, each role's waits, or what is left when positive; the first of equals in `roleOrder`.
 * An execution with no time at all (e = 0) has none: it reads as unaccounted with 0 µs.
 */
export function dominant(row: Pick<ExecSwarmRow, 'e' | 'c' | 'w'>, classes: readonly string[]): { role: Role; us: number } {
  let best: { role: Role; us: number } = { role: 'unaccounted', us: 0 }
  for (const p of components(row, classes)) if (p.us > best.us) best = p
  return best
}

export interface SwarmStats {
  n: number
  sumE: number
  min: number
  median: number
  p95: number
  max: number
  /** the slowest 5 % (rounded up) and their share of the elapsed, 0 to 1 */
  tailN: number
  tailShare: number
  /** executions per decade of elapsed, from the first decade that has one: `fromUs` ≤ e < `toUs` (the first also holds what is under it) */
  decades: { fromUs: number; toUs: number; n: number }[]
}

/** The header's numbers: all over every execution in scope (the engine's, also when only a sample of the rows came). */
export function swarmStats(s: ExecSwarm): SwarmStats {
  const first = Math.max(0, s.decades.findIndex((n) => n > 0))
  return {
    n: s.total, sumE: s.sumE, min: s.minE, median: s.medianE, p95: s.p95E, max: s.maxE, tailN: s.tailN, tailShare: s.sumE > 0 ? s.tailE / s.sumE : 0,
    decades: s.decades.slice(first).map((n, k) => ({ fromUs: pow10(first + k), toUs: pow10(first + k + 1), n })),
  }
}

/** One legend entry: the executions whose largest component is `role`, and the event that is most often their largest wait (-1: none, or not a wait role). */
export interface SwarmRole { role: Role; n: number; event: ID; eventN: number }

/** The roles present among the rows with their execution counts, in `roleOrder`; `roles[i]` is row i's. */
export function swarmRoles(s: ExecSwarm, eventRole: (ev: ID) => Role): { roles: Role[]; legend: SwarmRole[] } {
  const roles = s.rows.map((r) => dominant(r, s.classes).role)
  const by = new Map<Role, { n: number; evs: Map<ID, number> }>()
  s.rows.forEach((r, i) => {
    const a = by.get(roles[i]) ?? { n: 0, evs: new Map() }
    a.n++
    if (r.ev >= 0 && eventRole(r.ev) === roles[i]) a.evs.set(r.ev, (a.evs.get(r.ev) ?? 0) + 1)
    by.set(roles[i], a)
  })
  const legend = roleOrder.filter((r) => by.has(r)).map((role): SwarmRole => {
    const a = by.get(role)!
    let event: ID = NONE, eventN = 0
    for (const [ev, n] of [...a.evs].sort((x, y) => x[0] - y[0])) if (n > eventN) { event = ev; eventN = n }
    return { role, n: a.n, event, eventN }
  })
  return { roles, legend }
}

/** The rows a range holds: their count, elapsed and share of the statement's elapsed (of the rows shown: a sample's range is a sample's). */
export interface SwarmRange { n: number; sumE: number; share: number }

/** The rows with `from` ≤ value < `to`, the value being the elapsed (`by` 'e') or the start (`by` 'time'); with `only`, of those rows (indexes: the plotted ones of Over time). */
export function swarmRange(s: ExecSwarm, by: 'e' | 'time', from: number, to: number, only?: ReadonlySet<number> | null): SwarmRange {
  let n = 0, sumE = 0
  s.rows.forEach((r, i) => { if (only && !only.has(i)) return; const v = by === 'e' ? r.e : r.startTim; if (v >= from && v < to) { n++; sumE += r.e } })
  return { n, sumE, share: s.sumE > 0 ? sumE / s.sumE : 0 }
}

// ---- the layout ------------------------------------------------------------------

/** The dot radii the distribution steps through, largest first, and the space a dot takes at each (its diameter and 1 px). */
export const SWARM_RADII = [3, 2, 1.5] as const
export const swarmPitch = (r: number): number => 2 * r + 1

/** The ends of the elapsed axis: whole decades around the rows, at least one decade, not under 1 µs. The slowest is under the end (its decade has a width: the counts under the axis are per decade). */
export function swarmAxis(s: Pick<ExecSwarm, 'minE' | 'maxE'>): { lo: number; hi: number } {
  const lo = pow10(swarmDecade(s.minE)) // the decade the counts under the axis start in
  let hi = lo * 10
  while (hi <= s.maxE) hi *= 10
  return { lo, hi }
}

/** The least distance between two counts written over the bars, px: nearer ones would run into each other. */
export const SWARM_COUNT_GAP = 34

export interface SwarmDot { /** index into `ExecSwarm.rows` */ i: number; x: number; y: number; r: number; role: Role }
/** A column with more dots than fit, drawn as one bar: its rows, and its role mix from the top in `roleOrder`. */
export interface SwarmBar { x: number; y: number; w: number; h: number; n: number; fromUs: number; toUs: number; parts: { role: Role; n: number }[] }
export interface SwarmTick extends LogTick { x: number }
export interface SwarmLayout {
  dots: SwarmDot[]
  /** the columns drawn as bars (only at the smallest radius) */
  overflow: SwarmBar[]
  /** the counts written over the bars: one per run of adjacent bars, their total at the run's middle; runs whose counts would be under `SWARM_COUNT_GAP` px apart share one */
  counts: { x: number; n: number }[]
  /** of the stack; the centre line is at half of it */
  height: number
  r: number
  lo: number
  hi: number
  ticks: SwarmTick[]
}

/**
 * The distribution: x is the elapsed on a log axis snapped to columns one dot wide, the dots of a column stacked about the
 * centre line in start order (the first on top). Deterministic, no simulation. The radius is the largest of `SWARM_RADII`
 * (not above `o.r`) at which every column fits in `maxHeight`; when none does, the smallest is used and a column that does
 * not fit becomes a bar of the full height with its count (its rows are not dots: Σ dots + Σ bar counts = rows).
 */
export function swarmLayout(s: ExecSwarm, o: { width: number; maxHeight: number; r?: number }, roles?: readonly Role[]): SwarmLayout {
  const { lo, hi } = swarmAxis(s)
  const ticks = logTicks(lo, hi).map((t) => ({ ...t, x: logX(t.us, lo, hi, o.width) }))
  const roleOf = roles ?? s.rows.map((r) => dominant(r, s.classes).role)
  const radii = SWARM_RADII.filter((r) => r <= (o.r ?? SWARM_RADII[0]))
  if (!radii.length) radii.push(SWARM_RADII[SWARM_RADII.length - 1])
  let cols: number[][] = [], r: number = radii[0], pitch = swarmPitch(r), cap = 1
  for (const cand of radii) {
    r = cand; pitch = swarmPitch(r)
    const ncol = Math.max(1, Math.floor(o.width / pitch))
    cap = Math.max(1, Math.floor(o.maxHeight / pitch))
    cols = Array.from({ length: ncol }, () => [])
    s.rows.forEach((row, i) => cols[Math.min(ncol - 1, Math.floor(logX(row.e, lo, hi, o.width) / pitch))].push(i))
    if (cols.every((c) => c.length <= cap)) break
  }
  const tallest = cols.reduce((m, c) => Math.max(m, Math.min(cap, c.length)), 1)
  const height = tallest * pitch
  const mid = height / 2
  const dots: SwarmDot[] = [], overflow: SwarmBar[] = [], counts: { x: number; n: number }[] = []
  // the µs a column holds: the inverse of logX at its edges
  const usAt = (x: number) => lo * (hi / lo) ** (x / o.width)
  type Run = { from: number; to: number; n: number }
  const runs: Run[] = []
  let run: Run | null = null
  const endRun = () => { if (run) runs.push(run); run = null }
  cols.forEach((ids, k) => {
    const x = (k + 0.5) * pitch
    if (ids.length <= cap) {
      endRun()
      ids.forEach((i, j) => dots.push({ i, x, y: mid + (j - (ids.length - 1) / 2) * pitch, r, role: roleOf[i] }))
      return
    }
    const n = new Map<Role, number>()
    for (const i of ids) n.set(roleOf[i], (n.get(roleOf[i]) ?? 0) + 1)
    overflow.push({ x, y: 0, w: pitch - 1, h: height, n: ids.length, fromUs: k === 0 ? 0 : usAt(k * pitch), toUs: k === cols.length - 1 ? Infinity : usAt((k + 1) * pitch),
      parts: roleOrder.filter((role) => n.has(role)).map((role) => ({ role, n: n.get(role)! })) })
    if (run) { run.to = k; run.n += ids.length } else run = { from: k, to: k, n: ids.length }
  })
  endRun()
  const centre = (a: Run) => ((a.from + a.to + 1) / 2) * pitch
  const merged: Run[] = []
  for (const a of runs) {
    const prev = merged[merged.length - 1]
    if (prev && centre(a) - centre(prev) < SWARM_COUNT_GAP) { prev.to = a.to; prev.n += a.n } else merged.push({ ...a })
  }
  for (const a of merged) counts.push({ x: centre(a), n: a.n })
  return { dots, overflow, counts, height, r, lo, hi, ticks }
}

/** The dot under a point (within `slop` px of its edge), the nearest of several; -1 when none. Returns the index into `dots`. */
export function hitDot(dots: readonly SwarmDot[], x: number, y: number, slop = 2): number {
  let best = -1, bestD = Infinity
  for (let k = 0; k < dots.length; k++) {
    const d = dots[k], dx = d.x - x, dy = d.y - y, dist = dx * dx + dy * dy
    if (dist <= (d.r + slop) ** 2 && dist < bestD) { best = k; bestD = dist }
  }
  return best
}

export interface SwarmTimeLayout {
  dots: SwarmDot[]
  /** the y axis: elapsed, log, the fastest at the bottom */
  ticks: (LogTick & { y: number })[]
  lo: number
  hi: number
  /** the time axis as drawn */
  base: number
  span: number
  /** the tim clock drawn (`FileEntry.clock`) and the rows on other clocks, left out */
  clock: number
  otherClocks: number
  /** the rows drawn (indexes): what a range and the arrow keys are about */
  plotted: Set<number>
}

/**
 * Over time: x is the start on the time axis `[base, base + span]` (the rows' own extent when one starts outside it), y the
 * elapsed on the log axis turned vertical. Tims of two files compare only on one clock: the clock with the most sessions among
 * the rows is drawn (as `sessionLanes`; the lowest number of equals), the rows of the others are counted in `otherClocks`.
 * `sessionOf` is a context's session (`sessionsOf`); without it every context is one.
 */
export function swarmTimeLayout(s: ExecSwarm, o: { width: number; height: number; r: number; base: number; span: number }, clockOf: (ctx: ID) => number, roles?: readonly Role[], sessionOf: (ctx: ID) => number = (ctx) => ctx): SwarmTimeLayout {
  const { lo, hi } = swarmAxis(s)
  const roleOf = roles ?? s.rows.map((r) => dominant(r, s.classes).role)
  const per = new Map<number, Set<number>>()
  for (const r of s.rows) { const c = clockOf(r.ctx); let ss = per.get(c); if (!ss) per.set(c, (ss = new Set())); ss.add(sessionOf(r.ctx)) }
  let clock = 0, most = -1
  for (const [c, ss] of [...per].sort((a, b) => a[0] - b[0])) if (ss.size > most) { clock = c; most = ss.size }
  let first = Infinity, last = -Infinity
  for (const r of s.rows) if (clockOf(r.ctx) === clock) { first = Math.min(first, r.startTim); last = Math.max(last, r.startTim) }
  // the scope's axis when the rows start on it, else their own extent (a file of another clock than the axis's)
  const inside = o.span > 0 && first >= o.base && last <= o.base + o.span
  const from = inside || first > last ? o.base : first
  const span = Math.max(1, inside || first > last ? o.span : last - first)
  const dots: SwarmDot[] = [], plotted = new Set<number>()
  s.rows.forEach((r, i) => {
    if (clockOf(r.ctx) !== clock) return
    plotted.add(i)
    dots.push({ i, x: ((r.startTim - from) / span) * o.width, y: o.height - logX(r.e, lo, hi, o.height), r: o.r, role: roleOf[i] })
  })
  return { dots, ticks: logTicks(lo, hi).map((t) => ({ ...t, y: o.height - logX(t.us, lo, hi, o.height) })), lo, hi, base: from, span, clock, otherClocks: s.rows.length - dots.length, plotted }
}

/** "1 in k shown, the slowest 1,000 all shown" for a sampled answer, '' for a whole one. */
export function sampleNote(s: Pick<ExecSwarm, 'step' | 'total' | 'rows'>): string {
  return s.step > 1 ? `1 in ${s.step} shown, the slowest ${Math.min(SWARM_SLOWEST, s.total).toLocaleString('en-US')} all shown` : ''
}

/** What the counts made of the rows are about when only a sample of the executions came: "of the 21,000 drawn"; '' for a whole answer. */
export function drawnNote(s: Pick<ExecSwarm, 'step' | 'rows'>): string {
  return s.step > 1 ? `of the ${s.rows.length.toLocaleString('en-US')} drawn` : ''
}

/** Where row `i` is on the distribution's axis when it has no dot (a row of a bar): the middle of its column. Null for an index the rows do not have (one kept from an answer with more rows). */
export function swarmColumnX(s: Pick<ExecSwarm, 'rows'>, l: Pick<SwarmLayout, 'r' | 'lo' | 'hi'>, width: number, i: number): number | null {
  const row = s.rows[i]
  if (!row) return null
  const pitch = swarmPitch(l.r)
  const col = Math.min(Math.max(0, Math.floor(width / pitch) - 1), Math.floor(logX(row.e, l.lo, l.hi, width) / pitch))
  return (col + 0.5) * pitch
}

/**
 * Shift-click on `key` with `picked` already picked and `open` the open execution: the keys to toggle, in order. The first
 * shift-click takes the open execution along as A (click one, shift-click a second: the two are compared).
 */
export function swarmPicks(picked: readonly string[], open: string | null, key: string): string[] {
  return picked.length === 0 && open !== null && open !== key ? [open, key] : [key]
}

/**
 * The µs to add to a tim of clock `clock` for its wall-clock time: of the first file on that clock that knows its wall time
 * (a set's files on another clock have another offset than the document's); `fallback` when none does, 0 = unknown.
 */
export function clockWallOffset(files: readonly { clock?: number; firstTim: number; firstWallUs: number }[], clock: number, fallback = 0): number {
  for (const f of files) if ((f.clock ?? 0) === clock && f.firstWallUs > 0) return f.firstWallUs - f.firstTim
  return fallback
}

/** A decade's label under the axis: "10 µs to 100 µs". */
export const decadeLabel = (d: { fromUs: number; toUs: number }): string => `${fmtDur(d.fromUs).replace(/\.0+(?= )/, '')} to ${fmtDur(d.toUs).replace(/\.0+(?= )/, '')}`

// ---- pixels back to values (the brush and the keys) ---------------------------------

/** The elapsed at `x` of the distribution's axis (the inverse of `logX`): 0 at its start and Infinity at its end, so a range dragged to an edge holds what is clamped there. */
export function swarmUsAt(x: number, lo: number, hi: number, width: number): number {
  if (!(x > 0) || !(width > 0)) return 0
  if (x >= width) return Infinity
  return lo * (hi / lo) ** (x / width)
}

/** The tim at `x` of the time axis `[base, base + span]`; -Infinity at its start and Infinity at its end. */
export function swarmTimAt(x: number, base: number, span: number, width: number): number {
  if (!(x > 0) || !(width > 0)) return -Infinity
  if (x >= width) return Infinity
  return base + (x / width) * span
}

/** The range a drag from `x0` to `x1` selects (either order): `from` ≤ value < `to` in µs of elapsed or in tim. */
export function swarmBrush(by: 'e' | 'time', a: { lo: number; hi: number; base: number; span: number }, width: number, x0: number, x1: number): { from: number; to: number } {
  const l = Math.min(x0, x1), r = Math.max(x0, x1)
  return by === 'e' ? { from: swarmUsAt(l, a.lo, a.hi, width), to: swarmUsAt(r, a.lo, a.hi, width) } : { from: swarmTimAt(l, a.base, a.span, width), to: swarmTimAt(r, a.base, a.span, width) }
}

/** Where a range's ends are on the axis, in px (the inverse of `swarmBrush`). */
export function swarmBrushPx(by: 'e' | 'time', a: { lo: number; hi: number; base: number; span: number }, width: number, range: { from: number; to: number }): { x0: number; x1: number } {
  const px = (v: number) => {
    if (v === Infinity) return width
    if (by === 'e') return logX(v, a.lo, a.hi, width)
    return v === -Infinity || !(a.span > 0) ? 0 : Math.max(0, Math.min(width, ((v - a.base) / a.span) * width))
  }
  return { x0: px(range.from), x1: px(range.to) }
}

/** The rows in the order the arrow keys walk them: by elapsed (`by` 'e') or by start, ties in row order; with `only`, those rows. Indexes into `rows`. */
export function swarmOrder(s: Pick<ExecSwarm, 'rows'>, by: 'e' | 'time', only?: ReadonlySet<number> | null): number[] {
  const v = (i: number) => (by === 'e' ? s.rows[i].e : s.rows[i].startTim)
  return s.rows.map((_, i) => i).filter((i) => !only || only.has(i)).sort((a, b) => v(a) - v(b) || a - b)
}
