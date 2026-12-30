// The lock queues (the Timeline's "by lock"): the enqueue waits of a scope, grouped by the locked resource they name, and the
// layout of the table's strips and of one queue's staircase.
//
// lockWaitsOf is the twin of analyze.LockWaitsOn (internal/analyze/lockwaits.go): same classification (an enqueue wait is a wait
// whose event's first parameter is named `name|mode`), same decode of that parameter, same scope rule (a wait is in the window when
// [tim-ela, tim] overlaps it), same order (by start, then as in the trace) and, above the limit, the same longest rows. The shared
// case web/src/lib/data/testdata/lockwaits-case.json keeps the two identical. The grouping into resources and queues is done here
// for both sources.
//
// What the trace records is who waited, for which resource, from when to when. It does not record who held the lock: nothing here
// names a holder (docs/DESIGN.md § Lock queues).
import { eventKeep } from './eventkeep'
import type { TraceDoc } from './doc'
import type { Event, ID, Transaction } from './types'
import type { Scope } from '../state/store'
import { sessionsOf } from './response'
import { DEFAULT_NAME_OPTS, objInfo, objText } from './objnames'

/** One enqueue wait (`analyze.LockWait`): where it is in the trace, when, and the lock its parameters name. */
export interface LockWait {
  line: number
  ctx: ID
  /** -1 none */
  stmt: ID
  /** -1 none */
  call: ID
  /** the wait's end */
  tim: number
  ela: number
  event: ID
  /** the lock type: TX, TM, … */
  type: string
  /** the mode asked for: 1 null … 6 exclusive */
  mode: number
  /** p2 */
  id1: number
  /** p3 */
  id2: number
  /** obj# of the WAIT line, -1 none */
  obj: number
}

/** The answer of `api/locks/waits` (`analyze.LockWaits`). */
export interface LockWaits {
  /** enqueue waits in scope */
  total: number
  /** their time, over all of them */
  us: number
  /** more than the limit matched: `rows` are then the longest ones */
  partial: boolean
  /** by start (tim − ela), then in trace order */
  rows: LockWait[]
}

/** Rows a view asks for (the engine's default; its most is 200,000). */
export const LOCK_WAIT_ROWS = 20000

/** The event is an enqueue wait: its first parameter is the lock's name and mode (twin of `analyze.IsEnqueue`; data-driven on the parameter name). */
export const isEnqueue = (ev: Pick<Event, 'p1Name'> | undefined): boolean => ev?.p1Name === 'name|mode'

const mod = (x: number, m: number) => ((x % m) + m) % m

/**
 * The lock type and the mode asked for of a `name|mode` parameter (twin of `analyze.EnqueueOf`): the type is its two high bytes
 * as characters, the mode its low 16 bits; a type that is not two printable characters reads as the hex of the two bytes. By
 * division, not `>>`: p1 can exceed 2³¹, where JavaScript's shift is signed.
 */
export function enqueueOf(p1: number): { type: string; mode: number } {
  const hi = mod(Math.floor(p1 / 65536), 65536)
  const a = Math.floor(hi / 256), b = hi % 256
  const ok = (c: number) => c > 0x20 && c < 0x7f
  return { type: ok(a) && ok(b) ? String.fromCharCode(a, b) : `0x${hi.toString(16).padStart(4, '0')}`, mode: mod(p1, 65536) }
}

const MODES = ['', 'null', 'row share', 'row exclusive', 'share', 'share row exclusive', 'exclusive']

/** A lock mode's name: 1 null, 2 row share, 3 row exclusive, 4 share, 5 share row exclusive, 6 exclusive; else `mode N`. */
export const lockModeName = (mode: number): string => MODES[mode] || `mode ${mode}`

/**
 * The enqueue waits of the scope from the document's fact columns (the twin of `analyze.LockWaitsOn`): `total` and `us` over every
 * match; above `limit` the longest (of equal ones the earlier in the trace); rows by start, then in trace order.
 */
export function lockWaitsOf(doc: TraceDoc, scope: Pick<Scope, 'window' | 'contexts' | 'events' | 'includeIdle'>, limit: number): LockWaits {
  const w = doc.waits
  const enq = doc.events.map(isEnqueue)
  const win = scope.window, ctxs = scope.contexts
  const keep = scope.events && eventKeep(doc, scope.events)
  const out: LockWaits = { total: 0, us: 0, partial: false, rows: [] }
  const max = Math.max(1, Math.floor(limit) || 1)
  // at most `max` wait ids are held, as on the server: a min-heap whose root is the first to go (the shortest; of equal ones the later)
  const ids: number[] = []
  const worse = (a: number, b: number) => w.ela[a] < w.ela[b] || (w.ela[a] === w.ela[b] && a > b)
  const down = (k: number) => {
    for (;;) {
      let m = k
      const l = 2 * k + 1, r = l + 1
      if (l < ids.length && worse(ids[l], ids[m])) m = l
      if (r < ids.length && worse(ids[r], ids[m])) m = r
      if (m === k) return
      const t = ids[k]; ids[k] = ids[m]; ids[m] = t
      k = m
    }
  }
  for (let i = 0; i < w.n; i++) {
    const ev = w.event[i]
    if (ev < 0 || ev >= enq.length || !enq[ev]) continue
    if (!scope.includeIdle && w.flags[i] & 2) continue
    if (win && (w.tim[i] - w.ela[i] > win.endTim || w.tim[i] < win.startTim)) continue
    if (ctxs && !ctxs.has(w.ctx[i])) continue
    if (keep && !keep.wait(i)) continue
    out.total++
    out.us += w.ela[i]
    if (ids.length < max) {
      ids.push(i)
      if (ids.length === max) for (let k = (max >> 1) - 1; k >= 0; k--) down(k) // full: from here on it is a heap
    } else if (worse(ids[0], i)) { ids[0] = i; down(0) }
  }
  out.partial = out.total > max
  ids.sort((a, b) => w.tim[a] - w.ela[a] - (w.tim[b] - w.ela[b]) || a - b)
  out.rows = ids.map((i) => {
    const { type, mode } = enqueueOf(w.p1[i])
    return { line: w.line[i], ctx: w.ctx[i], stmt: w.stmt[i], call: w.call[i], tim: w.tim[i], ela: w.ela[i], event: w.event[i], type, mode, id1: w.p2[i], id2: w.p3[i], obj: w.obj[i] }
  })
  return out
}

// ---- resources ---------------------------------------------------------------------------------------------------------------

/** Waits of one resource that overlap in time, directly or through others: one episode of waiting for it. */
export interface LockGroup {
  /** its waits are `waits[first, first + n)` of the resource (by start) */
  first: number
  n: number
  from: number
  to: number
  /** distinct sessions */
  sessions: number
  us: number
  /** last release − first release, -1 when one session waited (nothing drains) */
  drainUs: number
  /** released in arrival order (null when one session waited) */
  inOrder: boolean | null
}

/** A locked resource: a lock type and its two ids, with the waits for it. */
export interface LockResource {
  /** `type:id1:id2` */
  key: string
  /** `TX usn.slot.wrap`, `TM <object>`, else `TYPE id1.id2` */
  label: string
  type: string
  id1: number
  id2: number
  /** TM: the object it locks (id1); else the obj# its wait lines name (the first that names one), -1 none */
  obj: number
  /** by start, then as in the trace */
  waits: LockWait[]
  /** distinct sessions that waited */
  sessions: number
  us: number
  from: number
  to: number
  /** the longest single wait */
  longest: number
  /** most sessions waiting at once (two waits of one session that overlap count once) */
  depth: number
  /** last release − first release of the final group, -1 for one waiter */
  drainUs: number
  /** released in arrival order, in the final group (null for one waiter) */
  inOrder: boolean | null
  /** the modes asked for, ascending */
  modes: number[]
  /** the episodes of waiting, by time; the last is the final group */
  groups: LockGroup[]
  /** two or more sessions waited at once: a queue */
  queue: boolean
}

export interface LockResources {
  /** the tim clock of the resources (`FileEntry.clock`): tims of other clocks do not compare with these */
  clock: number
  /** enqueue waits on other tim clocks, left out */
  otherClocks: number
  /** distinct sessions that waited, over all resources */
  sessions: number
  /** by total wait, most first */
  resources: LockResource[]
}

/** A resource's label: `TX usn.slot.wrap` (undo segment, slot, sequence), `TM <object>` (and its partition), else `TYPE id1.id2`. */
export function lockLabel(type: string, id1: number, id2: number, objName?: (obj: number) => string): string {
  if (type === 'TX') return `TX ${Math.floor(id1 / 65536)}.${mod(id1, 65536)}.${id2}`
  if (type === 'TM') return `TM ${objName ? objName(id1) : `obj# ${id1}`}${id2 ? ` part ${id2}` : ''}`
  return `${type} ${id1}.${id2}`
}

/** What p2 and p3 of a lock type are, for the tooltips: TX and TM are known, the rest read the event's parameter names. */
export function lockIdNames(type: string, ev: Pick<Event, 'p2Name' | 'p3Name'> | undefined): [string, string] {
  if (type === 'TX') return ['usn<<16 | slot', 'sequence']
  if (type === 'TM') return ['object #', 'table/partition']
  return [ev?.p2Name || 'p2', ev?.p3Name || 'p3']
}

/**
 * The waits grouped by resource (type, id1, id2), most total wait first. Only the waits on one tim clock: the clock with the
 * most of them, the lowest on a tie; `otherClocks` counts the rest. A session is a process of the set (`sessionsOf`).
 */
export function lockResources(w: Pick<LockWaits, 'rows'>, doc: TraceDoc): LockResources {
  const files = doc.file.files ?? []
  const clockOf = (ctx: ID) => files[doc.fileOfCtx(ctx)]?.clock ?? 0
  const perClock = new Map<number, number>()
  for (const r of w.rows) { const c = clockOf(r.ctx); perClock.set(c, (perClock.get(c) ?? 0) + 1) }
  let clock = 0, most = -1
  for (const [c, n] of [...perClock].sort((a, b) => a[0] - b[0])) if (n > most) { clock = c; most = n }
  const { of } = sessionsOf(doc)
  const objName = (obj: number) => objText(objInfo(doc, obj), DEFAULT_NAME_OPTS)
  const byKey = new Map<string, LockResource>()
  let on = 0
  for (const r of w.rows) {
    if (clockOf(r.ctx) !== clock) continue
    on++
    const key = `${r.type}:${r.id1}:${r.id2}`
    let res = byKey.get(key)
    if (!res) {
      res = { key, label: lockLabel(r.type, r.id1, r.id2, objName), type: r.type, id1: r.id1, id2: r.id2, obj: r.type === 'TM' ? r.id1 : -1, waits: [],
        sessions: 0, us: 0, from: Infinity, to: -Infinity, longest: 0, depth: 0, drainUs: -1, inOrder: null, modes: [], groups: [], queue: false }
      byKey.set(key, res)
    }
    res.waits.push(r) // rows come by start
    if (res.obj < 0 && r.obj > 0) res.obj = r.obj
  }
  const resources = [...byKey.values()]
  const waiting = new Set<number>()
  for (const res of resources) {
    const ws = res.waits
    const sess = new Set<number>(), modes = new Set<number>()
    for (const x of ws) {
      sess.add(of[x.ctx]); modes.add(x.mode); waiting.add(of[x.ctx])
      res.us += x.ela
      res.from = Math.min(res.from, x.tim - x.ela); res.to = Math.max(res.to, x.tim)
      res.longest = Math.max(res.longest, x.ela)
    }
    res.sessions = sess.size
    res.modes = [...modes].sort((a, b) => a - b)
    res.depth = depthOf(ws, of)
    res.groups = groupsOf(ws, of)
    const last = res.groups[res.groups.length - 1]
    res.drainUs = last.drainUs; res.inOrder = last.inOrder
    res.queue = res.depth >= 2
  }
  resources.sort((a, b) => b.us - a.us || a.from - b.from || (a.key < b.key ? -1 : 1))
  return { clock, otherClocks: w.rows.length - on, sessions: waiting.size, resources }
}

/** The most sessions waiting at once (a wait that ends when another starts is closed first). */
function depthOf(ws: readonly LockWait[], of: Int32Array): number {
  const byEnd = ws.map((_, i) => i).sort((a, b) => ws[a].tim - ws[b].tim)
  const open = new Map<number, number>() // session → its waits open
  let depth = 0, e = 0
  for (const x of ws) { // by start
    for (; e < byEnd.length && ws[byEnd[e]].tim <= x.tim - x.ela; e++) {
      const s = of[ws[byEnd[e]].ctx], n = (open.get(s) ?? 0) - 1
      if (n > 0) open.set(s, n); else open.delete(s)
    }
    const s = of[x.ctx]
    open.set(s, (open.get(s) ?? 0) + 1)
    depth = Math.max(depth, open.size)
  }
  return depth
}

/** The waits (by start) cut into groups: a new one starts where a wait begins at or after the end of all before it. */
function groupsOf(ws: readonly LockWait[], of: Int32Array): LockGroup[] {
  const out: LockGroup[] = []
  let first = 0, end = -Infinity
  const close = (to: number) => {
    const g = ws.slice(first, to)
    const ends = g.map((x) => x.tim)
    const sorted = [...ends].sort((a, b) => a - b)
    const sessions = new Set(g.map((x) => of[x.ctx])).size
    out.push({
      first, n: g.length, from: g[0].tim - g[0].ela, to: sorted[sorted.length - 1], sessions,
      us: g.reduce((s, x) => s + x.ela, 0),
      drainUs: sessions > 1 ? sorted[sorted.length - 1] - sorted[0] : -1,
      inOrder: sessions > 1 ? ends.every((t, i) => i === 0 || t >= ends[i - 1]) : null,
    })
  }
  ws.forEach((x, i) => {
    if (i > 0 && x.tim - x.ela >= end) { close(i); first = i }
    end = Math.max(end, x.tim)
  })
  if (ws.length > 0) close(ws.length)
  return out
}

// ---- the table's strips ------------------------------------------------------------------------------------------------------

/** One bar of a strip, px: a wait, or several of one lane that fall on the same pixels. */
export interface StripBar { x: number; w: number; y: number; h: number; n: number; mode: number }

/** `lanes`: the waits open at once at most; `rows`: the lanes drawn (fewer when they would not fit the height: lanes then share a row). */
export interface StripRow { key: string; bars: StripBar[]; lanes: number; rows: number }

/** The least a bar is wide and high, px: a wait of microseconds on an axis of minutes is still seen. */
export const MIN_BAR_W = 2
const MIN_BAR_H = 1.5
const MAX_BAR_H = 5

/**
 * One strip per resource on the shared axis `[from, to]`, `width` px wide and `rowH` high: a bar per wait from its start to its
 * end, stacked by arrival (a wait takes the first free lane from the top, so a queue reads as a staircase that ends together), clipped to
 * the axis. Every bar lies inside the strip: more lanes than fit `rowH` at the least bar height share rows (lane k of n is drawn in
 * row ⌊k · rows / n⌋). Bars of one row that would start on the pixels of the one before them are merged (`n` waits), so a strip never
 * holds more bars than rows × pixels. Waits outside the axis get no bar.
 */
export function queueLayout(resources: readonly Pick<LockResource, 'key' | 'waits'>[], o: { from: number; to: number; width: number; rowH: number }): StripRow[] {
  const span = o.to - o.from
  return resources.map((r) => {
    const free: number[] = [] // per lane: the tim it is free from
    const laneOf = r.waits.map((x) => {
      const s = x.tim - x.ela
      let lane = free.findIndex((t) => t <= s)
      if (lane < 0) lane = free.length
      free[lane] = x.tim
      return lane
    })
    const lanes = Math.max(1, free.length)
    const room = Math.max(1, o.rowH - 2)
    const rows = Math.min(lanes, Math.max(1, Math.floor(room / MIN_BAR_H)))
    const h = Math.min(MAX_BAR_H, room / rows)
    const top = (o.rowH - rows * h) / 2
    const last: (StripBar | undefined)[] = []
    const bars: StripBar[] = []
    if (!(span > 0) || !(o.width > 0)) return { key: r.key, bars, lanes, rows }
    for (let i = 0; i < r.waits.length; i++) {
      const x = r.waits[i], s = x.tim - x.ela
      const lane = Math.floor((laneOf[i] * rows) / lanes)
      if (x.tim < o.from || s > o.to) continue
      const x0 = ((Math.max(s, o.from) - o.from) / span) * o.width
      const x1 = ((Math.min(x.tim, o.to) - o.from) / span) * o.width
      const prev = last[lane]
      if (prev && x0 < prev.x + prev.w + 0.5 && prev.mode === x.mode) { // on the pixels of the bar before it
        prev.w = Math.max(prev.w, Math.max(x1 - prev.x, MIN_BAR_W))
        prev.n++
        continue
      }
      const bar: StripBar = { x: Math.min(x0, o.width - MIN_BAR_W), w: Math.max(x1 - x0, MIN_BAR_W), y: top + lane * h, h: Math.max(1, h - (h >= 3 ? 1 : 0)), n: 1, mode: x.mode }
      bars.push(bar)
      last[lane] = bar
    }
    return { key: r.key, bars, lanes, rows }
  })
}

// ---- one queue's staircase ---------------------------------------------------------------------------------------------------

/** One waiter of a staircase: its bar on the queue's axis (`x0`, `x1`) and on the release axis (`z0`, `z1`), all 0 to 1. */
export interface StairBar {
  wait: LockWait
  /** the session (`sessionsOf`) */
  session: number
  x0: number
  x1: number
  /** null: the wait ends before the release axis or starts after it */
  z0: number | null
  z1: number | null
  /** µs since the release before it, in time order (-1 for the first release) */
  gapUs: number
}

/** A commit or rollback of a session that does not wait in the group: a candidate for what released it, no more. */
export interface StairTick {
  tim: number
  ctx: ID
  session: number
  rollback: boolean
  line: number
  /** µs from the first release of the group to it: negative before the release, where a candidate lies */
  fromFirstUs: number
  /** on the queue's axis, 0 to 1 (null: outside it) */
  x: number | null
  /** on the release axis, 0 to 1 (null: outside it) */
  z: number | null
  /** the tick's session is written beside it on the release axis: the first, then those at least `TICK_LABEL_GAP` of the axis after the last written */
  label: boolean
}

export interface Staircase {
  /** the queue's axis: the first arrival to the last release */
  from: number
  to: number
  /** the release axis: from a little before the first release to a little after the last */
  zFrom: number
  zTo: number
  /** the first release of the group (tim): what the candidate ticks are read against */
  release0: number
  /** by arrival; at most `max` (the first to arrive) */
  bars: StairBar[]
  /** waits of the group in all */
  n: number
  /** first arrival to last arrival */
  arrivalsUs: number
  /** last release − first release, -1 when one session waited */
  drainUs: number
  inOrder: boolean | null
  /** the commits and rollbacks of the other sessions on either axis, by time; at most `MAX_STAIR_TICKS` */
  ticks: StairTick[]
  /** of them, how many were found (the kept ones are those nearest a release, the last before the first release always among them) */
  ticksTotal: number
}

/** The rows a staircase draws at most, and the candidate ticks. */
export const MAX_STAIR_BARS = 40
export const MAX_STAIR_TICKS = 200

/** Two session names beside ticks of the release axis are at least this far apart (of the axis). */
export const TICK_LABEL_GAP = 0.3

/** The release axis shows at least this long before the first release: a commit just before it is on it. */
const RELEASE_LEAD_US = 250

/**
 * The staircase of one group of a resource: a bar per waiter by arrival on the group's own range, the same bars' ends on a second
 * axis around the releases (they are microseconds apart at the end of waits of seconds), the gap from each release to the one
 * before it, and the commits and rollbacks (`doc.transactions`) of the sessions that do not wait in the group, on the same tim
 * clock, as candidate ticks. Nothing says which of them held the lock.
 */
export function staircase(r: Pick<LockResource, 'waits'>, g: LockGroup, doc: Pick<TraceDoc, 'contexts' | 'file' | 'fileOfCtx'> & { transactions: readonly Transaction[] }, max = MAX_STAIR_BARS): Staircase {
  const { of } = sessionsOf(doc)
  const ws = r.waits.slice(g.first, g.first + g.n)
  const from = g.from, to = Math.max(g.to, g.from + 1)
  const ends = ws.map((x) => x.tim).sort((a, b) => a - b)
  const first = ends[0], last = ends[ends.length - 1]
  const lead = Math.max(RELEASE_LEAD_US, Math.round((last - first) * 0.25))
  const zFrom = first - lead, zTo = last + Math.max(50, Math.round((last - first) * 0.08))
  const fx = (t: number) => Math.min(1, Math.max(0, (t - from) / (to - from)))
  const fz = (t: number) => Math.min(1, Math.max(0, (t - zFrom) / (zTo - zFrom)))
  // a release's gap to the one before it, by time (equal ends: 0)
  const order = ws.map((_, i) => i).sort((a, b) => ws[a].tim - ws[b].tim || a - b)
  const gap = new Array<number>(ws.length).fill(-1)
  order.forEach((i, k) => { if (k > 0) gap[i] = ws[i].tim - ws[order[k - 1]].tim })
  const bars = ws.slice(0, max).map((x, i): StairBar => {
    const s = x.tim - x.ela
    const onZ = x.tim >= zFrom && s <= zTo
    return { wait: x, session: of[x.ctx], x0: fx(s), x1: fx(x.tim), z0: onZ ? fz(s) : null, z1: onZ ? fz(x.tim) : null, gapUs: gap[i] }
  })
  const waiting = new Set(ws.map((x) => of[x.ctx]))
  const files = doc.file.files ?? []
  const clockOf = (ctx: ID) => files[doc.fileOfCtx(ctx)]?.clock ?? 0
  const clock = ws.length ? clockOf(ws[0].ctx) : 0
  let ticks: StairTick[] = []
  for (const t of doc.transactions) {
    if (!(t.tim >= Math.min(from, zFrom) && t.tim <= Math.max(to, zTo))) continue
    if (waiting.has(of[t.context]) || clockOf(t.context) !== clock) continue
    ticks.push({ tim: t.tim, ctx: t.context, session: of[t.context], rollback: t.rollback > 0, line: t.line, fromFirstUs: t.tim - first,
      x: t.tim >= from && t.tim <= to ? fx(t.tim) : null, z: t.tim >= zFrom && t.tim <= zTo ? fz(t.tim) : null, label: false })
  }
  const ticksTotal = ticks.length
  if (ticks.length > MAX_STAIR_TICKS) {
    // the nearest to a release stay (not to the middle of the releases: a commit just before the first one is the candidate)
    const near = (t: number) => {
      let lo = 0, hi = ends.length // the first end ≥ t
      while (lo < hi) { const m = (lo + hi) >> 1; if (ends[m] < t) lo = m + 1; else hi = m }
      return Math.min(lo < ends.length ? ends[lo] - t : Infinity, lo > 0 ? t - ends[lo - 1] : Infinity)
    }
    let before: StairTick | undefined // the last one at or before the first release
    for (const t of ticks) if (t.tim <= first && (!before || t.tim > before.tim)) before = t
    const dist = new Map(ticks.map((t) => [t, near(t.tim)]))
    ticks = ticks.sort((a, b) => dist.get(a)! - dist.get(b)! || a.tim - b.tim || a.line - b.line).slice(0, MAX_STAIR_TICKS)
    if (before && !ticks.includes(before)) ticks[ticks.length - 1] = before
  }
  ticks.sort((a, b) => a.tim - b.tim || a.line - b.line)
  let written = -Infinity
  for (const t of ticks) if (t.z !== null && t.z - written >= TICK_LABEL_GAP) { t.label = true; written = t.z }
  return { from, to, zFrom, zTo, release0: first, bars, n: ws.length, arrivalsUs: ws[ws.length - 1].tim - ws[ws.length - 1].ela - from, drainUs: g.drainUs, inOrder: g.inOrder, ticks, ticksTotal }
}

/** A tick of a staircase axis: where it is (0 to 1) and its offset from the axis's origin, µs. */
export interface OffsetTick { at: number; us: number }

/**
 * The ticks of an axis `[from, to]` labelled by their offset from `origin` (the first arrival, the first release): nice steps
 * (`step` µs apart, about `target` of them) counted from the origin in both directions, those on the axis only.
 */
export function offsetTicks(from: number, to: number, origin: number, target = 5): { step: number; ticks: OffsetTick[] } {
  const span = to - from
  if (!(span > 0)) return { step: 1, ticks: [] }
  const raw = span / target
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = Math.max(1, [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag)
  const ticks: OffsetTick[] = []
  for (let k = Math.ceil((from - origin) / step); origin + k * step <= to; k++) ticks.push({ at: (origin + k * step - from) / span, us: k * step || 0 }) // no -0
  return { step, ticks }
}

/**
 * The answer a view may show: `useSourceQuery` keeps the previous scope's answer while the next loads (`stale`), and its totals
 * are not this scope's, so it counts as not there yet. A live refresh of the same scope is not stale and stays.
 */
export function freshAnswer<T>(q: { data: T | undefined; stale: boolean }): T | undefined {
  return q.stale ? undefined : q.data
}
