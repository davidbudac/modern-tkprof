// The sessions of a set as lanes on one time axis (the Timeline's "by session"): which sessions get a lane, in what order,
// and on which tim clock. A session is a process of the set (`sessionsOf`: the contexts of one chain with one process);
// PX slave contexts attached to a coordinator in scope are its work and stay out (`pxOut`). Each lane is drawn from
// `source.timeline` over its own contexts.
import type { TraceDoc } from './doc'
import type { ID } from './types'
import type { Scope } from '../state/store'
import { contextStats } from './ctxstats'
import { pxOut, sessionsOf } from './response'
import { sessionLabel } from './fileset'

export interface SessionLane {
  /** the session's index (`sessionsOf`), -1 for the lane of the other sessions */
  key: number
  label: string
  /** module, action, file */
  title: string
  contexts: Set<ID>
  firstTim: number
  lastTim: number
}

export interface SessionLanes {
  lanes: SessionLane[]
  /** the sessions past `max`, folded into one lane; null when every session has its own */
  rest: SessionLane | null
  /** the tim clock of the lanes (`FileEntry.clock`): tims of other clocks do not compare with these */
  clock: number
  /** sessions with time in scope on other tim clocks, left out */
  otherClocks: number
}

/**
 * The sessions with time in scope, `max` of them with their own lane: the longest (from the first call to the last call or
 * wait, the session's response time), then in order of their first call; the rest in one lane. Only the sessions on one tim
 * clock: the clock with the most of them, the first file's on a tie.
 */
export function sessionLanes(doc: TraceDoc, scope: { contexts: ReadonlySet<ID> | null }, max: number): SessionLanes {
  const cs = contextStats(doc)
  const { of } = sessionsOf(doc)
  const out = pxOut(doc, scope)
  const files = doc.file.files ?? []
  const byKey = new Map<number, SessionLane & { clock: number; file?: string; who: string }>()
  doc.contexts.forEach((c, id) => {
    if (scope.contexts && !scope.contexts.has(id)) return
    if (out(id)) return
    const st = cs[id]
    if (!st || (st.firstTim === 0 && st.lastTim === 0)) return
    const k = of[id]
    let s = byKey.get(k)
    if (!s) {
      const f = files[c.fileIdx ?? 0]
      const parts = [c.module && `module ${c.module}`, c.action && `action ${c.action}`, f && f.name].filter(Boolean)
      s = { key: k, label: '', who: sessionLabel(c), file: f?.name, title: parts.join(' · '), contexts: new Set(), firstTim: st.firstTim, lastTim: st.lastTim, clock: f?.clock ?? 0 }
      byKey.set(k, s)
    }
    s.contexts.add(id)
    if (st.firstTim && (!s.firstTim || st.firstTim < s.firstTim)) s.firstTim = st.firstTim
    if (st.lastTim > s.lastTim) s.lastTim = st.lastTim
  })
  const all = [...byKey.values()].filter((s) => s.lastTim > s.firstTim) // no time: no response time (a PX slave's wait for work before it got any)
  const perClock = new Map<number, number>()
  for (const s of all) perClock.set(s.clock, (perClock.get(s.clock) ?? 0) + 1)
  let clock = 0, most = -1
  for (const [c, n] of [...perClock].sort((a, b) => a[0] - b[0])) if (n > most) { clock = c; most = n }
  const on = all.filter((s) => s.clock === clock)
  const ranked = [...on].sort((a, b) => b.lastTim - b.firstTim - (a.lastTim - a.firstTim) || a.firstTim - b.firstTim)
  const own = ranked.slice(0, max).sort((a, b) => a.firstTim - b.firstTim || a.key - b.key)
  const left = ranked.slice(max)
  let rest: SessionLane | null = null
  if (left.length > 0) {
    rest = { key: -1, label: `${left.length} other session${left.length === 1 ? '' : 's'}`, title: 'the shorter sessions, together', contexts: new Set(), firstTim: 0, lastTim: 0 }
    for (const s of left) {
      for (const id of s.contexts) rest.contexts.add(id)
      if (!rest.firstTim || s.firstTim < rest.firstTim) rest.firstTim = s.firstTim
      rest.lastTim = Math.max(rest.lastTim, s.lastTim)
    }
  }
  const names = distinctParts(own.map((s) => (s.file ?? '').replace(/\.trc$/, '')))
  const lanes = own.map(({ clock: _c, file: _f, who, ...s }, i) => ({ ...s, label: names[i] ? `${who} · ${names[i]}` : who }))
  return { lanes, rest, clock, otherClocks: all.length - on.length }
}

/** The scope of one lane's query: its own contexts over the whole axis; of the views' scope only the event filter and idle. */
export function laneScope(lane: Pick<SessionLane, 'contexts'>, scope: Pick<Scope, 'events' | 'includeIdle'>): Scope {
  return { window: null, files: null, contexts: lane.contexts, events: scope.events, includeIdle: scope.includeIdle }
}

/**
 * The names without the part they all share at the start and at the end, cut at a `_`, `-` or `.`: `cdb1_ora_1160768_mtk_pool`
 * and `cdb1_ora_1160770_mtk_pool` read `1160768` and `1160770`. One name, or names that would lose all of it, stay whole.
 */
export function distinctParts(names: string[]): string[] {
  if (new Set(names).size < 2) return names
  const sep = /[_.-]/
  let pre = names[0]
  for (const n of names) { let i = 0; while (i < pre.length && i < n.length && pre[i] === n[i]) i++; pre = pre.slice(0, i) }
  let cut = 0
  for (let i = pre.length - 1; i >= 0; i--) if (sep.test(pre[i])) { cut = i + 1; break }
  let suf = names[0]
  for (const n of names) { let i = 0; while (i < suf.length && i < n.length && suf[suf.length - 1 - i] === n[n.length - 1 - i]) i++; suf = suf.slice(suf.length - i) }
  let tail = 0
  for (let i = 0; i < suf.length; i++) if (sep.test(suf[i])) { tail = suf.length - i; break }
  const out = names.map((n) => n.slice(cut, n.length - tail))
  return out.some((n) => !n) ? names : out
}

/** Wall clock minus tim of a clock's files (0 = no stamp on it): the lanes' labels read their own clock, not the span's. */
export function clockOffsetUs(doc: Pick<TraceDoc, 'file'>, clock: number): number {
  for (const f of doc.file.files ?? []) {
    if ((f.clock ?? 0) === clock && f.firstWallUs > 0 && f.firstTim > 0) return f.firstWallUs - f.firstTim
  }
  return 0
}
