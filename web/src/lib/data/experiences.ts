// User experiences ("islands", docs/DESIGN.md § User experiences): every session cut where it runs no call and waits for
// nothing but the client for at least the think time. The twin of internal/analyze/experiences.go (ExperiencesOn), kept equal
// by the shared case testdata/experiences-case.json; a server answers `api/experiences` with the Go one.
//
// Activity: every call with a clock over [tim-e, tim] (an XCTEND over [tim, tim+e]) and every wait that is not an idle-class
// wait between calls over [tim-ela, tim]; activity less than the think time apart is one experience. The think time (idle-class
// waits between calls) counts in the experience it overlaps; in an ocean it is in none. Sessions are `sessionsOf`'s; PX slaves
// attached to a coordinator in scope are part of its experiences (not segmented themselves); rows without a clock are skipped.
import type { TraceDoc } from './doc'
import type { ID } from './types'
import { NONE } from './types'
import { pxOut, sessionsOf } from './response'

/** Method R's default ocean (mrcrop island --thinktime): 1 s. */
export const DEFAULT_THINK_US = 1_000_000
/** statements and events an experience lists */
export const EXP_TOP = 3

export interface ExpStmt { stmt: ID; us: number }
export interface ExpEvent { event: ID; us: number; count: number }
/** the largest row of an experience's profile; `event` is set for a wait */
export interface ExpComponent { name: string; kind: 'cpu' | 'wait' | 'idle' | 'unaccounted'; event: ID; us: number }

export interface Experience {
  /** 1.., in session then start order */
  id: number
  /** `sessionsOf` index */
  session: number
  /** the context of its first line */
  context: ID
  file: number
  firstLine: number
  lastFile: number
  lastLine: number
  startTim: number
  endTim: number
  /** 0 without a wall-clock anchor */
  startWallUs: number
  /** endTim - startTim */
  responseUs: number
  /** the think time before it since the session's previous experience (0 for the first) */
  gapUs: number
  calls: number
  topCalls: number
  cpuUs: number
  /** waits inside calls and non-idle waits between them */
  waitUs: number
  /** idle waits between calls (the short think time) */
  idleUs: number
  unaccountedUs: number
  /** the top-level statement with the most elapsed time (stmt NONE: none) */
  entry: ExpStmt
  stmts: ExpStmt[]
  events: ExpEvent[]
  component: ExpComponent
}

export interface ExpSession { session: number; contexts: ID[]; count: number; responseUs: number }

export interface Experiences {
  thinkUs: number
  count: number
  responseUs: number
  sessions: ExpSession[]
  list: Experience[]
}

interface Acc {
  start: number
  end: number
  firstFile: number; firstLine: number; lastFile: number; lastLine: number
  firstCtx: ID
  calls: number; top: number; cpu: number; wait: number; idle: number
  stmts: Map<ID, number>
  entry: Map<ID, number>
  events: Map<ID, { us: number; n: number }>
}

/** the first experience whose span overlaps [from, to] */
function over(list: Acc[], from: number, to: number): Acc | undefined {
  let lo = 0, hi = list.length
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].end >= from) hi = mid; else lo = mid + 1 }
  return lo < list.length && list[lo].start <= to ? list[lo] : undefined
}

function topOf(by: Map<ID, number>, n: number): ExpStmt[] {
  return [...by].map(([stmt, us]) => ({ stmt, us })).sort((a, b) => b.us - a.us || a.stmt - b.stmt).slice(0, n)
}

/** The experiences of the sessions of `contexts` (null = all; the window does not apply: an experience is a session's, whole). */
export function experiencesOf(doc: TraceDoc, thinkUs: number, contexts: ReadonlySet<ID> | null): Experiences {
  const z = Math.max(1, Math.floor(thinkUs))
  const out: Experiences = { thinkUs: z, count: 0, responseUs: 0, sessions: [], list: [] }
  if (contexts && contexts.size === 0) return out
  const c = doc.calls, w = doc.waits
  const nctx = doc.contexts.length
  const { of, n } = sessionsOf(doc)
  const px = pxOut(doc, { contexts })
  const skip = (ctx: number) => ctx < 0 || ctx >= nctx || (!!contexts && !contexts.has(ctx)) || px(ctx)
  const activity = (i: number): boolean => !((w.flags[i] & 3) === 3) // not an idle-class wait between calls

  // 1. activity per session, merged where less than z apart
  const spans: number[][] = Array.from({ length: n }, () => [])
  for (let i = 0; i < c.n; i++) {
    const tim = c.tim[i], ctx = c.ctx[i]
    if (!tim || skip(ctx)) continue
    const synth = (c.flags[i] & 2) !== 0
    spans[of[ctx]].push(synth ? tim : tim - c.e[i], synth ? tim + c.e[i] : tim)
  }
  for (let i = 0; i < w.n; i++) {
    const tim = w.tim[i], ctx = w.ctx[i]
    if (!tim || skip(ctx) || !activity(i)) continue
    spans[of[ctx]].push(tim - w.ela[i], tim)
  }
  const lists: Acc[][] = spans.map((s) => {
    const k = s.length / 2
    const idx = Array.from({ length: k }, (_, j) => j).sort((a, b) => s[2 * a] - s[2 * b])
    const list: Acc[] = []
    for (const j of idx) {
      const from = s[2 * j], to = s[2 * j + 1]
      const l = list[list.length - 1]
      if (l && from - l.end < z) { if (to > l.end) l.end = to; continue }
      list.push({
        start: from, end: to, firstFile: 0, firstLine: 0, lastFile: 0, lastLine: 0, firstCtx: NONE,
        calls: 0, top: 0, cpu: 0, wait: 0, idle: 0, stmts: new Map(), entry: new Map(), events: new Map(),
      })
    }
    return list
  })

  // 2. the rows into their experiences
  const note = (a: Acc, ctx: ID, line: number) => {
    const file = doc.contexts[ctx].fileIdx ?? 0
    if (a.firstCtx === NONE || file < a.firstFile || (file === a.firstFile && line < a.firstLine)) { a.firstFile = file; a.firstLine = line; a.firstCtx = ctx }
    if (a.lastFile < file || (a.lastFile === file && a.lastLine < line)) { a.lastFile = file; a.lastLine = line }
  }
  for (let i = 0; i < c.n; i++) {
    const tim = c.tim[i], ctx = c.ctx[i]
    if (!tim || skip(ctx)) continue
    const synth = (c.flags[i] & 2) !== 0
    const a = over(lists[of[ctx]], synth ? tim : tim - c.e[i], synth ? tim + c.e[i] : tim)
    if (!a) continue
    note(a, ctx, c.line[i])
    a.calls++
    const sid = c.stmt[i]
    if (sid !== NONE) a.stmts.set(sid, (a.stmts.get(sid) ?? 0) + c.selfE[i])
    if (c.parent[i] === NONE) {
      a.top++
      a.cpu += c.c[i]
      if (sid !== NONE) a.entry.set(sid, (a.entry.get(sid) ?? 0) + c.e[i])
    }
  }
  for (let i = 0; i < w.n; i++) {
    const tim = w.tim[i], ctx = w.ctx[i]
    if (!tim || skip(ctx)) continue
    const a = over(lists[of[ctx]], tim - w.ela[i], tim)
    if (!a) continue // think time in an ocean
    note(a, ctx, w.line[i])
    if (w.flags[i] & 1) a.idle += w.ela[i]
    else a.wait += w.ela[i]
    const ev = w.event[i]
    const e = a.events.get(ev)
    if (e) { e.us += w.ela[i]; e.n++ } else a.events.set(ev, { us: w.ela[i], n: 1 })
  }

  // 3. the answer
  const ctxsOf: ID[][] = Array.from({ length: n }, () => [])
  for (let i = 0; i < nctx; i++) {
    const x = doc.contexts[i]
    const parent = x.parent ?? NONE
    const pxChild = !!x.px && parent !== NONE
    if (contexts && !contexts.has(i) && !(pxChild && contexts.has(parent))) continue
    ctxsOf[pxChild && parent >= 0 && parent < nctx ? of[parent] : of[i]].push(i)
  }
  const files = doc.file.files ?? []
  for (let si = 0; si < n; si++) {
    const list = lists[si]
    if (!list.length) continue
    const es: ExpSession = { session: si, contexts: ctxsOf[si], count: 0, responseUs: 0 }
    let prevEnd = 0
    list.forEach((a, k) => {
      if (a.firstCtx === NONE) return
      let startTim = a.start
      const f = files[doc.contexts[a.firstCtx].fileIdx ?? 0]
      if (f && f.firstTim > 0 && startTim < f.firstTim && f.firstTim <= a.end) startTim = f.firstTim
      const responseUs = a.end - startTim
      const e: Experience = {
        id: out.list.length + 1, session: si, context: a.firstCtx,
        file: a.firstFile, firstLine: a.firstLine, lastFile: a.lastFile, lastLine: a.lastLine,
        startTim, endTim: a.end, startWallUs: doc.wallOf(startTim), responseUs,
        gapUs: k > 0 && prevEnd > 0 ? startTim - prevEnd : 0,
        calls: a.calls, topCalls: a.top, cpuUs: a.cpu, waitUs: a.wait, idleUs: a.idle,
        unaccountedUs: responseUs - a.cpu - a.wait - a.idle,
        entry: topOf(a.entry, 1)[0] ?? { stmt: NONE, us: 0 },
        stmts: topOf(a.stmts, EXP_TOP),
        events: [], component: { name: 'CPU', kind: 'cpu', event: NONE, us: a.cpu },
      }
      prevEnd = a.end
      const evs = [...a.events].map(([event, v]) => ({ event, us: v.us, count: v.n })).sort((x, y) => y.us - x.us || x.event - y.event)
      if (evs.length && evs[0].us > e.component.us) {
        const ev = doc.events[evs[0].event]
        e.component = { name: ev?.name ?? '', kind: ev?.idle ? 'idle' : 'wait', event: evs[0].event, us: evs[0].us }
      }
      if (e.unaccountedUs > e.component.us) e.component = { name: 'unaccounted-for', kind: 'unaccounted', event: NONE, us: e.unaccountedUs }
      e.events = evs.slice(0, EXP_TOP)
      out.list.push(e)
      out.responseUs += responseUs
      es.count++
      es.responseUs += responseUs
    })
    if (es.count) out.sessions.push(es)
  }
  out.count = out.list.length
  return out
}

/** The longest `limit` (0 = all) of the list, longest first (`api/experiences?sort=response&limit=`). */
export function longestExperiences(x: Experiences, limit: number): Experiences {
  const list = [...x.list].sort((a, b) => b.responseUs - a.responseUs || a.id - b.id)
  return { ...x, list: limit > 0 ? list.slice(0, limit) : list }
}

/** The scope of an experience: its window and its session's contexts. */
export function experienceScope(x: Pick<Experiences, 'sessions'>, e: Experience): { window: { startTim: number; endTim: number }; contexts: Set<ID> } {
  const s = x.sessions.find((v) => v.session === e.session)
  return { window: { startTim: e.startTim, endTim: e.endTim }, contexts: new Set(s?.contexts ?? []) }
}
